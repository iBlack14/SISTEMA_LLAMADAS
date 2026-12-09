import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceAudioSignature, getVoiceAudioContentType, getVoiceDownloadToken, isValidVoiceAudioSignature } from "../../services/calls/voice-greetings.js";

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

test("voice downloads use the current pairing token assigned to that device", () => {
  const session = {
    pairingToken: "session-token",
    phoneWorkers: [{ id: "phone-1", pairingSlotId: "slot-1" }],
    pairingSlots: [
      { id: "slot-1", deviceId: "phone-1", token: "current-device-token" },
      { id: "slot-2", deviceId: "phone-2", token: "other-device-token" }
    ]
  };

  assert.equal(getVoiceDownloadToken(session, "phone-1"), "current-device-token");
  assert.equal(getVoiceDownloadToken(session, "phone-2"), "other-device-token");
  assert.equal(getVoiceDownloadToken(session, "phone-3"), "session-token");
});
