import { nanoid } from "nanoid";

const SAMPLE_RATE = 16000;
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000; // 32 bytes/ms
const SPEECH_RMS_THRESHOLD = 450;
const SILENCE_HANGOVER_MS = 750;
const MIN_SPEECH_MS = 350;
const MAX_UTTERANCE_MS = 10000;

function computeRms(pcmBuffer) {
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  if (!sampleCount) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuffer.readInt16LE(i * 2);
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function createAiCallManager(runtime, services) {
  const activeCalls = new Map(); // key: `${code}:${workerId}`

  function keyFor(code, workerId) {
    return `${String(code || "").toUpperCase()}:${String(workerId || "")}`;
  }

  function emitDashboard(code, event, payload) {
    const session = runtime.sessions.get(code);
    if (session?.dashboardSocketId) {
      runtime.io.to(session.dashboardSocketId).emit(event, payload);
    }
  }

  function emitTranscript(code, workerId, entry) {
    emitDashboard(code, "ai:transcript", {
      workerId,
      id: nanoid(8),
      at: new Date().toISOString(),
      ...entry
    });
  }

  async function speakToCall(state, text) {
    const { code, workerId, phoneSocketId } = state;
    if (!state.active || !text) return;
    try {
      state.isSpeaking = true;
      emitTranscript(code, workerId, { role: "assistant", text, status: "synthesizing" });
      const { audioBuffer, pcm16k } = await runtime.aiAgent.synthesizeClonedSpeech(text);
      if (!state.active) return;

      const session = runtime.sessions.get(code);
      const targetPhoneId = session?.workers?.find(w => w.id === workerId)?.socketId || phoneSocketId;
      if (targetPhoneId && pcm16k?.length) {
        runtime.io.to(targetPhoneId).emit("ai:uplink_audio", pcm16k);
      }
      if (audioBuffer?.length) {
        emitDashboard(code, "audio:bot", audioBuffer);
      }
      emitTranscript(code, workerId, { role: "assistant", text, status: "spoken" });
    } catch (error) {
      emitTranscript(code, workerId, {
        role: "system",
        text: `No se pudo generar voz clonada: ${error.message}`,
        status: "error"
      });
    } finally {
      state.isSpeaking = false;
    }
  }

  function startAiCall({ code, workerId, phoneSocketId, phoneNumber, contactName }) {
    const key = keyFor(code, workerId);
    stopAiCall(code, workerId);
    const state = {
      key,
      code,
      workerId,
      phoneSocketId,
      phoneNumber: phoneNumber || "",
      contactName: contactName || "",
      active: true,
      greeted: false,
      isSpeaking: false,
      processing: false,
      turns: 0,
      history: [],
      speechChunks: [],
      speechBytes: 0,
      inSpeech: false,
      silenceMs: 0
    };
    activeCalls.set(key, state);
    emitDashboard(code, "ai:call_state", {
      active: true,
      workerId,
      phoneNumber: state.phoneNumber,
      contactName: state.contactName,
      phase: "dialing"
    });
    return state;
  }

  function stopAiCall(code, workerId) {
    const key = keyFor(code, workerId);
    const state = activeCalls.get(key);
    if (!state) return false;
    state.active = false;
    activeCalls.delete(key);
    const session = runtime.sessions.get(code);
    const targetPhoneId = session?.workers?.find(w => w.id === workerId)?.socketId || state.phoneSocketId;
    if (targetPhoneId) {
      runtime.io.to(targetPhoneId).emit("ai:mode", { active: false });
      runtime.io.to(targetPhoneId).emit("ai:stop_uplink");
    }
    emitDashboard(code, "ai:call_state", { active: false, workerId, phase: "ended" });
    return true;
  }

  function getAiCall(code, workerId) {
    return activeCalls.get(keyFor(code, workerId)) || null;
  }

  async function onPhoneStateChange(code, worker, callState) {
    if (!worker) return;
    const state = getAiCall(code, worker.id);
    if (!state || !state.active) return;
    state.phoneSocketId = worker.socketId || state.phoneSocketId;

    if (callState === "in_call" && !state.greeted) {
      state.greeted = true;
      if (state.phoneSocketId) {
        runtime.io.to(state.phoneSocketId).emit("ai:mode", { active: true });
      }
      emitDashboard(code, "ai:call_state", {
        active: true,
        workerId: worker.id,
        phoneNumber: state.phoneNumber,
        contactName: state.contactName,
        phase: "in_call"
      });
      const cfg = await runtime.aiAgent.getInternalConfig();
      if (cfg.greetingText) {
        state.history.push({ role: "assistant", content: cfg.greetingText });
        await speakToCall(state, cfg.greetingText);
      }
    } else if (["idle", "ended", "failed"].includes(callState)) {
      stopAiCall(code, worker.id);
    }
  }

  async function flushUtterance(state) {
    if (!state.active || state.processing || !state.speechChunks.length) return;
    const pcm = Buffer.concat(state.speechChunks);
    state.speechChunks = [];
    state.speechBytes = 0;
    state.inSpeech = false;
    state.silenceMs = 0;

    const durationMs = pcm.length / BYTES_PER_MS;
    if (durationMs < MIN_SPEECH_MS) return;

    state.processing = true;
    try {
      const cfg = await runtime.aiAgent.getInternalConfig();
      if (state.turns >= (cfg.maxTurns || 12)) {
        emitTranscript(state.code, state.workerId, {
          role: "system",
          text: "Se alcanzó el máximo de turnos configurados para el Agente IA.",
          status: "info"
        });
        return;
      }

      const transcript = await runtime.aiAgent.transcribeAudio(pcm);
      if (!transcript || !state.active) return;

      emitTranscript(state.code, state.workerId, { role: "user", text: transcript, status: "heard" });
      const reply = await runtime.aiAgent.generateAiReply({
        message: transcript,
        history: state.history
      });
      if (!state.active || !reply) return;

      state.history.push({ role: "user", content: transcript });
      state.history.push({ role: "assistant", content: reply });
      state.turns += 1;
      await speakToCall(state, reply);
    } catch (error) {
      emitTranscript(state.code, state.workerId, {
        role: "system",
        text: `Error en turno IA: ${error.message}`,
        status: "error"
      });
    } finally {
      state.processing = false;
    }
  }

  function handlePhoneAudio(code, workerId, rawData) {
    const state = getAiCall(code, workerId);
    if (!state || !state.active || !state.greeted || state.processing) return;
    const chunk = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData);
    if (!chunk.length) return;

    const chunkMs = chunk.length / BYTES_PER_MS;
    const rms = computeRms(chunk);

    if (rms >= SPEECH_RMS_THRESHOLD) {
      if (state.isSpeaking && state.phoneSocketId) {
        // Barge-in: el cliente empezó a hablar mientras la IA reproducía audio
        runtime.io.to(state.phoneSocketId).emit("ai:stop_uplink");
        state.isSpeaking = false;
      }
      state.inSpeech = true;
      state.silenceMs = 0;
      state.speechChunks.push(chunk);
      state.speechBytes += chunk.length;
      if (state.speechBytes / BYTES_PER_MS >= MAX_UTTERANCE_MS) {
        void flushUtterance(state);
      }
    } else if (state.inSpeech) {
      state.speechChunks.push(chunk);
      state.speechBytes += chunk.length;
      state.silenceMs += chunkMs;
      if (state.silenceMs >= SILENCE_HANGOVER_MS) {
        void flushUtterance(state);
      }
    }
  }

  return {
    startAiCall,
    stopAiCall,
    getAiCall,
    onPhoneStateChange,
    handlePhoneAudio
  };
}
