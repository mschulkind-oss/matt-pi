/**
 * usage-capture — the pi half of the usage ledger's capture contract.
 *
 * WHAT THIS IS. The ledger prices requests after the fact, and its whole value is
 * that it can tell a measured number from an estimated one from an unknown. Pi's
 * per-message record already carries the token mix, the computed cost, the
 * provider, the model, the response id and a UTC timestamp, so nothing here
 * re-records those. Three things it lacks are added at the one seam pi offers:
 *
 *   1. `message.providerResponse` — the allowlisted response headers and status,
 *      which exist only on the wire and are dropped once the body is consumed.
 *      `after_provider_response` exposes `status` + `headers`; this stashes them
 *      and attaches them to the message in the same turn.
 *   2. `message.usage.provider` — on older Pi builds, a tagged `source:
 *      "mirror"` fallback for nonzero mapped cache counters when core's
 *      provider-owned metadata is absent. Newer core builds already expose
 *      provider-reported counters and raw usage here; those values are kept
 *      intact, including reported zero and unknown fields. The fallback never
 *      fills an absent/ambiguous counter with zero.
 *   3. `message.credential` — a non-reversible fingerprint of the key or token
 *      that paid for the request, so a per-credential cost model can attribute.
 *      Never the key, never a usable prefix: sha256, first 8 hex characters.
 *
 * WHERE IT ATTACHES, AND WHY THAT WORKS. `message_end` fires BEFORE pi persists
 * the message (`_handleAgentEvent` emits to extensions, then calls
 * `SessionManager.appendMessage(event.message)`), and pi's own source comment
 * says mutating that object in place "keeps agent state, later turn/agent events,
 * listeners, and the eventual SessionManager.appendMessage persist in sync". The
 * persist path applies no schema validation, so extra properties survive to the
 * session JSONL. `appendEntry` would NOT do: it writes a sibling entry, which is
 * a new store by another name and re-creates the join problem the message id
 * already solves.
 *
 * KNOWN LIMITS, all measured against pi 0.87.0 — do not read more into these
 * fields than they carry:
 *
 *   - Only 2xx responses reach the hook. OpenAI-shaped calls re-throw before
 *     `onResponse`, so an intermediate 429 and its `retry-after` are invisible;
 *     a wall-hit that eventually succeeds leaves no trace at all.
 *   - On the routes in use (kilo, deepseek, OpenRouter) the servers returned
 *     NONE of the allowlisted rate-limit or request-id headers on live 200s, so
 *     expect `headers` to be empty and treat the field as diagnostic.
 *   - `captured: false` is written when no response was observed for the message
 *     (an aborted turn, or a message pi produced without a wire request). That
 *     flag exists because "not captured" and "no headers" are different facts
 *     and an empty object cannot express the difference.
 *   - The credential fingerprint hashes whatever the auth layer holds. For OAuth
 *     providers that is an ACCESS TOKEN that rotates on refresh, so the
 *     fingerprint identifies a token session, not an account — exactly the
 *     distinction §3.4 of the contract is about. `source` is carried alongside
 *     to keep that legible.
 *
 * SETTINGS, read once at load from the agent's settings.json (the same file the
 * product settings overlay renders), so nothing here is edited to tune it:
 *
 *   "usageCapture": {
 *     "enabled": true,                    // false disables the extension entirely
 *     "providerUsageMirror": true,        // usage.provider
 *     "credentialFingerprint": true,      // message.credential
 *     "headerAllowlist": ["retry-after", …]   // replaces the default list
 *   }
 *
 * Read once at load: a change lands on the next launch or `/reload`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Headers worth keeping: quota and rate-limit windows, retry signalling, and
 * request correlation. Deliberately not a dump — a full header set is a privacy
 * and size problem for a marginal analytic gain.
 */
export const DEFAULT_HEADER_ALLOWLIST = [
  "retry-after",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "x-request-id",
  "request-id",
  "x-amzn-requestid",
  "x-goog-request-id",
  "x-openrouter-request-id",
  "x-session-id",
];

/**
 * Names that could carry a secret. Checked on the way in AND out of the record,
 * because an allowlist is a promise about names and a name is not a guarantee:
 * a provider that echoes a credential under an allowlisted name must not have it
 * persisted.
 *
 * The rate-limit exception is load-bearing and was found by
 * tests/usage-capture.test.sh: quota counters are literally named
 * `x-ratelimit-remaining-tokens`, so any pattern that keys on "token" redacts
 * exactly the headers this extension exists to keep. A quota counter is
 * structurally not a credential, so those names skip the pattern; everything
 * else has to survive it.
 */
const RATE_LIMIT_COUNTER = /^x-ratelimit-/;
const SECRET_NAME = /(authorization|cookie|api[-_]?key|secret|credential|token|bearer)/i;

export type UsageAuditSinkMode = "no-session" | "always" | "off";

export interface UsageCaptureSettings {
  enabled: boolean;
  providerUsageMirror: boolean;
  credentialFingerprint: boolean;
  headerAllowlist: string[];
  auditSink: UsageAuditSinkMode;
  auditDir?: string;
}

/** The response headers waiting to be attached to the message being persisted. */
export interface PendingResponse {
  status: number;
  headers: Record<string, string>;
}

/**
 * The subset of an assistant message this extension extends. Structural rather
 * than importing pi's `AssistantMessage`, because these fields are deliberately
 * outside it: they are additions to the persisted JSON, not part of pi's model.
 */
export interface CapturedMessage {
  role?: string;
  provider?: string;
  model?: string;
  api?: string;
  timestamp?: number;
  responseId?: string;
  stopReason?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    cost?: { total?: number };
    provider?: unknown;
  };
  providerResponse?: unknown;
  credential?: unknown;
}

/** Strictly content-free per-turn JSONL audit record (`llm-usage-v1`). */
export interface UsageAuditRecordV1 {
  schema: "llm-usage-v1";
  at_ms: number;
  duration_ms: number | null;
  producer: "matt-pi";
  role: "assistant";
  session_id: string | null;
  parent_session_id: string | null;
  workspace: string | null;
  provider: string | null;
  model: string | null;
  api: string | null;
  request_id: string | null;
  response_id: string | null;
  http_status: number | null;
  outcome: "ok" | "error" | "aborted" | "length";
  usage: {
    input: number;
    output: number;
    cache_read: number;
    cache_write: number;
    total_tokens: number;
    cost_total: number | null;
  };
  credential?: unknown;
}

const REQUEST_ID_HEADER_PRIORITY = [
  "x-request-id",
  "request-id",
  "x-amzn-requestid",
  "x-goog-request-id",
  "x-openrouter-request-id",
] as const;

export function readCaptureSettings(): UsageCaptureSettings {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    // No settings.json yet (early or print runs), or unreadable/!json: defaults.
  }
  const raw = settings.usageCapture;
  const configured = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const allowlist = Array.isArray(configured.headerAllowlist)
    ? configured.headerAllowlist
        .filter((name): name is string => typeof name === "string")
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name.length > 0)
    : undefined;
  const auditSink: UsageAuditSinkMode =
    configured.auditSink === "always" || configured.auditSink === "off" || configured.auditSink === "no-session"
      ? configured.auditSink
      : "no-session";
  const auditDir = typeof configured.auditDir === "string" && configured.auditDir.trim()
    ? configured.auditDir.trim()
    : undefined;
  return {
    enabled: configured.enabled !== false,
    providerUsageMirror: configured.providerUsageMirror !== false,
    credentialFingerprint: configured.credentialFingerprint !== false,
    headerAllowlist: allowlist && allowlist.length > 0 ? allowlist : DEFAULT_HEADER_ALLOWLIST,
    auditSink,
    ...(auditDir ? { auditDir } : {}),
  };
}

/** Whether a header name may be stored, by allowlist and by secret pattern. */
export function isStorableHeader(name: string, allowlist: readonly string[]): boolean {
  const lower = name.toLowerCase();
  if (!allowlist.some((allowed) => allowed.toLowerCase() === lower)) return false;
  if (RATE_LIMIT_COUNTER.test(lower)) return true;
  return !SECRET_NAME.test(lower);
}

/** The allowlisted, redacted subset of a response's headers. */
export function pickCapturedHeaders(
  headers: Record<string, string>,
  allowlist: readonly string[] = DEFAULT_HEADER_ALLOWLIST,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isStorableHeader(name, allowlist)) kept[name.toLowerCase()] = value;
  }
  return kept;
}

/**
 * A non-reversible fingerprint of a credential: sha256, first 8 hex characters.
 * Short enough to group records by, useless for recovering the key. Empty string
 * means "there was no key material to fingerprint", which is not the same fact
 * as a fingerprint, so callers omit the field instead of writing this.
 */
export function credentialFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 8);
}

/**
 * Attach the response headers, always writing the object so the field's presence
 * says "this build captures headers" and `captured` says whether it saw one.
 */
export function attachProviderResponse(message: CapturedMessage, pending: PendingResponse | null): void {
  const existing = message.providerResponse as { captured?: boolean } | undefined;
  if (!pending && existing?.captured) return;
  message.providerResponse = pending
    ? { captured: true, status: pending.status, headers: pending.headers }
    : { captured: false, headers: {} };
}

/**
 * Mirror only nonzero normalized cache counters from the OpenAI-compatible API
 * when provider-owned metadata is unavailable. Other adapters may clamp or
 * estimate their normalized split, so they are not valid mirror sources. Older
 * Pi builds may expose only normalized fields; a zero there cannot distinguish
 * an explicit provider zero from a defaulted unknown. Newer builds supply
 * `usage.provider`, which this extension must not replace.
 */
export function attachProviderUsageMirror(message: CapturedMessage): void {
  const usage = message.usage;
  if (!usage || usage.provider !== undefined || message.api !== "openai-completions") return;

  const mirror: { source: "mirror"; cachedTokens?: number; cacheWriteTokens?: number } = { source: "mirror" };
  if (typeof usage.cacheRead === "number" && usage.cacheRead > 0) mirror.cachedTokens = usage.cacheRead;
  if (typeof usage.cacheWrite === "number" && usage.cacheWrite > 0) mirror.cacheWriteTokens = usage.cacheWrite;
  if (mirror.cachedTokens !== undefined || mirror.cacheWriteTokens !== undefined) usage.provider = mirror;
}

/** Attach the credential fingerprint for the provider that served the request. */
export async function attachCredential(
  message: CapturedMessage,
  ctx: ExtensionContext,
): Promise<void> {
  const provider = message.provider;
  if (!provider) return;
  let apiKey: string | undefined;
  let source: string | undefined;
  try {
    const resolved = await ctx.modelRegistry.getProviderAuth(provider);
    apiKey = resolved?.auth?.apiKey;
    source = resolved?.source;
  } catch {
    // An unresolvable credential is not worth failing a persisted message over.
    return;
  }
  if (!apiKey) return;
  message.credential = {
    provider,
    fingerprint: credentialFingerprint(apiKey),
    algo: "sha256:8",
    ...(source ? { source } : {}),
  };
}

/**
 * The whole capture for one message, in the order the fields belong to: what the
 * wire said, what pi made of the usage, and who paid. Exported so a test can
 * drive it without a pi runtime.
 */
export async function captureMessage(
  message: CapturedMessage,
  pending: PendingResponse | null,
  ctx: ExtensionContext,
  settings: UsageCaptureSettings,
): Promise<void> {
  attachProviderResponse(message, pending);
  if (settings.providerUsageMirror) attachProviderUsageMirror(message);
  if (settings.credentialFingerprint) await attachCredential(message, ctx);
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function mapAuditOutcome(stopReason: unknown): UsageAuditRecordV1["outcome"] {
  if (stopReason === "error") return "error";
  if (stopReason === "aborted") return "aborted";
  if (stopReason === "length") return "length";
  return "ok";
}

/**
 * Build a strictly content-free `llm-usage-v1` audit record from a captured
 * assistant message. Never includes prompt text, response text, tool arguments,
 * or raw auth headers.
 */
export function buildUsageAuditRecord(
  message: CapturedMessage,
  ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
  durationMs: number | null = null,
): UsageAuditRecordV1 {
  const atMs = typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    ? message.timestamp
    : Date.now();
  const providerResponse = message.providerResponse as
    | { captured?: boolean; status?: number; headers?: Record<string, string> }
    | undefined;
  const headers = providerResponse?.headers ?? {};
  let requestId: string | null = null;
  for (const name of REQUEST_ID_HEADER_PRIORITY) {
    const val = headers[name];
    if (typeof val === "string" && val.trim()) {
      requestId = val.trim();
      break;
    }
  }
  const responseId = typeof message.responseId === "string" && message.responseId.trim()
    ? message.responseId.trim()
    : null;
  if (!requestId && responseId) requestId = responseId;

  const sessionManager = ctx.sessionManager as
    | { getSessionId?: () => string; getHeader?: () => { parentSession?: string } | null }
    | undefined;
  const sessionId = sessionManager?.getSessionId?.() || null;
  const parentSessionId = sessionManager?.getHeader?.()?.parentSession || null;
  const usage = message.usage;
  const costTotal = typeof usage?.cost?.total === "number" && Number.isFinite(usage.cost.total)
    ? usage.cost.total
    : null;

  return {
    schema: "llm-usage-v1",
    at_ms: atMs,
    duration_ms: typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
      ? Math.round(durationMs)
      : null,
    producer: "matt-pi",
    role: "assistant",
    session_id: sessionId,
    parent_session_id: parentSessionId,
    workspace: typeof ctx.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : null,
    provider: typeof message.provider === "string" && message.provider ? message.provider : null,
    model: typeof message.model === "string" && message.model ? message.model : null,
    api: typeof message.api === "string" && message.api ? message.api : null,
    request_id: requestId,
    response_id: responseId,
    http_status: typeof providerResponse?.status === "number" && Number.isFinite(providerResponse.status)
      ? providerResponse.status
      : null,
    outcome: mapAuditOutcome(message.stopReason),
    usage: {
      input: finiteNumber(usage?.input),
      output: finiteNumber(usage?.output),
      cache_read: finiteNumber(usage?.cacheRead),
      cache_write: finiteNumber(usage?.cacheWrite),
      total_tokens: finiteNumber(usage?.totalTokens),
      cost_total: costTotal,
    },
    ...(message.credential ? { credential: message.credential } : {}),
  };
}

/** Resolve the daily append-only audit JSONL path under `<agentDir>/usage-audit/`. */
export function resolveUsageAuditPath(atMs: number, auditDir?: string): string {
  const dir = auditDir || process.env.PI_USAGE_AUDIT_DIR?.trim() || join(getAgentDir(), "usage-audit");
  const dateStr = new Date(atMs).toISOString().slice(0, 10);
  return join(dir, `${dateStr}.jsonl`);
}

/**
 * Append and flush a single content-free `llm-usage-v1` JSONL line to disk.
 * Never throws so an unwritable audit directory cannot break a model turn.
 */
export async function appendUsageAuditRecord(record: UsageAuditRecordV1, auditDir?: string): Promise<string | null> {
  try {
    const filePath = resolveUsageAuditPath(record.at_ms, auditDir);
    await mkdir(join(filePath, ".."), { recursive: true, mode: 0o700 });
    await appendFile(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    return filePath;
  } catch {
    return null;
  }
}

export default function usageCapture(pi: ExtensionAPI): void {
  const settings = readCaptureSettings();
  if (!settings.enabled) return;

  // One in-flight request at a time is the assumption pi's API forces: the hook
  // carries no message id, so correlation is "the response since the last turn
  // boundary". Clearing at turn start is what keeps a successful request's
  // headers from being attributed to a later failure.
  let pending: PendingResponse | null = null;
  let turnStartedAtMs: number | null = null;

  pi.on("turn_start", () => {
    pending = null;
    turnStartedAtMs = Date.now();
  });

  pi.on("after_provider_response", (event, ctx) => {
    // Cache warming and compaction run while the session is idle; their headers
    // belong to no message this turn will persist.
    if (ctx.isIdle()) return;
    pending = { status: event.status, headers: pickCapturedHeaders(event.headers, settings.headerAllowlist) };
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message as unknown as CapturedMessage;
    if (message?.role !== "assistant") return;
    const durationMs = turnStartedAtMs !== null ? Date.now() - turnStartedAtMs : null;
    await captureMessage(message, pending, ctx, settings);
    pending = null;
    turnStartedAtMs = null;

    if (settings.auditSink === "off") return;
    const hasSessionFile = Boolean(ctx.sessionManager?.getSessionFile?.());
    if (settings.auditSink === "always" || !hasSessionFile) {
      const record = buildUsageAuditRecord(message, ctx, durationMs);
      await appendUsageAuditRecord(record, settings.auditDir);
    }
  });
}
