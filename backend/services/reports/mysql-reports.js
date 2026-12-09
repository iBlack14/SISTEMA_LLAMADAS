import { isAnsweredAttempt, isVoicemailAttempt, attemptResultLabel } from "../../../shared/reports/report-metrics.js";
import { phoneKey } from "../campaigns/contact-book.js";

function parseRowData(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try { return JSON.parse(String(raw)); } catch { return {}; }
}

function formatWorkerLabel(name, workerId, positionFor) {
  const cleanName = String(name || "").trim() || String(workerId || "").trim() || "SIN EQUIPO";
  const pos = positionFor ? String(positionFor(workerId) || "").trim() : "";
  if (!pos) return cleanName;
  return cleanName.includes(pos) ? cleanName : `${cleanName} ${pos}`;
}

export async function queryMysqlCalendarDates(pool, { sessionCodes = [], year = "" } = {}) {
  const dates = {};
  if (!pool || !sessionCodes.length) return dates;
  const placeholders = sessionCodes.map(() => "?").join(",");
  const params = [...sessionCodes];
  let yearSql = "";
  if (year && /^\d{4}$/.test(year)) {
    yearSql = " AND YEAR(report_date) = ?";
    params.push(Number(year));
  }
  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(report_date, '%Y-%m-%d') AS d, COUNT(*) AS cnt
       FROM vc_call_attempts
      WHERE report_date IS NOT NULL
        AND session_code IN (${placeholders})${yearSql}
      GROUP BY report_date`,
    params
  );
  for (const row of rows) {
    if (row.d) dates[String(row.d)] = Number(row.cnt || 0);
  }
  return dates;
}

export async function queryMysqlReportsBySession(pool, {
  sessionCodes = [],
  date = "",
  from = "",
  to = "",
  positionFor = null,
  context = { restrictions: new Map(), blocked: new Set() }
} = {}) {
  const bySession = new Map();
  if (!pool || !sessionCodes.length) return bySession;

  const placeholders = sessionCodes.map(() => "?").join(",");
  const params = [...sessionCodes];
  let dateSql = "";
  if (date) {
    dateSql = " AND a.report_date = ?";
    params.push(date);
  } else if (from && to) {
    dateSql = " AND a.report_date >= ? AND a.report_date <= ?";
    params.push(from, to);
  }

  const [attemptRows] = await pool.query(
    `SELECT a.session_code AS sessionCode,
            a.attempt_id AS attemptId,
            a.contact_id AS contactId,
            a.campaign_id AS campaignId,
            a.shift_id AS shiftId,
            a.worker_id AS workerId,
            a.phone,
            DATE_FORMAT(a.report_date, '%Y-%m-%d') AS reportDate,
            a.started_at AS startedAt,
            a.connected_at AS connectedAt,
            a.ended_at AS endedAt,
            a.waiting_seconds AS waitingSeconds,
            a.connected_seconds AS connectedSeconds,
            a.total_seconds AS totalSeconds,
            a.technical_result AS technicalResult,
            a.commercial_result AS commercialResult,
            a.row_data AS rowData,
            c.name AS contactName,
            c.list_name AS contactList,
            cp.list_name AS campaignList,
            d.name AS deviceName,
            t.label AS shiftLabel
       FROM vc_call_attempts a
       LEFT JOIN vc_call_contacts c ON c.session_code = a.session_code AND c.contact_id = a.contact_id
       LEFT JOIN vc_call_campaigns cp ON cp.session_code = a.session_code AND cp.campaign_id = a.campaign_id
       LEFT JOIN vc_call_devices d ON d.session_code = a.session_code AND d.device_id = a.worker_id
       LEFT JOIN vc_call_turns t ON t.session_code = a.session_code AND t.turn_id = a.shift_id
      WHERE a.session_code IN (${placeholders})
        AND a.report_date IS NOT NULL${dateSql}
      ORDER BY a.report_date DESC, a.started_at DESC`,
    params
  );

  const { restrictions, blocked } = context;
  const groups = new Map();

  for (const r of attemptRows) {
    const extra = parseRowData(r.rowData);
    const sessionCode = String(r.sessionCode);
    const reportDate = String(r.reportDate || "");
    const rubro = String(r.contactList || r.campaignList || extra.listName || extra.rubro || "Llamadas directas").trim();
    const key = `${sessionCode}\u0000${reportDate}\u0000${rubro}`;

    let group = groups.get(key);
    if (!group) {
      group = {
        id: `mysql-${reportDate}-${rubro.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`,
        sessionCode,
        date: reportDate,
        rubro,
        calls: [],
        rowMap: new Map(),
        teamShifts: {}
      };
      groups.set(key, group);
    }

    const workerId = String(r.workerId || "");
    const workerName = formatWorkerLabel(r.deviceName || extra.workerName, workerId, positionFor);
    const technicalResult = String(r.technicalResult || extra.technicalResult || "").toLowerCase();
    const commercialResult = String(r.commercialResult || extra.commercialResult || "");
    const durationSeconds = Number(r.connectedSeconds || extra.durationSeconds || 0);
    const startedAt = r.startedAt ? new Date(r.startedAt).toISOString() : (extra.startedAt || null);
    const connectedAt = r.connectedAt ? new Date(r.connectedAt).toISOString() : (extra.connectedAt || null);
    const endedAt = r.endedAt ? new Date(r.endedAt).toISOString() : (extra.endedAt || null);

    const callObj = {
      attemptId: String(r.attemptId),
      contactId: String(r.contactId || ""),
      phone: String(r.phone || ""),
      contactName: String(r.contactName || extra.contactName || r.phone || ""),
      listName: rubro,
      workerId,
      workerName,
      shiftId: String(r.shiftId || ""),
      shiftLabel: String(r.shiftLabel || ""),
      startedAt,
      connectedAt,
      endedAt,
      waitingSeconds: Number(r.waitingSeconds || 0),
      connectedSeconds: Number(r.connectedSeconds || 0),
      durationSeconds,
      totalSeconds: Number(r.totalSeconds || 0),
      technicalResult,
      commercialResult,
      result: commercialResult || technicalResult
    };
    group.calls.push(callObj);

    const rowKey = String(r.contactId || phoneKey(r.phone) || r.attemptId);
    if (!group.rowMap.has(rowKey)) {
      const outcome = { ...callObj, technicalResult };
      const answered = isAnsweredAttempt(outcome);
      const voicemail = isVoicemailAttempt(outcome);
      const inoperable = attemptResultLabel(outcome) === "INOPERABLE";
      const normalizedPhone = phoneKey(r.phone);

      group.rowMap.set(rowKey, {
        id: String(r.contactId || r.attemptId),
        sessionCode,
        name: String(r.contactName || extra.contactName || r.phone || "Llamada directa"),
        phone: String(r.phone || ""),
        listName: rubro,
        workerId,
        workerName,
        durationSeconds,
        technicalResult,
        result: commercialResult || technicalResult,
        doNotCall: Boolean(restrictions.get(normalizedPhone)?.permanent),
        manualBlocked: blocked.has(normalizedPhone),
        answered,
        voicemail,
        inoperable,
        pending: !answered && !inoperable && !voicemail,
        lastCallAt: startedAt
      });
    }
  }

  for (const group of groups.values()) {
    const rows = [...group.rowMap.values()];
    const report = {
      id: group.id,
      date: group.date,
      rubro: group.rubro,
      numbers: rows.length,
      totalCalls: Math.max(group.calls.length, rows.filter(c => c.answered || c.voicemail || c.inoperable).length),
      calls: group.calls,
      teamShifts: group.teamShifts,
      answered: rows.filter(c => c.answered).length,
      voicemail: rows.filter(c => c.voicemail).length,
      inoperable: rows.filter(c => c.inoperable).length,
      pending: rows.filter(c => c.pending).length,
      rows
    };
    if (!bySession.has(group.sessionCode)) bySession.set(group.sessionCode, []);
    bySession.get(group.sessionCode).push(report);
  }

  return bySession;
}

export function mergeArchiveAndMysqlReports(archiveReports = [], mysqlReports = []) {
  if (!mysqlReports.length) return archiveReports;
  if (!archiveReports.length) return mysqlReports;

  const merged = archiveReports.map(r => ({
    ...r,
    calls: [...(r.calls || [])],
    rows: [...(r.rows || [])]
  }));

  const seenAttempts = new Set();
  const byDateRubro = new Map();
  for (const rep of merged) {
    for (const c of rep.calls) {
      if (c.attemptId) seenAttempts.add(String(c.attemptId));
    }
    byDateRubro.set(`${rep.date}\u0000${rep.rubro}`, rep);
  }

  for (const mRep of mysqlReports) {
    const missingCalls = (mRep.calls || []).filter(c => !c.attemptId || !seenAttempts.has(String(c.attemptId)));
    if (!missingCalls.length) continue;

    const existing = byDateRubro.get(`${mRep.date}\u0000${mRep.rubro}`);
    if (!existing) {
      merged.push(mRep);
      continue;
    }

    existing.calls.push(...missingCalls);
    const existingPhones = new Set(existing.rows.map(r => phoneKey(r.phone)));
    for (const mRow of mRep.rows || []) {
      if (!existingPhones.has(phoneKey(mRow.phone))) {
        existing.rows.push(mRow);
      }
    }
    existing.numbers = existing.rows.length;
    existing.answered = existing.rows.filter(c => c.answered).length;
    existing.voicemail = existing.rows.filter(c => c.voicemail).length;
    existing.inoperable = existing.rows.filter(c => c.inoperable).length;
    existing.pending = existing.rows.filter(c => c.pending).length;
    existing.totalCalls = Math.max(existing.calls.length, existing.answered + existing.voicemail + existing.inoperable);
  }

  return merged;
}
