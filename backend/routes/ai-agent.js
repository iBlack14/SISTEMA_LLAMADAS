import multer from "multer";
import { nanoid } from "nanoid";
import { createAiAgentService } from "../services/ai/ai-agent.js";
import { createAiCallManager } from "../services/ai/ai-call-session.js";
import { ensureCampaignContact, assignSpecificContact, getActiveAttemptId, getContactByWorker } from "../services/campaigns/campaign-manager.js";

const MAX_VOICE_SAMPLE_SIZE = 15 * 1024 * 1024;
const ALLOWED_AUDIO_EXT = /\.(wav|mp3|webm|ogg|m4a|aac)$/i;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VOICE_SAMPLE_SIZE, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    const okMime = String(file.mimetype || "").toLowerCase().startsWith("audio/");
    const okExt = ALLOWED_AUDIO_EXT.test(file.originalname || "");
    if (!okMime && !okExt) {
      return cb(Object.assign(new Error("Formato de audio no compatible. Usa WAV, MP3, WebM, OGG o M4A."), { status: 400 }));
    }
    cb(null, true);
  }
});

function uploadVoiceMiddleware(req, res, next) {
  upload.single("audio")(req, res, error => {
    if (error) {
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : (Number(error.status) || 400);
      return res.status(status).json({ ok: false, error: error.message || "No se pudo recibir el audio de voz." });
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ ok: false, error: "Graba o selecciona un archivo de audio primero." });
    }
    next();
  });
}

function fail(res, error) {
  const status = Number(error.status) || 500;
  if (status >= 500) console.error("[AI_AGENT]", error);
  return res.status(status).json({ ok: false, error: error.message || "Error interno en Agente IA." });
}

export function registerAiAgent(runtime, services) {
  const { app, auth, sessions, historyGate } = runtime;
  const {
    getConnectedPhoneWorkers,
    getActivePhoneWorker,
    sendPersistedDial,
    annualBlock,
    blockedCallMessage,
    isGloballyBlocked,
    saveSoon,
    emitState,
    emitCampaignState
  } = services;

  const service = createAiAgentService(runtime);
  const callManager = createAiCallManager(runtime, services);
  runtime.aiAgent = service;
  runtime.aiCallManager = callManager;

  const base = "/api/ai-agent";

  app.get(`${base}/config`, auth.requireUser, async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const config = await service.getConfig();
      return res.json({ ok: true, config });
    } catch (error) { return fail(res, error); }
  });

  app.put(`${base}/config`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const config = await service.updateConfig(req.body || {});
      return res.json({ ok: true, config });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/voice-sample`, auth.requireUser, auth.csrf, uploadVoiceMiddleware, async (req, res) => {
    try {
      const config = await service.saveVoiceSample(
        req.file.buffer,
        req.file.originalname,
        req.file.mimetype
      );
      return res.json({ ok: true, config });
    } catch (error) { return fail(res, error); }
  });

  app.get(`${base}/voice-sample/audio`, auth.requireUser, async (_req, res) => {
    try {
      const sample = await service.getVoiceSampleBinary();
      if (!sample) return res.status(404).json({ ok: false, error: "Aún no hay muestra de voz guardada." });
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", sample.mime || "audio/wav");
      return res.send(sample.data);
    } catch (error) { return fail(res, error); }
  });

  app.delete(`${base}/voice-sample`, auth.requireUser, auth.csrf, async (_req, res) => {
    try {
      const config = await service.deleteVoiceSample();
      return res.json({ ok: true, config });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/test-chat`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const { message, history } = req.body || {};
      const reply = await service.generateAiReply({ message, history });
      return res.json({ ok: true, reply });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/test-tts`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const { text } = req.body || {};
      const { audioBuffer, contentType } = await service.synthesizeClonedSpeech(text);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", contentType || "audio/wav");
      return res.send(audioBuffer);
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/call`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const code = String(req.body?.sessionCode || "").toUpperCase().trim();
      const phoneNumber = String(req.body?.phoneNumber || "").trim();
      const contactName = String(req.body?.contactName || "").trim();
      const workerId = String(req.body?.workerId || "").trim();

      if (!code || !sessions.has(code)) {
        return res.status(400).json({ ok: false, error: "Sesión de llamadas no encontrada. Abre tu sesión primero." });
      }
      if (!services.hasDashboardAccess(req.user, code)) {
        return res.status(403).json({ ok: false, error: "Sin acceso a esta sesión." });
      }
      if (!phoneNumber) {
        return res.status(400).json({ ok: false, error: "Ingresa un número de teléfono para que llame la IA." });
      }
      if (historyGate?.blocked(code)) {
        return res.status(409).json({ ok: false, error: "El historial tiene un guardado pendiente. Espera un momento." });
      }
      if (isGloballyBlocked?.(phoneNumber)) {
        return res.status(409).json({ ok: false, error: "Número en la lista de bloqueos." });
      }
      const block = annualBlock?.(phoneNumber);
      if (block) {
        return res.status(409).json({ ok: false, error: blockedCallMessage(block) });
      }

      const session = sessions.get(code);
      const worker = workerId
        ? getConnectedPhoneWorkers(session).find(item => item.id === workerId)
        : getActivePhoneWorker(session);

      if (!worker) {
        return res.status(409).json({ ok: false, error: "No hay ningún celular conectado disponible." });
      }
      if (getContactByWorker(session, worker.id) || ["dialing", "ringing", "in_call"].includes(worker.callState)) {
        return res.status(409).json({ ok: false, error: "El equipo seleccionado tiene una llamada activa." });
      }

      const tracked = ensureCampaignContact(session, {
        id: nanoid(),
        name: contactName || `IA · ${phoneNumber}`,
        phone: phoneNumber,
        list: "Agente IA",
        targetWorkerId: worker.id
      });
      if (!tracked || !assignSpecificContact(session, worker, tracked.id)) {
        return res.status(409).json({ ok: false, error: "No se pudo asignar el contacto al equipo." });
      }

      worker.activeContactId = tracked.id;
      worker.callState = "dialing";
      session.lastNumber = phoneNumber;
      session.lastContactName = contactName || "";
      session.updatedAt = Date.now();
      saveSoon(code);

      const commandId = nanoid();
      callManager.startAiCall({
        code,
        workerId: worker.id,
        phoneSocketId: worker.socketId,
        phoneNumber,
        contactName
      });

      sendPersistedDial(code, worker.socketId, {
        action: "dial",
        phoneNumber,
        companyName: "",
        contactName: contactName || "Llamada IA",
        imageUrl: "",
        contactId: tracked.id,
        callId: getActiveAttemptId(session, worker.id),
        commandId
      });

      emitState(code);
      emitCampaignState(code);

      return res.json({
        ok: true,
        workerId: worker.id,
        workerName: worker.name,
        phoneNumber,
        commandId
      });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/call/stop`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const code = String(req.body?.sessionCode || "").toUpperCase().trim();
      const workerId = String(req.body?.workerId || "").trim();
      if (!code || !services.hasDashboardAccess(req.user, code)) {
        return res.status(403).json({ ok: false, error: "Sin acceso a esta sesión." });
      }
      const stopped = callManager.stopAiCall(code, workerId);
      return res.json({ ok: true, stopped });
    } catch (error) { return fail(res, error); }
  });
}
