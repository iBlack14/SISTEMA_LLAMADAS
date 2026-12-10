import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerVoiceGreetings } from "../../routes/voice-greetings.js";
import { registerSessionAccess } from "../../middleware/operational-access.js";
import { createVoiceAudioSignature } from "../../services/calls/voice-greetings.js";

test("phone greeting download uses its own credential before dashboard session guards", async t => {
  const app = express();
  const audio = Buffer.from("audio bytes");
  const session = {
    dashboardToken: "dashboard-secret",
    pairingToken: "phone-pairing-token",
    pairingSlots: []
  };
  const pool = {
    async query(sql) {
      if (sql.startsWith("CREATE TABLE")) return [[]];
      if (sql.includes("SELECT id, is_default, morning_sha256")) {
        return [[{ id: 3, is_default: 1, morning_sha256: "sha" }]];
      }
      if (sql.includes("morning_filename AS filename")) {
        return [[{ filename: "greeting.mp3", sha256: "sha", data: audio }]];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };
  const runtime = {
    app,
    auth: {
      requireUser: (_req, res) => res.sendStatus(401),
      csrf: (_req, _res, next) => next(),
      canAccess: async () => true
    },
    persistence: { pool },
    sessions: new Map([["TEST01", session]])
  };

  registerVoiceGreetings(runtime);
  registerSessionAccess(runtime, {
    requireDashboardAccess: (_req, res) => res.sendStatus(401)
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const signature = createVoiceAudioSignature(session.dashboardToken, "TEST01", 3, "morning");

  const download = await fetch(
    `${base}/api/session/TEST01/voice-audio/3/morning?sig=${signature}`
  );
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "audio/mpeg");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), audio);

  const unauthorized = await fetch(`${base}/api/session/TEST01/voice-audio/3/morning`);
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), {
    ok: false,
    error: "Token inválido para descargar saludo"
  });
});
