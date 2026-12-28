// src/matt-pi/agy-source.ts
import { existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
function getPiSessionDir() {
  return process.env.PI_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || "~", ".pi", "agent"), "sessions");
}
function getPiArchiveDir() {
  return process.env.PI_SESSION_ARCHIVE_DIR || join(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || "~", ".pi", "agent"), "sessions-archive");
}
function getAgySessionDirs() {
  return ["antigravity-cli", "antigravity"].map((name) => join(process.env.HOME || "~", ".gemini", name));
}
function isAgySessionFile(file) {
  return basename(dirname(file)) === "conversations" && file.endsWith(".db");
}
function agySessionId(file) {
  return `agy:${basename(file, ".db")}`;
}
function discoverAgyFiles(roots, onError) {
  const out = [];
  for (const root of roots || []) {
    if (!existsSync(join(root, "conversation_summaries.db"))) continue;
    const dir = join(root, "conversations");
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".db")) out.push({ file: join(dir, entry.name), archived: false });
      }
    } catch (error) {
      if (error.code !== "ENOENT") onError?.(`AGY conversations unavailable: ${error.message}`);
    }
  }
  return out;
}
function sessionSourceStat(file) {
  const base = statSync(file);
  if (!isAgySessionFile(file)) return base;
  try {
    return { mtimeMs: base.mtimeMs, size: base.size, revision: readAgySnapshot(file).revision };
  } catch {
    return { mtimeMs: base.mtimeMs, size: base.size };
  }
}
function readAgySnapshot(file) {
  const dbFile = join(dirname(dirname(file)), "conversation_summaries.db");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const rawId = basename(file, ".db");
    const meta = db.prepare("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, nesting_depth FROM conversation_summaries WHERE conversation_id = ?").get(rawId);
    if (!meta) throw new Error(`AGY summary not found for ${rawId}`);
    const rows = db.prepare("SELECT chunk_index, archived, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index").all(rawId);
    const revision = createHash("sha256").update(JSON.stringify([
      [meta.conversation_id, meta.title, meta.preview, meta.last_modified_time, meta.workspace_uris, meta.nesting_depth],
      rows.map((row) => [
        row.chunk_index,
        row.archived,
        row.user_body,
        row.agent_body,
        row.user_step_byte_offsets,
        row.agent_step_byte_offsets
      ])
    ])).digest("hex");
    return { meta, rows, revision };
  } finally {
    db.close();
  }
}
function timestamp(value) {
  if (typeof value !== "string") throw new Error("AGY summary has no usable modification time");
  const date = new Date(value.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1"));
  if (!Number.isFinite(date.getTime())) throw new Error("AGY summary has an invalid modification time");
  return date.toISOString();
}
function workspace(value) {
  try {
    for (const uri of JSON.parse(String(value || "[]"))) {
      if (typeof uri === "string" && uri.startsWith("file://")) {
        if (/^file:\/\/\/[A-Za-z]:/.test(uri)) return fileURLToPath(uri, { windows: true });
        return fileURLToPath(uri);
      }
    }
  } catch {
  }
  return "";
}
function roleEntries(body, rawOffsets, role) {
  const text = typeof body === "string" ? body : "";
  if (!text) return [];
  const raw = typeof rawOffsets === "string" ? rawOffsets : rawOffsets instanceof Uint8Array ? Buffer.from(rawOffsets).toString("utf8") : "";
  let offsets;
  try {
    offsets = JSON.parse(raw);
  } catch {
    throw new Error("AGY indexed text has no valid step offsets");
  }
  if (!Array.isArray(offsets) || !offsets.length) throw new Error("AGY indexed text has no step offsets");
  const bytes = Buffer.from(text);
  let previous = -1;
  for (const pair of offsets) {
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isSafeInteger(pair[0]) || pair[0] < 0 || !Number.isSafeInteger(pair[1]) || pair[1] < 0 || pair[1] > bytes.length || pair[1] < previous || pair[1] < bytes.length && (bytes[pair[1]] & 192) === 128) {
      throw new Error("AGY indexed text contains invalid UTF-8 step offsets");
    }
    previous = pair[1];
  }
  return offsets.flatMap((pair, i) => {
    const value = bytes.subarray(pair[1], offsets[i + 1]?.[1] ?? bytes.length).toString("utf8");
    return value.trim() ? [{ step: pair[0], role, text: value }] : [];
  });
}
function* readAgyEntries(file) {
  const { meta, rows, revision } = readAgySnapshot(file);
  if (Number(meta.nesting_depth) > 0) return;
  {
    const time = timestamp(meta.last_modified_time);
    const cwd = workspace(meta.workspace_uris);
    yield {
      type: "session",
      version: 1,
      id: agySessionId(file),
      agent: "agy",
      timestamp: time,
      cwd,
      name: meta.title,
      sourceRevision: revision,
      archived: rows.some((row) => Number(row.archived) === 1),
      dateBasis: "last-modified",
      coverage: "AGY indexed user/assistant prose; raw tool output is unavailable."
    };
    if (meta.title) yield { type: "session_info", name: meta.title, timestamp: time };
    const messages = /* @__PURE__ */ new Map();
    for (const row of rows) {
      if (Number(row.chunk_index) < 0) continue;
      for (const message of [
        ...roleEntries(row.user_body, row.user_step_byte_offsets, "user"),
        ...roleEntries(row.agent_body, row.agent_step_byte_offsets, "assistant")
      ]) {
        messages.set(`${message.role}:${message.step}`, message);
      }
    }
    for (const message of [...messages.values()].sort((a, b) => a.step - b.step)) {
      yield {
        type: "message",
        id: `agy-step-${message.role}-${message.step}`,
        timestamp: time,
        message: { role: message.role, content: [{ type: "text", text: message.text }] }
      };
    }
  }
}

// src/index.ts
import { Type } from "typebox";

// src/config.ts
import { readFileSync, writeFileSync, existsSync as existsSync2, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join as join2, dirname as dirname2 } from "node:path";
var DEFAULT_SYNC_INTERVAL_MS = 5 * 60 * 1e3;
var DEFAULT_INITIAL_DELAY_MS = 0;
function globalConfigDir() {
  return join2(homedir(), ".pi", "session-search");
}
function globalConfigFile() {
  return join2(globalConfigDir(), "config.json");
}
function globalIndexDir() {
  return join2(globalConfigDir(), "index");
}
function warnUnknownKeys(block, blockName, knownKeys) {
  if (!block || typeof block !== "object") return;
  const unknown = Object.keys(block).filter((k) => !knownKeys.includes(k));
  if (unknown.length === 0) return;
  console.error(
    `pi-session-search: ignoring unknown key(s) in settings.json "${blockName}" block: ${unknown.join(", ")} (expected: ${knownKeys.join(", ")})`
  );
}
var PI_SESSION_SEARCH_SETTINGS_KEYS = ["localPath"];
var PI_TOTAL_RECALL_KNOWN_KEYS = ["localPath"];
function resolveLocalBase(cwd) {
  if (!cwd) return null;
  try {
    const raw = readFileSync(join2(cwd, ".pi", "settings.json"), "utf-8");
    const settings = JSON.parse(raw) ?? {};
    const ss = settings["pi-session-search"];
    warnUnknownKeys(ss, "pi-session-search", PI_SESSION_SEARCH_SETTINGS_KEYS);
    if (ss && typeof ss === "object" && typeof ss.localPath === "string" && ss.localPath) {
      return ss.localPath;
    }
    const tr = settings["pi-total-recall"];
    warnUnknownKeys(tr, "pi-total-recall", PI_TOTAL_RECALL_KNOWN_KEYS);
    if (tr && typeof tr === "object" && typeof tr.localPath === "string" && tr.localPath) {
      return join2(tr.localPath, "session-search");
    }
  } catch {
  }
  return null;
}
function getConfigPath(cwd) {
  const base = resolveLocalBase(cwd);
  if (base) return join2(base, "config.json");
  return globalConfigFile();
}
function getIndexDir(cwd) {
  const base = resolveLocalBase(cwd);
  if (base) return join2(base, "index");
  return globalIndexDir();
}
function loadConfig(cwd) {
  const configFile = getConfigPath(cwd);
  if (!existsSync2(configFile)) return null;
  const raw = readFileSync(configFile, "utf8");
  let file;
  try {
    file = JSON.parse(raw);
  } catch {
    return null;
  }
  const rawInterval = file.sync?.interval;
  const rawInitialDelay = file.sync?.initialDelay;
  const rawDisableForChild = file.sync?.disableForChild;
  let syncCfg;
  const syncFields = {};
  if (typeof rawInterval === "number") syncFields.interval = rawInterval;
  if (typeof rawInitialDelay === "number") syncFields.initialDelay = rawInitialDelay;
  if (typeof rawDisableForChild === "boolean") syncFields.disableForChild = rawDisableForChild;
  if (Object.keys(syncFields).length > 0) syncCfg = syncFields;
  return {
    extraSessionDirs: file.extraSessionDirs ?? [],
    extraArchiveDirs: file.extraArchiveDirs ?? [],
    agySessionDirs: file.agySessionDirs === false ? false : Array.isArray(file.agySessionDirs) ? file.agySessionDirs.filter((dir) => typeof dir === "string" && !!dir) : void 0,
    sessionDir: typeof file.sessionDir === "string" && file.sessionDir ? file.sessionDir : void 0,
    archiveDir: typeof file.archiveDir === "string" && file.archiveDir ? file.archiveDir : void 0,
    claudeSessionDir: file.claudeSessionDir === false ? false : typeof file.claudeSessionDir === "string" && file.claudeSessionDir ? file.claudeSessionDir : void 0,
    sync: syncCfg,
    primer: file.primer,
    embedder: file.embedder,
    fusion: file.fusion === "vector-primary" ? "vector-primary" : "rrf"
  };
}
function saveConfig(file, cwd) {
  const configFile = getConfigPath(cwd);
  mkdirSync(dirname2(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify(file, null, 2), "utf8");
}

// src/index-service.ts
import { Worker } from "node:worker_threads";

// src/embedder.ts
var DEFAULTS = {
  openai: { model: "text-embedding-3-small", dimensions: 512, baseUrl: "https://api.openai.com", sendDimensions: true },
  bedrock: {
    model: "amazon.titan-embed-text-v2:0",
    region: "us-east-1",
    profile: "default",
    dimensions: 512
  },
  ollama: { model: "nomic-embed-text", url: "http://localhost:11434" },
  mistral: { model: "mistral-embed", dimensions: 1024, baseUrl: "https://api.mistral.ai", sendDimensions: false },
  "openai-compatible": { model: "text-embedding-3-small", dimensions: 512, sendDimensions: false }
};
function createEmbedder(config) {
  const defaults = DEFAULTS[config.type] ?? {};
  const merged = { ...defaults, ...config };
  switch (merged.type) {
    case "openai":
      return new OpenAICompatibleEmbedder(
        merged.apiKey || process.env.OPENAI_API_KEY || "",
        merged.model,
        merged.dimensions,
        merged.baseUrl || "https://api.openai.com",
        merged.sendDimensions ?? true
      );
    case "mistral":
      return new OpenAICompatibleEmbedder(
        merged.apiKey || process.env.MISTRAL_API_KEY || "",
        merged.model,
        merged.dimensions,
        merged.baseUrl || "https://api.mistral.ai",
        merged.sendDimensions ?? false
      );
    case "openai-compatible": {
      if (!merged.baseUrl) throw new Error("openai-compatible requires baseUrl");
      return new OpenAICompatibleEmbedder(
        merged.apiKey || "",
        merged.model,
        merged.dimensions,
        merged.baseUrl,
        merged.sendDimensions ?? false
      );
    }
    case "bedrock":
      return new BedrockEmbedder(
        merged.profile,
        merged.region,
        merged.model,
        merged.dimensions
      );
    case "ollama":
      return new OllamaEmbedder(merged.url, merged.model);
    default:
      throw new Error(`Unknown embedder type: ${merged.type}`);
  }
}
function truncate(text, maxChars = 12e3) {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
async function parallelMap(items, fn, concurrency, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      if (signal?.aborted) throw new Error("Aborted");
      const idx = cursor++;
      results[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
  return results;
}
var OpenAICompatibleEmbedder = class {
  constructor(apiKey, model, dimensions, baseUrl, sendDimensions) {
    this.apiKey = apiKey;
    this.model = model;
    this.dimensions = dimensions;
    this.sendDimensions = sendDimensions;
    this.endpoint = `${baseUrl.replace(/\/$/, "")}/v1/embeddings`;
  }
  apiKey;
  model;
  dimensions;
  sendDimensions;
  endpoint;
  async embed(text, signal) {
    const [result] = await this.embedBatch([text], signal);
    if (!result) throw new Error("Embedding failed");
    return result;
  }
  async embedBatch(texts, signal) {
    const BATCH = 100;
    const results = new Array(texts.length).fill(null);
    for (let i = 0; i < texts.length; i += BATCH) {
      if (signal?.aborted) throw new Error("Aborted");
      const batch = texts.slice(i, i + BATCH).map((t) => truncate(t));
      const body = {
        input: batch,
        model: this.model
      };
      if (this.dimensions && this.sendDimensions) {
        body.dimensions = this.dimensions;
      }
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal
      });
      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Embeddings API ${res.status}: ${errBody.slice(0, 200)}`);
      }
      const json = await res.json();
      for (let k = 0; k < json.data.length; k++) {
        const item = json.data[k];
        results[i + (item.index ?? k)] = item.embedding;
      }
    }
    return results;
  }
};
var BedrockEmbedder = class {
  constructor(profile, region, model, dimensions) {
    this.model = model;
    this.dimensions = dimensions;
    this.clientPromise = (async () => {
      const { BedrockRuntimeClient } = await import("@aws-sdk/client-bedrock-runtime");
      const { fromIni } = await import("@aws-sdk/credential-providers");
      return new BedrockRuntimeClient({
        region,
        credentials: fromIni({ profile })
      });
    })();
  }
  model;
  dimensions;
  clientPromise;
  async embed(text, signal) {
    const [result] = await this.embedBatch([text], signal);
    if (!result) throw new Error("Embedding failed");
    return result;
  }
  async embedBatch(texts, signal) {
    const client = await this.clientPromise;
    return parallelMap(
      texts,
      async (text) => {
        const { InvokeModelCommand } = await import("@aws-sdk/client-bedrock-runtime");
        const body = JSON.stringify({
          inputText: truncate(text),
          dimensions: this.dimensions,
          normalize: true
        });
        const cmd = new InvokeModelCommand({
          modelId: this.model,
          contentType: "application/json",
          accept: "application/json",
          body: new TextEncoder().encode(body)
        });
        const res = await client.send(cmd);
        const parsed = JSON.parse(new TextDecoder().decode(res.body));
        if (!parsed.embedding) throw new Error("No embedding in response");
        return parsed.embedding;
      },
      10,
      signal
    );
  }
};
var OllamaEmbedder = class {
  constructor(url, model) {
    this.url = url;
    this.model = model;
    this.url = url.replace(/\/$/, "");
  }
  url;
  model;
  async embed(text, signal) {
    const res = await fetch(`${this.url}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, input: truncate(text) }),
      signal
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Ollama ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    return json.embeddings[0];
  }
  async embedBatch(texts, signal) {
    return parallelMap(
      texts,
      async (text) => {
        try {
          return await this.embed(text, signal);
        } catch {
          return null;
        }
      },
      4,
      signal
    );
  }
};

// src/fts-index.ts
import { DatabaseSync as DatabaseSync3 } from "node:sqlite";
import { mkdirSync as mkdirSync3 } from "node:fs";
import { join as join7 } from "node:path";

// src/parser.ts
import { readdirSync as readdirSync3, existsSync as existsSync4, openSync as openSync2, readSync as readSync2, closeSync as closeSync2 } from "node:fs";

// src/matt-pi/session-source.ts
import { createHash as createHash2 } from "node:crypto";
import { join as join3 } from "node:path";

// src/matt-pi/index-lines.ts
import { openSync, readSync, closeSync } from "node:fs";
function* readIndexLines(file, chunkSize = 64 * 1024) {
  const fd = openSync(file, "r");
  const buf = Buffer.allocUnsafe(chunkSize);
  let parts = [];
  let inString = false;
  let escaped = false;
  let dropping = false;
  let token = null;
  let lastString = null;
  let dataValue = false;
  const reset = () => {
    inString = escaped = dropping = dataValue = false;
    token = lastString = null;
  };
  const capture = (buf2, start, end) => {
    if (token !== null) {
      token = token.length + end - start <= 64 ? token + buf2.toString("utf8", start, end) : null;
    }
  };
  try {
    while (true) {
      const count = readSync(fd, buf, 0, chunkSize, null);
      if (!count) break;
      let segment = 0;
      let i = 0;
      while (i < count) {
        if (inString) {
          if (escaped) {
            if (buf[i] === 10) {
              parts = [];
              segment = ++i;
              reset();
              continue;
            }
            capture(buf, i, i + 1);
            escaped = false;
            i++;
            continue;
          }
          let end = count;
          const quote = buf.subarray(i, count).indexOf(34);
          if (quote >= 0) end = i + quote;
          for (const byte3 of [92, 10]) {
            if (end <= i) break;
            const found = buf.subarray(i, end).indexOf(byte3);
            if (found >= 0) end = i + found;
          }
          capture(buf, i, end);
          i = end;
          if (i === count) break;
          const byte2 = buf[i];
          if (byte2 === 10) {
            parts = [];
            segment = ++i;
            reset();
            continue;
          }
          capture(buf, i, i + 1);
          if (byte2 === 92) {
            escaped = true;
            i++;
            continue;
          }
          inString = false;
          lastString = dropping ? null : token;
          if (dropping) segment = i;
          dropping = false;
          i++;
          continue;
        }
        const byte = buf[i];
        if (byte === 10) {
          if (segment < i) parts.push(Buffer.from(buf.subarray(segment, i)));
          yield Buffer.concat(parts).toString("utf8");
          parts = [];
          segment = ++i;
          reset();
          continue;
        }
        if (byte === 34) {
          inString = true;
          dropping = dataValue;
          token = dropping ? null : '"';
          lastString = null;
          dataValue = false;
          if (dropping) {
            parts.push(Buffer.from(buf.subarray(segment, i + 1)));
            segment = i + 1;
          }
        } else if (byte === 58) {
          dataValue = lastString === '"data"';
          if (!dataValue && lastString?.includes("\\")) {
            try {
              dataValue = JSON.parse(lastString) === "data";
            } catch {
            }
          }
          lastString = null;
        } else if (byte !== 32 && byte !== 9 && byte !== 13) {
          dataValue = false;
          lastString = null;
        }
        i++;
      }
      if (!dropping && segment < count) parts.push(Buffer.from(buf.subarray(segment, count)));
    }
    if (parts.length && !inString) yield Buffer.concat(parts).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

// src/matt-pi/session-source.ts
function getClaudeSessionDir() {
  return join3(process.env.CLAUDE_CONFIG_DIR || join3(process.env.HOME || "~", ".claude"), "projects");
}
function claudeSessionId(entry) {
  const id = entry?.sessionId ?? entry?.session_id;
  return typeof id === "string" && id ? `claude:${id}` : null;
}
function* normalizeSessionEntries(raw) {
  let source;
  let sessionId = null;
  let headerSent = false;
  let title;
  const tools = /* @__PURE__ */ new Map();
  const seenEntries = /* @__PURE__ */ new Set();
  const seenBlocks = /* @__PURE__ */ new Set();
  const tokenSnapshots = /* @__PURE__ */ new Map();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    if (!source && entry.type === "session") source = "pi";
    if (source === "pi") {
      yield entry;
      continue;
    }
    sessionId ??= claudeSessionId(entry);
    if (!sessionId) continue;
    source = "claude";
    const nextTitle = entry.customTitle ?? entry.aiTitle ?? (entry.type === "summary" ? entry.summary : void 0);
    if (typeof nextTitle === "string" && nextTitle) {
      title = nextTitle;
      if (headerSent) yield { type: "session_info", name: title, timestamp: entry.timestamp };
    }
    if (!headerSent) {
      if (!["user", "assistant"].includes(entry.type) || typeof entry.timestamp !== "string") continue;
      yield {
        type: "session",
        version: 1,
        id: sessionId,
        agent: "claude",
        timestamp: entry.timestamp,
        cwd: typeof entry.cwd === "string" ? entry.cwd : ""
      };
      headerSent = true;
      if (title) yield { type: "session_info", name: title };
    }
    if (typeof entry.uuid === "string") {
      if (seenEntries.has(entry.uuid)) continue;
      seenEntries.add(entry.uuid);
    }
    const base = { id: entry.uuid, parentId: entry.parentUuid ?? null, timestamp: entry.timestamp };
    const msg = entry.message;
    if (!msg || !["user", "assistant"].includes(entry.type)) continue;
    const blocks = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    if (entry.type === "user") {
      if (entry.isCompactSummary) {
        yield { ...base, type: "compaction", summary: blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n") };
        continue;
      }
      const prompt = blocks.filter((b) => b.type !== "tool_result");
      if (prompt.length) yield { ...base, type: "message", message: { role: "user", content: prompt } };
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const tool = tools.get(block.tool_use_id);
        yield { ...base, type: "message", message: {
          role: "toolResult",
          toolName: tool?.name ?? "Claude tool",
          toolCallId: block.tool_use_id,
          content: block.content,
          isError: block.is_error,
          details: tool?.path ? { path: tool.path } : void 0
        } };
      }
    } else {
      const responseId = typeof msg.id === "string" ? msg.id : entry.uuid;
      const content = [];
      for (const block of blocks) {
        if (responseId) {
          const digest = createHash2("sha256").update(JSON.stringify(block)).digest("hex");
          const key = `${responseId}:${digest}`;
          if (seenBlocks.has(key)) continue;
          seenBlocks.add(key);
        }
        if (block.type === "tool_use") {
          tools.set(block.id, { name: block.name, path: block.input?.file_path });
          content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.input });
        } else content.push(block);
      }
      const usage = msg.usage;
      let totalTokens = 0;
      if (usage && responseId) {
        const observed = [
          usage.input_tokens,
          usage.output_tokens,
          usage.cache_read_input_tokens,
          usage.cache_creation_input_tokens
        ].reduce((sum, n) => sum + (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0), 0);
        const prior = tokenSnapshots.get(responseId) ?? 0;
        totalTokens = Math.max(0, observed - prior);
        tokenSnapshots.set(responseId, Math.max(prior, observed));
      }
      yield { ...base, type: "message", message: {
        id: responseId,
        role: "assistant",
        model: msg.model,
        content,
        usage: { totalTokens }
      } };
    }
  }
}
function* readSessionEntries(file) {
  if (isAgySessionFile(file)) {
    yield* readAgyEntries(file);
    return;
  }
  function* rawEntries() {
    for (const line of readIndexLines(file)) {
      const cleaned = line.replace(/^\uFEFF/, "").trim();
      if (!cleaned) continue;
      try {
        yield JSON.parse(cleaned);
      } catch {
      }
    }
  }
  yield* normalizeSessionEntries(rawEntries());
}

// src/matt-pi/sources.ts
import { existsSync as existsSync3, readdirSync as readdirSync2 } from "node:fs";
import { join as join4 } from "node:path";
function isAccessError(err) {
  return err?.code === "EACCES" || err?.code === "EPERM";
}
function discoverClaudeFiles(claudeSessionDir, onError) {
  const claudeDir = claudeSessionDir === false ? void 0 : claudeSessionDir ?? getClaudeSessionDir();
  if (!claudeDir || !existsSync3(claudeDir)) return [];
  let projects;
  try {
    projects = readdirSync2(claudeDir, { withFileTypes: true });
  } catch (err) {
    if (!isAccessError(err)) onError?.(`Skipped Claude projects dir "${claudeDir}": ${err.message}`);
    return [];
  }
  const results = [];
  for (const project of projects) {
    if (!project.isDirectory() || isExcludedSessionDir(project.name)) continue;
    const dir = join4(claudeDir, project.name);
    let entries;
    try {
      entries = readdirSync2(dir, { withFileTypes: true });
    } catch (err) {
      if (!isAccessError(err)) onError?.(`Skipped Claude project dir "${dir}": ${err.message}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".jsonl") && !isExcludedSessionFile(entry.name)) {
        results.push({ file: join4(dir, entry.name), archived: false });
      }
    }
  }
  return results;
}
var claudeCodeSource = {
  id: "claude",
  discover: (opts) => discoverClaudeFiles(opts.claudeSessionDir, opts.onError),
  matchesFile: (file) => file.endsWith(".jsonl") && !isAgySessionFile(file),
  readSessionId(file) {
    for (const line of readIndexLines(file)) {
      try {
        const entry = JSON.parse(line.replace(/^\uFEFF/, "").trim());
        if (entry.type === "session") return typeof entry.id === "string" ? entry.id : null;
        const id = claudeSessionId(entry);
        if (id) return id;
      } catch {
      }
    }
    return null;
  },
  *readEntries(file) {
    function* rawEntries() {
      for (const line of readIndexLines(file)) {
        const cleaned = line.replace(/^\uFEFF/, "").trim();
        if (!cleaned) continue;
        try {
          yield JSON.parse(cleaned);
        } catch {
        }
      }
    }
    yield* normalizeSessionEntries(rawEntries());
  }
};
var agySource = {
  id: "agy",
  discover: (opts) => discoverAgyFiles(opts.agySessionDirs ?? false, opts.onError),
  matchesFile: isAgySessionFile,
  readSessionId: agySessionId,
  readEntries: readAgyEntries
};
var EXTRA_SESSION_SOURCES = [
  agySource,
  claudeCodeSource
];
function discoverExtraSourceFiles(opts) {
  const results = [];
  for (const source of EXTRA_SESSION_SOURCES) {
    results.push(...source.discover(opts));
  }
  return results;
}
function readExtraSessionId(file) {
  for (const source of EXTRA_SESSION_SOURCES) {
    if (source.matchesFile(file)) {
      const id = source.readSessionId(file);
      if (id) return id;
    }
  }
  return null;
}

// src/parser.ts
import { join as join5, basename as basename2, dirname as dirname3 } from "node:path";
function getDefaultSessionDir() {
  return getPiSessionDir();
}
function getDefaultArchiveDir() {
  return getPiArchiveDir();
}
function discoverSessionFiles(extraSessionDirs = [], extraArchiveDirs = [], sessionDir, archiveDir, claudeSessionDir, onError, agySessionDirs = false) {
  const sDirs = [sessionDir ?? getDefaultSessionDir(), ...extraSessionDirs];
  const aDirs = [archiveDir ?? getDefaultArchiveDir(), ...extraArchiveDirs];
  const results = [];
  for (const dir of sDirs) {
    if (!existsSync4(dir)) continue;
    for (const entry of walkJsonl(dir)) {
      results.push({ file: entry, archived: false });
    }
  }
  for (const dir of aDirs) {
    if (!existsSync4(dir)) continue;
    for (const entry of walkJsonl(dir)) {
      results.push({ file: entry, archived: true });
    }
  }
  results.push(...discoverExtraSourceFiles({ claudeSessionDir, agySessionDirs, onError }));
  const seen = /* @__PURE__ */ new Set();
  return results.filter(({ file }) => {
    if (seen.has(file)) return false;
    seen.add(file);
    return true;
  });
}
function isExcludedSessionDir(name) {
  return /(?:^|[-_.])tillr[-_.]items(?:[-_.]|$)/i.test(name) || /(?:^|[-_.])subagents?(?:[-_.]|$)/i.test(name) || /(?:^|[-_.])worktrees?(?:[-_.]|$)/i.test(name);
}
function isExcludedSessionFile(name) {
  return name === "pins.json" || name === "active-sessions.json" || name.endsWith(".recap-usage.jsonl");
}
function walkJsonl(dir, depth = 0) {
  const files = [];
  try {
    for (const entry of readdirSync3(dir, { withFileTypes: true })) {
      const full = join5(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= 1 || isExcludedSessionDir(entry.name)) continue;
        files.push(...walkJsonl(full, depth + 1));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl") && !isExcludedSessionFile(entry.name)) {
        files.push(full);
      }
    }
  } catch {
  }
  return files;
}
function readSessionId(file) {
  try {
    const fd = openSync2(file, "r");
    try {
      const buf = Buffer.alloc(1024);
      const bytesRead = readSync2(fd, buf, 0, 1024, 0);
      const firstLine = buf.toString("utf8", 0, bytesRead).split("\n")[0];
      if (firstLine) {
        try {
          const obj = JSON.parse(firstLine.replace(/^\uFEFF/, "").trim());
          if (obj.type === "session") return typeof obj.id === "string" ? obj.id : null;
          const id = claudeSessionId(obj);
          if (id) return id;
        } catch {
        }
      }
      return readExtraSessionId(file);
    } finally {
      closeSync2(fd);
    }
  } catch {
    return readExtraSessionId(file);
  }
}
var MAX_ASSISTANT_TEXT = 5e4;
var MAX_CUSTOM_STRING = 2e3;
var MAX_CUSTOM_ENTRY = 4e3;
var MAX_TOOL_ARG_STRING = 2e3;
var MAX_TOOL_ARG_CALL = 4e3;
var MAX_SESSION_EXTRACTED_TEXT = 1e5;
var CORE_TELEMETRY_PREFIX = "pi.";
var INJECTED_CONTEXT_CUSTOM_TYPES = /* @__PURE__ */ new Set([
  "memory-context",
  "web-search-results",
  "pi-session-search-primer"
]);
function truncateCodePoints(value, maxLen) {
  if (value.length <= maxLen) return value;
  const last = value.charCodeAt(maxLen - 1);
  return value.slice(0, last >= 55296 && last <= 56319 ? maxLen - 1 : maxLen);
}
function parseSession(file, archived) {
  if (isAgySessionFile(file)) return parseSessionEntries(file, archived);
  try {
    return parseSessionEntries(file, archived);
  } catch {
    return null;
  }
}
function parseSessionEntries(file, archived) {
  const entries = readSessionEntries(file);
  let header = null;
  try {
    let next = entries.next();
    while (!next.done) {
      if (next.value.type === "session") {
        header = next.value;
        break;
      }
      next = entries.next();
    }
    if (!header) return null;
    const parentDir = basename2(dirname3(file));
    const projectSlug = header.agent === "agy" ? basename2(header.cwd) || "unknown" : header.agent === "claude" || parentDir.startsWith("--") ? parentDir : "unknown";
    const models = /* @__PURE__ */ new Set();
    const toolCallMap = /* @__PURE__ */ new Map();
    const filesRead = /* @__PURE__ */ new Set();
    const filesModified = /* @__PURE__ */ new Set();
    const userMessages = [];
    const compactionSummaries = [];
    const branchSummaries = [];
    let assistantText = "";
    let customText = "";
    let toolArgText = "";
    let name;
    let lastTimestamp = header.timestamp;
    let totalCost = 0;
    let totalTokens = 0;
    let userMsgCount = 0;
    let assistantMsgCount = 0;
    const assistantResponses = /* @__PURE__ */ new Set();
    for (const entry of entries) {
      if (entry.timestamp) lastTimestamp = entry.timestamp;
      switch (entry.type) {
        case "message": {
          const msg = entry.message;
          if (!msg) break;
          if (msg.role === "user") {
            userMsgCount++;
            const text = extractTextContent(msg.content);
            if (text) userMessages.push(text);
          }
          if (msg.role === "assistant") {
            if (header.agent !== "claude" || !msg.id || !assistantResponses.has(msg.id)) assistantMsgCount++;
            if (msg.id) assistantResponses.add(msg.id);
            if (header.agent === "claude" && typeof msg.model === "string") {
              models.add(msg.model);
            } else if (msg.provider && msg.model) {
              models.add(`${msg.provider}/${msg.model}`);
            }
            if (msg.usage) {
              totalCost += msg.usage.cost?.total ?? 0;
              totalTokens += msg.usage.totalTokens ?? 0;
            }
            if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (block.type === "text" && assistantText.length < MAX_ASSISTANT_TEXT) {
                  assistantText += block.text + "\n";
                }
                if (block.type === "toolCall") {
                  const name2 = block.name;
                  toolCallMap.set(name2, (toolCallMap.get(name2) ?? 0) + 1);
                  const argText = toolArgumentsText(block.arguments);
                  if (argText && toolArgText.length < MAX_SESSION_EXTRACTED_TEXT) toolArgText += argText + "\n";
                }
              }
            }
          }
          if (msg.role === "toolResult") {
            const tn = msg.toolName?.toLowerCase();
            if (tn === "read" || tn === "lsp_hover" || tn === "lsp_definition") {
              const path = extractPathFromToolResult(entry, msg);
              if (path) filesRead.add(path);
            }
            if (tn === "write" || tn === "edit") {
              const path = extractPathFromToolResult(entry, msg);
              if (path) filesModified.add(path);
            }
          }
          break;
        }
        case "model_change":
          if (entry.provider && entry.modelId) {
            models.add(`${entry.provider}/${entry.modelId}`);
          }
          break;
        case "compaction":
          if (entry.summary) compactionSummaries.push(entry.summary);
          break;
        case "branch_summary":
          if (entry.summary) branchSummaries.push(entry.summary);
          break;
        case "session_info":
          if (entry.name) name = entry.name;
          break;
        case "custom":
        case "custom_message": {
          if (isCoreTelemetryCustomEntry(entry) || isInjectedContextCustomEntry(entry)) break;
          const text = customEntryText(entry);
          if (text && customText.length < MAX_SESSION_EXTRACTED_TEXT) customText += text + "\n";
          break;
        }
      }
    }
    const toolCalls = Array.from(toolCallMap.entries()).map(([name2, count]) => ({ name: name2, count })).sort((a, b) => b.count - a.count);
    return {
      file,
      agent: header.agent === "agy" ? "agy" : header.agent === "claude" ? "claude" : "pi",
      dateBasis: header.dateBasis,
      coverage: header.coverage,
      sourceRevision: header.sourceRevision,
      id: header.id,
      startedAt: header.timestamp,
      endedAt: lastTimestamp,
      cwd: header.cwd,
      name,
      archived: header.agent === "agy" ? header.archived ?? archived : archived,
      projectSlug,
      models: Array.from(models),
      userMessageCount: userMsgCount,
      assistantMessageCount: assistantMsgCount,
      toolCalls,
      filesRead: Array.from(filesRead).slice(0, 100),
      filesModified: Array.from(filesModified).slice(0, 100),
      firstUserMessage: userMessages[0] ?? "",
      userMessages,
      assistantText: assistantText.slice(0, MAX_ASSISTANT_TEXT),
      customText: truncateCodePoints(customText, MAX_SESSION_EXTRACTED_TEXT),
      toolArgText: truncateCodePoints(toolArgText, MAX_SESSION_EXTRACTED_TEXT),
      compactionSummaries,
      branchSummaries,
      totalCost,
      totalTokens
    };
  } finally {
    entries.return(void 0);
  }
}
function isCoreTelemetryCustomEntry(entry) {
  return typeof entry.customType === "string" && entry.customType.startsWith(CORE_TELEMETRY_PREFIX);
}
function isInjectedContextCustomEntry(entry) {
  return typeof entry.customType === "string" && INJECTED_CONTEXT_CUSTOM_TYPES.has(entry.customType);
}
function customEntryText(entry) {
  const payload = entry.type === "custom_message" ? entry.content : entry.data;
  const out = [];
  collectStrings(payload, out, MAX_CUSTOM_STRING, true);
  return truncateCodePoints(out.join("\n"), MAX_CUSTOM_ENTRY);
}
function toolArgumentsText(args) {
  const out = [];
  collectStrings(args, out, MAX_TOOL_ARG_STRING, false);
  return truncateCodePoints(out.join("\n"), MAX_TOOL_ARG_CALL);
}
function collectStrings(value, out, maxLen, truncate3) {
  if (typeof value === "string") {
    if (!value) return;
    if (value.length <= maxLen) out.push(value);
    else if (truncate3) out.push(truncateCodePoints(value, maxLen));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, maxLen, truncate3);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out, maxLen, truncate3);
  }
}
function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  }
  return "";
}
function extractPathFromToolResult(_entry, msg) {
  if (msg.details?.path) return msg.details.path;
  if (msg.details?.diff) {
    const match = msg.details.diff?.match?.(/^  \d+ (.*)/m);
    if (match) return match[1];
  }
  if (msg.toolName === "read" && msg.content?.[0]?.text) {
  }
  return null;
}

// src/sync-guard.ts
import {
  closeSync as closeSync3,
  mkdirSync as mkdirSync2,
  openSync as openSync3,
  readFileSync as readFileSync2,
  renameSync,
  statSync as statSync3,
  unlinkSync,
  writeFileSync as writeFileSync2,
  writeSync
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join as join6 } from "node:path";
var DEFAULT_SYNC_COOLDOWN_MS = 3e4;
var DEFAULT_STALE_LOCK_MS = 10 * 60 * 1e3;
var EMPTY_LOCK_GRACE_MS = 5e3;
var SYNC_LOCK_FILE = ".sync.lock";
var SYNC_LAST_FILE = ".sync.last";
function isPidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function readJsonFile(path) {
  try {
    const raw = readFileSync2(path, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function writeLastSync(lastPath, pid, completedAt, token) {
  const tmpPath = `${lastPath}.${pid}.${token}.tmp`;
  const payload = { pid, completedAt };
  try {
    writeFileSync2(tmpPath, `${JSON.stringify(payload)}
`, "utf8");
    renameSync(tmpPath, lastPath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
  }
}
function isLockStale(lockPath, selfPid, nowMs, staleLockMs, isPidAlive) {
  let mtimeMs;
  try {
    mtimeMs = statSync3(lockPath).mtimeMs;
  } catch (err) {
    if (err?.code === "ENOENT") return "missing";
    return false;
  }
  const parsed = readJsonFile(lockPath);
  if (parsed && typeof parsed.pid === "number" && typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)) {
    if (parsed.pid !== selfPid && !isPidAlive(parsed.pid)) return true;
    if (nowMs - parsed.startedAt >= staleLockMs) return true;
    return false;
  }
  return nowMs - mtimeMs >= EMPTY_LOCK_GRACE_MS;
}
function tryAcquireSyncGuard(indexDir, options = {}) {
  const nowFn = options.now ?? Date.now;
  const selfPid = options.processId ?? process.pid;
  const cooldownMs = options.cooldownMs ?? 0;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const isPidAlive = options.isPidAlive ?? isPidAliveDefault;
  const token = `${selfPid}-${randomBytes(6).toString("hex")}`;
  mkdirSync2(indexDir, { recursive: true });
  const lockPath = join6(indexDir, SYNC_LOCK_FILE);
  const lastPath = join6(indexDir, SYNC_LAST_FILE);
  if (options.force) {
    let released = false;
    return {
      acquired: true,
      release(completed) {
        if (released) return;
        released = true;
        if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
      }
    };
  }
  if (cooldownMs > 0) {
    const last = readJsonFile(lastPath);
    const nowMs = nowFn();
    if (last && typeof last.pid === "number" && typeof last.completedAt === "number" && Number.isFinite(last.completedAt) && last.pid !== selfPid && nowMs >= last.completedAt - 1e3 && nowMs - last.completedAt < cooldownMs) {
      return { acquired: false, reason: "cooldown" };
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = openSync3(lockPath, "wx");
      const payload = { pid: selfPid, startedAt: nowFn(), token };
      writeSync(fd, `${JSON.stringify(payload)}
`, void 0, "utf8");
      closeSync3(fd);
      fd = void 0;
      let released = false;
      return {
        acquired: true,
        release(completed) {
          if (released) return;
          released = true;
          if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
          try {
            const current = readJsonFile(lockPath);
            if (!current || current.token === token) {
              unlinkSync(lockPath);
            }
          } catch {
          }
        }
      };
    } catch (err) {
      if (fd !== void 0) {
        try {
          closeSync3(fd);
        } catch {
        }
        try {
          unlinkSync(lockPath);
        } catch {
        }
      }
      if (err?.code !== "EEXIST") {
        let released = false;
        return {
          acquired: true,
          release(completed) {
            if (released) return;
            released = true;
            if (completed) writeLastSync(lastPath, selfPid, nowFn(), token);
          }
        };
      }
      const stale = isLockStale(lockPath, selfPid, nowFn(), staleLockMs, isPidAlive);
      if (stale === "missing") continue;
      if (stale && attempt === 0) {
        try {
          unlinkSync(lockPath);
        } catch {
        }
        continue;
      }
      return { acquired: false, reason: "locked" };
    }
  }
  return { acquired: false, reason: "locked" };
}

// src/utils.ts
import { homedir as homedir2 } from "node:os";
function createYielder(budgetMs = 8) {
  let last = performance.now();
  return {
    due: () => performance.now() - last >= budgetMs,
    async yield() {
      await new Promise((r) => setImmediate(r));
      last = performance.now();
    }
  };
}
function truncate2(s, max) {
  return s.length <= max ? s : s.slice(0, max) + "\u2026";
}
function slugToProject(slug) {
  if (!slug.startsWith("--") || !slug.endsWith("--")) return slug;
  return slug.slice(2, -2).replace(/-/g, "/");
}
function formatRelativeDate(iso) {
  const then = new Date(iso).getTime();
  const now = Date.now();
  const diffMs = now - then;
  if (diffMs < 0) return "just now";
  const minutes = Math.floor(diffMs / 6e4);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "1d ago";
  if (days < 7) return `${days}d ago`;
  if (days < 14) return "last week";
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  return months <= 1 ? "last month" : `${months}mo ago`;
}
function pathToSlug(cwd) {
  const home = homedir2();
  const rel = cwd.startsWith(home) ? cwd.slice(home.length + 1) : cwd;
  return rel.replace(/\//g, "-");
}
function agentLabel(agent) {
  return agent === "agy" ? "AGY" : agent === "claude" ? "Claude Code" : "Pi";
}
function stripHeavyFields(session) {
  return {
    ...session,
    userMessages: [],
    assistantText: "",
    customText: "",
    toolArgText: "",
    firstUserMessage: session.firstUserMessage.slice(0, 200),
    compactionSummaries: session.compactionSummaries.map((s) => s.slice(0, 300)),
    branchSummaries: session.branchSummaries.map((s) => s.slice(0, 200))
  };
}
function buildSummary(s) {
  const lines = [];
  const name = s.name || truncate2(s.firstUserMessage, 80);
  const date = s.startedAt.split("T")[0];
  const project = slugToProject(s.projectSlug);
  lines.push(`**${name}** (${date})`);
  lines.push(`Project: ${project} | CWD: ${s.cwd}`);
  lines.push(`Agent: ${agentLabel(s.agent)}`);
  lines.push(
    `Messages: ${s.userMessageCount} user, ${s.assistantMessageCount} assistant`
  );
  if (s.models?.length) {
    lines.push(`Models: ${s.models.join(", ")}`);
  }
  if (s.toolCalls?.length) {
    const top = s.toolCalls.slice(0, 5).map((t) => `${t.name}(${t.count})`).join(", ");
    lines.push(`Tools: ${top}`);
  }
  if (s.filesModified?.length) {
    lines.push(`Modified: ${s.filesModified.slice(0, 10).join(", ")}`);
  }
  if (s.compactionSummaries?.length) {
    lines.push(`
Compaction summaries:`);
    for (const cs of s.compactionSummaries) {
      lines.push(truncate2(cs, 500));
    }
  }
  if (s.archived) {
    lines.push(`(archived)`);
  }
  return lines.join("\n");
}

// src/fts5-probe.ts
import { DatabaseSync as DatabaseSync2 } from "node:sqlite";
var cached = null;
function assertFts5Available() {
  if (cached === true) return;
  if (cached === false) throw new Error(fts5ErrorMessage());
  const db = new DatabaseSync2(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE _fts5_probe USING fts5(x)");
    cached = true;
  } catch {
    cached = false;
    throw new Error(fts5ErrorMessage());
  } finally {
    try {
      db.close();
    } catch {
    }
  }
}
function fts5ErrorMessage() {
  return `SQLite FTS5 is not available in this Node runtime. pi-session-search requires Node 22.19+ or 24+ (where node:sqlite ships with FTS5 compiled in). Current: Node ${process.versions.node}. Upgrade Node and restart pi.`;
}

// src/fts-index.ts
var BUSY_TIMEOUT_MS = 5e3;
var HEALED_USER_VERSION = 1;
var SESSION_META_VERSION_KEY = "session_meta_version";
var SESSION_META_VERSION = 1;
var LEXICAL_CONTENT_VERSION = 4;
var ADDED_TEXT_WEIGHT = 0.1;
var CONTENT_VERSION_KEY = "content_version";
var FtsSessionIndex = class {
  constructor(indexDir, extraSessionDirs = [], extraArchiveDirs = [], sessionDir, archiveDir, claudeSessionDir, agySessionDirs = false) {
    this.agySessionDirs = agySessionDirs;
    this.indexDir = indexDir;
    this.extraSessionDirs = extraSessionDirs;
    this.extraArchiveDirs = extraArchiveDirs;
    this.sessionDir = sessionDir;
    this.archiveDir = archiveDir;
    this.claudeSessionDir = claudeSessionDir;
    mkdirSync3(indexDir, { recursive: true });
    this.dbPath = join7(indexDir, "sessions-fts.db");
  }
  agySessionDirs;
  db;
  dbPath;
  indexDir;
  extraSessionDirs;
  extraArchiveDirs;
  sessionDir;
  archiveDir;
  claudeSessionDir;
  async load() {
    assertFts5Available();
    this.db = new DatabaseSync3(this.dbPath);
    this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    let hasSizeBytes = false;
    try {
      this.db.prepare("SELECT sizeBytes FROM sessions LIMIT 0").all();
      hasSizeBytes = true;
    } catch {
    }
    if (!hasSizeBytes) {
      this.db.exec("DROP TABLE IF EXISTS sessions");
    }
    const columns = this.db.prepare("PRAGMA table_info(sessions)").all();
    const migrateColumns = hasSizeBytes && !columns.some((c) => c.name === "addedText");
    if (migrateColumns) {
      this.db.exec("BEGIN IMMEDIATE; ALTER TABLE sessions RENAME TO sessions_old");
    }
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS sessions USING fts5(
        id UNINDEXED,
        file UNINDEXED,
        archived UNINDEXED,
        startedAt UNINDEXED,
        projectSlug UNINDEXED,
        cwd UNINDEXED,
        mtimeMs UNINDEXED,
        sizeBytes UNINDEXED,
        json UNINDEXED,
        summary UNINDEXED,
        name,
        content,
        addedText,
        tokenize='porter unicode61'
      );
    `);
    if (migrateColumns) {
      try {
        const rows = this.db.prepare("SELECT rowid, * FROM sessions_old").iterate();
        const insert = this.db.prepare(`
          INSERT INTO sessions (rowid,id,file,archived,startedAt,projectSlug,cwd,
            mtimeMs,sizeBytes,json,summary,name,content,addedText)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        for (const raw of rows) {
          const row = raw;
          const content = buildLexicalContent(JSON.parse(String(row.json)));
          insert.run(
            row.rowid,
            row.id,
            row.file,
            row.archived,
            row.startedAt,
            row.projectSlug,
            row.cwd,
            row.mtimeMs,
            row.sizeBytes,
            row.json,
            row.summary,
            row.name,
            content.authoredText,
            content.addedText
          );
        }
        this.db.exec("DROP TABLE sessions_old; COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    this.db.exec("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT)");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_meta (
        id TEXT PRIMARY KEY,
        ftsRowid INTEGER NOT NULL,
        file TEXT NOT NULL,
        archived INTEGER NOT NULL,
        startedAt TEXT NOT NULL,
        projectSlug TEXT NOT NULL,
        cwd TEXT NOT NULL,
        mtimeMs REAL NOT NULL,
        sizeBytes INTEGER NOT NULL,
        agent TEXT NOT NULL DEFAULT 'pi',
        revision TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_meta_startedAt ON session_meta(startedAt DESC);
      CREATE INDEX IF NOT EXISTS idx_session_meta_file ON session_meta(file);
    `);
    this.dropOldDuplicatesOnce();
    this.ensureSessionMetaOnce();
  }
  /** Whether the stored content version predates the current extraction. */
  contentVersionOutdated() {
    const row = this.db.prepare("SELECT value FROM index_meta WHERE key = ?").get(CONTENT_VERSION_KEY);
    return Number(row?.value ?? 0) !== LEXICAL_CONTENT_VERSION;
  }
  markContentVersion() {
    this.db.prepare(
      "INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(CONTENT_VERSION_KEY, String(LEXICAL_CONTENT_VERSION));
  }
  markSessionMetaVersion() {
    this.db.prepare(
      "INSERT INTO index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(SESSION_META_VERSION_KEY, String(SESSION_META_VERSION));
  }
  /**
   * Row count from FTS5's tiny docsize shadow table (~15 bytes/row, zero
   * content/json payload reads), falling back to COUNT(*) on sessions.
   */
  ftsRowCount() {
    try {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions_docsize").get();
      return Number(row?.n ?? 0);
    } catch {
      const row = this.db.prepare("SELECT COUNT(*) AS n FROM sessions").get();
      return Number(row?.n ?? 0);
    }
  }
  /** True when session_meta is stamped and matches the FTS5 row count 1:1. */
  isSessionMetaSynced() {
    try {
      const ver = this.db.prepare("SELECT value FROM index_meta WHERE key = ?").get(SESSION_META_VERSION_KEY);
      if (Number(ver?.value ?? 0) !== SESSION_META_VERSION) return false;
      const metaCount = Number(
        this.db.prepare("SELECT COUNT(*) AS n FROM session_meta").get()?.n ?? 0
      );
      return metaCount === this.ftsRowCount();
    } catch {
      return false;
    }
  }
  /** Rebuild session_meta from sessions inside an active transaction. */
  rebuildSessionMeta() {
    this.db.exec("DELETE FROM session_meta");
    this.db.exec(`
      INSERT OR REPLACE INTO session_meta
        (id, ftsRowid, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, agent, revision)
      SELECT
        id,
        rowid,
        file,
        CAST(archived AS INTEGER),
        startedAt,
        projectSlug,
        cwd,
        CAST(mtimeMs AS REAL),
        CAST(COALESCE(sizeBytes, 0) AS INTEGER),
        COALESCE(json_extract(json, '$.agent'), 'pi'),
        CASE WHEN id LIKE 'agy:%' THEN json_extract(json, '$.sourceRevision') END
      FROM sessions
      ORDER BY CAST(mtimeMs AS REAL) ASC, rowid ASC
    `);
    this.markSessionMetaVersion();
  }
  /**
   * One-time best-effort backfill of session_meta for databases created before
   * MATT-PI-23. Skips if another connection holds the write lock; sync() will
   * backfill before reading.
   */
  ensureSessionMetaOnce() {
    const ver = this.db.prepare("SELECT value FROM index_meta WHERE key = ?").get(SESSION_META_VERSION_KEY);
    if (Number(ver?.value ?? 0) === SESSION_META_VERSION) return;
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        this.db.exec("BEGIN IMMEDIATE");
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      this.rebuildSessionMeta();
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  /**
   * FTS5 has no unique constraint, and releases before 1.6.0 could index one
   * id twice when two pi processes synced at once. Scan for that once per DB;
   * sync() handles later races. Best-effort: while another connection holds
   * the write lock it is skipped, and the next open or adding sync heals.
   */
  dropOldDuplicatesOnce() {
    const { user_version } = this.db.prepare("PRAGMA user_version").get();
    if (user_version >= HEALED_USER_VERSION) return;
    try {
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        this.db.exec("BEGIN IMMEDIATE");
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      dropDuplicateRows(this.db);
      this.rebuildSessionMeta();
      this.db.exec(`PRAGMA user_version = ${HEALED_USER_VERSION}`);
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  save() {
  }
  size() {
    return this.ftsRowCount();
  }
  async sync(onProgress, onError, options) {
    const guard = tryAcquireSyncGuard(this.indexDir, options);
    if (!guard.acquired) {
      return { added: 0, updated: 0, removed: 0, moved: 0, skipped: guard.reason };
    }
    let completed = false;
    try {
      const result = await this.applyChanges(onProgress, onError);
      completed = true;
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    } finally {
      guard.release(completed);
    }
  }
  async applyChanges(onProgress, onError) {
    const discovered = discoverSessionFiles(this.extraSessionDirs, this.extraArchiveDirs, this.sessionDir, this.archiveDir, this.claudeSessionDir, onError, this.agySessionDirs);
    let added = 0, updated = 0, removed = 0, moved = 0;
    const pause = createYielder();
    const idToFile = /* @__PURE__ */ new Map();
    for (const { file, archived } of discovered) {
      if (pause.due()) await pause.yield();
      let mtimeMs;
      let sizeBytes;
      let revision;
      try {
        const st = sessionSourceStat(file);
        mtimeMs = st.mtimeMs;
        sizeBytes = st.size;
        revision = st.revision;
      } catch {
        continue;
      }
      const id = readSessionId(file);
      if (!id) continue;
      const existing = idToFile.get(id);
      if (!existing || mtimeMs > existing.mtimeMs) {
        idToFile.set(id, { file, archived, mtimeMs, sizeBytes, revision });
      }
    }
    if (!this.isSessionMetaSynced()) {
      this.db.exec("BEGIN IMMEDIATE");
      dropDuplicateRows(this.db);
      this.rebuildSessionMeta();
      this.db.exec("COMMIT");
    }
    const currentRows = this.db.prepare("SELECT id, ftsRowid, file, mtimeMs, sizeBytes, archived, revision FROM session_meta").all();
    const currentIds = new Set(currentRows.map((r) => String(r.id)));
    const currentById = /* @__PURE__ */ new Map();
    for (const r of currentRows) {
      currentById.set(String(r.id), {
        ftsRowid: Number(r.ftsRowid),
        file: String(r.file),
        mtimeMs: Number(r.mtimeMs),
        sizeBytes: Number(r.sizeBytes ?? 0),
        revision: typeof r.revision === "string" ? r.revision : void 0,
        archived: !!r.archived
      });
    }
    let delFtsStmt = null;
    let delMetaStmt = null;
    let hasRemovals = false;
    for (const id of currentIds) {
      if (!idToFile.has(id)) {
        if (!hasRemovals) {
          delFtsStmt = this.db.prepare("DELETE FROM sessions WHERE rowid = ?");
          delMetaStmt = this.db.prepare("DELETE FROM session_meta WHERE id = ?");
          this.db.exec("BEGIN");
          hasRemovals = true;
        }
        const cur = currentById.get(id);
        delFtsStmt.run(cur.ftsRowid);
        delMetaStmt.run(id);
        removed++;
      }
    }
    if (hasRemovals) this.db.exec("COMMIT");
    if (removed > 0 && (removed >= 10 || removed >= currentIds.size / 4)) {
      try {
        this.db.exec("INSERT INTO sessions(sessions) VALUES('optimize')");
        this.db.exec("VACUUM");
      } catch {
      }
    }
    const contentOutdated = this.contentVersionOutdated();
    const toIngest = [];
    const movedUpdates = [];
    for (const [id, disc] of idToFile.entries()) {
      const cur = currentById.get(id);
      if (!cur) {
        toIngest.push({ id, ...disc });
      } else if (contentOutdated || (isAgySessionFile(disc.file) ? cur.revision !== disc.revision : cur.sizeBytes !== disc.sizeBytes)) {
        toIngest.push({ id, ...disc });
      } else if (cur.file !== disc.file) {
        movedUpdates.push({ id, ...disc, archived: isAgySessionFile(disc.file) ? cur.archived : disc.archived });
      }
    }
    if (movedUpdates.length > 0) {
      const getJsonStmt = this.db.prepare("SELECT json FROM sessions WHERE rowid = ?");
      const moveFtsStmt = this.db.prepare(
        "UPDATE sessions SET file = ?, archived = ?, mtimeMs = ?, sizeBytes = ?, json = ?, summary = ? WHERE rowid = ?"
      );
      const moveMetaStmt = this.db.prepare(
        "UPDATE session_meta SET file = ?, archived = ?, mtimeMs = ?, sizeBytes = ? WHERE id = ?"
      );
      this.db.exec("BEGIN");
      for (const m of movedUpdates) {
        const cur = currentById.get(m.id);
        if (!cur) continue;
        const row = getJsonStmt.get(cur.ftsRowid);
        if (!row) continue;
        const session = { ...JSON.parse(String(row.json)), file: m.file, archived: m.archived };
        moveFtsStmt.run(
          m.file,
          m.archived ? 1 : 0,
          m.mtimeMs,
          m.sizeBytes,
          JSON.stringify(stripHeavyFields(session)),
          buildSummary(session),
          cur.ftsRowid
        );
        moveMetaStmt.run(m.file, m.archived ? 1 : 0, m.mtimeMs, m.sizeBytes, m.id);
        moved++;
      }
      this.db.exec("COMMIT");
    }
    if (toIngest.length > 0) {
      onProgress?.(`Indexing ${toIngest.length} sessions...`);
      const insertStmt = this.db.prepare(`
        INSERT INTO sessions (id, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, json, summary, name, content, addedText)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const replaceDelFts = this.db.prepare("DELETE FROM sessions WHERE rowid = ?");
      const upsertMeta = this.db.prepare(`
        INSERT INTO session_meta (id, ftsRowid, file, archived, startedAt, projectSlug, cwd, mtimeMs, sizeBytes, agent, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          ftsRowid = excluded.ftsRowid,
          file = excluded.file,
          archived = excluded.archived,
          startedAt = excluded.startedAt,
          projectSlug = excluded.projectSlug,
          cwd = excluded.cwd,
          mtimeMs = excluded.mtimeMs,
          sizeBytes = excluded.sizeBytes,
          agent = excluded.agent,
          revision = excluded.revision
      `);
      this.db.exec("BEGIN");
      let done = 0;
      for (const item of toIngest) {
        if (pause.due()) {
          this.db.exec("COMMIT");
          await pause.yield();
          this.db.exec("BEGIN");
        }
        const session = parseSession(item.file, item.archived);
        if (!session || session.userMessageCount === 0 && session.agent !== "agy") {
          done++;
          continue;
        }
        const content = buildLexicalContent(session);
        const summary = buildSummary(session);
        const cur = currentById.get(item.id);
        const isUpdate = !!cur;
        if (isUpdate) replaceDelFts.run(cur.ftsRowid);
        const info = insertStmt.run(
          session.id,
          session.file,
          session.archived ? 1 : 0,
          session.startedAt,
          session.projectSlug,
          session.cwd,
          item.mtimeMs,
          item.sizeBytes,
          JSON.stringify(stripHeavyFields(session)),
          summary,
          session.name ?? "",
          content.authoredText,
          content.addedText
        );
        upsertMeta.run(
          session.id,
          Number(info.lastInsertRowid),
          session.file,
          session.archived ? 1 : 0,
          session.startedAt,
          session.projectSlug,
          session.cwd,
          item.mtimeMs,
          item.sizeBytes,
          session.agent ?? "pi",
          session.sourceRevision ?? null
        );
        if (isUpdate) updated++;
        else added++;
        done++;
        if (done % 25 === 0) onProgress?.(`Indexed ${done}/${toIngest.length}...`);
      }
      if (added > 0 && !this.isSessionMetaSynced()) {
        dropDuplicateRows(this.db);
        this.rebuildSessionMeta();
      }
      this.db.exec("COMMIT");
    }
    if (contentOutdated) this.markContentVersion();
    return { added, updated, removed, moved };
  }
  async rebuild(onProgress, onError) {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM sessions");
      this.db.exec("DELETE FROM session_meta");
      this.markSessionMetaVersion();
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
    await this.sync(onProgress, onError, { force: true });
  }
  async search(query, limit = 10, _signal, project, agent) {
    const fts = toFtsQuery(query);
    if (!fts) return [];
    const clauses = ["sessions MATCH ?"];
    const args = [fts];
    if (project) {
      clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
      const p = `%${project.toLowerCase()}%`;
      args.push(p, p);
    }
    if (agent) {
      clauses.push("coalesce(json_extract(json, '$.agent'), 'pi') = ?");
      args.push(agent);
    }
    const sql = `SELECT json, summary, bm25(sessions, 0,0,0,0,0,0,0,0,0,0,1,1,${ADDED_TEXT_WEIGHT}) AS score FROM sessions WHERE ${clauses.join(" AND ")} ORDER BY score LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit);
    return rows.map((r) => {
      const session = JSON.parse(String(r.json));
      const raw = Number(r.score);
      const score = 1 / (1 + Math.abs(raw));
      return { session, summary: String(r.summary ?? ""), score };
    });
  }
  list(filters) {
    if (this.isSessionMetaSynced()) {
      const clauses2 = [];
      const args2 = [];
      if (filters?.project) {
        clauses2.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
        const p = `%${filters.project.toLowerCase()}%`;
        args2.push(p, p);
      }
      if (filters?.agent) {
        clauses2.push("agent = ?");
        args2.push(filters.agent);
      }
      if (filters?.after) {
        clauses2.push("startedAt >= ?");
        args2.push(filters.after);
      }
      if (filters?.before) {
        clauses2.push("startedAt <= ?");
        args2.push(filters.before);
      }
      if (filters?.archived !== void 0) {
        clauses2.push("archived = ?");
        args2.push(filters.archived ? 1 : 0);
      }
      const where2 = clauses2.length ? `WHERE ${clauses2.join(" AND ")}` : "";
      const limit2 = filters?.limit ?? 1e3;
      const metaRows = this.db.prepare(`SELECT ftsRowid FROM session_meta ${where2} ORDER BY startedAt DESC LIMIT ?`).all(...args2, limit2);
      if (metaRows.length === 0) return [];
      const getJson = this.db.prepare("SELECT json FROM sessions WHERE rowid = ?");
      const out = [];
      for (const m of metaRows) {
        const r = getJson.get(m.ftsRowid);
        if (r) out.push(JSON.parse(String(r.json)));
      }
      return out;
    }
    const clauses = [];
    const args = [];
    if (filters?.project) {
      clauses.push("(lower(projectSlug) LIKE ? OR lower(cwd) LIKE ?)");
      const p = `%${filters.project.toLowerCase()}%`;
      args.push(p, p);
    }
    if (filters?.agent) {
      clauses.push("coalesce(json_extract(json, '$.agent'), 'pi') = ?");
      args.push(filters.agent);
    }
    if (filters?.after) {
      clauses.push("startedAt >= ?");
      args.push(filters.after);
    }
    if (filters?.before) {
      clauses.push("startedAt <= ?");
      args.push(filters.before);
    }
    if (filters?.archived !== void 0) {
      clauses.push("archived = ?");
      args.push(filters.archived ? 1 : 0);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filters?.limit ?? 1e3;
    const sql = `SELECT json FROM sessions ${where} ORDER BY startedAt DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, limit);
    return rows.map((r) => JSON.parse(String(r.json)));
  }
  get(fileOrId) {
    if (this.isSessionMetaSynced()) {
      const meta = this.db.prepare("SELECT ftsRowid FROM session_meta WHERE id = ? OR file = ? LIMIT 1").get(fileOrId, fileOrId);
      if (!meta) return void 0;
      const row2 = this.db.prepare("SELECT json, summary FROM sessions WHERE rowid = ?").get(meta.ftsRowid);
      if (!row2) return void 0;
      return {
        session: JSON.parse(String(row2.json)),
        summary: String(row2.summary ?? "")
      };
    }
    const row = this.db.prepare("SELECT json, summary FROM sessions WHERE id = ? OR file = ? LIMIT 1").get(fileOrId, fileOrId);
    if (!row) return void 0;
    return {
      session: JSON.parse(String(row.json)),
      summary: String(row.summary ?? "")
    };
  }
  getAll() {
    const rows = this.db.prepare("SELECT json, summary FROM sessions").all();
    return rows.map((r) => ({
      session: JSON.parse(String(r.json)),
      summary: String(r.summary ?? "")
    }));
  }
  close() {
    this.db.close();
  }
};
function dropDuplicateRows(db) {
  db.exec(`
    DELETE FROM sessions WHERE rowid IN (
      SELECT rowid FROM (
        SELECT rowid, row_number() OVER (
          PARTITION BY id ORDER BY CAST(mtimeMs AS REAL) DESC, rowid DESC
        ) AS rank FROM sessions
      ) WHERE rank > 1
    )
  `);
}
function buildLexicalContent(s) {
  return {
    authoredText: buildContent({ ...s, customText: "", toolArgText: "" }),
    addedText: [s.customText, s.toolArgText].filter(Boolean).join("\n\n")
  };
}
function buildContent(s) {
  const parts = [];
  if (s.name) parts.push(s.name);
  parts.push(s.userMessages.join("\n"));
  if (s.customText) parts.push(s.customText);
  if (s.toolArgText) parts.push(s.toolArgText);
  if (s.compactionSummaries?.length) parts.push(s.compactionSummaries.join("\n"));
  if (s.branchSummaries?.length) parts.push(s.branchSummaries.join("\n"));
  if (s.filesModified?.length) parts.push(s.filesModified.join(" "));
  return parts.join("\n\n");
}
function toFtsQuery(q) {
  const terms = q.replace(/[\"^*():{}\[\]]/g, " ").split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 0).map((t) => `"${t}"`);
  return terms.join(" OR ");
}

// src/reader.ts
import { readFileSync as readFileSync3 } from "node:fs";
function readSessionConversation(file, options) {
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? 50;
  const includeTools = options?.includeTools ?? false;
  let raw;
  try {
    raw = isAgySessionFile(file) ? "" : readFileSync3(file, "utf8");
  } catch (err) {
    return `Error reading session: ${err.message}`;
  }
  const lines = raw.trim().split("\n");
  const entries = [];
  let header = null;
  function* rawEntries() {
    for (const line of lines) {
      const cleaned = line.replace(/^\uFEFF/, "").trim();
      if (!cleaned) continue;
      try {
        yield JSON.parse(cleaned);
      } catch {
      }
    }
  }
  for (const obj of isAgySessionFile(file) ? readAgyEntries(file) : normalizeSessionEntries(rawEntries())) {
    if (obj.type === "session") header = obj;
    else entries.push(obj);
  }
  if (isAgySessionFile(file) && !header) return "AGY source is not a main conversation.";
  const conversationEntries = entries.filter((e) => {
    if (e.type === "message") {
      const role = e.message?.role;
      if (role === "user") return true;
      if (role === "assistant") return true;
      if (role === "toolResult" && includeTools) return true;
      return false;
    }
    if (e.type === "compaction") return true;
    if (e.type === "branch_summary") return true;
    if (e.type === "session_info") return header?.agent !== "agy";
    if (e.type === "model_change") return true;
    if (e.type === "custom" || e.type === "custom_message") {
      if (isCoreTelemetryCustomEntry(e)) return false;
      if (!includeTools && isInjectedContextCustomEntry(e)) return false;
      return true;
    }
    return false;
  });
  const total = conversationEntries.length;
  const page = conversationEntries.slice(offset, offset + limit);
  const output = [];
  if (header) {
    output.push(
      `Session: ${header.id}
${header.dateBasis === "last-modified" ? "Updated" : "Started"}: ${header.timestamp}
CWD: ${header.cwd}`
    );
    output.push(`Agent: ${header.agent === "agy" ? "AGY" : header.agent === "claude" ? "Claude Code" : "Pi"}`);
    if (header.coverage) output.push(`Coverage: ${header.coverage}`);
    if (header.agent === "agy" && total === 0) output.push("Metadata only: no indexed conversation text is available in AGY.");
    if (header.agent === "agy" && header.name) output.push(`Title: ${header.name}`);
    output.push(`Total entries: ${total} (showing ${offset + 1}-${Math.min(offset + limit, total)})`);
    output.push("---");
  }
  for (const entry of page) {
    const ts = entry.timestamp ? new Date(entry.timestamp).toLocaleString() : "";
    switch (entry.type) {
      case "message": {
        const msg = entry.message;
        if (msg.role === "user") {
          const text = extractText(msg.content);
          output.push(`
**User** (${ts}):
${text}`);
        } else if (msg.role === "assistant") {
          const text = extractAssistantText(msg.content);
          const model = msg.model ? ` [${msg.provider ? `${msg.provider}/` : ""}${msg.model}]` : "";
          output.push(`
**Assistant**${model} (${ts}):
${text}`);
          if (Array.isArray(msg.content)) {
            const calls = msg.content.filter(
              (b) => b.type === "toolCall"
            );
            if (calls.length > 0) {
              const callList = calls.map(
                (c) => `  \u2192 ${c.name}(${summarizeArgs(c.arguments)})`
              ).join("\n");
              output.push(callList);
            }
          }
        } else if (msg.role === "toolResult" && includeTools) {
          const text = extractText(msg.content);
          const truncated = text.length > 500 ? text.slice(0, 500) + "\u2026" : text;
          const err = msg.isError ? " \u274C" : "";
          output.push(
            `
  **${msg.toolName}** result${err} (${ts}):
  ${truncated}`
          );
        }
        break;
      }
      case "compaction":
        output.push(
          `
--- Compaction (${ts}) ---
${entry.summary?.slice(0, 1e3) ?? "(no summary)"}`
        );
        break;
      case "branch_summary":
        output.push(
          `
--- Branch Summary (${ts}) ---
${entry.summary?.slice(0, 500) ?? "(no summary)"}`
        );
        break;
      case "model_change":
        output.push(
          `
*Model changed to ${entry.provider}/${entry.modelId}* (${ts})`
        );
        break;
      case "session_info":
        output.push(`
*Session renamed to: ${entry.name}* (${ts})`);
        break;
      case "custom":
      case "custom_message": {
        const kind = entry.customType ? ` ${entry.customType}` : "";
        const body = customEntryText(entry) || "(no text)";
        output.push(`
--- Custom${kind} (${ts}) ---
${body}`);
        break;
      }
    }
  }
  if (offset + limit < total) {
    output.push(
      `
--- ${total - offset - limit} more entries. Use offset=${offset + limit} to continue. ---`
    );
  }
  return output.join("\n");
}
function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  }
  return "";
}
function extractAssistantText(content) {
  if (!Array.isArray(content)) return String(content ?? "");
  return content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}
function summarizeArgs(args) {
  if (!args) return "";
  const parts = [];
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === "string") {
      parts.push(`${key}="${val.length > 60 ? val.slice(0, 60) + "\u2026" : val}"`);
    } else {
      parts.push(`${key}=${JSON.stringify(val)?.slice(0, 40)}`);
    }
  }
  return parts.join(", ");
}

// src/session-index.ts
import { readFileSync as readFileSync4, writeFileSync as writeFileSync3, existsSync as existsSync5, mkdirSync as mkdirSync4, renameSync as renameSync2 } from "node:fs";
import { join as join8 } from "node:path";
import { DatabaseSync as DatabaseSync4 } from "node:sqlite";
var FtsSide = class {
  db;
  weighted;
  constructor(indexDir) {
    assertFts5Available();
    this.db = new DatabaseSync4(join8(indexDir, "hybrid-fts.db"));
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS s USING fts5(id UNINDEXED, name, content, addedText, tokenize='porter unicode61')"
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS lexical_meta (key TEXT PRIMARY KEY, value TEXT)");
    this.weighted = this.db.prepare("PRAGMA table_info(s)").all().some((c) => c.name === "addedText");
  }
  /** Repair lexical text from source only, preserving the JSON index and vectors.
   * Keep the old searchable table until every source has been read successfully.
   */
  async repair(sessions) {
    const version = this.db.prepare("SELECT value FROM lexical_meta WHERE key = 'content_version'").get();
    if (this.weighted && Number(version?.value) === LEXICAL_CONTENT_VERSION) {
      return "ready";
    }
    this.db.exec(`
      DROP TABLE IF EXISTS temp.lexical_repair;
      CREATE VIRTUAL TABLE temp.lexical_repair USING fts5(
        id UNINDEXED, name, content, addedText, tokenize='porter unicode61'
      );
    `);
    const insert = this.db.prepare("INSERT INTO temp.lexical_repair VALUES (?,?,?,?)");
    const pause = createYielder();
    try {
      for (const [id, entry] of Object.entries(sessions)) {
        if (pause.due()) await pause.yield();
        const session = parseSession(entry.session.file, entry.session.archived);
        if (!session || session.id !== id || session.userMessageCount === 0 && session.agent !== "agy") return "incomplete";
        const content = buildLexicalContent(session);
        insert.run(id, session.name ?? "", content.authoredText, content.addedText);
      }
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`
          DROP TABLE s;
          CREATE VIRTUAL TABLE s USING fts5(
            id UNINDEXED, name, content, addedText, tokenize='porter unicode61'
          );
          INSERT INTO s SELECT * FROM temp.lexical_repair;
        `);
        this.db.prepare("INSERT OR REPLACE INTO lexical_meta VALUES ('content_version',?)").run(String(LEXICAL_CONTENT_VERSION));
        this.db.exec("COMMIT");
        this.weighted = true;
        return "ready";
      } catch (err) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw err;
      }
    } finally {
      this.db.exec("DROP TABLE IF EXISTS temp.lexical_repair");
    }
  }
  upsert(id, name, content) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM s WHERE id = ?").run(id);
      if (this.weighted) {
        this.db.prepare("INSERT INTO s (id, name, content, addedText) VALUES (?, ?, ?, ?)").run(id, name, content.authoredText, content.addedText);
      } else {
        this.db.prepare("INSERT INTO s (id, name, content) VALUES (?, ?, ?)").run(id, name, [content.authoredText, content.addedText].join("\n\n"));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }
  delete(id) {
    this.db.prepare("DELETE FROM s WHERE id = ?").run(id);
  }
  clear() {
    this.db.exec("DELETE FROM s");
  }
  close() {
    this.db.close();
  }
  count() {
    return this.db.prepare("SELECT count(*) as c FROM s").get().c;
  }
  /**
   * Returns id→rank map (rank starts at 1, best first).
   *
   * When `allowedIds` is provided, non-matching IDs are skipped and the rank
   * is assigned from the filtered subset. A larger pool is pulled from SQLite
   * to compensate for the filtering.
   */
  searchRanks(q, limit, allowedIds) {
    const fts = toFtsQuery(q);
    const out = /* @__PURE__ */ new Map();
    if (!fts) return out;
    const pullLimit = allowedIds ? Math.max(limit * 5, 500) : limit;
    const rows = this.db.prepare(`SELECT id FROM s WHERE s MATCH ? ORDER BY ${this.weighted ? `bm25(s,0,1,1,${ADDED_TEXT_WEIGHT})` : "bm25(s)"} LIMIT ?`).all(fts, pullLimit);
    let rank = 1;
    for (const r of rows) {
      const id = String(r.id);
      if (allowedIds && !allowedIds.has(id)) continue;
      out.set(id, rank++);
      if (out.size >= limit) break;
    }
    return out;
  }
};
var INDEX_VERSION = 3;
function encodeEmbedding(vec) {
  const buf = Buffer.from(new Float32Array(vec).buffer);
  return buf.toString("base64");
}
function decodeEmbedding(stored) {
  if (Array.isArray(stored)) return stored;
  const buf = Buffer.from(stored, "base64");
  return Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
}
var SessionIndex = class {
  constructor(embedder, indexDir, extraSessionDirs = [], extraArchiveDirs = [], sessionDir, archiveDir, fusion = "rrf", claudeSessionDir, agySessionDirs = false) {
    this.embedder = embedder;
    this.indexDir = indexDir;
    this.extraSessionDirs = extraSessionDirs;
    this.extraArchiveDirs = extraArchiveDirs;
    this.sessionDir = sessionDir;
    this.archiveDir = archiveDir;
    this.fusion = fusion;
    this.claudeSessionDir = claudeSessionDir;
    this.agySessionDirs = agySessionDirs;
    mkdirSync4(indexDir, { recursive: true });
    this.indexPath = join8(indexDir, "session-index.json");
    this.fts = new FtsSide(indexDir);
  }
  embedder;
  indexDir;
  extraSessionDirs;
  extraArchiveDirs;
  sessionDir;
  archiveDir;
  fusion;
  claudeSessionDir;
  agySessionDirs;
  data = { version: INDEX_VERSION, sessions: {} };
  indexPath;
  fts;
  lexicalRepair = "incomplete";
  /** Load existing index from disk. */
  async load() {
    if (!existsSync5(this.indexPath)) {
      this.lexicalRepair = await this.fts.repair(this.data.sessions);
      return;
    }
    try {
      const raw = readFileSync4(this.indexPath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed.version === INDEX_VERSION) {
        this.data = parsed;
      } else if (parsed.version === 2) {
        for (const entry of Object.values(parsed.sessions)) {
          if (Array.isArray(entry.embedding)) {
            entry.embedding = encodeEmbedding(entry.embedding);
          }
          entry.session = stripHeavyFields(entry.session);
        }
        parsed.version = INDEX_VERSION;
        this.data = parsed;
        this.save();
      } else {
        return;
      }
    } catch {
      this.data = { version: INDEX_VERSION, sessions: {} };
      return;
    }
    this.lexicalRepair = await this.fts.repair(this.data.sessions);
  }
  /** Save index to disk. */
  save() {
    const tmp = `${this.indexPath}.${process.pid}.tmp`;
    writeFileSync3(tmp, JSON.stringify(this.data), "utf8");
    renameSync2(tmp, this.indexPath);
  }
  /** Number of indexed sessions. */
  size() {
    return Object.keys(this.data.sessions).length;
  }
  /**
   * Sync: discover sessions, parse new/changed ones, handle moves, remove
   * sessions whose files no longer exist anywhere.
   */
  async sync(onProgress, onError, options) {
    await new Promise((r) => setImmediate(r));
    if (this.lexicalRepair === "incomplete") {
      onProgress?.("Lexical repair incomplete; sync deferred until sources are restored and the index reopened.");
      return { added: 0, updated: 0, removed: 0, moved: 0 };
    }
    const guard = tryAcquireSyncGuard(this.indexDir, options);
    if (!guard.acquired) {
      return { added: 0, updated: 0, removed: 0, moved: 0, skipped: guard.reason };
    }
    const __syncStartedAt = process.hrtime.bigint();
    let completed = false;
    try {
      const discovered = discoverSessionFiles(
        this.extraSessionDirs,
        this.extraArchiveDirs,
        this.sessionDir,
        this.archiveDir,
        this.claudeSessionDir,
        onError,
        this.agySessionDirs
      );
      let added = 0;
      let updated = 0;
      let removed = 0;
      let moved = 0;
      let reportedEmbeddingFailure = false;
      const pause = createYielder();
      const fileToId = /* @__PURE__ */ new Map();
      const idToFile = /* @__PURE__ */ new Map();
      const indexedFileToId = /* @__PURE__ */ new Map();
      for (const [id, entry] of Object.entries(this.data.sessions)) {
        indexedFileToId.set(entry.session.file, id);
      }
      for (const { file, archived } of discovered) {
        if (pause.due()) await pause.yield();
        let mtimeMs;
        let sizeBytes;
        let revision;
        try {
          const st = sessionSourceStat(file);
          mtimeMs = st.mtimeMs;
          sizeBytes = st.size;
          revision = st.revision;
        } catch {
          continue;
        }
        let sessionId = indexedFileToId.get(file) ?? null;
        if (!sessionId) {
          sessionId = readSessionId(file);
        }
        if (!sessionId) continue;
        fileToId.set(file, sessionId);
        const existing = idToFile.get(sessionId);
        if (!existing || mtimeMs > existing.mtimeMs) {
          idToFile.set(sessionId, { file, archived, mtimeMs, sizeBytes, revision });
        }
      }
      const discoveredIds = new Set(idToFile.keys());
      for (const id of Object.keys(this.data.sessions)) {
        if (!discoveredIds.has(id)) {
          delete this.data.sessions[id];
          this.fts.delete(id);
          removed++;
        }
      }
      const toEmbed = [];
      for (const [id, disc] of idToFile.entries()) {
        const existing = this.data.sessions[id];
        if (existing) {
          const pathChanged = existing.session.file !== disc.file;
          const sizeChanged = isAgySessionFile(disc.file) ? existing.session.sourceRevision !== disc.revision : (existing.sizeBytes ?? 0) !== disc.sizeBytes;
          if (pathChanged && !sizeChanged) {
            existing.session.file = disc.file;
            if (!isAgySessionFile(disc.file)) existing.session.archived = disc.archived;
            existing.mtimeMs = disc.mtimeMs;
            existing.sizeBytes = disc.sizeBytes;
            existing.summary = buildSummary(existing.session);
            moved++;
          } else if (sizeChanged) {
            toEmbed.push({ id, ...disc });
          }
        } else {
          toEmbed.push({ id, ...disc });
        }
      }
      if (toEmbed.length === 0) {
        if (moved > 0 || removed > 0) this.save();
        completed = true;
        return { added, updated, removed, moved };
      }
      onProgress?.(`Indexing ${toEmbed.length} sessions...`);
      const BATCH_SIZE = 20;
      for (let i = 0; i < toEmbed.length; i += BATCH_SIZE) {
        const batch = toEmbed.slice(i, i + BATCH_SIZE);
        const parsed = [];
        for (const item of batch) {
          if (pause.due()) await pause.yield();
          const session = parseSession(item.file, item.archived);
          if (session && (session.userMessageCount > 0 || session.agent === "agy")) {
            parsed.push({ item, session });
          }
        }
        if (parsed.length === 0) continue;
        const texts = parsed.map(({ session }) => buildEmbeddingText(session));
        try {
          const embeddings = await this.embedder.embedBatch(texts);
          for (let j = 0; j < parsed.length; j++) {
            const { item, session } = parsed[j];
            const embedding = embeddings[j];
            if (!embedding) continue;
            const isUpdate = !!this.data.sessions[item.id];
            this.fts.upsert(item.id, session.name ?? "", buildLexicalContent(session));
            this.data.sessions[item.id] = {
              session: stripHeavyFields(session),
              summary: buildSummary(session),
              embedding: encodeEmbedding(embedding),
              mtimeMs: item.mtimeMs,
              sizeBytes: item.sizeBytes
            };
            if (isUpdate) updated++;
            else added++;
          }
        } catch (err) {
          const msg = `Embedding batch failed: ${err.message}`;
          if (!reportedEmbeddingFailure) {
            onError?.(msg);
            reportedEmbeddingFailure = true;
          }
          onProgress?.(msg);
        }
        onProgress?.(
          `Indexed ${Math.min(i + BATCH_SIZE, toEmbed.length)}/${toEmbed.length}...`
        );
      }
      this.save();
      completed = true;
      return { added, updated, removed, moved };
    } finally {
      guard.release(completed);
      const __syncElapsedMs = Number(process.hrtime.bigint() - __syncStartedAt) / 1e6;
      if (__syncElapsedMs > 2e3) {
        onProgress?.(
          `sync took ${__syncElapsedMs.toFixed(0)}ms \u2014 investigate`
        );
      }
    }
  }
  /** Full rebuild — clear and re-index everything. */
  async rebuild(onProgress, onError) {
    if (this.lexicalRepair === "incomplete") {
      onProgress?.("Lexical repair incomplete; rebuild deferred until sources are restored and the index reopened.");
      return;
    }
    this.data = { version: INDEX_VERSION, sessions: {} };
    this.fts.clear();
    await this.sync(onProgress, onError, { force: true });
  }
  /**
   * Hybrid search: cosine embeddings + FTS5 BM25, fused via Reciprocal Rank
   * Fusion (k=60). Falls back to pure semantic if FTS side-car is empty.
   *
   * Optional `project` filter matches the same way as `list()`: case-insensitive
   * substring match against projectSlug or cwd.
   */
  async search(query, limit = 10, signal, project, agent) {
    let entries = Object.values(this.data.sessions);
    if (entries.length === 0) return [];
    let allowedIds;
    if (project) {
      const slug = project.toLowerCase();
      entries = entries.filter(
        (e) => e.session.projectSlug.toLowerCase().includes(slug) || e.session.cwd.toLowerCase().includes(slug)
      );
      if (entries.length === 0) return [];
      allowedIds = new Set(entries.map((e) => e.session.id));
    }
    if (agent) {
      entries = entries.filter((e) => (e.session.agent ?? "pi") === agent);
      if (!entries.length) return [];
      allowedIds = new Set(entries.map((e) => e.session.id));
    }
    const queryEmbedding = await this.embedder.embed(query);
    if (signal?.aborted) return [];
    const cosineScored = entries.map((entry) => ({
      entry,
      score: cosineSimilarity(queryEmbedding, decodeEmbedding(entry.embedding))
    })).sort((a, b) => b.score - a.score);
    const poolSize = Math.max(limit * 5, 100);
    const cosineRanks = /* @__PURE__ */ new Map();
    cosineScored.slice(0, poolSize).forEach((s, i) => {
      cosineRanks.set(s.entry.session.id, i + 1);
    });
    const ftsRanks = this.fts.searchRanks(query, poolSize, allowedIds);
    let sorted;
    if (this.fusion === "vector-primary") {
      const ids = cosineScored.slice(0, limit).map((s) => s.entry.session.id);
      const ftsAppendLimit = 5;
      let appended = 0;
      for (const [id] of ftsRanks) {
        if (appended >= ftsAppendLimit) break;
        if (!ids.includes(id)) {
          ids.push(id);
          appended++;
        }
      }
      sorted = ids.slice(0, limit).map((id, rank) => [id, 1 / (60 + rank + 1)]);
    } else {
      const K = 60;
      const fused = /* @__PURE__ */ new Map();
      for (const [id, r] of cosineRanks) fused.set(id, (fused.get(id) ?? 0) + 1 / (K + r));
      for (const [id, r] of ftsRanks) fused.set(id, (fused.get(id) ?? 0) + 1 / (K + r));
      sorted = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
    }
    return sorted.map(([id, score]) => {
      const entry = this.data.sessions[id];
      if (!entry) return null;
      return { session: entry.session, summary: entry.summary, score };
    }).filter((r) => r !== null);
  }
  /**
   * List sessions with optional filters.
   */
  list(filters) {
    let sessions = Object.values(this.data.sessions).map((e) => e.session);
    if (filters?.agent) sessions = sessions.filter((s) => (s.agent ?? "pi") === filters.agent);
    if (filters?.project) {
      const slug = filters.project.toLowerCase();
      sessions = sessions.filter(
        (s) => s.projectSlug.toLowerCase().includes(slug) || s.cwd.toLowerCase().includes(slug)
      );
    }
    if (filters?.after) {
      sessions = sessions.filter((s) => s.startedAt >= filters.after);
    }
    if (filters?.before) {
      sessions = sessions.filter((s) => s.startedAt <= filters.before);
    }
    if (filters?.archived !== void 0) {
      sessions = sessions.filter((s) => s.archived === filters.archived);
    }
    sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    if (filters?.limit) {
      sessions = sessions.slice(0, filters.limit);
    }
    return sessions;
  }
  /**
   * Get a specific session by file path or session ID.
   */
  get(fileOrId) {
    if (this.data.sessions[fileOrId]) {
      return this.data.sessions[fileOrId];
    }
    return Object.values(this.data.sessions).find(
      (e) => e.session.file === fileOrId
    );
  }
  /** Get all indexed session objects. */
  getAll() {
    return Object.values(this.data.sessions);
  }
  close() {
    this.fts.close();
  }
};
function cosineSimilarity(a, b) {
  if (a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}
function buildEmbeddingText(s) {
  const parts = [];
  if (s.name) parts.push(s.name);
  const userText = s.userMessages.join("\n").slice(0, 6e3);
  parts.push(userText);
  if (s.assistantText) {
    const assistantBudget = 3e3;
    const truncatedAssistant = s.assistantText.slice(0, assistantBudget);
    parts.push(`Assistant:
${truncatedAssistant}`);
  }
  if (s.compactionSummaries.length > 0) {
    parts.push(s.compactionSummaries.join("\n").slice(0, 4e3));
  }
  if (s.branchSummaries.length > 0) {
    parts.push(s.branchSummaries.join("\n").slice(0, 2e3));
  }
  if (s.customText) parts.push(s.customText.slice(0, 3e3));
  if (s.toolArgText) parts.push(s.toolArgText.slice(0, 2e3));
  parts.push(`Project: ${slugToProject(s.projectSlug)}`);
  parts.push(`CWD: ${s.cwd}`);
  if (s.filesModified.length > 0) {
    parts.push(`Files modified: ${s.filesModified.join(", ")}`);
  }
  return parts.join("\n\n").slice(0, 16e3);
}

// src/index-service.ts
function createIndexService(options) {
  let index = null;
  let inflightSync = null;
  let writerTail = Promise.resolve();
  const open = () => {
    if (!index) throw new Error("session index is not loaded");
    return index;
  };
  const exclusive = (fn) => {
    const run = writerTail.then(fn);
    writerTail = run.catch(() => {
    });
    return run;
  };
  return {
    async load() {
      index ??= options.embedder ? new SessionIndex(
        createEmbedder(options.embedder),
        options.indexDir,
        options.extraSessionDirs,
        options.extraArchiveDirs,
        options.sessionDir,
        options.archiveDir,
        options.fusion,
        options.claudeSessionDir,
        options.agySessionDirs
      ) : new FtsSessionIndex(
        options.indexDir,
        options.extraSessionDirs,
        options.extraArchiveDirs,
        options.sessionDir,
        options.archiveDir,
        options.claudeSessionDir,
        options.agySessionDirs
      );
      await index.load();
      return index.size();
    },
    sync(callbacks, syncOptions) {
      if (syncOptions?.force) {
        return exclusive(() => open().sync(callbacks?.onProgress, callbacks?.onError, syncOptions));
      }
      inflightSync ??= exclusive(
        () => open().sync(callbacks?.onProgress, callbacks?.onError, syncOptions)
      ).finally(() => {
        inflightSync = null;
      });
      return inflightSync;
    },
    rebuild(callbacks) {
      return exclusive(() => open().rebuild(callbacks?.onProgress, callbacks?.onError));
    },
    // Results drop the raw message text: the tools never show it, and it is
    // the bulk of what would otherwise be cloned across the thread boundary.
    async search(query, limit, project, agent) {
      const results = await open().search(query, limit, void 0, project, agent);
      return results.map((r) => ({ ...r, session: stripHeavyFields(r.session) }));
    },
    async list(filters) {
      return open().list(filters).map(stripHeavyFields);
    },
    async get(fileOrId) {
      const entry = open().get(fileOrId);
      return entry && { session: stripHeavyFields(entry.session), summary: entry.summary };
    },
    async size() {
      return index?.size() ?? 0;
    },
    async read(file, options2) {
      return readSessionConversation(file, options2);
    },
    dead: () => null,
    async close() {
      index?.close();
      index = null;
    }
  };
}
function spawnIndexWorker(workerFile, options, onCrash) {
  const worker = new Worker(workerFile, { workerData: options, stdout: true, stderr: true });
  worker.stdout.resume();
  let stderrTail = "";
  worker.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-1e3);
  });
  let nextId = 1;
  let dead = null;
  let closing = false;
  const pending = /* @__PURE__ */ new Map();
  const die = (err) => {
    if (dead) return;
    dead = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    if (!closing) onCrash(err);
  };
  worker.on("message", (reply) => {
    const p = pending.get(reply.id);
    if (!p) return;
    if (reply.type === "progress") p.callbacks?.onProgress?.(reply.msg);
    else if (reply.type === "notice") p.callbacks?.onError?.(reply.msg);
    else {
      pending.delete(reply.id);
      if (reply.type === "result") p.resolve(reply.value);
      else p.reject(new Error(reply.message));
    }
  });
  worker.on("error", die);
  worker.on("exit", (code) => {
    const detail = stderrTail.trim().split("\n").filter(Boolean).pop();
    die(new Error(`index worker exited with code ${code}${detail ? `: ${detail}` : ""}`));
  });
  const call = (op, args = [], callbacks) => new Promise((resolve2, reject) => {
    if (dead) return reject(dead);
    const id = nextId++;
    pending.set(id, { resolve: resolve2, reject, callbacks });
    worker.postMessage({ id, op, args });
  });
  return {
    load: () => call("load"),
    sync: (callbacks, syncOptions) => call("sync", syncOptions ? [syncOptions] : [], callbacks),
    rebuild: (callbacks) => call("rebuild", [], callbacks),
    search: (query, limit, project, agent) => call("search", [query, limit, project, agent]),
    list: (filters) => call("list", [filters]),
    get: (fileOrId) => call("get", [fileOrId]),
    size: () => call("size"),
    read: (file, options2) => call("read", [file, options2]),
    dead: () => dead,
    async close() {
      closing = true;
      await worker.terminate();
    }
  };
}

// src/index.ts
import { existsSync as existsSync6 } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join as join9, resolve } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
var INDEX_WORKER_FILE = fileURLToPath2(new URL("../dist/index-worker.js", import.meta.url));
var PRIMER_CACHE_FILE = "primer.json";
var useIndexWorker = true;
var indexWorkerFile = INDEX_WORKER_FILE;
function _setIndexWorkerEnabled(enabled, file = INDEX_WORKER_FILE) {
  useIndexWorker = enabled;
  indexWorkerFile = file;
}
var WARMING_NOTE = "Note: session index warming (initial sync still running), so results may be incomplete.";
function withReloadHint(cause) {
  return `${cause.replace(/\.$/, "")}. Run /reload to restart indexing.`;
}
function textResult(text, details = {}) {
  return { content: [{ type: "text", text }], details };
}
function resolveSyncAction(rawInterval) {
  if (rawInterval === void 0)
    return { disabled: false, intervalMs: DEFAULT_SYNC_INTERVAL_MS };
  if (rawInterval === -1) return { disabled: true };
  if (rawInterval <= 0) {
    return { disabled: false, intervalMs: DEFAULT_SYNC_INTERVAL_MS, fallback: true };
  }
  return { disabled: false, intervalMs: rawInterval };
}
function resolveInitialSyncAction(rawDelay) {
  if (rawDelay === void 0)
    return { skip: false, delayMs: DEFAULT_INITIAL_DELAY_MS };
  if (rawDelay === -1) return { skip: true };
  if (rawDelay < 0) {
    return { skip: false, delayMs: DEFAULT_INITIAL_DELAY_MS, fallback: true };
  }
  return { skip: false, delayMs: rawDelay };
}
var TILLR_WORKER_ENV_RE = /^TILLR_(?:ITEM|LANE|RUN|WORKER|WORKTREE|TASK|JOB)(?:_|$)/i;
var TILLR_ITEMS_PATH_RE = /(?:^|[\\/])[^\\/]*tillr[-_.]items[^\\/]*(?:[\\/]|$)/i;
function isChildProcess() {
  const depth = Number(process.env.PI_SUBAGENT_DEPTH);
  if (depth > 0) return true;
  if (process.env.PI_SUBAGENT_CHILD === "1") return true;
  if (!process.stdin.isTTY) return true;
  return false;
}
function isEphemeralWorkerSession(ctx, env = process.env, argv = process.argv) {
  if (Number(env.PI_SUBAGENT_DEPTH) > 0) return true;
  if (env.PI_SUBAGENT_CHILD === "1") return true;
  if (env.PI_SUBAGENT_PARENT_SESSION) return true;
  if (env.PI_SUBAGENT_RUNNER_PID) return true;
  if (env.PI_ASYNC_NATIVE_RUNNER === "1") return true;
  for (const [key, val] of Object.entries(env)) {
    if (val && TILLR_WORKER_ENV_RE.test(key)) return true;
  }
  if (ctx?.cwd && TILLR_ITEMS_PATH_RE.test(ctx.cwd)) return true;
  if (ctx?.hasUI === false) return true;
  if (ctx?.mode === "print" || ctx?.mode === "json") return true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-p" || arg === "--print" || arg === "--mode=json" || arg === "--mode=print") {
      return true;
    }
    if (arg === "--mode" && (argv[i + 1] === "json" || argv[i + 1] === "print")) {
      return true;
    }
  }
  if (ctx?.mode === "rpc") {
    const isInteractiveRpcHost = Boolean(
      env.PI_NATIVE_TUI_COMMIT || env.PI_NATIVE_TUI_COMMIT_TIME || env.PI_NATIVE_TUI_DIRTY || env.PI_SUBAGENTS_COMPONENT_UI === "1" || env.PI_SESSION_SEARCH_INTERACTIVE === "1"
    );
    if (!isInteractiveRpcHost) return true;
  }
  return false;
}
function index_default(pi) {
  let sessionIndex = null;
  let indexState = "off";
  let indexError = "";
  let currentConfig = null;
  let syncTimer = null;
  let sessionCwd;
  let deferredStartup = false;
  let deferredCtx = null;
  let lazyLoadPromise = null;
  const pendingTimers = /* @__PURE__ */ new Set();
  let shuttingDown = false;
  function scheduleTimer(fn, ms) {
    const handle = setTimeout(() => {
      pendingTimers.delete(handle);
      if (shuttingDown) return;
      try {
        fn();
      } catch {
      }
    }, ms);
    pendingTimers.add(handle);
    return handle;
  }
  let effectiveSyncIntervalMs = DEFAULT_SYNC_INTERVAL_MS;
  function unavailableText(reason) {
    return `Session index unavailable: ${reason}`;
  }
  function failureText() {
    const dead = sessionIndex?.dead();
    if (dead) return unavailableText(withReloadHint(dead.message));
    if (indexState === "failed") return unavailableText(indexError);
    return null;
  }
  function usableIndex() {
    const unavailable = failureText();
    if (unavailable) return unavailable;
    if (!sessionIndex || indexState === "off" || indexState === "loading") {
      return "Session index warming (loading the saved index). Try again in a moment.";
    }
    return sessionIndex;
  }
  async function ensureUsableIndex() {
    if (deferredStartup && !sessionIndex && indexState === "off" && !shuttingDown) {
      lazyLoadPromise ??= startIndex(
        currentConfig,
        deferredCtx ?? { ui: { notify: () => {
        }, setStatus: () => {
        } } },
        { disabled: true },
        { skip: true },
        { skipPrimerRefresh: true, quiet: true }
      ).finally(() => {
        lazyLoadPromise = null;
      });
      await lazyLoadPromise;
    }
    return usableIndex();
  }
  function buildPrimerText(sessions) {
    const lines = sessions.map((s) => {
      const name = s.name || truncate2(s.firstUserMessage, 80);
      const date = s.startedAt.split("T")[0];
      const rel = formatRelativeDate(s.startedAt);
      const displayCwd = s.cwd.replace(process.env.HOME || "", "~").slice(0, 60);
      const msgs = `${s.userMessageCount} user, ${s.assistantMessageCount} assistant`;
      const mode = s.models[0] ? ` Mode: ${s.models[0].split("/").pop()}` : "";
      return `- **${rel}**: **${name}** (${date}) Agent: ${agentLabel(s.agent)} | Project: ${s.projectSlug} | CWD: ${displayCwd} Messages: ${msgs}${mode}`;
    });
    const primer = `## Recent Sessions (this project)
${lines.join("\n")}
`;
    return primer.length > 1500 ? primer.slice(0, 1500) + "\n" : primer;
  }
  function primerAlreadyInjected(ctx) {
    return ctx.sessionManager.getEntries().some(
      (e) => e.type === "custom_message" && e.customType === "pi-session-search-primer"
    );
  }
  function sendPrimer(sessions) {
    pi.sendMessage(
      {
        customType: "pi-session-search-primer",
        content: buildPrimerText(sessions),
        display: false,
        details: { sessionCount: sessions.length }
      },
      { triggerTurn: false }
    );
  }
  async function injectCachedPrimer(ctx) {
    if (currentConfig?.primer?.enabled === false) return;
    try {
      if (primerAlreadyInjected(ctx)) return;
      const cwd = sessionCwd || "";
      const projectSlug = cwd ? pathToSlug(cwd) : "";
      const cache = await readPrimerCache(getIndexDir(sessionCwd), projectSlug);
      if (!cache || shuttingDown) return;
      sendPrimer(cache.sessions);
    } catch {
    }
  }
  async function readPrimerCache(indexDir, projectSlug) {
    const raw = await readFile(join9(indexDir, PRIMER_CACHE_FILE), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.sessions) || parsed.sessions.length === 0) {
      return null;
    }
    if (parsed.projectSlug !== projectSlug) return null;
    return parsed;
  }
  async function writePrimerCache(indexDir, projectSlug, sessions) {
    const cache = { projectSlug, sessions };
    const target = join9(indexDir, PRIMER_CACHE_FILE);
    const scratch = `${target}.${process.pid}.tmp`;
    await mkdir(indexDir, { recursive: true });
    await writeFile(scratch, `${JSON.stringify(cache)}
`, "utf8");
    await rename(scratch, target);
  }
  async function refreshPrimerCache(index) {
    try {
      const cwd = sessionCwd || "";
      const projectSlug = cwd ? pathToSlug(cwd) : "";
      if (!projectSlug) return;
      let sessions = await index.list({ project: projectSlug, limit: 5 });
      if (sessions.length === 0) sessions = await index.list({ limit: 5 });
      if (sessions.length === 0 || shuttingDown) return;
      await writePrimerCache(
        getIndexDir(sessionCwd),
        projectSlug,
        sessions.map((s) => ({
          startedAt: s.startedAt,
          name: s.name,
          firstUserMessage: s.firstUserMessage,
          cwd: s.cwd,
          userMessageCount: s.userMessageCount,
          assistantMessageCount: s.assistantMessageCount,
          models: s.models,
          agent: s.agent,
          projectSlug: s.projectSlug
        }))
      );
    } catch {
    }
  }
  pi.on("session_start", async (_event, ctx) => {
    sessionCwd = ctx.cwd;
    deferredStartup = false;
    deferredCtx = null;
    lazyLoadPromise = null;
    try {
      currentConfig = loadConfig(sessionCwd);
    } catch (err) {
      ctx.ui.notify(`session-search: ${err.message}`, "warning");
    }
    let syncAction = resolveSyncAction(currentConfig?.sync?.interval);
    effectiveSyncIntervalMs = syncAction.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    let initialAction = resolveInitialSyncAction(currentConfig?.sync?.initialDelay);
    await injectCachedPrimer(ctx);
    if (isEphemeralWorkerSession(ctx)) {
      deferredStartup = true;
      deferredCtx = ctx;
      return;
    }
    if (currentConfig?.sync?.disableForChild && isChildProcess()) {
      syncAction = { disabled: true };
      initialAction = { skip: true };
      ctx.ui.notify("session-search: sync auto-disabled (child process detected)", "info");
    }
    scheduleTimer(() => void startIndex(currentConfig, ctx, syncAction, initialAction), 0);
  });
  function notifySyncError(ctx) {
    return (msg) => ctx.ui.notify(`session-search: ${msg}`, "warning");
  }
  function formatChanges(r, movedLabel = " moved") {
    const parts = [];
    if (r.added) parts.push(`+${r.added}`);
    if (r.updated) parts.push(`~${r.updated}`);
    if (r.removed) parts.push(`-${r.removed}`);
    if (r.moved) parts.push(`\u2197${r.moved}${movedLabel}`);
    return parts.join(" ");
  }
  function openIndex(options, ctx) {
    if (!useIndexWorker) return createIndexService(options);
    if (!existsSync6(indexWorkerFile)) {
      throw new Error(`Session index worker bundle is missing: ${indexWorkerFile}. Reinstall or rebuild pi-session-search; indexing will not run on the UI thread.`);
    }
    return spawnIndexWorker(indexWorkerFile, options, (err) => {
      indexState = "failed";
      indexError = withReloadHint(err.message);
      if (syncTimer) clearInterval(syncTimer);
      syncTimer = null;
      if (!shuttingDown) ctx.ui.notify(`session-search: ${indexError}`, "error");
    });
  }
  async function closeIndex() {
    const previous = sessionIndex;
    sessionIndex = null;
    await previous?.close().catch(() => {
    });
  }
  async function startIndex(config, ctx, syncAction, initialAction, opts) {
    try {
      await closeIndex();
      indexState = "loading";
      const index = openIndex(
        {
          indexDir: getIndexDir(sessionCwd),
          extraSessionDirs: config?.extraSessionDirs ?? [],
          extraArchiveDirs: config?.extraArchiveDirs ?? [],
          sessionDir: config?.sessionDir,
          archiveDir: config?.archiveDir,
          claudeSessionDir: config?.claudeSessionDir,
          agySessionDirs: config?.agySessionDirs ?? getAgySessionDirs(),
          embedder: config?.embedder,
          fusion: config?.fusion
        },
        ctx
      );
      sessionIndex = index;
      await new Promise((r) => setImmediate(r));
      if (shuttingDown) return;
      await index.load();
      if (shuttingDown) return;
      indexState = "warming";
      if (!opts?.skipPrimerRefresh) {
        if (config?.primer?.enabled === false) {
          ctx.ui.notify("session-search: primer disabled via config", "info");
        } else {
          await refreshPrimerCache(index);
        }
      }
      if (shuttingDown) return;
      scheduleSyncs(index, ctx, syncAction, initialAction, opts?.quiet);
    } catch (err) {
      if (indexState !== "failed") {
        indexState = "failed";
        indexError = err.message;
        if (!shuttingDown) ctx.ui.notify(`session-search init failed: ${err.message}`, "error");
      }
      void sessionIndex?.close().catch(() => {
      });
      sessionIndex = null;
    }
  }
  function scheduleSyncs(index, ctx, syncAction, initialAction, quiet = false) {
    const initAction = initialAction ?? resolveInitialSyncAction(DEFAULT_INITIAL_DELAY_MS);
    if (initAction.skip) {
      indexState = "ready";
      if (!quiet) {
        ctx.ui.notify(
          "session-search: initial sync skipped (set sync.initialDelay >= 0 to enable)",
          "info"
        );
      }
    } else if (initAction.fallback) {
      ctx.ui.notify(
        "session-search: invalid sync.initialDelay, falling back to immediate",
        "warning"
      );
    }
    if (!initAction.skip) {
      const SYNC_TIMEOUT_MS = 6e5;
      const delayMs = initAction.delayMs ?? DEFAULT_INITIAL_DELAY_MS;
      const runSync = () => Promise.race([
        index.sync(
          {
            onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
            onError: notifySyncError(ctx)
          },
          { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS }
        ),
        new Promise(
          (resolve2) => scheduleTimer(() => resolve2(null), SYNC_TIMEOUT_MS)
        )
      ]);
      const initialSync = async () => {
        if (shuttingDown) return;
        try {
          const syncResult = await runSync();
          if (shuttingDown) return;
          if (syncResult === null) {
            ctx.ui.notify("session-search: sync timed out (index may be stale)", "warning");
            ctx.ui.setStatus("session-search", "");
          } else if (!syncResult.skipped) {
            await refreshPrimerCache(index);
            if (shuttingDown) return;
            const changes = formatChanges(syncResult);
            if (changes) {
              ctx.ui.setStatus(
                "session-search",
                `Sessions: ${changes} (${await index.size()} total)`
              );
              scheduleTimer(() => ctx.ui.setStatus("session-search", ""), 5e3);
            }
          }
        } catch (err) {
          if (shuttingDown) return;
          if (indexState !== "failed") {
            ctx.ui.notify(`session-search: initial sync failed: ${err.message}`, "warning");
          }
          ctx.ui.setStatus("session-search", "");
        } finally {
          if (indexState === "warming") indexState = "ready";
        }
      };
      if (delayMs > 0) scheduleTimer(() => void initialSync(), delayMs);
      else setImmediate(() => void initialSync());
    }
    const action = syncAction ?? resolveSyncAction(effectiveSyncIntervalMs);
    if (action.disabled) {
      if (!quiet) {
        ctx.ui.notify("session-search: auto-sync disabled (set sync.interval > 0 to re-enable)", "info");
      }
    } else if (action.fallback) {
      ctx.ui.notify(
        `session-search: invalid sync.interval, falling back to ${DEFAULT_SYNC_INTERVAL_MS / 1e3}s`,
        "warning"
      );
      effectiveSyncIntervalMs = DEFAULT_SYNC_INTERVAL_MS;
    }
    if (!action.disabled && effectiveSyncIntervalMs > 0) {
      syncTimer = setInterval(async () => {
        if (shuttingDown || indexState === "failed") return;
        try {
          const result = await index.sync(void 0, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          if (shuttingDown || result.skipped) return;
          await refreshPrimerCache(index);
          if (shuttingDown) return;
          const changes = formatChanges(result);
          if (changes) {
            ctx.ui.setStatus(
              "session-search",
              `Sessions synced: ${changes} (${await index.size()} total)`
            );
            scheduleTimer(() => ctx.ui.setStatus("session-search", ""), 5e3);
          }
        } catch {
        }
      }, effectiveSyncIntervalMs);
    }
  }
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    deferredStartup = false;
    deferredCtx = null;
    lazyLoadPromise = null;
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    for (const handle of pendingTimers) {
      clearTimeout(handle);
    }
    pendingTimers.clear();
    await closeIndex();
  });
  pi.registerCommand("session-embeddings-setup", {
    description: "Enable semantic embeddings for hybrid search (FTS5 is always on)",
    handler: async (_args, ctx) => {
      const providerChoice = await ctx.ui.select("Embedding provider:", [
        "openai \u2014 OpenAI API (text-embedding-3-small)",
        "mistral \u2014 Mistral API (mistral-embed)",
        "bedrock \u2014 AWS Bedrock (Titan Embeddings v2)",
        "ollama \u2014 Local Ollama (nomic-embed-text)",
        "openai-compatible \u2014 Any OpenAI-compatible API"
      ]);
      if (!providerChoice) {
        ctx.ui.notify("Setup cancelled.", "info");
        return;
      }
      const providerType = providerChoice.split(" ")[0];
      let embedder;
      switch (providerType) {
        case "openai": {
          const apiKey = await ctx.ui.input(
            "OpenAI API key (or env var name):",
            process.env.OPENAI_API_KEY ? "(using OPENAI_API_KEY from env)" : ""
          );
          const model = await ctx.ui.input(
            "Model:",
            "text-embedding-3-small"
          );
          embedder = {
            type: "openai",
            apiKey: apiKey?.startsWith("(") ? void 0 : apiKey || void 0,
            model: model || "text-embedding-3-small",
            dimensions: 512
          };
          break;
        }
        case "mistral": {
          const apiKey = await ctx.ui.input(
            "Mistral API key:",
            process.env.MISTRAL_API_KEY ? "(using MISTRAL_API_KEY from env)" : ""
          );
          const model = await ctx.ui.input(
            "Model:",
            "mistral-embed"
          );
          embedder = {
            type: "mistral",
            apiKey: apiKey?.startsWith("(") ? void 0 : apiKey || void 0,
            model: model || "mistral-embed",
            dimensions: 1024
          };
          break;
        }
        case "bedrock": {
          const profile = await ctx.ui.input("AWS profile:", "default");
          const region = await ctx.ui.input("AWS region:", "us-east-1");
          const model = await ctx.ui.input(
            "Model:",
            "amazon.titan-embed-text-v2:0"
          );
          embedder = {
            type: "bedrock",
            profile: profile || "default",
            region: region || "us-east-1",
            model: model || "amazon.titan-embed-text-v2:0",
            dimensions: 512
          };
          break;
        }
        case "ollama": {
          const url = await ctx.ui.input(
            "Ollama URL:",
            "http://localhost:11434"
          );
          const model = await ctx.ui.input("Model:", "nomic-embed-text");
          embedder = {
            type: "ollama",
            url: url || "http://localhost:11434",
            model: model || "nomic-embed-text"
          };
          break;
        }
        case "openai-compatible": {
          const baseUrl = await ctx.ui.input(
            "Base URL (e.g. https://api.together.xyz):",
            ""
          );
          if (!baseUrl) {
            ctx.ui.notify("Base URL is required for openai-compatible.", "warning");
            return;
          }
          const apiKey = await ctx.ui.input("API key:", "");
          const model = await ctx.ui.input("Model:", "");
          const dims = await ctx.ui.input("Dimensions (e.g. 512, 1024):", "512");
          const sendDims = await ctx.ui.input(
            "Send dimensions parameter? (true only for models that support it):",
            "false"
          );
          embedder = {
            type: "openai-compatible",
            baseUrl: baseUrl.replace(/\/$/, ""),
            apiKey: apiKey || void 0,
            model: model || void 0,
            dimensions: parseInt(dims || "512", 10),
            sendDimensions: sendDims?.toLowerCase() === "true"
          };
          break;
        }
      }
      const extraDirs = await ctx.ui.input(
        "Extra session directories (comma-separated, optional):",
        ""
      );
      const extraArchive = await ctx.ui.input(
        "Extra archive directories (comma-separated, optional):",
        ""
      );
      saveConfig({
        embedder,
        claudeSessionDir: currentConfig?.claudeSessionDir,
        agySessionDirs: currentConfig?.agySessionDirs,
        extraSessionDirs: extraDirs ? extraDirs.split(",").map((d) => d.trim()).filter(Boolean) : void 0,
        extraArchiveDirs: extraArchive ? extraArchive.split(",").map((d) => d.trim()).filter(Boolean) : void 0
      }, sessionCwd);
      ctx.ui.notify(
        `Config saved to ${getConfigPath(sessionCwd)}. Run /reload to activate.`,
        "info"
      );
    }
  });
  pi.registerCommand("session-sync", {
    description: "Force an immediate incremental re-sync of session index",
    handler: async (_args, ctx) => {
      const index = await ensureUsableIndex();
      if (typeof index === "string") {
        ctx.ui.notify(index, "warning");
        return;
      }
      try {
        const r = await index.sync(
          {
            onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
            onError: notifySyncError(ctx)
          },
          { force: true }
        );
        ctx.ui.notify(
          `Synced: ${formatChanges(r, "") || "no changes"} (${await index.size()} total)`,
          "info"
        );
        ctx.ui.setStatus("session-search", "");
      } catch (err) {
        ctx.ui.notify(`Sync failed: ${err.message}`, "error");
      }
    }
  });
  pi.registerCommand("session-reindex", {
    description: "Force full re-index of all session files",
    handler: async (_args, ctx) => {
      const index = await ensureUsableIndex();
      if (typeof index === "string") {
        ctx.ui.notify(index, "warning");
        return;
      }
      ctx.ui.notify("Re-indexing sessions...", "info");
      try {
        await index.rebuild({
          onProgress: (msg) => ctx.ui.setStatus("session-search", msg),
          onError: notifySyncError(ctx)
        });
        ctx.ui.notify(
          `Re-indexed: ${await index.size()} sessions`,
          "info"
        );
        ctx.ui.setStatus("session-search", "");
      } catch (err) {
        ctx.ui.notify(`Re-index failed: ${err.message}`, "error");
      }
    }
  });
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: "Search past Pi, Claude Code, and AGY sessions. Local keyword search works by default; semantic embeddings are optional. Returns relevant session summaries for finding previous work, decisions, debugging sessions, or code changes.",
    promptSnippet: "Search past Pi, Claude Code, and AGY sessions by topic with optional source and project filters.",
    promptGuidelines: [
      "Use session_search to find past coding sessions relevant to the current task (e.g. 'when did we refactor the auth module', 'previous work on Lambda timeouts').",
      "Pass the optional `project` parameter to limit search to a single project \u2014 use a substring of the project path or slug (e.g. 'pi-session-search').",
      "Use session_list for browsing by date/project. Use session_read to dive into a specific session.",
      "For the latest AGY conversation, call session_list with agent=agy and limit=1, then session_read on its returned ID; do not substitute repository docs for unseen history."
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Natural language search query" }),
      agent: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("agy")], { description: "Filter by originating harness." })),
      project: Type.Optional(
        Type.String({
          description: "Filter by project name or path substring (matches projectSlug or cwd, same semantics as session_list)"
        })
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Max results to return (default 10, max 25)"
        })
      )
    }),
    async execute(_toolCallId, params) {
      const index = await ensureUsableIndex();
      if (typeof index === "string") return textResult(index);
      const warming = indexState === "warming";
      const note = warming ? `${WARMING_NOTE}

` : "";
      const limit = Math.min(params.limit ?? 10, 25);
      try {
        let indexSize = await index.size();
        if (indexSize === 0 && deferredStartup) {
          await index.sync(void 0, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          indexSize = await index.size();
        }
        if (indexSize === 0) {
          return textResult(
            warming ? "Session index warming: no sessions indexed yet. Try again in a moment." : "Session index is empty."
          );
        }
        const results = await index.search(params.query, limit, params.project, params.agent);
        if (results.length === 0) {
          const scope = params.project ? ` in project "${params.project}"` : "";
          return textResult(`${note}No relevant sessions found for: "${params.query}"${scope}`);
        }
        const home = process.env.HOME || "";
        const output = results.map((r, i) => {
          const score = (r.score * 100).toFixed(1);
          const displayFile = r.session.file.replace(home, "~");
          return [
            `### ${i + 1}. ${r.session.name || truncate2(r.session.firstUserMessage, 80)} (${score}% match)`,
            `File: ${displayFile}`,
            `ID: ${r.session.id}`,
            `Date: ${r.session.startedAt.split("T")[0]} | Agent: ${agentLabel(r.session.agent)} | CWD: ${r.session.cwd}`,
            r.summary
          ].join("\n");
        }).join("\n\n---\n\n");
        const scopeNote = params.project ? ` scoped to "${params.project}"` : "";
        const header = `${note}Found ${results.length} sessions for "${params.query}"${scopeNote} (${indexSize} sessions indexed):

`;
        return textResult(header + output, {
          resultCount: results.length,
          indexSize,
          project: params.project,
          warming
        });
      } catch (err) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw new Error(`session-search failed: ${err.message}`);
      }
    }
  });
  pi.registerTool({
    name: "session_list",
    label: "Session List",
    description: "List past Pi, Claude Code, and AGY sessions by agent, project, date range, or archive status. For the latest AGY conversation use agent=agy and limit=1. AGY dates are last-modified times.",
    promptSnippet: "List/filter past Pi, Claude Code, and AGY sessions by agent, project, date, or archive status.",
    parameters: Type.Object({
      project: Type.Optional(
        Type.String({ description: "Filter by project name or path substring" })
      ),
      agent: Type.Optional(Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("agy")], { description: "Filter by harness; use agy with limit=1 for the latest AGY conversation." })),
      after: Type.Optional(
        Type.String({
          description: "Only sessions after this date (ISO format, e.g. 2026-03-01)"
        })
      ),
      before: Type.Optional(
        Type.String({
          description: "Only sessions before this date (ISO format)"
        })
      ),
      archived: Type.Optional(
        Type.Boolean({ description: "Filter by archived status" })
      ),
      limit: Type.Optional(
        Type.Number({ description: "Max results (default 20, max 50)" })
      )
    }),
    async execute(_toolCallId, params) {
      const index = await ensureUsableIndex();
      if (typeof index === "string") return textResult(index);
      const warming = indexState === "warming";
      const note = warming ? `${WARMING_NOTE}

` : "";
      try {
        let indexSize = await index.size();
        if (indexSize === 0 && deferredStartup) {
          await index.sync(void 0, { cooldownMs: DEFAULT_SYNC_COOLDOWN_MS });
          indexSize = await index.size();
        }
        if (indexSize === 0) {
          return textResult(
            warming ? "Session index warming: no sessions indexed yet. Try again in a moment." : "Session index is empty."
          );
        }
        const limit = Math.min(params.limit ?? 20, 50);
        const sessions = await index.list({
          project: params.project,
          agent: params.agent,
          after: params.after,
          before: params.before,
          archived: params.archived,
          limit
        });
        if (sessions.length === 0) {
          return textResult(`${note}No sessions match the filters.`);
        }
        const home = process.env.HOME || "";
        const output = sessions.map((s, i) => {
          const name = s.name || truncate2(s.firstUserMessage, 60);
          const date = s.startedAt.split("T")[0];
          const tools = s.toolCalls.slice(0, 3).map((t) => t.name).join(", ");
          const arch = s.archived ? " (archived)" : "";
          const displayFile = s.file.replace(home, "~");
          return `${i + 1}. **${name}** \u2014 ${date}${arch}
   Agent: ${agentLabel(s.agent)} | CWD: ${s.cwd} | ${s.userMessageCount} msgs | Tools: ${tools}
   File: ${displayFile}`;
        }).join("\n\n");
        const header = `${note}${sessions.length} sessions (${indexSize} total indexed):

`;
        return textResult(header + output, { resultCount: sessions.length, warming });
      } catch (err) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw err;
      }
    }
  });
  pi.registerTool({
    name: "session_read",
    label: "Session Read",
    description: "Read Pi/Claude conversation history or AGY indexed user/assistant prose. Provide the returned session ID or file path. Supports pagination; AGY tool-output and missing-text limitations are explicit.",
    promptSnippet: "Read past conversation context by file path or ID, including AGY indexed prose with explicit coverage limits.",
    parameters: Type.Object({
      session: Type.String({
        description: "Session file path (from session_search/session_list results) or session ID"
      }),
      offset: Type.Optional(
        Type.Number({
          description: "Start from this entry index (for pagination, default 0)"
        })
      ),
      limit: Type.Optional(
        Type.Number({
          description: "Max entries to return (default 50, max 100)"
        })
      ),
      include_tools: Type.Optional(
        Type.Boolean({
          description: "Include tool results and pi-injected context (memory preamble, fetched search results, this extension's primer) in output (default false, verbose)"
        })
      )
    }),
    async execute(_toolCallId, params) {
      try {
        let filePath = params.session;
        if (!filePath.endsWith(".jsonl") && !filePath.includes("/")) {
          const index2 = await ensureUsableIndex();
          if (typeof index2 === "string") return textResult(index2);
          const entry = await index2.get(filePath);
          if (entry) {
            filePath = entry.session.file;
          } else {
            const note = indexState === "warming" ? `

${WARMING_NOTE}` : "";
            return textResult(
              `Session not found: "${params.session}". Use session_search or session_list to find the session file path.${note}`
            );
          }
        }
        if (filePath.startsWith("~")) {
          filePath = filePath.replace("~", process.env.HOME || "");
        }
        const home = process.env.HOME || "";
        const allowedRoots = [
          resolve(home, ".pi", "agent", "sessions"),
          resolve(getPiSessionDir()),
          resolve(getPiArchiveDir()),
          ...((currentConfig?.agySessionDirs ?? getAgySessionDirs()) || []).map((dir) => resolve(dir, "conversations")),
          resolve(home, ".pi", "agent", "sessions-archive"),
          ...currentConfig?.sessionDir ? [resolve(currentConfig.sessionDir)] : [],
          ...currentConfig?.archiveDir ? [resolve(currentConfig.archiveDir)] : [],
          ...currentConfig?.claudeSessionDir === false ? [] : [resolve(currentConfig?.claudeSessionDir ?? getClaudeSessionDir())],
          ...(currentConfig?.extraSessionDirs ?? []).map((d) => resolve(d)),
          ...(currentConfig?.extraArchiveDirs ?? []).map((d) => resolve(d))
        ];
        const resolvedPath = await realpath(resolve(filePath)).catch(() => resolve(filePath));
        const canonicalRoots = await Promise.all(allowedRoots.map((root) => realpath(root).catch(() => root)));
        if (!canonicalRoots.some((root) => resolvedPath.startsWith(root + "/") || resolvedPath === root)) {
          return textResult(
            `Access denied: path "${filePath}" is outside the allowed session directories.`
          );
        }
        const index = await ensureUsableIndex();
        if (typeof index === "string") return textResult(index);
        const limit = Math.min(params.limit ?? 50, 100);
        const output = await index.read(filePath, {
          offset: params.offset ?? 0,
          limit,
          includeTools: params.include_tools ?? false
        });
        return textResult(output, { file: filePath });
      } catch (err) {
        const unavailable = failureText();
        if (unavailable) return textResult(unavailable);
        throw err;
      }
    }
  });
}
export {
  _setIndexWorkerEnabled,
  buildContent,
  buildSummary,
  index_default as default,
  formatRelativeDate,
  isChildProcess,
  isEphemeralWorkerSession,
  loadConfig,
  parseSession,
  pathToSlug,
  resolveInitialSyncAction,
  resolveSyncAction,
  slugToProject,
  toFtsQuery,
  truncate2 as truncate
};
//# sourceMappingURL=index.js.map
