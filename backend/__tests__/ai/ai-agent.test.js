import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAiAgentService,
  pcm16kToWavBuffer,
  wavToPcm16kMono
} from "../../services/ai/ai-agent.js";

test("pcm16kToWavBuffer and wavToPcm16kMono preserve 16kHz PCM audio", () => {
  const pcm = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) {
    pcm.writeInt16LE((i * 73) % 10000, i * 2);
  }
  const wav = pcm16kToWavBuffer(pcm, 16000, 1);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  const roundtrip = wavToPcm16kMono(wav);
  assert.deepEqual(roundtrip, pcm);
});

test("ai-agent service updates config, masks api key and stores voice sample", async () => {
  const service = createAiAgentService({ persistence: { pool: null } });

  const initial = await service.getConfig();
  assert.equal(initial.ttsEngine, "chatterbox");
  assert.equal(initial.voiceSample.hasSample, false);

  const updated = await service.updateConfig({
    name: "Asistente Ventas",
    greetingText: "Hola, soy tu asistente.",
    systemPrompt: "Responde breve en español.",
    ttsEngine: "xtts_v2",
    llmApiKey: "sk-secret-1234567890"
  });
  assert.equal(updated.name, "Asistente Ventas");
  assert.equal(updated.ttsEngine, "xtts_v2");
  assert.equal(updated.hasLlmApiKey, true);
  assert.ok(!updated.llmApiKeyMasked.includes("123456"));

  const sample = Buffer.from("RIFFfakewavdata");
  const withVoice = await service.saveVoiceSample(sample, "mi-voz.wav", "audio/wav");
  assert.equal(withVoice.voiceSample.hasSample, true);
  assert.equal(withVoice.voiceSample.filename, "mi-voz.wav");

  const bin = await service.getVoiceSampleBinary();
  assert.deepEqual(bin.data, sample);

  const afterDelete = await service.deleteVoiceSample();
  assert.equal(afterDelete.voiceSample.hasSample, false);
});
