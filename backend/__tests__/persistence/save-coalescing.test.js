import test from "node:test";
import assert from "node:assert/strict";
import { SessionPersistence } from "../../shared/persistence.js";

test("a burst of saves on the same map builds one snapshot after the running commit", async () => {
  const storage = new SessionPersistence(undefined, {
    env: { DB_HOST: "unused", DB_USER: "unused", DB_NAME: "unused" }
  });
  storage.schemaReady = true;
  storage.sessionDataStorageEnabled = false;
  storage.sessionRowsStorageEnabled = false;
  storage.databaseOnly = true;

  const session = { counter: 0, campaign: { contacts: [], history: [] } };
  const sessions = new Map([["S1", session]]);
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const saved = [];
  storage.saveNow = async (snapshot, changedCodes, metrics) => {
    calls += 1;
    saved.push({ snapshot: structuredClone(snapshot), changedCodes, metrics });
    if (calls === 1) await firstGate;
    return { committed: true, mode: "mysql" };
  };

  session.counter = 1;
  const first = storage.save(sessions, ["S1"]);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls, 1);

  // Several phone events arrive while the first transaction is still running.
  session.counter = 2;
  const second = storage.save(sessions, ["S1"]);
  session.counter = 3;
  const third = storage.save(sessions, ["S1"]);
  assert.equal(storage.pendingSaveJobs.length, 1);
  assert.equal(storage.pendingSaveJobs[0].waiters.length, 2);

  releaseFirst();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  assert.equal(saved[0].snapshot.S1.counter, 1);
  assert.equal(saved[1].snapshot.S1.counter, 3);
  assert.deepEqual(saved[1].changedCodes, ["S1"]);
  assert.equal(saved[1].metrics.coalescedSaves, 2);
  assert.equal(storage.pendingSaveJobs.length, 0);
});
