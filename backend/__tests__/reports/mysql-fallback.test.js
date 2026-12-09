import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerReports } from "../../routes/reports.js";

async function withReports(query, run) {
  const app = express();
  registerReports({
    app,
    sessions: new Map([["VENTA1", { reportArchive: [] }]]),
    auth: { requireAdmin: (_req, _res, next) => next() },
    persistence: {
      pool: { query },
      loadShiftHeaders: async () => {},
      loadReportArchiveRange: async () => {}
    }
  }, {
    reportData: () => [],
    calendarReportDates: () => ({}),
    createReportContext: () => ({ restrictions: new Map(), blocked: new Set(["999111222"]) })
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

test("employee daily report recovers MySQL attempts without an archive, scoped to its workspace", async () => {
  await withReports(async (_sql, params) => {
    assert.deepEqual(params, ["VENTA1", "2026-12-08"]);
    return [[{ sessionCode: "VENTA1", attemptId: "attempt-1", contactId: "contact-1",
      reportDate: "2026-12-08", phone: "999111222", technicalResult: "answered",
      contactList: "Clientes", connectedSeconds: 20 }]];
  }, async base => {
    const response = await fetch(`${base}/api/session/VENTA1/reports/daily?date=2026-12-08`);
    assert.equal(response.status, 200);
    const { reports } = await response.json();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].totalCalls, 1);
    assert.equal(reports[0].rows[0].manualBlocked, true);
    assert.equal(reports[0].sessionCode, "VENTA1");
  });
});

test("employee calendar includes dates stored only in the attempt ledger", async () => {
  await withReports(async (_sql, params) => {
    assert.deepEqual(params, ["VENTA1", 2026]);
    return [[{ d: "2026-12-08", cnt: 12 }]];
  }, async base => {
    const response = await fetch(`${base}/api/session/VENTA1/reports/calendar?year=2026`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).dates, { "2026-12-08": 12 });
  });
});

test("database errors do not masquerade as an empty employee calendar or report", async () => {
  await withReports(async () => { throw Object.assign(new Error("Database unavailable"), { code: "ECONNRESET" }); }, async base => {
    for (const path of ["daily?date=2026-12-08", "calendar?year=2026"]) {
      const response = await fetch(`${base}/api/session/VENTA1/reports/${path}`);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).ok, false);
    }
  });
});
