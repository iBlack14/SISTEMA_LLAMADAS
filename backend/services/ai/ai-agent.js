import crypto from "node:crypto";

export const AI_TTS_ENGINES = ["chatterbox", "xtts_v2", "custom_http"];
export const AI_STT_ENGINES = ["faster_whisper", "openai_compatible"];
export const AI_LLM_PROVIDERS = ["ollama", "openai_compatible", "gemini"];

const CONFIG_TABLE = `CREATE TABLE IF NOT EXISTS vc_ai_agent_config (
  id INT PRIMARY KEY DEFAULT 1,
  name VARCHAR(100) NOT NULL DEFAULT 'Agente Virtual IA',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  language VARCHAR(16) NOT NULL DEFAULT 'es',
  tts_engine VARCHAR(32) NOT NULL DEFAULT 'chatterbox',
  tts_url VARCHAR(500) NOT NULL DEFAULT 'http://localhost:8004',
  stt_engine VARCHAR(32) NOT NULL DEFAULT 'faster_whisper',
  stt_url VARCHAR(500) NOT NULL DEFAULT 'http://localhost:8000/v1/audio/transcriptions',
  llm_provider VARCHAR(32) NOT NULL DEFAULT 'ollama',
  llm_url VARCHAR(500) NOT NULL DEFAULT 'http://localhost:11434/v1/chat/completions',
  llm_model VARCHAR(120) NOT NULL DEFAULT 'llama3.1',
  llm_api_key VARCHAR(255) NOT NULL DEFAULT '',
  greeting_text TEXT NULL,
  system_prompt MEDIUMTEXT NULL,
  temperature DECIMAL(3,2) NOT NULL DEFAULT 0.60,
  max_turns INT NOT NULL DEFAULT 12,
  voice_sample_filename VARCHAR(255) NOT NULL DEFAULT '',
  voice_sample_mime VARCHAR(64) NOT NULL DEFAULT '',
  voice_sample_sha256 CHAR(64) NOT NULL DEFAULT '',
  voice_sample_data MEDIUMBLOB NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`;

const DEFAULT_GREETING = "Hola, qué tal, te saluda tu asistente virtual. ¿Con quién tengo el gusto de hablar?";
const DEFAULT_PROMPT = [
  "Eres un agente telefónico amable, natural y conciso que habla en español.",
  "Responde en máximo 2 o 3 oraciones cortas para que la conversación telefónica sea fluida.",
  "Si el cliente hace preguntas sobre el servicio, responde con claridad y ofrece agendar una llamada o enviar información por WhatsApp.",
  "No uses emojis ni formato markdown en tus respuestas porque serán leídas en voz alta."
].join("\n");

function normalizeEnum(value, allowed, fallback) {
  const clean = String(value || "").trim().toLowerCase();
  return allowed.includes(clean) ? clean : fallback;
}

function maskSecret(secret) {
  const s = String(secret || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

export function pcm16kToWavBuffer(pcmBuffer, sampleRate = 16000, channels = 1) {
  const dataLen = pcmBuffer.length;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLen, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, pcmBuffer]);
}

export function wavToPcm16kMono(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) return wavBuffer;
  if (wavBuffer.toString("ascii", 0, 4) !== "RIFF" || wavBuffer.toString("ascii", 8, 12) !== "WAVE") {
    return wavBuffer;
  }
  let offset = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = 44;
  let dataSize = wavBuffer.length - 44;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(bodyStart + 2);
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataStart = bodyStart;
      dataSize = Math.min(chunkSize, wavBuffer.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  const raw = wavBuffer.subarray(dataStart, dataStart + dataSize);
  if (bitsPerSample !== 16) return raw;
  const sampleCount = Math.floor(raw.length / (2 * channels));
  const mono = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      sum += raw.readInt16LE((i * channels + ch) * 2);
    }
    mono[i] = Math.round(sum / channels);
  }
  if (sampleRate === 16000) {
    return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength);
  }
  const ratio = sampleRate / 16000;
  const outLen = Math.max(1, Math.floor(mono.length / ratio));
  const resampled = Buffer.alloc(outLen * 2);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(Math.floor(i * ratio), mono.length - 1);
    resampled.writeInt16LE(mono[idx], i * 2);
  }
  return resampled;
}

export function createAiAgentService(runtime) {
  let schemaReady = false;
  let memoryConfig = {
    id: 1,
    name: "Agente Virtual IA",
    enabled: true,
    language: "es",
    ttsEngine: "chatterbox",
    ttsUrl: process.env.AI_TTS_URL || "http://localhost:8004",
    sttEngine: "faster_whisper",
    sttUrl: process.env.AI_STT_URL || "http://localhost:8000/v1/audio/transcriptions",
    llmProvider: "ollama",
    llmUrl: process.env.AI_LLM_URL || "http://localhost:11434/v1/chat/completions",
    llmModel: process.env.AI_LLM_MODEL || "llama3.1",
    llmApiKey: process.env.AI_LLM_API_KEY || "",
    greetingText: DEFAULT_GREETING,
    systemPrompt: DEFAULT_PROMPT,
    temperature: 0.6,
    maxTurns: 12,
    voiceSampleFilename: "",
    voiceSampleMime: "",
    voiceSampleSha256: "",
    voiceSampleData: null,
    updatedAt: null
  };

  function getPool() {
    return runtime.persistence?.pool || null;
  }

  async function ensureSchema() {
    const pool = getPool();
    if (!pool || schemaReady) return;
    await pool.query(CONFIG_TABLE);
    await pool.query(
      `INSERT IGNORE INTO vc_ai_agent_config (id, name, greeting_text, system_prompt, tts_url, stt_url, llm_url, llm_model)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)`,
      [
        memoryConfig.name,
        DEFAULT_GREETING,
        DEFAULT_PROMPT,
        memoryConfig.ttsUrl,
        memoryConfig.sttUrl,
        memoryConfig.llmUrl,
        memoryConfig.llmModel
      ]
    );
    schemaReady = true;
  }

  function mapRow(row) {
    return {
      id: Number(row.id || 1),
      name: String(row.name || "Agente Virtual IA"),
      enabled: Boolean(row.enabled),
      language: String(row.language || "es"),
      ttsEngine: normalizeEnum(row.tts_engine, AI_TTS_ENGINES, "chatterbox"),
      ttsUrl: String(row.tts_url || ""),
      sttEngine: normalizeEnum(row.stt_engine, AI_STT_ENGINES, "faster_whisper"),
      sttUrl: String(row.stt_url || ""),
      llmProvider: normalizeEnum(row.llm_provider, AI_LLM_PROVIDERS, "ollama"),
      llmUrl: String(row.llm_url || ""),
      llmModel: String(row.llm_model || ""),
      llmApiKey: String(row.llm_api_key || ""),
      greetingText: String(row.greeting_text || DEFAULT_GREETING),
      systemPrompt: String(row.system_prompt || DEFAULT_PROMPT),
      temperature: Number(row.temperature ?? 0.6),
      maxTurns: Number(row.max_turns ?? 12),
      voiceSampleFilename: String(row.voice_sample_filename || ""),
      voiceSampleMime: String(row.voice_sample_mime || ""),
      voiceSampleSha256: String(row.voice_sample_sha256 || ""),
      voiceSampleData: row.voice_sample_data || null,
      updatedAt: row.updated_at || null
    };
  }

  function serializePublic(cfg) {
    return {
      id: cfg.id,
      name: cfg.name,
      enabled: cfg.enabled,
      language: cfg.language,
      ttsEngine: cfg.ttsEngine,
      ttsUrl: cfg.ttsUrl,
      sttEngine: cfg.sttEngine,
      sttUrl: cfg.sttUrl,
      llmProvider: cfg.llmProvider,
      llmUrl: cfg.llmUrl,
      llmModel: cfg.llmModel,
      hasLlmApiKey: Boolean(cfg.llmApiKey),
      llmApiKeyMasked: maskSecret(cfg.llmApiKey),
      greetingText: cfg.greetingText,
      systemPrompt: cfg.systemPrompt,
      temperature: cfg.temperature,
      maxTurns: cfg.maxTurns,
      voiceSample: {
        hasSample: Boolean(cfg.voiceSampleSha256 && cfg.voiceSampleData?.length),
        filename: cfg.voiceSampleFilename,
        mime: cfg.voiceSampleMime,
        sha256: cfg.voiceSampleSha256,
        bytes: cfg.voiceSampleData?.length || 0
      },
      updatedAt: cfg.updatedAt
    };
  }

  async function getInternalConfig() {
    const pool = getPool();
    if (!pool) return memoryConfig;
    await ensureSchema();
    const [rows] = await pool.query("SELECT * FROM vc_ai_agent_config WHERE id = 1 LIMIT 1");
    if (!rows.length) return memoryConfig;
    memoryConfig = mapRow(rows[0]);
    return memoryConfig;
  }

  async function getConfig() {
    const cfg = await getInternalConfig();
    return serializePublic(cfg);
  }

  async function updateConfig(payload = {}) {
    const current = await getInternalConfig();
    const next = {
      ...current,
      name: String(payload.name ?? current.name).trim().slice(0, 100) || "Agente Virtual IA",
      enabled: payload.enabled === undefined ? current.enabled : Boolean(payload.enabled),
      language: String(payload.language ?? current.language).trim().slice(0, 16) || "es",
      ttsEngine: payload.ttsEngine === undefined ? current.ttsEngine : normalizeEnum(payload.ttsEngine, AI_TTS_ENGINES, "chatterbox"),
      ttsUrl: String(payload.ttsUrl ?? current.ttsUrl).trim().slice(0, 500),
      sttEngine: payload.sttEngine === undefined ? current.sttEngine : normalizeEnum(payload.sttEngine, AI_STT_ENGINES, "faster_whisper"),
      sttUrl: String(payload.sttUrl ?? current.sttUrl).trim().slice(0, 500),
      llmProvider: payload.llmProvider === undefined ? current.llmProvider : normalizeEnum(payload.llmProvider, AI_LLM_PROVIDERS, "ollama"),
      llmUrl: String(payload.llmUrl ?? current.llmUrl).trim().slice(0, 500),
      llmModel: String(payload.llmModel ?? current.llmModel).trim().slice(0, 120),
      llmApiKey: payload.llmApiKey !== undefined && String(payload.llmApiKey).trim() !== ""
        ? String(payload.llmApiKey).trim().slice(0, 255)
        : (payload.clearLlmApiKey ? "" : current.llmApiKey),
      greetingText: String(payload.greetingText ?? current.greetingText).trim().slice(0, 2000),
      systemPrompt: String(payload.systemPrompt ?? current.systemPrompt).trim().slice(0, 16000),
      temperature: Math.max(0, Math.min(1.5, Number(payload.temperature ?? current.temperature) || 0.6)),
      maxTurns: Math.max(1, Math.min(40, Math.round(Number(payload.maxTurns ?? current.maxTurns) || 12)))
    };

    const pool = getPool();
    if (pool) {
      await ensureSchema();
      await pool.query(
        `UPDATE vc_ai_agent_config SET
          name = ?, enabled = ?, language = ?,
          tts_engine = ?, tts_url = ?,
          stt_engine = ?, stt_url = ?,
          llm_provider = ?, llm_url = ?, llm_model = ?, llm_api_key = ?,
          greeting_text = ?, system_prompt = ?,
          temperature = ?, max_turns = ?
         WHERE id = 1`,
        [
          next.name, next.enabled ? 1 : 0, next.language,
          next.ttsEngine, next.ttsUrl,
          next.sttEngine, next.sttUrl,
          next.llmProvider, next.llmUrl, next.llmModel, next.llmApiKey,
          next.greetingText, next.systemPrompt,
          next.temperature, next.maxTurns
        ]
      );
    }
    memoryConfig = { ...next, updatedAt: new Date().toISOString() };
    return serializePublic(memoryConfig);
  }

  async function saveVoiceSample(fileBuffer, filename, mimeType) {
    if (!Buffer.isBuffer(fileBuffer) || !fileBuffer.length) {
      throw Object.assign(new Error("El archivo de voz está vacío."), { status: 400 });
    }
    const cleanName = String(filename || "mi-voz.wav").replace(/[^\w.\-() ]+/g, "_").slice(0, 200);
    const cleanMime = String(mimeType || "audio/wav").slice(0, 64);
    const sha256 = crypto.createHash("sha256").update(fileBuffer).digest("hex");
    const pool = getPool();
    if (pool) {
      await ensureSchema();
      await pool.query(
        `UPDATE vc_ai_agent_config
         SET voice_sample_filename = ?, voice_sample_mime = ?, voice_sample_sha256 = ?, voice_sample_data = ?
         WHERE id = 1`,
        [cleanName, cleanMime, sha256, fileBuffer]
      );
    }
    memoryConfig = {
      ...memoryConfig,
      voiceSampleFilename: cleanName,
      voiceSampleMime: cleanMime,
      voiceSampleSha256: sha256,
      voiceSampleData: fileBuffer,
      updatedAt: new Date().toISOString()
    };
    return serializePublic(memoryConfig);
  }

  async function deleteVoiceSample() {
    const pool = getPool();
    if (pool) {
      await ensureSchema();
      await pool.query(
        `UPDATE vc_ai_agent_config
         SET voice_sample_filename = '', voice_sample_mime = '', voice_sample_sha256 = '', voice_sample_data = NULL
         WHERE id = 1`
      );
    }
    memoryConfig = {
      ...memoryConfig,
      voiceSampleFilename: "",
      voiceSampleMime: "",
      voiceSampleSha256: "",
      voiceSampleData: null,
      updatedAt: new Date().toISOString()
    };
    return serializePublic(memoryConfig);
  }

  async function getVoiceSampleBinary() {
    const cfg = await getInternalConfig();
    if (!cfg.voiceSampleData?.length) return null;
    return {
      filename: cfg.voiceSampleFilename || "voz-referencia.wav",
      mime: cfg.voiceSampleMime || "audio/wav",
      sha256: cfg.voiceSampleSha256,
      data: Buffer.from(cfg.voiceSampleData)
    };
  }

  async function generateAiReply({ message, history = [] }) {
    const cfg = await getInternalConfig();
    const userMsg = String(message || "").trim();
    if (!userMsg) throw Object.assign(new Error("Escribe o envía un mensaje para probar la IA."), { status: 400 });
    if (!cfg.llmUrl) throw Object.assign(new Error("Configura la URL del modelo LLM primero."), { status: 400 });

    const messages = [
      { role: "system", content: cfg.systemPrompt || DEFAULT_PROMPT },
      ...history.slice(-10).map(item => ({
        role: item.role === "assistant" ? "assistant" : "user",
        content: String(item.content || "")
      })),
      { role: "user", content: userMsg }
    ];

    if (cfg.llmProvider === "gemini") {
      const endpoint = cfg.llmUrl.includes("key=") || !cfg.llmApiKey
        ? cfg.llmUrl
        : `${cfg.llmUrl}${cfg.llmUrl.includes("?") ? "&" : "?"}key=${encodeURIComponent(cfg.llmApiKey)}`;
      const contents = messages
        .filter(m => m.role !== "system")
        .map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: cfg.systemPrompt || DEFAULT_PROMPT }] },
          contents,
          generationConfig: { temperature: cfg.temperature, maxOutputTokens: 220 }
        }),
        signal: AbortSignal.timeout(20000)
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(json?.error?.message || `Error LLM (${res.status})`), { status: 502 });
      const text = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (!text) throw Object.assign(new Error("El modelo no devolvió texto."), { status: 502 });
      return text;
    }

    const headers = { "Content-Type": "application/json" };
    if (cfg.llmApiKey) headers.Authorization = `Bearer ${cfg.llmApiKey}`;
    const res = await fetch(cfg.llmUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.llmModel || "llama3.1",
        messages,
        temperature: cfg.temperature,
        max_tokens: 220,
        stream: false
      }),
      signal: AbortSignal.timeout(20000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json?.error?.message || `Error LLM (${res.status})`), { status: 502 });
    const text = json?.choices?.[0]?.message?.content?.trim() || json?.message?.content?.trim();
    if (!text) throw Object.assign(new Error("El modelo LLM no devolvió respuesta."), { status: 502 });
    return text;
  }

  async function transcribeAudio(pcm16kBuffer) {
    const cfg = await getInternalConfig();
    if (!cfg.sttUrl) throw Object.assign(new Error("Configura la URL de STT (Whisper) primero."), { status: 400 });
    const wav = pcm16kToWavBuffer(pcm16kBuffer, 16000, 1);
    const form = new FormData();
    form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
    form.append("language", cfg.language || "es");
    form.append("model", "whisper-1");

    const res = await fetch(cfg.sttUrl, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(15000)
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(json?.error?.message || `Error STT (${res.status})`), { status: 502 });
    return String(json?.text || "").trim();
  }

  async function synthesizeClonedSpeech(text) {
    const cfg = await getInternalConfig();
    const cleanText = String(text || "").trim();
    if (!cleanText) throw Object.assign(new Error("Ingresa texto para sintetizar."), { status: 400 });
    if (!cfg.ttsUrl) throw Object.assign(new Error("Configura la URL del motor de clonación TTS."), { status: 400 });

    const baseUrl = cfg.ttsUrl.replace(/\/+$/, "");
    let res;

    if (cfg.ttsEngine === "chatterbox") {
      // Compatible con servidores Chatterbox TTS (FastAPI /tts o /v1/audio/speech con audio de referencia)
      const form = new FormData();
      form.append("text", cleanText);
      form.append("language", cfg.language || "es");
      if (cfg.voiceSampleData?.length) {
        const mime = cfg.voiceSampleMime || "audio/wav";
        const name = cfg.voiceSampleFilename || "reference.wav";
        form.append("audio_prompt", new Blob([cfg.voiceSampleData], { type: mime }), name);
      }
      const endpoint = /\/tts$|\/speech$|\/clone$/i.test(baseUrl) ? baseUrl : `${baseUrl}/tts`;
      res = await fetch(endpoint, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(30000)
      });
    } else if (cfg.ttsEngine === "xtts_v2") {
      const form = new FormData();
      form.append("text", cleanText);
      form.append("language", cfg.language || "es");
      if (cfg.voiceSampleData?.length) {
        const mime = cfg.voiceSampleMime || "audio/wav";
        const name = cfg.voiceSampleFilename || "reference.wav";
        form.append("speaker_wav", new Blob([cfg.voiceSampleData], { type: mime }), name);
      }
      const endpoint = /\/tts_to_audio$|\/tts$/i.test(baseUrl) ? baseUrl : `${baseUrl}/tts_to_audio`;
      res = await fetch(endpoint, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(30000)
      });
    } else {
      res = await fetch(baseUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: cleanText,
          language: cfg.language || "es",
          voice_sample_base64: cfg.voiceSampleData?.length ? Buffer.from(cfg.voiceSampleData).toString("base64") : null
        }),
        signal: AbortSignal.timeout(30000)
      });
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw Object.assign(new Error(`Error en motor TTS (${res.status}): ${errText.slice(0, 140)}`), { status: 502 });
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    const contentType = res.headers.get("content-type") || "audio/wav";
    const pcm16k = wavToPcm16kMono(audioBuffer);
    return { audioBuffer, contentType, pcm16k };
  }

  return {
    getConfig,
    getInternalConfig,
    updateConfig,
    saveVoiceSample,
    deleteVoiceSample,
    getVoiceSampleBinary,
    generateAiReply,
    transcribeAudio,
    synthesizeClonedSpeech
  };
}
