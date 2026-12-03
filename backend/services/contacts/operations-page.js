import {phoneKey} from "../campaigns/contact-book.js";

// A campaign or turn can contain contacts that are no longer in the book.
// Overlay those rows before counting/filtering; the book page is independent.
export async function operationsPage(runtime, services, code, session, {team, category, q, offset}) {
  const extras = new Map();
  const workers = new Map((session.phoneWorkers || []).map(w => [w.activeContactId,w]));
  const assignments = session.contactBook?.preferences?.pairingListAssignments || {};
  const live = session.campaign?.contacts || [];
  const pending = session.shiftManagement?.pendingContacts || [];
  const key = c => JSON.stringify([c.list || "Principal",phoneKey(c.phone)]);
  for (const contact of pending) extras.set(key(contact), {contact, pending:true});
  for (const contact of live) {
    const worker = workers.get(contact.id);
    const active = ["dialing","ringing","in_call"].includes(contact.status) ||
      (worker && ["dialing","ringing","in_call"].includes(worker.callState));
    extras.set(key(contact), {...extras.get(key(contact)), contact,
      active:Boolean(active), workerId:contact.assignedWorkerId || contact.targetWorkerId || "",
      pending:extras.has(key(contact)) || ["pending","retry_pending","held"].includes(contact.status),
      finished:["completed","failed","awaiting_callback"].includes(contact.status) || Number(contact.attempts)>0});
  }
  const blocks = services.annualBlocks();
  const manual = new Set(services.globalBlockedNumbers().map(row => phoneKey(row.phone)));
  const permanent = new Set([...manual,...[...blocks].filter(([,v]) => v.permanent).map(([k]) => k)]);
  const restrictions = [...new Set([...blocks.keys(),...manual])].map(phone => ({phone,permanent:permanent.has(phone)}));
  const slots = session.pairingSlots || [];
  const counts = {pending:0,active:0,finished:0};
  const pendingByList = Object.create(null);
  const db = runtime.persistence;
  let items, total;
  if (db.databaseConfigured && db.contactBookStorageEnabled) {
    // Only transient campaign/turn state is supplied as JSON; directory rows stay in MySQL.
    const sql = `WITH extras AS (
      SELECT * FROM JSON_TABLE(?, '$[*]' COLUMNS (phone VARCHAR(64) PATH '$.phone', list_name VARCHAR(255) PATH '$.list',
        data JSON PATH '$.contact', active BOOL PATH '$.active', pending BOOL PATH '$.pending',
        finished BOOL PATH '$.finished', worker VARCHAR(191) PATH '$.workerId')) x
    ), sources AS (
      SELECT position,contact_id,phone,list_name,contact_data FROM vc_contact_book_contacts WHERE session_code=?
      UNION ALL SELECT 4294967296,JSON_UNQUOTE(JSON_EXTRACT(data,'$.id')),phone,list_name,data FROM extras e
        WHERE NOT EXISTS (SELECT 1 FROM vc_contact_book_contacts c WHERE c.session_code=? AND c.phone=e.phone AND BINARY c.list_name=BINARY e.list_name)
    ), classified AS (
      SELECT s.*,COALESCE(NULLIF(e.worker,''),a.worker,'unassigned') AS team,
        CASE WHEN e.active THEN 'active' WHEN r.permanent THEN 'finished' WHEN e.pending THEN 'pending'
          WHEN r.phone IS NOT NULL OR e.finished OR CAST(JSON_UNQUOTE(JSON_EXTRACT(s.contact_data,'$.attempts')) AS UNSIGNED)>0
            OR CAST(JSON_UNQUOTE(JSON_EXTRACT(m.book_data,CONCAT('$.calledCounts.',JSON_QUOTE(s.contact_id)))) AS UNSIGNED)>0
            THEN 'finished' ELSE 'pending' END AS category
      FROM sources s LEFT JOIN extras e ON s.phone=e.phone AND BINARY s.list_name=BINARY e.list_name
      LEFT JOIN vc_contact_book_meta m ON m.session_code=?
      LEFT JOIN JSON_TABLE(?, '$[*]' COLUMNS (phone VARCHAR(64) PATH '$.phone', permanent BOOL PATH '$.permanent')) r ON r.phone=s.phone
      LEFT JOIN JSON_TABLE(?, '$[*]' COLUMNS (slot VARCHAR(191) PATH '$.id', worker VARCHAR(191) PATH '$.deviceId')) a
        ON BINARY s.list_name=BINARY JSON_UNQUOTE(JSON_EXTRACT(m.book_data,CONCAT('$.preferences.pairingListAssignments.',JSON_QUOTE(a.slot))))
      WHERE s.phone REGEXP '^[0-9]{9}$'
    )`;
    const params = [JSON.stringify([...extras.values()].map(row => ({...row,list:row.contact.list || "Principal",phone:phoneKey(row.contact.phone)}))),
      code,code,code,JSON.stringify(restrictions),JSON.stringify(slots.map(({id,deviceId}) => ({id,deviceId})).filter(s => s.deviceId))];
    const where = ` FROM classified WHERE (?='all' OR team=?)`;
    const values = [...params,team,team];
    const [stats] = await db.pool.execute(sql + ` SELECT MIN(list_name) list,category,COUNT(*) AS n,
      SUM(CASE WHEN (?='all' OR team=?) THEN 1 ELSE 0 END) AS teamCount FROM classified GROUP BY BINARY list_name,category`, values);
    for (const row of stats) {
      counts[row.category] += Number(row.teamCount);
      if (row.category === "pending") pendingByList[row.list] = Number(row.n);
    }
    const pattern = `%${q.replace(/[!%_]/g,"!$&")}%`;
    const filtered = where + ` AND category=? AND LOWER(CONCAT_WS(' ',JSON_UNQUOTE(JSON_EXTRACT(contact_data,'$.name')),phone,list_name)) LIKE ? ESCAPE '!'`;
    const filters = [...values,category,pattern];
    const [[row]] = await db.pool.execute(sql + ` SELECT COUNT(*) AS n` + filtered, filters);
    total = Number(row.n);
    const [rows] = await db.pool.execute(sql + ` SELECT contact_data,team` + filtered + ` ORDER BY position,contact_id LIMIT 25 OFFSET ?`, [...filters,String(offset)]);
    items = rows.map(r => ({contact:typeof r.contact_data === "string" ? JSON.parse(r.contact_data) : r.contact_data, team:r.team}));
  } else {
    const sources = new Map((session.contactBook?.contacts || []).map(c => [key(c),c]));
    for (const [k,{contact}] of extras) if (!sources.has(k)) sources.set(k,contact);
    items = []; total = 0;
    for (const [k,contact] of sources) {
      const phone = phoneKey(contact.phone), list = contact.list || "Principal";
      if (!/^\d{9}$/.test(phone)) continue;
      const e = extras.get(k);
      const device = e?.workerId || slots.find(s => assignments[s.id] === list)?.deviceId || "unassigned";
      const state = e?.active ? "active" : permanent.has(phone) ? "finished" : e?.pending ? "pending" :
        blocks.has(phone) || e?.finished || contact.attempts || session.contactBook?.calledCounts?.[contact.id] ? "finished" : "pending";
      if (state === "pending") pendingByList[list] = (pendingByList[list] || 0)+1;
      if (team !== "all" && device !== team) continue;
      counts[state]++;
      if (state !== category || !`${contact.name} ${phone} ${list}`.toLowerCase().includes(q)) continue;
      if (total++ >= offset && items.length < 25) items.push({contact,team:device});
    }
  }
  for (const row of items) {
    const phone = phoneKey(row.contact.phone);
    row.block = blocks.get(phone);
    row.manualBlocked = manual.has(phone);
  }
  return {items,counts,total,pendingByList};
}
