export let lists = [];
export let totals = {};
export let calledCounts = {};
export let reminders = [];
export let pendingByList = null;
export let activeList = "Principal";
export let visibleItems = [];
export let generation = 0;
let preferences = {};
let revision = 0;
let transport, connectionKey, loading, ready = false;
let queue = Promise.resolve();
let refreshSequence = 0;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  }
  return value;
}

export const getRevision = () => revision;
export const isDatabaseReady = () => ready;
export const getPreference = (key, fallback = null) => structuredClone(preferences[key] ?? fallback);
export const totalContacts = () => Object.values(totals).reduce((a,b) => a+b, 0);
export const calledContacts = () => Object.values(calledCounts).reduce((a,b) => a+b, 0);
export const setVisibleItems = items => { visibleItems = items; };

export async function refreshDatabase() {
  if (!transport) return;
  const seq = ++refreshSequence;
  const data = await transport("GET");
  if (seq !== refreshSequence || data.revision < revision) return;
  ({lists, activeList, preferences, totals, calledCounts, reminders, revision} = data);
  ready = true;
  generation++;
  window.dispatchEvent(new Event("contact-book:loaded"));
}

export function connectDatabase(key, request) {
  if (key === connectionKey && loading) return loading;
  connectionKey = key;
  transport = request;
  ready = false;
  revision = 0;
  visibleItems = [];
  lists = [];
  totals = {};
  calledCounts = {};
  preferences = {};
  reminders = [];
  pendingByList = null;
  generation++;
  queue = Promise.resolve();
  loading = refreshDatabase().catch(error => {
    if (transport === request) loading = null;
    throw error;
  });
  return loading;
}

export function readPage({list, q = "", limit = 50, cursor, signal}) {
  const params = new URLSearchParams({list, q, limit});
  if (cursor) params.set("cursor",cursor);
  return transport("GET", null, `/contacts?${params}`, signal);
}
export async function readOperations(filters, signal) {
  const request = transport;
  const result = await request("GET", null, `/operations?${new URLSearchParams(filters)}`, signal);
  if (!signal?.aborted && request === transport) pendingByList = result.pendingByList;
  return result;
}

export async function* exportPages() {
  const startRevision = revision, request = transport;
  for (const list of lists) {
    let cursor = null;
    do {
      const page = await readPage({list, limit:200, cursor});
      if (request !== transport || page.revision !== startRevision) throw new Error("La base cambió durante la exportación.");
      yield page.items;
      cursor = page.nextCursor;
    } while (cursor);
  }
}

function mutate(operation) {
  if (!ready) return Promise.resolve(false);
  const request = transport;
  const result = queue.then(async () => {
    if (request !== transport) return false;
    let attempt = 0;
    const maxAttempts = 3;
    while (attempt < maxAttempts) {
      attempt++;
      try {
        const data = await request("PATCH",{...operation, revision});
        if (request !== transport) return false;
        revision = data.revision;
        await refreshDatabase();
        return true;
      } catch (error) {
        if (request !== transport) return false;
        if (error.status !== 409 || attempt >= maxAttempts) {
          window.dispatchEvent(new CustomEvent("contact-book:error",{detail:error.message}));
          return false;
        }
        // Conflicto de revisión: refrescar y reintentar con pausa creciente
        await refreshDatabase();
        await new Promise(resolve => setTimeout(resolve, 300 * attempt));
      }
    }
    return false;
  });
  queue = result.catch(() => false);
  return result;
}

export async function flushDatabase() {
  await loading;
  if (await queue === false) throw new Error("No se confirmó el último cambio de la libreta.");
}
let preferenceDebounceTimer = null;
const preferencePending = new Map();

export function setPreference(key,value) {
  if (!ready || JSON.stringify(stableValue(preferences[key])) === JSON.stringify(stableValue(value))) return;
  preferences[key] = structuredClone(value);
  preferencePending.set(key, value);
  if (preferenceDebounceTimer) clearTimeout(preferenceDebounceTimer);
  preferenceDebounceTimer = setTimeout(() => {
    const batch = [...preferencePending.entries()];
    preferencePending.clear();
    preferenceDebounceTimer = null;
    // Enviar cada preferencia cambiada como un PATCH separado (serializado por mutate)
    for (const [key, value] of batch) {
      mutate({action:"preference",key,value});
    }
  }, 300);
  return Promise.resolve(false);
}
export const dismissReminder = id => mutate({action:"dismiss",id});
export const recordDial = id => mutate({action:"recordDial",id});
export const recordDuration = (id,seconds) => mutate({action:"recordDuration",id,seconds});
export const addContact = (contact,list) => mutate({action:"add",id:contact.id,contact:{...contact,list,createdAt:new Date().toISOString()}});
export const updateContact = (id,contact) => mutate({action:"edit",id,contact});
export const deleteContact = id => mutate({action:"delete",id});
export const deleteList = list => mutate({action:"deleteList",list});
export const setActiveList = list => mutate({action:"selectList",list});
