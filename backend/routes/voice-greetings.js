import multer from "multer";
import { createVoiceGreetingsService, getPeruHour, getVoiceAudioContentType, isValidVoiceAudioSignature, VOICE_SLOTS } from "../services/calls/voice-greetings.js";

const ALLOWED_AUDIO_EXTENSIONS = /\.(mp3|wav|m4a|ogg|aac)$/i;
const MAX_AUDIO_SIZE = 5 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_SIZE, files: 1, fields: 5 },
  fileFilter: (req, file, cb) => {
    const okMime = String(file.mimetype || "").toLowerCase().startsWith("audio/");
    const okExt = ALLOWED_AUDIO_EXTENSIONS.test(file.originalname || "");
    if (!okMime && !okExt) {
      return cb(Object.assign(new Error("Solo se permiten archivos de audio (MP3, WAV, M4A, OGG, AAC)."), { status: 400 }));
    }
    cb(null, true);
  }
});

function uploadSingleAudio(req, res, next) {
  upload.single("audio")(req, res, error => {
    if (error) {
      const status = error.code === "LIMIT_FILE_SIZE" ? 413 : (Number(error.status) || 400);
      return res.status(status).json({ ok: false, error: error.message || "No se pudo recibir el audio." });
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ ok: false, error: "Selecciona un archivo de audio." });
    }
    next();
  });
}

function isValidPairingToken(session, token) {
  const candidate = String(token || "").trim();
  if (!session || !candidate) return false;
  if (session.pairingToken && session.pairingToken === candidate) return true;
  return (session.pairingSlots || []).some(slot => slot.token && slot.token === candidate);
}

function fail(res, error) {
  const status = Number(error.status) || 500;
  if (status >= 500) console.error("[VOICE_GREETINGS]", error);
  return res.status(status).json({ ok: false, error: error.message || "No se pudo completar la operación." });
}

export function registerVoiceGreetings(runtime) {
  const { app, auth } = runtime;
  const service = createVoiceGreetingsService(runtime);
  const base = "/api/voice-greetings";
  runtime.voiceGreetings = service;

  app.get(base, auth.requireUser, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const [profiles, devices] = await Promise.all([
        service.listProfiles(),
        service.listDeviceAssignments()
      ]);
      return res.json({
        ok: true,
        peruHour: getPeruHour(),
        profiles,
        devices
      });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/profiles`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const profile = await service.createProfile(req.body || {});
      return res.status(201).json({ ok: true, profile });
    } catch (error) { return fail(res, error); }
  });

  app.put(`${base}/profiles/:id`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const profile = await service.updateProfile(req.params.id, req.body || {});
      void service.emitToAllPhones();
      return res.json({ ok: true, profile });
    } catch (error) { return fail(res, error); }
  });

  app.delete(`${base}/profiles/:id`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const result = await service.deleteProfile(req.params.id);
      void service.emitToAllPhones();
      return res.json({ ok: true, ...result });
    } catch (error) { return fail(res, error); }
  });

  app.post(`${base}/profiles/:id/audio/:slot`, auth.requireUser, auth.csrf, uploadSingleAudio, async (req, res) => {
    try {
      const slot = String(req.params.slot || "").trim().toLowerCase();
      if (!VOICE_SLOTS.includes(slot)) {
        return res.status(400).json({ ok: false, error: "Tramo inválido (morning, afternoon o night)." });
      }
      const profile = await service.saveProfileAudio(req.params.id, slot, {
        filename: req.file.originalname,
        buffer: req.file.buffer
      });
      void service.emitToAllPhones();
      return res.json({ ok: true, profile });
    } catch (error) { return fail(res, error); }
  });

  app.delete(`${base}/profiles/:id/audio/:slot`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const slot = String(req.params.slot || "").trim().toLowerCase();
      const profile = await service.clearProfileAudio(req.params.id, slot);
      void service.emitToAllPhones();
      return res.json({ ok: true, profile });
    } catch (error) { return fail(res, error); }
  });

  app.get(`${base}/profiles/:id/audio/:slot`, auth.requireUser, async (req, res) => {
    try {
      const slot = String(req.params.slot || "").trim().toLowerCase();
      const audio = await service.getProfileAudio(req.params.id, slot);
      if (!audio) return res.status(404).json({ ok: false, error: "No hay audio personalizado en este tramo." });
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", getVoiceAudioContentType(audio.filename));
      return res.send(audio.buffer);
    } catch (error) { return fail(res, error); }
  });

  app.put(`${base}/assignments/:deviceId`, auth.requireUser, auth.csrf, async (req, res) => {
    try {
      const deviceId = decodeURIComponent(String(req.params.deviceId || ""));
      const assignment = await service.assignDeviceProfile(deviceId, req.body?.profileId);
      void service.emitToAllPhones(assignment.deviceId);
      return res.json({ ok: true, assignment });
    } catch (error) { return fail(res, error); }
  });

  app.get("/api/session/:code/voice-audio/:profileId/:slot", async (req, res) => {
    const code = String(req.params.code || "").toUpperCase().trim();
    const session = runtime.sessions.get(code);
    const slot = String(req.params.slot || "").trim().toLowerCase();
    const profileId = Number(req.params.profileId);
    if (!Number.isInteger(profileId) || profileId <= 0 || !VOICE_SLOTS.includes(slot)) {
      return res.status(400).json({ ok: false, error: "Saludo inválido." });
    }
    const signature = String(req.query.sig || "").trim();
    const token = String(req.headers["x-pairing-token"] || "").trim();
    const signedUrl = isValidVoiceAudioSignature(session, code, profileId, slot, signature);
    if (!signedUrl && !isValidPairingToken(session, token)) {
      return res.status(401).json({ ok: false, error: "Token inválido para descargar saludo" });
    }
    try {
      const audio = await service.getProfileAudio(profileId, slot);
      if (!audio) return res.status(404).json({ ok: false, error: "Audio no encontrado" });
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("ETag", `"${audio.sha256}"`);
      res.setHeader("Content-Type", getVoiceAudioContentType(audio.filename));
      return res.send(audio.buffer);
    } catch (error) { return fail(res, error); }
  });
}
