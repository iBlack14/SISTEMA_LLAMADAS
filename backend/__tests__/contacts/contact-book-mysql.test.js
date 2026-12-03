import {test} from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import {SessionPersistence} from "../../shared/persistence.js";
import {operationsPage, clearOperationsCache} from "../../services/contacts/operations-page.js";

test("MySQL: scoped writes, summary and literal LIKE on connection-local fixture tables", {
  skip:process.env.CONTACT_BOOK_TEST_MYSQL !== "1"
}, async t => {
  const db = await mysql.createConnection({host:process.env.DB_HOST,port:process.env.DB_PORT,user:process.env.DB_USER,
    password:process.env.DB_PASSWORD,database:process.env.DB_NAME});
  t.after(()=>db.end());
  const tables = ["vc_contact_book_contacts","vc_contact_book_meta","vc_call_attempts"];
  for (const table of tables) await db.query(`CREATE TEMPORARY TABLE qa_${table} LIKE ${table}`);
  const fixtureQuery = sql => sql.replace(/\bvc_(contact_book_meta|contact_book_contacts|call_attempts)\b/g, "qa_$&");
  const connection = {
    execute:(sql,values)=>db.execute(fixtureQuery(sql),values),
    query:(sql,values)=>db.query(fixtureQuery(sql),values),
    beginTransaction:()=>db.beginTransaction(),commit:()=>db.commit(),rollback:()=>db.rollback(),release(){}
  };
  const persistence = new SessionPersistence();
  persistence.pool = {getConnection:async()=>connection,execute:connection.execute,query:connection.query};
  persistence.databaseConfigured = true;
  persistence.contactBookStorageEnabled = true;
  const session = {};
  const edit = (revision,operation)=>persistence.editStoredContactBook("QA",session,{revision,...operation});
  for (const [index,name] of ["A%","B_","C'","D\""].entries()) {
    const id = `id${index}`;
    await edit(index,{action:"add",id,contact:{list:"Principal",phone:String(900000000+index),name,company:`Empresa${index}`}});
  }
  assert.equal(session.contactBook,null,"writes must not hydrate the directory");
  const page = q=>persistence.getContactBookPage("QA",session,{q,limit:2});
  for (const q of ["%","_",`'`,`"`,"empresa2"]) assert.equal((await page(q)).total,1);
  await edit(4,{action:"edit",id:"id1",contact:{name:"Edited"}});
  assert.equal((await page("edited")).total,1);
  await assert.rejects(edit(4,{action:"delete",id:"id0"}),{conflict:true});
  await edit(5,{action:"recordDial",id:"id3"});
  const summary = await persistence.getContactBookSummary("QA",session);
  assert.deepEqual(summary.totals,{Principal:4});
  assert.deepEqual(summary.calledCounts,{Principal:1});
  const runtime = {persistence};
  const alreadyCalled = new Set();
  const services = {annualBlocks:()=>new Map([...alreadyCalled].map(phone => [phone,
    {lastCalledAt:new Date().toISOString(),nextAllowedAt:new Date(Date.now()+86400000).toISOString()}])),
  globalBlockedNumbers:()=>[]};
  const operations = (filters={}) => operationsPage(runtime,services,"QA",session,
    {team:"all",category:"pending",q:"",offset:0,...filters});
  const pending = await operations();
  assert.deepEqual(pending.counts,{pending:3,active:0,finished:1});
  assert.equal(pending.pendingByList.Principal,3);
  assert.equal(pending.total,3);
  assert.deepEqual(pending.items.map(row=>row.contact.id),["id2","id1","id0"]);
  assert.equal(pending.items[0].contact.company,"Empresa2");
  const statsOnly = await operations({statsOnly:true});
  assert.deepEqual(statsOnly.items,[]);
  assert.equal(statsOnly.total,3);
  assert.equal((await operations({q:"edited"})).total,1);
  alreadyCalled.add("900000002");
  const afterCall = await operations();
  assert.deepEqual(afterCall.counts,{pending:2,active:0,finished:2});
  await edit(6,{action:"delete",id:"id1"});
  clearOperationsCache("QA");
  const afterDelete = await operations();
  assert.deepEqual(afterDelete.counts,{pending:1,active:0,finished:2});
  assert.equal(afterDelete.total,1);
  assert.equal((await page("")).total,3);
});
