/**
 * or-route — which OpenRouter upstream served each turn, and what that meant
 * for the wait.
 *
 * THE QUESTION. OpenRouter's default routing picks an upstream per request: the
 * price-weighted, uptime-aware load balancer. So the same model id bills and behaves
 * differently turn to turn, and two things a user feels — a swap to a slower
 * host and a cold prefix that has to be prefilled from scratch — are invisible
 * in pi's own footer, which names only the provider `openrouter`.
 *
 * ONE SURFACE. A `/route` command that prints the rolling window: every turn's
 * timestamp, model, upstream, cache ratio, output tokens and cost, plus our own
 * wait (request sent to first byte) when the turn carries tok-stats timing,
 * grouped by upstream with the notable turns (cold, swap, multi-endpoint)
 * called out.
 *
 * NOTHING IS PUBLISHED TO THE FOOTER. An `OR 6h: …` status line used to sit
 * beside `tok-stats`, and rescoring it at every `message_end` meant reading this
 * cache on the turn path — a 43 MB re-parse per turn on a long-lived cache. The
 * The extension registers no status key at all
 * and `message_end` never reads the cache.
 *
 * WHAT IS VERIFIED (measured live against `/api/v1/generation?id=<responseId>`):
 *
 *   - pi persists `responseId` on every assistant message, and the upstream that
 *     served it is `data.provider_name` in the generation lookup.
 *   - `data.provider_responses` is one entry per endpoint tried, so its length
 *     is "how many endpoints were in play".
 *   - `data.native_tokens_cached` is EXACTLY pi's `usage.cacheRead`, so every
 *     cache statistic needs no network at all — pi's record already carries it.
 *
 * WHAT IS DELIBERATELY NOT SHOWN (not understood, so not surfaced):
 *
 *   - `data.tokens_prompt` matches nothing in pi's record and is not
 *     cached+input.
 *   - `data.cache_discount` has an unknown unit (it cannot be dollars).
 *   - `data.latency` / `data.generation_time` are OpenRouter's own figures and
 *     were never joined against a turn whose wait we measured; if they appear at
 *     all they must be labelled as OpenRouter's, never as our wait.
 *
 * PERSISTENCE. The window is over hours and therefore spans sessions, so the
 * provider per generation is kept in a small append-only JSONL cache under the
 * agent dir (`getAgentDir()`). One line per turn: responseId, timestamp, model,
 * provider, endpoint count, and the durable usage figures. A turn the stream
 * named is written complete in one line. A turn it did not (a non-streamed
 * request, or a chunk that never arrived) is written as a usage line with no
 * provider, and the completion line is appended when the lookup succeeds. The
 * reader merges by responseId field-by-field, so a missing provider is a HOLE,
 * never a zero. A
 * truncated or unreadable line is skipped, never fatal, and no credential is
 * ever written to it.
 *
 * A FAILED TURN GETS A LINE TOO. A model call that fails (a 429, a dead
 * upstream) never becomes a turn, so it used to leave nothing to read: the
 * route that produced it, the upstream that refused, and the retry that
 * followed all had to be recovered from the session transcript by hand. pi
 * emits the failure as an assistant message with `stopReason: "error"`, and
 * `message_end` records it as a line of its own: the tag, the HTTP status, the
 * provider's error code, the wait its body stated (`retryAfterSeconds`) and the
 * pool it named as refusing (`limitSource`) — the pair that separates a briefly
 * hot shared pool from an upstream that is broken today, where before only the
 * error string held them — and the measured duration, and NO token or cost key:
 * a zero there would read as a measured empty turn. Its `provider` is null,
 * never the neighbouring turn's upstream: nothing served the request, and a
 * guess is not a fact. The turn that follows a failure inside
 * `RETRY_WINDOW_MS` carries `retryOf` (the failure's id) and `attempt` (the
 * failure's attempt + 1), so a retry is a link in the file rather than an
 * inference from adjacent timestamps.
 *
 * WHAT WAS ASKED FOR AND WHAT CAME BACK ARE DIFFERENT FACTS, and the row keeps
 * both. pi sends a row's `wireId` as the request's `model` and persists the
 * response under that same wire id (`pi-ai`'s `toWireModel`; "providers record
 * every response under that wire id"), so the transcript's `model` is the
 * string the transport carried — and all seven OpenRouter route rows in
 * `personal.toml` declare `wire_id = "…:floor"`, which is exactly why a
 * `:particle-flex` pin and a `:floor` fallback read the same in this cache. The
 * pin is only in the model pi SELECTED (the session's row id), which is what
 * `requestedModel` records, captured at `before_provider_request` — the one
 * moment both the selection and the request are in hand. `responseModel`, the
 * id that came back, is that wire id with the tag stripped, so it is not kept.
 * The three facts a tier comparison needs are therefore `requestedModel` (what
 * was asked for), `model` (what the transport sent) and `provider` (what served).
 *
 * READING IT IS INCREMENTAL AND THE FILE IS BOUNDED. A read parses only the
 * lines appended since the previous one (an unchanged file parses nothing), and
 * the file is compacted in place to its newest lines once it passes 2 MB — on an
 * append that crosses the bound, or on the first read that finds it already past
 * it. So neither the read cost nor the file grows without limit. After a turn
 * ends nothing reads the cache: `/route` and the `session_start` seed are the
 * only readers.
 *
 * THE UPSTREAM COMES OFF THE STREAM. OpenRouter puts the serving upstream on
 * every streaming chunk, and pi hands the raw chunk to extensions as
 * `provider_stream_event`. `chunk.id` is the generation id and pi sets
 * `responseId` from it, so the join to the turn is exact and free: the handler
 * records `chunk.id -> chunk.provider` in a bounded map, and `message_end`
 * consumes it. A turn whose chunk was seen is complete on its first cache line,
 * with no network at all.
 *
 * THE LOOKUP, detached by design, is what remains. `message_end` is synchronous
 * and does not await anything: it appends the usage line, hands the responseId
 * to a queue, and returns. The queue keeps ONE request in flight, retries a
 * failure with backoff, and keeps retrying later after the failure budget
 * rather than recording the failure as a fact. The key comes from
 * `OPENROUTER_API_KEY` in the environment — never on a command line, never
 * logged, never in the cache. The network call is injectable
 * (`createLookupQueue`) so tests never touch the network. It is enqueued only
 * for a turn the stream did not name: the holes already in the cache, and the
 * endpoint count, which only the generation record carries.
 *
 * SETTINGS, read once at load from the agent's settings.json (the same file the
 * product settings overlay renders), so nothing here is edited to tune
 * it:
 *
 *   "orRoute": {
 *     "enabled": true,       // false registers nothing at all
 *     "windowHours": 6,      // the rolling window /route covers
 *     "coldThreshold": 0.10  // a turn colder than this is a COLD turn
 *   }
 *
 * Read once at load: a change lands on the next launch or `/reload`.
 */
import { readFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { appendFile, open, rename, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The above-editor widget key the `/route` report draws under. */
export const REPORT_WIDGET_KEY = "or-route-report";

/** The append-only cache of per-turn provider and usage facts. */
export const CACHE_FILE = "or-route-cache.jsonl";

/**
 * The serving upstream each streamed generation named, keyed by `chunk.id` —
 * which is the generation id pi copies onto `message.responseId`. Module scope
 * because the stream handler and `message_end` are the same instance's, and a
 * reload must not lose a chunk that arrived before it. Bounded: an entry is
 * deleted when its turn consumes it, and the oldest is evicted past the cap, so
 * a session that ends mid-turn leaves at most this many strings behind.
 */
const streamProviders = new Map<string, string>();
const STREAM_PROVIDER_CAP = 256;

/**
 * The model pi selected for the request in flight — the row id, e.g.
 * `…:particle-flex` — captured at `before_provider_request` and consumed by the
 * `message_end` that ends that request. One slot, because the two events bracket
 * one request and pi fires a fresh `before_provider_request` for every retry.
 * Undefined means no request was seen (an extension loaded mid-session, a seeded
 * transcript row), which is a hole rather than a guess.
 */
let selectedModel: string | undefined;

/** Test hook: drop the captured upstreams and the selected model (tests must not leak state). */
export function clearStreamCaptures(): void {
  streamProviders.clear();
  selectedModel = undefined;
}

/** One OpenRouter logo-sized prefix for the report's heading line. */
export const FOOTER_PREFIX = "OR";

export interface OrRouteSettings {
  enabled: boolean;
  windowHours: number;
  coldThreshold: number;
}

/**
 * A turn is COLD when less than this share of its prompt came from cache — i.e.
 * at least 90% had to be prefilled. 0.10 is deliberately not "cacheRead === 0":
 * a turn with a 9% hit still misses the tens of thousands of prefix tokens that
 * make prefill the visible cost.
 */
export const DEFAULT_COLD_THRESHOLD = 0.10;

export const DEFAULT_OR_ROUTE_SETTINGS: OrRouteSettings = {
  enabled: true,
  windowHours: 6,
  coldThreshold: DEFAULT_COLD_THRESHOLD,
};

/** One turn as the cache, the session log, or both describe it. */
export interface TurnRecord {
  /** pi's `responseId`; the join key to the generation lookup. Absent if pi did not record one. */
  responseId?: string;
  /** Epoch ms. pi's `message.timestamp`. */
  ts: number;
  /** The id the transport carried: pi's `message.model`, i.e. the row's `wireId`. */
  model?: string;
  /**
   * The model pi SELECTED for this turn — the row id the caller asked for
   * (`…:particle-flex`, `…:floor`), which is NOT the string on the wire: every
   * route row sends the same `wireId`, so this is the only field that separates
   * a pin from a fallback. Absent when no request was observed (a row seeded from
   * the session log), never guessed.
   */
  requestedModel?: string;
  /**
   * The SERVING UPSTREAM: the stream chunk's `provider`, or the generation
   * lookup's `provider_name` for a turn the stream did not name. Never pi's
   * `message.provider`, which is always `openrouter`.
   */
  provider?: string;
  /** `provider_responses.length`: how many endpoints OpenRouter had in play. */
  endpoints?: number;
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
  /** `usage.cost.total`, as pi computed it — an estimate, per the routing doc. */
  cost?: number;
  /**
   * Our own wait, in ms: tok-stats' `message.tokStats.wait` (request sent to
   * first byte), or for sessions recorded before tok-stats, tok-rate's
   * `message.tokRate.ttftMs` (turn start to first text). Absent when neither
   * was measured.
   */
  waitMs?: number;
  /**
   * The tier that was ASKED FOR: `requestedModel`'s suffix after its last `:`
   * (`particle-flex`, `floor`, `nitro`), falling back to `model`'s when no
   * request was observed. Read off the request rather than the wire id, because
   * the wire id is the same for every route row. Without it a tier comparison
   * has to re-parse the model string.
   */
  tag?: string;
  /** 1-based ordinal of this turn within a retry chain; 1 when nothing failed before it. */
  attempt?: number;
  /** The id of the failed turn this one retried. Absent when nothing failed before it. */
  retryOf?: string;
  /** The HTTP status of a FAILED turn: its presence is what marks the row a failure. */
  status?: number;
  /** The provider's own error `code` for a failed turn, when the body carried one. */
  errorCode?: string;
}

/**
 * One FAILED turn as the cache records it. It carries no token or cost key at
 * all — nothing was consumed, and a zero reads downstream as a measured empty
 * turn.
 */
export interface FailureRecord {
  /** Epoch ms, pi's `message.timestamp`. */
  ts: number;
  /**
   * This record's own id, so a retry can point at it. Synthetic by necessity: a
   * failed turn has no `responseId`, because no generation was served.
   */
  id: string;
  /** The id the transport carried: pi's `message.model` (the row's `wireId`). */
  model?: string;
  /** The model pi SELECTED for the failed attempt; see `TurnRecord.requestedModel`. */
  requestedModel?: string;
  /** The tier that was asked for: `requestedModel`'s suffix, else `model`'s. */
  tag?: string;
  /** Unknown, never inferred: nothing served the request. */
  provider: null;
  /** The HTTP status, or 0 when the transport failed without one. */
  status: number;
  /** OpenRouter's own error `code`, when the response body carried one. */
  errorCode?: string;
  /**
   * The body's `retry_after_seconds`: how long the provider said to wait. It is
   * what separates a briefly hot shared pool from an upstream that is broken
   * today. Absent when the body stated none — never a zero.
   */
  retryAfterSeconds?: number;
  /** The body's `limit_source`, when it named one: WHICH pool refused the request. */
  limitSource?: string;
  /** Request start to failure. */
  durationMs?: number;
  /** 1-based ordinal of this turn within its retry chain. */
  attempt: number;
  /** The id of the failure this turn retried; null at the head of a chain. */
  retryOf: string | null;
}

/** One line of the cache: a served turn, or a failed one. */
export type CacheRow = TurnRecord | FailureRecord;

/** The upstream facts a generation lookup returns. */
export interface GenerationLookup {
  provider: string;
  endpointCount?: number;
}

function readSettingsFile(): Record<string, unknown> {
  // Load-time only, and only this one small file: the gate test pins that
  // `enabled: false` registers nothing, so the default export must know the
  // setting synchronously at load. Every per-turn read below is async.
  try {
    return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    // No settings.json yet (early or print runs), or unreadable/!json: defaults.
    return {};
  }
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Read `orRoute` from the agent's settings.json, defaulting per key. */
export function readOrRouteSettings(
  settingsFile: Record<string, unknown> = readSettingsFile(),
): OrRouteSettings {
  const raw = settingsFile.orRoute;
  const configured = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const threshold = configured.coldThreshold;
  return {
    enabled: configured.enabled !== false,
    windowHours: positiveNumber(configured.windowHours, DEFAULT_OR_ROUTE_SETTINGS.windowHours),
    coldThreshold:
      typeof threshold === "number" && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1
        ? threshold
        : DEFAULT_OR_ROUTE_SETTINGS.coldThreshold,
  };
}

// ---------------------------------------------------------------------------
// Abbreviation: unambiguous, collision-free names for the report.
// ---------------------------------------------------------------------------

function camelWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0);
}

function capitalize(text: string): string {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1);
}

/**
 * The base abbreviation before collision handling: initial letters for a
 * multi-word name (`Together AI` -> `TA`, `DeepInfra` -> `DI`), the first three
 * characters for a single word (`Together` -> `Tog`, `Relace` -> `Rel`).
 */
export function baseAbbreviation(name: string): string {
  const words = camelWords(name);
  if (words.length === 0) return "?";
  if (words.length === 1) return capitalize(words[0].slice(0, 3));
  return capitalize(words.slice(0, 3).map((word) => word[0]).join(""));
}

/** Letters and digits only, lowercased: the string prefixes are cut from. */
function compactName(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

/**
 * Abbreviations for a whole set of provider names, guaranteed distinct. A
 * collision is RESOLVED BY LENGTHENING, not by picking a winner: `Together` and
 * `TogetherAI` both base to `Tog`, so the pair lengthens to `Together` and
 * `Togethe`. Distinct names are never merged, and the returned map is the only
 * place the scheme is applied, so every line of `/route` agrees.
 */
export function providerAbbreviations(names: readonly string[]): Map<string, string> {
  const unique = Array.from(new Set(names.filter((name) => name.length > 0)));
  const result = new Map<string, string>();
  const used = new Set<string>();
  const groups = new Map<string, string[]>();
  for (const name of unique) {
    const base = baseAbbreviation(name);
    const list = groups.get(base) ?? [];
    list.push(name);
    groups.set(base, list);
  }
  for (const [base, group] of groups) {
    const chosen = new Map<string, string>();
    if (group.length === 1) {
      chosen.set(group[0], base);
    } else {
      const compacted = new Map(group.map((name) => [name, compactName(name)]));
      const remaining = new Set(group);
      let length = 3;
      while (remaining.size > 0 && length <= 64) {
        const buckets = new Map<string, string[]>();
        for (const name of remaining) {
          const prefix = (compacted.get(name) ?? "").slice(0, length);
          const bucket = buckets.get(prefix) ?? [];
          bucket.push(name);
          buckets.set(prefix, bucket);
        }
        for (const [prefix, members] of buckets) {
          if (members.length === 1 && prefix.length > 0) {
            chosen.set(members[0], capitalize(prefix));
            remaining.delete(members[0]);
          }
        }
        length++;
      }
      // Identical names (or a pathological prefix): number them so they stay
      // distinct rather than silently collapsing into one.
      let n = 1;
      for (const name of remaining) {
        chosen.set(name, `${capitalize(compacted.get(name) ?? base)}${n}`);
        n++;
      }
    }
    for (const name of group) {
      let abbreviation = chosen.get(name) ?? base;
      const stem = chosen.get(name) ?? base;
      let suffix = 2;
      while (used.has(abbreviation)) {
        abbreviation = `${stem}${suffix}`;
        suffix++;
      }
      used.add(abbreviation);
      result.set(name, abbreviation);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Usage maths. pi's own fields, so a cache statistic never needs the network.
// ---------------------------------------------------------------------------

/** The prompt size: uncached input plus the cache read. */
export function promptTotal(turn: TurnRecord): number {
  return (turn.input ?? 0) + (turn.cacheRead ?? 0);
}

/**
 * The cache hit ratio for one turn: `cacheRead / (input + cacheRead)`. Returns
 * undefined when the prompt size is unknown, so a caller shows "cannot know"
 * rather than a zero that means "no cache".
 */
export function cacheRatio(turn: TurnRecord): number | undefined {
  const prompt = promptTotal(turn);
  if (!(prompt > 0)) return undefined;
  return (turn.cacheRead ?? 0) / prompt;
}

/**
 * A COLD turn: a measured prompt that is less cached than `threshold`. An
 * unmeasured prompt is not cold (it is unknown), and a missing threshold falls
 * back to the default.
 */
export function isCold(turn: TurnRecord, threshold: number = DEFAULT_COLD_THRESHOLD): boolean {
  const ratio = cacheRatio(turn);
  return ratio !== undefined && ratio < threshold;
}

/** The identity a cache line is merged and deduplicated by. */
export function turnId(turn: TurnRecord): string {
  return turn.responseId ?? `${turn.ts}|${turn.model ?? ""}`;
}

function mergeTurnFields(base: TurnRecord, overlay: TurnRecord): TurnRecord {
  const merged: TurnRecord = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

/**
 * Merge records by id, field by field, keeping any field a later record leaves
 * undefined. That is what makes a usage line and its later completion line one
 * turn, and what keeps a retried usage append from erasing a known provider.
 */
export function mergeById(records: readonly TurnRecord[]): TurnRecord[] {
  const byId = new Map<string, TurnRecord>();
  for (const record of records) {
    const id = turnId(record);
    const previous = byId.get(id);
    byId.set(id, previous ? mergeTurnFields(previous, record) : { ...record });
  }
  return Array.from(byId.values());
}

/** The turns inside the rolling window, oldest first. The cutoff is inclusive. */
export function windowTurns(
  records: readonly TurnRecord[],
  now: number,
  windowHours: number,
): TurnRecord[] {
  const cutoff = now - windowHours * 3_600_000;
  // BOTH bounds. A future-dated record is not in the last N hours, and a
  // backwards clock jump would otherwise pull turns into a window they were never
  // part of -- a wrong statistic rather than a missing one, which is the failure
  // this whole feature exists to avoid.
  return records
    .filter((record) => Number.isFinite(record.ts) && record.ts >= cutoff && record.ts <= now)
    .sort((a, b) => a.ts - b.ts);
}

/** First-of-pair swaps: the ids of turns that changed upstream from the previous turn. */
export function swapTurnIds(turns: readonly TurnRecord[]): Set<string> {
  const swaps = new Set<string>();
  let previous: string | undefined;
  for (const turn of turns) {
    if (turn.provider === undefined) {
      // A hole breaks adjacency: we cannot say the turn after it is a swap from
      // a provider we never learned.
      previous = undefined;
      continue;
    }
    if (previous !== undefined && previous !== turn.provider) swaps.add(turnId(turn));
    previous = turn.provider;
  }
  return swaps;
}

/** Count of adjacent pairs served by different upstreams; unknown turns break adjacency. */
export function countSwaps(turns: readonly TurnRecord[]): number {
  return swapTurnIds(turns).size;
}

export interface ProviderCount {
  name: string;
  count: number;
}

export interface RouteSummary {
  /** The turns that were served. Failed turns are counted apart, never here. */
  turns: TurnRecord[];
  /** Turns that failed: no upstream served them, so they are not routing facts. */
  failedCount: number;
  /** Known upstreams, most turns first. */
  providers: ProviderCount[];
  knownCount: number;
  /** Turns whose upstream lookup has not succeeded yet: a hole, not a zero. */
  unknownCount: number;
  swaps: number;
  cache: { read: number; prompt: number; ratio: number | undefined };
  coldTurns: number;
}

/** Aggregate a window. The one place the report's figures come from. */
export function summarize(turns: readonly TurnRecord[], coldThreshold: number): RouteSummary {
  const counts = new Map<string, number>();
  let knownCount = 0;
  let cacheRead = 0;
  let prompt = 0;
  let coldTurns = 0;
  const served = turns.filter((turn) => !isFailure(turn));
  for (const turn of served) {
    if (turn.provider !== undefined && turn.provider.length > 0) {
      counts.set(turn.provider, (counts.get(turn.provider) ?? 0) + 1);
      knownCount++;
    }
    cacheRead += turn.cacheRead ?? 0;
    prompt += promptTotal(turn);
    if (isCold(turn, coldThreshold)) coldTurns++;
  }
  const providers = Array.from(counts, ([name, count]) => ({ name, count })).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
  return {
    turns: served,
    failedCount: turns.length - served.length,
    providers,
    knownCount,
    unknownCount: served.length - knownCount,
    swaps: countSwaps(served),
    cache: { read: cacheRead, prompt, ratio: prompt > 0 ? cacheRead / prompt : undefined },
    coldTurns,
  };
}

/**
 * A record of a FAILED turn. It is not a routing fact — no upstream served it —
 * so the report counts it apart rather than as a turn with an unknown upstream
 * still waiting on a lookup.
 */
export function isFailure(turn: TurnRecord): boolean {
  return turn.status !== undefined;
}

// ---------------------------------------------------------------------------
// Formatting.
// ---------------------------------------------------------------------------

/** Compact counts for the report: 1238 -> "1.2k". */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(Math.round(value));
}

/** A UTC wall-clock time for a report line. UTC so two hosts' reports compare. */
export function formatClock(ts: number): string {
  return new Date(ts).toISOString().slice(11, 19);
}

function percent(ratio: number | undefined): string {
  return ratio === undefined ? "—" : `${Math.round(ratio * 100)}%`;
}

export interface ProviderReport {
  name: string;
  count: number;
  cacheRatio: number | undefined;
  coldTurns: number;
  output: number;
  cost: number;
}

/** Per-upstream figures for the `/route` grouping. */
export function providerReports(turns: readonly TurnRecord[], coldThreshold: number): ProviderReport[] {
  const byProvider = new Map<string, TurnRecord[]>();
  for (const turn of turns) {
    if (turn.provider === undefined) continue;
    const list = byProvider.get(turn.provider) ?? [];
    list.push(turn);
    byProvider.set(turn.provider, list);
  }
  return Array.from(byProvider, ([name, group]) => {
    let cacheRead = 0;
    let prompt = 0;
    let coldTurns = 0;
    let output = 0;
    let cost = 0;
    for (const turn of group) {
      cacheRead += turn.cacheRead ?? 0;
      prompt += promptTotal(turn);
      if (isCold(turn, coldThreshold)) coldTurns++;
      output += turn.output ?? 0;
      cost += turn.cost ?? 0;
    }
    return {
      name,
      count: group.length,
      cacheRatio: prompt > 0 ? cacheRead / prompt : undefined,
      coldTurns,
      output,
      cost,
    };
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The full `/route` report as lines. Grouped by upstream, then the notable turns
 * — cold, swap, or a lookup that saw more than one endpoint — with their
 * figures. The wait is printed only when the turn carried a measured one; an
 * absent one prints `wait —`, never `0`.
 */
export function formatReport(
  summary: RouteSummary,
  windowHours: number,
  coldThreshold: number,
): string[] {
  const lines: string[] = [];
  lines.push(
    `${FOOTER_PREFIX} · last ${windowHours}h · ${summary.turns.length} turn${summary.turns.length === 1 ? "" : "s"}` +
      ` · ${summary.knownCount} with upstream · ${summary.unknownCount} unknown` +
      (summary.failedCount > 0 ? ` · ${summary.failedCount} failed` : ""),
  );
  if (summary.turns.length === 0) {
    lines.push(
      summary.failedCount > 0
        ? "no successful OpenRouter turns in the window"
        : "no OpenRouter turns in the window",
    );
    return lines;
  }
  const abbreviations = providerAbbreviations(summary.providers.map((provider) => provider.name));
  lines.push(`by upstream (swaps ${summary.swaps} · cache ${percent(summary.cache.ratio)} · cold ${summary.coldTurns}):`);
  for (const report of providerReports(summary.turns, coldThreshold)) {
    lines.push(
      `  ${(abbreviations.get(report.name) ?? report.name).padEnd(4)} ${String(report.count).padStart(3)} turns` +
        ` · cache ${percent(report.cacheRatio)} · cold ${report.coldTurns}` +
        ` · out ${formatCount(report.output)} · $${report.cost.toFixed(6)}`,
    );
  }
  const swaps = swapTurnIds(summary.turns);
  const notable = summary.turns.filter(
    (turn) =>
      isCold(turn, coldThreshold) ||
      swaps.has(turnId(turn)) ||
      (turn.endpoints !== undefined && turn.endpoints > 1),
  );
  lines.push("notable turns (cold / swap / multi-endpoint):");
  if (notable.length === 0) {
    lines.push("  none");
  }
  for (const turn of notable) {
    const flags: string[] = [];
    if (isCold(turn, coldThreshold)) flags.push("cold");
    if (swaps.has(turnId(turn))) flags.push("swap");
    if (turn.endpoints !== undefined && turn.endpoints > 1) flags.push(`endpoints${turn.endpoints}`);
    const wait = turn.waitMs !== undefined ? `${(turn.waitMs / 1000).toFixed(1)}s` : "—";
    lines.push(
      `  ${formatClock(turn.ts)}  ${turn.model ?? "?"}  ${turn.provider ?? "(unknown)"}` +
        `  cache ${percent(cacheRatio(turn))}  out ${turn.output ?? "—"}` +
        `  ${turn.cost !== undefined ? `$${turn.cost.toFixed(6)}` : "$—"}  wait ${wait}  [${flags.join(" ")}]`,
    );
  }
  const unresolved = summary.turns.filter((turn) => turn.provider === undefined);
  if (unresolved.length > 0) {
    lines.push("unknown upstream (lookup pending):");
    for (const turn of unresolved) {
      lines.push(
        `  ${formatClock(turn.ts)}  ${turn.model ?? "?"}  ${turn.responseId ?? "(no responseId)"}`,
      );
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Cache: append-only JSONL, one line per turn, tolerant of a bad line.
// ---------------------------------------------------------------------------

export function cacheFilePath(agentDir: string = getAgentDir()): string {
  return join(agentDir, CACHE_FILE);
}

/**
 * Parse one cache line. A truncated or non-conforming line returns undefined so
 * the reader skips it; a turn without a finite timestamp cannot be placed in a
 * time window and is skipped too.
 */
export function parseCacheLine(line: string): TurnRecord | undefined {
  const text = line.trim();
  if (text.length === 0) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.ts !== "number" || !Number.isFinite(record.ts)) return undefined;
  const number = (key: string): number | undefined =>
    typeof record[key] === "number" && Number.isFinite(record[key] as number)
      ? (record[key] as number)
      : undefined;
  return {
    ts: record.ts,
    ...(typeof record.responseId === "string" ? { responseId: record.responseId } : {}),
    ...(typeof record.model === "string" ? { model: record.model } : {}),
    ...(typeof record.requestedModel === "string" ? { requestedModel: record.requestedModel } : {}),
    ...(typeof record.provider === "string" ? { provider: record.provider } : {}),
    ...(number("endpoints") !== undefined ? { endpoints: number("endpoints") } : {}),
    ...(number("input") !== undefined ? { input: number("input") } : {}),
    ...(number("cacheRead") !== undefined ? { cacheRead: number("cacheRead") } : {}),
    ...(number("cacheWrite") !== undefined ? { cacheWrite: number("cacheWrite") } : {}),
    ...(number("output") !== undefined ? { output: number("output") } : {}),
    ...(number("cost") !== undefined ? { cost: number("cost") } : {}),
    ...(number("waitMs") !== undefined ? { waitMs: number("waitMs") } : {}),
    ...(typeof record.tag === "string" ? { tag: record.tag } : {}),
    ...(number("attempt") !== undefined ? { attempt: number("attempt") } : {}),
    ...(typeof record.retryOf === "string" ? { retryOf: record.retryOf } : {}),
    ...(number("status") !== undefined ? { status: number("status") } : {}),
    ...(typeof record.errorCode === "string" ? { errorCode: record.errorCode } : {}),
    ...(number("retryAfterSeconds") !== undefined ? { retryAfterSeconds: number("retryAfterSeconds") } : {}),
    ...(typeof record.limitSource === "string" ? { limitSource: record.limitSource } : {}),
  };
}

/** Read a whole cache text, skipping every line that does not parse. */
export function readCacheText(text: string): TurnRecord[] {
  const records: TurnRecord[] = [];
  for (const line of text.split("\n")) {
    const record = parseCacheLine(line);
    if (record) records.push(record);
  }
  return records;
}

// ---------------------------------------------------------------------------
// Reading the cache: memoized, incremental, and bounded.
//
// WHY. A read that re-parsed the whole file would cost the file's size. The turn
// path no longer reads the cache at all, but `/route` and the `session_start`
// seed still read it on pi's event loop — the same loop the TUI runs on — so a
// 200,000-line cache parsed whole is still a multi-hundred-millisecond
// synchronous stretch, which is a stalled UI. The file is an append-only
// history, so most of what a read walks is text it has already parsed. Three
// rules keep a read proportional to what changed:
//
//   1. A memo per path, keyed by (inode, size, mtime). An unchanged file is the
//      memo's own record array: no read, no parse, no allocation.
//   2. A growth reads and parses only the bytes past the memo's offset, in
//      chunks that each await, so even the one cold read of a legacy oversized
//      file never holds the loop for a whole file.
//   3. A shrink (rotation, a rewrite, a compaction) is a full re-read: the memo
//      is stale in a way no tail parse can repair.
//
// THE FILE IS BOUNDED, on both sides. An append that takes the file past
// `CACHE_MAX_BYTES` compacts it in place to the newest whole lines up to
// `CACHE_KEEP_BYTES`, and a read that finds a file already past the bound trims
// it before parsing, so a cache written before the bound existed is never
// parsed in full either. The window is hours, so the newest million bytes of
// turns are far more history than a `/route` report can read, and the
// kept region is copied from the tail — the whole file is never in memory.
// ---------------------------------------------------------------------------

/** How many bytes of the cache are read and parsed per event-loop turn. */
export const CACHE_CHUNK_BYTES = 128 * 1024;

/** The cache file's bound: past this, an append compacts the file in place. */
export const CACHE_MAX_BYTES = 2 * 1024 * 1024;

/** How much of the newest cache a compaction keeps. */
export const CACHE_KEEP_BYTES = 1024 * 1024;

/**
 * What the memo holds for one path. `records` is APPEND-ONLY and shared: a read
 * after a growth pushes the new records into it rather than copying it, which is
 * what makes a read cost the appended lines rather than the whole file. Callers
 * must not mutate the returned array — every call site here merges it into a new
 * one.
 */
interface CacheMemo {
  ino: number;
  size: number;
  mtimeMs: number;
  records: TurnRecord[];
}
const cacheMemos = new Map<string, CacheMemo>();

/**
 * One operation at a time per path. Two reads of a growing file that interleaved
 * would push the same appended records twice, and a compaction that interleaved
 * with an append would lose the append, so reads, appends and compactions queue
 * on the same chain.
 */
const cacheLocks = new Map<string, Promise<void>>();

function withCacheLock<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = cacheLocks.get(path) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  cacheLocks.set(path, settled);
  void settled.then(() => {
    if (cacheLocks.get(path) === settled) cacheLocks.delete(path);
  });
  return run;
}

/** Test hook: drop the memoized reads and the per-path locks. */
export function clearCacheMemo(): void {
  cacheMemos.clear();
  cacheLocks.clear();
}

/**
 * Parse the cache bytes in `[start, end)`, handing each record to `sink`. A line
 * split across chunks is carried into the next chunk, so every line is parsed
 * exactly once and only whole lines are parsed. Each read is awaited, which is
 * what keeps one chunk's parse — never the whole file's — the longest stretch.
 */
async function parseCacheRange(
  handle: FileHandle,
  start: number,
  end: number,
  sink: (record: TurnRecord) => void,
): Promise<void> {
  if (end <= start) return;
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(Math.min(CACHE_CHUNK_BYTES, end - start));
  let carry = "";
  let position = start;
  while (position < end) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (bytesRead <= 0) break;
    position += bytesRead;
    const lines = (carry + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
    carry = lines.pop() ?? "";
    for (const line of lines) {
      const record = parseCacheLine(line);
      if (record) sink(record);
    }
  }
  // The last line has no newline yet (or the file does not end in one). A full
  // text parse would read it, so this does too: a truncated line parses to
  // nothing, and a complete one is a record.
  const rest = carry + decoder.end();
  if (rest.trim().length > 0) {
    const record = parseCacheLine(rest);
    if (record) sink(record);
  }
}

/** Read a byte range as text, chunk by chunk, with multi-byte characters intact. */
async function readRange(handle: FileHandle, start: number, end: number): Promise<string> {
  if (end <= start) return "";
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(Math.min(CACHE_CHUNK_BYTES, end - start));
  let text = "";
  let position = start;
  while (position < end) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (bytesRead <= 0) break;
    position += bytesRead;
    text += decoder.write(buffer.subarray(0, bytesRead));
  }
  return text + decoder.end();
}

/**
 * Read the cache file; a missing or unreadable file is an empty cache. An
 * unchanged file parses nothing and returns the memo's own records, a grown file
 * parses only the appended bytes, and a file past the bound is trimmed to its
 * newest lines before anything is parsed.
 */
export async function readCacheFile(path: string = cacheFilePath()): Promise<TurnRecord[]> {
  return withCacheLock(path, () => readCacheFileLocked(path));
}

/** An open cache file and the identity its memo is keyed by. */
interface OpenCache {
  handle: FileHandle;
  ino: number;
  size: number;
  mtimeMs: number;
}

/**
 * Open the cache for reading, trimming it first when it is past its bound. A
 * file written before the bound existed (or one whose compaction failed) is
 * therefore never parsed in full: the bound limits the read, not just the next
 * append. A cache that cannot be compacted is still read — the bound is a cost
 * limit, not a correctness one.
 */
async function openCacheForRead(path: string): Promise<OpenCache> {
  let handle = await open(path, "r");
  let stats: Stats;
  try {
    stats = await handle.stat();
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  if (stats.size > CACHE_MAX_BYTES) {
    await handle.close().catch(() => {});
    try {
      await compactCacheFile(path, stats.size);
    } catch {
      // Keep going: the read below is chunked, so an oversized file is slow, not
      // fatal, and the next append tries the compaction again.
    }
    handle = await open(path, "r");
    try {
      stats = await handle.stat();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }
  return { handle, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs };
}

async function readCacheFileLocked(path: string): Promise<TurnRecord[]> {
  let file: OpenCache | undefined;
  try {
    file = await openCacheForRead(path);
    const memo = cacheMemos.get(path);
    if (memo && memo.ino === file.ino && memo.size === file.size && memo.mtimeMs === file.mtimeMs) {
      return memo.records;
    }
    // A memo for the same file that is still smaller is a growth: only the
    // appended bytes are new. A different inode, a shrink, or no memo at all is
    // a full re-read.
    if (memo && memo.ino === file.ino && file.size > memo.size) {
      if (memo.size > 0) {
        // The tail parse assumes the memo ended on a line boundary. When the
        // last cached byte is not `\n` — a partial line an append completed, or
        // bytes rewritten in place past our offset — the tail would misparse,
        // so fall back to a full re-read.
        const edge = Buffer.alloc(1);
        const { bytesRead } = await file.handle.read(edge, 0, 1, memo.size - 1);
        if (bytesRead !== 1 || edge[0] !== 0x0a) return await fullCacheRead(file, path);
      }
      await parseCacheRange(file.handle, memo.size, file.size, (record) => memo.records.push(record));
      cacheMemos.set(path, { ino: file.ino, size: file.size, mtimeMs: file.mtimeMs, records: memo.records });
      return memo.records;
    }
    return await fullCacheRead(file, path);
  } catch {
    cacheMemos.delete(path);
    return [];
  } finally {
    await file?.handle.close().catch(() => {});
  }
}

async function fullCacheRead(file: OpenCache, path: string): Promise<TurnRecord[]> {
  const records: TurnRecord[] = [];
  await parseCacheRange(file.handle, 0, file.size, (record) => records.push(record));
  cacheMemos.set(path, { ino: file.ino, size: file.size, mtimeMs: file.mtimeMs, records });
  return records;
}

/** One JSON line for a turn. No key, no header, no credential — ever. */
export function cacheLine(turn: CacheRow): string {
  return `${JSON.stringify(turn)}\n`;
}

/**
 * Append one cache line. A write failure is swallowed: it must not fail a turn.
 * The append also enforces the file's bound, so the store cannot grow without
 * limit. Compaction runs on the same per-path chain as the reads, so it can
 * never interleave with one.
 */
export async function appendCacheLine(turn: CacheRow, path: string = cacheFilePath()): Promise<void> {
  try {
    await withCacheLock(path, async () => {
      await appendFile(path, cacheLine(turn));
      await boundCacheFile(path);
    });
  } catch {
    // A diagnostic store that cannot be written is not worth breaking a turn.
  }
}

/**
 * Compact the cache in place when it is past its bound. Returns whether it
 * compacted. The check is a single `stat`, so an append inside the bound pays
 * one small syscall, and the rewrite is amortized over the bytes it reclaims.
 */
async function boundCacheFile(path: string): Promise<boolean> {
  const { size } = await stat(path);
  if (size <= CACHE_MAX_BYTES) return false;
  await compactCacheFile(path, size);
  return true;
}

/**
 * Rewrite the cache to its newest whole lines, at most `CACHE_KEEP_BYTES` of
 * them, through a temp file and a rename so a reader never sees a half-written
 * cache. The kept region is read from the tail of the file, never the whole
 * file, so a legacy cache far past the bound is trimmed in one bounded pass.
 */
async function compactCacheFile(path: string, size: number): Promise<void> {
  const temp = `${path}.${process.pid}.compact`;
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    const from = Math.max(0, size - CACHE_KEEP_BYTES);
    const lines = (await readRange(handle, from, size)).split("\n");
    // Cutting at a byte offset can land mid-line: the first line of the kept
    // region is then a fragment, and it is dropped rather than kept broken.
    if (from > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    await writeFile(temp, lines.length > 0 ? `${lines.join("\n")}\n` : "");
    await rename(temp, path);
  } finally {
    await handle?.close().catch(() => {});
    cacheMemos.delete(path);
  }
}

// ---------------------------------------------------------------------------
// Session log: the source of our own wait, which our message_end may race.
// ---------------------------------------------------------------------------

interface RawMessage {
  role?: unknown;
  provider?: unknown;
  model?: unknown;
  responseId?: unknown;
  timestamp?: unknown;
  /** `error` on a failed call; `stop`/`toolUse`/`length` on a served one. */
  stopReason?: unknown;
  /** pi's composed failure text: the HTTP status, then the response body. */
  errorMessage?: unknown;
  /** Request start to response end, measured by pi on a monotonic clock. */
  durationMs?: unknown;
  /** When pi started the provider request. */
  requestStartedAt?: unknown;
  usage?: {
    input?: unknown;
    output?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cost?: { total?: unknown };
  };
  tokStats?: { wait?: unknown };
  /** Written by tok-rate, which tok-stats replaced; read only for older sessions. */
  tokRate?: { ttftMs?: unknown };
}

/**
 * Turn one assistant message into a record. The upstream is deliberately NOT
 * set here: pi's `message.provider` is `openrouter`, and the serving upstream
 * arrives separately — off the stream chunk, or from the generation lookup.
 */
export function turnFromMessage(
  message: RawMessage,
  ts: number,
  requestedModel?: string,
): TurnRecord | undefined {
  if (message.role !== "assistant") return undefined;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return undefined;
  const usage = message.usage ?? {};
  const number = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const record: TurnRecord = { ts };
  if (typeof message.responseId === "string" && message.responseId.length > 0) {
    record.responseId = message.responseId;
  }
  if (typeof message.model === "string") record.model = message.model;
  if (typeof requestedModel === "string" && requestedModel.length > 0) record.requestedModel = requestedModel;
  const input = number(usage.input);
  if (input !== undefined) record.input = input;
  const cacheRead = number(usage.cacheRead);
  if (cacheRead !== undefined) record.cacheRead = cacheRead;
  const cacheWrite = number(usage.cacheWrite);
  if (cacheWrite !== undefined) record.cacheWrite = cacheWrite;
  const output = number(usage.output);
  if (output !== undefined) record.output = output;
  const cost = number(usage.cost?.total);
  if (cost !== undefined) record.cost = cost;
  const wait = number(message.tokStats?.wait) ?? number(message.tokRate?.ttftMs);
  if (wait !== undefined) record.waitMs = wait;
  // The tag comes off the REQUEST, so it names the tier that was asked for
  // rather than the wire id every route row shares.
  const tag = modelTag(record.requestedModel ?? record.model);
  if (tag !== undefined) record.tag = tag;
  // A served turn retried nothing until a failure says otherwise; message_end
  // raises this when the turn does continue a chain.
  record.attempt = 1;
  return record;
}

/**
 * How long a failure stays in the retry chain. A turn inside this window of the
 * failure before it is linked to it; past it the chain has ended, and the next
 * turn starts a new one at attempt 1.
 */
export const RETRY_WINDOW_MS = 5 * 60_000;

/** The head of a retry chain: what the next turn in the same session links back to. */
export interface RetryChain {
  id: string;
  attempt: number;
  ts: number;
}

/** The chain a turn at `ts` continues, or undefined when it starts a new one. */
export function chainAt(chain: RetryChain | undefined, ts: number): RetryChain | undefined {
  if (!chain) return undefined;
  return ts - chain.ts <= RETRY_WINDOW_MS ? chain : undefined;
}

/** The routing tier a model id names: the suffix after its last `:`.
 *
 * Note that this is a fact about the string handed to it, so callers pass the
 * model pi SELECTED. The wire id every route row sends (`…:floor`) would answer
 * `floor` for a `:particle-flex` request. */
export function modelTag(model: string | undefined): string | undefined {
  if (typeof model !== "string") return undefined;
  const colon = model.lastIndexOf(":");
  if (colon < 0 || colon === model.length - 1) return undefined;
  return model.slice(colon + 1);
}

/** What a failure says about itself: the status, the provider's own code, and its own wait. */
export interface ProviderErrorFacts {
  status: number;
  errorCode?: string;
  /**
   * The body's `retry_after_seconds`, in seconds. Absent when the body carried
   * none: "the shared pool was briefly hot" and "this upstream is broken today"
   * are different facts, and neither is a zero.
   */
  retryAfterSeconds?: number;
  /** The body's `limit_source` (`upstream_provider_shared_pool`, `openrouter_credits`). */
  limitSource?: string;
}

/**
 * Read a failed turn's status, error code and wait out of pi's `errorMessage`.
 *
 * pi composes that string with `formatProviderError`, which puts the HTTP status
 * first — `"429: {\"error\":{...}}"` when the SDK carried a body, or the bare
 * `"429 status code (no body)"` when the body was already folded into the
 * message — and appends the response body as JSON. A transport failure has
 * neither, and is recorded as status 0: a guess would be indistinguishable from
 * a measurement. Every fact the body does not state is omitted, never zeroed.
 */
export function providerErrorFacts(errorMessage: unknown): ProviderErrorFacts {
  const text = typeof errorMessage === "string" ? errorMessage.trim() : "";
  const leading = /^(\d{3})\b/.exec(text);
  const status = leading ? Number(leading[1]) : 0;
  const body = errorBody(text);
  const facts: ProviderErrorFacts = { status };
  const errorCode = errorBodyCode(body);
  if (errorCode !== undefined) facts.errorCode = errorCode;
  const retryAfterSeconds = errorBodySeconds(errorBodyField(body, "retry_after_seconds"));
  if (retryAfterSeconds !== undefined) facts.retryAfterSeconds = retryAfterSeconds;
  const limitSource = errorBodyField(body, "limit_source");
  if (typeof limitSource === "string" && limitSource.length > 0) facts.limitSource = limitSource;
  return facts;
}

/** How long an overloaded OpenRouter upstream is excluded from routing for a model. */
export const OVERLOAD_COOLDOWN_MS = 3 * 60_000;

export interface OverloadCooldownOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface OverloadCooldowns {
  record(model: string, providerName: string): void;
  active(model: string): string[];
  clear(): void;
}

/**
 * Per-(model, upstream) TTL cooldowns for OpenRouter 429 overload failures so
 * immediate retries steer away from the failing upstream.
 */
export function createOverloadCooldowns(options: OverloadCooldownOptions = {}): OverloadCooldowns {
  const ttlMs = options.ttlMs ?? OVERLOAD_COOLDOWN_MS;
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, Map<string, number>>();

  const prune = (at: number): void => {
    for (const [model, byProvider] of entries) {
      for (const [providerName, expiresAt] of byProvider) {
        if (at >= expiresAt) byProvider.delete(providerName);
      }
      if (byProvider.size === 0) entries.delete(model);
    }
  };

  return {
    record(model: string, providerName: string): void {
      if (!model || !providerName) return;
      const at = now();
      prune(at);
      let byProvider = entries.get(model);
      if (!byProvider) {
        byProvider = new Map<string, number>();
        entries.set(model, byProvider);
      }
      byProvider.set(providerName, at + ttlMs);
    },

    active(model: string): string[] {
      if (!model) return [];
      const at = now();
      prune(at);
      const byProvider = entries.get(model);
      return byProvider ? Array.from(byProvider.keys()) : [];
    },

    clear(): void {
      entries.clear();
    },
  };
}

/**
 * Return the failing upstream `provider_name` when an OpenRouter error is a
 * 429 `service_overloaded` or `upstream_provider_shared_pool` refusal.
 */
export function overloadedUpstreamFromError(errorMessage: unknown): string | undefined {
  const text = typeof errorMessage === "string" ? errorMessage.trim() : "";
  if (!text) return undefined;
  const leading = /^(\d{3})\b/.exec(text);
  const status = leading ? Number(leading[1]) : 0;
  const body = errorBody(text);
  if (!body) return undefined;
  const is429 = status === 429 || (status === 0 && errorBodyCode(body) === "429");
  if (!is429) return undefined;
  const providerName = errorBodyField(body, "provider_name");
  if (typeof providerName !== "string" || providerName.length === 0) return undefined;
  const providerErrorCode = errorBodyField(body, "provider_error_code");
  const errorCode = errorBodyCode(body);
  const limitSource = errorBodyField(body, "limit_source");
  if (
    providerErrorCode === "service_overloaded" ||
    errorCode === "service_overloaded" ||
    limitSource === "upstream_provider_shared_pool"
  ) {
    return providerName;
  }
  return undefined;
}

/**
 * Return a copy of `payload` with active cooled-down upstreams merged into
 * `payload.provider.ignore`, or `undefined` when nothing changes. Skips any
 * upstream pinned as the sole entry of `payload.provider.only`.
 */
export function withOverloadIgnores(
  payload: unknown,
  model: string | undefined,
  cooldowns: OverloadCooldowns,
): unknown {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
  const input = payload as Record<string, unknown>;
  const targetModel =
    typeof input.model === "string" && input.model.length > 0
      ? input.model
      : model;
  if (!targetModel) return undefined;
  const cooled = cooldowns.active(targetModel);
  if (cooled.length === 0) return undefined;

  const existingProvider =
    typeof input.provider === "object" && input.provider !== null && !Array.isArray(input.provider)
      ? (input.provider as Record<string, unknown>)
      : {};
  const only = Array.isArray(existingProvider.only)
    ? existingProvider.only.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const pinnedSingle = only.length === 1 ? only[0] : undefined;

  const existingIgnore = Array.isArray(existingProvider.ignore)
    ? existingProvider.ignore.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
  const merged = [...existingIgnore];
  const seen = new Set(existingIgnore);
  let added = false;
  for (const upstream of cooled) {
    if (pinnedSingle !== undefined && upstream === pinnedSingle) continue;
    if (!seen.has(upstream)) {
      seen.add(upstream);
      merged.push(upstream);
      added = true;
    }
  }
  if (!added) return undefined;

  return {
    ...input,
    provider: {
      ...existingProvider,
      ignore: merged,
    },
  };
}

/** The `{…}` substring of an error message as parsed JSON, or undefined when it carries none. */
function errorBody(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * The `code` in a parsed error body. OpenRouter nests it under `error`; the
 * openai SDK hands back the body it parsed, which may be either shape.
 */
function errorBodyCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const outer = body as Record<string, unknown>;
  const inner =
    typeof outer.error === "object" && outer.error !== null
      ? (outer.error as Record<string, unknown>)
      : outer;
  const code = inner.code ?? outer.code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

/**
 * The first value under `key` anywhere in a parsed error body. Depth-first
 * because the same fact rides at a different depth per shape: OpenRouter's own
 * bodies put `limit_source` in `metadata`, an SDK-exposed body may carry
 * `retry_after_seconds` at the top level, and `error` may wrap either.
 */
function errorBodyField(value: unknown, key: string, depth = 0): unknown {
  if (depth > 6 || typeof value !== "object" || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = errorBodyField(item, key, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record[key] !== undefined) return record[key];
  for (const item of Object.values(record)) {
    const found = errorBodyField(item, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A body's wait as a whole number of seconds; a string count is read, junk is not. */
function errorBodySeconds(value: unknown): number | undefined {
  const seconds =
    typeof value === "number" ? value :
    typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds;
}

/** How long the failed call took: pi's own figure, else the request start pi recorded. */
function measuredDurationMs(message: RawMessage, ts: number): number | undefined {
  const duration = message.durationMs;
  if (typeof duration === "number" && Number.isFinite(duration)) return Math.max(0, Math.round(duration));
  const started = message.requestStartedAt;
  if (typeof started === "number" && Number.isFinite(started) && ts >= started) {
    return Math.round(ts - started);
  }
  return undefined;
}

/**
 * Turn a failed assistant message into its cache line. `previous` is the head of
 * the retry chain this instance is following, which decides this turn's attempt
 * ordinal and what it points back at.
 */
export function failureFromMessage(
  message: RawMessage,
  ts: number,
  previous: RetryChain | undefined,
  requestedModel?: string,
): FailureRecord {
  const continued = chainAt(previous, ts);
  const attempt = continued ? continued.attempt + 1 : 1;
  const model = typeof message.model === "string" ? message.model : undefined;
  const asked = typeof requestedModel === "string" && requestedModel.length > 0 ? requestedModel : undefined;
  const tag = modelTag(asked ?? model);
  const durationMs = measuredDurationMs(message, ts);
  return {
    ts,
    id: `fail:${ts}:${attempt}`,
    ...(model !== undefined ? { model } : {}),
    ...(asked !== undefined ? { requestedModel: asked } : {}),
    ...(tag !== undefined ? { tag } : {}),
    provider: null,
    ...providerErrorFacts(message.errorMessage),
    ...(durationMs !== undefined ? { durationMs } : {}),
    attempt,
    retryOf: continued ? continued.id : null,
  };
}

/**
 * Parse a session JSONL. Only OpenRouter assistant turns become records; every
 * other entry and every malformed line is skipped. `tokStats` rides the
 * message, so this is where our own wait comes from when our own message_end
 * fired before tok-stats' handler attached it.
 *
 * These records carry no `requestedModel`: the journal holds the message, not
 * the request that produced it, and the selection is not restated on every row.
 * A seeded turn therefore has a HOLE there rather than the wire id copied into
 * it — a seed must not assert what the model was asked for.
 */
export function parseSessionLog(text: string): TurnRecord[] {
  const records: TurnRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;
    const wrapper = entry as { type?: unknown; message?: RawMessage };
    if (wrapper.type !== "message" || typeof wrapper.message !== "object" || wrapper.message === null) {
      continue;
    }
    const message = wrapper.message;
    if (message.role !== "assistant" || message.provider !== "openrouter") continue;
    if (message.stopReason === "error") continue;
    const ts = typeof message.timestamp === "number" ? message.timestamp : undefined;
    if (ts === undefined) continue;
    const record = turnFromMessage(message, ts);
    if (record) records.push(record);
  }
  return records;
}

/**
 * Where an incremental session read got to: the file size consumed so far
 * and the records parsed from it. Keyed by session file path.
 */
interface SessionTail {
  size: number;
  ino: number;
  mtimeMs: number;
  records: TurnRecord[];
}
const sessionTails = new Map<string, SessionTail>();

/** Test hook: drop the incremental offsets (tests must not leak state). */
export function clearSessionTailCache(): void {
  sessionTails.clear();
}

/**
 * Read a session log file incrementally: only bytes appended since the last
 * call are parsed, so a per-`message_end` rescore costs the new lines rather
 * than the whole journal. A missing or unreadable file is no records; a
 * shrunk or replaced file (rotation) falls back to a full re-read. Same records
 * as a full `parseSessionLog` of the file, in the same order.
 */
export async function readSessionTurns(sessionFile: string | undefined): Promise<TurnRecord[]> {
  if (!sessionFile) return [];
  let handle;
  try {
    handle = await open(sessionFile, "r");
    const { size, ino, mtimeMs } = await handle.stat();
    const cached = sessionTails.get(sessionFile);
    const fullReread = async (): Promise<TurnRecord[]> => {
      const records = parseSessionLog(await handle.readFile("utf8"));
      sessionTails.set(sessionFile, { size, ino, mtimeMs, records });
      return records;
    };
    if (cached && cached.ino === ino && size >= cached.size) {
      if (size === cached.size && cached.mtimeMs === mtimeMs) return cached.records;
      if (size === cached.size) return fullReread();
      // Boundary check: the tail parse assumes the previous read ended on a line boundary. When
      // the last cached byte is not `\n` — a partial line the append completed, or bytes rewritten
      // in place past our offset — the tail would misparse, so fall back to a full re-read.
      if (cached.size > 0) {
        try {
          const edge = Buffer.alloc(1);
          const { bytesRead } = await handle.read(edge, 0, 1, cached.size - 1);
          if (bytesRead !== 1 || edge[0] !== 0x0a) return fullReread();
        } catch {
          return fullReread();
        }
      }
      const tail = Buffer.alloc(size - cached.size);
      let offset = 0;
      while (offset < tail.length) {
        const { bytesRead } = await handle.read(tail, offset, tail.length - offset, cached.size + offset);
        if (bytesRead === 0) return fullReread();
        offset += bytesRead;
      }
      const records = cached.records.concat(parseSessionLog(tail.toString("utf8")));
      sessionTails.set(sessionFile, { size, ino, mtimeMs, records });
      return records;
    }
    return fullReread();
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// The lookup: injectable, serialised, budgeted, retried later.
// ---------------------------------------------------------------------------

/** Parse the generation lookup's JSON. An empty or provider-less body is "not yet". */
export function parseGenerationResponse(text: string): GenerationLookup | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const data = (value as { data?: unknown } | undefined)?.data;
  if (typeof data !== "object" || data === null) return undefined;
  const provider = (data as { provider_name?: unknown }).provider_name;
  if (typeof provider !== "string" || provider.length === 0) return undefined;
  const responses = (data as { provider_responses?: unknown }).provider_responses;
  const endpointCount = Array.isArray(responses) ? responses.length : undefined;
  return endpointCount === undefined ? { provider } : { provider, endpointCount };
}

/**
 * The real network call. The key is read from the environment by the caller and
 * only ever placed in an Authorization header — never on a command line and
 * never logged. An empty body (observed live on rapid calls) is a failure, not a
 * zero.
 */
export async function httpFetchGeneration(
  responseId: string,
  apiKey: string,
): Promise<GenerationLookup | undefined> {
  const url = `https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(responseId)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`generation lookup HTTP ${response.status}`);
    const parsed = parseGenerationResponse(await response.text());
    if (!parsed) throw new Error("generation lookup returned no provider");
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

export type FetchGeneration = (
  responseId: string,
  apiKey: string,
) => Promise<GenerationLookup | undefined>;

export interface LookupQueueOptions {
  fetchGeneration: FetchGeneration;
  getApiKey: () => string | undefined;
  onResolved: (responseId: string, lookup: GenerationLookup) => void;
  now?: () => number;
  /** Failures before the delay jumps to `maxDelayMs`. Default 5. */
  maxFailures?: number;
  /** The first backoff step. Default 1000 ms. */
  baseDelayMs?: number;
  /** The long wait after the budget. Default 10 minutes. */
  maxDelayMs?: number;
}

export interface LookupQueue {
  /** Ask for a responseId once; a duplicate enqueue is ignored. */
  enqueue(responseId: string): void;
  /** Process every runnable item. One in flight at a time; never throws. */
  pump(): Promise<void>;
  /** How many responseIds are still unresolved. */
  pending(): number;
}

/**
 * A serialised lookup queue. `pump` is the only thing that touches the network,
 * and it does so one request at a time. A failure is requeued with exponential
 * backoff; after the budget the delay caps at `maxDelayMs` and the id stays in
 * the queue, so a failure is retried later rather than recorded as a fact.
 */
export function createLookupQueue(options: LookupQueueOptions): LookupQueue {
  const now = options.now ?? (() => Date.now());
  const maxFailures = options.maxFailures ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 600_000;
  const queue: string[] = [];
  const queued = new Set<string>();
  const attempts = new Map<string, number>();
  const nextAt = new Map<string, number>();
  let pumping = false;

  const requeue = (id: string): void => {
    // The id was spliced out of `queue` before its attempt, so it must be pushed
    // back here regardless of the `queued` membership set.
    queued.add(id);
    queue.push(id);
  };

  return {
    enqueue(responseId: string): void {
      if (!responseId || queued.has(responseId)) return;
      queued.add(responseId);
      queue.push(responseId);
      nextAt.set(responseId, 0);
    },

    pending(): number {
      return queued.size;
    },

    async pump(): Promise<void> {
      if (pumping) return;
      pumping = true;
      try {
        for (;;) {
          const at = now();
          const index = queue.findIndex((id) => (nextAt.get(id) ?? 0) <= at);
          if (index === -1) break;
          const id = queue.splice(index, 1)[0];
          const apiKey = options.getApiKey();
          if (!apiKey) {
            // No credential is not a failure of the lookup: keep it and try later.
            requeue(id);
            nextAt.set(id, at + maxDelayMs);
            break;
          }
          let lookup: GenerationLookup | undefined;
          try {
            lookup = await options.fetchGeneration(id, apiKey);
          } catch {
            lookup = undefined;
          }
          if (lookup && lookup.provider) {
            queued.delete(id);
            attempts.delete(id);
            nextAt.delete(id);
            try {
              options.onResolved(id, lookup);
            } catch {
              // A consumer's throw must not stall the rest of the queue.
            }
            continue;
          }
          const failures = (attempts.get(id) ?? 0) + 1;
          attempts.set(id, failures);
          const delay =
            failures >= maxFailures
              ? maxDelayMs
              : Math.min(baseDelayMs * 2 ** (failures - 1), maxDelayMs);
          requeue(id);
          nextAt.set(id, now() + delay);
        }
      } finally {
        pumping = false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The extension wiring.
// ---------------------------------------------------------------------------

/** Print the report through an unknown UI: a widget when possible, else a notice. */
export function showReport(ctx: ExtensionContext | undefined, lines: readonly string[]): void {
  try {
    const ui = ctx?.ui as
      | {
          setWidget?: (key: string, content: string[] | undefined) => void;
          notify?: (message: string, type?: "info" | "warning" | "error") => void;
        }
      | undefined;
    if (!ui) return;
    if (typeof ui.setWidget === "function") {
      ui.setWidget(REPORT_WIDGET_KEY, [...lines]);
      return;
    }
    if (typeof ui.notify === "function") ui.notify(lines.join("\n"), "info");
  } catch {
    // A report that cannot be drawn is not worth breaking a command over.
  }
}

interface SessionManagerLike {
  getSessionFile?: () => string | undefined;
}

function sessionFileOf(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const manager = ctx?.sessionManager as SessionManagerLike | undefined;
    return manager && typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined;
  } catch {
    return undefined;
  }
}

export default function orRoute(pi: ExtensionAPI): void {
  const settings = readOrRouteSettings();
  if (!settings.enabled) return;

  // The most recent event context, so the seed can find the session log.
  let ctx: ExtensionContext | undefined;
  // The usage record for each pending responseId, so a completion can be written
  // as a full line rather than a provider fragment.
  const pendingRecords = new Map<string, TurnRecord>();
  // The last failure in this session, so the next turn can be linked to it as a
  // retry. In memory, not read back from the cache: `message_end` never reads the
  // cache, and a chain that outlived its session would link unrelated turns.
  let retryChain: RetryChain | undefined;
  const overloadCooldowns = createOverloadCooldowns();

  const queue = createLookupQueue({
    fetchGeneration: httpFetchGeneration,
    getApiKey: () => {
      const key = process.env.OPENROUTER_API_KEY;
      return typeof key === "string" && key.length > 0 ? key : undefined;
    },
    onResolved: (responseId, lookup) => {
      // Normally the usage record is still in memory from message_end. If it is
      // not (a reload raced the lookup), recover it from the cache rather than
      // dropping the successful lookup on the floor. Async throughout: the
      // lookup already resolved off the hot path.
      void (async () => {
        let record = pendingRecords.get(responseId);
        if (!record) record = mergeById(await readCacheFile()).find((turn) => turn.responseId === responseId);
        if (!record) return;
        // The full completion line: the usage facts already gathered plus the
        // upstream and endpoint count the lookup supplied.
        const completed: TurnRecord = {
          ...record,
          provider: lookup.provider,
          ...(lookup.endpointCount !== undefined ? { endpoints: lookup.endpointCount } : {}),
        };
        await appendCacheLine(completed);
        pendingRecords.delete(responseId);
      })().catch(() => {});
    },
  });

  // Retry a backed-off item later without waiting for another turn. One timer,
  // unref'd, so an idle session schedules no work.
  //
  // THE TIMER BELONGS TO THE SESSION, NOT THE PROCESS. It used to outlive a
  // `/reload` and keep pumping the instance the reload replaced — a residue the
  // old instance's own guards cannot see, because the timer IS its. So
  // `session_shutdown` closes this pump for good: the new instance seeds from
  // the cache and the session log at `session_start` and re-enqueues whatever
  // never resolved, which is the same resume a restart gets.
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const stopRetryPump = (): void => {
    closed = true;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const pumpAndSchedule = (): void => {
    // A pump already in flight when the session ended lands here; scheduling
    // then would be the residue this handler exists to remove.
    if (closed) return;
    void queue.pump().then(() => {
      if (closed) return;
      if (queue.pending() === 0) return;
      if (retryTimer !== undefined) return;
      try {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          pumpAndSchedule();
        }, 60_000);
        (retryTimer as unknown as { unref?: () => void }).unref?.();
      } catch {
        retryTimer = undefined;
      }
    });
  };

  const enqueueRecord = async (record: TurnRecord): Promise<void> => {
    await appendCacheLine(record);
    // Only a turn the stream did not name needs the lookup. The line written just
    // above is already complete for a streamed turn, and the lookup's other
    // product — the endpoint count — is absent for streamed turns by design
    // (the stream does not carry attempts, only the generation record does).
    // So the queue keeps exactly
    // two jobs: the holes already in the cache, and the turns the stream did not
    // name. Enqueuing a named turn would spend a generation lookup to learn what
    // the line already says.
    if (record.responseId && record.provider === undefined) {
      pendingRecords.set(record.responseId, record);
      queue.enqueue(record.responseId);
    }
  };

  const noteTurn = (record: TurnRecord): void => {
    // Synchronous by contract: record, enqueue, return. The append and the
    // lookup are detached and never delay the turn, and nothing here reads the
    // cache: a turn costs its own line, not the history behind it.
    void enqueueRecord(record).catch(() => {});
  };

  // Seed from the session log so a reload or a restart picks up turns our own
  // message_end never saw (the extension was not loaded yet), and re-enqueue
  // every cached turn whose lookup never succeeded, so a restart resumes the
  // history rather than starting over.
  const seedFromSession = async (): Promise<void> => {
    const cache = mergeById(await readCacheFile());
    const seenIds = new Set<string>();
    for (const record of cache) {
      seenIds.add(turnId(record));
      if (!record.responseId) continue;
      if (record.provider !== undefined) {
        // Already resolved; seenIds prevents re-enqueueing from session log.
      } else {
        pendingRecords.set(record.responseId, record);
        queue.enqueue(record.responseId);
      }
    }
    const turns = windowTurns(
      mergeById(await readSessionTurns(sessionFileOf(ctx))),
      Date.now(),
      settings.windowHours,
    );
    for (const turn of turns) {
      const id = turnId(turn);
      if (seenIds.has(id) || (turn.responseId && pendingRecords.has(turn.responseId))) {
        continue;
      }
      seenIds.add(id);
      await enqueueRecord(turn);
    }
  };

  pi.on("session_start", (_event, eventCtx) => {
    ctx = eventCtx;
    // A session that starts on this instance re-opens the pump a previous
    // session_shutdown closed: a session switch emits both around the same
    // extension objects when the runtime reuses its resource loader.
    closed = false;
    retryChain = undefined;
    // A request captured by the session this one replaces is not this session's
    // request; the first `before_provider_request` here refills the slot.
    selectedModel = undefined;
    // Detached: the seed reads the journal-sized session log, and startup
    // must not wait for it. A seed that failed is retried by the next event.
    void seedFromSession()
      .then(() => {
        if (!closed) pumpAndSchedule();
      })
      .catch(() => {});
  });

  // The one teardown that reaches a timer the runtime cannot: pi drops this
  // extension's `pi.on` handlers and event-bus subscriptions itself, and an
  // armed `setTimeout` is neither.
  pi.on("session_shutdown", () => {
    stopRetryPump();
    ctx = undefined;
    retryChain = undefined;
    selectedModel = undefined;
    overloadCooldowns.clear();
  });

  // The serving upstream, off the stream. Notification-only and awaited in
  // stream order, so this is O(1) and never awaits: a `Map.set` per chunk, and
  // the provider gate keeps every other provider at one comparison.
  // The model pi SELECTED for the request about to leave. It is captured here
  // because this is the only hook that runs while both the selection and the
  // request are in hand, and because it fires once per attempt (a retry fires a
  // fresh one), so one slot pairs each request with the `message_end` that ends
  // it. `ctx.model` is the session's selected row — `:particle-flex` — while the
  // payload carries the row's `wireId`, which every route row shares. The session
  // provider is checked for the same reason `message_end` gates on it: a slot
  // filled by a request this extension does not record would be consumed by the
  // next turn that is recorded.
  pi.on("before_provider_request", (event, eventCtx) => {
    const model = (eventCtx as { model?: { provider?: unknown; id?: unknown; wireId?: unknown } } | undefined)?.model;
    const isOpenRouter = model?.provider === "openrouter";
    selectedModel =
      isOpenRouter && typeof model.id === "string" && model.id.length > 0
        ? model.id
        : undefined;
    if (!isOpenRouter) return undefined;
    const payload = (event as { payload?: unknown } | undefined)?.payload;
    const fallbackModel =
      typeof model?.wireId === "string" && model.wireId.length > 0
        ? model.wireId
        : typeof model?.id === "string" && model.id.length > 0
          ? model.id
          : undefined;
    return withOverloadIgnores(payload, fallbackModel, overloadCooldowns);
  });

  pi.on("provider_stream_event", (event) => {
    if (event.provider !== "openrouter") return;
    const data = event.data as { id?: unknown; provider?: unknown } | undefined;
    if (!data || typeof data.id !== "string" || typeof data.provider !== "string") return;
    // First sighting wins: a later chunk that omits the field must not erase it.
    if (streamProviders.has(data.id)) return;
    if (streamProviders.size >= STREAM_PROVIDER_CAP) {
      const oldest = streamProviders.keys().next().value;
      if (oldest !== undefined) streamProviders.delete(oldest);
    }
    streamProviders.set(data.id, data.provider);
  });

  pi.on("message_end", (event, eventCtx) => {
    ctx = eventCtx;
    // Synchronous by contract: record, enqueue, return. The lookup is detached
    // and never delays the turn.
    try {
      const message = (event as { message?: RawMessage } | undefined)?.message;
      if (!message || message.role !== "assistant" || message.provider !== "openrouter") return;
      const ts = typeof message.timestamp === "number" ? message.timestamp : Date.now();
      // The request this message ends: consumed here, so a turn whose request was
      // never seen leaves the field absent instead of inheriting another's.
      const requestedModel = selectedModel;
      selectedModel = undefined;
      if (message.stopReason === "error") {
        // A failed call: no generation, no usage, and nothing to look up. It is
        // recorded as a fact of its own, and it is what the next turn retries.
        const overloadedUpstream = overloadedUpstreamFromError(message.errorMessage);
        const failureModel =
          typeof message.model === "string" && message.model.length > 0
            ? message.model
            : requestedModel;
        if (overloadedUpstream && failureModel) {
          overloadCooldowns.record(failureModel, overloadedUpstream);
        }
        const failure = failureFromMessage(message, ts, retryChain, requestedModel);
        retryChain = { id: failure.id, attempt: failure.attempt, ts };
        void appendCacheLine(failure).catch(() => {});
      } else {
        const record = turnFromMessage(message, ts, requestedModel);
        if (record) {
          const continued = chainAt(retryChain, ts);
          if (continued) {
            record.attempt = continued.attempt + 1;
            record.retryOf = continued.id;
            retryChain = undefined;
          }
          const responseId = record.responseId;
          const upstream = responseId !== undefined ? streamProviders.get(responseId) : undefined;
          if (upstream !== undefined && responseId !== undefined) {
            record.provider = upstream;
            streamProviders.delete(responseId);
          }
          noteTurn(record);
        }
      }
    } catch {
      // A diagnostic that cannot be recorded is not worth failing a turn for.
    }
    pumpAndSchedule();
  });

  pi.registerCommand("route", {
    description: "Show OpenRouter upstream usage for the rolling window",
    handler: async (_args, commandCtx) => {
      ctx = commandCtx;
      const cache = mergeById(await readCacheFile());
      const session = mergeById(await readSessionTurns(sessionFileOf(commandCtx)));
      const window = windowTurns(mergeById([...session, ...cache]), Date.now(), settings.windowHours);
      const summary = summarize(window, settings.coldThreshold);
      showReport(commandCtx, formatReport(summary, settings.windowHours, settings.coldThreshold));
    },
  });
}