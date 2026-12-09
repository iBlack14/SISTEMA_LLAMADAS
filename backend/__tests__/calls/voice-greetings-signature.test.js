import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceAudioSignature, createVoiceGreetingsService, getVoiceAudioContentType, getVoiceDownloadToken, isValidVoiceAudioSignature } from "../../services/calls/voice-greetings.js";

test("voice audio signatures bind the session, profile and slot", () => {
  const session = { dashboardToken: "dashboard-token" };
  const signature = createVoiceAudioSignature(session.dashboardToken, "KTJRJ9", 4, "morning");

  assert.match(signature, /^[a-f0-9]{32}$/);
  assert.equal(isValidVoiceAudioSignature(session, "KTJRJ9", 4, "morning", signature), true);
  assert.equal(isValidVoiceAudioSignature(session, "KTJRJ9", 4, "night", signature), false);
  assert.equal(isValidVoiceAudioSignature(session, "KTJRJ9", 5, "morning", signature), false);
  assert.equal(isValidVoiceAudioSignature(session, "OTHER1", 4, "morning", signature), false);
  assert.equal(isValidVoiceAudioSignature({ dashboardToken: "other" }, "KTJRJ9", 4, "morning", signature), false);
  assert.equal(isValidVoiceAudioSignature(session, "KTJRJ9", 4, "morning", ""), false);
  assert.equal(isValidVoiceAudioSignature(session, "KTJRJ9", 4, "morning", signature.slice(0, 16)), false);
});

test("voice audio content type follows the uploaded file extension", () => {
  assert.equal(getVoiceAudioContentType("saludo.ogg"), "audio/ogg");
  assert.equal(getVoiceAudioContentType("saludo.MP3"), "audio/mpeg");
  assert.equal(getVoiceAudioContentType("saludo.m4a"), "audio/mp4");
  assert.equal(getVoiceAudioContentType("saludo.unknown"), "application/octet-stream");
});

test("voice downloads use the credential type used by the current socket", () => {
  const session = {
    pairingToken: "session-token",
    pairingSlots: [
      { id: "slot-1", deviceId: "phone-1", token: "current-slot-token" }
    ]
  };

  assert.equal(getVoiceDownloadToken(session, "slot-1"), "current-slot-token");
  assert.equal(getVoiceDownloadToken(session, "phone-1"), "session-token");
  assert.equal(getVoiceDownloadToken(session, ""), "session-token");
  assert.equal(getVoiceDownloadToken(session, "unknown-slot"), "session-token");
});

test("voice device connection status comes from the live phone socket, not stale DB state", async () => {
  const profile = {
    id: 1,
    name: "Principal",
    mode: "auto",
    afternoon_hour: 13,
    night_hour: 18,
    is_default: 1,
    morning_filename: "",
    morning_sha256: "",
    afternoon_filename: "",
    afternoon_sha256: "",
    night_filename: "",
    night_sha256: ""
  };
  const pool = {
    async query(sql) {
      if (sql.includes("SELECT id, is_default")) return [[{ id: 1, is_default: 1 }]];
      if (sql.includes("SELECT id, name, mode")) return [[profile]];
      if (sql.includes("SELECT device_id, profile_id")) return [[]];
      if (sql.includes("SELECT device_id, position")) {
        return [[
          { device_id: "offline-phone", connected: 1 },
          { device_id: "online-phone", connected: 0 },
          { device_id: "unpaired-phone", connected: 1 }
        ]];
      }
      return [[]];
    }
  };
  const runtime = {
    persistence: { pool },
    sessions: new Map([["ABC123", {
      phoneWorkers: [
        { id: "offline-phone", connected: false, socketId: null },
        { id: "online-phone", connected: true, socketId: "socket-1" }
      ]
    }]])
  };
  const service = createVoiceGreetingsService(runtime);

  const devices = await service.listDeviceAssignments();

  assert.equal(devices.find(device => device.deviceId === "offline-phone").connected, false);
  assert.equal(devices.find(device => device.deviceId === "online-phone").connected, true);
  assert.equal(devices.find(device => device.deviceId === "unpaired-phone").connected, false);
});
