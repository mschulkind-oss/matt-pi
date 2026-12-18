import { readdirSync, statSync, existsSync, openSync, readSync, closeSync, type Dirent } from "node:fs";
import { readIndexLines } from "./index-lines";
import { agySessionId, discoverAgyFiles, getPiSessionDir, getPiArchiveDir, isAgySessionFile, type SessionAgent } from "./agy-source";
import { claudeSessionId, getClaudeSessionDir, readSessionEntries } from "./session-source";
import { join, basename, dirname } from "node:path";

// ─── Types ───────────────────────────────────────────────────────────

export interface SessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  agent?: SessionAgent;
  dateBasis?: "last-modified";
  coverage?: string;
  sourceRevision?: string;
  archived?: boolean;
}

export interface SessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  [key: string]: any;
}

export interface ParsedSession {
  /** Originating coding harness; missing in indexes written before cross-agent support. */
  agent?: SessionAgent;
  dateBasis?: "last-modified";
  coverage?: string;
  sourceRevision?: string;
  /** Absolute path to the .jsonl file */
  file: string;
  /** Stable index ID; Claude session UUIDs carry a claude: prefix. */
  id: string;
  /** ISO timestamp of session start */
  startedAt: string;
  /** ISO timestamp of last entry */
  endedAt: string;
  /** Working directory */
  cwd: string;
  /** Display name (from session_info entry) */
  name?: string;
  /** Whether this is from the archive */
  archived: boolean;
  /** Project directory slug (the session folder name) */
  projectSlug: string;
  /** Models used */
  models: string[];
  /** User message count */
  userMessageCount: number;
  /** Assistant message count */
  assistantMessageCount: number;
  /** Tool calls made */
  toolCalls: ToolCallSummary[];
  /** Files read */
  filesRead: string[];
  /** Files written/edited */
  filesModified: string[];
  /** First user message (for display) */
  firstUserMessage: string;
  /** All user messages (for indexing) */
  userMessages: string[];
  /** All assistant text (for indexing, truncated) */
  assistantText: string;
  /** Bounded text of `custom`/`custom_message` payloads (the whale's goal state, context) */
  customText: string;
  /** Bounded text of tool-call arguments (the pile's titles, descriptions and criteria) */
  toolArgText: string;
  /** Compaction summaries */
  compactionSummaries: string[];
  /** Branch summaries */
  branchSummaries: string[];
  /** Total token cost */
  totalCost: number;
  /** Total tokens used */
  totalTokens: number;
}

export interface ToolCallSummary {
  name: string;
  count: number;
}

// ─── Discovery ───────────────────────────────────────────────────────

/**
 * Return the default session directory.
 * Honours `PI_SESSION_DIR` env var (set by Pi when `settings.json` specifies
 * a custom `sessionDir`), falling back to the standard global location.
 */
function getDefaultSessionDir(): string {
  return (
    getPiSessionDir()
  );
}

/**
 * Return the default session archive directory.
 * Honours `PI_SESSION_ARCHIVE_DIR` env var, falling back to the standard
 * global location.
 */
function getDefaultArchiveDir(): string {
  return (
    getPiArchiveDir()
  );
}

/** Permission errors that mean "skip this directory", not "abort the sync". */
function isAccessError(err: any): boolean {
  return err?.code === "EACCES" || err?.code === "EPERM";
}

/**
 * Find all .jsonl session files in the default + extra directories.
 *
 * @param extraSessionDirs  Additional session dirs to scan (appended to default).
 * @param extraArchiveDirs  Additional archive dirs to scan (appended to default).
 * @param sessionDir        Override the default session directory entirely.
 * @param archiveDir        Override the default archive directory entirely.
 */
export function discoverSessionFiles(
  extraSessionDirs: string[] = [],
  extraArchiveDirs: string[] = [],
  sessionDir?: string,
  archiveDir?: string,
  claudeSessionDir?: string | false,
  onError?: (msg: string) => void,
  agySessionDirs: string[] | false = false,
): { file: string; archived: boolean }[] {
  const sDirs = [sessionDir ?? getDefaultSessionDir(), ...extraSessionDirs];
  const aDirs = [archiveDir ?? getDefaultArchiveDir(), ...extraArchiveDirs];

  const results: { file: string; archived: boolean }[] = [];

  for (const dir of sDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of walkJsonl(dir)) {
      results.push({ file: entry, archived: false });
    }
  }

  for (const dir of aDirs) {
    if (!existsSync(dir)) continue;
    for (const entry of walkJsonl(dir)) {
      results.push({ file: entry, archived: true });
    }
  }

  const claudeDir = claudeSessionDir === false ? undefined : claudeSessionDir ?? getClaudeSessionDir();
  if (claudeDir && existsSync(claudeDir)) {
    let projects: Dirent[] | undefined;
    try {
      projects = readdirSync(claudeDir, { withFileTypes: true });
    } catch (err: any) {
      // An unreadable projects root must not abort the whole sync either;
      // Pi sessions discovered above are still indexed. Permission errors
      // (e.g. a project dir owned by another user, like the "/" and "/tmp"
      // slugs) are skipped silently: the user cannot act on them and the
      // worker would otherwise surface one warning notice per dir.
      if (!isAccessError(err)) onError?.(`Skipped Claude projects dir "${claudeDir}": ${err.message}`);
    }
    if (projects) {
      // Only projects/<slug>/*.jsonl: nested subagent transcripts belong to a
      // parent conversation and must not collide with its session identity.
      for (const project of projects) {
        if (!project.isDirectory()) continue;
        const dir = join(claudeDir, project.name);
        let entries: Dirent[];
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch (err: any) {
          // One unreadable project dir must not abort the whole sync. The "-"
          // slug is Claude Code's encoding of cwd "/" (slashes become
          // dashes), so it is a valid project when readable — skip it only
          // when it cannot be read (e.g. owned by another user). Access
          // errors skip silently (see above); anything else still warns.
          if (!isAccessError(err)) onError?.(`Skipped Claude project dir "${dir}": ${err.message}`);
          continue;
        }
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            results.push({ file: join(dir, entry.name), archived: false });
          }
        }
      }
    }
  }
  results.push(...discoverAgyFiles(agySessionDirs, onError));
  const seen = new Set<string>();
  return results.filter(({ file }) => {
    if (seen.has(file)) return false;
    seen.add(file);
    return true;
  });
}

function walkJsonl(dir: string): string[] {
  const files: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...walkJsonl(full));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "pins.json" && entry.name !== "active-sessions.json") {
        files.push(full);
      }
    }
  } catch {
    // permission error or similar — skip
  }
  return files;
}

// ─── Header-only read ────────────────────────────────────────────────

/**
 * Read the stable ID from a Pi header or the first Claude session metadata.
 * Long/leading metadata is scanned with the image-free streaming reader.
 * Used to correlate index entries after a file moves (e.g. active → archive).
 */
export function readSessionId(file: string): string | null {
  if (isAgySessionFile(file)) return agySessionId(file);
  try {
    const fd = openSync(file, "r");
    try {
      // Read just enough for the first line (headers are ~200 bytes)
      const buf = Buffer.alloc(1024);
      const bytesRead = readSync(fd, buf, 0, 1024, 0);
      const firstLine = buf.toString("utf8", 0, bytesRead).split("\n")[0];
      if (firstLine) {
        try {
          const obj = JSON.parse(firstLine.replace(/^\uFEFF/, "").trim());
          if (obj.type === "session") return typeof obj.id === "string" ? obj.id : null;
          const id = claudeSessionId(obj);
          if (id) return id;
        } catch { /* Claude may start with a long snapshot or partial line. */ }
      }
      for (const line of readIndexLines(file)) {
        try {
          const entry = JSON.parse(line.replace(/^\uFEFF/, "").trim());
          if (entry.type === "session") return typeof entry.id === "string" ? entry.id : null;
          const id = claudeSessionId(entry);
          if (id) return id;
        } catch { /* continue to the first usable record */ }
      }
      return null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// ─── Parsing ─────────────────────────────────────────────────────────

const MAX_ASSISTANT_TEXT = 50_000; // cap assistant text for indexing

/**
 * The whale keeps no store of its own: a goal's objective, its progress lines
 * and the rulings it recorded live only in `custom`/`custom_message` entries.
 * Cap each string value and each entry so one pathological payload cannot
 * dominate the index; a long value here is truncated, not dropped, because the
 * head of a long progress or ruling string is the state.
 */
const MAX_CUSTOM_STRING = 2_000;
const MAX_CUSTOM_ENTRY = 4_000;

/**
 * The pile travels as `manage_todo_list` tool-call arguments, so arguments are
 * indexed too. A string longer than this is a file body or a command's data,
 * not an authored value, and is dropped whole rather than truncated: indexing
 * megabytes of written files would drown the record.
 */
const MAX_TOOL_ARG_STRING = 2_000;
const MAX_TOOL_ARG_CALL = 4_000;

/**
 * A per-session ceiling on each of those two extractions. Each entry and each
 * call is bounded, but a long session makes thousands of them: across 588 real
 * sessions one reached 1,048,364 characters of state and argument text.
 * 100,000 leaves 96% of those sessions unchanged — it sits above the
 * tool-argument p95 (69,050) and every state-text session but three (p99
 * 36,730), so what it trims is a whole-session pile — while the worst
 * session's contribution to the index drops from 1.0 MB to 200 KB. The record
 * itself — name, user messages, summaries — is never capped.
 */
const MAX_SESSION_EXTRACTED_TEXT = 100_000;

/**
 * pi core records its own machine telemetry as custom entries (`pi.activity-facts.v1`,
 * `pi.core-responsiveness`, `pi.core-stray-output`). They are render metrics,
 * activity ids and stray terminal output — command and machine output, not
 * session state — so they are left out for the same reason tool results are,
 * and they are the bulk of custom-entry bytes.
 *
 * The rule is blanket, and one entry shows what that costs: `pi.core-stray-output`
 * carries readable console prose ("Subagent startup reconciliation repaired 1 of
 * 1 non-terminal run record(s)"). Measured, though, it is 6.3 MB across 9 of 892
 * sessions in which 99% of its 21,153 strings carry terminal escapes and only 6%
 * are unique — a carve-out would index escape-laden repeats of pi's own startup
 * output to reach a sentence or two, and would widen the machine text the flat
 * keyword column already carries.
 */
const CORE_TELEMETRY_PREFIX = "pi.";

/**
 * Custom entries that carry context pi injected into the session rather than
 * state the session authored. `memory-context` re-sends the user's persistent
 * memory into nearly every session, so indexing it lets any phrase from the
 * memory match most of the corpus; `web-search-results` is fetched page text
 * the web tools put in context — machine output, like a tool result — and
 * `pi-session-search-primer` is this extension's own startup listing of recent
 * sessions, text already derived from the index itself. None of them say what
 * the session did.
 */
const INJECTED_CONTEXT_CUSTOM_TYPES = new Set([
  "memory-context",
  "web-search-results",
  "pi-session-search-primer",
]);

/**
 * The head of an over-long value is the state, so a cap truncates rather than
 * drops — but the cut must not land inside a surrogate pair: half an emoji is
 * stored as U+FFFD, and the index would hold a character the session never did.
 */
function truncateCodePoints(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  const last = value.charCodeAt(maxLen - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? maxLen - 1 : maxLen);
}

/** Strip BOM (U+FEFF) and whitespace from a JSONL line before parsing. */
function cleanLine(line: string): string {
  return line.replace(/^\uFEFF/, "").trim();
}

export function parseSession(file: string, archived: boolean): ParsedSession | null {
  // Unlike a partial JSONL append, an unavailable native database is actionable.
  if (isAgySessionFile(file)) return parseSessionEntries(file, archived);
  try { return parseSessionEntries(file, archived); } catch { return null; }
}

function parseSessionEntries(file: string, archived: boolean): ParsedSession | null {
  const entries = readSessionEntries(file);
  let header: SessionHeader | null = null;
  // The session header precedes all entries. Keep recovery for leading blank
  // or malformed lines, and close the file even when extraction fails.
  try {
    let next = entries.next();
    while (!next.done) {
      if (next.value.type === "session") { header = next.value as unknown as SessionHeader; break; }
      next = entries.next();
    }
    if (!header) return null;

    // Determine project slug from the directory name
    const parentDir = basename(dirname(file));
    const projectSlug = header.agent === "agy" ? basename(header.cwd) || "unknown"
      : header.agent === "claude" || parentDir.startsWith("--") ? parentDir : "unknown";

    // Extract data
    const models = new Set<string>();
    const toolCallMap = new Map<string, number>();
    const filesRead = new Set<string>();
    const filesModified = new Set<string>();
    const userMessages: string[] = [];
    const compactionSummaries: string[] = [];
    const branchSummaries: string[] = [];
    let assistantText = "";
    let customText = "";
    let toolArgText = "";
    let name: string | undefined;
    let lastTimestamp = header.timestamp;
    let totalCost = 0;
    let totalTokens = 0;
    let userMsgCount = 0;
    let assistantMsgCount = 0;
    const assistantResponses = new Set<string>();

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
              models.add(msg.model); // Claude records the model, not its transport provider.
            } else if (msg.provider && msg.model) {
              models.add(`${msg.provider}/${msg.model}`);
            }
            if (msg.usage) {
              totalCost += msg.usage.cost?.total ?? 0;
              totalTokens += msg.usage.totalTokens ?? 0;
            }
            // Extract text + tool calls
            if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (block.type === "text" && assistantText.length < MAX_ASSISTANT_TEXT) {
                  assistantText += block.text + "\n";
                }
                if (block.type === "toolCall") {
                  const name = block.name;
                  toolCallMap.set(name, (toolCallMap.get(name) ?? 0) + 1);
                  const argText = toolArgumentsText(block.arguments);
                  if (argText && toolArgText.length < MAX_SESSION_EXTRACTED_TEXT) toolArgText += argText + "\n";
                }
              }
            }
          }

          if (msg.role === "toolResult") {
            const tn = msg.toolName?.toLowerCase();
            // Track file operations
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

    const toolCalls = Array.from(toolCallMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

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
      totalTokens,
    };
  } finally {
    entries.return(undefined);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────

/** pi core's own machine telemetry entries (`pi.*`), never authored session state. */
export function isCoreTelemetryCustomEntry(entry: SessionEntry): boolean {
  return typeof entry.customType === "string" && entry.customType.startsWith(CORE_TELEMETRY_PREFIX);
}

/** Context pi injected into the session — not state the session authored. */
export function isInjectedContextCustomEntry(entry: SessionEntry): boolean {
  return typeof entry.customType === "string" && INJECTED_CONTEXT_CUSTOM_TYPES.has(entry.customType);
}

/**
 * Bounded, searchable text of a `custom`/`custom_message` payload: its string
 * values only (keys, numbers and booleans are structure, not content).
 */
export function customEntryText(entry: SessionEntry): string {
  const payload = entry.type === "custom_message" ? entry.content : entry.data;
  const out: string[] = [];
  collectStrings(payload, out, MAX_CUSTOM_STRING, true);
  return truncateCodePoints(out.join("\n"), MAX_CUSTOM_ENTRY);
}

/**
 * Bounded, searchable text of a tool call's arguments. A string over
 * `MAX_TOOL_ARG_STRING` is a file body (a `write` or `edit` argument), so it is
 * dropped whole rather than truncated.
 */
export function toolArgumentsText(args: unknown): string {
  const out: string[] = [];
  collectStrings(args, out, MAX_TOOL_ARG_STRING, false);
  return truncateCodePoints(out.join("\n"), MAX_TOOL_ARG_CALL);
}

/**
 * Collect the string values of a JSON value, depth-first. `truncate` keeps the
 * head of an over-long value (state); otherwise an over-long value is skipped
 * (a file body).
 */
function collectStrings(value: unknown, out: string[], maxLen: number, truncate: boolean): void {
  if (typeof value === "string") {
    if (!value) return;
    if (value.length <= maxLen) out.push(value);
    else if (truncate) out.push(truncateCodePoints(value, maxLen));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, maxLen, truncate);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out, maxLen, truncate);
  }
}

function extractTextContent(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

/**
 * Try to extract a file path from a tool result entry.
 * We look at the parent assistant message's tool call arguments.
 */
function extractPathFromToolResult(_entry: SessionEntry, msg: any): string | null {
  // Tool results often have details with path info
  if (msg.details?.path) return msg.details.path;
  if (msg.details?.diff) {
    // edit tool — path is in the diff header
    const match = msg.details.diff?.match?.(/^  \d+ (.*)/m);
    if (match) return match[1];
  }
  // Try content for read tool
  if (msg.toolName === "read" && msg.content?.[0]?.text) {
    // The content is the file content, not the path — skip
  }
  return null;
}
