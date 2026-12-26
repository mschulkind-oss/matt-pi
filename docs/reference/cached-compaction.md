---
title: "Cached compaction — cache-preserving summary requests on approved routes"
status: accepted
stage: CURRENT
verified: 2026-12-18
verified_commit: b139a821a
covers:
  - forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts
  - forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts
  - forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts
  - forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts
  - tools/cached-compaction-report.mjs
  - tools/cached-compaction-probe.mjs
tags: [pi, compaction, prompt-cache, telemetry, reference]
summary: "As-built reference for Pi's default-off, per-route cache-preserving compaction strategy: exact route fingerprinting and owner approvals, pure eligibility and prefix verification, single-attempt execution with standalone fallback, content-free JSONL telemetry, offline report CLI, and bounded manual route-probe harness."
vantage:
  status-chip: true
---

# Cached compaction — cache-preserving summary requests on approved routes

**Status:** Verified 2026-12-18 against `b139a821a`. UNMEASURED: live route probes and owner approval on production routes remain outstanding (disabled by default; verified via deterministic fake-provider unit, session, report, and probe suites).

Cache-preserving compaction generates a standard Pi compaction summary by continuing the last successful live provider request on the active session branch: identical system prompt, tool declarations, message prefix, model, thinking level, cache-retention setting, and routing, followed by one trailing `user` message carrying the summary instruction. It lives inside Pi core's existing compaction path behind a default-off setting and explicit per-route owner approvals, keeping raw history, checkpoint format, retained tail, and standalone fallback semantics unchanged.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Route identity, approvals & suspension | `forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts` | `RouteDescriptor`, `computeRouteFingerprint`, `loadRouteApprovals`, `matchRouteApproval`, `RuntimeRouteSuspension` |
| Pure eligibility, anchor & prefix check | `forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts` | `planCachedCompaction`, `extractBoundaryAnchor`, `compareSerializedPrefix`, `estimateMicroDollars` |
| Live capture & single-attempt executor | `forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts` | `LastRequestCapture`, `buildCachedSummaryInstruction`, `attemptCachedCompaction`, `resolveRuntimeBuildId` |
| Content-free JSONL telemetry writer | `forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts` | `CachedCompactionTelemetryRecorder`, `sanitizeTelemetryRecord`, `resolveCachedCompactionTelemetryDirectory`, `CachedSummaryCheckpointDetails` |
| Session wiring & settings | `forks/pi/packages/coding-agent/src/core/` (`agent-session.ts`, `sdk.ts`, `settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts`) | `AgentSession._runDefaultCompaction`, `getCachedCompactionSettings` |
| Offline telemetry & health report | `tools/cached-compaction-report.mjs` | `buildCachedCompactionReport`, `formatReportText` |
| Manual bounded route-probe harness | `tools/cached-compaction-probe.mjs` | `runRouteProbe`, `parseRouteSelector`, `loadCompiledPi` (live: compiled Pi), `loadSourcePi` (fake: TypeScript source) |

**Reads with:** [compaction research](../research/pi-compaction.md), [compaction economics research](../research/pi-compaction-economics.md), and [Pi fork compaction docs](../../forks/pi/packages/coding-agent/docs/compaction.md).

---

## Terms

- **Route** — the exact configured provider, selector ID, physical model ID, wire model ID, API protocol, base URL, and cache-affecting compatibility settings (including OpenRouter endpoint order, fallback flags, and sampling parameters) for a session model. Not a base model name or provider family; two selectors sharing one `wireId` with different routing are distinct routes.
- **Approved route** — a route whose exact SHA-256 fingerprint matches an owner-edited approval record bound to the current runtime build ID, strategy version, and serializer version. Unlisted routes are never eligible.
- **Warm evidence** — a successful captured live response on the same route and thinking level that reported positive prompt-cache read or write tokens, with no invalidating branch, model, or request change since. Missing usage is not warm evidence.
- **Boundary anchor** — a unique text excerpt from the first kept message after compaction that does not appear in earlier summarized messages, letting the summary instruction mark where summarization stops.
- **Cached summary attempt** — one provider request continuing the captured live prefix with a single trailing `user` message asking for the compaction summary.

## Invariants and one-writer rules

1. **Core owns compaction, not an extension.** Cached compaction runs inside `AgentSession._runDefaultCompaction` alongside standalone `compact()`. It never runs as a `session_before_compact` takeover, because extension overrides bypass core preflight, fit validation (`_assertCompactionFits`), `SummaryRequestBudget`, and summary settings.
2. **Default-off and exact per-route approval.** With `compaction.cached.enabled` false or a route unapproved, compaction behavior and requests remain identical to standalone Pi. Wildcards, provider-wide rules, and base-model inheritance are rejected by `loadRouteApprovals()` and `matchRouteApproval()`.
3. **One trailing user message only.** The cached request preserves the captured system prompt, tool declarations, routing, thinking, cache control, and message prefix verbatim, appending exactly one trailing `user` message. No mid-conversation `system` or `developer` message is inserted, and `toolChoice` is never rewritten.
4. **Never trade correctness for cache reuse.** Every uncertain condition skips before sending; any prefix mismatch skips before sending; any non-`stop`, tool-call, empty, or over-window response is discarded without execution and falls back to standalone `compact()`. Raw history and `firstKeptEntryId` are never rewritten by a failed attempt.
5. **Single attempt and honest usage accounting.** `attemptCachedCompaction()` sends at most one cached-summary request (`maxRetries: 0` at the compaction layer). On post-send failure, reported usage stays in the shared `SummaryRequestBudget` so standalone fallback commits combined usage once on the checkpoint (or attaches it on total failure).
6. **Content-free telemetry, fail-open.** `sanitizeTelemetryRecord()` projects an explicit field allowlist per record family (`plan`, `attempt`, `outcome`, `probe`). Prompts, messages, tool arguments/results, summary text, headers, credentials, workspace paths, raw provider errors, and content-derived hashes are never written. Writer errors emit at most a process-local stderr warning and never alter compaction decisions.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `LastRequestCapture` (in-memory only) | `sdk.ts` `onPayload` wrapper + `AgentSession` turn/warm/invalidation hooks | Never persisted to disk; requests with `purpose === "compaction_cached"` never overwrite capture or re-arm `cacheWarmer`. Invalidated on branch, model, thinking, or session switch. |
| Owner route approvals file | Owner (external edit) | Core (`loadRouteApprovals`) and `tools/cached-compaction-probe.mjs` are strictly read-only; runtime never mutates approval files. A live probe writes no approval; it prints one tied to the build it loaded (`buildId`). |
| `RuntimeRouteSuspension` (process-local) | `AgentSession` / `attemptCachedCompaction` | Suspends a route fingerprint after consecutive warm-eligible attempts below the cache-read threshold or with unreported usage; validation failures are counted separately and never auto-suspend. |
| `CompactionEntry` & `details.cachedSummary` | Existing `AgentSession` compaction path | Written once per committed checkpoint with unchanged `firstKeptEntryId` and retained tail; survives telemetry log rotation. |
| Cached-compaction JSONL files | `CachedCompactionTelemetryRecorder` (one writer per process) | Append-only private files (`0o700` dir, `0o600` file, `O_NOFOLLOW`), bounded async queue with byte rotation, age pruning, and bounded synchronous exit drain. |

## How it works

### Route identity, approvals, and runtime suspension

`computeRouteFingerprint()` canonicalizes `{ provider, selectorId, physicalModelId, wireId, api, baseUrl, compat }` (including `openRouterRouting`, `samplingParams`, and `samplingParamsByThinkingLevel`) with sorted keys and hashes the result with SHA-256. `loadRouteApprovals()` reads the owner-edited JSON file (either an array or `{ approvals: [...] }`), discarding malformed entries and any record containing wildcard characters. `matchRouteApproval()` requires an exact fingerprint match, matching optional descriptor fields, `enabled !== false`, and exact agreement on runtime `buildId`, `strategyVersion`, and `serializerVersion`; a descriptor match with an older build or serializer yields `stale_build_or_serializer` rather than silently inheriting approval.

`RuntimeRouteSuspension` tracks warm-eligible cache health per fingerprint in memory. A warm-eligible hit at or above the cache-read threshold resets the consecutive-miss counter. Consecutive misses (low ratio or unreported usage) trip process-local suspension so further compactions in that process skip straight to standalone. Validation failures (`length_stop`, `tool_call_returned`, `empty_output`, `summary_too_large`, `invalid_stop_reason`) increment `validationFailures` without tripping suspension.

### Pure eligibility gauntlet and prefix verification

Inside `AgentSession._runDefaultCompaction`, `planCachedCompaction()` evaluates eligibility in strict order and returns the first failing `skipReason` without performing I/O:

1. **Feature enabled** (`disabled`) — `compaction.cached.enabled` must be true.
2. **Trigger** (`overflow`, `trigger_not_enabled`) — manual `/compact` and automatic `threshold` are eligible; `overflow` always uses standalone ([`OQ-CC3`](#why-its-this-way)).
3. **Route approval & suspension** (`route_unapproved`, `stale_build_or_serializer`, `trigger_not_enabled`, `route_suspended`).
4. **Captured live request** (`no_successful_request`, `route_or_thinking_mismatch`) — must match the current route fingerprint and thinking level.
5. **Warm evidence** (`no_cache_evidence`, `route_or_thinking_mismatch`) — last response must report positive `cacheRead` or `cacheWrite`; any warm refresh must belong to the same route.
6. **Freshness** (`cache_too_old`) — age since the latest of live capture or same-route `cacheWarmer.onWarmed` refresh must fit the resolved window: declared model TTL (`getPromptCacheTtlMs`), else approval-recorded `ttlMs`, else the conservative default freshness window ([`OQ-CC2`](#why-its-this-way)).
7. **Branch and tail** (`branch_or_tail_invalidated`) — no capture invalidation, unfinished tool turn, intervening user message, or branch-leaf drift.
8. **Window room** (`insufficient_room`) — estimated prefix + trailing instruction + summary output budget must fit `_workingWindow(model)`.
9. **Unique boundary anchor** (`no_unique_anchor`) — `extractBoundaryAnchor()` must find a text line in the first kept entry absent from earlier summarized messages (image-only or duplicate entries skip).
10. **Complete pricing & economics** (`incomplete_pricing`, `cached_cost_not_lower`) — `input`, `output`, and `cacheRead` prices must all be finite and positive (missing or zero prices are never treated as free), and estimated cached prompt microdollars must be strictly lower than estimated standalone prompt microdollars.

Before sending, `attemptCachedCompaction()` checks live context overrides for drift and runs `compareSerializedPrefix()` twice: once on the reconstructed candidate payload and again inside the wire `onPayload` hook (aborting via `PrefixMismatchAbortError` before network dispatch if any cache-affecting field differs). Only output-only fields (`max_tokens`, `max_output_tokens`, `stream`, `stream_options`) may differ; any other difference logs only a coarse `PrefixMismatchCategory` (`model`, `system_prompt`, `tools`, `routing`, `thinking`, `cache_control`, `messages_prefix`, `trailing_message`, `other`) and skips to standalone.

> [!WARNING]
> **Do not route cached attempts through `completeSummarization()`.** `completeSummarization()` forces `cacheRetention: "none"`, generates a fresh `sessionId`, and wraps `retryAssistantCall()`, which destroys prompt-cache reuse and violates the single-attempt rule. Cached attempts call `streamFn` directly with the captured `sessionId` and `cacheRetention`.

> [!WARNING]
> **Keep `purpose === "compaction_cached"` excluded in `sdk.ts`.** Letting a cached-summary request pass the live-turn guard re-arms `cacheWarmer` with the summary prompt and overwrites `LastRequestCapture`.

### Telemetry, offline report, and manual route probe

Every cached-compaction operation receives a UUID `correlationOperationId` threaded across `SummaryRequestBudget` (`summary_*` perf marks), `CachedCompactionTelemetryRecorder` JSONL records (`plan`, `attempt`, `outcome`, `probe`), `performanceCorrelation`, and `CompactionDetails.cachedSummary`.

- **`tools/cached-compaction-report.mjs`** reads one or more telemetry files/directories plus optional `--transport-dir` (`LocalPerformanceRecorder`) and `--sessions-dir` (session JSONL) inputs. It deduplicates cross-jail records by `(processRunId, bootId, recordId)`, computes `cacheRead / (input + cacheRead + cacheWrite)` over **warm-eligible attempts only**, separates predicted standalone, observed cached, and fallback costs (explicitly labelled as diagnostic estimates, not invoices), surfaces `coverage_gap` for unsupported transports without inventing latency, prints counts before p50/p90/p99 percentiles (gated by sample count), and flags suspended routes and validation failures.
- **`tools/cached-compaction-probe.mjs`** is strictly owner-invoked (`--fake` for deterministic offline scenarios, or explicit `--live --route <provider/selectorId>` for a disposable live session containing a real tool call, tool result, and reasoning turn). Passing requires exact prefix match, reported usage with cache-read ratio at or above the probe threshold, `stop` termination, zero tool calls, nonempty fitting output, and post-tool-result history. On pass it emits a content-free `probe` record and prints an owner-reviewable approval JSON snippet without writing any approval file.
- **A live probe exercises a compiled Pi, not TypeScript source.** `--pi-root <dir>` names the compiled `coding-agent` package to test, such as an installed one. Without it the probe uses `forks/pi/packages/coding-agent` in this checkout, which must be built and stamped first. The probe loads `<dir>/dist/core` by file URL, prints the package directory and build id to stderr before its first request, and sets the approval snippet's `buildId` to that build's stamped `buildDigest`. A match then holds only for that build; another digest fails `matchRouteApproval` with `stale_build_or_serializer`.
- **Refusals happen before any request and write no `probe` record.** The probe exits non-zero with `Error: <reason>` when the compiled output is missing (`no compiled output`), has no `buildDigest` (it never falls back to a commit or version), or will not load (the load error is quoted). `--pi-root` with `--fake` is a usage error (exit 2), because `--fake` runs from source and needs no build. `--json` stdout stays one JSON document; the Pi identity goes to stderr.

## Edge cases and failure modes

- **Prefix mismatch before send:** Skips with `prefix_mismatch` and the coarse mismatch category; zero provider requests sent; standalone compaction runs normally.
- **Provider error, timeout, or invalid summary after send:** Discards invalid output, preserves reported usage in the shared `SummaryRequestBudget`, records `attempt` telemetry, updates suspension or validation-failure counters, and falls back to standalone `compact()`. If standalone also fails, existing failure semantics and raw history are preserved.
- **User abort (`AbortSignal`):** Propagates abort with accumulated `SummaryRequestBudget` usage attached (`attachSummaryUsage`), leaving no new checkpoint.
- **Missing or unwritable telemetry directory / queue overflow:** Fails open, increments `health.writeFailures` or `health.dropped`, emits at most one stderr warning, and never blocks or alters compaction.
- **Unsupported transport APIs (e.g., `anthropic-messages`, `bedrock-converse-stream`):** Report surfaces `coverage_gap` rather than `0 ms` or invented timings.
- **Unreported usage on a valid summary:** Summary is still accepted (not unsafe), but the attempt counts as a warm-eligible miss toward `RuntimeRouteSuspension`.

## What this does not cover

- Append-only preserved-dialogue checkpoints or provider-native opaque checkpoints ([`OQ-CC1`](#why-its-this-way)).
- Early, idle, background, or pre-expiry compaction triggers, or changes to Pi's compaction trigger policy.
- Tool-result stubbing, context pruning, or external semantic-memory / recall stores.
- Automatic live probes, automatic route approval, or runtime modification of owner approval or settings files.
- Mid-conversation system/developer messages, `toolChoice` rewrites, or extension-managed production compaction.

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-CC1 | Produce standard Pi checkpoints only; keep checkpoint format, retained tail, branch behavior, and restore surfaces unchanged while making only summary generation cache-preserving. |
| OQ-CC2 | Use a conservative per-route freshness window when a route has no declared TTL (see [Current values](#current-values)), extended only by declared model TTL, owner-approved route evidence, or confirmed same-route warm refresh. |
| OQ-CC3 | Run cached summaries on both manual `/compact` and automatic `threshold` triggers for approved routes; always use standalone compaction for `overflow` recovery. |

## Current values

Verified at `b139a821a`. The prose above explains what each of these is for; this table is the only place the exact values themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Strategy / serializer / telemetry schema versions | `1` / `1` / `1` | `CACHED_COMPACTION_STRATEGY_VERSION`, `CACHED_COMPACTION_SERIALIZER_VERSION` in `cached-planner.ts`; `CACHED_TELEMETRY_SCHEMA_VERSION` in `cached-telemetry.ts` |
| Production request shape ID | `"trailing_user_message_v1"` | `cached-executor.ts`; `PRODUCTION_SHAPE_VARIANT` in `tools/cached-compaction-probe.mjs` |
| Default settings (`compaction.cached`) | `enabled: false`, `routesPath: undefined`, `telemetryDir: undefined` | `SETTINGS_DEFAULTS.compaction.cached` in `settings-defaults.ts` |
| Default route approvals path | `join(getAgentDir(), "cached-compaction-routes.json")` | `DEFAULT_ROUTES_FILENAME` / `resolveDefaultRoutesPath` in `cached-route.ts` |
| Default telemetry directory | `join(getAgentDir(), "work-control", <workspaceSlug>, "cached-compaction")` | `resolveCachedCompactionTelemetryDirectory` in `cached-telemetry.ts` |
| Telemetry env overrides | `PI_CACHED_COMPACTION_TELEMETRY=0` (disable), `PI_CACHED_COMPACTION_TELEMETRY_DIR` (absolute path) | `resolveCachedCompactionTelemetryDirectory` in `cached-telemetry.ts` |
| Default freshness window (undeclared TTL) | `5` minutes (`300_000` ms) | `DEFAULT_FRESHNESS_WINDOW_MS` in `cached-planner.ts` |
| Runtime warm cache-read suspension threshold | `0.80` (`80%`) | `WARM_CACHE_READ_RATIO_THRESHOLD` in `cached-route.ts` |
| Consecutive warm misses to suspend route | `2` | `CONSECUTIVE_MISS_SUSPENSION_LIMIT` in `cached-route.ts` |
| Route probe minimum cache-read ratio | `0.90` (`90%`) | `MIN_CACHE_READ_RATIO` in `tools/cached-compaction-probe.mjs` |
| Live probe default Pi root | `forks/pi/packages/coding-agent` (override with `--pi-root`) | `DEFAULT_PI_ROOT` in `tools/cached-compaction-probe.mjs` |
| Boundary anchor length bounds | max `160` chars, preferred min line `8` chars | `MAX_ANCHOR_LENGTH`, `PREFERRED_MIN_ANCHOR_LINE_LENGTH` in `cached-planner.ts` |
| Telemetry writer bounds | queue `128`, file `8 MiB`, retained `4` files, max age `7` days, max line `256 KiB`, exit drain `250` ms | `DEFAULT_MAX_QUEUED`, `DEFAULT_MAX_FILE_BYTES`, `DEFAULT_RETAINED_FILES`, `DEFAULT_MAX_AGE_MS`, `MAX_LINE_BYTES`, `DEFAULT_EXIT_BUDGET_MS` in `cached-telemetry.ts` |
| Report minimum percentile sample count | `5` | `DEFAULT_MIN_PERCENTILE_SAMPLES` in `tools/cached-compaction-report.mjs` |
