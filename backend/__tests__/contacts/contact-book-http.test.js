import {test} from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {registerSessions} from "../../routes/sessions.js";
import {registerSessionAccess} from "../../middleware/operational-access.js";
import {createSessionAccess} from "../../middleware/session-access.js";
import {SessionPersistence} from "../../shared/persistence.js";
import {normalizeBook} from "../../services/campaigns/contact-book.js";
import {createRestrictions} from "../../services/calls/restrictions.js";

test("contact book HTTP: access, literal search, cursor, progress and scoped edits", async t => {
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => { if (req.headers.user) req.user = {id:req.headers.user}; next(); });
  const contacts = Array.from({length:205}, (_,i) => ({id:`id${i}`,phone:String(900000000+i),name:i ? `Test ${i}` : `A%_'"Z`}));
  const session = {dashboardToken:"test",contactBook:normalizeBook({contacts,
    preferences:{pairingListAssignments:{slot1:"Principal"}}}),contactBookRevision:1,
    pairingSlots:[{id:"slot1",deviceId:"dev1"}]};
  const persistence = new SessionPersistence(undefined,{env:{},databaseOnly:false});
  persistence.save = async () => {};
  persistence.records.set("attempt",{code:"ABC",row:{phone:contacts[0].phone,startedAt:"2022-01-01",technicalResult:"numero_incorrecto"}});
  const runtime = {app,persistence,sessions:new Map([["ABC",session]]),historyGate:{serialize:(_,fn)=>fn()},
    auth:{requireUser:(req,res,next)=>req.user ? next() : res.sendStatus(401),csrf:(_,res,next)=>next(),canAccess:user=>user.id==="allowed"}};
  const services = {...createSessionAccess(runtime),...createRestrictions(runtime,{})};
  registerSessionAccess(runtime,services);
  registerSessions(runtime,services);
  const server = app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/session/ABC/contact-book`;
  const headers = {user:"allowed","X-Dashboard-Token":"test","Content-Type":"application/json"};
  const get = async (path="") => {
    const response = await fetch(base+path,{headers});
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"no-store");
    return response.json();
  };
  for (const path of ["","/contacts","/operations"]) {
    assert.equal((await fetch(base+path)).status,401);
    assert.equal((await fetch(base+path,{headers:{...headers,user:"other"}})).status,403);
    assert.equal((await fetch(base+path,{headers:{user:"allowed"}})).status,401);
  }
  const summary = await get();
  assert.equal(summary.totals.Principal,205);
  assert.equal(summary.calledCounts.Principal,1);
  assert.equal(summary.contacts,undefined);
  assert.equal((await get("/contacts")).items.length,50);
  const first = await get("/contacts?limit=500");
  assert.equal(first.items.length,200);
  assert.equal(first.items[0].doNotCall,true);
  assert.equal(first.items[0].attempts,1);
  const second = await get("/contacts?cursor="+first.nextCursor);
  assert.deepEqual(second.items.map(c=>c.id),contacts.slice(200).map(c=>c.id));
  assert.equal(second.nextCursor,null);
  for (const q of ["%","_",`'`,`"`]) assert.equal((await get("/contacts?"+new URLSearchParams({q}))).total,1);
  assert.equal((await get("/contacts?list=missing")).total,0);
  assert.equal((await fetch(base+"/contacts?cursor=invalid",{headers})).status,400);
  const beyond = Buffer.from(JSON.stringify({position:999,id:"id"})).toString("base64url");
  assert.deepEqual((await get("/contacts?cursor="+beyond)).items,[]);
  const operations = await get("/operations");
  assert.deepEqual(operations.counts,{pending:204,active:0,finished:1});
  assert.equal(operations.pendingByList.Principal,204);
  assert.equal(operations.total,204);
  assert.equal(operations.items.length,25);
  assert.equal(operations.items[0].team,"dev1");
  assert.equal((await get("/operations?category=finished")).total,1);
  assert.equal((await get("/operations?q=Test+204")).items[0].contact.name,"Test 204");
  assert.equal((await get("/operations?team=other")).total,0);
  const statsOnly = await get("/operations?statsOnly=1");
  assert.deepEqual(statsOnly.items,[]);
  assert.equal(statsOnly.total,204);
  assert.deepEqual(statsOnly.counts,{pending:204,active:0,finished:1});
  assert.equal((await fetch(base+"/operations?statsOnly=2",{headers})).status,400);
  const edit = revision => fetch(base,{method:"PATCH",headers,body:JSON.stringify({revision,action:"edit",id:"id204",contact:{name:"Edited"}})});
  assert.equal((await edit(1)).status,200);
  assert.equal((await edit(1)).status,409);
  assert.equal((await get("/contacts?q=Edited")).total,1);
  assert.equal((await get()).totals.Principal,205);
  const imported = await fetch(base+"/import",{method:"POST",headers,body:JSON.stringify({batches:[{list:"Import",contacts:[{name:"Imported",phone:"999888777"}]}]})});
  assert.equal(imported.status,200);
  assert.equal((await get("/contacts?list=Import")).total,1);
  const invalidImport = await fetch(base+"/import",{method:"POST",headers,body:JSON.stringify({
    batches:[{list:"Invalid",contacts:[{name:"Fijo no llamable",phone:"01444555"}]}]
  })});
  assert.equal(invalidImport.status,422);
  assert.match((await invalidImport.json()).error,/1 no tienen 9 dígitos llamables/);

  let storedEdit = null;
  persistence.databaseConfigured = true;
  persistence.contactBookStorageEnabled = true;
  persistence.editStoredContactBook = async (code, storedSession, operation) => {
    storedEdit = {code, session:storedSession, operation};
    storedSession.contactBookRevision = 599;
    return 599;
  };
  session.contactBookRevision = 597;
  const normalizedEdit = await fetch(base,{method:"PATCH",headers,
    body:JSON.stringify({revision:598,action:"preference",key:"pairingListAssignments",value:{slot1:"Principal"}})});
  assert.equal(normalizedEdit.status,200,"normalized MySQL transaction should validate its own revision");
  assert.equal((await normalizedEdit.json()).revision,599);
  assert.equal(storedEdit.code,"ABC");
  assert.equal(storedEdit.operation.revision,598);
});
