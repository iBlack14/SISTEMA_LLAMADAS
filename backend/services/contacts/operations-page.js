import {phoneKey} from "../campaigns/contact-book.js";

// La tabla de "Llamadas" necesita clasificar todo el directorio (12k+ filas)
// en pendientes/en curso/finalizados. Hacerlo con CTEs + JSON_TABLE en MySQL
// obliga a extraer JSON por cada fila y a ordenar en tablas temporales; en
// servidores con poca memoria eso tarda minutos. En su lugar se guarda un
// snapshot compacto del directorio por revisión y la clasificación se hace en
// memoria contra el estado vivo de la campaña, intentos y bloqueos.
const snapshots = new Map();
const builds = new Map();
const metadataCache = new Map();
const parseJson = value => typeof value === "string" ? JSON.parse(value) : value;

// Las filas del directorio solo cambian con altas/ediciones/borrados/imports.
// El resto de escrituras (preferencias, marcar llamado) actualiza metadatos y
// no debe tirar el snapshot de 12k filas.
export function clearOperationsCache(code) {
  if (code) snapshots.delete(code);
  else snapshots.clear();
}

async function metadataFor(persistence, code, session) {
  // El libro cargado en memoria (imports) es la fuente más reciente.
  if (session?.contactBook) return {revision:Number(session.contactBookRevision || 0), book:session.contactBook};
  const stored = persistence.contactBookMetadata?.get(code);
  if (stored?.data) return {revision:Number(stored.revision || 0), book:stored.data};
  // Con carga perezosa solo se conoce la revisión: pedir únicamente las
  // secciones que usa la clasificación, no todo el libro de 12k contactos.
  const revision = Number(stored?.revision ?? session?.contactBookRevision ?? NaN);
  const cached = metadataCache.get(code);
  if (cached && Number.isFinite(revision) && cached.revision === revision) return cached;
  const [[meta]] = await persistence.pool.execute(`SELECT revision,
    JSON_EXTRACT(book_data,'$.preferences') AS preferences,
    JSON_EXTRACT(book_data,'$.calledCounts') AS calledCounts
    FROM vc_contact_book_meta WHERE session_code=?`, [code]);
  if (!meta) return null;
  const result = {revision:Number(meta.revision || 0), book:{
    preferences:parseJson(meta.preferences) || {},
    calledCounts:parseJson(meta.calledCounts) || {}
  }};
  metadataCache.set(code, result);
  return result;
}

async function buildSnapshot(runtime, code, session) {
  const persistence = runtime.persistence;
  if (!persistence.databaseConfigured || !persistence.contactBookStorageEnabled) return null;
  const meta = await metadataFor(persistence, code, session);
  if (!meta) return null;
  const [rows] = await persistence.pool.execute(`SELECT contact_id,position,phone,list_name,
    JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.name')) AS name,
    CAST(JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.attempts')) AS UNSIGNED) AS attempts
    FROM vc_contact_book_contacts WHERE session_code=? ORDER BY position,contact_id`, [code]);
  const snapshot = {rows, revision:meta.revision};
  snapshots.set(code, snapshot);
  return snapshot;
}

async function loadSnapshot(runtime, code, session) {
  const cached = snapshots.get(code);
  if (cached) return cached;
  if (builds.has(code)) return builds.get(code);
  const build = buildSnapshot(runtime, code, session).finally(() => builds.delete(code));
  builds.set(code, build);
  return build;
}

// Filas transitorias de campaña/turno que pueden no estar todavía en la base.
function collectExtras(session) {
  const extras = new Map();
  const workers = new Map((session.phoneWorkers || []).map(w => [w.activeContactId,w]));
  const key = c => JSON.stringify([c.list || "Principal",phoneKey(c.phone)]);
  for (const contact of session.shiftManagement?.pendingContacts || []) {
    extras.set(key(contact), {contact,pending:true});
  }
  for (const contact of session.campaign?.contacts || []) {
    const worker = workers.get(contact.id);
    const active = ["dialing","ringing","in_call"].includes(contact.status) ||
      (worker && ["dialing","ringing","in_call"].includes(worker.callState));
    const previous = extras.get(key(contact)) || {};
    extras.set(key(contact), {...previous, contact,
      active:Boolean(active), workerId:contact.assignedWorkerId || contact.targetWorkerId || "",
      pending:Boolean(previous.pending) || ["pending","retry_pending","held"].includes(contact.status),
      finished:["completed","failed","awaiting_callback"].includes(contact.status) || Number(contact.attempts) > 0});
  }
  return extras;
}

function classify(services, session, snapshot, book = {}, extras = collectExtras(session)) {
  const phones = new Set(snapshot.rows.map(row => phoneKey(row.phone)));
  const blocks = services.annualBlocks(phones);
  const manual = new Map(services.globalBlockedNumbers().map(row => [phoneKey(row.phone),row]));
  const assignments = book.preferences?.pairingListAssignments || {};
  const slots = session.pairingSlots || [];
  const byList = new Map();
  for (const [slotId,list] of Object.entries(assignments)) {
    const slot = slots.find(item => item.id === slotId);
    if (slot?.deviceId) byList.set(list,slot.deviceId);
  }

  const rows = [];
  const storedKeys = new Set();
  const addRow = (contact, base = {}) => {
    const phone = phoneKey(contact.phone), list = contact.list || "Principal";
    // El SQL anterior filtraba el teléfono tal como está guardado en la fila;
    // las filas transitorias ya venían normalizadas.
    if (!/^\d{9}$/.test(String(base.rawPhone ?? phone))) return;
    const key = JSON.stringify([list,phone]);
    const extra = extras.get(key);
    const block = blocks.get(phone);
    const manualBlocked = manual.has(phone);
    const attempts = Number(book.calledCounts?.[contact.id] || 0) +
      Number(contact.attempts || 0) + Number(base.attempts || 0);
    const active = Boolean(extra?.active);
    const category = active ? "active"
      : block?.permanent || manualBlocked ? "finished"
      : extra?.pending ? "pending"
      : block || extra?.finished || attempts > 0 ? "finished"
      : "pending";
    rows.push({contact, name:String(base.name ?? contact.name ?? ""), phone, list,
      position:Number(base.position ?? 0), id:String(contact.id || base.id || ""),
      stored:Boolean(base.stored), category, team:extra?.workerId || byList.get(list) || "unassigned",
      block, manualBlocked});
  };
  for (const row of snapshot.rows) {
    storedKeys.add(JSON.stringify([row.list_name,phoneKey(row.phone)]));
    addRow({id:row.contact_id,list:row.list_name,phone:row.phone,name:row.name},
      {position:Number(row.position),id:row.contact_id,name:row.name,attempts:row.attempts,
        rawPhone:String(row.phone),stored:true});
  }
  // Solo las filas transitorias que todavía no existen en el directorio.
  for (const [key,{contact}] of extras) if (!storedKeys.has(key)) addRow(contact);
  return rows;
}

async function loadFullContacts(runtime, code, ids) {
  const contacts = new Map();
  if (!ids.length) return contacts;
  const [rows] = await runtime.persistence.pool.query(
    `SELECT contact_id,contact_data FROM vc_contact_book_contacts
     WHERE session_code=? AND contact_id IN (${ids.map(() => "?").join(",")})`,
    [code,...ids]);
  for (const row of rows) contacts.set(row.contact_id,parseJson(row.contact_data));
  return contacts;
}

const fold = value => String(value ?? "").normalize("NFD")
  .replace(/[\u0300-\u036f]/g,"").toLowerCase();

async function operationsFromDatabase(runtime, services, code, session, snapshot, {team, category, q, offset, statsOnly}) {
  const meta = await metadataFor(runtime.persistence, code, session);
  const rows = classify(services, session, snapshot, meta?.book || {});
  const counts = {pending:0,active:0,finished:0};
  const pendingByList = Object.create(null);
  for (const row of rows) {
    if (row.category === "pending") pendingByList[row.list] = (pendingByList[row.list] || 0) + 1;
    if (team === "all" || row.team === team) counts[row.category]++;
  }
  const needle = fold(q.trim());
  const filtered = rows.filter(row => row.category === category &&
    (team === "all" || row.team === team) &&
    (!needle || fold(`${row.name} ${row.phone} ${row.list}`).includes(needle)));
  if (statsOnly) return {items:[],counts,total:filtered.length,pendingByList};
  const page = filtered.slice(offset,offset + 25);
  const full = await loadFullContacts(runtime,code,
    page.filter(row => row.stored).map(row => row.id));
  const items = page.map(row => {
    const source = row.stored
      ? full.get(row.id) || {id:row.id,name:row.name,phone:row.phone,list:row.list}
      : row.contact;
    const item = {contact:{...source},team:row.team};
    if (row.block) item.block = row.block;
    item.manualBlocked = row.manualBlocked;
    return item;
  });
  return {items,counts,total:filtered.length,pendingByList};
}

// Camino sin MySQL: sesiones pequeñas en memoria (pruebas y modo local).
function operationsFromMemory(services, session, {team, category, q, offset, statsOnly}) {
  const book = session.contactBook || {};
  const extras = collectExtras(session);
  const blocks = services.annualBlocks();
  const manual = new Set(services.globalBlockedNumbers().map(row => phoneKey(row.phone)));
  const assignments = book.preferences?.pairingListAssignments || {};
  const slots = session.pairingSlots || [];
  const sources = new Map();
  const key = c => JSON.stringify([c.list || "Principal",phoneKey(c.phone)]);
  for (const contact of book.contacts || []) sources.set(key(contact),contact);
  for (const {contact} of extras.values()) if (!sources.has(key(contact))) sources.set(key(contact),contact);
  const counts = {pending:0,active:0,finished:0};
  const pendingByList = Object.create(null);
  const rows = [];
  for (const contact of sources.values()) {
    const phone = phoneKey(contact.phone), list = contact.list || "Principal";
    if (!/^\d{9}$/.test(phone)) continue;
    const extra = extras.get(key(contact));
    const block = blocks.get(phone);
    const manualBlocked = manual.has(phone);
    const attempts = Number(book.calledCounts?.[contact.id] || 0) +
      Number(contact.attempts || 0) + Number(extra?.contact?.attempts || 0);
    const state = extra?.active ? "active"
      : block?.permanent || manualBlocked ? "finished"
      : extra?.pending ? "pending"
      : block || extra?.finished || attempts > 0 ? "finished"
      : "pending";
    const teamId = extra?.workerId
      || slots.find(slot => assignments[slot.id] === list)?.deviceId
      || "unassigned";
    if (state === "pending") pendingByList[list] = (pendingByList[list] || 0) + 1;
    rows.push({contact:{...contact},team:teamId,state,list,block,manualBlocked});
  }
  const needle = fold(q.trim());
  for (const row of rows) {
    if (team !== "all" && row.team !== team) continue;
    counts[row.state]++;
  }
  const filtered = rows.filter(row => row.state === category && (team === "all" || row.team === team) &&
    (!needle || fold(`${row.contact.name || ""} ${row.contact.phone} ${row.list}`).includes(needle)));
  if (statsOnly) return {items:[],counts,total:filtered.length,pendingByList};
  const items = filtered.slice(offset,offset + 25).map(({contact,team:teamId,block,manualBlocked}) => {
    const item = {contact,team:teamId};
    if (block) item.block = block;
    item.manualBlocked = manualBlocked;
    return item;
  });
  return {items,counts,total:filtered.length,pendingByList};
}

export async function operationsPage(runtime, services, code, session, filters) {
  const snapshot = await loadSnapshot(runtime,code,session);
  if (!snapshot) return operationsFromMemory(services,session,filters);
  return operationsFromDatabase(runtime,services,code,session,snapshot,filters);
}
