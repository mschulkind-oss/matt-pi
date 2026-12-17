---
title: "Cache-preserving compaction — Implementation Plan"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
depends-on:
  - ./cached-compaction.md
next: "Execute Tasks c1–c6 in tillr (c1 and c2 in parallel, then c3 and c4, then c5, then c6)."
tags: [pi, compaction, prompt-cache, telemetry, plan]
summary: "Build hand-off for docs/design/cached-compaction.md: core route identity and approval store, pure eligibility/prefix/anchor planner, content-free JSONL telemetry with correlation IDs, live payload capture and cached-summary execution with standalone fallback in forks/pi, offline report CLI, bounded route-probe harness, and docs/gates."
vantage:
  status-chip: true
---

# Implementation Plan: Cache-Preserving Compaction

**Status:** 2026-12-17. Completed against the repository tree; written against commit `ed5add940`.
**Settled design:** [`cached-compaction.md`](./cached-compaction.md) (`status: accepted`, rulings [`OQ-CC1`](./cached-compaction.md#decision-ledger), [`OQ-CC2`](./cached-compaction.md#decision-ledger), [`OQ-CC3`](./cached-compaction.md#decision-ledger)).

## Precedence (what wins when things disagree)

1. **The design doc wins on behavior.** If this plan implies different behavior, the plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** A moved line or renamed helper with the same role: follow the tree and record the adjustment in your commit and report.
3. **The plan is advice, and is the first thing to be wrong.** Never twist code to match an overtaken plan.

**Stop and report; do not commit** when any of these holds:

- the red test does not fail the way the task predicted;
- a file the task names is dirty with unrelated work;
- a symbol the task names is gone;
- the fix needs a file outside the task's fence;
- a gate fails outside the task's scope.

## Map

All core code lives in the `forks/pi` core fork series (not an extension package), because `session_before_compact` bypasses `_runDefaultCompaction`, `_assertCompactionFits`, `SummaryRequestBudget`, and summary settings.

| Path | Change |
| :--- | :--- |
| `forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts` | new — exact `RouteDescriptor`, canonical `computeRouteFingerprint`, read-only `RouteApprovalStore`, process-local `RuntimeRouteSuspension` |
| `forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts` | new — pure eligibility gauntlet (`planCachedCompaction`), `extractBoundaryAnchor`, content-free `compareSerializedPrefix`, strategy/serializer versions |
| `forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts` | new — append-only content-free JSONL writer (`plan`/`attempt`/`outcome`/`probe`), allowlist sanitizer, bounded rotation/pruning |
| `forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts` | new — in-memory `LastRequestCapture`, `buildCachedSummaryInstruction`, `attemptCachedCompaction` (one send, strict validation, usage handoff to fallback) |
| [`forks/pi/packages/coding-agent/src/core/compaction/index.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/index.ts) | update — re-export cached compaction types and helpers |
| [`forks/pi/packages/coding-agent/src/core/compaction/compaction.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/compaction.ts) | update — add optional `cachedSummary` to `CompactionDetails` (`~L59`) and accept shared `SummaryRequestBudget` in `compact()` (`~L1053`) |
| [`forks/pi/packages/coding-agent/src/core/compaction/summary-recovery.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/summary-recovery.ts) | update — accept optional `correlationOperationId?: string` on `SummaryRequestBudget` (`~L25`) and emit on `summary_*` `perfMark` records |
| [`forks/pi/packages/coding-agent/src/core/settings-schema.ts`](../../forks/pi/packages/coding-agent/src/core/settings-schema.ts) | update — add `cached` block to `CompactionSettingsSchema` (`~L43`, default `enabled: false`) |
| [`forks/pi/packages/coding-agent/src/core/settings-defaults.ts`](../../forks/pi/packages/coding-agent/src/core/settings-defaults.ts) | update — add default `compaction.cached` values (`enabled: false`, `routesPath: undefined`, `telemetryDir: undefined`) |
| [`forks/pi/packages/coding-agent/src/core/settings-manager.ts`](../../forks/pi/packages/coding-agent/src/core/settings-manager.ts) | update — add `getCachedCompactionSettings()` beside `getCompactionSettings()` (`~L963`) |
| [`forks/pi/packages/coding-agent/schemas/settings.schema.json`](../../forks/pi/packages/coding-agent/schemas/settings.schema.json) | generated — regenerate via `npm run generate:schemas` in `forks/pi/packages/coding-agent` |
| [`forks/pi/packages/coding-agent/src/core/sdk.ts`](../../forks/pi/packages/coding-agent/src/core/sdk.ts) | update — wire live `onPayload` capture into `streamFn` (`~L442`) and skip `cacheWarmer.start` / live capture overwrite when `purpose === "compaction_cached"` |
| [`forks/pi/packages/coding-agent/src/core/agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts) | update — invoke cached compaction attempt inside `_runDefaultCompaction` (`~L5643`), extend route freshness on `cacheWarmer.onWarmed` (`~L907`), persist `details.cachedSummary` |
| [`forks/pi/packages/ai/src/providers/faux.ts`](../../forks/pi/packages/ai/src/providers/faux.ts) | update — invoke `await options?.onPayload?.(payload, model)` before emitting stream so deterministic fake-provider tests exercise real payload capture |
| `forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts` | new — unit tests for route fingerprinting, approval lookup, suspension, anchor extraction, prefix diffing, and eligibility gauntlet |
| `forks/pi/packages/coding-agent/test/cached-compaction-telemetry.test.ts` | new — unit tests for JSONL allowlist, no-content guarantee, correlation IDs, fail-open writer, and bounded rotation |
| `forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts` | new — end-to-end `AgentSession` + faux-provider integration tests for manual/threshold/overflow, fallback, combined usage, warm refresh, and suspension |
| [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs) | update — register the three new `cached-compaction-*.test.ts` suites under `forks/pi` |
| `tools/cached-compaction-report.mjs` | new — offline read-only report CLI joining cached-compaction JSONL, session `details.cachedSummary`, and `LocalPerformanceRecorder` transport attempts |
| `tests/tools/cached-compaction-report.test.mjs` | new — unit/CLI tests for cross-jail dedup, warm-eligible-only ratio, cost separation, coverage gaps, and suspension flags |
| `tools/cached-compaction-probe.mjs` | new — owner-invoked bounded route-probe harness (deterministic `--fake` mode + explicit `--live --route` mode) |
| `tests/tools/cached-compaction-probe.test.mjs` | new — unit/CLI tests for pass/fail gates, tool-result history, no-auto-write approval, and abort handling |
| [`forks/pi/packages/coding-agent/docs/compaction.md`](../../forks/pi/packages/coding-agent/docs/compaction.md) | update — replace unconditional cache-write-disabled claim (`~L23`) with default-off opt-in cached summary docs |
| [`docs/design/cached-compaction.md`](./cached-compaction.md) | update — mark `stage: BUILT` and Decision Ledger `Built: Yes` in final verification task |
| [`docs/design/README.md`](./README.md) | update — reflect built state in final verification task |

## Reuse before you write

- **Single compaction choke point:** [`AgentSession._runDefaultCompaction`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts#L5643-L5692) already serves all three built-in triggers — manual `/compact` (`~L5794`), auto `threshold`/`overflow` (`~L6156`), and pre-prompt `threshold` (`~L1903`). Plug in there; never duplicate logic in the callers.
- **Fit validation & checkpoint persistence:** [`AgentSession._assertCompactionFits`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts#L1299-L1307) and `_workingWindow(model)` validate candidate summaries against the real boundary projection without mutating the session. Call it before accepting a cached summary.
- **Usage accounting:** [`SummaryRequestBudget`](../../forks/pi/packages/coding-agent/src/core/compaction/summary-recovery.ts#L25-L165), [`combineUsage`](../../forks/pi/packages/coding-agent/src/core/usage-totals.ts), and [`hasReportedUsage`](../../forks/pi/packages/coding-agent/src/core/usage-totals.ts#L32-L43). Pass the same `SummaryRequestBudget` from a failed cached attempt into standalone `compact()` so combined usage is recorded once on the checkpoint or via `attachSummaryUsage` on total failure.
- **Declared cache TTL:** [`getPromptCacheTtlMs`](../../forks/pi/packages/ai/src/cache-warming.ts#L55-L62) already resolves `model.promptCache[retention]` in milliseconds. Use it for declared TTL before falling back to route approval evidence or the 5-minute conservative default ([`OQ-CC2`](./cached-compaction.md#decision-ledger)).
- **JSONL writer pattern:** [`LocalPerformanceRecorder`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts#L62-L160) implements bounded async queueing, byte-capped file rotation, `process.once("exit")` synchronous drain, and fail-open warning behavior. Mirror its shape for `cached-telemetry.ts`; reuse [`resolvePerformanceDirectory`](../../forks/pi/packages/coding-agent/src/core/transport-recording.ts#L22-L41) conventions for default directory layout under `getAgentDir()`.
- **Correlation & build identity:** [`PerformanceCorrelationState`](../../forks/pi/packages/coding-agent/src/core/performance-correlation.ts#L4-L41) and [`runtimeBuildIdentity`](../../forks/pi/packages/coding-agent/src/core/runtime-build.ts#L2-L10) supply `operationId`/`logicalRequestId` and `forkCommit`/`buildDigest`/`origin`.
- **Virtual & `wireId` model resolution:** [`isVirtualModel`](../../forks/pi/packages/coding-agent/src/core/virtual-models.ts#L105-L107) and [`AgentSession._getSummarizationRequestAuth`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts#L992-L1016) already resolve virtual models (such as Floor) to physical models before summarization.
- **Zero-install Node test runner:** [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs) and [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs) run `node --experimental-strip-types --test` against `forks/pi/packages/coding-agent/test/*.test.ts` without installing `forks/pi/node_modules`. Mirror [`forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`](../../forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts#L1-L24).

## Traps

- **Trap 1 — `completeSummarization` forces `cacheRetention: "none"` and wraps `retryAssistantCall`.**
  *Symptom:* Every cached summary request misses cache and retries on error.
  **Constraint:** [`completeSummarization`](../../forks/pi/packages/coding-agent/src/core/compaction/compaction.ts#L674-L707) hardcodes `cacheRetention: "none"` and fresh `uuidv7()` `sessionId`. Cached attempts must call `streamFn` directly with the captured `sessionId`, `cacheRetention`, `systemPrompt`, `tools`, and `reasoning` — one attempt only at the compaction layer.
- **Trap 2 — `sdk.ts` starts `cacheWarmer` whenever `options?.sessionId === sessionManager.getSessionId()`.**
  *Symptom:* A cached-summary request re-arms `CacheWarmer` with the summary prompt and overwrites the live-turn capture.
  **Constraint:** In [`sdk.ts`](../../forks/pi/packages/coding-agent/src/core/sdk.ts#L464-L469), guard both `cacheWarmer.start(...)` and live payload capture so `options?.performanceCorrelation?.purpose === "compaction_cached"` never resets warming or replaces the captured live request.
- **Trap 3 — `faux.ts` does not call `options?.onPayload`.**
  *Symptom:* Faux-provider tests report `payload_capture_unavailable` even though all four real adapters (`openai-completions.ts:317`, `openai-responses.ts:213`, `openai-codex-responses.ts:298`, `anthropic-messages.ts:802`, `bedrock-converse-stream.ts:353`) call `options?.onPayload`.
  **Constraint:** Add `await options?.onPayload?.(payload, model)` in [`faux.ts`](../../forks/pi/packages/ai/src/providers/faux.ts) in Task `c3` before running session integration tests.
- **Trap 4 — `wireId` selectors share one wire model ID.**
  *Symptom:* Switching between two OpenRouter selectors sharing `deepseek/deepseek-v3.2` inherits warmth or approval from the wrong endpoint.
  **Constraint:** Route identity must hash `{ provider, selectorId, physicalModelId, wireId, api, baseUrl, compat }` (including `openRouterRouting.order`/`only`/`allow_fallbacks` from [`compat-schema.ts`](../../forks/pi/packages/ai/src/providers/compat-schema.ts#L297) and `samplingParams`), never `provider/wireId` alone.
- **Trap 5 — `schemas/settings.schema.json` is generated.**
  *Symptom:* Schema drift tests fail in `config-schemas.test.ts`.
  **Constraint:** Never hand-edit [`settings.schema.json`](../../forks/pi/packages/coding-agent/schemas/settings.schema.json); run `npm run generate:schemas` inside `forks/pi/packages/coding-agent` after editing [`settings-schema.ts`](../../forks/pi/packages/coding-agent/src/core/settings-schema.ts).
- **Trap 6 — Unsupported transports emit `coverage_gap`, not attempt timings.**
  *Symptom:* Report shows `0 ms` or NaN latency for Bedrock or Anthropic routes.
  **Constraint:** [`api-performance-recorder.ts`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts#L45-L56) lists `bedrock-converse-stream` and `anthropic-messages` in `unsupportedApis`. Surface `coverage_gap` explicitly; never fabricate transport timings.
- **Trap 7 — `vitest` is not pre-installed in a fresh lane worktree.**
  *Symptom:* `npx vitest` fails immediately because `forks/pi/node_modules` is absent until `tools/gate/pi-fork-typecheck.sh` runs offline `npm ci`.
  **Advice:** Write all new unit/integration tests using `node:test` + `node:assert/strict` and run them via `node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test ...` (and register in `tools/run-fork-units.mjs`), because that runs offline in <2s with zero install.
- **Trap 8 — `SummaryRequestBudget.operationId` is a process-local integer, not a UUID.**
  *Symptom:* `summary_*` marks cannot join cleanly to `LocalPerformanceRecorder` JSONL or `CompactionDetails`.
  **Advice:** Keep the numeric `operationId` field intact for backward compatibility and add an optional UUID `correlationOperationId` emitted alongside it on `summary_*` marks, telemetry records, and `details.cachedSummary`.

## Tasks

### Task c1: Route identity, approval store, settings schema, and pure eligibility/prefix/anchor planner

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `cached-route.ts` computes deterministic, exact `RouteDescriptor` fingerprints distinguishing `selectorId`, `physicalModelId`, `wireId`, `api`, `baseUrl`, and cache-affecting `compat` (including `openRouterRouting`), loads owner-edited approvals read-only without wildcards or inheritance, and tracks process-local suspension after 2 consecutive warm-eligible attempts with `cacheReadRatio < 0.80` or unreported usage (never auto-suspending on validation failures).
  - **c2:** `cached-planner.ts` implements pure `planCachedCompaction`, `extractBoundaryAnchor`, and content-free `compareSerializedPrefix` enforcing every condition in [`cached-compaction.md` §3.3](./cached-compaction.md#33-pure-eligibility-decision) in exact order, defaulting undeclared TTLs to a 5-minute freshness window ([`OQ-CC2`](./cached-compaction.md#decision-ledger)) and allowing `manual` + `threshold` while skipping `overflow` ([`OQ-CC3`](./cached-compaction.md#decision-ledger)).
  - **c3:** `settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts`, and regenerated `schemas/settings.schema.json` add default-off `compaction.cached` settings; `cached-compaction-planner.test.ts` and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled (do not re-open):**
  - Default-off globally; unlisted routes are never eligible; no wildcards, provider-wide, or base-model inheritance ([§4.1](./cached-compaction.md#41-approval-record)).
  - Standard Pi checkpoints only; retained tail and restore surfaces stay unchanged ([`OQ-CC1`](./cached-compaction.md#decision-ledger)).
  - Undeclared TTL uses a conservative 5-minute freshness window from last cache activity, extended only by declared TTL, route approval evidence, or confirmed same-route warm refresh ([`OQ-CC2`](./cached-compaction.md#decision-ledger)).
  - Manual `/compact` and automatic `threshold` compaction are eligible on approved routes; `overflow` always uses standalone ([`OQ-CC3`](./cached-compaction.md#decision-ledger)).
  - Missing or zero prices are never treated as free; missing pricing data skips ([§3.3](./cached-compaction.md#33-pure-eligibility-decision)).
- **Preconditions:** `git status -sb` clean; `forks/pi/packages/coding-agent/src/core/settings-schema.ts` has `CompactionSettingsSchema` at `~L43`. Stop and report if any precondition fails.
- **Tests first:** Create `forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts` and confirm it fails red before implementation:

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	computeRouteFingerprint,
	RuntimeRouteSuspension,
} from "../src/core/compaction/cached-route.ts";
import {
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
	compareSerializedPrefix,
	DEFAULT_FRESHNESS_WINDOW_MS,
	extractBoundaryAnchor,
	planCachedCompaction,
} from "../src/core/compaction/cached-planner.ts";

describe("cached-compaction route identity & planner", () => {
	it("distinguishes two wireId selectors with different openRouterRouting", () => {
		const base = {
			provider: "openrouter",
			wireId: "deepseek/deepseek-v3.2",
			api: "openai-completions",
			baseUrl: "https://openrouter.ai/api/v1",
			cost: { input: 0.27, output: 1.1, cacheRead: 0.027, cacheWrite: 0.27 },
			contextWindow: 128000,
			maxTokens: 8192,
		};
		const a = computeRouteFingerprint(
			{ ...base, id: "deepseek-v3.2-fireworks", compat: { openRouterRouting: { order: ["fireworks"], allow_fallbacks: false } } } as any,
			{ ...base, id: "deepseek-v3.2-fireworks", compat: { openRouterRouting: { order: ["fireworks"], allow_fallbacks: false } } } as any,
		);
		const b = computeRouteFingerprint(
			{ ...base, id: "deepseek-v3.2-together", compat: { openRouterRouting: { order: ["together"], allow_fallbacks: false } } } as any,
			{ ...base, id: "deepseek-v3.2-together", compat: { openRouterRouting: { order: ["together"], allow_fallbacks: false } } } as any,
		);
		assert.notEqual(a.fingerprint, b.fingerprint);
	});

	it("skips overflow, enforces 5m default freshness, rejects missing pricing, and suspends after 2 warm misses", () => {
		const susp = new RuntimeRouteSuspension();
		assert.equal(susp.isSuspended("fp-1"), false);
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.5, usageReported: true }), false);
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.4, usageReported: true }), true);
		assert.equal(susp.isSuspended("fp-1"), true);

		const overflow = planCachedCompaction({
			enabled: true,
			trigger: "overflow",
			nowMs: 1_000_000,
			route: { fingerprint: "fp-2", routeId: "openrouter/r1", provider: "openrouter", api: "openai-completions", selectorId: "r1", physicalModelId: "r1", wireId: "w1" },
			approval: { approvalId: "a1", routeFingerprint: "fp-2", buildId: "b1", strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION, serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION, triggers: ["manual", "threshold"] },
			buildId: "b1",
			suspended: false,
		} as any);
		assert.equal(overflow.eligible, false);
		assert.equal(overflow.skipReason, "overflow");
		assert.equal(DEFAULT_FRESHNESS_WINDOW_MS, 5 * 60 * 1000);
	});

	it("classifies prefix mismatch without leaking payload content and rejects image-only anchors", () => {
		const diff = compareSerializedPrefix(
			{ model: "m1", system: "SECRET_PROMPT_1", tools: [{ name: "bash" }], messages: [{ role: "user", content: "SECRET_MSG" }] },
			{ model: "m1", system: "SECRET_PROMPT_2", tools: [{ name: "bash" }], messages: [{ role: "user", content: "SECRET_MSG" }, { role: "user", content: "summarize" }] },
		);
		assert.equal(diff.matched, false);
		assert.equal(diff.mismatchCategory, "system_prompt");
		assert.equal(JSON.stringify(diff).includes("SECRET_PROMPT"), false);

		const imgOnly = extractBoundaryAnchor(
			{ id: "e2", type: "message", message: { role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }] } } as any,
			[],
		);
		assert.equal(imgOnly, undefined);
	});
});
```

Red command:
```bash
node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts
```

- **Change:**
  - Create `forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts` with pure `computeRouteFingerprint`, read-only `loadRouteApprovals` / `matchRouteApproval`, and `RuntimeRouteSuspension` (reset consecutive-miss counter on any warm-eligible hit `>= 0.80`; ignore validation failures for suspension).
  - Create `forks/pi/packages/coding-agent/src/core/compaction/cached-planner.ts` with pure `planCachedCompaction`, `extractBoundaryAnchor`, `compareSerializedPrefix` (compares normalized model/system/tools/routing/thinking/cache fields and message prefix `0..N-1` while permitting only the single appended trailing `user` message at index `N`), and fixed-point micro-dollar cost estimator.
  - Update [`settings-schema.ts`](../../forks/pi/packages/coding-agent/src/core/settings-schema.ts#L43-L56), [`settings-defaults.ts`](../../forks/pi/packages/coding-agent/src/core/settings-defaults.ts#L9-L20), [`settings-manager.ts`](../../forks/pi/packages/coding-agent/src/core/settings-manager.ts#L963-L976), regenerate [`settings.schema.json`](../../forks/pi/packages/coding-agent/schemas/settings.schema.json) via `npm run generate:schemas`, export from [`compaction/index.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/index.ts), and add the test to [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs#L152-L160).
- **Gates:**
  - `node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts`
  - `npm run test:fork-units -- --fork pi`
  - `bash tools/gate/pi-fork-typecheck.sh`
- **Fences:** Tier-3 boundary (checked by diff review): only `cached-route.ts`, `cached-planner.ts`, `compaction/index.ts`, `settings-{schema,defaults,manager}.ts`, `schemas/settings.schema.json`, `cached-compaction-planner.test.ts`, and `tools/run-fork-units.mjs`. Do not touch `agent-session.ts`, `sdk.ts`, or `faux.ts`.
- **Commit:** `feat(compaction): add cached-compaction route identity, approvals, settings, and pure planner`
- **Report:** Paste the red command output, green gate outputs, and any schema generator notes.

---

### Task c2: Content-free telemetry recorder and correlation ID plumbing

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `cached-telemetry.ts` writes append-only content-free JSONL records for all four families (`plan`, `attempt`, `outcome`, `probe`) with strict field allowlists, schema/build/strategy/serializer versions, monotonic + UTC timestamps, process/boot/random IDs, bounded byte rotation + age pruning, and fail-open behavior on unwritable directories.
  - **c2:** `SummaryRequestBudget` (`summary-recovery.ts`) accepts an optional `correlationOperationId?: string` emitted on `summary_*` `perfMark` events without breaking existing numeric `operationId`, and `CompactionDetails` (`compaction.ts`) adds optional content-free `cachedSummary?: CachedSummaryCheckpointDetails`.
  - **c3:** `cached-compaction-telemetry.test.ts` (including allowlist content-leak assertions, fail-open write failure, and rotation cap) and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled (do not re-open):**
  - Never log prompts, messages, tool names/arguments/results, summary text, headers, URLs with query strings, credentials, workspace paths, `cwd`, raw provider error messages, or content-derived hashes ([§5.3](./cached-compaction.md#53-privacy-failure-and-limits)).
  - Telemetry failure is fail-open for compaction and emits at most a process-local warning ([§5.3](./cached-compaction.md#53-privacy-failure-and-limits)).
  - `details.cachedSummary` persists final strategy, route/approval, attempt outcome, fallback reason, correlation ID, and combined usage without content ([§5.3](./cached-compaction.md#53-privacy-failure-and-limits)).
- **Preconditions:** `git status -sb` clean; `api-performance-recorder.ts` and `summary-recovery.ts` unchanged from `ed5add940`.
- **Tests first:** Create `forks/pi/packages/coding-agent/test/cached-compaction-telemetry.test.ts` and confirm red:

```ts
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	CachedCompactionTelemetryRecorder,
	sanitizeTelemetryRecord,
} from "../src/core/compaction/cached-telemetry.ts";

describe("cached-compaction content-free telemetry", () => {
	it("strips non-allowlisted fields and never persists secrets, prompts, or paths", async () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-tel-"));
		try {
			const rec = new CachedCompactionTelemetryRecorder(dir, { maxFileBytes: 4096, retainedFiles: 2 });
			rec.recordPlan({
				correlationOperationId: "op-uuid-1",
				sessionId: "sess-1",
				routeId: "openrouter/r1",
				trigger: "manual",
				eligible: false,
				skipReason: "route_unapproved",
				// Attempted disallowed fields that must be stripped:
				prompt: "TOP_SECRET_PROMPT",
				cwd: "/home/matt/secret-repo",
				rawError: "Bearer sk-live-secret",
			} as any);
			await rec.flush();
			const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(files.length, 1);
			const raw = readFileSync(join(dir, files[0]), "utf8");
			assert.equal(raw.includes("TOP_SECRET_PROMPT"), false);
			assert.equal(raw.includes("secret-repo"), false);
			assert.equal(raw.includes("sk-live-secret"), false);
			const parsed = JSON.parse(raw.trim());
			assert.equal(parsed.recordKind, "plan");
			assert.equal(parsed.correlationOperationId, "op-uuid-1");
			assert.equal(parsed.skipReason, "route_unapproved");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails open when directory is unwritable and rotates within maxFileBytes", async () => {
		const bad = new CachedCompactionTelemetryRecorder("/proc/nonexistent/cached-compaction");
		assert.doesNotThrow(() => {
			bad.recordOutcome({
				correlationOperationId: "op-2",
				sessionId: "sess-2",
				outcome: "skipped",
				reason: "disabled",
			} as any);
		});
		await bad.flush();
		assert.ok(bad.health.writeFailures >= 1);
		assert.equal(typeof sanitizeTelemetryRecord, "function");
	});
});
```

Red command:
```bash
node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-telemetry.test.ts
```

- **Change:**
  - Create `forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts` mirroring [`LocalPerformanceRecorder`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts#L62-L160) with `CachedCompactionTelemetryRecorder`, per-record-kind allowlist projection (`sanitizeTelemetryRecord`), process/boot/build identity from [`runtimeBuildIdentity`](../../forks/pi/packages/coding-agent/src/core/runtime-build.ts), bounded rotation (`maxFileBytes`, `retainedFiles`, 7-day age pruning), and `process.once("exit")` synchronous drain.
  - Update [`summary-recovery.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/summary-recovery.ts#L25-L73) to accept optional `correlationOperationId?: string` in `SummaryRequestBudget` constructor and emit it on `summary_operation_start`, `summary_stage_start`, `summary_request_start`, `summary_request_end`, and `summary_operation_end`.
  - Update [`compaction.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/compaction.ts#L59-L63) to add optional `cachedSummary?: CachedSummaryCheckpointDetails` to `CompactionDetails`, and allow an optional shared `budget?: SummaryRequestBudget` parameter on `compact()` (`~L1053`) so a failed cached attempt and standalone fallback share one budget.
  - Register `cached-compaction-telemetry.test.ts` in [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs#L152-L160).
- **Gates:**
  - `node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-telemetry.test.ts`
  - `npm run test:fork-units -- --fork pi`
  - `bash tools/gate/pi-fork-typecheck.sh`
- **Fences:** Tier-3 boundary: only `cached-telemetry.ts`, `summary-recovery.ts`, `compaction.ts` (`CompactionDetails` + `budget` param), `compaction/index.ts`, `cached-compaction-telemetry.test.ts`, and `tools/run-fork-units.mjs`. Do not alter standalone summarization prompt or recovery behavior.
- **Commit:** `feat(compaction): add content-free cached-compaction telemetry and correlation plumbing`
- **Report:** Paste red command output, green gate outputs, and confirmed JSONL field allowlist summary.

---

### Task c3: Live request capture, cached-summary executor, and `AgentSession` integration

- **After:** c1, c2
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `cached-executor.ts` captures the last successful live request in memory (never persisted), builds the trailing user-only summary instruction with the unique boundary anchor (never a mid-conversation `system` or `developer` message), verifies exact prefix match before sending, sends at most one cached-summary request preserving `sessionId`/`cacheRetention`/`tools`/`systemPrompt`/`reasoning`, and strictly rejects non-`stop`, tool-call, empty, or over-window responses.
  - **c2:** `sdk.ts` captures live `onPayload` payloads and excludes `purpose === "compaction_cached"` from resetting `cacheWarmer` or overwriting live capture; `agent-session.ts` wires cached compaction into `_runDefaultCompaction` with seamless fallback to standalone `compact()`, combined usage recorded once, route-matched `cacheWarmer.onWarmed` freshness extension, and `details.cachedSummary` persistence; `faux.ts` invokes `options?.onPayload`.
  - **c3:** `cached-compaction-session.test.ts` proves all design invariants end-to-end (disabled/unapproved byte-identical, manual + threshold cached hit, overflow skip, prefix-mismatch pre-send skip, no system message inserted, bad-output fallback with single combined usage, warm refresh extends freshness, 2 warm misses suspend route) and all gates pass.
- **Settled (do not re-open):**
  - Append exactly one trailing `user` message; never insert a mid-conversation `system` or `developer` message; never rewrite `toolChoice` ([§3.2](./cached-compaction.md#32-request-shape)).
  - Prefix mismatch skips before sending and logs only mismatch category ([§3.2](./cached-compaction.md#32-request-shape)).
  - One cached-summary attempt only; on post-send failure, discard invalid output, retain reported usage, run existing bounded standalone fallback, and persist combined usage once ([§3.4](./cached-compaction.md#34-effectful-attempt-and-outcome)).
  - Standard Pi checkpoint format, `firstKeptEntryId`, and retained tail stay unchanged ([`OQ-CC1`](./cached-compaction.md#decision-ledger)).
- **Preconditions:** Tasks `c1` and `c2` landed; `git status -sb` clean.
- **Tests first:** Create `forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts` and confirm red:

```ts
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildCachedSummaryInstruction,
	LastRequestCapture,
	attemptCachedCompaction,
} from "../src/core/compaction/cached-executor.ts";

describe("cached-compaction executor & session invariants", () => {
	it("appends one trailing user message with boundary anchor and never inserts a system message", () => {
		const msg = buildCachedSummaryInstruction({
			boundaryAnchor: "ANCHOR_FIRST_KEPT_LINE",
			customInstructions: "Focus on API changes",
		});
		assert.equal(msg.role, "user");
		const text = typeof msg.content === "string" ? msg.content : msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
		assert.ok(text.includes("ANCHOR_FIRST_KEPT_LINE"));
		assert.ok(text.includes("Focus on API changes"));
		assert.match(text, /do not call (any )?tools/i);
	});

	it("skips before send on prefix mismatch and falls back with combined usage on tool-call response", async () => {
		let sentRequests = 0;
		const capture = new LastRequestCapture();
		capture.recordLiveSuccess({
			branchLeafId: "leaf-1",
			routeFingerprint: "fp-1",
			thinkingLevel: "low",
			cacheRetention: "short",
			sessionId: "sess-1",
			serializedPayload: { model: "m1", system: "SYS_A", tools: [{ name: "read" }], messages: [{ role: "user", content: "hi" }] },
			contextSnapshot: { systemPrompt: "SYS_A", tools: [{ name: "read" } as any], messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] },
			usage: { input: 100, output: 50, cacheRead: 900, cacheWrite: 0, totalTokens: 1050, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			capturedAtMs: 1_000,
		});
		const res = await attemptCachedCompaction({
			capture,
			candidatePayloadMutator: (p: any) => ({ ...p, system: "SYS_DRIFTED" }),
			streamFn: async () => {
				sentRequests++;
				throw new Error("must not send on prefix mismatch");
			},
		} as any);
		assert.equal(res.outcome, "skipped");
		assert.equal(res.reason, "prefix_mismatch");
		assert.equal(sentRequests, 0);
	});
});
```

Red command:
```bash
node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts
```

- **Change:**
  - Create `forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts` with `LastRequestCapture` (in-memory only; invalidated on branch/model/thinking/tool/prompt change; `recordWarmRefresh(routeFingerprint, atMs)`), `buildCachedSummaryInstruction`, and `attemptCachedCompaction` (rebuilds next-turn continuation via the session's `onPayload` chain, checks `compareSerializedPrefix` before sending, sends once via `streamFn` with `performanceCorrelation.purpose = "compaction_cached"` and captured `sessionId`/`cacheRetention`, validates `stopReason === "stop"` + no `toolCall` + nonempty + fits callback, records `SummaryRequestBudget`, telemetry, and `RuntimeRouteSuspension`).
  - Update [`forks/pi/packages/ai/src/providers/faux.ts`](../../forks/pi/packages/ai/src/providers/faux.ts) to call `await options?.onPayload?.(payload, model)` before streaming.
  - Update [`forks/pi/packages/coding-agent/src/core/sdk.ts`](../../forks/pi/packages/coding-agent/src/core/sdk.ts#L442-L520) to attach `LastRequestCapture` to the live `onPayload` / response path and pass it into `AgentSession`, guarding `cacheWarmer.start(...)` and live capture against `purpose === "compaction_cached"`.
  - Update [`forks/pi/packages/coding-agent/src/core/agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts#L5643-L5692) (`_runDefaultCompaction`, `cacheWarmer.onWarmed` at `~L907`, and branch/model change invalidation) to run `attemptCachedCompaction`, fall back to `compact(..., sharedBudget)` on skip or post-send failure, append `formatFileOperations`, and attach `details.cachedSummary`.
  - Expand `cached-compaction-session.test.ts` with full `AgentSession` + faux-provider tests covering every acceptance invariant in [`cached-compaction.md` §8](./cached-compaction.md#8-acceptance-and-sequence), and register it in [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs#L152-L160).
- **Gates:**
  - `node --experimental-strip-types --import tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts`
  - `npm run test:fork-units -- --fork pi`
  - `bash tools/gate/pi-fork-typecheck.sh`
- **Fences:** Tier-3 boundary: only `cached-executor.ts`, `compaction/index.ts`, `sdk.ts`, `agent-session.ts`, `packages/ai/src/providers/faux.ts`, `cached-compaction-session.test.ts`, and `tools/run-fork-units.mjs`. Do not modify `session-manager.ts` entry formats or `cache-warmer.ts` timer policy.
- **Commit:** `feat(compaction): wire live payload capture and cache-preserving summary execution`
- **Report:** Paste red command output, green gate outputs, and confirm zero `system` messages and zero extra sends on prefix mismatch.

---

### Task c4: Offline telemetry and route-health report CLI

- **After:** c2
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `tools/cached-compaction-report.mjs` reads one or more cached-compaction JSONL files/directories, optional session JSONL files (`details.cachedSummary`), and optional `LocalPerformanceRecorder` transport-attempt directories, deduplicating cross-jail records by `(processRunId, bootId, recordId)`.
  - **c2:** Report computes `cacheRead / (input + cacheRead + cacheWrite)` over **warm-eligible attempts only** (never conflated with skips or cold starts), separates predicted standalone vs. observed cached vs. fallback costs (labelled as estimates), surfaces `coverage_gap` for unsupported transports without inventing timings, prints counts before p50/p90/p99 latency, flags suspended routes and validation-failure counts, and supports `--json` and self-teaching `--help`.
  - **c3:** `tests/tools/cached-compaction-report.test.mjs` and `npm run test:tools` pass.
- **Settled (do not re-open):**
  - Read-only; never mutates approval state, never presents estimates as invoices, and never ranks routes on incomparable workloads ([§3.1](./cached-compaction.md#31-terms-and-ownership), [§5.2](./cached-compaction.md#52-performance-measurements)).
  - No database, daemon, or network collector required ([§5.2](./cached-compaction.md#52-performance-measurements)).
- **Preconditions:** Task `c2` landed; `git status -sb` clean.
- **Tests first:** Create `tests/tools/cached-compaction-report.test.mjs` and confirm red:

```js
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildCachedCompactionReport } from "../../tools/cached-compaction-report.mjs";

describe("cached-compaction-report", () => {
	it("deduplicates cross-jail records and computes cache-read ratio over warm-eligible attempts only", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-rep-"));
		try {
			const dupAttempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "r-1",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/r1",
				trigger: "manual",
				warmEligible: true,
				stopReason: "stop",
				validationResult: "accepted",
				usageReported: true,
				usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 120 },
				elapsedMs: 420,
			});
			const skippedPlan = JSON.stringify({
				schemaVersion: 1,
				recordKind: "plan",
				recordId: "r-2",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/r1",
				trigger: "overflow",
				eligible: false,
				skipReason: "overflow",
			});
			writeFileSync(join(dir, "a.jsonl"), `${dupAttempt}\n${skippedPlan}\n`);
			writeFileSync(join(dir, "b.jsonl"), `${dupAttempt}\n`);

			const report = buildCachedCompactionReport({ inputs: [dir] });
			const route = report.routes["openrouter/r1"];
			assert.equal(route.warmEligibleAttempts, 1);
			assert.equal(route.skipsByReason.overflow, 1);
			assert.equal(route.warmCacheReadRatio, 0.9);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
```

Red command:
```bash
node --test tests/tools/cached-compaction-report.test.mjs
```

- **Change:**
  - Create `tools/cached-compaction-report.mjs` (executable Node ESM CLI with exported pure `buildCachedCompactionReport` and `formatReportText` functions, `--help`, `--json`, `--transport-dir`, `--sessions-dir`, and positional log paths/dirs).
  - Create `tests/tools/cached-compaction-report.test.mjs` covering cross-jail dedup, warm-eligible-only ratio, cost-estimate labelling, `coverage_gap` attribution, small-sample percentile gating, and suspension/validation-failure reporting.
- **Gates:**
  - `node --test tests/tools/cached-compaction-report.test.mjs`
  - `npm run test:tools`
- **Fences:** Tier-3 boundary: only `tools/cached-compaction-report.mjs` and `tests/tools/cached-compaction-report.test.mjs`. Read-only; never write to settings or approval files.
- **Commit:** `feat(tools): add offline cached-compaction telemetry and route-health report CLI`
- **Report:** Paste red command output, green gate outputs, and sample `--help` output.

---

### Task c5: Bounded manual route-probe harness (fake + explicit live mode)

- **After:** c1, c2, c3
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `tools/cached-compaction-probe.mjs` is strictly owner-invoked (refuses live execution without explicit `--live --route <provider/selectorId>`), runs a disposable session containing a real tool call + tool result and native reasoning on the exact pinned route, and evaluates all [`cached-compaction.md` §4.2](./cached-compaction.md#42-verification-before-approval) pass gates (exact prefix match, `>= 90%` cache-read ratio with reported usage, `stopReason === "stop"`, no tool calls, nonempty fitting output, post-tool-result history).
  - **c2:** Emits a content-free `probe` JSONL record via `CachedCompactionTelemetryRecorder` and prints an owner-reviewable approval JSON snippet on pass without ever mutating owner approval files; supports `--fake` deterministic mode and clean `AbortSignal` / `SIGINT` cancellation.
  - **c3:** `tests/tools/cached-compaction-probe.test.mjs` and `npm run test:tools` pass.
- **Settled (do not re-open):**
  - Verification never runs automatically at startup, on a timer, or from routine compaction, and never uses a production conversation ([§4.2](./cached-compaction.md#42-verification-before-approval)).
  - Only the production one-user-message shape can approve a route; failed probes are recorded and never create an approval ([§4.2](./cached-compaction.md#42-verification-before-approval)).
- **Preconditions:** Tasks `c1`, `c2`, `c3` landed; `git status -sb` clean.
- **Tests first:** Create `tests/tools/cached-compaction-probe.test.mjs` and confirm red:

```js
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runRouteProbe } from "../../tools/cached-compaction-probe.mjs";

describe("cached-compaction-probe", () => {
	it("passes on fake cached provider meeting >=90% cache read after tool result and fails on low ratio or tool call", async () => {
		const pass = await runRouteProbe({ mode: "fake", fakeScenario: "pass" });
		assert.equal(pass.passed, true);
		assert.ok(pass.cacheReadRatio >= 0.9);
		assert.equal(pass.postToolResult, true);
		assert.ok(pass.approvalSnippet);

		const low = await runRouteProbe({ mode: "fake", fakeScenario: "low_cache_ratio" });
		assert.equal(low.passed, false);
		assert.equal(low.failClass, "cache_ratio_below_threshold");
		assert.equal(low.approvalSnippet, undefined);

		const toolCall = await runRouteProbe({ mode: "fake", fakeScenario: "tool_call" });
		assert.equal(toolCall.passed, false);
		assert.equal(toolCall.failClass, "tool_call_returned");
	});
});
```

Red command:
```bash
node --test tests/tools/cached-compaction-probe.test.mjs
```

- **Change:**
  - Create `tools/cached-compaction-probe.mjs` (Node ESM CLI with `--help`, `--fake`, `--live --route <provider/selectorId>`, `--json`, `--telemetry-dir`; refuses `--live` without `--route`; wires `SIGINT` to `AbortController`; imports core planner/route/telemetry helpers via `tests/helpers/pi-sdk-resolver.mjs` or `--experimental-strip-types`).
  - Create `tests/tools/cached-compaction-probe.test.mjs` testing `pass`, `low_cache_ratio`, `prefix_mismatch`, `tool_call`, `unreported_usage`, `aborted`, and refusal when `--live` lacks `--route`.
- **Gates:**
  - `node --test tests/tools/cached-compaction-probe.test.mjs`
  - `npm run test:tools`
- **Fences:** Tier-3 boundary: only `tools/cached-compaction-probe.mjs` and `tests/tools/cached-compaction-probe.test.mjs`. Never run a live network/provider request during automated tests.
- **Commit:** `feat(tools): add bounded manual route-probe harness for cached compaction`
- **Report:** Paste red command output, green gate outputs, and confirm zero live network calls occurred in tests.

---

### Task c6: Update compaction docs, run full verification gates, and mark `cached-compaction` BUILT

- **After:** c3, c4, c5
- **Seat:** verify
- **Waits on questions:** none
- **Criteria:**
  - **c1:** [`forks/pi/packages/coding-agent/docs/compaction.md`](../../forks/pi/packages/coding-agent/docs/compaction.md#L23) is updated so its behavioral claim accurately describes default-off opt-in cached compaction on approved routes alongside standalone compaction.
  - **c2:** [`docs/design/cached-compaction.md`](./cached-compaction.md) is updated to `stage: BUILT` with Decision Ledger `Built: Yes` for [`OQ-CC1`](./cached-compaction.md#decision-ledger)–[`OQ-CC3`](./cached-compaction.md#decision-ledger), and [`docs/design/README.md`](./README.md) reflects the built status.
  - **c3:** Full verification gates (`bash tools/gate/pi-fork-typecheck.sh`, `npm run test:fork-units -- --fork pi`, `npm run test:tools`, `npm run test:forks`, `npm run test:patch-series`, and `uvx vantage-check docs/design/cached-compaction.md docs/design/cached-compaction-plan.md docs/design/README.md`) exit `0`.
- **Settled (do not re-open):** Feature remains disabled by default; no production route is approved by this task ([§8](./cached-compaction.md#8-acceptance-and-sequence)).
- **Preconditions:** Tasks `c1`–`c5` landed; `git status -sb` clean.
- **Tests first:** None (doc + integration verification task; all behavioral tests landed in Tasks `c1`–`c5`).
- **Change:**
  - Update [`forks/pi/packages/coding-agent/docs/compaction.md`](../../forks/pi/packages/coding-agent/docs/compaction.md#L23) to qualify the standalone cache-write-disabled sentence and document the opt-in cached-summary path, route approval requirement, and fallback guarantee.
  - Update [`docs/design/cached-compaction.md`](./cached-compaction.md) (`stage: BUILT`, Decision Ledger `Built: Yes`) and [`docs/design/README.md`](./README.md).
- **Gates:**
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi`
  - `npm run test:tools`
  - `npm run test:forks`
  - `npm run test:patch-series`
  - `uvx vantage-check docs/design/cached-compaction.md docs/design/cached-compaction-plan.md docs/design/README.md`
  - `uvx vantage-check index`
- **Fences:** Tier-3 boundary: documentation updates only unless a gate reveals a real integration defect in `c1`–`c5`.
- **Commit:** `docs(compaction): document cached compaction and mark design built`
- **Report:** Paste the output of all seven gates above.

## Ships with

- **Unit tests:**
  - `forks/pi/packages/coding-agent/test/cached-compaction-planner.test.ts` — route fingerprint collisions (`wireId`, `openRouterRouting`, virtual models), approval staleness (build/strategy/serializer), 2-miss suspension vs. non-suspending validation failures, every skip reason in [`cached-compaction.md` §3.3](./cached-compaction.md#33-pure-eligibility-decision), 5-minute default freshness + warm refresh + declared TTL, missing/zero pricing skip, image-only anchor skip, content-free prefix mismatch classification.
  - `forks/pi/packages/coding-agent/test/cached-compaction-telemetry.test.ts` — all 4 record kinds, allowlist stripping of prompts/paths/credentials/raw errors, `correlationOperationId` join, fail-open write errors, bounded byte rotation.
  - `tests/tools/cached-compaction-report.test.mjs` — cross-jail dedup, warm-eligible-only ratio, predicted vs. observed vs. fallback cost estimates, `coverage_gap` handling, suspension flags.
  - `tests/tools/cached-compaction-probe.test.mjs` — pass/fail classes, post-tool-result history, no-auto-write approval, abort cancellation, `--live` without `--route` refusal.
- **Integration tests:**
  - `forks/pi/packages/coding-agent/test/cached-compaction-session.test.ts` — full `AgentSession` + faux-provider runs proving disabled/unapproved byte-identical behavior, manual `/compact` and auto-threshold cached hits, overflow standalone skip, pre-send prefix mismatch skip, zero mid-conversation system messages, tool-call/length/empty rejection + single combined-usage standalone fallback, warm-refresh freshness extension, and 2-miss suspension.
- **Existing tests to preserve (no rewrites expected):**
  - [`forks/pi/packages/coding-agent/test/compaction-bounded-recovery.test.ts`](../../forks/pi/packages/coding-agent/test/compaction-bounded-recovery.test.ts), [`forks/pi/packages/coding-agent/test/suite/agent-session-compaction.test.ts`](../../forks/pi/packages/coding-agent/test/suite/agent-session-compaction.test.ts), and [`forks/pi/packages/coding-agent/test/config-schemas.test.ts`](../../forks/pi/packages/coding-agent/test/config-schemas.test.ts) must stay green unchanged because the feature is default-off.
- **Docs describing the old behavior:**
  - [`forks/pi/packages/coding-agent/docs/compaction.md`](../../forks/pi/packages/coding-agent/docs/compaction.md#L23) — currently claims summarization requests always disable prompt-cache writes.
  - Checked [`docs/reference/scroll-stability.md`](../reference/scroll-stability.md), [`docs/reference/status-bar.md`](../reference/status-bar.md), and [`docs/reference/self-profiling-harness.md`](../reference/self-profiling-harness.md): none make behavioral claims invalidated by cached summary generation.
- **Config, schema, and observable surfaces:**
  - `compaction.cached` (`enabled: false` default, optional `routesPath`, optional `telemetryDir`) in `settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts`, and regenerated `schemas/settings.schema.json`.
  - Default owner-edited approval file: `~/.pi/agent/cached-compaction-routes.json` (read-only at runtime).
  - Default telemetry directory: `~/.pi/agent/work-control/<workspaceSlug>/cached-compaction/` (parallel to `transport-attempts/`).
  - Persisted checkpoint field: `CompactionEntry.details.cachedSummary` (content-free).
- **Judgement boundaries:**
  - **Cheap and yours:** internal helper factoring, JSONL filename timestamp format, micro-dollar rounding helper, and human table formatting in `cached-compaction-report.mjs`.
  - **Stop and ask:** changing any default to enabled-by-default, approving a live route automatically, persisting raw payloads/prompts to disk, or altering `CompactionEntry` top-level fields.

## Don't

- **Don't implement cached compaction as a `session_before_compact` extension** — extension results bypass `_runDefaultCompaction`, `SummaryRequestBudget`, and bounded recovery ([§1](./cached-compaction.md#1-recommendation)).
- **Don't insert a mid-conversation `system` or `developer` message or rewrite `toolChoice`** — both can invalidate provider prompt-cache keys ([§3.2](./cached-compaction.md#32-request-shape)).
- **Don't route cached attempts through `completeSummarization`** — it hardcodes `cacheRetention: "none"` and wraps `retryAssistantCall` ([Trap 1](#traps)).
- **Don't persist captured request payloads or log mismatch diffs with content** — capture stays strictly in memory and mismatch logs record only enum categories ([§5.3](./cached-compaction.md#53-privacy-failure-and-limits)).
- **Don't add a second cache warmer or pre-expiry compaction timer** — reuse `cacheWarmer.onWarmed` for same-route freshness extension only ([§2](./cached-compaction.md#2-goals-and-non-goals)).
- **Don't add append-only preserved-dialogue checkpoints or provider-native opaque checkpoints** — explicitly deferred by [`OQ-CC1`](./cached-compaction.md#decision-ledger).
