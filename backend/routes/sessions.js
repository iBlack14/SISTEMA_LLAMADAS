import { nanoid } from "nanoid";
import { editBook } from "../services/contacts/edit-book.js";
import { operationsPage, clearOperationsCache } from "../services/contacts/operations-page.js";
import { normalizeBook, withProgress, uncalledContacts, excludeCalledPending, excludeBlockedPending, annualPhoneBlocks, phoneKey } from "../services/campaigns/contact-book.js";
import { collectUsedBaseFingerprints, mergeImportedContactBatches } from "../services/contacts/import-contact-book.js";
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
import {
  ensureShiftManagement,
  syncPendingContacts,
  finalizeCurrentTurn,
  finalizeCurrentSession,
  markPendingCampaignStarted,
  getShiftSnapshot
} from "../services/campaigns/shift-manager.js";

/**
 * registerSessions: conserva los contratos y reglas existentes.
 * Dependencias: runtime.app, runtime.historyGate, runtime.persistence, runtime.sessions, services.allCallAttempts, services.archiveCurrentCampaign, services.createPairingSlot, services.disconnectAllSessionPhones, services.emitCampaignState, services.emitState, services.syncSessionPhoneState.
 * Se construye una vez por proceso.
 */
export function registerSessions(runtime, services) {
runtime.app.post("/api/session/:code/message-contacts/update", async (req, res) => {
  const code = String(req.params.code).toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ok:false,error:"Sesión no encontrada"});
  const {action, phone, name} = req.body || {};
  if (!["add", "edit", "delete", "delete-all"].includes(action) || (action !== "delete-all" && typeof phone !== "string") ||
      ((action === "add" || action === "edit") && (typeof name !== "string" || !name.trim() || name.trim().length > 120))) {
    return res.status(400).json({ok:false,error:"Datos del contacto inválidos"});
  }
  try {
    await runtime.historyGate.serialize(code, async () => {
      const previous = session.messageContacts || [];
      if (action === "add") {
        if (previous.some(item => item.phone === phone)) throw Object.assign(new Error("Contacto ya existe"),{status:409});
        session.messageContacts = [...previous, { name: name.trim(), phone, createdAt: new Date().toISOString() }];
      } else if (action === "delete") {
        if (!previous.some(item => item.phone === phone)) throw Object.assign(new Error("Contacto no encontrado"),{status:404});
        session.messageContacts = previous.filter(item => item.phone !== phone);
      } else if (action === "delete-all") {
        session.messageContacts = [];
      } else {
        if (!previous.some(item => item.phone === phone)) throw Object.assign(new Error("Contacto no encontrado"),{status:404});
        session.messageContacts = previous.map(item => item.phone === phone ? {...item,name:name.trim(),updatedAt:new Date().toISOString()} : item);
      }
      try { await runtime.persistence.save(runtime.sessions, [code]); }
      catch (error) { session.messageContacts = previous; throw error; }
    });
    if (session.dashboardSocketId) runtime.io.to(session.dashboardSocketId).emit("messages:contacts", {contacts:session.messageContacts});
    res.json({ok:true,contacts:session.messageContacts});
  } catch (error) {
    res.status(error.status || 503).json({ok:false,error:error.status ? error.message : "No se pudo guardar el contacto."});
  }
});
function sendContactBook(req, res, startedAt, payload) {
  const json = JSON.stringify({ok:true,...payload});
  console.info(`[CONTACT_BOOK] GET path=${req.route.path} revision=${payload.revision} items=${payload.items?.length || 0} jsonBytes=${Buffer.byteLength(json)} totalMs=${Date.now()-startedAt} userId=${req.user.id}`);
  res.type("application/json").send(json);
}
runtime.app.get("/api/session/:code/contact-book", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const startedAt = Date.now();
  const code = String(req.params.code).toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ok:false,error:"Sesión no encontrada"});
  try {
    sendContactBook(req, res, startedAt, await runtime.persistence.getContactBookSummary(code, session));
  } catch { res.status(503).json({ok:false,error:"No se pudo cargar la base desde MySQL."}); }
});

runtime.app.get("/api/session/:code/contact-book/contacts", async (req, res) => {
  const startedAt = Date.now();
  res.setHeader("Cache-Control", "no-store");
  const session = req.dashboardSession;
  const code = String(req.params.code).toUpperCase().trim();
  const { list, q = "", limit: rawLimit = "50", cursor: token } = req.query;
  if ((list !== undefined && typeof list !== "string") || typeof q !== "string" ||
      typeof rawLimit !== "string" || !/^-?\d+$/.test(rawLimit)) {
    return res.status(400).json({ok:false,error:"Parámetros de búsqueda o límite inválidos."});
  }
  const limit = Math.min(200, Math.max(1, Number(rawLimit)));
  let cursor = null;
  if (token !== undefined) {
    try {
      if (typeof token !== "string" || token.length > 4096) throw new Error();
      const bytes = Buffer.from(token, "base64url");
      if (bytes.toString("base64url") !== token) throw new Error();
      cursor = JSON.parse(bytes.toString("utf8"));
      if (!Number.isSafeInteger(cursor.position) || cursor.position < 0 ||
          typeof cursor.id !== "string" || !cursor.id || cursor.id.length > 191) throw new Error();
    } catch {
      return res.status(400).json({ok:false,error:"Cursor inválido."});
    }
  }
  try {
    const { revision, total, rows } = await runtime.persistence.getContactBookPage(code, session,
      { list, q: q.trim().toLowerCase(), limit, cursor });
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const contacts = rows.map(row => row.contact);
    const phones = new Set(contacts.map(contact => phoneKey(contact.phone)));
    const progress = await runtime.persistence.getContactProgress(code, phones);
    const blocks = phones.size ? services.annualBlocks(phones) : new Map();
    const manualBlocks = new Set(services.globalBlockedNumbers().map(row => phoneKey(row.phone)));
    const { contacts: items } = withProgress({contacts, calledCounts:{}, callDurations:{}, contactRowStatus:{}}, progress, blocks);
    const last = rows.at(-1);
    const nextCursor = hasMore ? Buffer.from(JSON.stringify({position:last.position,id:last.id})).toString("base64url") : null;
    for (const item of items) {
      item.manualBlocked = manualBlocks.has(phoneKey(item.phone));
      const state = progress.get(phoneKey(item.phone));
      if (state) { item.duration = state.duration; item.rowStatus = state.result; }
    }
    sendContactBook(req, res, startedAt, {revision, items, total, nextCursor});
  } catch {
    res.status(503).json({ok:false,error:"No se pudo consultar la página de contactos."});
  }
});

runtime.app.get("/api/session/:code/contact-book/operations", async (req,res) => {
  res.setHeader("Cache-Control","no-store");
  const {team="all",category="pending",q="",offset="0",statsOnly="0"} = req.query;
  if (typeof team !== "string" || typeof q !== "string" || !["active","pending","finished"].includes(category) ||
      !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset)) || !["0","1"].includes(statsOnly)) {
    return res.status(400).json({ok:false,error:"Filtro inválido."});
  }
  try {
    const page = await operationsPage(runtime,services,req.params.code.toUpperCase().trim(),req.dashboardSession,
      {team,category,q:q.toLowerCase().trim(),offset:Number(offset),statsOnly:statsOnly==="1"});
    res.json({ok:true,...page});
  } catch { res.status(503).json({ok:false,error:"No se pudieron cargar las listas asignadas."}); }
});

runtime.app.patch("/api/session/:code/contact-book", async (req, res) => {
  const code = String(req.params.code).toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ok:false,error:"Sesión no encontrada"});
  try {
    const revision = await runtime.historyGate.serialize(code, async () => {
      const normalizedStorage = runtime.persistence.databaseConfigured && runtime.persistence.contactBookStorageEnabled;
      // In normalized MySQL mode editStoredContactBook validates the authoritative
      // revision under a row lock; the in-memory session revision may lag MySQL.
      if (!normalizedStorage && Number(req.body?.revision) !== Number(session.contactBookRevision || 0)) {
        throw Object.assign(new Error("La base cambió. Recarga antes de editar."),{conflict:true});
      }
      if (normalizedStorage) {
        return runtime.persistence.editStoredContactBook(code,session,req.body);
      }
      const previous = session.contactBook || (session.hasContactBook && await runtime.persistence.loadContactBook(code));
      if (session.hasContactBook && !previous) throw new Error("Libreta no disponible.");
      const book = editBook(previous, req.body || {});
      const oldRevision = session.contactBookRevision || 0;
      const hadBook = session.hasContactBook;
      session.contactBook = book;
      session.hasContactBook = true;
      session.contactBookRevision = Number(session.contactBookRevision || 0) + 1;
      session.updatedAt = Date.now();
      runtime.persistence.markContactBookDirty(code);
      try { await runtime.persistence.save(runtime.sessions, [code]); }
      catch (error) {
        session.contactBook = previous || null;
        session.contactBookRevision = oldRevision;
        session.hasContactBook = hadBook;
        runtime.persistence.markContactBookDirty(code);
        throw error;
      }
      return session.contactBookRevision;
    });
    if (["add","edit","delete","deleteList"].includes(req.body?.action)) clearOperationsCache(code);
    if (runtime.io) runtime.io.to(code).emit("contact-book:changed", { revision });
    res.json({ok:true,revision});
  } catch (error) {
    res.status(error.conflict ? 409 : error.status || 503).json({ok:false,error:error.conflict || error.status ? error.message : "No se confirmó el guardado en MySQL. Recarga antes de continuar."});
  }
});

runtime.app.post("/api/session/:code/contact-book/import", async (req, res) => {
  const code = String(req.params.code).toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ok:false,error:"Sesión no encontrada"});
  const batches = req.body?.batches;
  if (!Array.isArray(batches) || !batches.length || batches.length > 50) {
    return res.status(400).json({ok:false,error:"Selecciona una o más bases válidas."});
  }
  try {
    const result = await runtime.historyGate.serialize(code, async () => {
      if (!session.contactBook && session.hasContactBook) {
        session.contactBook = await runtime.persistence.loadContactBook(code);
        if (!session.contactBook) throw new Error("Libreta no disponible.");
      }
      // Imports are additive: merge the submitted batches into the latest
      // in-memory book while serialized, rather than rejecting a stale client
      // revision and leaving the user's list empty.
      const merged = mergeImportedContactBatches(session.contactBook, batches, {
        annualBlocks: services.annualBlocks(),
        globallyBlocked: services.globalBlockedNumbers(),
        usedBases: collectUsedBaseFingerprints(runtime.sessions, code)
      });
      const totalAdded = merged.batches.reduce((sum, batch) => sum + batch.added, 0);
      if (!totalAdded) {
        const called = merged.batches.reduce((sum, batch) => sum + batch.skippedCalled, 0);
        const blocked = merged.batches.reduce((sum, batch) => sum + batch.skippedBlocked, 0);
        const excluded = merged.batches.reduce((sum, batch) => sum + batch.skippedExcluded, 0);
        const invalid = merged.batches.reduce((sum, batch) => sum + batch.skippedInvalid, 0);
        const error = new Error(`No hay números nuevos para importar. ${called} ya fueron llamados, ${blocked} están bloqueados, ${excluded} pertenecen a servicios médicos, policiales, municipales o de emergencia excluidos y ${invalid} no tienen 9 dígitos llamables.`);
        error.status = 422;
        throw error;
      }
      const book = normalizeBook(merged.book);
      session.contactBook = book;
      session.hasContactBook = true;
      session.contactBookRevision = Number(session.contactBookRevision || 0) + 1;
      session.updatedAt = Date.now();
      runtime.persistence.markContactBookDirty(code);
      await runtime.persistence.save(runtime.sessions, [code]);
      return { revision: session.contactBookRevision, batches: merged.batches, total: book.contacts.length };
    });
    clearOperationsCache(code);
    if (runtime.io) runtime.io.to(code).emit("contact-book:changed", { revision: result.revision });
    return res.json({ok:true,...result});
  } catch (error) {
    const status = error.status || (error.conflict ? 409 : 503);
    return res.status(status).json({ok:false,conflict:Boolean(error.conflict),error:error.message || "No se pudo importar la base."});
  }
});

runtime.app.get("/api/session/:code/workers", (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  if (!code) return res.status(400).json({ ok: false, error: "Code requerido" });

  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  services.syncSessionPhoneState(session);

  return res.json({
    ok: true,
    code,
    activePhoneSocketId: session.activePhoneSocketId,
    workers: (session.phoneWorkers || []).map((worker) => ({
      id: worker.id,
      name: worker.name,
      linkedAt: worker.linkedAt,
      connected: Boolean(worker.connected && worker.socketId),
      callState: worker.callState || "idle",
      active: worker.socketId === session.activePhoneSocketId
    }))
  });
});

runtime.app.get("/api/session/:code/campaign", (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  if (!code) return res.status(400).json({ ok: false, error: "Code requerido" });

  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });

  return res.json({
    ok: true,
    code,
    campaign: { ...getCampaignSnapshot(session), turn: getShiftSnapshot(session) }
  });
});

runtime.app.get("/api/session/:code/turn", (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  syncPendingContacts(session, ensureCampaign(session));
  return res.json({ ok: true, code, turn: getShiftSnapshot(session) });
});

runtime.app.get("/api/session/:code/turns/:turnId/report", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const turnId = String(req.params.turnId || "").trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  const management = ensureShiftManagement(session);
  const turn = management.history.find((item) => item.id === turnId);
  if (!turn) return res.status(404).json({ ok: false, error: "Turno no encontrado" });
  let turnForResponse = turn;
  if (turn._unfinishedContactsLoaded === false) {
    try {
      turnForResponse = {
        ...turn,
        unfinishedContacts: await runtime.persistence.getShiftUnfinishedContacts(code, turnId)
      };
    } catch {
      return res.status(503).json({ ok: false, error: "No se pudo consultar el detalle del turno." });
    }
  }
  const { _unfinishedContactsLoaded, unfinishedContactCount, ...visibleTurn } = turnForResponse;
  return res.json({ ok: true, code, turn: visibleTurn });
});

runtime.app.post("/api/session/:code/turn/finalize", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  const campaign = ensureCampaign(session);
  await runtime.persistence.loadReportArchive(code, session);
  services.archiveCurrentCampaign(session);
  const finalizedTurn = finalizeCurrentTurn(session, campaign);
  if (!finalizedTurn) return res.status(409).json({ ok: false, error: "No hay un turno activo para finalizar" });
  services.disconnectAllSessionPhones(session, "turn_finished");
  resetCampaignForShift(session);
  session.updatedAt = Date.now();
  try { await runtime.persistence.save(runtime.sessions, [code]); }
  catch { return res.status(503).json({ok:false,error:"No se confirmó el cierre de turno en MySQL."}); }
  services.emitState(code);
  services.emitCampaignState(code);
  return res.json({
    ok: true,
    code,
    finalizedTurn,
    campaign: { ...getCampaignSnapshot(session), turn: getShiftSnapshot(session) }
  });
});

runtime.app.post("/api/session/:code/session/finalize", async (req, res) => {
  const code = String(req.params.code || "").toUpperCase().trim();
  const session = runtime.sessions.get(code);
  if (!session) return res.status(404).json({ ok: false, error: "Sesion no encontrada" });
  const campaign = ensureCampaign(session);
  await runtime.persistence.loadReportArchive(code, session);
  services.archiveCurrentCampaign(session);
  const finalizedSession = finalizeCurrentSession(session);
  resetCampaignOperation(session);
  services.disconnectAllSessionPhones(session, "session_restarted");
  // Rotate tokens on existing slots so old QR codes stop working, but
  // preserve the slot IDs so the dashboard does not need a page reload.
  const existingSlots = Array.isArray(session.pairingSlots) ? session.pairingSlots : [];
  while (existingSlots.length < 3) existingSlots.push(services.createPairingSlot(existingSlots.length));
  session.pairingSlots = existingSlots.slice(0, Math.max(existingSlots.length, 3)).map((slot, index) =>
    services.createPairingSlot(index, { ...slot, deviceId: "", deviceName: "", linkedAt: null, token: nanoid(20) })
  );
  session.pairingToken = nanoid(20);
  session.updatedAt = Date.now();
  try { await runtime.persistence.save(runtime.sessions, [code]); }
  catch { return res.status(503).json({ok:false,error:"No se confirmó el cierre de sesión en MySQL."}); }
  services.emitState(code);
  services.emitCampaignState(code);
  return res.json({
    ok: true,
    code,
    finalizedSession,
    campaign: { ...getCampaignSnapshot(session), turn: getShiftSnapshot(session) }
  });
});
}
