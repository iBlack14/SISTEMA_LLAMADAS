import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceAudioSignature, isValidVoiceAudioSignature } from "../../services/calls/voice-greetings.js";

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
