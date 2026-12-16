import fs from "node:fs/promises";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";
import mysql from "mysql2/promise";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { collectCallAttempts, mergeAttempt, HISTORY_SCHEMA, writeCallAttempts } from "../services/calls/call-history.js";
import { phoneKey } from "../services/campaigns/contact-book.js";
import { detectWorkShift, isCurrentWorkShift } from "../services/campaigns/shift-manager.js";
import { editBook } from "../services/contacts/edit-book.js";

const parseJson = value => typeof value === "string" ? JSON.parse(value) : value;
const keyOf = (code, row) => JSON.stringify([code, row.attemptId]);
const CONTACT_BOOK_MIGRATION_ID = "2026_11_19_normalize_contact_books_v1";
const SESSION_DATA_MIGRATION_ID = "2026_11_20_normalize_session_data_v1";
const SHIFT_DETAILS_MIGRATION_ID = "2026_11_20_normalize_shift_details_v1";
const SESSION_ROWS_MIGRATION_ID = "2026_11_24_session_state_rows_v1";
const LEGACY_SESSIONS_SCHEMA = `CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(50) PRIMARY KEY, data JSON NOT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

function decodeSessionState(rows) {
  return Object.fromEntries(rows
    .filter(row => row.state_key !== "")
    .map(row => [row.state_key, JSON.parse(row.state_value)]));
}

function encodeSessionState(data) {
  const entries = Object.entries(data);
  if (entries.some(([key]) => !key || [...key].length > 64)) {
    throw new Error("Clave inválida en el estado de sesión.");
  }
  // Preserve an empty session as a row, too.
  return new Map(entries.length
    ? entries.map(([key, value]) => [key, JSON.stringify(value)])
    : [["", "null"]]);
}

// Large, frequently rewritten collections stay in memory for the existing
// services/API, but are stored as independently updated MySQL rows.
const SHIFT_HISTORY_ENTITY_TYPES = new Set(["shift_history", "shift_report", "shift_unfinished"]);
const REPORT_ARCHIVE_ENTITY_TYPES = ["report_archive", "archive_contact", "archive_attempt"];
// El MySQL remoto responde con ~200 ms de latencia y cada conexión tiene un
// ancho de banda efectivo muy bajo: repartir una lectura pesada entre varias
// conexiones multiplica el rendimiento (medido ~10x con 4-8 conexiones).
const REPORT_QUERY_CONCURRENCY = Math.max(1, Math.min(24, Number(process.env.REPORT_QUERY_CONCURRENCY) || 12));
const reportQueryQueue = [];
let reportQueriesActive = 0;
function runReportQuery(task) {
  return new Promise((resolve, reject) => {
    const run = () => {
      reportQueriesActive += 1;
      Promise.resolve().then(task).then(
        result => { reportQueriesActive -= 1; drainReportQueries(); resolve(result); },
        error => { reportQueriesActive -= 1; drainReportQueries(); reject(error); }
      );
    };
    if (reportQueriesActive < REPORT_QUERY_CONCURRENCY) run();
    else reportQueryQueue.push(run);
  });
}
function drainReportQueries() {
  while (reportQueriesActive < REPORT_QUERY_CONCURRENCY && reportQueryQueue.length) {
    reportQueryQueue.shift()();
  }
}
// entity_id es "<archivo>:<contacto|intento>". El collation unicode_ci trata
// algunos signos como equivalentes, así que el prefijo se filtra con LIKE
// (escapando los comodines que puede contener el id del archivo).
function archivePrefix(id) {
  return `${String(id).replace(/[!%_]/g, char => `!${char}`)}:%`;
}
const SESSION_ENTITY_TYPES = [
  "campaign_contact", "campaign_attempt", "campaign_history",
  "shift_pendingContacts", "shift_currentReport", "shift_closedContacts", "shift_sessionHistory",
  "shift_history", "shift_report", "shift_unfinished", "report_archive", "archive_contact", "archive_attempt"
];
export function splitSessionData(session = {}, { preserveShiftHistory = false, preserveReportArchive = false, lazyShiftDetails = false } = {}) {
  const data = { ...session };
  delete data.dashboardSocketId; delete data.phoneSocketId; delete data.activePhoneSocketId; delete data.workerCursor;
  delete data.contactBook; delete data.hasContactBook;
  const rows = [];
  const shiftUnfinishedRows = [];
  const shiftHistoryIds = (session.shiftManagement?.history || []).map(item => String(item.id || "")).filter(Boolean);
  const add = (type, id, position, value) => rows.push({ type, id: String(id || `${type}-${position}`), position, value });
  const campaign = data.campaign && { ...data.campaign };
  if (campaign) data.campaign = campaign;
  if (campaign) {
    for (const [position, contact] of (campaign.contacts || []).entries()) {
      const copy = { ...contact }; delete copy.attemptHistory;
      add("campaign_contact", contact.id, position, copy);
      for (const [i, attempt] of (contact.attemptHistory || []).entries()) add("campaign_attempt", `${contact.id}:${attempt.id}`, position * 1000 + i, { contactId: contact.id, attempt });
    }
    for (const [position, item] of (campaign.history || []).entries()) add("campaign_history", item.attemptId || position, position, item);
    delete campaign.contacts; delete campaign.history;
  }
  const shift = data.shiftManagement && { ...data.shiftManagement };
  if (shift) data.shiftManagement = shift;
  if (shift) {
    for (const field of ["pendingContacts", "currentReport", "closedContacts", "sessionHistory"]) {
      for (const [position, item] of (shift[field] || []).entries()) add(`shift_${field}`, item.id || item.attemptId || position, position, item);
      delete shift[field];
    }
    for (const [position, item] of (preserveShiftHistory ? [] : (shift.history || []).entries())) {
      const unfinishedContacts = item.unfinishedContacts || [];
      const copy = { ...item };
      if (lazyShiftDetails) copy.unfinishedContactCount = Number(item.unfinishedContactCount ?? unfinishedContacts.length);
      delete copy.report; delete copy.unfinishedContacts; delete copy._unfinishedContactsLoaded;
      add("shift_history", item.id || position, position, copy);
      for (const [i, report] of (item.report || []).entries()) add("shift_report", `${item.id}:${report.attemptId || i}`, position * 100000 + i, report);
      if (item._unfinishedContactsLoaded !== false) {
        for (const [i, contact] of unfinishedContacts.entries()) {
          const detailId = String(contact.id || i);
          if (lazyShiftDetails) shiftUnfinishedRows.push({
            shiftId: String(item.id || position), detailId,
            contactId: String(contact.id || ""), listName: String(contact.list || ""),
            name: String(contact.name || ""), phone: String(contact.phone || ""),
            status: String(contact.status || ""), position: position * 100000 + i, contact
          });
          else add("shift_unfinished", `${item.id}:${detailId}`, position * 100000 + i, contact);
        }
      }
    }
    delete shift.history;
  }
  for (const [position, archive] of (preserveReportArchive ? [] : (data.reportArchive || []).entries())) {
    const copy = { ...archive }; delete copy.contacts; delete copy.history;
    add("report_archive", archive.id || position, position, copy);
    for (const [i, contact] of (archive.contacts || []).entries()) add("archive_contact", `${archive.id}:${contact.id || i}`, position * 100000 + i, { archiveId: archive.id, contact });
    for (const [i, attempt] of (archive.history || []).entries()) add("archive_attempt", `${archive.id}:${attempt.attemptId || i}`, position * 100000 + i, { archiveId: archive.id, attempt });
  }
  if (Array.isArray(data.reportArchive)) data.reportArchive = [];
  return { data, rows, shiftUnfinishedRows, shiftHistoryIds };
}

export function hydrateSessionData(data, rows, { lazyShiftDetails = false } = {}) {
  const session = structuredClone(data || {});
  const grouped = new Map();
  for (const row of rows || []) {
    const value = parseJson(row.row_data);
    if (!grouped.has(row.entity_type)) grouped.set(row.entity_type, []);
    grouped.get(row.entity_type).push({ entity_id: String(row.entity_id || ""), position: Number(row.position), value });
  }
    const entries = type => (grouped.get(type) || []).sort((a,b) => a.position - b.position);
    const list = type => entries(type).map(x => x.value);
  if (session.campaign) {
    const contacts = list("campaign_contact");
    const attempts = list("campaign_attempt");
    const byContact = new Map();
    for (const entry of attempts) { if (!byContact.has(entry.contactId)) byContact.set(entry.contactId, []); byContact.get(entry.contactId).push(entry.attempt); }
    for (const contact of contacts) contact.attemptHistory = byContact.get(contact.id) || [];
    session.campaign.contacts = contacts; session.campaign.history = list("campaign_history");
  }
  if (session.shiftManagement) {
    const shift = session.shiftManagement;
    for (const field of ["pendingContacts", "currentReport", "closedContacts", "sessionHistory"]) shift[field] = list(`shift_${field}`);
    const histories = list("shift_history");
    const reports = entries("shift_report"), unfinished = entries("shift_unfinished");
    const reportsByShift = new Map(), unfinishedByShift = new Map();
    const groupByShift = (source, target) => {
      for (const row of source) {
        const separator = row.entity_id.indexOf(":");
        const shiftId = separator < 0 ? row.entity_id : row.entity_id.slice(0, separator);
        if (!target.has(shiftId)) target.set(shiftId, []);
        target.get(shiftId).push(row.value);
      }
    };
    groupByShift(reports, reportsByShift);
    groupByShift(unfinished, unfinishedByShift);
    for (const item of histories) {
      item.report = reportsByShift.get(String(item.id)) || [];
      item.unfinishedContacts = unfinishedByShift.get(String(item.id)) || [];
      if (lazyShiftDetails) {
        item.unfinishedContactCount = Number(item.unfinishedContactCount ?? item.unfinishedContacts.length);
        item.unfinishedContacts = [];
        item._unfinishedContactsLoaded = false;
      }
    }
    shift.history = histories;
  }
  const archives = list("report_archive");
  if (archives.length || session.reportArchive) {
    const archiveContacts = new Map(), archiveAttempts = new Map();
    for (const row of list("archive_contact")) { if (!archiveContacts.has(row.archiveId)) archiveContacts.set(row.archiveId, []); archiveContacts.get(row.archiveId).push(row.contact); }
    for (const row of list("archive_attempt")) { if (!archiveAttempts.has(row.archiveId)) archiveAttempts.set(row.archiveId, []); archiveAttempts.get(row.archiveId).push(row.attempt); }
    for (const archive of archives) {
      archive.contacts = archiveContacts.get(archive.id) || [];
      archive.history = archiveAttempts.get(archive.id) || [];
    }
    session.reportArchive = archives;
  }
  return session;
}

function contactBookMetadata(book = {}) {
  const { contacts, ...metadata } = book;
  return metadata;
}

function contactBookRowValues(code, contact, position) {
  const id = String(contact.id || "").trim();
  const list = String(contact.list || "Principal");
  const phone = String(contact.phone || "");
  if (!id || id.length > 191 || list.length > 255 || phone.length > 64) {
    throw new Error("Un contacto excede los límites de la tabla normalizada.");
  }
  return [code, id, list, phone, position, JSON.stringify(contact)];
}

/** Session compatibility plus an independent, durable and replayable attempt ledger. */
export class SessionPersistence {
  constructor(filePath = "server/sessions.json", { env = process.env, poolFactory = mysql.createPool, databaseOnly = true, lazyLoading = false } = {}) {
    this.databaseOnly = databaseOnly;
    this.lazyLoading = lazyLoading;
    this.filePath = path.resolve(filePath);
    this.historyPath = this.filePath + ".call-history.json";
    this.backupDir = path.resolve(env.CALL_BACKUP_DIR || path.join(path.dirname(this.filePath), "backups"));
this.env = env;
    this.poolFactory = poolFactory;
    this.poolConfig = {
      host: env.DB_HOST, port: Number(env.DB_PORT || 3306),
      user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
      waitForConnections: true, connectionLimit: Number(env.DB_POOL_LIMIT || 50), queueLimit: 0,
      connectTimeout: 10000, timezone: "Z",
      ...(env.DB_SSL === "true" ? { ssl: { rejectUnauthorized: true } } : {})
    };
    this.databaseConfigured = Boolean(env.DB_HOST && env.DB_USER && env.DB_NAME);
    this.pool = null;
    this.usingDb = false;
    this.schemaReady = false;
    this.pendingDatabase = false;
    this.saveChain = Promise.resolve();
    this.pendingSaveJobs = [];
    this.saveRunning = false;
    this.saveQueueTimer = null;
    this.saveQueueSequence = 0;
    this.resolveSaveQueueIdle = null;
    this.records = new Map();
    this.dirty = new Set();
    this.dirtySessions = new Set();
    this.dirtySessionVersions = new Map();
    this.attemptsRevision = 0;
    this.contactBookCache = new Map();
    this.contactBookMetadata = new Map();
    this.contactBookLoads = new Map();
    this.reportArchiveLoads = new Map();
    this.reportArchiveLoaded = new Set();
    this.reportArchiveDetailIds = new Map();
    this.reportArchivePartial = new Set();
    this.shiftHeadersLoaded = new Set();
    this.shiftHistoryLoaded = new Set();
    this.sessionEntityLoadedTypes = new Map();
    this.sessionEntityLoads = new Map();
    this.normalizedContactBooks = new Set();
    this.dirtyContactBooks = new Set();
    this.contactBookVersions = new Map();
    this.contactBookStorageEnabled = false;
    this.sessionDataStorageEnabled = false;
    this.sessionRowsStorageEnabled = false;
    this.sessionStateCache = new Map();
    this.shiftDetailsStorageEnabled = false;
    this.shiftUnfinishedCache = new Map();
    this.sessionEntityCache = new Map();
    this.sessionEntityTypesBySession = new Map();
    this.shiftHistorySourceRefs = new Map();
    this.reportArchiveSignatures = new Map();
    this.lastSnapshot = {};
    this.lastError = "";
    this.storageFailed = false;
    this.lastWriteLogAt = 0;
    this.lastWriteLogSignature = "";
    this.metrics = { queueWait: [], snapshotBuild: [], sql: [], persist: [], queueDepth: 0, sqlQueries: 0 };
    this.eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    this.eventLoopDelay.enable();
  }

  status() {
    return {
      mode: this.storageFailed ? "pending" : !this.databaseConfigured ? (this.databaseOnly ? "pending" : "local") : this.usingDb && !this.pendingDatabase ? "mysql" : "pending",
      databaseConfigured: this.databaseConfigured,
      pendingDatabase: this.pendingDatabase,
      attempts: this.records.size,
      metrics: this.metricsSnapshot(),
      lastError: this.lastError
    };
  }

  recordMetric(name, value) {
    const values = this.metrics[name];
    if (!values || !Number.isFinite(value) || value < 0) return;
    values.push(value);
    if (values.length > 2000) values.splice(0, values.length - 2000);
  }

  metricsSnapshot() {
    const percentile = (values, p) => {
      if (!values.length) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]);
    };
    return {
      queueDepth: this.pendingSaveJobs.length + Number(this.saveRunning),
      sqlQueries: this.metrics.sqlQueries,
      eventLoopLagMs: { p50: Math.round(this.eventLoopDelay.percentile(50) / 1e6),
        p95: Math.round(this.eventLoopDelay.percentile(95) / 1e6),
        p99: Math.round(this.eventLoopDelay.percentile(99) / 1e6) },
      latencyMs: Object.fromEntries(["queueWait", "snapshotBuild", "sql", "persist"].map(name => [name, {
        p50: percentile(this.metrics[name], .50), p95: percentile(this.metrics[name], .95),
        p99: percentile(this.metrics[name], .99), samples: this.metrics[name].length
      }]))
    };
  }

  cacheSessionEntity(key, value) {
    this.sessionEntityCache.set(key, value);
    const [code, type] = JSON.parse(key);
    if (!this.sessionEntityTypesBySession.has(code)) this.sessionEntityTypesBySession.set(code, new Map());
    const byType = this.sessionEntityTypesBySession.get(code);
    if (!byType.has(type)) byType.set(type, new Set());
    byType.get(type).add(key);
  }

  forgetSessionEntity(key) {
    this.sessionEntityCache.delete(key);
    const [code, type] = JSON.parse(key);
    const byType = this.sessionEntityTypesBySession.get(code);
    byType?.get(type)?.delete(key);
    if (byType?.get(type)?.size === 0) byType.delete(type);
    if (byType?.size === 0) this.sessionEntityTypesBySession.delete(code);
  }

  async atomicJson(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = file + "." + process.pid + ".tmp";
    try {
      const handle = await fs.open(temporary, "w", 0o600);
      try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); }
      finally { await handle.close(); }
      await fs.rename(temporary, file);
      if (process.platform !== "win32") {
        const directory = await fs.open(path.dirname(file), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  async readJson(file, fallback) {
    try { return JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
  }

  remember(code, incoming, dirty = true) {
    const key = keyOf(code, incoming);
    const previous = this.records.get(key);
    const prevRow = previous?.row;
    if (
      prevRow?.endedAt
      && incoming.endedAt === prevRow.endedAt
      && (incoming.startedAt || "") === (prevRow.startedAt || "")
      && (incoming.answeredAt || "") === (prevRow.answeredAt || "")
      && (incoming.technicalResult || "") === (prevRow.technicalResult || "")
      && (incoming.disposition || "") === (prevRow.disposition || "")
      && Number(incoming.durationSeconds || 0) === Number(prevRow.durationSeconds || 0)
    ) {
      return;
    }
    const row = mergeAttempt(prevRow, incoming);
    const serialized = JSON.stringify(row);
    const prevSerialized = previous?.serialized ?? (prevRow ? JSON.stringify(prevRow) : "");
    if (prevSerialized !== serialized) {
      this.records.set(key, { code, row, serialized });
      this.attemptsRevision += 1;
      if (dirty) this.dirty.add(key);
    }
  }

  async initDb() {
    if (!this.databaseConfigured) return false;
    try {
      if (!this.pool) {
        this.pool = this.poolFactory(this.poolConfig);
        this.reportConnectionReady = new WeakSet();
      }
      await this.pool.query("SELECT 1");
      if (!this.schemaReady) {
        for (const ddl of HISTORY_SCHEMA) await this.pool.query(ddl);
        const [[migration]] = await this.pool.query(
          "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
        if (!migration) await this.pool.query(LEGACY_SESSIONS_SCHEMA);
        this.schemaReady = true;
      }
      this.usingDb = true;
      this.lastError = "";
      return true;
    } catch (error) {
      this.usingDb = false;
      this.lastError = error.code || "DATABASE_UNAVAILABLE";
      return false;
    }
  }

  async load() {
    const loadStartedAt = Date.now();
    const measuredQuery = async (label, sql, params) => {
      const startedAt = Date.now();
      console.info(`[BOOT] MySQL load query start: ${label}`);
      try {
        const result = await this.pool.query(sql, params);
        console.info(`[BOOT] MySQL load query done: ${label} (${Date.now() - startedAt} ms)`);
        return result;
      } catch (error) {
        console.error(`[BOOT] MySQL load query failed: ${label} (${Date.now() - startedAt} ms; ${error.code || error.message})`);
        throw error;
      }
    };
    console.info("[BOOT] Carga de sesiones: inicio");
    if (this.databaseOnly && !this.databaseConfigured) throw new Error("Configura DB_HOST, DB_NAME y DB_USER en .env. MySQL es obligatorio.");
    const disk = this.databaseOnly ? null : await this.readJson(this.historyPath, null);
    if (disk && (disk.version !== 1 || !Array.isArray(disk.records))) {
      throw new Error("Formato de historial local no reconocido; no se sobrescribió.");
    }
    const local = this.databaseOnly ? {} : disk?.sessions || await this.readJson(this.filePath, {});
    this.pendingDatabase = this.databaseConfigured && Boolean(disk?.pendingDatabase);
    for (const entry of disk?.records || []) this.remember(entry.code, entry.row, this.pendingDatabase);
    let chosen = local;
    let loadSource = this.databaseOnly ? "mysql-empty" : "local";
    let mysqlSessionRows = null;
    if (await this.initDb()) {
      try {
        const [[sessionRowsMigration]] = await measuredQuery("migración de filas de sesión",
          "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
        const sessionRowsEnabled = Boolean(sessionRowsMigration);
        let sessions;
        if (sessionRowsEnabled) {
          const [stateRows] = await measuredQuery("estado de sesiones",
            "SELECT session_code,state_key,CAST(state_value AS CHAR CHARACTER SET utf8mb4) AS state_value FROM vc_session_state");
          const states = new Map();
          for (const row of stateRows) {
            if (!states.has(row.session_code)) states.set(row.session_code, []);
            states.get(row.session_code).push(row);
          }
          sessions = [...states].map(([id, rows]) => {
            const data = decodeSessionState(rows);
            this.sessionStateCache.set(id, encodeSessionState(data));
            return { id, data };
          });
          this.sessionRowsStorageEnabled = true;
        } else {
          const [legacyRows] = await measuredQuery("sesiones legacy", "SELECT id, data FROM sessions");
          sessions = legacyRows;
          this.sessionRowsStorageEnabled = false;
        }
        // The session state is loaded first because it defines which sessions
        // exist. Once that snapshot is available, independent history and
        // migration metadata reads can run together instead of serially.
        const [attemptResult, bookMetadataResult, contactBookMigrationResult,
          sessionDataMigrationResult, shiftDetailsMigrationResult] = await Promise.all([
          measuredQuery("historial de llamadas", this.lazyLoading
            ? "SELECT session_code,attempt_id,phone,started_at,technical_result FROM vc_call_attempts"
            : "SELECT session_code, row_data FROM vc_call_attempts"),
          measuredQuery("metadatos de bases de contactos", this.lazyLoading
            ? "SELECT session_code,revision FROM vc_contact_book_meta"
            : "SELECT session_code, revision, book_data FROM vc_contact_book_meta"),
          measuredQuery("migración de bases de contactos",
            "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [CONTACT_BOOK_MIGRATION_ID]),
          measuredQuery("migración de datos de sesión",
            "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_DATA_MIGRATION_ID]),
          measuredQuery("migración de detalles de turno",
            "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SHIFT_DETAILS_MIGRATION_ID])
        ]);
        const [attempts] = attemptResult;
        const [bookMetadataRows] = bookMetadataResult;
        const [[contactBookMigration]] = contactBookMigrationResult;
        this.contactBookStorageEnabled = Boolean(contactBookMigration);
        const [[sessionDataMigration]] = sessionDataMigrationResult;
        this.sessionDataStorageEnabled = Boolean(sessionDataMigration);
        const [[shiftDetailsMigration]] = shiftDetailsMigrationResult;
        this.shiftDetailsStorageEnabled = Boolean(shiftDetailsMigration);
        mysqlSessionRows = sessions.length;
        const remote = Object.fromEntries(sessions.map(row => [row.id, parseJson(row.data)]));
        if (this.sessionDataStorageEnabled && this.lazyLoading) {
          // Archive contacts/attempts are only needed by report views. Keep the
          // small archive headers at boot and fetch their heavy detail rows on demand.
          // Boot only needs the small archive index. Campaign and turn rows are
          // loaded for active workspaces or when their API/module is requested.
          const [entityRows] = await measuredQuery("índice de reportes",
            "SELECT session_code,entity_type,entity_id,position,row_data FROM vc_session_entities WHERE entity_type='report_archive'");
          const entitiesBySession = new Map();
          for (const row of entityRows) {
            if (!entitiesBySession.has(row.session_code)) entitiesBySession.set(row.session_code, []);
            entitiesBySession.get(row.session_code).push(row);
            this.cacheSessionEntity(JSON.stringify([row.session_code,row.entity_type,row.entity_id]), JSON.stringify([Number(row.position),parseJson(row.row_data)]));
          }
          for (const code of Object.keys(remote)) this.sessionEntityLoadedTypes.set(code, new Set(["report_archive"]));
          for (const [code, data] of Object.entries(remote)) remote[code] = hydrateSessionData(data, entitiesBySession.get(code) || [], {
            lazyShiftDetails: this.shiftDetailsStorageEnabled
          });
        } else if (this.sessionDataStorageEnabled) {
          const [entityRows] = await measuredQuery("entidades de sesión",
            "SELECT session_code,entity_type,entity_id,position,row_data FROM vc_session_entities");
          const entitiesBySession = new Map();
          for (const row of entityRows) {
            if (!entitiesBySession.has(row.session_code)) entitiesBySession.set(row.session_code, []);
            entitiesBySession.get(row.session_code).push(row);
            this.cacheSessionEntity(JSON.stringify([row.session_code,row.entity_type,row.entity_id]),
              JSON.stringify([Number(row.position),parseJson(row.row_data)]));
          }
          for (const [code, data] of Object.entries(remote)) {
            remote[code] = hydrateSessionData(data, entitiesBySession.get(code) || [], {
              lazyShiftDetails: this.shiftDetailsStorageEnabled
            });
            this.sessionEntityLoadedTypes.set(code, new Set(SESSION_ENTITY_TYPES));
            this.reportArchiveLoaded.add(code);
            this.shiftHistoryLoaded.add(code);
          }
        }
        // A pending local snapshot is an outbox and must be replayed, never discarded.
        chosen = this.pendingDatabase ? { ...remote, ...local } : sessions.length ? remote : local;
        loadSource = this.pendingDatabase ? "mysql+local-outbox" : sessions.length ? "mysql" : "mysql-empty";
        const workShift = detectWorkShift();
        for (const [code, session] of Object.entries(chosen)) {
          if (!this.lazyLoading) continue;
          if (this.env.CALL_AUTO_RESUME_ENABLED !== "0" && session.campaign?.status === "running"
              && isCurrentWorkShift(session, workShift)) {
            // Restore the current queue before reconciling interrupted attempts.
            await this.loadCampaignData(code, session);
          } else if (Object.keys(session.campaign?.assignments || {}).length) {
            await this.loadInterruptedCampaignContacts(code, session);
          }
        }
        const bookMetadata = new Map(bookMetadataRows.map(row => [row.session_code, {
          revision: Number(row.revision || 0), data: row.book_data == null ? null : parseJson(row.book_data)
        }]));
        this.contactBookMetadata = bookMetadata;
        for (const [code, session] of Object.entries(chosen)) {
          if (this.sessionDataStorageEnabled) this.shiftHistorySourceRefs.set(code, session.shiftManagement?.history || null);
          const storedBook = bookMetadata.get(code);
          if (storedBook) {
            session.contactBookRevision = storedBook.revision;
            session.hasContactBook = true;
          }
          if (session.contactBook) {
            session.hasContactBook = true;
            this.contactBookCache.set(code, session.contactBook);
          }
        }
        for (const entry of attempts) {
          const row = this.lazyLoading ? {
            attemptId: String(entry.attempt_id), phone: entry.phone || "",
            startedAt: entry.started_at || null, technicalResult: entry.technical_result || ""
          } : parseJson(entry.row_data);
          const key = keyOf(entry.session_code, row);
          if (this.pendingDatabase) {
            const localRow = this.records.get(key)?.row;
            this.remember(entry.session_code, row, false);
            if (localRow) this.remember(entry.session_code, localRow);
          } else this.remember(entry.session_code, row, false);
          if (JSON.stringify(this.records.get(key)?.row) !== JSON.stringify(row)) this.dirty.add(key);
        }
        // Migration scripts create explicit backups before changing data. Normal
        // application startup must not export the complete call history.
        // Backfill local records missing from MySQL (idempotent on the primary key).
        const remoteKeys = new Set(attempts.map(entry => keyOf(entry.session_code, this.lazyLoading
          ? { attemptId: String(entry.attempt_id) } : parseJson(entry.row_data))));
        for (const key of this.records.keys()) if (!remoteKeys.has(key)) this.dirty.add(key);
      } catch (error) {
        this.usingDb = false;
        this.lastError = error.code || "DATABASE_READ_FAILED";
        this.pendingDatabase = true;
        if (this.databaseOnly) throw error;
      }
    } else if (this.databaseConfigured) {
      this.pendingDatabase = true;
      if (this.databaseOnly) throw new Error("No se pudo conectar con MySQL: " + this.lastError);
    }

    this.lastSnapshot = chosen;
    // Build once: scanning every attempt for every session turns startup into
    // O(sessions × attempts) on installations with a large call history.
    const sessionsWithCallHistory = new Set([...this.records.values()].map(entry => entry.code));
    const result = new Map();
    for (const [code, session] of Object.entries(chosen)) {
      for (const row of collectCallAttempts(session)) this.remember(code, row);
      if (sessionsWithCallHistory.has(code)) session.hasCallHistory = true;
      result.set(code, this.cleanSessionOnLoad(session));
    }
    const summary = this.summarizeSessions(chosen);
    console.info(`[PERSISTENCE] Load source=${loadSource} mysqlTarget=${this.env.DB_HOST}:${Number(this.env.DB_PORT || 3306)}/${this.env.DB_NAME} mysqlRows=${mysqlSessionRows ?? "unavailable"} sessions=${summary.sessions} contactBooksAvailable=${this.contactBookMetadata.size} contactBooksLoaded=${summary.contactBooks} listsLoaded=${summary.lists} contactsLoaded=${summary.contacts} attempts=${this.records.size}`);
    console.info(`[BOOT] Carga de sesiones finalizada (${Date.now() - loadStartedAt} ms)`);
    return result;
  }

  async normalizeContactBooks(sessionsMap) {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La normalización de contactos requiere MySQL disponible.");
    const connection = await this.pool.getConnection();
    let sessionCount = 0;
    let contactCount = 0;
    const normalizedCodes = [];
    try {
      const [[applied]] = await connection.query(
        "SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [CONTACT_BOOK_MIGRATION_ID]);
      if (applied) {
        this.contactBookStorageEnabled = true;
        return { applied: false, sessions: 0, contacts: 0 };
      }
      await this.requireLegacySessionState(connection);
      if (this.env.CONTACT_BOOK_MIGRATION_BACKUP_VERIFIED !== "1") {
        throw new Error("Confirma una copia externa restaurable con CONTACT_BOOK_MIGRATION_BACKUP_VERIFIED=1 antes de migrar.");
      }

      await connection.beginTransaction();
      for (const [code, session] of sessionsMap) {
        const book = session?.contactBook;
        if (!book || !Array.isArray(book.contacts)) continue;
        if (!this.normalizedContactBooks.has(code)) {
          const metadata = contactBookMetadata(book);
          await connection.query(
            `INSERT INTO vc_contact_book_meta (session_code,revision,book_data) VALUES (?,?,?)
             ON DUPLICATE KEY UPDATE revision=VALUES(revision),book_data=VALUES(book_data)`,
            [code, Number(session.contactBookRevision || 0), JSON.stringify(metadata)]);
          await connection.query("DELETE FROM vc_contact_book_contacts WHERE session_code=?", [code]);
          const contacts = book.contacts;
          for (let offset = 0; offset < contacts.length; offset += 200) {
            const batch = contacts.slice(offset, offset + 200);
            if (!batch.length) continue;
            const values = batch.flatMap((contact, index) => contactBookRowValues(code, contact, offset + index));
            const placeholders = batch.map(() => "(?,?,?,?,?,?)").join(",");
            await connection.query(
              `INSERT INTO vc_contact_book_contacts (session_code,contact_id,list_name,phone,position,contact_data) VALUES ${placeholders}`,
              values);
          }
          normalizedCodes.push(code);
          sessionCount++;
          contactCount += contacts.length;
        }

        const [[storedCount]] = await connection.query(
          "SELECT COUNT(*) AS count FROM vc_contact_book_contacts WHERE session_code=?", [code]);
        if (Number(storedCount.count) !== book.contacts.length) {
          throw new Error(`La sesión ${code} no pasó la validación de cantidad de contactos.`);
        }

        // Update the stored document without reinserting collections that load()
        // hydrated from their own tables.
        await connection.query(
          "UPDATE sessions SET data=JSON_REMOVE(data,'$.contactBook') WHERE id=?", [code]);
      }
      await connection.query("INSERT INTO vc_schema_migrations (migration_id) VALUES (?)", [CONTACT_BOOK_MIGRATION_ID]);
      await connection.commit();
      for (const code of normalizedCodes) {
        this.normalizedContactBooks.add(code);
        this.contactBookCache.set(code, sessionsMap.get(code).contactBook);
      }
      this.contactBookStorageEnabled = true;
      console.info(`[CONTACT_BOOK_MIGRATION] applied sessions=${sessionCount} contacts=${contactCount}`);
      return { applied: true, sessions: sessionCount, contacts: contactCount };
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  async editStoredContactBook(code, session, operation) {
    await this.saveChain;
    if (this.storageFailed || this.pendingDatabase) throw new Error("MySQL tiene escrituras pendientes.");
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const [[stored]] = await db.execute("SELECT revision,book_data FROM vc_contact_book_meta WHERE session_code=? FOR UPDATE",[code]);
      const revision = Number(stored?.revision || 0);
      if (Number(operation.revision) !== revision) throw Object.assign(new Error("La base cambió. Recarga antes de editar."),{conflict:true});
      const {action,id,list} = operation;
      const metadata = stored ? parseJson(stored.book_data) : null;
      let contacts = [];
      if (action === "deleteList") {
        const [rows] = await db.execute("SELECT contact_id FROM vc_contact_book_contacts WHERE session_code=? AND BINARY list_name=BINARY ?",[code,list]);
        contacts = rows.map(row => ({id:row.contact_id,list}));
      } else if (typeof id === "string") {
        const [rows] = await db.execute("SELECT contact_data FROM vc_contact_book_contacts WHERE session_code=? AND contact_id=?",[code,id]);
        contacts = rows.map(row => parseJson(row.contact_data));
      }
      const edited = editBook(metadata && {...metadata,contacts},operation);
      if (action === "add" || action === "edit") {
        const contact = edited.contacts.find(c => c.id === id);
        const [[duplicate]] = await db.execute(`SELECT 1 FROM vc_contact_book_contacts WHERE session_code=?
          AND BINARY list_name=BINARY ? AND phone=? AND contact_id<>? LIMIT 1`,[code,contact.list,contact.phone,id]);
        if (duplicate) throw Object.assign(new Error("Teléfono duplicado."),{status:400});
        if (action === "add") {
          const [[size]] = await db.execute("SELECT COUNT(*) AS n FROM vc_contact_book_contacts WHERE session_code=?",[code]);
          if (Number(size.n)>=100000) throw Object.assign(new Error("Base de contactos completa."),{status:400});
          await db.execute("UPDATE vc_contact_book_contacts SET position=position+1 WHERE session_code=?",[code]);
          await db.execute("INSERT INTO vc_contact_book_contacts(session_code,contact_id,list_name,phone,position,contact_data) VALUES(?,?,?,?,?,?)",
            contactBookRowValues(code,contact,0));
        } else await db.execute("UPDATE vc_contact_book_contacts SET phone=?,list_name=?,contact_data=? WHERE session_code=? AND contact_id=?",
          [contact.phone,contact.list,JSON.stringify(contact),code,id]);
      } else if (action === "deleteList") {
        await db.execute("DELETE FROM vc_contact_book_contacts WHERE session_code=? AND BINARY list_name=BINARY ?",[code,list]);
      } else if (action === "delete") {
        await db.execute("DELETE FROM vc_contact_book_contacts WHERE session_code=? AND contact_id=?",[code,id]);
      }
      const data = contactBookMetadata(edited);
      const updated = session.contactBook ? editBook(session.contactBook,operation) : null;
      await db.execute(`INSERT INTO vc_contact_book_meta(session_code,revision,book_data) VALUES(?,?,?)
        ON DUPLICATE KEY UPDATE revision=VALUES(revision),book_data=VALUES(book_data)`,[code,revision+1,JSON.stringify(data)]);
      await db.commit();
      this.contactBookMetadata.set(code,{revision:revision+1,data});
      this.normalizedContactBooks.add(code);
      if (updated) this.contactBookCache.set(code,updated);
      else this.contactBookCache.delete(code);
      session.contactBook = updated;
      session.hasContactBook = true;
      session.contactBookRevision = revision+1;
      session.updatedAt = Date.now();
      return revision+1;
    } catch (error) {
      await db.rollback();
      throw error;
    } finally { db.release(); }
  }

  async getContactBookSummary(code, session) {
    await this.saveChain;
    let book = session.contactBook || {};
    let revision = session.contactBookRevision || 0;
    let counts, reminders;
    if (this.databaseConfigured && this.contactBookStorageEnabled) {
      const db = await this.pool.getConnection();
      try {
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await db.beginTransaction();
        const [[meta]] = await db.execute(`SELECT revision, JSON_OBJECT(
          'lists',JSON_EXTRACT(book_data,'$.lists'), 'activeList',JSON_EXTRACT(book_data,'$.activeList'),
          'preferences',JSON_EXTRACT(book_data,'$.preferences')) AS summary
          FROM vc_contact_book_meta WHERE session_code=?`, [code]);
        book = meta ? parseJson(meta.summary) : {};
        revision = Number(meta?.revision || 0);
        [counts] = await db.execute(`WITH digits AS (
          SELECT REGEXP_REPLACE(phone,'[^0-9]','') AS value FROM vc_call_attempts WHERE session_code=?
        ), called AS (
          SELECT DISTINCT CASE WHEN LENGTH(value)=11 AND LEFT(value,2)='51' THEN SUBSTRING(value,3) ELSE value END AS phone FROM digits
        ) SELECT MIN(c.list_name) AS list, COUNT(*) AS total,
          SUM(CASE WHEN called.phone IS NOT NULL OR CAST(JSON_UNQUOTE(JSON_EXTRACT(m.book_data,
          CONCAT('$.calledCounts.', JSON_QUOTE(c.contact_id)))) AS UNSIGNED)>0 THEN 1 ELSE 0 END) AS called
          FROM vc_contact_book_contacts c JOIN vc_contact_book_meta m USING(session_code)
          LEFT JOIN called ON called.phone=c.phone WHERE c.session_code=? GROUP BY BINARY c.list_name`, [code, code]);
        const [rows] = await db.execute(`SELECT contact_data FROM vc_contact_book_contacts c
          JOIN vc_contact_book_meta m USING(session_code) WHERE c.session_code=?
          AND LOWER(JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.note'))) REGEXP 'llamar|callback'
          AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(m.book_data, CONCAT('$.dismissedReminderIds.',JSON_QUOTE(c.contact_id)))),'false')='false'
          ORDER BY position,contact_id LIMIT 3`, [code]);
        reminders = rows.map(row => parseJson(row.contact_data));
        await db.commit();
      } catch (error) {
        await db.rollback();
        throw error;
      } finally { db.release(); }
    } else {
      const called = new Set();
      for (const entry of this.records.values()) if (entry.code === code) called.add(phoneKey(entry.row.phone));
      const lists = new Map();
      reminders = [];
      for (const contact of book.contacts || []) {
        const list = contact.list || "Principal";
        const count = lists.get(list) || { list, total:0, called:0 };
        count.total++;
        if (called.has(phoneKey(contact.phone)) || Number(book.calledCounts?.[contact.id]) > 0) count.called++;
        lists.set(list, count);
        if (reminders.length < 3 && /llamar|callback/i.test(contact.note) && !book.dismissedReminderIds?.[contact.id]) reminders.push(contact);
      }
      counts = [...lists.values()];
    }
    return {revision, lists:book.lists || ["Principal"], activeList:book.activeList || "Principal",
      preferences:book.preferences || {}, reminders,
      totals:Object.fromEntries(counts.map(row => [row.list, Number(row.total)])),
      calledCounts:Object.fromEntries(counts.map(row => [row.list, Number(row.called)]))};
  }

  async getContactBookPage(code, session, { list, q, limit, cursor }) {
    await this.saveChain;
    if (!this.contactBookStorageEnabled || !this.databaseConfigured) {
      const book = session.contactBook;
      const activeList = list ?? book?.activeList ?? "Principal";
      let total = 0;
      const rows = [];
      for (const [position, contact] of (book?.contacts || []).entries()) {
        if ((contact.list || "Principal") !== activeList) continue;
        if (q && ![contact.name, contact.company, contact.phone].some(value =>
          String(value ?? "").toLowerCase().includes(q))) continue;
        total++;
        const id = String(contact.id);
        if (cursor && (position < cursor.position || (position === cursor.position && id <= cursor.id))) continue;
        if (rows.length <= limit) rows.push({ position, id, contact: {...contact,
          attempts:Number(book.calledCounts?.[id] || contact.attempts || 0),
          duration:Number(book.callDurations?.[id] || 0), rowStatus:book.contactRowStatus?.[id] || ""} });
      }
      return { revision: session.contactBookRevision || 0, total, rows };
    }

    const db = await this.pool.getConnection();
    try {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      await db.beginTransaction();
      const [[meta]] = await db.execute(`SELECT revision,
        JSON_UNQUOTE(JSON_EXTRACT(book_data,'$.activeList')) AS activeList
        FROM vc_contact_book_meta WHERE session_code=?`, [code]);
      let where = "session_code=? AND BINARY list_name=BINARY ?";
      const params = [code, list ?? meta?.activeList ?? "Principal"];
      if (q) {
        const pattern = `%${q.replace(/[!%_]/g, "!$&")}%`;
        where += ` AND (BINARY LOWER(JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.name'))) LIKE BINARY ? ESCAPE '!'
          OR BINARY LOWER(JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.company'))) LIKE BINARY ? ESCAPE '!'
          OR phone LIKE ? ESCAPE '!')`;
        params.push(pattern, pattern, pattern);
      }
      const [[count]] = await db.execute(`SELECT COUNT(*) AS total FROM vc_contact_book_contacts WHERE ${where}`, params);
      if (cursor) {
        where += " AND (position > ? OR (position = ? AND contact_id > ?))";
        params.push(cursor.position, cursor.position, cursor.id);
      }
      const [rows] = await db.execute(`SELECT position,contact_id,contact_data,
        JSON_UNQUOTE(JSON_EXTRACT(book_data,CONCAT('$.calledCounts.',JSON_QUOTE(contact_id)))) AS attempts,
        JSON_UNQUOTE(JSON_EXTRACT(book_data,CONCAT('$.callDurations.',JSON_QUOTE(contact_id)))) AS duration,
        JSON_UNQUOTE(JSON_EXTRACT(book_data,CONCAT('$.contactRowStatus.',JSON_QUOTE(contact_id)))) AS rowStatus
        FROM vc_contact_book_contacts JOIN vc_contact_book_meta USING(session_code)
        WHERE ${where} ORDER BY position,contact_id LIMIT ?`, [...params, String(limit + 1)]);
      await db.commit();
      return { revision: Number(meta?.revision || 0), total: Number(count.total),
        rows: rows.map(row => ({ position: Number(row.position), id: row.contact_id, contact: {
          ...parseJson(row.contact_data), attempts:Number(row.attempts || 0), duration:Number(row.duration || 0), rowStatus:row.rowStatus || ""
        } })) };
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  }

  async loadContactBook(code) {
    if (this.contactBookCache.has(code)) return this.contactBookCache.get(code);
    if (!this.databaseConfigured || !this.contactBookStorageEnabled) return null;
    if (this.contactBookLoads.has(code)) return this.contactBookLoads.get(code);
    const metadata = this.contactBookMetadata.get(code);
    if (!metadata) return null;
    const pending = (async () => {
      await this.saveChain;
      if (!metadata.data) {
        const [[stored]] = await this.pool.query(
          "SELECT revision,book_data FROM vc_contact_book_meta WHERE session_code=?", [code]);
        if (!stored) return null;
        metadata.revision = Number(stored.revision || 0);
        metadata.data = parseJson(stored.book_data);
      }
      const [rows] = await this.pool.query(
        "SELECT contact_data FROM vc_contact_book_contacts WHERE session_code=? ORDER BY position,contact_id", [code]);
      const book = { ...metadata.data, contacts: rows.map(row => parseJson(row.contact_data)) };
      this.contactBookCache.set(code, book);
      this.normalizedContactBooks.add(code);
      return book;
    })().finally(() => this.contactBookLoads.delete(code));
    this.contactBookLoads.set(code, pending);
    return pending;
  }

  async loadSessionEntities(code, session, requestedTypes) {
    if (!this.databaseConfigured || !this.sessionDataStorageEnabled || !session) return session;
    const loaded = this.sessionEntityLoadedTypes.get(code) || new Set();
    const types = [...new Set(requestedTypes)].filter(type => SESSION_ENTITY_TYPES.includes(type) && !loaded.has(type));
    if (!types.length) return session;
    const loadKey = JSON.stringify([code, types.slice().sort()]);
    if (this.sessionEntityLoads.has(loadKey)) return this.sessionEntityLoads.get(loadKey);
    const pending = (async () => {
      const startedAt = Date.now();
      await this.saveChain;
      const [rows] = await this.pool.query(
        `SELECT entity_type,entity_id,position,row_data FROM vc_session_entities
         WHERE session_code=? AND entity_type IN (${types.map(() => "?").join(",")})
         ORDER BY entity_type,position`, [code, ...types]);
      console.info(`[BOOT] MySQL lazy entities loaded code=${code} types=${types.join(",")} rows=${rows.length} (${Date.now() - startedAt} ms)`);
      for (const row of rows) this.cacheSessionEntity(
        JSON.stringify([code,row.entity_type,row.entity_id]),
        JSON.stringify([Number(row.position),parseJson(row.row_data)]));
      const hydrated = hydrateSessionData(session, rows, { lazyShiftDetails: this.shiftDetailsStorageEnabled });
      if (types.some(type => type.startsWith("campaign_"))) session.campaign = hydrated.campaign;
      if (types.some(type => type.startsWith("shift_"))) session.shiftManagement = hydrated.shiftManagement;
      if (types.includes("archive_contact") || types.includes("archive_attempt")) {
        const archiveRows = session.reportArchive || [];
        const byId = new Map(archiveRows.map(archive => [String(archive.id), archive]));
        for (const archive of archiveRows) { archive.contacts = []; archive.history = []; }
        for (const row of rows) {
          const value = parseJson(row.row_data);
          const archive = byId.get(String(value.archiveId || ""));
          if (!archive) continue;
          if (row.entity_type === "archive_contact") archive.contacts.push(value.contact);
          else if (row.entity_type === "archive_attempt") archive.history.push(value.attempt);
        }
        this.reportArchiveDetailIds.set(code, new Set(archiveRows.map(archive => String(archive.id))));
        this.reportArchivePartial.delete(code);
      }
      for (const type of types) loaded.add(type);
      this.sessionEntityLoadedTypes.set(code, loaded);
      if (types.some(type => type.startsWith("shift_"))) this.shiftHistoryLoaded.add(code);
      if (types.includes("archive_contact") || types.includes("archive_attempt")) this.reportArchiveLoaded.add(code);
      return session;
    })().finally(() => this.sessionEntityLoads.delete(loadKey));
    this.sessionEntityLoads.set(loadKey, pending);
    return pending;
  }

  // Lee una ventana de filas y la trae comprimida en un solo paquete. Con
  // ~200 ms de latencia y poco ancho de banda por conexión, agrupar y comprimir
  // en el servidor reduce la transferencia ~5x frente a fila por fila.
  async queryCompressedRows(sql, params) {
    this.reportConnectionReady ||= new WeakSet();
    const connection = await this.pool.getConnection();
    try {
      if (!this.reportConnectionReady.has(connection)) {
        await connection.query("SET SESSION group_concat_max_len = 16777216");
        this.reportConnectionReady.add(connection);
      }
      return await connection.query(sql, params);
    } finally {
      connection.release();
    }
  }

  async loadReportArchive(code, session) {
    const pendingRange = this.sessionEntityLoads.get(JSON.stringify([code, "archive-range"]));
    if (pendingRange) await pendingRange;
    await this.loadSessionEntities(code, session, ["archive_contact", "archive_attempt"]);
    return session.reportArchive || [];
  }

  // Carga solo los contactos/intentos de los reportes que caen en el rango pedido.
  // Evita transferir todo el archivo histórico cuando el usuario abre un día o un rango corto.
  async loadReportArchiveRange(code, session, range = {}) {
    const date = String(range.date || "");
    const from = String(range.from || "");
    const to = String(range.to || "");
    if (!date && !(from && to)) return this.loadReportArchive(code, session);
    if (!this.databaseConfigured || !this.sessionDataStorageEnabled || !session) return session.reportArchive || [];
    if (this.reportArchiveLoaded.has(code)) return session.reportArchive || [];
    const rangeLoadKey = JSON.stringify([code, "archive-range"]);
    if (this.sessionEntityLoads.has(rangeLoadKey)) {
      await this.sessionEntityLoads.get(rangeLoadKey);
      return this.loadReportArchiveRange(code, session, range);
    }
    const archives = session.reportArchive || [];
    const matches = record => {
      const value = String(record.date || "");
      return date ? value === date : (!from || value >= from) && (!to || value <= to);
    };
    const selected = archives.filter(matches);
    if (!selected.length) return archives;
    const loaded = this.reportArchiveDetailIds.get(code) || new Set();
    const byId = new Map(selected.map(archive => [String(archive.id), archive]));
    const missing = [...byId.keys()].filter(id => !loaded.has(id));
    if (!missing.length) return archives;
    const loadKey = rangeLoadKey;
    if (this.sessionEntityLoads.has(loadKey)) {
      await this.sessionEntityLoads.get(loadKey);
      return archives;
    }
    const pending = (async () => {
      const startedAt = Date.now();
      await this.saveChain;
      // Rango de posiciones por reporte para trocear la lectura. La consulta
      // agregada es barata porque el índice (session_code,entity_type,position)
      // incluye la PK y se resuelve sin leer las filas completas.
      const bounds = await Promise.all(missing.map(async id => {
        const [[row]] = await runReportQuery(() => this.pool.query(
          `SELECT MIN(position) mn,MAX(position) mx FROM vc_session_entities
           WHERE session_code=? AND entity_type IN ('archive_contact','archive_attempt')
             AND entity_id LIKE ? ESCAPE '!'`, [code, archivePrefix(id)]));
        return { id, mn: Number(row?.mn ?? 0), mx: Number(row?.mx ?? -1) };
      }));
      // Ventanas de ~900 posiciones: suficientes filas por consulta para no
      // pagar la latencia y suficientes consultas para usar varias conexiones.
      const WINDOW = 900;
      const jobs = [];
      for (const { id, mn, mx } of bounds) {
        if (!Number.isFinite(mn) || mx < mn) continue;
        for (let lo = mn; lo <= mx; lo += WINDOW) {
          const hi = Math.min(lo + WINDOW - 1, mx);
          jobs.push({ id, lo, hi });
        }
      }
      const parts = await Promise.all(jobs.map(async ({ id, lo, hi }) => {
        const [result] = await runReportQuery(() => this.queryCompressedRows(
          `SELECT COUNT(*) AS row_count, COMPRESS(GROUP_CONCAT(row_data ORDER BY entity_type,position SEPARATOR '\n')) AS payload
           FROM vc_session_entities FORCE INDEX (vc_session_entity_order)
           WHERE session_code=? AND entity_type IN ('archive_contact','archive_attempt')
             AND position>=? AND position<=? AND entity_id LIKE ? ESCAPE '!'`,
          [code, lo, hi, archivePrefix(id)]));
        const blob = result[0]?.payload;
        if (!blob && !Number(result[0]?.row_count)) return [];
        if (!blob) throw new Error("No se pudo leer el archivo comprimido.");
        const text = inflateSync(Buffer.from(blob).subarray(4)).toString("utf8");
        const decoded = text ? text.split("\n").map(line => parseJson(line)) : [];
        if (decoded.length !== Number(result[0].row_count)) throw new Error("Archivo de reportes incompleto.");
        return decoded;
      }));
      const rows = parts.flat();
      let loadedRows = 0;
      console.info(`[BOOT] MySQL archive range loaded code=${code} range=${date || `${from}..${to}`} reports=${missing.length} rows=${rows.length} queries=${jobs.length} (${Date.now() - startedAt} ms)`);
      for (const archive of selected) {
        if (!Array.isArray(archive.contacts)) archive.contacts = [];
        if (!Array.isArray(archive.history)) archive.history = [];
      }
      const onlyArchive = missing.length === 1 ? byId.get(missing[0]) : null;
      for (const value of rows) {
        const archive = byId.get(String(value.archiveId || "")) || onlyArchive;
        if (!archive) continue;
        if (value.contact) { archive.contacts.push(value.contact); loadedRows += 1; }
        else if (value.attempt) { archive.history.push(value.attempt); loadedRows += 1; }
      }
      if (loadedRows !== rows.length) {
        console.warn(`[BOOT] archive range rows sin destino code=${code} rows=${rows.length - loadedRows}`);
      }
      for (const id of missing) loaded.add(id);
      this.reportArchiveDetailIds.set(code, loaded);
      if (loaded.size < archives.length) this.reportArchivePartial.add(code);
      else {
        this.reportArchivePartial.delete(code);
        this.reportArchiveLoaded.add(code);
      }
    })().finally(() => this.sessionEntityLoads.delete(loadKey));
    this.sessionEntityLoads.set(loadKey, pending);
    await pending;
    return archives;
  }

  // Cabeceras de turno (id, fecha, etiqueta y horario) sin arrastrar los miles de
  // intentos de cada turno: sirve para etiquetar los reportes históricos.
  async loadShiftHeaders(code, session) {
    if (!this.databaseConfigured || !this.sessionDataStorageEnabled || !session) return session;
    if (this.shiftHistoryLoaded.has(code) || this.shiftHeadersLoaded.has(code)) return session;
    const startedAt = Date.now();
    await this.saveChain;
    const [rows] = await runReportQuery(() => this.pool.query(
      `SELECT entity_type,entity_id,position,row_data FROM vc_session_entities
       WHERE session_code=? AND entity_type IN ('shift_history','shift_sessionHistory')
       ORDER BY entity_type,position`, [code]));
    if (!session.shiftManagement) session.shiftManagement = {};
    const history = rows.filter(row => row.entity_type === "shift_history").map(row => parseJson(row.row_data));
    if (history.length) session.shiftManagement.history = history;
    const sessionHistory = rows.filter(row => row.entity_type === "shift_sessionHistory").map(row => parseJson(row.row_data));
    if (sessionHistory.length) session.shiftManagement.sessionHistory = sessionHistory;
    this.shiftHeadersLoaded.add(code);
    console.info(`[BOOT] MySQL shift headers loaded code=${code} rows=${rows.length} (${Date.now() - startedAt} ms)`);
    return session;
  }

  async loadCampaignData(code, session) {
    return this.loadSessionEntities(code, session, ["campaign_contact", "campaign_attempt", "campaign_history"]);
  }

  async loadInterruptedCampaignContacts(code, session) {
    const assignments = Object.values(session.campaign?.assignments || {});
    const contactIds = [...new Set(assignments.map(item => String(item.contactId || "")).filter(Boolean))];
    if (!contactIds.length || !this.databaseConfigured || !this.sessionDataStorageEnabled) return session;
    const placeholders = contactIds.map(() => "?").join(",");
    const startedAt = Date.now();
    const [rows] = await this.pool.query(
      `SELECT entity_type,entity_id,position,row_data FROM vc_session_entities
       WHERE session_code=? AND ((entity_type='campaign_contact' AND entity_id IN (${placeholders}))
       OR (entity_type='campaign_attempt' AND JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.contactId')) IN (${placeholders})))`,
      [code, ...contactIds, ...contactIds]);
    for (const row of rows) this.cacheSessionEntity(JSON.stringify([code,row.entity_type,row.entity_id]),
      JSON.stringify([Number(row.position),parseJson(row.row_data)]));
    session.campaign = hydrateSessionData(session, rows).campaign;
    console.info(`[BOOT] MySQL recuperación de llamadas code=${code} contacts=${contactIds.length} rows=${rows.length} (${Date.now() - startedAt} ms)`);
    return session;
  }

  async loadShiftData(code, session) {
    return this.loadSessionEntities(code, session, ["shift_pendingContacts", "shift_currentReport", "shift_closedContacts",
      "shift_sessionHistory", "shift_history", "shift_report", ...(this.shiftDetailsStorageEnabled ? [] : ["shift_unfinished"])]);
  }

  async normalizeSessionData(sessionsMap) {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La normalización requiere MySQL disponible.");
    if (this.env.SESSION_DATA_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa restaurable con SESSION_DATA_MIGRATION_BACKUP_VERIFIED=1 antes de migrar.");
    const connection = await this.pool.getConnection();
    let sessions = 0, entities = 0;
    try {
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_DATA_MIGRATION_ID]);
      if (applied) { this.sessionDataStorageEnabled = true; return { applied: false, sessions: 0, entities: 0 }; }
      await this.requireLegacySessionState(connection);
      await connection.beginTransaction();
      for (const [code, session] of sessionsMap) {
        const { data, rows } = splitSessionData(session);
        if (!this.contactBookStorageEnabled && session.contactBook) data.contactBook = session.contactBook;
        await connection.query("DELETE FROM vc_session_entities WHERE session_code=?", [code]);
        for (const row of rows) {
          if (row.type.length > 48 || row.id.length > 191 || row.position < 0 || row.position > 4294967295) {
            throw new Error(`Entidad fuera de límites en sesión ${code}: ${row.type}/${row.id.slice(0,40)}.`);
          }
          await connection.query("INSERT INTO vc_session_entities(session_code,entity_type,entity_id,position,row_data) VALUES(?,?,?,?,?)",
            [code,row.type,row.id,row.position,JSON.stringify(row.value)]);
          entities++;
        }
        await connection.query("UPDATE sessions SET data=? WHERE id=?", [JSON.stringify(data),code]);
        sessions++;
      }
      await connection.query("INSERT INTO vc_schema_migrations(migration_id) VALUES(?)", [SESSION_DATA_MIGRATION_ID]);
      await connection.commit();
      this.sessionDataStorageEnabled = true;
      for (const [code, session] of sessionsMap) {
        for (const row of splitSessionData(session).rows) this.cacheSessionEntity(JSON.stringify([code,row.type,row.id]), JSON.stringify([row.position,row.value]));
        this.shiftHistorySourceRefs.set(code, session.shiftManagement?.history || null);
      }
      console.info(`[SESSION_DATA_MIGRATION] applied sessions=${sessions} entities=${entities}`);
      return { applied: true, sessions, entities };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async normalizeShiftDetails() {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La normalización de detalles requiere MySQL disponible.");
    if (this.env.SHIFT_DETAILS_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa restaurable con SHIFT_DETAILS_MIGRATION_BACKUP_VERIFIED=1 antes de migrar.");
    const connection = await this.pool.getConnection();
    try {
      const [[sessionDataMigration]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_DATA_MIGRATION_ID]);
      if (!sessionDataMigration) throw new Error("Primero debe estar aplicada la normalización de datos de sesión.");
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SHIFT_DETAILS_MIGRATION_ID]);
      if (applied) { this.shiftDetailsStorageEnabled = true; return { applied: false, rows: 0 }; }
      const [[oldCount]] = await connection.query("SELECT COUNT(*) AS count FROM vc_session_entities WHERE entity_type='shift_unfinished'");
      const [[targetCount]] = await connection.query("SELECT COUNT(*) AS count FROM vc_shift_unfinished_contacts");
      if (Number(targetCount.count) !== 0) throw new Error("La tabla de detalles ya contiene filas sin migración registrada; se cancela para evitar duplicados.");
      await connection.beginTransaction();
      await connection.query(`INSERT INTO vc_shift_unfinished_contacts
        (session_code,shift_id,detail_id,contact_id,list_name,name,phone,status,position,contact_data)
        SELECT session_code,
          SUBSTRING_INDEX(entity_id,':',1),
          SUBSTRING(entity_id,CHAR_LENGTH(SUBSTRING_INDEX(entity_id,':',1))+2),
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.id')),''),
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.list')),''),
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.name')),''),
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.phone')),''),
          COALESCE(JSON_UNQUOTE(JSON_EXTRACT(row_data,'$.status')),''),
          position,row_data
        FROM vc_session_entities WHERE entity_type='shift_unfinished'`);
      const [[newCount]] = await connection.query("SELECT COUNT(*) AS count FROM vc_shift_unfinished_contacts");
      if (Number(newCount.count) !== Number(oldCount.count)) {
        throw new Error(`Validación de filas falló: origen=${oldCount.count}, destino=${newCount.count}.`);
      }
      await connection.query(`UPDATE vc_session_entities h
        LEFT JOIN (
          SELECT session_code,shift_id,COUNT(*) AS detail_count
          FROM vc_shift_unfinished_contacts GROUP BY session_code,shift_id
        ) d ON d.session_code=h.session_code AND d.shift_id=h.entity_id
        SET h.row_data=JSON_SET(h.row_data,'$.unfinishedContactCount',COALESCE(d.detail_count,0))
        WHERE h.entity_type='shift_history'`);
      await connection.query("DELETE FROM vc_session_entities WHERE entity_type='shift_unfinished'");
      await connection.query("INSERT INTO vc_schema_migrations(migration_id) VALUES(?)", [SHIFT_DETAILS_MIGRATION_ID]);
      await connection.commit();
      this.shiftDetailsStorageEnabled = true;
      console.info(`[SHIFT_DETAILS_MIGRATION] applied rows=${newCount.count}`);
      return { applied: true, rows: Number(newCount.count) };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async normalizeSessionRows() {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La normalización de sesiones requiere MySQL disponible.");
    if (this.env.SESSION_ROWS_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa restaurable antes de migrar las sesiones.");
    const connection = await this.pool.getConnection();
    let stateRows = 0;
    try {
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
      if (applied) { this.sessionRowsStorageEnabled = true; return { applied: false, sessions: 0, stateRows: 0 }; }
      const [dependencies] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id IN (?,?)",
        [CONTACT_BOOK_MIGRATION_ID, SESSION_DATA_MIGRATION_ID]);
      if (dependencies.length !== 2) throw new Error("Aplica primero las migraciones de contactos y colecciones de sesión.");
      await connection.beginTransaction();
      const [sessions] = await connection.query("SELECT id FROM sessions");
      const [[target]] = await connection.query("SELECT COUNT(*) AS total FROM vc_session_state");
      if (Number(target.total) !== 0) throw new Error("vc_session_state contiene filas sin migración registrada.");
      for (const { id: code } of sessions) {
        const [[legacy]] = await connection.query("SELECT data FROM sessions WHERE id=?", [code]);
        const data = parseJson(legacy.data);
        const entries = [...encodeSessionState(data)];
        for (let offset = 0; offset < entries.length; offset += 200) {
          const batch = entries.slice(offset, offset + 200);
          const placeholders = batch.map(() => "(?,?,?)").join(",");
          await connection.query(`INSERT INTO vc_session_state(session_code,state_key,state_value) VALUES ${placeholders}
            ON DUPLICATE KEY UPDATE state_value=VALUES(state_value)`,
            batch.flatMap(([key,value]) => [code,key,value]));
          stateRows += batch.length;
        }
        const [stored] = await connection.query(
          "SELECT state_key,CAST(state_value AS CHAR CHARACTER SET utf8mb4) AS state_value FROM vc_session_state WHERE session_code=?", [code]);
        if (stored.length !== entries.length || !isDeepStrictEqual(decodeSessionState(stored), data)) {
          throw new Error("La comparación entre origen y destino falló durante la migración.");
        }
      }
      await connection.query("INSERT INTO vc_schema_migrations(migration_id) VALUES(?)", [SESSION_ROWS_MIGRATION_ID]);
      await connection.commit();
      this.sessionRowsStorageEnabled = true;
      this.sessionStateCache.clear();
      return { applied: true, sessions: sessions.length, stateRows };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async restoreSessionRows() {
    if (this.env.SESSION_ROWS_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa antes de revertir.");
    const connection = await this.pool.getConnection();
    try {
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
      if (!applied) return { restored: 0 };
      await connection.query(LEGACY_SESSIONS_SCHEMA);
      await connection.beginTransaction();
      const [sessions] = await connection.query("SELECT DISTINCT session_code FROM vc_session_state");
      for (const { session_code: code } of sessions) {
        const [rows] = await connection.query(
          "SELECT state_key,CAST(state_value AS CHAR CHARACTER SET utf8mb4) AS state_value FROM vc_session_state WHERE session_code=?", [code]);
        await connection.query("INSERT INTO sessions (id,data) VALUES (?,?) ON DUPLICATE KEY UPDATE data=VALUES(data)",
          [code, JSON.stringify(decodeSessionState(rows))]);
      }
      await connection.query("DELETE FROM vc_session_state");
      await connection.query("DELETE FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
      await connection.commit();
      this.sessionRowsStorageEnabled = false;
      this.sessionStateCache.clear();
      return { restored: sessions.length };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async restoreShiftDetailsToEntities() {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La reversión de detalles requiere MySQL disponible.");
    if (this.env.SHIFT_DETAILS_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa antes de revertir.");
    const connection = await this.pool.getConnection();
    try {
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SHIFT_DETAILS_MIGRATION_ID]);
      if (!applied) return { restored: 0 };
      await connection.beginTransaction();
      await connection.query(`INSERT INTO vc_session_entities(session_code,entity_type,entity_id,position,row_data)
        SELECT session_code,'shift_unfinished',CONCAT(shift_id,':',detail_id),position,contact_data
        FROM vc_shift_unfinished_contacts
        ON DUPLICATE KEY UPDATE position=VALUES(position),row_data=VALUES(row_data)`);
      const [[count]] = await connection.query("SELECT COUNT(*) AS count FROM vc_shift_unfinished_contacts");
      await connection.query("DELETE FROM vc_shift_unfinished_contacts");
      await connection.query("DELETE FROM vc_schema_migrations WHERE migration_id=?", [SHIFT_DETAILS_MIGRATION_ID]);
      await connection.commit();
      this.shiftDetailsStorageEnabled = false;
      this.sessionEntityCache.clear();
      this.sessionEntityTypesBySession.clear();
      this.shiftHistorySourceRefs.clear();
      return { restored: Number(count.count) };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async restoreSessionDataToJson() {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La reversión requiere MySQL disponible.");
    if (this.env.SESSION_DATA_MIGRATION_BACKUP_VERIFIED !== "1") throw new Error("Confirma una copia externa antes de revertir.");
    const connection = await this.pool.getConnection();
    try {
      await this.requireLegacySessionState(connection);
      const [[shiftDetailsMigration]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SHIFT_DETAILS_MIGRATION_ID]);
      if (shiftDetailsMigration) throw new Error("Revierte primero la normalización de detalles de turnos.");
      const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_DATA_MIGRATION_ID]);
      if (!applied) return { restored: 0 };
      const [sessions] = await connection.query("SELECT id,data FROM sessions");
      const [entities] = await connection.query("SELECT session_code,entity_type,entity_id,position,row_data FROM vc_session_entities ORDER BY session_code,entity_type,position");
      const bySession = new Map();
      for (const row of entities) { if (!bySession.has(row.session_code)) bySession.set(row.session_code, []); bySession.get(row.session_code).push(row); }
      await connection.beginTransaction();
      for (const row of sessions) {
        const hydrated = hydrateSessionData(parseJson(row.data), bySession.get(row.id) || []);
        await connection.query("UPDATE sessions SET data=? WHERE id=?", [JSON.stringify(hydrated),row.id]);
      }
      await connection.query("DELETE FROM vc_session_entities");
      await connection.query("DELETE FROM vc_schema_migrations WHERE migration_id=?", [SESSION_DATA_MIGRATION_ID]);
      await connection.commit();
      this.sessionDataStorageEnabled = false;
      this.sessionEntityCache.clear();
      this.sessionEntityTypesBySession.clear();
      this.shiftHistorySourceRefs.clear();
      return { restored: sessions.length };
    } catch (error) { await connection.rollback().catch(() => {}); throw error; }
    finally { connection.release(); }
  }

  async restoreContactBooksToSessionJson() {
    if (!this.databaseConfigured || !this.usingDb) throw new Error("La reversión requiere MySQL disponible.");
    const connection = await this.pool.getConnection();
    let restored = 0;
    try {
      await this.requireLegacySessionState(connection);
      const [sessions] = await connection.query("SELECT id,data FROM sessions");
      const [metadataRows] = await connection.query("SELECT session_code,revision,book_data FROM vc_contact_book_meta");
      const [contactRows] = await connection.query("SELECT session_code,contact_data FROM vc_contact_book_contacts ORDER BY session_code,position,contact_id");
      const metadata = new Map(metadataRows.map(row => [row.session_code, {
        revision: Number(row.revision || 0), book: parseJson(row.book_data)
      }]));
      const contacts = new Map();
      for (const row of contactRows) {
        if (!contacts.has(row.session_code)) contacts.set(row.session_code, []);
        contacts.get(row.session_code).push(parseJson(row.contact_data));
      }
      await connection.beginTransaction();
      for (const row of sessions) {
        const entry = metadata.get(row.id);
        if (!entry) continue;
        const session = parseJson(row.data) || {};
        session.contactBook = { ...entry.book, contacts: contacts.get(row.id) || [] };
        session.contactBookRevision = entry.revision;
        await connection.query("UPDATE sessions SET data=? WHERE id=?", [JSON.stringify(session), row.id]);
        restored++;
      }
      await connection.query("DELETE FROM vc_contact_book_contacts");
      await connection.query("DELETE FROM vc_contact_book_meta");
      await connection.query("DELETE FROM vc_schema_migrations WHERE migration_id=?", [CONTACT_BOOK_MIGRATION_ID]);
      await connection.commit();
      return { restored };
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally {
      connection.release();
    }
  }

  async requireLegacySessionState(connection) {
    const [[applied]] = await connection.query("SELECT migration_id FROM vc_schema_migrations WHERE migration_id=?", [SESSION_ROWS_MIGRATION_ID]);
    if (applied) throw new Error("Revierte primero la migración vc_session_state.");
  }

  summarizeSessions(snapshot = {}) {
    const sessions = Object.values(snapshot || {});
    return sessions.reduce((summary, session) => {
      const book = session?.contactBook;
      if (book) {
        summary.contactBooks += 1;
        summary.lists += Array.isArray(book.lists) ? book.lists.length : 0;
        summary.contacts += Array.isArray(book.contacts) ? book.contacts.length : 0;
      }
      summary.sessions += 1;
      return summary;
    }, { sessions: 0, contactBooks: 0, lists: 0, contacts: 0 });
  }

  // After a process restart no phone worker is connected, so any assignment
  // persisted in MySQL is stale: its contact is stuck in an active state with
  // no device that will ever report the terminal event. Reconcile from the DB
  // snapshot (not from JSON files) by reverting those contacts to a callable
  // state and dropping the orphan assignments, otherwise the session boots
  // already blocked and never recovers.
  reconcileStaleAssignments(campaign) {
    if (!campaign || typeof campaign !== "object") return campaign;
    const assignments = campaign.assignments && typeof campaign.assignments === "object"
      ? campaign.assignments : {};
    const activeStates = new Set(["dialing", "ringing", "in_call", "held"]);
    for (const contact of Array.isArray(campaign.contacts) ? campaign.contacts : []) {
      if (!activeStates.has(contact.status)) continue;
      const attempt = Array.isArray(contact.attemptHistory)
        ? contact.attemptHistory.find(item => item.id === contact.currentAttemptId && !item.endedAt)
          || contact.attemptHistory.find(item => !item.endedAt)
        : null;
      if (attempt) {
        contact.attemptHistory = contact.attemptHistory.filter(item => item.id !== attempt.id);
        contact.attempts = Math.max(0, Number(contact.attempts || 0) - 1);
      }
      contact.status = contact.attempts ? "retry_pending" : "pending";
      contact.result = "";
      contact.technicalResult = "";
      contact.answeredAt = null;
      contact.durationSeconds = 0;
      contact.completedAt = null;
      contact.currentAttemptId = "";
      contact.assignedWorkerId = null;
      contact.assignedWorkerName = "";
    }
    campaign.assignments = {};
    campaign.activeContactId = null;
    campaign.activeWorkerId = null;
    campaign.activeWorkerSocketId = null;
    campaign.updatedAt = Date.now();
    return campaign;
  }

  cleanSessionOnLoad(session) {
    const rawProcessed = session.processedCallIds;
    let processedCallIds;
    if (rawProcessed instanceof Set) processedCallIds = new Set(rawProcessed);
    else if (Array.isArray(rawProcessed)) processedCallIds = new Set(rawProcessed);
    else if (rawProcessed && typeof rawProcessed === "object") processedCallIds = new Set(Object.keys(rawProcessed));
    else processedCallIds = new Set();
    const cleaned = {
      ...session, dashboardSocketId: null, phoneSocketId: null, activePhoneSocketId: null,
      processedCallIds,
      phoneWorkers: (session.phoneWorkers || []).map(worker => ({
        ...worker, socketId: null, connected: false, callState: "idle", lastStatusAt: 0
      }))
    };
    if (cleaned.campaign) this.reconcileStaleAssignments(cleaned.campaign);
    return cleaned;
  }

  enqueueSaveJob(job) {
    if (!this.saveRunning && this.pendingSaveJobs.length === 0) {
      this.saveChain = new Promise(resolve => { this.resolveSaveQueueIdle = resolve; });
    }
    job.sequence = ++this.saveQueueSequence;
    // Only keep lightweight references while a save is running. Building the
    // full snapshot happens once in drainSaveQueue() from the live session map,
    // so bursts of phone events on the same workspace collapse into a single
    // snapshot instead of retaining one multi-megabyte copy per event.
    const existing = this.pendingSaveJobs.find(pending => pending.sessionsMap === job.sessionsMap);
    if (existing) {
      existing.waiters.push(...job.waiters);
      existing.jobs += job.jobs;
      existing.queuedAt = Math.min(existing.queuedAt, job.queuedAt);
      if (job.priority) existing.priority = true;
      if (job.changedCodes === null) existing.changedCodes = null;
      else if (existing.changedCodes !== null) {
        const merged = new Set(existing.changedCodes);
        for (const code of job.changedCodes) merged.add(code);
        existing.changedCodes = [...merged];
      }
      job.waiters = [];
      job.sessionsMap = null;
    } else {
      this.pendingSaveJobs.push(job);
    }
    const pending = existing || job;
    this.metrics.queueDepth = this.pendingSaveJobs.length + Number(this.saveRunning);
    if (this.saveQueueTimer) {
      clearTimeout(this.saveQueueTimer);
      this.saveQueueTimer = null;
    }
    this.saveQueueTimer = setTimeout(() => {
      this.saveQueueTimer = null;
      void this.drainSaveQueue();
    }, pending.priority ? 0 : 10);
    return job.promise;
  }

  async drainSaveQueue() {
    if (this.saveRunning || !this.pendingSaveJobs.length) return;
    this.saveRunning = true;
    const jobs = this.pendingSaveJobs.splice(0);
    this.metrics.queueDepth = this.pendingSaveJobs.length + 1;
    try {
      for (const job of jobs) {
        const built = this.buildSnapshot(job.sessionsMap, job.changedCodes);
        const metrics = built.metrics;
        metrics.queueWaitMs = Date.now() - job.queuedAt;
        metrics.coalescedSaves = job.jobs;
        this.recordMetric("queueWait", metrics.queueWaitMs);
        this.recordMetric("snapshotBuild", metrics.snapshotBuildMs);
        try {
          const result = await this.saveNow(built.snapshot, built.changedCodes, metrics);
          this.storageFailed = false;
          this.lastError = "";
          try { built.onSuccess(); } catch (error) { console.error("[PERSISTENCE] post-save cleanup failed:", error.message || error); }
          for (const waiter of job.waiters) {
            try { waiter.resolve(result); } catch (error) { console.error("[PERSISTENCE] save waiter failed:", error.message || error); }
          }
        } catch (error) {
          this.storageFailed = true;
          this.lastError = error.code || "STORAGE_WRITE_FAILED";
          for (const waiter of job.waiters) {
            try { waiter.reject(error); } catch {}
          }
        }
      }
    } finally {
      this.saveRunning = false;
      this.metrics.queueDepth = this.pendingSaveJobs.length;
      if (this.pendingSaveJobs.length) {
        this.saveQueueTimer = setTimeout(() => {
          this.saveQueueTimer = null;
          void this.drainSaveQueue();
        }, 0);
      } else {
        const resolveIdle = this.resolveSaveQueueIdle;
        this.resolveSaveQueueIdle = null;
        resolveIdle?.();
      }
    }
  }

  buildSnapshot(sessionsMap, changedCodes = null) {
    const snapshotStartedAt = Date.now();
    const snapshot = {};
    const snapshotJson = {};
    const contactBooks = {};
    const contactBookRevisions = {};
    const contactBookVersions = new Map();
    const sessionEntities = {};
    const preservedEntityTypes = {};
    const shiftHistorySources = {};
    const reportArchiveSigs = {};
    const shiftUnfinishedContacts = {};
    const shiftHistoryIds = {};
    const shiftHistoryChanged = {};
    const callAttempts = {};
    let snapshotBytes = 0;
    const codesToSave = changedCodes ? new Set(changedCodes) : null;
    for (const [code, session] of sessionsMap) {
      if (codesToSave && !codesToSave.has(code)) continue;
      const attempts = collectCallAttempts(session);
      if (attempts.length) session.hasCallHistory = true;
      callAttempts[code] = attempts;
      const { dashboardSocketId, phoneSocketId, activePhoneSocketId, workerCursor, contactBook, hasContactBook, ...rawData } = session;
      let data = rawData;
      if (this.sessionDataStorageEnabled) {
        const historyRef = session.shiftManagement?.history || null;
        const preserveShiftHistory = !this.shiftHistoryLoaded.has(code) ||
          (historyRef !== null && this.shiftHistorySourceRefs.get(code) === historyRef);
        const archives = Array.isArray(session.reportArchive) ? session.reportArchive : [];
        const lastArchive = archives.at(-1);
        const archiveSig = `${archives.length}:${lastArchive?.id || ""}:${lastArchive?.contacts?.length || 0}:${lastArchive?.history?.length || 0}`;
        const preserveReportArchive = !this.reportArchiveLoaded.has(code) || this.reportArchivePartial.has(code) ||
          this.reportArchiveSignatures.get(code) === archiveSig;
        const split = splitSessionData(session, {
          preserveShiftHistory,
          preserveReportArchive,
          lazyShiftDetails: this.shiftDetailsStorageEnabled
        });
        data = split.data;
        sessionEntities[code] = split.rows;
        preservedEntityTypes[code] = [
          ...(preserveShiftHistory ? [...SHIFT_HISTORY_ENTITY_TYPES] : []),
          ...(preserveReportArchive ? REPORT_ARCHIVE_ENTITY_TYPES : [])
        ];
        shiftHistorySources[code] = historyRef;
        reportArchiveSigs[code] = archiveSig;
        shiftUnfinishedContacts[code] = split.shiftUnfinishedRows;
        shiftHistoryIds[code] = split.shiftHistoryIds;
        shiftHistoryChanged[code] = !preserveShiftHistory;
      }
      if (contactBook && (!this.databaseOnly || !this.contactBookStorageEnabled)) {
        this.contactBookCache.set(code, contactBook);
      }
      const normalizedBook = this.databaseOnly && this.contactBookStorageEnabled && Boolean(contactBook);
      if (normalizedBook) {
        if (!this.normalizedContactBooks.has(code) || this.dirtyContactBooks.has(code)) {
          contactBooks[code] = JSON.parse(JSON.stringify(contactBook));
          contactBookRevisions[code] = Number(session.contactBookRevision || 0);
          contactBookVersions.set(code, this.contactBookVersions.get(code) || 0);
        }
      } else if (contactBook) {
        data.contactBook = contactBook;
      }
      const serialized = JSON.stringify(data);
      snapshotJson[code] = serialized;
      snapshotBytes += Buffer.byteLength(serialized);
      snapshot[code] = JSON.parse(serialized);
    }
    const snapshotBuildMs = Date.now() - snapshotStartedAt;
    const dirtyVersions = new Map(Object.keys(snapshot)
      .filter(code => this.dirtySessions.has(code))
      .map(code => [code, this.dirtySessionVersions.get(code) || 0]));
    const metrics = {
      snapshotJson,
      sessionEntities,
      preservedEntityTypes,
      shiftHistorySources,
      reportArchiveSigs,
      shiftUnfinishedContacts,
      shiftHistoryIds,
      shiftHistoryChanged,
      callAttempts,
      contactBooks,
      contactBookRevisions,
      snapshotBytes,
      snapshotBuildMs
    };
    return {
      snapshot,
      changedCodes: changedCodes ? [...new Set(changedCodes)] : null,
      metrics,
      onSuccess: () => {
        for (const [code, book] of Object.entries(contactBooks)) {
          this.normalizedContactBooks.add(code);
          this.contactBookCache.set(code, book);
        }
        for (const [code, version] of contactBookVersions) {
          if (this.contactBookVersions.get(code) === version) this.dirtyContactBooks.delete(code);
        }
        for (const [code, version] of dirtyVersions) {
          if (this.dirtySessionVersions.get(code) === version) this.dirtySessions.delete(code);
        }
      }
    };
  }

  save(sessionsMap, changedCodes = null, options = {}) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return this.enqueueSaveJob({
      sessionsMap,
      changedCodes: changedCodes ? [...new Set(changedCodes)] : null,
      priority: Boolean(options.priority),
      queuedAt: Date.now(),
      jobs: 1,
      waiters: [{ resolve, reject }],
      promise
    });
  }

  markSessionDirty(code) {
    // Track which sessions have pending changes for targeted saves
    this.dirtySessions.add(code);
    this.dirtySessionVersions.set(code, (this.dirtySessionVersions.get(code) || 0) + 1);
  }

  markContactBookDirty(code) {
    this.dirtyContactBooks.add(code);
    this.contactBookVersions.set(code, (this.contactBookVersions.get(code) || 0) + 1);
  }

  getDirtySessions() {
    const dirty = this.dirtySessions;
    this.dirtySessions = new Set();
    return dirty;
  }

  getPendingSessionCodes() {
    const codes = new Set([...this.dirtySessions, ...this.dirtyContactBooks]);
    for (const key of this.dirty) {
      const entry = this.records.get(key);
      if (entry?.code) codes.add(entry.code);
    }
    return [...codes];
  }

  async saveNow(snapshot, changedCodes = null, metrics = {}) {
    const persistStartedAt = Date.now();
    for (const [code, session] of Object.entries(snapshot)) {
      for (const row of metrics.callAttempts?.[code] ?? collectCallAttempts(session)) this.remember(code, row);
    }
    this.lastSnapshot = snapshot;
    if (this.databaseConfigured && !this.databaseOnly) this.pendingDatabase = true;
    if (this.databaseOnly && !this.databaseConfigured) throw new Error("MySQL es obligatorio; configura DB_HOST, DB_NAME y DB_USER.");
    // Local files are used only by explicit legacy import and test fixtures.
    if (!this.databaseOnly) {
    await this.atomicJson(this.historyPath, {
      version: 1, pendingDatabase: this.pendingDatabase, sessions: snapshot,
      records: [...this.records.values()]
    });
    await this.atomicJson(this.filePath, snapshot);
    }
    if (!this.databaseConfigured) return { committed: true, mode: "local" };
    if (!this.schemaReady && !await this.initDb()) throw new Error("MySQL no disponible; guardado pendiente.");
    const connection = await this.pool.getConnection();
    const sqlStartedAt = Date.now();
    const originalQuery = connection.query.bind(connection);
    connection.query = (...args) => {
      this.metrics.sqlQueries += 1;
      return originalQuery(...args);
    };
    const changed = [...this.dirty];
    const entityCacheChanges = new Map();
    const entityCacheDeletes = new Set();
    const stateCacheChanges = new Map();
    try {
      await connection.beginTransaction();
      for (const [code, book] of Object.entries(metrics.contactBooks || {})) {
        const metadata = contactBookMetadata(book);
        await connection.query(
          `INSERT INTO vc_contact_book_meta (session_code,revision,book_data) VALUES (?,?,?)
           ON DUPLICATE KEY UPDATE revision=VALUES(revision),book_data=VALUES(book_data)`,
          [code, Number(metrics.contactBookRevisions?.[code] || 0), JSON.stringify(metadata)]);
        await connection.query("DELETE FROM vc_contact_book_contacts WHERE session_code=?", [code]);
        for (let offset = 0; offset < book.contacts.length; offset += 200) {
          const batch = book.contacts.slice(offset, offset + 200);
          if (!batch.length) continue;
          const values = batch.flatMap((contact, index) => contactBookRowValues(code, contact, offset + index));
          const placeholders = batch.map(() => "(?,?,?,?,?,?)").join(",");
          await connection.query(
            `INSERT INTO vc_contact_book_contacts (session_code,contact_id,list_name,phone,position,contact_data) VALUES ${placeholders}`,
            values);
        }
      }
      // Only update sessions that actually changed
      const codesToUpdate = changedCodes ? new Set(changedCodes) : new Set(Object.keys(snapshot));
      for (const [code, data] of Object.entries(snapshot)) {
        if (!codesToUpdate.has(code)) continue;
        if (this.sessionDataStorageEnabled) {
          const rows = metrics.sessionEntities?.[code] || [];
          const currentKeysByType = new Map();
          const changedRows = [];
          for (const row of rows) {
            const key = JSON.stringify([code,row.type,row.id]);
            if (row.type.length > 48 || row.id.length > 191 || row.position < 0 || row.position > 4294967295) {
              throw new Error(`Entidad fuera de límites en sesión ${code}: ${row.type}/${row.id.slice(0,40)}.`);
            }
            if (!currentKeysByType.has(row.type)) currentKeysByType.set(row.type, new Set());
            currentKeysByType.get(row.type).add(key);
            const serialized = JSON.stringify(row.value);
            const cached = `[${JSON.stringify(Number(row.position))},${serialized}]`;
            if (this.sessionEntityCache.get(key) === cached) continue;
            changedRows.push([code,row.type,row.id,row.position,serialized]);
            entityCacheChanges.set(key,cached);
          }
          // Batch changed entities so call-state commits do not issue one round trip
          // per contact/attempt/report row while holding the same transaction.
          for (let offset = 0; offset < changedRows.length; offset += 200) {
            const batch = changedRows.slice(offset, offset + 200);
            const placeholders = batch.map(() => "(?,?,?,?,?)").join(",");
            await connection.query(`INSERT INTO vc_session_entities(session_code,entity_type,entity_id,position,row_data)
              VALUES ${placeholders} ON DUPLICATE KEY UPDATE position=VALUES(position),row_data=VALUES(row_data)`,
              batch.flat());
          }
          const preserved = new Set(metrics.preservedEntityTypes?.[code] || []);
          for (const [type, existingKeys] of this.sessionEntityTypesBySession.get(code) || []) {
            if (preserved.has(type)) continue;
            const currentKeys = currentKeysByType.get(type) || new Set();
            for (const key of existingKeys) {
              if (currentKeys.has(key)) continue;
              entityCacheDeletes.add(key);
            }
          }
          if (entityCacheDeletes.size) {
            const stale = [...entityCacheDeletes].map(key => JSON.parse(key)).filter(([sessionCode]) => sessionCode === code);
            for (let offset = 0; offset < stale.length; offset += 200) {
              const batch = stale.slice(offset, offset + 200);
              const predicates = batch.map(() => "(session_code=? AND entity_type=? AND entity_id=?)").join(" OR ");
              await connection.query(`DELETE FROM vc_session_entities WHERE ${predicates}`, batch.flat());
            }
          }
        }
        if (this.shiftDetailsStorageEnabled && metrics.shiftHistoryChanged?.[code]) {
          const changedShiftRows = [];
          for (const row of metrics.shiftUnfinishedContacts?.[code] || []) {
            if (row.shiftId.length > 191 || row.detailId.length > 191 || row.contactId.length > 191 ||
                row.listName.length > 255 || row.name.length > 255 || row.phone.length > 64 ||
                row.status.length > 64 || row.position < 0 || row.position > 4294967295) {
              throw new Error(`Detalle de turno fuera de límites en sesión ${code}, turno ${row.shiftId}.`);
            }
            // Skip rows whose persisted payload is unchanged. Without this the
            // whole shift (thousands of rows, each with an ON UPDATE timestamp)
            // is rewritten on every save, which is the dominant source of binlog
            // growth. Changed rows are still written, so durability is preserved.
            const cacheKey = JSON.stringify([code, row.shiftId, row.detailId]);
            const cached = JSON.stringify([row.position, row.contactId, row.listName, row.name, row.phone, row.status, row.contact]);
            if (this.shiftUnfinishedCache.get(cacheKey) === cached) continue;
            changedShiftRows.push([code,row.shiftId,row.detailId,row.contactId,row.listName,row.name,row.phone,row.status,row.position,JSON.stringify(row.contact)]);
            this.shiftUnfinishedCache.set(cacheKey, cached);
          }
          for (let offset = 0; offset < changedShiftRows.length; offset += 200) {
            const batch = changedShiftRows.slice(offset, offset + 200);
            await connection.query(`INSERT INTO vc_shift_unfinished_contacts
              (session_code,shift_id,detail_id,contact_id,list_name,name,phone,status,position,contact_data)
              VALUES ${batch.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",")} ON DUPLICATE KEY UPDATE
              contact_id=VALUES(contact_id),list_name=VALUES(list_name),name=VALUES(name),phone=VALUES(phone),
              status=VALUES(status),position=VALUES(position),contact_data=VALUES(contact_data)`,
              batch.flat());
          }
          const retainedShiftIds = metrics.shiftHistoryIds?.[code] || [];
          const retainedSet = new Set(retainedShiftIds.map(id => String(id)));
          for (const key of [...this.shiftUnfinishedCache.keys()]) {
            const [cacheCode, cacheShiftId] = JSON.parse(key);
            if (cacheCode === code && !retainedSet.has(cacheShiftId)) this.shiftUnfinishedCache.delete(key);
          }
          if (retainedShiftIds.length) {
            const placeholders = retainedShiftIds.map(() => "?").join(",");
            await connection.query(`DELETE FROM vc_shift_unfinished_contacts WHERE session_code=? AND shift_id NOT IN (${placeholders})`, [code,...retainedShiftIds]);
          } else {
            await connection.query("DELETE FROM vc_shift_unfinished_contacts WHERE session_code=?", [code]);
          }
        }
        if (this.sessionRowsStorageEnabled) {
          const next = encodeSessionState(data);
          const stored = this.sessionStateCache.get(code) || new Map();
          const changedState = [...next].filter(([key,value]) => stored.get(key) !== value);
          for (let offset = 0; offset < changedState.length; offset += 200) {
            const batch = changedState.slice(offset, offset + 200);
            const placeholders = batch.map(() => "(?,?,?)").join(",");
            await connection.query(`INSERT INTO vc_session_state(session_code,state_key,state_value) VALUES ${placeholders}
              ON DUPLICATE KEY UPDATE state_value=VALUES(state_value)`,
              batch.flatMap(([key,value]) => [code,key,value]));
          }
          const staleKeys = [...stored.keys()].filter(key => !next.has(key));
          for (let offset = 0; offset < staleKeys.length; offset += 200) {
            const batch = staleKeys.slice(offset, offset + 200);
            await connection.query(`DELETE FROM vc_session_state WHERE session_code=? AND state_key IN (${batch.map(() => "?").join(",")})`, [code,...batch]);
          }
          stateCacheChanges.set(code, next);
        } else {
          const [existing] = await connection.query("SELECT data FROM sessions WHERE id=?", [code]);
          const existingData = existing[0]?.data;
          if (!existingData || JSON.stringify(existingData) !== metrics.snapshotJson?.[code]) {
            await connection.query(
              "INSERT INTO sessions (id,data) VALUES (?,?) ON DUPLICATE KEY UPDATE data=VALUES(data)",
              [code, JSON.stringify(data)]);
          }
        }
      }
      const bySession = new Map();
      for (const key of changed) {
        const entry = this.records.get(key);
        if (!entry) continue;
        if (!bySession.has(entry.code)) bySession.set(entry.code, []);
        bySession.get(entry.code).push(entry.row);
      }
      for (const [code, rows] of bySession) await writeCallAttempts(connection, code, rows);
      await connection.commit();
      this.recordMetric("sql", Date.now() - sqlStartedAt);
      this.recordMetric("persist", Date.now() - persistStartedAt);
      for (const [code, state] of stateCacheChanges) this.sessionStateCache.set(code, state);
      for (const key of entityCacheDeletes) this.forgetSessionEntity(key);
      for (const [key,value] of entityCacheChanges) this.cacheSessionEntity(key,value);
      for (const [code, ref] of Object.entries(metrics.shiftHistorySources || {})) this.shiftHistorySourceRefs.set(code,ref);
      for (const [code, sig] of Object.entries(metrics.reportArchiveSigs || {})) this.reportArchiveSignatures.set(code, sig);
      for (const key of changed) this.dirty.delete(key);
      this.pendingDatabase = false;
      this.usingDb = true;
      this.lastError = "";
      const summary = this.summarizeSessions(snapshot);
      const logSignature = `${summary.sessions}:${summary.contactBooks}:${summary.lists}:${summary.contacts}:${this.records.size}`;
      const now = Date.now();
      if (logSignature !== this.lastWriteLogSignature || now - this.lastWriteLogAt >= 30000) {
        console.info(`[PERSISTENCE] MySQL snapshot committed target=${this.env.DB_HOST}:${Number(this.env.DB_PORT || 3306)}/${this.env.DB_NAME} sessions=${summary.sessions} contactBooks=${summary.contactBooks} lists=${summary.lists} contacts=${summary.contacts} attempts=${this.records.size} snapshotBytes=${metrics.snapshotBytes || 0} snapshotBuildMs=${metrics.snapshotBuildMs || 0} queueWaitMs=${metrics.queueWaitMs || 0} coalescedSaves=${metrics.coalescedSaves || 1}`);
        this.lastWriteLogSignature = logSignature;
        this.lastWriteLogAt = now;
      }
      if (!this.databaseOnly) await this.atomicJson(this.historyPath, {
        version: 1, pendingDatabase: false, sessions: snapshot, records: [...this.records.values()]
      });
      return { committed: true, mode: "mysql" };
    } catch (error) {
      this.recordMetric("sql", Date.now() - sqlStartedAt);
      this.recordMetric("persist", Date.now() - persistStartedAt);
      await connection.rollback().catch(() => {});
      this.usingDb = false;
      this.pendingDatabase = true;
      this.lastError = error.code || "DATABASE_WRITE_FAILED";
      throw error;
    } finally { connection.query = originalQuery; connection.release(); }
  }

  hasFinishedAttempt(code, attemptId, contactId) {
    const row = this.records.get(JSON.stringify([code, attemptId]))?.row;
    return Boolean(row?.endedAt && row.contactId === contactId);
  }

  async getCallAttemptsForSessions(codes, shiftIds = null) {
    await this.saveChain;
    if (this.storageFailed || (this.databaseConfigured && (!this.usingDb || this.pendingDatabase))) {
      throw new Error("No se puede confirmar el historial mientras hay guardados pendientes.");
    }
    const unique = [...new Set(codes)];
    const grouped = new Map(unique.map(code => [code, []]));
    if (!unique.length) return grouped;
    if (this.databaseConfigured) {
      const scoped = shiftIds instanceof Map && unique.every(code => shiftIds.has(code));
      const where = scoped
        ? unique.map(() => "(session_code=? AND shift_id=?)").join(" OR ")
        : `session_code IN (${unique.map(() => "?").join(",")})`;
      const values = scoped ? unique.flatMap(code => [code, shiftIds.get(code)]) : unique;
      const [rows] = await this.pool.query(
        `SELECT session_code,row_data FROM vc_call_attempts WHERE ${where} ORDER BY started_at,attempt_id`, values);
      for (const entry of rows) grouped.get(entry.session_code)?.push(parseJson(entry.row_data));
    } else {
      for (const entry of this.records.values()) {
        if (!grouped.has(entry.code)) continue;
        if (shiftIds instanceof Map && shiftIds.has(entry.code) && entry.row.shiftId !== shiftIds.get(entry.code)) continue;
        grouped.get(entry.code).push({ ...entry.row });
      }
    }
    return grouped;
  }

  async getCallAttempts(code, { from = "", to = "", phone = "" } = {}) {
    await this.saveChain;
    if (this.storageFailed) throw new Error("Hay escrituras pendientes; no se puede confirmar el historial completo.");
    if (this.databaseConfigured) {
      if (!this.usingDb || this.pendingDatabase) {
        throw new Error("MySQL tiene escrituras pendientes; no se puede confirmar el historial completo.");
      }
      const clauses = ["session_code=?"];
      const values = [code];
      if (from) { clauses.push("report_date>=?"); values.push(from); }
      if (to) { clauses.push("report_date<=?"); values.push(to); }
      if (phone) { clauses.push("phone=?"); values.push(phone); }
      const [rows] = await this.pool.query(
        "SELECT row_data FROM vc_call_attempts WHERE " + clauses.join(" AND ") + " ORDER BY started_at,attempt_id", values);
      return rows.map(row => parseJson(row.row_data));
    }
    return [...this.records.values()].filter(entry => entry.code === code).map(entry => ({ ...entry.row }))
      .filter(row => (!from || row.reportDate >= from) && (!to || row.reportDate <= to) && (!phone || row.phone === phone))
      .sort((a,b) => (Date.parse(a.startedAt) || 0) - (Date.parse(b.startedAt) || 0));
  }

  async getShiftUnfinishedContacts(code, shiftId) {
    await this.saveChain;
    if (this.storageFailed || this.pendingDatabase || !this.usingDb) {
      throw new Error("Hay escrituras pendientes; no se puede confirmar el detalle del turno.");
    }
    if (!this.shiftDetailsStorageEnabled) throw new Error("La carga diferida de turnos todavía no está activada.");
    const [rows] = await this.pool.query(
      `SELECT contact_data FROM vc_shift_unfinished_contacts
       WHERE session_code=? AND shift_id=? ORDER BY position,detail_id`, [code,shiftId]);
    return rows.map(row => parseJson(row.contact_data));
  }

  async getContactProgress(code, phones) {
    await this.saveChain;
    if (this.storageFailed) throw new Error("Hay escrituras pendientes; no se puede confirmar el progreso.");
    if (this.databaseConfigured && (!this.usingDb || this.pendingDatabase)) {
      throw new Error("MySQL tiene escrituras pendientes; no se puede confirmar el progreso.");
    }
    const progress = new Map();
    const add = row => {
      const phone = phoneKey(row.phone);
      if (!phone || (phones && !phones.has(phone))) return;
      const state = progress.get(phone) || { count: 0, duration: 0, result: "" };
      state.count += 1;
      state.duration += Number(row.durationSeconds || 0);
      state.result = row.technicalResult || state.result;
      progress.set(phone, state);
    };
    if (phones && !phones.size) return progress;
    if (this.databaseConfigured) {
      const values = [code];
      let filter = "";
      if (phones) {
        // Historical attempts may contain punctuation or Peru's country prefix.
        const digits = [...phones].flatMap(key => key.length === 9 ? [key, "51" + key] : [key]);
        filter = ` AND REGEXP_REPLACE(phone,'[^0-9]','') IN (${digits.map(() => "?").join(",")})`;
        values.push(...digits);
      }
      const [rows] = await this.pool.query(
        `SELECT phone,connected_seconds AS durationSeconds,technical_result AS technicalResult
         FROM vc_call_attempts WHERE session_code=?${filter} ORDER BY started_at,attempt_id`, values);
      for (const row of rows) add(row);
    } else {
      for (const entry of this.records.values()) if (entry.code === code) add(entry.row);
    }
    return progress;
  }

  async backup(label = "daily", payload = null) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(this.backupDir, "call-history-" + stamp + "-" + label + ".json");
    let sessions = structuredClone(this.lastSnapshot);
    if (this.sessionDataStorageEnabled) {
      const completeSessions = [];
      for (const [code, data] of Object.entries(sessions)) {
        const rows = [];
        for (const [key, serialized] of this.sessionEntityCache) {
          const [sessionCode, entity_type, entity_id] = JSON.parse(key);
          if (sessionCode !== code) continue;
          const [position, row_data] = JSON.parse(serialized);
          rows.push({ entity_type, entity_id, row_data, position });
        }
        if (this.shiftDetailsStorageEnabled) {
          // Backups remain complete even though runtime loading is lazy.
          // This query is only used by the scheduled/manual backup path.
          const [details] = await this.pool.query(`SELECT shift_id,detail_id,position,contact_data
            FROM vc_shift_unfinished_contacts WHERE session_code=? ORDER BY shift_id,position,detail_id`, [code])
          for (const detail of details) rows.push({
            entity_type: "shift_unfinished", entity_id: `${detail.shift_id}:${detail.detail_id}`,
            row_data: parseJson(detail.contact_data), position: Number(detail.position)
          });
        }
        completeSessions.push([code, hydrateSessionData(data, rows)]);
      }
      sessions = Object.fromEntries(completeSessions);
    }
    if (this.contactBookStorageEnabled) {
      const [metadataRows] = await this.pool.query("SELECT session_code,revision,book_data FROM vc_contact_book_meta");
      const [contactRows] = await this.pool.query("SELECT session_code,contact_data FROM vc_contact_book_contacts ORDER BY session_code,position,contact_id");
      const contacts = new Map();
      for (const row of contactRows) {
        if (!contacts.has(row.session_code)) contacts.set(row.session_code, []);
        contacts.get(row.session_code).push(parseJson(row.contact_data));
      }
      for (const row of metadataRows) {
        if (!sessions[row.session_code]) continue;
        sessions[row.session_code].contactBook = { ...parseJson(row.book_data), contacts: contacts.get(row.session_code) || [] };
        sessions[row.session_code].contactBookRevision = Number(row.revision || 0);
      }
    } else for (const [code, book] of this.contactBookCache) {
      if (sessions[code]) sessions[code].contactBook = book;
    }
    await this.atomicJson(file, payload || {
      version: 1, createdAt: new Date().toISOString(), pendingDatabase: this.pendingDatabase,
      sessions, records: [...this.records.values()]
    });
    return file;
  }

  startBackups() {
    const hours = Number(this.env.CALL_BACKUP_INTERVAL_HOURS ?? (this.databaseOnly ? 0 : 24));
    if (hours <= 0) return;
    this.backupTimer = setInterval(() => {
      this.saveChain.then(() => this.backup()).catch(error =>
        console.error("[BACKUP] No se pudo crear la copia:", error.code || "BACKUP_FAILED"));
    }, hours * 60 * 60 * 1000);
    this.backupTimer.unref();
  }

  async restoreBackup(file, sessionsMap) {
    const backup = await this.readJson(file, null);
    if (backup?.version !== 1 || !Array.isArray(backup.records) || !backup.sessions) {
      throw new Error("La copia no tiene un formato válido.");
    }
    for (const entry of backup.records) this.remember(entry.code, entry.row);
    for (const [code, session] of Object.entries(backup.sessions)) {
      if (!sessionsMap.has(code)) sessionsMap.set(code, this.cleanSessionOnLoad(session));
    }
    return this.save(sessionsMap);
  }

  async close() {
    clearInterval(this.backupTimer);
    await this.saveChain;
    if (this.pool) await this.pool.end();
  }
}
