/**
 * quota-resume — turn a provider quota failure into an armed wait, show it, and resume.
 *
 * THE FAILURE. On 2026-10-16 a Meta seat returned `429` with the reset instant in its own
 * body. pi retried it, then a continuation prod re-fired the same doomed turn, and
 * the transcript filled with identical `429`s for as long as the window lasted. The provider
 * said exactly when it would return; nothing listened.
 *
 * THE SHAPE. A per-provider PARSER turns one failed
 * `AssistantMessage` into a provider-agnostic signal (`resets_at` epoch seconds first — the trap is
 * that these are SECONDS — then the readable RFC 3339 instant, then per-provider fallbacks, then
 * nothing). A block STATE MACHINE arms a single wait, persists one `quota-block-v1` entry per
 * transition, and delivers one continuation at expiry. A one-second TICK republishes a footer
 * status and an above-editor widget. A `Symbol.for` ORACLE tells any prod driver and the settle
 * bell that a resume is armed, so neither prods while the block holds.
 *
 * TWO CLASSES. TEMPORAL: the provider named a reset instant, so
 * the wait counts a countdown down to it, capped at `QUOTA_CAP_MS`, and checks in once. ACTION-
 * REQUIRED: no reset exists — the remedy is a human (adding credit) or slower pacing, as in
 * OpenRouter's admission-control `429` — so the wait shows an attention state and re-probes at a
 * short bounded interval instead of counting down to a reset that will not arrive. A top-up is
 * noticed by the next successful probe, never by waiting out the cap.
 *
 * WHAT IT IS NOT. Not a scheduler beyond this one window; not a retry-policy change (pi's three
 * retries still run, taking ~14 s before the wait arms).
 * v1 parses the body only — response headers (`retry-after`) do not reach an extension today, so a
 * provider whose reset lives only in a header and not in the body is action-required, not capped.
 *
 * THE QUEUE. Messages the owner queues while a block holds
 * (`/quota queue <text>`) persist per workspace under the agent home and deliver in order,
 * exactly once, at the resume moment — a temporal reset wake, or the first successful turn after
 * an action probe — or at the next session start in that workspace when the session closed first.
 *
 * WHAT RESUMES is a fresh continuation, not a replayed call: the provider errored before
 * returning a tool call, and pi already omits the failed attempt from model projection, so the
 * resumed turn is an ordinary turn continuing the same conversation. It is delivered through
 * the same wake primitive the whale's prod uses (`pi.sendUserMessage`).
 *
 * UNIT TESTS: tests/extensions/quota-resume.test.mjs.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type SemanticMetricItem, type SemanticNode } from "@earendil-works/pi-coding-agent";

/** The footer status key and the above-editor widget key. pi renders status TEXT only, so the
 *  text carries its own `quota: ` label beside yolo's footer entries. */
export const STATUS_KEY = "quota";
/** The durable session entry, one per state transition. */
export const BLOCK_ENTRY_TYPE = "quota-block-v1";
/** The cross-session append-only mirror under `getAgentDir()`. */
export const AUDIT_FILE = "quota-resume.jsonl";

/**
 * The prod driver's / settle bell's question: "is a resume armed?" A session with an armed
 * quota resume WILL wake itself, so neither a prod driver nor the bell rings.
 * It travels on a `Symbol.for` global because the extensions load into isolated module
 * registries (the same handshake turn-bell already reads).
 */
export const QUOTA_RESUME_ARMED_KEY = Symbol.for("pi.quota-resume.blocked.v1");

/** The parser's answer for one failed turn: an absolute reset, a relative wait, or nothing. */
export type SignalSource = "diagnostics" | "body" | "none";

/**
 * The two block CLASSES. **TEMPORAL** — the provider named a
 * reset instant, so wait a countdown down to it (capped). **ACTION-REQUIRED** — no reset exists;
 * the remedy is a human (adding credit) or slower pacing, so wait in short bounded re-probes.
 */
export type QuotaBlockClass = "temporal" | "action" | "network";
export interface QuotaSignal {
  /** An explicit reset epoch, or wording naming a usage/subscription window. */
  quotaShaped: boolean;
  /** A transient upstream/gateway/DNS/transport outage (e.g. wire-bridge 502, dial tcp lookup). */
  networkShaped: boolean;
  provider: string;
  model: string;
  /** Absolute reset instant in MILLISECONDS (epoch units are converted at this boundary). */
  resetAtMs?: number;
  /** A relative wait in MILLISECONDS from a `retry_after`-style field, when that is all there is. */
  retryAfterMs?: number;
  source: SignalSource;
  /** The provider's own message, truncated — what makes a misparse diagnosable later. */
  evidence: string;
}

/** An armed wait as the state machine persists it. */
export interface QuotaBlockState {
  version: 1;
  provider: string;
  model: string;
  /** The parsed reset instant, when one was read. Absent on the action-required branch. */
  resetAt?: number;
  /** `reset` when the wait reaches a parsed instant; `cap` when it is the cap or clamped to it;
   *  `action` for an action-required re-probe; `network` for a transient upstream/DNS outage. */
  branch: "reset" | "cap" | "action" | "network";
  /** The class this wait belongs to. */
  blockClass: QuotaBlockClass;
  /** The armed wait from `at`. */
  waitMs: number;
  /** The absolute instant the timer fires: `at + waitMs` (or the persisted original). */
  armedUntil: number;
  at: number;
  /** Failed action re-probes so far; drives the backoff. Always 0 for a temporal wait. */
  attempt: number;
  signalSource: SignalSource;
  evidence: string;
  state: "blocked" | "resuming" | "cleared";
}

/** One audit line. */
export interface QuotaAuditRecord {
  at: number;
  event: "armed" | "check-in" | "cleared";
  provider: string;
  model: string;
  blockClass: QuotaBlockClass;
  branch: "reset" | "cap" | "action" | "network";
  resetAt: number | null;
  waitMs: number;
  armedUntil: number;
  source: SignalSource;
  state: QuotaBlockState["state"];
}

/** The wait policy. Constants, not configuration, in v1. */
export const QUOTA_MIN_WAIT_MS = 60_000;
export const QUOTA_MARGIN_MS = 30_000;
export const QUOTA_JITTER = 0.05;
export const QUOTA_CAP_MS = 3_600_000;
/**
 * The action-required re-probe: a short cadence that doubles on
 * each failed probe up to a ceiling, so a human's top-up is noticed within minutes — never by
 * waiting out the one-hour cap. The ceiling bounds the probe turns an action block spends.
 */
export const QUOTA_PROBE_INTERVAL_MS = 120_000;
export const QUOTA_PROBE_CEILING_MS = 900_000;
/**
 * Transient upstream/gateway/DNS outage auto-resume: starts at 20s (past Pi's ~14s built-in
 * 3-retry burst), doubles up to 5m, and stops cleanly after 6 attempts (~15 min coverage) so a
 * genuinely offline host alerts the user instead of looping forever.
 */
export const NETWORK_RETRY_BASE_MS = 20_000;
export const NETWORK_RETRY_CEILING_MS = 300_000;
export const NETWORK_MAX_ATTEMPTS = 6;

const EVIDENCE_LIMIT = 200;
const TICK_MS = 1_000;

/**
 * The continuation the wait delivers at expiry: an ordinary turn continuing the same conversation. The old work-control driver
 * that used the longer wording was deleted on 2026-11-11, so this is the plain equivalent.
 */
export const QUOTA_RESUME_MESSAGE =
  "The provider's quota window has reset. Continue the work that was interrupted — check what is still owed and take the next real action. Do not ask for confirmation unless a genuine decision is required.";

/**
 * The continuation an action-required re-probe delivers. Unlike
 * the temporal resume, no reset has happened: this turn is itself the probe that discovers whether
 * the credits or the pacing have recovered, and it must not claim a window reopened.
 */
export const QUOTA_PROBE_MESSAGE =
  "The provider was refusing for a lack of credits or too much request rate. This is a probe for whether it will answer now — continue the work that was interrupted and take the next real action. If the same refusal returns, nothing has changed and the wait continues.";

export const NETWORK_RESUME_MESSAGE =
  "The upstream API was temporarily unreachable (network/gateway error). Continue the work that was interrupted — check what is still owed and take the next real action. Do not ask for confirmation unless a genuine decision is required.";

/** Quota-shaped wording — an explicit window, not a throttle. `usage_limit_reached` and
 *  `ServiceQuotaExceededException` are the provider codes for the same thing. */
const QUOTA_WORDS =
  /quota|usage[\s_-]?window|usage[\s_-]?limit|insufficient_quota|subscription|billing|credit|usage_limit_reached|servicequotaexceeded/;
/** Transient upstream/gateway/DNS/transport reachability failures (not 429/529 overloads). */
const NETWORK_WORDS =
  /wire-bridge:[^\n]*could not be reached|dial tcp|server misbehaving|no such host|econnrefused|econnreset|etimedout|enotfound|eai_again|socket hang up|fetch failed|tls handshake timeout|\b50[234]\b|bad gateway|service unavailable|gateway timeout/;
/** Transient siblings that must NOT block: an overload is a blip, not an exhausted window. */
const OVERLOAD_WORDS = /overload|too[\s_-]?many[\s_-]?requests/;
const EPOCH_KEYS = ["resets_at", "resetsAt", "reset_at", "resetAt", "X-RateLimit-Reset", "x-ratelimit-reset"] as const;
const RELATIVE_KEYS: ReadonlyArray<readonly [string, number]> = [
  ["retry_after_ms", 1],
  ["retryAfterMs", 1],
  ["retry_after_seconds", 1_000],
  ["retryAfterSeconds", 1_000],
  ["retry_after", 1_000],
  ["retry-after", 1_000],
  // The observed OpenRouter admission-control body carries its headers INSIDE the JSON
  // (`metadata.headers`, key `Retry-After`), so "the headers are lost" is narrower than assumed.
  ["Retry-After", 1_000],
];
const ISO_INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;

/** Epoch units are a trap: both `resets_at` fields we have seen are seconds. Reject garbage. */
function normalizeEpoch(value: unknown): number | undefined {
  const numeric =
    typeof value === "number" ? value :
    typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const ms = numeric < 1e11 ? numeric * 1_000 : numeric;
  const year = new Date(ms).getUTCFullYear();
  if (year < 2000 || year > 2200) return undefined;
  return ms;
}

/** The first `{…}` substring as JSON, or undefined when the text carries none. */
function parseEmbeddedJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/** Depth-first walk over a parsed body, honoring the object keys we know. */
function findEpoch(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEpoch(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of EPOCH_KEYS) {
    const normalized = normalizeEpoch(record[key]);
    if (normalized !== undefined) return normalized;
  }
  for (const item of Object.values(record)) {
    const found = findEpoch(item);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The first relative-wait field as milliseconds, scaling seconds fields. */
function findRelative(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRelative(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const [key, unit] of RELATIVE_KEYS) {
    const raw = record[key];
    const numeric = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (Number.isFinite(numeric) && numeric > 0) return numeric * unit;
  }
  for (const item of Object.values(record)) {
    const found = findRelative(item);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The RFC 3339 instant a reset or retry is named at, tied to reset/retry wording. */
const RESET_CUE_ISO = new RegExp(
  `(?:resets?|retry(?:\\s+(?:after|at))?|try\\s+again(?:\\s+(?:after|at))?|reset_at|resets_at)[^\\n]{0,60}?(${ISO_INSTANT.source})`,
  "i",
);

function findIsoInstant(text: string): number | undefined {
  const match = RESET_CUE_ISO.exec(text);
  if (!match?.[1]) return undefined;
  const ms = Date.parse(match[1]);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The failed turn as this extension reads it — a structural subset of `AssistantMessage`. */
export interface FailureMessage {
  role?: string;
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  diagnostics?: ReadonlyArray<{ type?: string; details?: Record<string, unknown> }>;
}

interface Candidate {
  text: string;
  source: SignalSource;
}

/**
 * The parser: one failed turn to one reset signal, never inventing a reset it did not read.
 * Machine-readable epoch first (diagnostics before the error message), then the readable
 * instant, then per-provider fallbacks, then nothing. A transient throttle is not a block.
 */
export function parseQuotaSignal(message: FailureMessage | undefined): QuotaSignal {
  const provider = typeof message?.provider === "string" ? message.provider : "";
  const model = typeof message?.model === "string" ? message.model : "";
  const errorMessage = typeof message?.errorMessage === "string" ? message.errorMessage : "";
  const candidates: Candidate[] = [];
  for (const diagnostic of message?.diagnostics ?? []) {
    const body = diagnostic?.details?.body;
    if (body === undefined) continue;
    candidates.push({ text: typeof body === "string" ? body : JSON.stringify(body), source: "diagnostics" });
  }
  if (errorMessage) candidates.push({ text: errorMessage, source: "body" });

  let resetAtMs: number | undefined;
  let retryAfterMs: number | undefined;
  let source: SignalSource = "none";

  // 1. A structured instant, diagnostics before the composed error message.
  for (const candidate of candidates) {
    const parsed = parseEmbeddedJson(candidate.text);
    if (parsed === undefined) continue;
    const epoch = findEpoch(parsed);
    if (epoch !== undefined) {
      resetAtMs = epoch;
      source = candidate.source;
      break;
    }
    const relative = findRelative(parsed);
    if (relative !== undefined) {
      retryAfterMs = relative;
      source = candidate.source;
      break;
    }
  }

  // 2. A readable RFC 3339 reset in the text.
  const allText = candidates.map((candidate) => candidate.text).join("\n");
  if (resetAtMs === undefined && retryAfterMs === undefined && allText) {
    const iso = findIsoInstant(allText);
    if (iso !== undefined) {
      resetAtMs = iso;
      source = "body";
    }
  }

  // 3. Quota-shaped, or not a block. An explicit reset epoch is always quota-shaped; otherwise it
  //    takes wording naming a window, and a bare throttle/overload is left to the retry policy.
  //    A relative retry-after alone does not make a failure quota-shaped — it only refines the
  //    wait once a window is already named.
  const lower = allText.toLowerCase();
  const overloaded = OVERLOAD_WORDS.test(lower);
  const quotaShaped = resetAtMs !== undefined || (!overloaded && QUOTA_WORDS.test(lower));
  const networkShaped = !quotaShaped && !overloaded && NETWORK_WORDS.test(lower);

  const evidence = (errorMessage || candidates[0]?.text || "").slice(0, EVIDENCE_LIMIT);
  return { quotaShaped, networkShaped, provider, model, resetAtMs, retryAfterMs, source, evidence };
}

export interface QuotaPlan {
  blockClass: QuotaBlockClass;
  branch: "reset" | "cap" | "action" | "network";
  resetAtMs?: number;
  waitMs: number;
  armedUntil: number;
}

/** Jitter a wait, then clamp it: an armed wait never falls below the floor or exceeds the cap. */
function clampJittered(base: number, jitter: () => number): number {
  const jittered = Math.round(base * jitter());
  return Math.max(QUOTA_MIN_WAIT_MS, Math.min(QUOTA_CAP_MS, jittered));
}

/** The action-required re-probe wait: `interval × 2^attempt`, jittered, floored at the interval and
 *  ceiled at the ceiling, so a failed top-up is checked again without ever becoming a long wait. */
function probeWaitMs(attempt: number, jitter: () => number): number {
  const base = Math.min(QUOTA_PROBE_CEILING_MS, QUOTA_PROBE_INTERVAL_MS * 2 ** Math.max(0, attempt));
  return Math.max(QUOTA_PROBE_INTERVAL_MS, Math.min(QUOTA_PROBE_CEILING_MS, Math.round(base * jitter())));
}

/** Exponential backoff for transient upstream/network outages: 20s, 40s, 80s, 160s, 300s, 300s. */
function networkWaitMs(attempt: number, jitter: () => number): number {
  const base = Math.min(NETWORK_RETRY_CEILING_MS, NETWORK_RETRY_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.max(NETWORK_RETRY_BASE_MS, Math.min(NETWORK_RETRY_CEILING_MS, Math.round(base * jitter())));
}

/**
 * Arming. A parsed time is TEMPORAL:
 * `wait = clamp(resetAt + margin − now, MIN, CAP)`. No time at all is ACTION-REQUIRED: the short
 * `probeWaitMs(attempt)` re-probe. A transient upstream/DNS outage is NETWORK: bounded backoff up
 * to `NETWORK_MAX_ATTEMPTS`. Returns undefined when the failure is not a block — or retries are
 * exhausted.
 */
export function planQuotaWait(signal: QuotaSignal, now: number, jitter: () => number, attempt = 0): QuotaPlan | undefined {
  if (signal.resetAtMs !== undefined) {
    const raw = signal.resetAtMs + QUOTA_MARGIN_MS - now;
    if (raw <= QUOTA_MIN_WAIT_MS) return undefined;
    const waitMs = clampJittered(raw, jitter);
    return { blockClass: "temporal", branch: raw > QUOTA_CAP_MS ? "cap" : "reset", resetAtMs: signal.resetAtMs, waitMs, armedUntil: now + waitMs };
  }
  if (signal.quotaShaped && signal.retryAfterMs !== undefined) {
    const raw = signal.retryAfterMs + QUOTA_MARGIN_MS;
    if (raw <= QUOTA_MIN_WAIT_MS) return undefined;
    const waitMs = clampJittered(raw, jitter);
    return { blockClass: "temporal", branch: raw > QUOTA_CAP_MS ? "cap" : "reset", resetAtMs: now + signal.retryAfterMs, waitMs, armedUntil: now + waitMs };
  }
  if (signal.quotaShaped) {
    const waitMs = probeWaitMs(attempt, jitter);
    return { blockClass: "action", branch: "action", waitMs, armedUntil: now + waitMs };
  }
  if (signal.networkShaped) {
    if (attempt >= NETWORK_MAX_ATTEMPTS) return undefined;
    const waitMs = networkWaitMs(attempt, jitter);
    return { blockClass: "network", branch: "network", waitMs, armedUntil: now + waitMs };
  }
  return undefined;
}

/** `41m12s`, or `42s` inside the final minute — the same mask `working-stopwatch` uses. */
export function formatCountdown(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m${seconds % 60}s` : `${seconds}s`;
}

/**
 * The durable pending-message queue: messages the owner queues
 * while a block holds, delivered in order, exactly once, at the resume moment.
 *
 * Per WORKSPACE, not per session — a closed session must not take queued words with it. The store
 * is one JSON file beside the kept per-workspace family under the agent home
 * (`~/.pi/agent/work-control/<workspace>/`, where `item-judge.jsonl` already lives): the jail gives
 * each workspace its own durable home, and the workspace here is the session's `cwd`, slugged
 * below. Never `$YOLO_DURABLE_DIR` scratch (retention-managed) and never `/tmp` (wiped).
 *
 * Exactly-once is CLAIM-FIRST (mark-then-deliver): each message is removed from the file BEFORE
 * its `sendUserMessage`, so a crash between claim and send can lose a word but can never deliver
 * one twice. `sendUserMessage` is fire-and-forget into pi's turn pipeline with no ack, so the
 * reverse order would re-deliver after a crash between send and mark — and a duplicated owner
 * message firing a second agentic turn is the worse failure. The file rewrite is atomic
 * (same-directory temp file, then rename), so a crash lands on the old list or the new one.
 */
export const QUOTA_PENDING_FILE = "quota-pending.json";
export const QUOTA_PENDING_VERSION = 1;
/** A queued owner message: FIFO by `queuedAt`, unique by `id`. */
export interface QueuedQuotaMessage {
  id: string;
  text: string;
  queuedAt: number;
}
interface QuotaPendingFile {
  version: 1;
  messages: QueuedQuotaMessage[];
}
/** The on-screen pending summary: how many wait, and how old the oldest is. */
export interface QuotaPendingSummary {
  count: number;
  oldestAt: number;
}

/** A workspace directory as a filesystem-safe slug: its basename plus a hash, so two checkouts
 *  with the same leaf name never share a queue. Empty `cwd` is the `default` workspace. */
export function workspaceSlugForCwd(cwd: string): string {
  const trimmed = cwd.trim() || "default";
  const leaf = trimmed.split("/").filter(Boolean).pop() ?? "default";
  const safe = leaf.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return `${safe}-${hash}`;
}

/** Where this workspace's queue lives: `<agentDir>/work-control/<slug>/quota-pending.json`. */
export function quotaPendingPath(agentDir: string, cwd: string): string {
  return join(agentDir, "work-control", workspaceSlugForCwd(cwd), QUOTA_PENDING_FILE);
}

/** Read the queue: a missing, unreadable or malformed file is an empty queue, never an error. */
export async function loadQuotaPending(path: string): Promise<QueuedQuotaMessage[]> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return [];
    const messages = (parsed as QuotaPendingFile).messages;
    if (!Array.isArray(messages)) return [];
    return messages.filter((message): message is QueuedQuotaMessage =>
      !!message && typeof message === "object"
      && typeof message.id === "string" && message.id.length > 0
      && typeof message.text === "string" && message.text.length > 0
      && typeof message.queuedAt === "number" && Number.isFinite(message.queuedAt));
  } catch {
    return [];
  }
}

/**
 * Write the queue atomically (same-directory temp file, then rename — the
 * crash lands on the old list or the new one); a failure is swallowed — the
 * queue is best-effort, never a turn.
 */
export async function saveQuotaPending(path: string, messages: readonly QueuedQuotaMessage[]): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ version: QUOTA_PENDING_VERSION, messages })}\n`, "utf8");
    await rename(temporary, path);
  } catch {
    // The in-memory list still delivers this session; the file catches up on the next write.
  }
}

/**
 * The queue mutex (lost-update fix). The old synchronous code was UI-thread-atomic; the async
 * conversion left read-modify-write cycles (`await readPending()` then `await save(...)`) that
 * yield between the read and the write, and concurrent saves share one `${path}.${pid}.tmp` —
 * so a `/quota queue` landing during an expiry flush could silently drop a queued word. Every
 * queue mutation (enqueue, flushQueue claims, the `/quota drop` paths) and every audit append
 * runs inside `chainQueue`, a module-level promise chain, so two mutations never interleave.
 * Reads stay outside the chain: a stale read only mis-displays, never loses. Rejections never
 * break the tail: the next mutation still runs.
 */
let queueTail: Promise<void> = Promise.resolve();
function chainQueue<T>(work: () => Promise<T> | T): Promise<T> {
  const run = queueTail.then(work, work);
  queueTail = run.then(() => undefined, () => undefined);
  return run;
}

/** `19:21Z` — UTC hour:minute, the absolute instant beside the countdown. */
export function formatClock(epochMs: number): string {
  const date = new Date(epochMs);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours}:${minutes}Z`;
}

function providerLabel(block: QuotaBlockState): string {
  return block.model || block.provider || "provider";
}

/**
 * Whether the armed block still describes the session's selection. A block belongs to the
 * provider whose quota it counted, so a session moved to another provider — the owner switching
 * from a Muse seat to OpenRouter after the subscription ran out — must not keep painting the Muse
 * countdown. The Muse models ARE the `meta` provider's models (an OpenRouter Muse row is billed by
 * OpenRouter, not by the subscription), so provider identity answers "is this still a Muse
 * selection" without guessing from a model id — which virtual routing makes unreliable. An
 * unobserved selection (`ctx.model` unset) or a block that recorded no provider is not evidence of
 * a switch: it stays visible.
 */
export function blockDescribesSelection(
  block: QuotaBlockState,
  model: { provider?: string } | undefined,
): boolean {
  const selected = model?.provider;
  if (typeof selected !== "string" || selected.length === 0) return true;
  if (!block.provider) return true;
  return block.provider === selected;
}

/**
 * The footer text: `quota: muse-wonder · resumes in 41m12s
 * (19:21Z)`, seconds alone in the final minute, `resuming…` at zero, and `checking at 19:21Z`
 * when only the cap is known — a reset is never fabricated. An action-required block shows
 * `needs attention (credits/rate)` instead: there is no reset to count down to.
 */
export function formatQuotaStatus(block: QuotaBlockState, now: number, pending?: QuotaPendingSummary): string {
  const name = providerLabel(block);
  // The pending suffix rides BESIDE the class wording, never instead of it: a temporal block
  // keeps its countdown and an action block keeps its attention state, with the queue appended.
  const queued = pending && pending.count > 0
    ? ` · ${pending.count} queued (oldest ${formatCountdown(Math.max(0, now - pending.oldestAt))})`
    : "";
  if (block.blockClass === "network") {
    const step = `${Math.min(block.attempt + 1, NETWORK_MAX_ATTEMPTS)}/${NETWORK_MAX_ATTEMPTS}`;
    if (block.state === "resuming") return `network: ${name} · retrying… (${step})${queued}`;
    const remaining = block.armedUntil - now;
    if (remaining <= 0) return `network: ${name} · retrying… (${step})${queued}`;
    return `network: ${name} · retrying in ${formatCountdown(remaining)} (${step})${queued}`;
  }
  if (block.state === "resuming") return `quota: ${name} · resuming…${queued}`;
  if (block.blockClass === "action") return `quota: ${name} · needs attention (credits/rate)${queued}`;
  if (block.branch === "cap") return `quota: ${name} · checking at ${formatClock(block.armedUntil)}${queued}`;
  const target = block.resetAt ?? block.armedUntil;
  const remaining = target - now;
  if (remaining <= 0) return `quota: ${name} · resuming…${queued}`;
  if (remaining < 60_000) return `quota: ${name} · resumes in ${formatCountdown(remaining)}${queued}`;
  return `quota: ${name} · resumes in ${formatCountdown(remaining)} (${formatClock(target)})${queued}`;
}

const QUOTA_BAR_MAX_WIDTH = 24;

function dimMetric(id: string, text: string, priority: number): SemanticMetricItem {
  return { id, label: "", value: text, tone: "dim", priority, spans: [{ text, tone: "dim" }] };
}

function quotaProgressRatio(block: QuotaBlockState, now: number): number {
  const total = Math.max(1, block.waitMs);
  const startedAt = block.armedUntil - block.waitMs;
  return block.branch === "cap" && block.state !== "resuming"
    ? Math.max(0, Math.min(1, (now - startedAt) / total))
    : Math.max(0, Math.min(1, 1 - (block.armedUntil - now) / total));
}

function formatQuotaBar(ratio: number, barWidth: number): string {
  const filled = Math.round(ratio * barWidth);
  return `${"▰".repeat(filled)}${"▱".repeat(barWidth - filled)}`;
}

/**
 * Structured priority-ordered metricsBar for the above-editor quota strip.
 * Narrow panes drop the progress bar (p5), pending queue (p4), clock/step (p3), and
 * provider prefix (p2) before ever slicing the countdown or attention wording (p1).
 */
export function buildQuotaNode(block: QuotaBlockState, now: number, pending?: QuotaPendingSummary): SemanticNode {
  const name = providerLabel(block);
  const items: SemanticMetricItem[] = [];
  if (block.blockClass !== "action") {
    items.push(dimMetric(`${STATUS_KEY}:bar`, formatQuotaBar(quotaProgressRatio(block, now), QUOTA_BAR_MAX_WIDTH), 5));
  }
  if (block.blockClass === "network") {
    const step = `${Math.min(block.attempt + 1, NETWORK_MAX_ATTEMPTS)}/${NETWORK_MAX_ATTEMPTS}`;
    const remaining = block.armedUntil - now;
    const core = block.state === "resuming" || remaining <= 0
      ? "retrying…"
      : `retrying in ${formatCountdown(remaining)}`;
    items.push(dimMetric(STATUS_KEY, `network: ${name}`, 2));
    items.push(dimMetric(`${STATUS_KEY}:state`, core, 1));
    items.push(dimMetric(`${STATUS_KEY}:step`, `(${step})`, 3));
  } else if (block.state === "resuming") {
    items.push(dimMetric(STATUS_KEY, `quota: ${name}`, 2));
    items.push(dimMetric(`${STATUS_KEY}:state`, "resuming…", 1));
  } else if (block.blockClass === "action") {
    items.push(dimMetric(STATUS_KEY, `quota: ${name}`, 2));
    items.push(dimMetric(`${STATUS_KEY}:state`, "needs attention (credits/rate)", 1));
  } else if (block.branch === "cap") {
    items.push(dimMetric(STATUS_KEY, `quota: ${name}`, 2));
    items.push(dimMetric(`${STATUS_KEY}:state`, `checking at ${formatClock(block.armedUntil)}`, 1));
  } else {
    const target = block.resetAt ?? block.armedUntil;
    const remaining = target - now;
    items.push(dimMetric(STATUS_KEY, `quota: ${name}`, 2));
    if (remaining <= 0) {
      items.push(dimMetric(`${STATUS_KEY}:state`, "resuming…", 1));
    } else {
      items.push(dimMetric(`${STATUS_KEY}:state`, `resumes in ${formatCountdown(remaining)}`, 1));
      if (remaining >= 60_000) {
        items.push(dimMetric(`${STATUS_KEY}:clock`, `(${formatClock(target)})`, 3));
      }
    }
  }
  if (pending && pending.count > 0) {
    items.push(dimMetric(
      `${STATUS_KEY}:queued`,
      `${pending.count} queued (oldest ${formatCountdown(Math.max(0, now - pending.oldestAt))})`,
      4,
    ));
  }
  return { kind: "metricsBar", items };
}

/** The above-editor line: a bar for the wait plus the same text. An action-required block has no
 *  known endpoint to fill a bar toward, so it renders the attention text alone. */
export function formatQuotaWidget(block: QuotaBlockState, now: number, width: number, pending?: QuotaPendingSummary): string {
  const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
  const text = formatQuotaStatus(block, now, pending);
  if (text.length > safeWidth) {
    const node = buildQuotaNode(block, now, pending);
    const kept = [...node.items];
    const plainWidth = (list: SemanticMetricItem[]) =>
      list.reduce((sum, item, i) => sum + item.value.length + (i > 0 ? 2 : 0), 0);
    while (kept.length > 1 && plainWidth(kept) > safeWidth) {
      let drop = 0;
      for (let i = 1; i < kept.length; i++) {
        if ((kept[i].priority ?? 1) >= (kept[drop].priority ?? 1)) drop = i;
      }
      kept.splice(drop, 1);
    }
    return kept.map((item) => item.value).join("  ").slice(0, safeWidth);
  }
  if (block.blockClass === "action") return text;
  const barWidth = Math.max(0, Math.min(QUOTA_BAR_MAX_WIDTH, safeWidth - text.length - 2));
  if (barWidth <= 0) return text;
  return `${formatQuotaBar(quotaProgressRatio(block, now), barWidth)} ${text}`;
}

/** The multi-provider session keeps ONE block; a valid prior entry decides what it is. A legacy
 *  entry without `blockClass`/`attempt` (pre-class) is accepted and normalized by `normalizeBlock`. */
function isBlockState(value: unknown): value is QuotaBlockState {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return record.version === 1
    && (record.state === "blocked" || record.state === "resuming" || record.state === "cleared")
    && (record.branch === "reset" || record.branch === "cap" || record.branch === "action" || record.branch === "network")
    && (record.blockClass === undefined || record.blockClass === "temporal" || record.blockClass === "action" || record.blockClass === "network")
    && typeof record.provider === "string"
    && typeof record.waitMs === "number" && Number.isFinite(record.waitMs)
    && typeof record.armedUntil === "number" && Number.isFinite(record.armedUntil)
    && typeof record.at === "number" && Number.isFinite(record.at)
    && (record.attempt === undefined || (typeof record.attempt === "number" && Number.isFinite(record.attempt)));
}

/** A persisted block read back into the current shape; a pre-class entry defaults to temporal. */
function normalizeBlock(state: QuotaBlockState): QuotaBlockState {
  return {
    ...state,
    blockClass: state.blockClass ?? (state.branch === "action" ? "action" : state.branch === "network" ? "network" : "temporal"),
    attempt: typeof state.attempt === "number" && Number.isFinite(state.attempt) ? state.attempt : 0,
  };
}

/**
 * The cross-session mirror; a failure to write must never reach a turn. Chained behind the
 * queue mutex so concurrent transitions append in order instead of interleaving lines.
 */
async function appendAudit(record: QuotaAuditRecord): Promise<void> {
  return chainQueue(async () => {
    try {
      const dir = getAgentDir();
      await mkdir(dir, { recursive: true });
      await appendFile(join(dir, AUDIT_FILE), `${JSON.stringify(record)}\n`);
    } catch {
      // The session entry is the durable record; the JSONL mirror is best-effort.
    }
  });
}

/** The durable queue behind `/quota queue`: file-backed in production, injected in tests. */
export interface QuotaQueueStore {
  load: () => Promise<QueuedQuotaMessage[]> | QueuedQuotaMessage[];
  save: (messages: readonly QueuedQuotaMessage[]) => Promise<void> | void;
}

export interface QuotaResumeDeps {
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (timer: ReturnType<typeof setInterval>) => void;
  jitter: () => number;
  appendAudit: (record: QuotaAuditRecord) => void;
  queueStore: QuotaQueueStore;
}

/**
 * The block state machine and its countdown. One timer per session (single-flight): a second
 * quota failure updates the existing block — a later reset wins — and never stacks a second
 * timer. The process-wide oracle answers "is a resume armed?" for the prod guard and the bell.
 */
export function registerQuotaResume(pi: ExtensionAPI, overrides: Partial<QuotaResumeDeps> = {}): void {
  let block: QuotaBlockState | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  let ui: ExtensionContext["ui"] | undefined;
  let context: ExtensionContext | undefined;
  let generation = 0;
  /** The workspace this session belongs to: the session `cwd`, naming the queue file. */
  let workspaceCwd = "";

  const deps: QuotaResumeDeps = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (timer) => clearTimeout(timer),
    setInterval: (callback, ms) => setInterval(callback, ms),
    clearInterval: (timer) => clearInterval(timer),
    jitter: () => 1 + (Math.random() * 2 - 1) * QUOTA_JITTER,
    appendAudit,
    queueStore: {
      load: () => loadQuotaPending(quotaPendingPath(getAgentDir(), workspaceCwd)),
      save: (messages) => saveQuotaPending(quotaPendingPath(getAgentDir(), workspaceCwd), messages),
    },
    ...overrides,
  };

  /** Remember which workspace's queue this session reads: every handler refreshes it. */
  function trackContext(ctx: { cwd?: unknown }): void {
    if (typeof ctx.cwd === "string") workspaceCwd = ctx.cwd;
  }

  async function readPending(): Promise<QueuedQuotaMessage[]> {
    try {
      return await deps.queueStore.load();
    } catch {
      return [];
    }
  }

  async function pendingSummary(): Promise<QuotaPendingSummary | undefined> {
    const messages = await readPending();
    if (messages.length === 0) return undefined;
    return { count: messages.length, oldestAt: Math.min(...messages.map((message) => message.queuedAt)) };
  }

  /**
   * Enqueue one owner message while a block holds; the caller flushes when unblocked. The
   * read-modify-write runs inside the queue mutex, so a word queued mid-flush appends to the
   * post-flush list instead of resurrecting (or clobbering) the pre-flush one.
   */
  async function enqueue(text: string): Promise<QueuedQuotaMessage> {
    const at = deps.now();
    const message: QueuedQuotaMessage = {
      id: `${at}-${Math.floor(Math.random() * 1_000_000)}`,
      text,
      queuedAt: at,
    };
    try {
      await chainQueue(async () => {
        await deps.queueStore.save([...await readPending(), message]);
      });
    } catch {
      // The queue is best-effort; the message is still returned for the notice.
    }
    return message;
  }

  function sendQueued(message: QueuedQuotaMessage): void {
    // Deliver-as-user-message: queued words re-enter as the owner's own turns, in FIFO order.
    // (A note-to-history intent would need a display-without-turn primitive `sendUserMessage`
    // does not offer — `deliverAs` is only `steer | followUp` — so it stays a named follow-up.)
    try {
      if (context && typeof context.isIdle === "function" && context.isIdle()) {
        pi.sendUserMessage(message.text);
      } else {
        pi.sendUserMessage(message.text, { deliverAs: "followUp" });
      }
    } catch {
      // Already claimed below: never re-delivered (the no-duplicate side of claim-first).
    }
  }

  /**
   * Deliver every pending message in FIFO order, exactly once. The whole flush holds the queue
   * mutex, so a concurrent enqueue (or drop) cannot interleave a claim: each message is CLAIMED
   * (removed from the file by id) BEFORE its send, so a crash between claim and send can lose
   * a word but can never deliver one twice; words queued mid-flush land behind the mutex and
   * wait for the next flush instead of interleaving.
   */
  async function flushQueue(): Promise<void> {
    await chainQueue(async () => {
      for (const message of await readPending()) {
        try {
          await deps.queueStore.save((await readPending()).filter((queued) => queued.id !== message.id));
        } catch {
          // A failed claim still sends below exactly once per flush; the file retries next time.
        }
        sendQueued(message);
      }
    });
  }

  const processedFailures = new WeakSet<object>();

  (globalThis as Record<symbol, unknown>)[QUOTA_RESUME_ARMED_KEY] = () => block !== undefined;

  function clearTimer(): void {
    if (timer !== undefined) deps.clearTimeout(timer);
    timer = undefined;
  }

  function startTick(): void {
    if (tick !== undefined) return;
    tick = deps.setInterval(() => publish(), TICK_MS);
  }

  function stopTick(): void {
    if (tick !== undefined) deps.clearInterval(tick);
    tick = undefined;
  }

  async function publish(): Promise<void> {
    if (!ui) return;
    const gen = generation;
    const pending = await pendingSummary();
    if (!ui || gen !== generation) return;
    const current = block;
    try {
      // The gate sits where the block becomes pixels, so no republish path can leak a stale line:
      // the tick, the restore replay and expiry all come through here, and the live selection is
      // read every time. Hiding is not clearing: the block, its timer and the prod oracle stay.
      if (!current || !blockDescribesSelection(current, context?.model)) {
        ui.setStatus?.(STATUS_KEY, undefined);
        ui.setSemanticSurface?.(STATUS_KEY, "aboveEditor", undefined);
        return;
      }
      ui.setStatus?.(STATUS_KEY, formatQuotaStatus(current, deps.now(), pending));
      if (typeof ui.setSemanticSurface === "function") {
        ui.setSemanticSurface(STATUS_KEY, "aboveEditor", buildQuotaNode(current, deps.now(), pending));
      }
    } catch {
      // A UI hiccup is not worth breaking a turn over.
    }
  }

  function persist(state: QuotaBlockState, event: QuotaAuditRecord["event"]): void {
    try {
      pi.appendEntry(BLOCK_ENTRY_TYPE, state);
    } catch {
      // The append failing is visible as an extension error; the timer must not crash.
    }
    deps.appendAudit({
      at: deps.now(),
      event,
      provider: state.provider,
      model: state.model,
      blockClass: state.blockClass,
      branch: state.branch,
      resetAt: state.resetAt ?? null,
      waitMs: state.waitMs,
      armedUntil: state.armedUntil,
      source: state.signalSource,
      state: state.state,
    });
  }

  async function schedule(): Promise<void> {
    clearTimer();
    const current = block;
    if (!current) return;
    const target = ++generation;
    // The timer callback returns its promise (setTimeout ignores it) so tests
    // can settle the expiry; production never awaits it.
    timer = deps.setTimeout(() => {
      if (target === generation) return expire();
    }, Math.max(0, current.armedUntil - deps.now()));
    startTick();
    await publish();
  }

  function deliverResume(): void {
    const message =
      block?.blockClass === "action"
        ? QUOTA_PROBE_MESSAGE
        : block?.blockClass === "network"
          ? NETWORK_RESUME_MESSAGE
          : QUOTA_RESUME_MESSAGE;
    try {
      if (context && typeof context.isIdle === "function" && context.isIdle()) {
        pi.sendUserMessage(message);
      } else {
        pi.sendUserMessage(message, { deliverAs: "followUp" });
      }
    } catch {
      // A delivery failure must not crash the extension; the block stays visible.
    }
  }

  /** One check-in: the resumed turn a wait runs at expiry, whether reset, cap, or action probe. */
  async function expire(): Promise<void> {
    timer = undefined;
    if (!block) return;
    const resumedClass = block.blockClass;
    block = { ...block, state: "resuming" };
    persist(block, "check-in");
    await publish();
    deliverResume();
    // A temporal expiry IS the reset wake: the window reopened, so queued words go now, in order.
    // An action expiry is only a probe — it claims nothing and may fail again — so its queue waits
    // for the first successful turn instead (the clear path below).
    if (resumedClass === "temporal") await flushQueue();
  }

  async function arm(state: QuotaBlockState): Promise<void> {
    block = state;
    persist(state, "armed");
    await schedule();
  }

  async function clear(): Promise<void> {
    if (!block) return;
    const cleared: QuotaBlockState = { ...block, state: "cleared" };
    persist(cleared, "cleared");
    block = undefined;
    generation++;
    clearTimer();
    stopTick();
    await publish();
    // Unblocked — by success or by the owner's hand — so queued words go now, in order.
    await flushQueue();
  }

  /** A failure anywhere in the turn re-enters the parser; bare throttles never block. */
  async function onFailure(message: FailureMessage | undefined): Promise<void> {
    if (message && typeof message === "object") {
      if (processedFailures.has(message)) return;
      processedFailures.add(message);
    }
    const signal = parseQuotaSignal(message);
    const at = deps.now();
    const previous = block;
    // Only a probe/retry that came back (state `resuming`) advances the backoff; the duplicate
    // messages of one failed turn arrive with the block still armed and must change nothing.
    const probing =
      !!previous &&
      (previous.blockClass === "action" || previous.blockClass === "network") &&
      previous.state === "resuming";
    const attempt = probing && previous ? previous.attempt + 1 : 0;
    const plan = planQuotaWait(signal, at, deps.jitter, attempt);
    if (!plan) {
      if (probing && previous?.blockClass === "network" && signal.networkShaped) {
        await clear();
        ui?.notify?.(
          `Upstream API still unreachable after ${NETWORK_MAX_ATTEMPTS} auto-retries — stopped retrying.`,
          "warning",
        );
      }
      return;
    }
    // A repeat of an armed action/network failure is a no-op; a TEMPORAL reset still wins when it arrives.
    if (previous?.blockClass === plan.blockClass && (plan.blockClass === "action" || plan.blockClass === "network") && !probing) return;
    // Single-flight: while a wait is still armed, a later one wins and an earlier one never
    // shortens it. A block in `resuming` has already spent its timer, so a re-arm is allowed
    // even when the next wait lands on the same instant (the action backoff's ceiling).
    if (previous && previous.state !== "resuming" && previous.armedUntil >= plan.armedUntil) return;
    await arm({
      version: 1,
      blockClass: plan.blockClass,
      provider: signal.provider,
      model: signal.model,
      resetAt: plan.resetAtMs,
      branch: plan.branch,
      waitMs: plan.waitMs,
      armedUntil: plan.armedUntil,
      at,
      attempt,
      signalSource: signal.source,
      evidence: signal.evidence,
      state: "blocked",
    });
  }

  /** A successful turn (any non-error assistant message) ends the block at once. */
  function onSuccess(): Promise<void> {
    if (block) return clear();
    return Promise.resolve();
  }

  /**
   * Restart replay: the load-bearing fact is the absolute instant, never the dead timer. The queue
   * outlives the session (it is per workspace, not per session branch), so a session that closed
   * before the resume delivers here instead: whoever starts NEXT in this workspace — the first
   * session whose `cwd` names the same queue file — drains it, because only an unblocked start
   * flushes and the first flush claims every message.
   */
  async function restore(ctx: ExtensionContext): Promise<void> {
    (globalThis as Record<symbol, unknown>)[QUOTA_RESUME_ARMED_KEY] = () => block !== undefined;
    context = ctx;
    trackContext(ctx);
    ui = ctx.hasUI ? ctx.ui : undefined;
    generation++;
    clearTimer();
    stopTick();
    block = undefined;
    let latest: QuotaBlockState | undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === BLOCK_ENTRY_TYPE && isBlockState(entry.data)) latest = entry.data;
    }
    if (latest && latest.state === "cleared") latest = undefined;
    if (latest) block = normalizeBlock(latest);
    if (block && block.state === "resuming") {
      const resumedClass = block.blockClass;
      await publish();
      deliverResume();
      if (resumedClass === "temporal") await flushQueue();
      return;
    }
    if (block && block.armedUntil <= deps.now()) {
      const resumedClass = block.blockClass;
      block = { ...block, state: "resuming" };
      persist(block, "check-in");
      await publish();
      deliverResume();
      if (resumedClass === "temporal") await flushQueue();
      return;
    }
    if (block) await schedule();
    else {
      await publish();
      // No block is armed in this workspace: anything still queued — a session closed before the
      // resume — belongs to THIS session now, in order, exactly once.
      await flushQueue();
    }
  }

  // Handlers return their promises (never awaited here) so the turn pipeline
  // stays synchronous while every file read/write below runs async.
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("message_end", (event, ctx) => {
    context = ctx;
    trackContext(ctx);
    const message = event.message;
    if (message.role !== "assistant") return undefined;
    if (message.stopReason === "error") return onFailure(message);
    if (message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length") return onSuccess();
    return undefined;
  });
  // Some failures surface only in the finished turn's messages; a duplicate of one already
  // parsed loses the single-flight comparison and changes nothing.
  pi.on("agent_end", (event, ctx) => {
    context = ctx;
    trackContext(ctx);
    const failures: Promise<void>[] = [];
    for (const message of event.messages) {
      if (message.role === "assistant" && message.stopReason === "error") failures.push(onFailure(message));
    }
    return Promise.all(failures).then(() => undefined);
  });
  // A selection change is the one event that can make an armed block describe nothing, and the
  // tick alone would leave the stale line up for up to a second: republish in the same frame.
  pi.on("model_select", (_event, ctx) => {
    context = ctx;
    trackContext(ctx);
    return publish();
  });
  pi.on("session_shutdown", () => {
    generation++;
    block = undefined;
    clearTimer();
    stopTick();
    ui = undefined;
    context = undefined;
    delete (globalThis as Record<symbol, unknown>)[QUOTA_RESUME_ARMED_KEY];
  });
  pi.registerCommand("quota", {
    description: "Quota wait: clear it, or queue a message for the reset (/quota queue <text>)",
    handler: async (args, ctx) => {
      context = ctx;
      trackContext(ctx);
      const text = args.trim();
      const verb = text.split(/\s/, 1)[0]?.toLowerCase() ?? "";
      // `/quota queue <text>`: persist the words now; they go at the resume moment, in order.
      // Queued while blocked they wait; queued while clear they send at once — either way exactly
      // once, because the flush claims each message before its send.
      if (verb === "queue") {
        const body = text.slice("queue".length).trim();
        if (!body) {
          ctx.ui.notify("Usage: /quota queue <message> — queues a message for when the quota resets.", "info");
          return;
        }
        await enqueue(body);
        await publish();
        if (block) {
          ctx.ui.notify(`Queued (${(await readPending()).length} pending) — delivers when the quota resets.`, "info");
          return;
        }
        ctx.ui.notify("No quota wait is armed — sending now.", "info");
        await flushQueue();
        return;
      }
      if (verb === "list" || verb === "pending") {
        const messages = await readPending();
        if (messages.length === 0) {
          ctx.ui.notify("No queued quota messages.", "info");
          return;
        }
        const lines = messages.map((message, index) =>
          `${index + 1}. ${message.text.slice(0, 120)}${message.text.length > 120 ? "…" : ""}`);
        ctx.ui.notify(`Queued quota messages (${messages.length}):\n${lines.join("\n")}`, "info");
        return;
      }
      if (verb === "drop") {
        // Both drops read-modify-write inside the queue mutex, so a word queued (or claimed)
        // beside the drop cannot slip between the read and the save.
        const target = text.slice("drop".length).trim().toLowerCase();
        if (target === "all") {
          let dropped = 0;
          try {
            dropped = await chainQueue(async () => {
              const current = await readPending();
              try { await deps.queueStore.save([]); } catch { /* best-effort */ }
              return current.length;
            });
          } catch { /* best-effort */ }
          await publish();
          ctx.ui.notify(`Dropped ${dropped} queued message${dropped === 1 ? "" : "s"}.`, "info");
          return;
        }
        const index = Number(target);
        if (!Number.isInteger(index) || index < 1) {
          ctx.ui.notify("Usage: /quota drop <number|all> — see /quota list.", "info");
          return;
        }
        let left: number | undefined;
        try {
          left = await chainQueue(async () => {
            const current = await readPending();
            if (index > current.length) return undefined;
            try { await deps.queueStore.save(current.filter((_, at) => at !== index - 1)); } catch { /* best-effort */ }
            return current.length - 1;
          });
        } catch { /* best-effort */ }
        await publish();
        if (left === undefined) {
          ctx.ui.notify("Usage: /quota drop <number|all> — see /quota list.", "info");
          return;
        }
        ctx.ui.notify(`Dropped queued message ${index} (${left} left).`, "info");
        return;
      }
      if (text !== "" && verb !== "clear") {
        ctx.ui.notify("Usage: /quota [clear|queue <message>|list|drop <number|all>].", "info");
        return;
      }
      if (!block) {
        ctx.ui.notify("No provider quota wait is armed.", "info");
        return;
      }
      await clear();
      ctx.ui.notify("Cleared the provider quota wait — resuming.", "info");
    },
  });
}

export default function quotaResume(pi: ExtensionAPI): void {
  registerQuotaResume(pi);
}
