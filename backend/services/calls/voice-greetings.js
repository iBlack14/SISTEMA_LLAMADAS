import crypto from "crypto";

export const VOICE_SLOTS = ["morning", "afternoon", "night"];
export const VOICE_MODES = ["auto", "morning", "afternoon", "night"];

export function getVoiceAudioContentType(filename) {
  const extension = String(filename || "").split(".").pop()?.toLowerCase();
  return ({
    mp3: "audio/mpeg",
    wav: "audio/wav",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    aac: "audio/aac"
  })[extension] || "application/octet-stream";
}

const PROFILES_TABLE = `CREATE TABLE IF NOT EXISTS vc_voice_profiles (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'auto',
  afternoon_hour TINYINT UNSIGNED NOT NULL DEFAULT 13,
  night_hour TINYINT UNSIGNED NOT NULL DEFAULT 18,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  morning_filename VARCHAR(255) NOT NULL DEFAULT '',
  morning_sha256 CHAR(64) NOT NULL DEFAULT '',
  morning_data MEDIUMBLOB NULL,
  afternoon_filename VARCHAR(255) NOT NULL DEFAULT '',
  afternoon_sha256 CHAR(64) NOT NULL DEFAULT '',
  afternoon_data MEDIUMBLOB NULL,
  night_filename VARCHAR(255) NOT NULL DEFAULT '',
  night_sha256 CHAR(64) NOT NULL DEFAULT '',
  night_data MEDIUMBLOB NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`;

const ASSIGNMENTS_TABLE = `CREATE TABLE IF NOT EXISTS vc_device_voice_assignments (
  device_id VARCHAR(128) PRIMARY KEY,
  profile_id INT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`;

function normalizeMode(value) {
  const mode = String(value || "auto").trim().toLowerCase();
  return VOICE_MODES.includes(mode) ? mode : "auto";
}

function normalizeHour(value, fallback) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 23) return fallback;
  return num;
}

function serializeProfile(row) {
  return {
    id: Number(row.id),
    name: String(row.name || ""),
    mode: normalizeMode(row.mode),
    afternoonHour: Number(row.afternoon_hour ?? 13),
    nightHour: Number(row.night_hour ?? 18),
    isDefault: Boolean(row.is_default),
    updatedAt: row.updated_at || null,
    tracks: {
      morning: {
        hasCustom: Boolean(row.morning_sha256),
        filename: String(row.morning_filename || ""),
        sha256: String(row.morning_sha256 || "")
      },
      afternoon: {
        hasCustom: Boolean(row.afternoon_sha256),
        filename: String(row.afternoon_filename || ""),
        sha256: String(row.afternoon_sha256 || "")
      },
      night: {
        hasCustom: Boolean(row.night_sha256),
        filename: String(row.night_filename || ""),
        sha256: String(row.night_sha256 || "")
      }
    }
  };
}

/**
 * Firma estable para descargar el saludo desde la APK. El token de vinculación
 * rota en cada conexión, así que la URL del audio no puede depender de él: si
 * la APK recibe la configuración justo antes de guardar el token rotado, la
 * descarga fallaba con 401 y el celular volvía al audio integrado.
 */
export function createVoiceAudioSignature(dashboardToken, sessionCode, profileId, slot) {
  const key = String(dashboardToken || "");
  if (!key) return "";
  return crypto.createHmac("sha256", key)
    .update(`${String(sessionCode || "").toUpperCase()}:${Number(profileId)}:${String(slot || "").toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);
}

export function isValidVoiceAudioSignature(session, sessionCode, profileId, slot, signature) {
  const expected = createVoiceAudioSignature(session?.dashboardToken, sessionCode, profileId, slot);
  const candidate = String(signature || "").trim();
  if (!expected || !candidate || expected.length !== candidate.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(candidate));
}

export function getVoiceDownloadToken(session, deviceId) {
  const cleanDeviceId = String(deviceId || "").trim();
  const worker = session?.phoneWorkers?.find(item => String(item.id || "").trim() === cleanDeviceId);
  const slot = (session?.pairingSlots || []).find(item =>
    item.id === worker?.pairingSlotId || item.deviceId === cleanDeviceId
  );
  return String(slot?.token || session?.pairingToken || "");
}

export function getPeruHour() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Lima",
    hour: "2-digit",
    hour12: false
  }).formatToParts(new Date());
  const hourPart = parts.find(p => p.type === "hour")?.value || "0";
  const parsed = Number(hourPart);
  return parsed === 24 ? 0 : parsed;
}

export function createVoiceGreetingsService(runtime) {
  let schemaReady = false;
  let schemaPromise = null;

  function requirePool() {
    const pool = runtime.persistence?.pool;
    if (!pool) throw Object.assign(new Error("MySQL no está disponible."), { status: 503 });
    return pool;
  }

  async function ensureSchema() {
    const pool = requirePool();
    if (schemaReady) return pool;
    if (!schemaPromise) {
      schemaPromise = (async () => {
        await pool.query(PROFILES_TABLE);
        await pool.query(ASSIGNMENTS_TABLE);
        const [rows] = await pool.query(
          "SELECT id, is_default, morning_sha256, afternoon_sha256, night_sha256 FROM vc_voice_profiles ORDER BY is_default DESC, id ASC"
        );
        if (!rows.length) {
          await pool.query(
            "INSERT INTO vc_voice_profiles (name, mode, afternoon_hour, night_hour, is_default) VALUES (?, 'auto', 13, 18, 1)",
            ["Voz Principal"]
          );
        } else {
          // Clean up duplicate default rows if created by a concurrent first-boot race.
          const defaultRows = rows.filter(r => r.is_default);
          if (defaultRows.length > 1) {
            const keepId = defaultRows[0].id;
            for (const extra of defaultRows.slice(1)) {
              if (!extra.morning_sha256 && !extra.afternoon_sha256 && !extra.night_sha256) {
                await pool.execute("UPDATE vc_device_voice_assignments SET profile_id=? WHERE profile_id=?", [keepId, extra.id]);
                await pool.execute("DELETE FROM vc_voice_profiles WHERE id=?", [extra.id]);
              }
            }
          }
        }
        schemaReady = true;
      })().finally(() => {
        schemaPromise = null;
      });
    }
    await schemaPromise;
    return pool;
  }

  async function listProfiles() {
    const pool = await ensureSchema();
    const [rows] = await pool.query(
      `SELECT id, name, mode, afternoon_hour, night_hour, is_default,
              morning_filename, morning_sha256,
              afternoon_filename, afternoon_sha256,
              night_filename, night_sha256, updated_at
         FROM vc_voice_profiles
        ORDER BY is_default DESC, id ASC`
    );
    return rows.map(serializeProfile);
  }

  async function getDefaultProfile() {
    const profiles = await listProfiles();
    return profiles.find(p => p.isDefault) || profiles[0];
  }

  async function createProfile({ name, mode = "auto", afternoonHour = 13, nightHour = 18 }) {
    const pool = await ensureSchema();
    const cleanName = String(name || "").trim().slice(0, 100);
    if (!cleanName) throw Object.assign(new Error("El nombre del perfil es obligatorio."), { status: 400 });
    const safeMode = normalizeMode(mode);
    const safeAfter = normalizeHour(afternoonHour, 13);
    const safeNight = normalizeHour(nightHour, 18);
    if (safeNight <= safeAfter) {
      throw Object.assign(new Error("La hora de noche debe ser mayor que la hora de tarde."), { status: 400 });
    }
    const [result] = await pool.execute(
      "INSERT INTO vc_voice_profiles (name, mode, afternoon_hour, night_hour, is_default) VALUES (?, ?, ?, ?, 0)",
      [cleanName, safeMode, safeAfter, safeNight]
    );
    const profiles = await listProfiles();
    return profiles.find(p => p.id === Number(result.insertId));
  }

  async function updateProfile(id, { name, mode, afternoonHour, nightHour, isDefault }) {
    const pool = await ensureSchema();
    const profileId = Number(id);
    const profiles = await listProfiles();
    const current = profiles.find(p => p.id === profileId);
    if (!current) throw Object.assign(new Error("Perfil no encontrado."), { status: 404 });

    const cleanName = name !== undefined ? String(name).trim().slice(0, 100) : current.name;
    if (!cleanName) throw Object.assign(new Error("El nombre del perfil es obligatorio."), { status: 400 });
    const safeMode = mode !== undefined ? normalizeMode(mode) : current.mode;
    const safeAfter = afternoonHour !== undefined ? normalizeHour(afternoonHour, current.afternoonHour) : current.afternoonHour;
    const safeNight = nightHour !== undefined ? normalizeHour(nightHour, current.nightHour) : current.nightHour;
    if (safeNight <= safeAfter) {
      throw Object.assign(new Error("La hora de noche debe ser mayor que la hora de tarde."), { status: 400 });
    }

    if (isDefault) {
      await pool.query("UPDATE vc_voice_profiles SET is_default = 0");
    }
    const nextDefault = isDefault ? 1 : (current.isDefault ? 1 : 0);
    await pool.execute(
      `UPDATE vc_voice_profiles
          SET name=?, mode=?, afternoon_hour=?, night_hour=?, is_default=?
        WHERE id=?`,
      [cleanName, safeMode, safeAfter, safeNight, nextDefault, profileId]
    );
    const updated = await listProfiles();
    return updated.find(p => p.id === profileId);
  }

  async function deleteProfile(id) {
    const pool = await ensureSchema();
    const profileId = Number(id);
    const profiles = await listProfiles();
    const current = profiles.find(p => p.id === profileId);
    if (!current) throw Object.assign(new Error("Perfil no encontrado."), { status: 404 });
    if (current.isDefault || profiles.length <= 1) {
      throw Object.assign(new Error("No se puede eliminar el perfil por defecto."), { status: 400 });
    }
    const fallback = profiles.find(p => p.id !== profileId && p.isDefault) || profiles.find(p => p.id !== profileId);
    await pool.execute("UPDATE vc_device_voice_assignments SET profile_id=? WHERE profile_id=?", [fallback.id, profileId]);
    await pool.execute("DELETE FROM vc_voice_profiles WHERE id=?", [profileId]);
    return { deletedId: profileId, fallbackId: fallback.id };
  }

  async function saveProfileAudio(id, slot, { filename, buffer }) {
    const pool = await ensureSchema();
    if (!VOICE_SLOTS.includes(slot)) throw Object.assign(new Error("Tramo inválido."), { status: 400 });
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error("Archivo de audio vacío."), { status: 400 });
    const profileId = Number(id);
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    const cleanFilename = String(filename || `${slot}.mp3`).replace(/[^\w.\-áéíóúñÁÉÍÓÚÑ ]+/g, "_").slice(0, 255);
    const [result] = await pool.execute(
      `UPDATE vc_voice_profiles
          SET ${slot}_filename=?, ${slot}_sha256=?, ${slot}_data=?
        WHERE id=?`,
      [cleanFilename, sha256, buffer, profileId]
    );
    if (!result.affectedRows) throw Object.assign(new Error("Perfil no encontrado."), { status: 404 });
    const profiles = await listProfiles();
    return profiles.find(p => p.id === profileId);
  }

  async function clearProfileAudio(id, slot) {
    const pool = await ensureSchema();
    if (!VOICE_SLOTS.includes(slot)) throw Object.assign(new Error("Tramo inválido."), { status: 400 });
    const profileId = Number(id);
    const [result] = await pool.execute(
      `UPDATE vc_voice_profiles
          SET ${slot}_filename='', ${slot}_sha256='', ${slot}_data=NULL
        WHERE id=?`,
      [profileId]
    );
    if (!result.affectedRows) throw Object.assign(new Error("Perfil no encontrado."), { status: 404 });
    const profiles = await listProfiles();
    return profiles.find(p => p.id === profileId);
  }

  async function getProfileAudio(id, slot) {
    const pool = await ensureSchema();
    if (!VOICE_SLOTS.includes(slot)) throw Object.assign(new Error("Tramo inválido."), { status: 400 });
    const profileId = Number(id);
    const [[row]] = await pool.query(
      `SELECT ${slot}_filename AS filename, ${slot}_sha256 AS sha256, ${slot}_data AS data
         FROM vc_voice_profiles WHERE id=?`,
      [profileId]
    );
    if (!row || !row.data || !row.sha256) return null;
    return {
      filename: String(row.filename || `${slot}.mp3`),
      sha256: String(row.sha256),
      buffer: row.data
    };
  }

  async function listDeviceAssignments() {
    const pool = await ensureSchema();
    const defaultProfile = await getDefaultProfile();
    const [assignmentRows] = await pool.query("SELECT device_id, profile_id FROM vc_device_voice_assignments");
    const assignmentMap = new Map(assignmentRows.map(r => [String(r.device_id), Number(r.profile_id)]));

    let dbDevices = [];
    try {
      const [rows] = await pool.query(
        `SELECT device_id, position, display_id, device_name, session_code, connected
           FROM admin_network_devices
          ORDER BY position ASC, device_name ASC`
      );
      dbDevices = rows;
    } catch {
      dbDevices = [];
    }

    const byId = new Map();
    for (const row of dbDevices) {
      const id = String(row.device_id || "").trim();
      if (!id) continue;
      const pos = Number(row.position) || 0;
      byId.set(id, {
        deviceId: id,
        position: pos ? String(pos).padStart(2, "0") : "",
        displayId: row.display_id ? String(row.display_id) : "",
        deviceName: String(row.device_name || id),
        sessionCode: String(row.session_code || ""),
        connected: Boolean(row.connected),
        appVersion: "",
        appVersionCode: 0,
        greetingSupport: false,
        greetingStatus: null,
        profileId: assignmentMap.get(id) || defaultProfile.id
      });
    }

    for (const [code, session] of runtime.sessions || []) {
      for (const worker of session.phoneWorkers || []) {
        const id = String(worker.id || "").trim();
        if (!id) continue;
        const existing = byId.get(id);
        const liveConnected = Boolean(worker.connected && worker.socketId);
        if (existing) {
          existing.connected = existing.connected || liveConnected;
          if (!existing.sessionCode) existing.sessionCode = code;
          if (worker.name) existing.deviceName = worker.name;
          existing.appVersion = String(worker.appVersion || existing.appVersion || "");
          existing.appVersionCode = Number(worker.appVersionCode) || existing.appVersionCode || 0;
          existing.greetingSupport = Boolean(worker.greetingSupport) || Boolean(existing.greetingSupport);
          existing.greetingStatus = worker.greetingStatus || existing.greetingStatus || null;
        } else {
          byId.set(id, {
            deviceId: id,
            position: String(runtime.network?.positionFor?.(id) || ""),
            displayId: String(runtime.network?.displayIdFor?.(id) || ""),
            deviceName: String(worker.name || id),
            sessionCode: code,
            connected: liveConnected,
            appVersion: String(worker.appVersion || ""),
            appVersionCode: Number(worker.appVersionCode) || 0,
            greetingSupport: Boolean(worker.greetingSupport),
            greetingStatus: worker.greetingStatus || null,
            profileId: assignmentMap.get(id) || defaultProfile.id
          });
        }
      }
    }

    return [...byId.values()].sort((a, b) => {
      const posA = Number(a.position) || 999999;
      const posB = Number(b.position) || 999999;
      if (posA !== posB) return posA - posB;
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return a.deviceName.localeCompare(b.deviceName);
    });
  }

  async function assignDeviceProfile(deviceId, profileId) {
    const pool = await ensureSchema();
    const cleanDeviceId = String(deviceId || "").trim().slice(0, 128);
    if (!cleanDeviceId) throw Object.assign(new Error("deviceId requerido."), { status: 400 });
    const parsedProfileId = Number(profileId);
    const profiles = await listProfiles();
    const target = profiles.find(p => p.id === parsedProfileId);
    if (!target) throw Object.assign(new Error("Perfil de voz no encontrado."), { status: 404 });

    await pool.execute(
      `INSERT INTO vc_device_voice_assignments (device_id, profile_id)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE profile_id=VALUES(profile_id)`,
      [cleanDeviceId, parsedProfileId]
    );
    return { deviceId: cleanDeviceId, profileId: parsedProfileId };
  }

  async function getDeviceConfig(deviceId, sessionCode = "") {
    const pool = await ensureSchema();
    const profiles = await listProfiles();
    const defaultProfile = profiles.find(p => p.isDefault) || profiles[0];
    let assignedId = defaultProfile.id;
    const cleanDeviceId = String(deviceId || "").trim();
    if (cleanDeviceId) {
      const [[row]] = await pool.query(
        "SELECT profile_id FROM vc_device_voice_assignments WHERE device_id=?",
        [cleanDeviceId]
      );
      if (row && profiles.some(p => p.id === Number(row.profile_id))) {
        assignedId = Number(row.profile_id);
      }
    }
    const profile = profiles.find(p => p.id === assignedId) || defaultProfile;
    const session = sessionCode ? runtime.sessions?.get(sessionCode) : null;
    const buildTrack = slot => {
      const track = profile.tracks[slot];
      const signature = createVoiceAudioSignature(session?.dashboardToken, sessionCode, profile.id, slot);
      return {
        hasCustom: track.hasCustom,
        filename: track.filename,
        sha256: track.sha256,
        path: track.hasCustom && sessionCode
          ? `/api/session/${encodeURIComponent(sessionCode)}/voice-audio/${profile.id}/${slot}${signature ? `?sig=${signature}` : ""}`
          : ""
      };
    };
    return {
      profileId: profile.id,
      profileName: profile.name,
      downloadToken: getVoiceDownloadToken(session, cleanDeviceId),
      mode: profile.mode,
      afternoonHour: profile.afternoonHour,
      nightHour: profile.nightHour,
      tracks: {
        morning: buildTrack("morning"),
        afternoon: buildTrack("afternoon"),
        night: buildTrack("night")
      }
    };
  }

  async function emitToSocket(socket, sessionCode, deviceId) {
    try {
      if (!socket?.connected) return;
      const config = await getDeviceConfig(deviceId, sessionCode);
      socket.emit("greeting:config", config);
    } catch (error) {
      console.warn("[VOICE_GREETINGS] No se pudo enviar greeting:config:", error.message);
    }
  }

  async function emitToAllPhones(filterDeviceId = "") {
    const io = runtime.io;
    if (!io) return;
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data?.role !== "phone") continue;
      const code = String(socket.data.code || "").trim();
      const session = code ? runtime.sessions?.get(code) : null;
      const worker = session?.phoneWorkers?.find(w => w.socketId === socket.id);
      const deviceId = String(worker?.id || "").trim();
      if (filterDeviceId && deviceId !== filterDeviceId) continue;
      await emitToSocket(socket, code, deviceId);
    }
  }

  return {
    listProfiles,
    createProfile,
    updateProfile,
    deleteProfile,
    saveProfileAudio,
    clearProfileAudio,
    getProfileAudio,
    listDeviceAssignments,
    assignDeviceProfile,
    getDeviceConfig,
    emitToSocket,
    emitToAllPhones
  };
}
