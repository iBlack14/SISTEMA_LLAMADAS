import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { SessionPersistence } from "../../shared/persistence.js";

test("overlapping report ranges load each archive once and preserve other dates", async () => {
  const p = new SessionPersistence(undefined, { env: { DB_HOST: "test", DB_USER: "test", DB_NAME: "test" } });
  p.sessionDataStorageEnabled = true;
  const archive = { id: "a_1", date: "2026-11-26", contacts: [], history: [] };
  const session = { reportArchive: [archive, { id: "b", date: "2026-12-01" }] };
  let reads = 0;
  p.pool = { query: async () => [[{ mn: 0, mx: 1 }]] };
  p.queryCompressedRows = async (_sql, params) => {
    reads++;
    assert.equal(params.at(-1), "a!_1:%");
    const text = [
      { archiveId: "a_1", contact: { id: "c1" } },
      { archiveId: "a_1", attempt: { attemptId: "t1" } }
    ].map(JSON.stringify).join("\n");
    return [[{ row_count: 2, payload: Buffer.concat([Buffer.alloc(4), deflateSync(text)]) }]];
  };
  await Promise.all([
    p.loadReportArchiveRange("S", session, { date: "2026-11-26" }),
    p.loadReportArchiveRange("S", session, { from: "2026-11-01", to: "2026-11-30" })
  ]);
  assert.equal(reads, 1);
  assert.equal(archive.contacts.length, 1);
  assert.equal(archive.history.length, 1);
  assert.equal(session.reportArchive[1].contacts, undefined);
  assert.equal(p.reportArchiveLoaded.has("S"), false);
});

test("incomplete compressed reports fail without marking details as loaded", async () => {
  const p = new SessionPersistence(undefined, { env: { DB_HOST: "test", DB_USER: "test", DB_NAME: "test" } });
  p.sessionDataStorageEnabled = true;
  p.pool = { query: async () => [[{ mn: 0, mx: 1 }]] };
  p.queryCompressedRows = async () => [[{
    row_count: 2,
    payload: Buffer.concat([Buffer.alloc(4), deflateSync('{"archiveId":"a","contact":{"id":"c"}}')])
  }]];
  const session = { reportArchive: [{ id: "a", date: "2026-11-26" }] };
  await assert.rejects(p.loadReportArchiveRange("S", session, { date: "2026-11-26" }), /incompleto/);
  assert.equal(p.reportArchiveLoaded.has("S"), false);
  assert.equal(session.reportArchive[0].contacts, undefined);
});
