import { existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export type SessionAgent = "pi" | "claude" | "agy";

export function getPiSessionDir(): string {
  return process.env.PI_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || "~", ".pi", "agent"), "sessions");
}
export function getPiArchiveDir(): string {
  return process.env.PI_SESSION_ARCHIVE_DIR || join(process.env.PI_CODING_AGENT_DIR || join(process.env.HOME || "~", ".pi", "agent"), "sessions-archive");
}
export function getAgySessionDirs(): string[] {
  return ["antigravity-cli", "antigravity"].map(name => join(process.env.HOME || "~", ".gemini", name));
}
export function isAgySessionFile(file: string): boolean {
  return basename(dirname(file)) === "conversations" && file.endsWith(".db");
}
export function agySessionId(file: string): string {
  return `agy:${basename(file, ".db")}`;
}
export function discoverAgyFiles(roots: string[] | false, onError?: (message: string) => void): { file: string; archived: boolean }[] {
  const out: { file: string; archived: boolean }[] = [];
  for (const root of roots || []) {
    if (!existsSync(join(root, "conversation_summaries.db"))) continue;
    const dir = join(root, "conversations");
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".db")) out.push({ file: join(dir, entry.name), archived: false });
      }
    } catch (error: any) {
      if (error.code !== "ENOENT") onError?.(`AGY conversations unavailable: ${error.message}`);
    }
  }
  return out;
}

/** A per-conversation digest sees WAL edits without re-embedding unrelated sessions. */
export function sessionSourceStat(file: string): { mtimeMs: number; size: number; revision?: string } {
  const base = statSync(file);
  if (!isAgySessionFile(file)) return base;
  try { return { mtimeMs: base.mtimeMs, size: base.size, revision: readAgySnapshot(file).revision }; }
  catch {
    // Keep its identity in discovery. Parsing reports the error without deleting a cached row.
    return { mtimeMs: base.mtimeMs, size: base.size };
  }
}

function readAgySnapshot(file: string): { meta: any; rows: any[]; revision: string } {
  const dbFile = join(dirname(dirname(file)), "conversation_summaries.db");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    db.exec("BEGIN");
    const rawId = basename(file, ".db");
    const meta = db.prepare("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, nesting_depth FROM conversation_summaries WHERE conversation_id = ?").get(rawId) as any;
    if (!meta) throw new Error(`AGY summary not found for ${rawId}`);
    const rows = db.prepare("SELECT chunk_index, archived, user_body, agent_body, user_step_byte_offsets, agent_step_byte_offsets FROM conversations_fts WHERE conversation_id = ? ORDER BY chunk_index").all(rawId) as any[];
    const revision = createHash("sha256").update(JSON.stringify([
      [meta.conversation_id, meta.title, meta.preview, meta.last_modified_time, meta.workspace_uris, meta.nesting_depth],
      rows.map(row => [row.chunk_index, row.archived, row.user_body, row.agent_body,
        row.user_step_byte_offsets, row.agent_step_byte_offsets]),
    ])).digest("hex");
    return { meta, rows, revision };
  } finally { db.close(); }
}

function timestamp(value: unknown): string {
  if (typeof value !== "string") throw new Error("AGY summary has no usable modification time");
  const date = new Date(value.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1"));
  if (!Number.isFinite(date.getTime())) throw new Error("AGY summary has an invalid modification time");
  return date.toISOString();
}
function workspace(value: unknown): string {
  try {
    for (const uri of JSON.parse(String(value || "[]"))) {
      if (typeof uri === "string" && uri.startsWith("file://")) {
        if (/^file:\/\/\/[A-Za-z]:/.test(uri)) return fileURLToPath(uri, { windows: true });
        return fileURLToPath(uri);
      }
    }
  } catch { /* missing workspace is not permission to invent a path */ }
  return "";
}

/** Each offset is [native step index, UTF-8 byte offset in that role's text]. */
function roleEntries(body: unknown, rawOffsets: unknown, role: string): { step: number; role: string; text: string }[] {
  const text = typeof body === "string" ? body : "";
  if (!text) return [];
  const raw = typeof rawOffsets === "string" ? rawOffsets : rawOffsets instanceof Uint8Array ? Buffer.from(rawOffsets).toString("utf8") : "";
  let offsets: unknown;
  try { offsets = JSON.parse(raw); } catch { throw new Error("AGY indexed text has no valid step offsets"); }
  if (!Array.isArray(offsets) || !offsets.length) throw new Error("AGY indexed text has no step offsets");
  const bytes = Buffer.from(text);
  let previous = -1;
  for (const pair of offsets) {
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isSafeInteger(pair[0]) || pair[0] < 0 ||
        !Number.isSafeInteger(pair[1]) || pair[1] < 0 || pair[1] > bytes.length || pair[1] < previous ||
        (pair[1] < bytes.length && (bytes[pair[1]] & 0xc0) === 0x80)) {
      throw new Error("AGY indexed text contains invalid UTF-8 step offsets");
    }
    previous = pair[1];
  }
  return offsets.flatMap((pair: number[], i: number) => {
    const value = bytes.subarray(pair[1], offsets[i + 1]?.[1] ?? bytes.length).toString("utf8");
    return value.trim() ? [{ step: pair[0], role, text: value }] : [];
  });
}

/** A snapshot of AGY's own prose index. Never opens binary payloads or writes source data. */
export function* readAgyEntries(file: string): Generator<any> {
  const { meta, rows, revision } = readAgySnapshot(file);
  if (Number(meta.nesting_depth) > 0) return;
  {
    const time = timestamp(meta.last_modified_time);
    const cwd = workspace(meta.workspace_uris);
    yield { type: "session", version: 1, id: agySessionId(file), agent: "agy", timestamp: time,
      cwd, name: meta.title, sourceRevision: revision, archived: rows.some(row => Number(row.archived) === 1),
      dateBasis: "last-modified", coverage: "AGY indexed user/assistant prose; raw tool output is unavailable." };
    if (meta.title) yield { type: "session_info", name: meta.title, timestamp: time };
    const messages = new Map<string, { step: number; role: string; text: string }>();
    for (const row of rows) {
      if (Number(row.chunk_index) < 0) continue;
      for (const message of [...roleEntries(row.user_body, row.user_step_byte_offsets, "user"),
        ...roleEntries(row.agent_body, row.agent_step_byte_offsets, "assistant")]) {
        messages.set(`${message.role}:${message.step}`, message);
      }
    }
    for (const message of [...messages.values()].sort((a, b) => a.step - b.step)) {
      yield { type: "message", id: `agy-step-${message.role}-${message.step}`, timestamp: time,
        message: { role: message.role, content: [{ type: "text", text: message.text }] } };
    }
  }
}
