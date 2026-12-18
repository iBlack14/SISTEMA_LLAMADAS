import { setTimeout as delay } from "node:timers/promises";
import { runtimeIdentity, runtimeLockName, probeRuntime, waitForRuntime } from "../services/workspace/runtime-instance.js";
import { startRecordingRetention } from "../services/calls/call-recordings.js";
import { detectWorkShift, isCurrentWorkShift } from "../services/campaigns/shift-manager.js";
import {
  ensureCampaign,
  getCampaignSnapshot,
  startCampaign,
  pauseCampaign,
  resumeCampaign,
  assignNextContact,
  assignSpecificContact,
  ensureCampaignContact,
  updateActiveCallState,
  markContactResult,
  skipActiveContact,
  holdActiveContact,
  resumeHeldContact,
  getActiveContact,
  getContactByWorker,
  getActiveAttemptId,
  setWorkerPaused,
  isWorkerPaused,
  resetCampaignForShift,
  resetCampaignOperation,
  switchWorkerList
} from "../services/campaigns/campaign-manager.js";

const RETRYABLE_MYSQL_STARTUP_ERRORS = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
  "EHOSTUNREACH", "ENETUNREACH", "PROTOCOL_CONNECTION_LOST", "ER_SERVER_SHUTDOWN"
]);

/**
 * createRuntimeLifecycle: conserva los contratos y reglas existentes.
 * Dependencias: runtime.alreadyRunning, runtime.auth, runtime.easypanel, runtime.historyGate, runtime.instanceIdentity, runtime.instancePort, runtime.network, runtime.persistence, runtime.server, runtime.sessions, runtime.shuttingDown, runtime.workspaces, services.normalizeSessionShape.
 * Se construye una vez por proceso.
 */
export function createRuntimeLifecycle(runtime, services) {
let recordingRetentionTimer;
let runtimeLockConnection = null;
let runtimeLockNameValue = "";
async function bootstrap() {
  const bootStartedAt = Date.now();
  const bootStep = (name, startedAt = Date.now()) => {
    console.info(`[BOOT] ${name} (${Date.now() - startedAt} ms)`);
  };
  console.info("[BOOT] Inicio del proceso");
  let stepStartedAt = Date.now();
  const running = await probeRuntime(runtime.instancePort, runtime.instanceIdentity);
  bootStep(`Comprobación de instancia: ${running}`, stepStartedAt);
  if (running === "same") { runtime.alreadyRunning(); process.exit(0); }
  if (running === "other") throw new Error(`El puerto ${runtime.instancePort} está ocupado por otro servicio. No se cerró ningún proceso.`);
  stepStartedAt = Date.now();
  const dbRetryUntil = stepStartedAt + 30000;
  while (!await runtime.persistence.initDb()) {
    const { lastError } = runtime.persistence.status();
    const remainingMs = dbRetryUntil - Date.now();
    if (!RETRYABLE_MYSQL_STARTUP_ERRORS.has(lastError) || remainingMs <= 0) {
      throw new Error(`No se pudo conectar a MySQL (${lastError || "DB_CONFIG_MISSING"}). Verifica el servicio MySQL y las variables DB_*.`);
    }
    const retryDelayMs = Math.min(2000, remainingMs);
    console.warn(`[BOOT] MySQL temporalmente inaccesible (${lastError}). Reintento en ${retryDelayMs} ms.`);
    await delay(retryDelayMs);
  }
  bootStep("Conexión y esquema MySQL listos", stepStartedAt);
  // Operational state is kept in memory: never run two writers on this database.
  stepStartedAt = Date.now();
  const runtimeLock = await runtime.persistence.pool.getConnection();
  bootStep("Conexión dedicada para bloqueo MySQL", stepStartedAt);
  let lock;
  const lockName = runtimeLockName(process.env);
  const retryUntil = Date.now() + 30000;
  do {
    const [[legacyLock]] = await runtimeLock.query("SELECT IS_USED_LOCK('sistema_llamadas_runtime') AS owner");
    const [[result]] = legacyLock.owner
      ? [[{ acquired: 0 }]]
      : await runtimeLock.query("SELECT GET_LOCK(?,0) AS acquired", [lockName]);
    lock = result;
    if (Number(lock.acquired) === 1) break;
    if (Date.now() >= retryUntil) break;
    await new Promise(resolve => setTimeout(resolve, 2000));
  } while (true);
  bootStep(`Bloqueo exclusivo MySQL ${Number(lock.acquired) === 1 ? "obtenido" : "no obtenido"}`, stepStartedAt);
  if (Number(lock.acquired) !== 1) {
    runtimeLock.release();
    if (await waitForRuntime(runtime.instancePort, runtime.instanceIdentity) === "same") { runtime.alreadyRunning(); process.exit(0); }
    throw new Error(`No se pudo obtener el bloqueo exclusivo de MySQL para ${process.env.DB_HOST}:${process.env.DB_PORT || 3306}/${process.env.DB_NAME}. Otra instancia sigue escribiendo en esa base; se evitó iniciar un segundo escritor.`);
  }
  runtimeLockConnection = runtimeLock;
  runtimeLockNameValue = lockName;
  // MySQL releases this dedicated connection's lock when the process exits.
  stepStartedAt = Date.now();
  runtime.sessions = await runtime.persistence.load();
  bootStep(`Carga de sesiones (${runtime.sessions.size})`, stepStartedAt);
  stepStartedAt = Date.now();
  await services.loadDialExclusions();
  bootStep("Exclusiones de marcación cargadas", stepStartedAt);
  if (process.env.AUTO_NORMALIZE_CONTACT_BOOKS === "1") {
    stepStartedAt = Date.now();
    await runtime.persistence.normalizeContactBooks(runtime.sessions);
    bootStep("Normalización automática de contactos", stepStartedAt);
  }
  runtime.auth.pool = runtime.persistence.pool;
  stepStartedAt = Date.now();
  await runtime.auth.initialize();
  bootStep("Autenticación inicializada", stepStartedAt);
  runtime.network.pool = runtime.persistence.pool;
  stepStartedAt = Date.now();
  await runtime.network.initialize();
  bootStep("Monitor de red inicializado", stepStartedAt);
  // Socket IDs and live calls cannot survive a backend restart. Return every
  // interrupted assignment to the retry queue so campaigns never stay stuck.
  const workShift = detectWorkShift();
  let hadInterruptedAssignments = false;
  for (const [code, loadedSession] of runtime.sessions.entries()) {
    const session = services.normalizeSessionShape(loadedSession);
    runtime.sessions.set(code, session);
    const campaign = ensureCampaign(session);
    if (process.env.CALL_AUTO_RESUME_ENABLED !== "0" && campaign.status === "running"
        && isCurrentWorkShift(session, workShift) && campaign.contacts.length) {
      await services.ensureContactBook(code);
    }
    const activeWorkers = Object.keys(campaign.assignments || {});
    if (activeWorkers.length > 0) hadInterruptedAssignments = true;
    for (const workerId of activeWorkers) {
      skipActiveContact(session, workerId);
    }
    session.callState = "idle";
  }
  services.synchronizeGlobalBlockedNumbers();
  // Bound every active call: a device that never reports a terminal state is
  // force-finalized and released instead of blocking its worker forever.
  services.startCallWatchdog?.();
  runtime.persistence.startBackups();
  recordingRetentionTimer = startRecordingRetention(runtime.persistence.pool);
  runtime.network.start();
  setInterval(() => runtime.historyGate.retryPending().catch(error => {
    console.error("[HISTORY] Reintento pendiente:", error.code || "STORAGE_UNAVAILABLE");
  }), 10000).unref();
  console.log(`[ARRANQUE] Sesiones cargadas=${runtime.sessions.size} modo=${runtime.persistence.status().mode}`);
  stepStartedAt = Date.now();
  await runtime.workspaces.sweep();
  bootStep("Limpieza de espacios de trabajo", stepStartedAt);

  const port = Number(process.env.PORT || 3000);
  const host = runtime.easypanel ? "0.0.0.0" : process.env.AUTH_LOCAL_ISOLATED === "1" ? process.env.HOST || "127.0.0.1" : "127.0.0.1";
  runtime.server.listen(port, host, () => {
    bootStep(`Servidor escuchando en ${host}:${port}; arranque total ${Date.now() - bootStartedAt} ms`, bootStartedAt);
    console.log(`[ARRANQUE] API y llamadas escuchando en ${host}:${port}`);
    // Persistir en segundo plano solo si se liberaron asignaciones interrumpidas,
    // sin bloquear la apertura del puerto 3000 ni provocar 502 Bad Gateway en EasyPanel.
    if (runtime.sessions.size > 0 && hadInterruptedAssignments) {
      const saveStartedAt = Date.now();
      runtime.persistence.save(runtime.sessions)
        .then(() => bootStep("Guardado inicial de sesiones (segundo plano)", saveStartedAt))
        .catch(error => console.error("[BOOT] Error en guardado inicial en segundo plano:", error));
    }
  });
}

async function releaseRuntimeLock() {
  const conn = runtimeLockConnection;
  runtimeLockConnection = null;
  if (!conn) return;
  try {
    if (runtimeLockNameValue) {
      await Promise.race([conn.query("SELECT RELEASE_LOCK(?)", [runtimeLockNameValue]), delay(1500)]);
    }
  } catch { /* ignore */ }
  try { conn.destroy(); } catch { /* ignore */ }
}

async function gracefulShutdown(signal) {
  if (runtime.shuttingDown) return;
  runtime.shuttingDown = true;
  clearInterval(recordingRetentionTimer);
  services.stopCallWatchdog?.();
  console.log(`[SHUTDOWN] ${signal}: guardando sesiones...`);
  try {
    await Promise.race([runtime.persistence.save(runtime.sessions), delay(6000)]);
  } catch (error) { console.error("No se pudieron guardar las sesiones al cerrar:", error); }
  await releaseRuntimeLock();
  runtime.server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 4000).unref();
}
return { bootstrap, gracefulShutdown };
}
