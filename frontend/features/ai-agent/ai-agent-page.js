import { apiFetch } from "../auth/auth-session.js";
import { socket } from "../../shared/realtime/socket.js";

let initialized = false;
let currentConfig = null;
let chatHistory = [];
let activeAiCall = null;
let recorderState = null;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[char]));
}

function encodeWav16k(float32Samples, inputSampleRate) {
  const targetRate = 16000;
  const ratio = inputSampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(float32Samples.length / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(Math.floor(i * ratio), float32Samples.length - 1);
    const s = Math.max(-1, Math.min(1, float32Samples[idx]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
  }

  const buffer = new ArrayBuffer(44 + pcm.byteLength);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  new Int16Array(buffer, 44).set(pcm);
  return new Blob([buffer], { type: "audio/wav" });
}

function getDashboardSessionCode() {
  return window.__dashboardState?.sessionCode
    || localStorage.getItem("voip_vc_session_code")
    || "";
}

function getConnectedWorkers() {
  const workers = window.__dashboardState?.latestSessionState?.workers;
  if (!Array.isArray(workers)) return [];
  return workers.filter(w => w.connected);
}

export function initAiAgentPage(dashboardState) {
  if (dashboardState) window.__dashboardState = dashboardState;
  const root = document.getElementById("aiAgentContent");
  if (!root) return;

  if (!initialized) {
    initialized = true;
    renderSkeleton(root);
    bindEvents(root);
    bindSocketListeners(root);
  }
  void loadConfig(root);
  refreshWorkersSelect(root);
}

function renderSkeleton(root) {
  root.innerHTML = `
    <header class="ai-header">
      <div>
        <span class="ai-eyebrow">Laboratorio Propio · Sin ElevenLabs</span>
        <h2 id="aiAgentTitle">Agente Virtual IA & Clonación de Voz</h2>
        <p>Graba tu propia voz para clonarla, entrena cómo saluda y responde la IA, y realiza llamadas automáticas.</p>
      </div>
      <div class="ai-header-actions">
        <span id="aiStatusPill" class="ai-status-pill">Cargando...</span>
        <button id="aiRefreshBtn" type="button" class="ai-btn ai-btn-secondary">Actualizar</button>
      </div>
    </header>

    <div id="aiNotice" class="ai-notice info" hidden></div>

    <div class="ai-grid">
      <!-- TARJETA 1: LLAMAR CON IA -->
      <section class="ai-card ai-card-wide">
        <div class="ai-card-head">
          <h3>Llamar con Agente IA</h3>
          <span class="ai-card-badge">Usa el celular conectado</span>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiCallPhone">Número a llamar</label>
            <input id="aiCallPhone" type="tel" placeholder="Ej. 987654321" />
          </div>
          <div class="ai-field">
            <label for="aiCallName">Nombre del contacto (opcional)</label>
            <input id="aiCallName" type="text" placeholder="Ej. Carlos Pérez" />
          </div>
          <div class="ai-field">
            <label for="aiCallWorker">Celular / Equipo</label>
            <select id="aiCallWorker">
              <option value="">Automático (primer equipo libre)</option>
            </select>
          </div>
          <div class="ai-row" style="align-self:flex-end;">
            <button id="aiStartCallBtn" type="button" class="ai-btn ai-btn-call">Llamar con IA</button>
            <button id="aiStopCallBtn" type="button" class="ai-btn ai-btn-danger" hidden>Detener IA</button>
          </div>
        </div>
        <div id="aiTranscriptLog" class="ai-transcript-log">
          <div class="ai-msg system">Aquí verás en tiempo real lo que escucha el Agente IA y lo que responde con tu voz clonada.</div>
        </div>
      </section>

      <!-- TARJETA 2: TU VOZ (ESCUCHAR Y CLONAR) -->
      <section class="ai-card">
        <div class="ai-card-head">
          <h3>1. Tu Voz (Muestra para Clonar)</h3>
          <span id="aiVoiceBadge" class="ai-card-badge">Sin muestra</span>
        </div>
        <div class="ai-guide-box">
          <strong>Lee esto con naturalidad (8–15 segundos):</strong><br/>
          "Hola, qué tal, te saluda tu asistente. Estoy llamando para brindarte información clara sobre nuestros servicios y ayudarte con cualquier consulta."
        </div>
        <div class="ai-row">
          <button id="aiRecordBtn" type="button" class="ai-btn ai-btn-primary">Grabar mi voz</button>
          <span id="aiRecordTimer" class="ai-muted">00:00</span>
          <label class="ai-btn ai-btn-secondary" style="margin-left:auto;">
            Subir audio
            <input id="aiVoiceFileInput" type="file" accept="audio/*" hidden />
          </label>
          <button id="aiDeleteVoiceBtn" type="button" class="ai-btn ai-btn-secondary" hidden>Borrar</button>
        </div>
        <div id="aiVoicePreviewBox" class="ai-audio-box" hidden>
          <span id="aiVoiceMeta" class="ai-muted">Muestra guardada</span>
          <audio id="aiVoiceAudio" controls></audio>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiTtsTestText">Probar clonación de voz</label>
            <input id="aiTtsTestText" type="text" value="Hola, esta es una prueba de mi voz clonada con inteligencia artificial." />
          </div>
          <button id="aiTestTtsBtn" type="button" class="ai-btn ai-btn-secondary" style="align-self:flex-end;">Probar voz</button>
        </div>
        <div id="aiTtsPreviewBox" class="ai-audio-box" hidden>
          <span class="ai-muted">Resultado generado por el motor de clonación:</span>
          <audio id="aiTtsAudio" controls></audio>
        </div>
      </section>

      <!-- TARJETA 3: ENTRENAMIENTO DE LA IA -->
      <section class="ai-card">
        <div class="ai-card-head">
          <h3>2. Entrenamiento (Saludo e Instrucciones)</h3>
          <span class="ai-card-badge">Personalidad</span>
        </div>
        <div class="ai-field">
          <label for="aiGreetingInput">Saludo inicial al contestar</label>
          <textarea id="aiGreetingInput" rows="2"></textarea>
        </div>
        <div class="ai-field">
          <label for="aiPromptInput">Entrenamiento / Guion / Reglas de la IA</label>
          <textarea id="aiPromptInput" rows="6"></textarea>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiAgentName">Nombre del agente</label>
            <input id="aiAgentName" type="text" />
          </div>
          <div class="ai-field" style="max-width:120px;">
            <label for="aiTempInput">Creatividad</label>
            <input id="aiTempInput" type="number" step="0.1" min="0" max="1.5" />
          </div>
          <div class="ai-field" style="max-width:120px;">
            <label for="aiTurnsInput">Máx. turnos</label>
            <input id="aiTurnsInput" type="number" min="1" max="40" />
          </div>
        </div>
        <div class="ai-row">
          <button id="aiSaveTrainingBtn" type="button" class="ai-btn ai-btn-primary">Guardar entrenamiento</button>
        </div>
      </section>

      <!-- TARJETA 4: SIMULADOR DE CONVERSACIÓN -->
      <section class="ai-card">
        <div class="ai-card-head">
          <h3>3. Simulador de Respuestas (Pruebas)</h3>
          <button id="aiClearChatBtn" type="button" class="ai-btn ai-btn-secondary">Limpiar</button>
        </div>
        <div id="aiChatLog" class="ai-chat-log">
          <div class="ai-msg system">Escribe como si fueras el cliente para probar cómo interpreta y responde tu IA antes de llamar.</div>
        </div>
        <form id="aiChatForm" class="ai-row">
          <div class="ai-field">
            <input id="aiChatInput" type="text" placeholder="Ej. ¿Cuánto cuesta el servicio? / No estoy interesado" autocomplete="off" />
          </div>
          <button id="aiChatSendBtn" type="submit" class="ai-btn ai-btn-primary">Enviar</button>
        </form>
      </section>

      <!-- TARJETA 5: MOTORES SELF-HOSTED (SIN ELEVENLABS) -->
      <section class="ai-card">
        <div class="ai-card-head">
          <h3>4. Motores Propios (Sin ElevenLabs)</h3>
          <span class="ai-card-badge">Chatterbox · Whisper · LLM</span>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiTtsEngine">Motor de Clonación (TTS)</label>
            <select id="aiTtsEngine">
              <option value="chatterbox">Chatterbox TTS (Recomendado)</option>
              <option value="xtts_v2">Coqui XTTS-v2</option>
              <option value="custom_http">Endpoint HTTP personalizado</option>
            </select>
          </div>
          <div class="ai-field">
            <label for="aiTtsUrl">URL del servidor TTS</label>
            <input id="aiTtsUrl" type="url" placeholder="http://localhost:8004" />
          </div>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiSttEngine">Motor de Escucha (STT)</label>
            <select id="aiSttEngine">
              <option value="faster_whisper">Faster-Whisper (Self-hosted)</option>
              <option value="openai_compatible">Whisper / OpenAI-compatible</option>
            </select>
          </div>
          <div class="ai-field">
            <label for="aiSttUrl">URL del servidor STT</label>
            <input id="aiSttUrl" type="url" placeholder="http://localhost:8000/v1/audio/transcriptions" />
          </div>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiLlmProvider">Cerebro IA (LLM)</label>
            <select id="aiLlmProvider">
              <option value="ollama">Ollama (Local / Propio)</option>
              <option value="openai_compatible">OpenAI-compatible (vLLM / LM Studio / API)</option>
              <option value="gemini">Google Gemini REST</option>
            </select>
          </div>
          <div class="ai-field">
            <label for="aiLlmModel">Modelo</label>
            <input id="aiLlmModel" type="text" placeholder="llama3.1" />
          </div>
        </div>
        <div class="ai-row">
          <div class="ai-field">
            <label for="aiLlmUrl">URL del LLM</label>
            <input id="aiLlmUrl" type="url" placeholder="http://localhost:11434/v1/chat/completions" />
          </div>
          <div class="ai-field">
            <label for="aiLlmApiKey">API Key (opcional si es local)</label>
            <input id="aiLlmApiKey" type="password" placeholder="Dejar vacío para mantener la actual" />
          </div>
        </div>
        <div class="ai-row">
          <button id="aiSaveEnginesBtn" type="button" class="ai-btn ai-btn-primary">Guardar motores</button>
        </div>
      </section>
    </div>
  `;
}

function setNotice(root, message, tone = "info") {
  const el = root.querySelector("#aiNotice");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.className = `ai-notice ${tone}`;
  el.textContent = message;
}

function refreshWorkersSelect(root) {
  const select = root.querySelector("#aiCallWorker");
  if (!select) return;
  const previous = select.value;
  const workers = getConnectedWorkers();
  select.replaceChildren(new Option("Automático (primer equipo libre)", ""));
  for (const w of workers) {
    const label = `${w.name || w.id} (${w.callState || "disponible"})`;
    select.add(new Option(label, w.id));
  }
  if (previous && workers.some(w => w.id === previous)) select.value = previous;
}

function applyConfigToUi(root, cfg) {
  currentConfig = cfg;
  root.querySelector("#aiAgentName").value = cfg.name || "Agente Virtual IA";
  root.querySelector("#aiGreetingInput").value = cfg.greetingText || "";
  root.querySelector("#aiPromptInput").value = cfg.systemPrompt || "";
  root.querySelector("#aiTempInput").value = cfg.temperature ?? 0.6;
  root.querySelector("#aiTurnsInput").value = cfg.maxTurns ?? 12;

  root.querySelector("#aiTtsEngine").value = cfg.ttsEngine || "chatterbox";
  root.querySelector("#aiTtsUrl").value = cfg.ttsUrl || "";
  root.querySelector("#aiSttEngine").value = cfg.sttEngine || "faster_whisper";
  root.querySelector("#aiSttUrl").value = cfg.sttUrl || "";
  root.querySelector("#aiLlmProvider").value = cfg.llmProvider || "ollama";
  root.querySelector("#aiLlmModel").value = cfg.llmModel || "";
  root.querySelector("#aiLlmUrl").value = cfg.llmUrl || "";
  const apiKeyInput = root.querySelector("#aiLlmApiKey");
  apiKeyInput.value = "";
  apiKeyInput.placeholder = cfg.hasLlmApiKey ? `Configurada (${cfg.llmApiKeyMasked})` : "Opcional si es servidor local";

  const hasVoice = Boolean(cfg.voiceSample?.hasSample);
  const voiceBadge = root.querySelector("#aiVoiceBadge");
  voiceBadge.textContent = hasVoice ? "Voz lista" : "Sin muestra";
  const previewBox = root.querySelector("#aiVoicePreviewBox");
  const deleteBtn = root.querySelector("#aiDeleteVoiceBtn");
  const voiceAudio = root.querySelector("#aiVoiceAudio");
  const voiceMeta = root.querySelector("#aiVoiceMeta");
  if (hasVoice) {
    previewBox.hidden = false;
    deleteBtn.hidden = false;
    const kb = Math.max(1, Math.round((cfg.voiceSample.bytes || 0) / 1024));
    voiceMeta.textContent = `Muestra: ${cfg.voiceSample.filename || "mi-voz.wav"} (${kb} KB)`;
    voiceAudio.src = `/api/ai-agent/voice-sample/audio?v=${encodeURIComponent(cfg.voiceSample.sha256 || Date.now())}`;
  } else {
    previewBox.hidden = true;
    deleteBtn.hidden = true;
    voiceAudio.removeAttribute("src");
  }

  const pill = root.querySelector("#aiStatusPill");
  if (activeAiCall?.active) {
    pill.textContent = `En llamada IA (${activeAiCall.phoneNumber || ""})`;
    pill.className = "ai-status-pill calling";
  } else if (hasVoice && cfg.ttsUrl && cfg.llmUrl) {
    pill.textContent = "Listo para llamar";
    pill.className = "ai-status-pill ready";
  } else {
    pill.textContent = hasVoice ? "Configura motores TTS/LLM" : "Graba tu voz para comenzar";
    pill.className = "ai-status-pill";
  }
}

async function loadConfig(root) {
  try {
    const res = await apiFetch("/api/ai-agent/config", { cache: "no-store" });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo cargar la configuración.");
    applyConfigToUi(root, data.config);
  } catch (error) {
    setNotice(root, error.message, "error");
  }
}

async function saveConfig(root, partial) {
  try {
    const res = await apiFetch("/api/ai-agent/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(partial)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo guardar.");
    applyConfigToUi(root, data.config);
    setNotice(root, "Configuración del Agente IA guardada.", "success");
  } catch (error) {
    setNotice(root, error.message, "error");
  }
}

async function uploadVoiceBlob(root, blob, filename) {
  const form = new FormData();
  form.append("audio", blob, filename);
  try {
    setNotice(root, "Guardando muestra de voz...", "info");
    const res = await apiFetch("/api/ai-agent/voice-sample", {
      method: "POST",
      body: form
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo subir la muestra.");
    applyConfigToUi(root, data.config);
    setNotice(root, "Muestra de voz guardada. Ya puedes probarla o usarla en llamadas IA.", "success");
  } catch (error) {
    setNotice(root, error.message, "error");
  }
}

async function toggleRecording(root) {
  const btn = root.querySelector("#aiRecordBtn");
  const timerEl = root.querySelector("#aiRecordTimer");

  if (recorderState) {
    const { stream, ctx, processor, source, chunks, timerId } = recorderState;
    recorderState = null;
    clearInterval(timerId);
    processor.disconnect();
    source.disconnect();
    stream.getTracks().forEach(t => t.stop());
    const sampleRate = ctx.sampleRate;
    await ctx.close();

    btn.textContent = "Grabar mi voz";
    btn.classList.remove("ai-btn-recording");
    btn.classList.add("ai-btn-primary");

    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const wavBlob = encodeWav16k(merged, sampleRate);
    await uploadVoiceBlob(root, wavBlob, `mi-voz-${Date.now()}.wav`);
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const ctx = new AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    processor.onaudioprocess = event => {
      chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
    };
    source.connect(processor);
    processor.connect(ctx.destination);

    const startedAt = Date.now();
    timerEl.textContent = "00:00";
    const timerId = setInterval(() => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      timerEl.textContent = `00:${String(sec).padStart(2, "0")}`;
      if (sec >= 30 && recorderState) void toggleRecording(root);
    }, 250);

    recorderState = { stream, ctx, processor, source, chunks, timerId };
    btn.textContent = "Detener grabación";
    btn.classList.remove("ai-btn-primary");
    btn.classList.add("ai-btn-recording");
    setNotice(root, "Grabando tu voz... Lee la frase guía y pulsa Detener cuando termines.", "info");
  } catch (error) {
    setNotice(root, `No se pudo acceder al micrófono: ${error.message}`, "error");
  }
}

function appendChatMessage(container, role, text) {
  const item = document.createElement("div");
  item.className = `ai-msg ${role}`;
  item.textContent = text;
  container.append(item);
  container.scrollTop = container.scrollHeight;
}

function bindEvents(root) {
  root.querySelector("#aiRefreshBtn").addEventListener("click", () => {
    void loadConfig(root);
    refreshWorkersSelect(root);
  });

  root.querySelector("#aiRecordBtn").addEventListener("click", () => {
    void toggleRecording(root);
  });

  root.querySelector("#aiVoiceFileInput").addEventListener("change", event => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void uploadVoiceBlob(root, file, file.name);
  });

  root.querySelector("#aiDeleteVoiceBtn").addEventListener("click", async () => {
    try {
      const res = await apiFetch("/api/ai-agent/voice-sample", { method: "DELETE" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo borrar.");
      applyConfigToUi(root, data.config);
      setNotice(root, "Muestra de voz eliminada.", "info");
    } catch (error) {
      setNotice(root, error.message, "error");
    }
  });

  root.querySelector("#aiTestTtsBtn").addEventListener("click", async () => {
    const text = root.querySelector("#aiTtsTestText").value.trim();
    if (!text) return;
    const btn = root.querySelector("#aiTestTtsBtn");
    btn.disabled = true;
    try {
      setNotice(root, "Generando voz clonada...", "info");
      const res = await apiFetch("/api/ai-agent/test-tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "No se pudo sintetizar el audio.");
      }
      const blob = await res.blob();
      const box = root.querySelector("#aiTtsPreviewBox");
      const audio = root.querySelector("#aiTtsAudio");
      audio.src = URL.createObjectURL(blob);
      box.hidden = false;
      void audio.play().catch(() => {});
      setNotice(root, "Voz clonada generada correctamente.", "success");
    } catch (error) {
      setNotice(root, error.message, "error");
    } finally {
      btn.disabled = false;
    }
  });

  root.querySelector("#aiSaveTrainingBtn").addEventListener("click", () => {
    void saveConfig(root, {
      name: root.querySelector("#aiAgentName").value,
      greetingText: root.querySelector("#aiGreetingInput").value,
      systemPrompt: root.querySelector("#aiPromptInput").value,
      temperature: Number(root.querySelector("#aiTempInput").value),
      maxTurns: Number(root.querySelector("#aiTurnsInput").value)
    });
  });

  root.querySelector("#aiSaveEnginesBtn").addEventListener("click", () => {
    const payload = {
      ttsEngine: root.querySelector("#aiTtsEngine").value,
      ttsUrl: root.querySelector("#aiTtsUrl").value,
      sttEngine: root.querySelector("#aiSttEngine").value,
      sttUrl: root.querySelector("#aiSttUrl").value,
      llmProvider: root.querySelector("#aiLlmProvider").value,
      llmModel: root.querySelector("#aiLlmModel").value,
      llmUrl: root.querySelector("#aiLlmUrl").value
    };
    const keyVal = root.querySelector("#aiLlmApiKey").value.trim();
    if (keyVal) payload.llmApiKey = keyVal;
    void saveConfig(root, payload);
  });

  root.querySelector("#aiClearChatBtn").addEventListener("click", () => {
    chatHistory = [];
    const log = root.querySelector("#aiChatLog");
    log.innerHTML = '<div class="ai-msg system">Simulador reiniciado. Escribe un mensaje de cliente para probar.</div>';
  });

  root.querySelector("#aiChatForm").addEventListener("submit", async event => {
    event.preventDefault();
    const input = root.querySelector("#aiChatInput");
    const sendBtn = root.querySelector("#aiChatSendBtn");
    const log = root.querySelector("#aiChatLog");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    appendChatMessage(log, "user", text);
    sendBtn.disabled = true;
    try {
      const res = await apiFetch("/api/ai-agent/test-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, history: chatHistory })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Error al consultar el modelo.");
      chatHistory.push({ role: "user", content: text });
      chatHistory.push({ role: "assistant", content: data.reply });
      appendChatMessage(log, "assistant", data.reply);
    } catch (error) {
      appendChatMessage(log, "system", `Error: ${error.message}`);
    } finally {
      sendBtn.disabled = false;
      input.focus();
    }
  });

  root.querySelector("#aiStartCallBtn").addEventListener("click", async () => {
    const phoneNumber = root.querySelector("#aiCallPhone").value.trim();
    const contactName = root.querySelector("#aiCallName").value.trim();
    const workerId = root.querySelector("#aiCallWorker").value;
    const sessionCode = getDashboardSessionCode();
    if (!sessionCode) {
      setNotice(root, "Primero abre o crea una sesión en la pestaña Llamadas.", "error");
      return;
    }
    if (!phoneNumber) {
      setNotice(root, "Ingresa el número al que llamará la IA.", "error");
      return;
    }
    const log = root.querySelector("#aiTranscriptLog");
    log.innerHTML = "";
    appendChatMessage(log, "system", `Iniciando llamada con Agente IA a ${phoneNumber}...`);

    try {
      const res = await apiFetch("/api/ai-agent/call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionCode, phoneNumber, contactName, workerId })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "No se pudo iniciar la llamada IA.");
      setNotice(root, `Llamada IA iniciada en ${data.workerName || "equipo"}.`, "success");
    } catch (error) {
      setNotice(root, error.message, "error");
      appendChatMessage(log, "system", `Error: ${error.message}`);
    }
  });

  root.querySelector("#aiStopCallBtn").addEventListener("click", async () => {
    const sessionCode = getDashboardSessionCode();
    if (!sessionCode || !activeAiCall?.workerId) return;
    try {
      await apiFetch("/api/ai-agent/call/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionCode, workerId: activeAiCall.workerId })
      });
    } catch { /* ignore */ }
  });
}

function bindSocketListeners(root) {
  socket.on("ai:call_state", payload => {
    activeAiCall = payload?.active ? payload : null;
    const startBtn = root.querySelector("#aiStartCallBtn");
    const stopBtn = root.querySelector("#aiStopCallBtn");
    if (startBtn) startBtn.hidden = Boolean(activeAiCall);
    if (stopBtn) stopBtn.hidden = !activeAiCall;
    if (currentConfig) applyConfigToUi(root, currentConfig);
  });

  socket.on("ai:transcript", entry => {
    const log = root.querySelector("#aiTranscriptLog");
    if (!log || !entry?.text) return;
    const role = entry.role === "user" ? "user" : (entry.role === "assistant" ? "assistant" : "system");
    const prefix = role === "user" ? "Cliente: " : (role === "assistant" ? "Agente IA: " : "");
    appendChatMessage(log, role, `${prefix}${entry.text}`);
  });

  socket.on("session:state", () => {
    refreshWorkersSelect(root);
  });
}
