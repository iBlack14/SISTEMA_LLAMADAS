import { nanoid } from "nanoid";
import compression from "compression";
import { selectPendingReportContacts } from "../services/reports/report-selection.js";
import { queryMysqlCalendarDates, queryMysqlReportsBySession, mergeArchiveAndMysqlReports } from "../services/reports/mysql-reports.js";
import { normalizeBook, withProgress, uncalledContacts, excludeCalledPending, excludeBlockedPending, annualPhoneBlocks } from "../services/campaigns/contact-book.js";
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

/**
 * registerReports: conserva los contratos y reglas existentes.
 * Dependencias: runtime.app, runtime.persistence, runtime.sessions, services.annualBlock, services.archiveCurrentCampaign, services.blockedCallMessage, services.dispatchCampaignCalls, services.emitCampaignState, services.emitState, services.hasDashboardAccess, services.reportData.
 * Se construye una vez por proceso.
 */
export function registerReports(runtime, services) {
// Cache breve por consulta: repetir la misma búsqueda no vuelve a hidratar reportes.
// Guarda el JSON serializado y con límite de bytes para que varias vistas de
// administrador con miles de contactos no consuman el heap del proceso.
const reportsCache = new Map();
const REPORTS_CACHE_MAX_ENTRIES = 6;
const REPORTS_CACHE_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const REPORTS_CACHE_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
let reportsCacheBytes = 0;
function deleteReportsCacheEntry(key) {
  const entry = reportsCache.get(key);
  if (!entry) return;
  reportsCache.delete(key);
  reportsCacheBytes -= entry.bytes;
}
function cacheReportsPayload(key, payload) {
  deleteReportsCacheEntry(key);
  const bytes = Buffer.byteLength(payload);
  if (bytes > REPORTS_CACHE_MAX_ENTRY_BYTES) return;
  const now = Date.now();
  for (const [cachedKey, entry] of reportsCache) {
    if (now - entry.at >= 120000) deleteReportsCacheEntry(cachedKey);
  }
  while (reportsCache.size && (reportsCache.size >= REPORTS_CACHE_MAX_ENTRIES ||
      reportsCacheBytes + bytes > REPORTS_CACHE_MAX_TOTAL_BYTES)) {
    deleteReportsCacheEntry(reportsCache.keys().next().value);
  }
  reportsCache.set(key, { at: now, payload, bytes });
  reportsCacheBytes += bytes;
}
// Se registra antes de las rutas de reportes: la compresión global de estáticos
// se instala después y no alcanza a estas respuestas JSON grandes.
runtime.app.use(
  ["/api/reports/all", "/api/session/:code/reports/daily", "/api/session/:code/reports/attempts"],
  compression({ threshold: 1024 })
);
runtime.app.get("/api/session/:code/reports/attempts", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  if (!services.hasDashboardAccess(req, session)) return res.status(403).json({ ok: false, error: "Acceso no autorizado" });
  const from = String(req.query.from || ""), to = String(req.query.to || "");
  const valid = value => !value || (value.length === 10 &&
    Number.isFinite(Date.parse(value + "T00:00:00Z")) && new Date(value + "T00:00:00Z").toISOString().slice(0,10) === value);
  if (!valid(from) || !valid(to) || (from && to && from > to)) {
    return res.status(400).json({ ok: false, error: "Rango de fechas inválido" });
  }
  try {
    const rows = await runtime.persistence.getCallAttempts(code, { from, to, phone: String(req.query.phone || "") });
    return res.json({ ok: true, rows, storage: runtime.persistence.status() });
  } catch (error) {
    return res.status(503).json({ ok: false, error: "No se pudo consultar el historial guardado. Intenta nuevamente.", storage: runtime.persistence.status() });
  }
});

runtime.app.get("/api/session/:code/reports/daily", async (req, res) => {
  const code = String(req.params.code || "")
    .toUpperCase().trim();

  const session = runtime.sessions.get(code);

  if (!session) {
    return res.status(404).json({
      ok: false,
      error: "Sesion no encontrada"
    });
  }

  const date = String(req.query.date || "");
  const from = String(req.query.from || "");
  const to = String(req.query.to || "");

  if ((date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) ||
      (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
      Boolean(from) !== Boolean(to) ||
      (from && to && from > to) ||
      (date && (from || to))) {
    return res.status(400).json({
      ok: false,
      error: "Fecha invalida"
    });
  }

  // Solo el rango pedido y las cabeceras de turno: la vista diaria no necesita
  // campañas ni el resto del archivo histórico.
  try {
    await Promise.all([
      runtime.persistence.loadShiftHeaders(code, session),
      runtime.persistence.loadReportArchiveRange(code, session, { date, from, to })
    ]);
  }
  catch { return res.status(503).json({ ok: false, error: "No se pudo cargar el historial de reportes." }); }

  const archiveReports = services.reportData(session, from && to ? { from, to } : date);
  let mysqlBySession = new Map();
  if (runtime.persistence?.pool) {
    try {
      mysqlBySession = await queryMysqlReportsBySession(runtime.persistence.pool, {
        sessionCodes: [code],
        date,
        from,
        to,
        context: services.createReportContext?.() || { restrictions: new Map(), blocked: new Set() },
        positionFor: workerId => runtime.network?.positionFor?.(workerId) || ""
      });
    } catch (error) {
      console.warn("[REPORTS] Consulta directa MySQL falló:", error.code || error.message);
      return res.status(503).json({ ok: false, error: "No se pudo consultar el historial en MySQL. Intenta nuevamente." });
    }
  }
  const reports = mergeArchiveAndMysqlReports(archiveReports, mysqlBySession.get(code) || []).map(report => ({
    ...report,
    sessionCode: code,
    rows: (report.rows || []).map(row => ({
      ...row,
      sessionCode: code
    }))
  }));

  return res.json({
    ok: true,
    reports
  });
});

// Marcas del calendario: solo fecha y conteo, sin hidratar reportes completos.
runtime.app.get("/api/session/:code/reports/calendar", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  const year = String(req.query.year || "");
  if (year && !/^\d{4}$/.test(year)) return res.status(400).json({ ok: false, error: "Año invalido" });
  // Las marcas solo necesitan la cabecera de cada reporte, que ya está en memoria:
  // no hace falta hidratar contactos ni intentos para dibujar el calendario.
  const dates = services.calendarReportDates(session, year);
  if (runtime.persistence?.pool) {
    try {
      const mysqlDates = await queryMysqlCalendarDates(runtime.persistence.pool, { sessionCodes: [code], year });
      for (const [d, count] of Object.entries(mysqlDates)) {
        dates[d] = Math.max(dates[d] || 0, count);
      }
    } catch {
      return res.status(503).json({ ok: false, error: "No se pudieron cargar las fechas del calendario." });
    }
  }
  return res.json({ ok: true, dates });
});

// Vista de administrador: consolida los reportes de todas las cuentas.
runtime.app.get("/api/reports/all", runtime.auth.requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const requestStartedAt = performance.now();
  const date = String(req.query.date || "");
  const from = String(req.query.from || "");
  const to = String(req.query.to || "");
  const userId = String(req.query.userId || "");
  if ((date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) ||
      (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
      Boolean(from) !== Boolean(to) ||
      (from && to && from > to) ||
      (date && (from || to))) {
    return res.status(400).json({ ok: false, error: "Fecha invalida" });
  }
  try {
    const usersQueryStartedAt = performance.now();
    const [users] = await runtime.auth.pool.query(`
      SELECT u.id,u.username,w.session_code
      FROM auth_users u
      LEFT JOIN auth_user_workspaces w ON w.user_id=u.id
      ORDER BY u.username`);
    const usersQueryMs = performance.now() - usersQueryStartedAt;
    const names = new Map(users.map(user => [String(user.id), user.username]));
    const workspaceOwners = new Map(users
      .filter(user => user.session_code)
      .map(user => [String(user.session_code), String(user.id)]));
    if (userId && !names.has(userId)) {
      return res.status(400).json({ ok: false, error: "El usuario seleccionado no existe." });
    }
    const limaToday = new Date().toLocaleDateString("en-CA", { timeZone: "America/Lima" });
    const includesToday = date ? date === limaToday : (!to || to >= limaToday);
    const cacheKey = `${userId}|${date}|${from}|${to}`;
    const cached = reportsCache.get(cacheKey);
    const cacheTtl = includesToday ? 10000 : 120000;
    if (cached && Date.now() - cached.at < cacheTtl) {
      res.setHeader("X-Report-Cache", "hit");
      res.setHeader("Server-Timing", "cache;dur=0");
      return res.type("application/json").send(cached.payload);
    }
    const matchesRange = record => {
      const value = String(record?.date || "");
      return date ? value === date : (!from || value >= from) && (!to || value <= to);
    };
    const range = { date, from, to };
    const entries = [];
    for (const [code, session] of runtime.sessions) {
      const ownerId = workspaceOwners.get(code) || String(session.ownerUserId || "");
      if (!ownerId || (userId && ownerId !== userId)) continue;
      entries.push({ code, session, ownerId, hasArchives: (session.reportArchive || []).some(matchesRange) });
    }
    const reportBuildStartedAt = performance.now();
    // Carga en paralelo y solo lo necesario para las fechas pedidas: los detalles
    // del archivo se acotan al rango y campañas/turnos completos solo entran si el
    // rango incluye hoy (datos vivos). Antes se traían megabytes de más por sesión.
    await Promise.all(entries.map(({ code, session, hasArchives }) => {
      if (!hasArchives && !includesToday) return undefined;
      const tasks = [runtime.persistence.loadShiftHeaders(code, session)];
      if (hasArchives) tasks.push(runtime.persistence.loadReportArchiveRange(code, session, range));
      if (includesToday) tasks.push(runtime.persistence.loadCampaignData(code, session));
      return Promise.all(tasks);
    }));
    const reports = [];
    const reportContext = services.createReportContext?.() || { restrictions: new Map(), blocked: new Set() };
    let mysqlBySession = new Map();
    if (runtime.persistence?.pool && entries.length) {
      try {
        mysqlBySession = await queryMysqlReportsBySession(runtime.persistence.pool, {
          sessionCodes: entries.map(e => e.code),
          date,
          from,
          to,
          positionFor: workerId => runtime.network?.positionFor?.(workerId) || "",
          context: reportContext
        });
      } catch (error) {
        console.warn("[REPORTS] Consulta directa MySQL (/api/reports/all) falló:", error.code || error.message);
        throw error;
      }
    }
    for (const { code, session, ownerId, hasArchives } of entries) {
      const mysqlReports = mysqlBySession.get(code) || [];
      if (!hasArchives && !includesToday && !mysqlReports.length) continue;
      const archiveReports = (hasArchives || includesToday)
        ? services.reportData(session, from && to ? { from, to } : date, reportContext)
        : [];
      for (const report of mergeArchiveAndMysqlReports(archiveReports, mysqlReports)) {
        reports.push({
          ...report,
          id: `${code}-${report.id}`,
          sessionCode: code,
          ownerUserId: ownerId,
          owner: names.get(ownerId) || `Usuario ${ownerId}`,
          rows: (report.rows || []).map(row => ({
            ...row,
            sessionCode: code
          }))
        });
      }
    }
    reports.sort((a, b) => String(b.date).localeCompare(String(a.date)) ||
      String(a.owner).localeCompare(String(b.owner), "es") ||
      String(a.rubro).localeCompare(String(b.rubro), "es"));
    const reportBuildMs = performance.now() - reportBuildStartedAt;
    const totalMs = performance.now() - requestStartedAt;
    res.setHeader("Server-Timing", `users;dur=${usersQueryMs.toFixed(1)}, reports;dur=${reportBuildMs.toFixed(1)}, total;dur=${totalMs.toFixed(1)}`);
    const body = { ok: true, reports, users: users.map(user => ({ id: String(user.id), username: user.username })), storage: runtime.persistence.status() };
    const payload = JSON.stringify(body);
    cacheReportsPayload(cacheKey, payload);
    return res.type("application/json").send(payload);
  } catch (error) {
    console.error("[REPORTS] /api/reports/all failed:", error.code || error.message);
    return res.status(503).json({ ok: false, error: "No se pudieron cargar los reportes de todos los usuarios." });
  }
});

// Marcas del calendario de todas las cuentas: solo cabeceras en memoria, sin
// hidratar contactos/intentos (eso es lo que hacía lento este endpoint).
runtime.app.get("/api/reports/calendar", runtime.auth.requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const year = String(req.query.year || "");
  const userId = String(req.query.userId || "");
  if (year && !/^\d{4}$/.test(year)) return res.status(400).json({ ok: false, error: "Año invalido" });
  if (userId && !/^\d+$/.test(userId)) return res.status(400).json({ ok: false, error: "Usuario invalido" });
  try {
    const dates = {};
    const [workspaceRows] = await runtime.auth.pool.query(
      "SELECT user_id,session_code FROM auth_user_workspaces");
    const workspaceOwners = new Map(workspaceRows.map(row =>
      [String(row.session_code), String(row.user_id)]));
    const matchedCodes = [];
    for (const [code, session] of runtime.sessions) {
      const ownerId = workspaceOwners.get(code) || String(session.ownerUserId || "");
      if (!ownerId || (userId && ownerId !== userId)) continue;
      matchedCodes.push(code);
      const partial = services.calendarReportDates(session, year);
      for (const [date, count] of Object.entries(partial)) {
        dates[date] = (dates[date] || 0) + count;
      }
    }
    if (runtime.persistence?.pool && matchedCodes.length) {
      try {
        const mysqlDates = await queryMysqlCalendarDates(runtime.persistence.pool, { sessionCodes: matchedCodes, year });
        for (const [d, count] of Object.entries(mysqlDates)) {
          dates[d] = Math.max(dates[d] || 0, count);
        }
      } catch (error) { throw error; }
    }
    return res.json({ ok: true, dates });
  } catch {
    return res.status(503).json({ ok: false, error: "No se pudieron cargar las fechas del calendario." });
  }
});

runtime.app.post(
  "/api/session/:code/reports/:id/continue",
  async (req, res) => {
    let code = String(req.params.code || "")
      .toUpperCase().trim();

    let session = runtime.sessions.get(code);

    if (!session) {
      return res.status(404).json({
        ok: false,
        error: "Sesion no encontrada"
      });
    }

    // Consolidated admin reports use IDs prefixed with their owning session
    // code. Resolve that workspace before looking up the original report ID.
    const idPrefix = /^([A-Z0-9]+)-(.+)$/.exec(String(req.params.id || ""));
    if (idPrefix && idPrefix[1] !== code &&
        String(req.user?.role || "").toUpperCase() === "ADMINISTRADOR") {
      const targetCode = idPrefix[1];
      const targetSession = runtime.sessions.get(targetCode);
      const isAdmin = String(req.user?.role || "").toUpperCase() === "ADMINISTRADOR";
      if (!targetSession || (!isAdmin && !await runtime.auth.canAccess(req.user, targetCode))) {
        return res.status(403).json({ ok: false, error: "No tienes acceso a la sesión del reporte." });
      }
      code = targetCode;
      session = targetSession;
    }

    try {
      await runtime.persistence.loadCampaignData(code, session);
      await runtime.persistence.loadShiftData(code, session);
      await runtime.persistence.loadReportArchive(code, session);
    }
    catch { return res.status(503).json({ ok: false, error: "No se pudo cargar el historial de reportes." }); }

    const reportId = idPrefix && idPrefix[1] === code && idPrefix[1] !== String(req.params.code || "").toUpperCase()
      ? idPrefix[2]
      : req.params.id;
    const report = services.reportData(session).find(r => r.id === reportId);

    if (!report) {
      return res.status(404).json({
        ok: false,
        error: "Reporte no encontrado"
      });
    }

    const current = ensureCampaign(session);

    if (
      current.status === "running" ||
      Object.keys(current.assignments || {}).length
    ) {
      return res.status(409).json({
        ok: false,
        error: "Hay una campaña en curso"
      });
    }

    const manualRetry = req.body?.manualRetry === true;
    const selection = selectPendingReportContacts(report, req.body?.contactIds, { allowManualRetry: manualRetry });
    if (selection.error) return res.status(selection.status).json({ ok: false, error: selection.error });
    const pending = selection.contacts;
    try {
      await runtime.persistence.getCallAttempts(code);
    } catch {
      return res.status(503).json({ ok: false, error: "No se pudo comprobar el historial en MySQL." });
    }
    const latestCampaign = ensureCampaign(session);
    if (latestCampaign.status === "running" || Object.keys(latestCampaign.assignments || {}).length) {
      return res.status(409).json({ ok: false, error: "Hay una campaña en curso" });
    }
    const restricted = pending.find(contact =>
      services.isGloballyBlocked(contact.phone) ||
      (manualRetry ? services.annualBlock(contact.phone)?.permanent : services.annualBlock(contact.phone)));
    if (restricted) {
      const block = services.annualBlock(restricted.phone);
      return res.status(409).json({ ok: false, error: block ? services.blockedCallMessage(block) : "Uno de los números seleccionados está en la lista de bloqueos." });
    }

    if (!pending.length) {
      return res.status(409).json({
        ok: false,
        error: "No hay pendientes validos"
      });
    }

    await runtime.persistence.loadReportArchive(code, session);
    services.archiveCurrentCampaign(session);

    startCampaign(
      session,
      pending.map(c => ({
        id: c.id,
        name: c.name,
        phone: c.phone,
        list: c.list || report.rubro
      })),
      {
        listName: report.rubro,
        maxAttempts: manualRetry ? 1 : 2
      }
    );

    const started = ensureCampaign(session);

    started.reportRunId = nanoid(12);
    started.reportDate = new Date()
      .toLocaleDateString("en-CA", {
        timeZone: "America/Lima"
      });
    started.reportRubro = report.rubro;
    if (manualRetry) started.manualReportRetry = {
      reportId: report.id,
      contactIds: pending.map(contact => String(contact.id)),
      requestedBy: req.user.id,
      requestedAt: new Date().toISOString()
    };

    try { await runtime.persistence.save(runtime.sessions, [code]); }
    catch { return res.status(503).json({ ok: false, error: "No se pudo guardar la selección en MySQL." }); }
    services.emitState(code);
    services.emitCampaignState(code);

    const dispatched = services.dispatchCampaignCalls(code);

    return res.json({
      ok: true,
      queued: pending.length,
      dispatched: dispatched.length
    });
  }
);
}
