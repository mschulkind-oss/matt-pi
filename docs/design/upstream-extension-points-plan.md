---
title: "Upstream extension points — Implementation Plan"
date: 2026-12-18
status: accepted
stage: DECIDED
planning-actions: none
depends-on:
  - upstream-extension-points.md
next: "Execute Task s1a (move B1 transcript heuristics out of forks/pi) and Task s1b (extract /model-info into extensions/)."
tags: [pi, forks, extensions, upstream, plan]
summary: "Tree-grounded implementation plan for extracting movable forks/pi features (B1–B5, B7, B8) behind thin hooks (H1, H2, H4, H5) under OQ-EP1=A, OQ-EP2=A, OQ-EP3=A, and CI patch/* auto-projection."
vantage:
  status-chip: true
---

# Upstream extension points — Implementation Plan

**Status:** 2026-12-18. Completed against the repository tree, written against `79e0a2c53`.
**Design:** [upstream-extension-points.md](upstream-extension-points.md) (settled rulings in [Decision Ledger](upstream-extension-points.md#decision-ledger): [OQ-EP1](upstream-extension-points.md#decision-ledger) = A local extraction first, [OQ-EP2](upstream-extension-points.md#decision-ledger) = A move B7 + B8 including `stream-gap-logger.ts` and `scroll-drift-logger.ts` from `cf6b6acb5` into `extensions/`, [OQ-EP3](upstream-extension-points.md#decision-ledger) = A keep B6 loop/repetition guards in core and skip Stage 3 / `H3`). Stage 0 is already satisfied by CI auto-projection of `main:forks/*` onto `origin/patch/*` (`343595046`, [`.github/workflows/publish-patch-branches.yml`](../../.github/workflows/publish-patch-branches.yml)).

**Precedence:**
1. **The design doc wins on behavior.** If this plan implies different behavior, this plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** A moved line or renamed helper with the same role: follow the tree and note it in the report and commit.
3. **This plan is advice, and is the first thing to be wrong.** Never twist code to match an overtaken plan.

**Stop and report; do not commit** when:
- a red test does not fail the way the task predicted;
- a file named by the task is dirty with unrelated work;
- a symbol named by the task is gone;
- the fix needs a file outside the task's fence; or
- a gate fails outside the task's scope.

## Map

| Path | Change |
| :--- | :--- |
| [`forks/pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts) | Already cleaned on trunk (`isAsyncAgentLaunch`, `isRoutineAgentLookup`, and sibling-fork branches removed; relies on `activityCache`, built-in routine renderers, and generic `"tool"` fallback) |
| [`forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts) | Remove `COMMUNICATION_MESSAGE_TYPES` (`subagent-slash-result`, `subagent-slash-text-result`, `subagent_supervisor_request`, `subagent-supervisor-blocked`, `subagent_watchdog_warning`); keep generic `isCommunication()` (`disposition === "communication"` or `details.transcriptPresentation === "communication"`) and generic `TranscriptActivity.items` batch expansion |
| [`forks/pi-subagents/src/extension/index.ts`](../../forks/pi-subagents/src/extension/index.ts) | Already registers `subagent` / `bg_wait` tool activity via `registerToolActivity`; add `{ disposition: "communication", ... }` message/entry activity providers for `SLASH_RESULT_TYPE`, `SLASH_TEXT_RESULT_TYPE`, `"subagent-supervisor-blocked"`, and `SUBAGENT_WATCHDOG_WARNING_TYPE` (B1); workflow-source block folder via `H1` (`registerAssistantBlockFolder`) already registered on trunk (`8cac0e82d`) (B3) |
| [`forks/pi-subagents/src/intercom/supervisor-ui.ts`](../../forks/pi-subagents/src/intercom/supervisor-ui.ts) | Update `supervisorRequestActivity` and `supervisorReplyActivity` to return `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` (instead of `undefined`) when typed routing/reply data is missing or malformed so they remain readable under D-SU5 opt-out folding without a core allowlist (B1) |
| [`forks/pi-background-tasks/index.ts`](../../forks/pi-background-tasks/index.ts) | Already registers `background_task` tool activity and `background-task-watch`/`background-task-completion` message activity via `tui.ts` batch classifiers (B1) |
| [`forks/pi-manage-todo-list/src/index.ts`](../../forks/pi-manage-todo-list/src/index.ts) | Already registers `manage_todo_list` tool activity via `src/activity.ts` (`classifyManageTodoListActivity`) (B1) |
| `forks/pi/packages/coding-agent/src/core/model-info.ts` | Already deleted on trunk (`45a44dbdb`); `/model-info` moved into [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) (B2a) |
| [`forks/pi/packages/coding-agent/src/core/slash-commands.ts`](../../forks/pi/packages/coding-agent/src/core/slash-commands.ts) | Built-in `model-info` (`45a44dbdb`) and `runtime` (`8455fde29`) entries already removed on trunk |
| [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) | Already on trunk — registers `/model-info` (`45a44dbdb`, Stage 1) and `/runtime` (`8455fde29`, Stage 2) |
| [`extensions/pack.json`](../../extensions/pack.json) | All four extracted extensions already registered on trunk (`runtime-inspect.ts` in `45a44dbdb`, `response-metrics.ts` in `ffe0cb5a7`, `model-fallback.ts` in `8455fde29`, `api-performance.ts` in `0e69ca0a0`) |
| [`forks/pi/packages/coding-agent/src/core/extensions/types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts) | `H1` (`registerAssistantBlockFolder`) added on trunk (`8cac0e82d`); `H4` timing fields added and `getResponseMetrics` removed on trunk (`ffe0cb5a7`); `H5` (`model_error` event + `getRuntimeProvenance`) added on trunk (`8455fde29`); `H2` (`onTransportAttempt`) added on trunk (`0e69ca0a0`) |
| [`forks/pi/packages/coding-agent/src/core/extensions/runner.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts) | `H1` wired (`getAssistantBlockFolders`, `8cac0e82d`), `getResponseMetricsFn` removed (`ffe0cb5a7`), `H5` wired (`emitModelError`, `getRuntimeProvenance`, `8455fde29`), and `H2` wired (`onTransportAttempt`, `0e69ca0a0`) on trunk |
| `forks/pi/packages/coding-agent/src/modes/interactive/components/workflow-source.ts` | Already deleted on trunk (`8cac0e82d`); fence splitter now lives in [`forks/pi-subagents/src/extension/workflow-source-folder.ts`](../../forks/pi-subagents/src/extension/workflow-source-folder.ts) behind `H1` (B3) |
| [`forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts) | `H1` folder + `FoldedAssistantBlockActivityItem` already replace `splitWorkflowSource` / `WorkflowSourceActivityItem` on trunk (`8cac0e82d`) (B3); `responseMetricsProvider` and `applyThinkingTimings` already removed on trunk (`ffe0cb5a7`) (B4) |
| [`forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts) | Already uses generic `FoldedAssistantBlockActivityItem` (~`:19,35,44,156,556`) on trunk (`8cac0e82d`) (B3) |
| [`forks/pi/packages/agent/src/agent-loop.ts`](../../forks/pi/packages/agent/src/agent-loop.ts) | Already stamps `H4` monotonic `performance.now()` timestamps (`requestStartedAtMs`, `responseAtMs`, `firstDeltaAtMs`, `answerAtMs`, `thinkingStartedAtMs`, `thinkingEndedAtMs`) on stream lifecycle events on trunk (`ffe0cb5a7`) |
| `forks/pi/packages/coding-agent/src/core/response-metrics.ts` | Already deleted on trunk (`ffe0cb5a7`); tracker + formatter now live in [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts) (B4) |
| `forks/pi/packages/coding-agent/src/core/thinking-timings.ts` | Already deleted on trunk (`ffe0cb5a7`); timing logic moved into [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts) (B4) |
| [`forks/pi/packages/coding-agent/src/modes/interactive/components/response-waiting.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/response-waiting.ts) | Already decoupled from core `response-metrics.ts` on trunk (`ffe0cb5a7`) using local `WaitingMetricsFacts` / `preStreamPhaseLabel` + fallback label (B4) |
| [`forks/pi/packages/coding-agent/src/core/footer-data-provider.ts`](../../forks/pi/packages/coding-agent/src/core/footer-data-provider.ts) | `getResponseMetrics` / `setResponseMetricsProvider` already removed on trunk (`ffe0cb5a7`) (B4) |
| [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts) | Already on trunk (`ffe0cb5a7`) — computes rolling rates (`MIN_ELAPSED_MS_FOR_RATE = 1000`), publishes frozen snapshots on `pi.events` (`"response_metrics:update"`), and registers `registerMessageHints("response-metrics", ...)` (B4) |
| [`extensions/working-stopwatch.ts`](../../extensions/working-stopwatch.ts) | Already subscribes to `"response_metrics:update"` snapshots on `pi.events` and degrades cleanly to elapsed wall-clock time if absent (`ffe0cb5a7`) (B4) |
| [`extensions/queued-message-watch.ts`](../../extensions/queued-message-watch.ts) | Already subscribes to `"response_metrics:update"` snapshots on `pi.events` instead of `ctx.getResponseMetrics?.()` (`ffe0cb5a7`) (B4) |
| `forks/pi/packages/coding-agent/src/core/runtime-info.ts` | Already deleted on trunk (`8455fde29`); `/runtime` formatting now lives in [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) backed by `ctx.getRuntimeProvenance()` (B2b) |
| [`forks/pi/packages/coding-agent/src/core/agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts) | `ResponseMetricsTracker` already removed on trunk (`ffe0cb5a7`) (B4); `_switchToModelFallback` already migrated to `H5` `model_error` dispatch + `visited` cycle guard (`maxFallbackHops = 3`) + `_omitRecoveryAttempt` cleanup on trunk (`8455fde29`) (B5) |
| [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts) | Already on trunk (`8455fde29`) — reads `modelFallbacks` from settings asynchronously and handles `pi.on("model_error", ...)` (B5) |
| [`forks/pi/packages/ai/src/api/performance.ts`](../../forks/pi/packages/ai/src/api/performance.ts) | Replace recorder internals with thin `H2` `TransportAttemptEvent` / `onTransportPhase` observer interface (B7) |
| [`forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts) | Delete after moving `LocalPerformanceRecorder` into `extensions/api-performance.ts` (B7) |
| [`forks/pi/packages/coding-agent/src/core/performance-correlation.ts`](../../forks/pi/packages/coding-agent/src/core/performance-correlation.ts) | Delete after moving correlation state into `extensions/api-performance.ts` (B7) |
| [`forks/pi/packages/coding-agent/src/core/transport-recording.ts`](../../forks/pi/packages/coding-agent/src/core/transport-recording.ts) | Delete after moving path resolution into `extensions/api-performance.ts`; keep `sanitizeWorkspaceSlug` in core for `cached-telemetry.ts` (B7) |
| [`forks/pi/packages/coding-agent/src/core/model-runtime.ts`](../../forks/pi/packages/coding-agent/src/core/model-runtime.ts) | Expose `onTransportAttempt` (`H2`) and remove `LocalPerformanceRecorder` ownership (~`:76-100,245,302,803-830`) (B7) |
| `extensions/api-performance.ts` | **new** — subscribes to `H2` transport attempts and owns async JSONL recording + rotation + health reporting (B7) |
| [`forks/pi/packages/coding-agent/src/core/core-telemetry.ts`](../../forks/pi/packages/coding-agent/src/core/core-telemetry.ts) | Delete after moving responsiveness summary into `extensions/perf-flight-recorder.ts` (B8) |
| [`forks/pi/packages/coding-agent/src/core/stream-gap-logger.ts`](../../forks/pi/packages/coding-agent/src/core/stream-gap-logger.ts) | Delete after moving `StreamGapTracker` (with async JSONL writer) into `extensions/perf-flight-recorder.ts` (B8) |
| [`forks/pi/packages/tui/src/scroll-drift-logger.ts`](../../forks/pi/packages/tui/src/scroll-drift-logger.ts) | Delete disk writer; keep pure hash/drift detector or emit `"scroll_drift"` via `subscribeTuiResponsiveness` (B8) |
| [`forks/pi/packages/tui/src/responsiveness.ts`](../../forks/pi/packages/tui/src/responsiveness.ts) | Add `"scroll_drift"` to `TUI_RESPONSIVENESS_KINDS` (~`:2-18`) (B8) |
| [`forks/pi/packages/tui/src/layout.ts`](../../forks/pi/packages/tui/src/layout.ts) | Emit `"scroll_drift"` via `getTuiResponsivenessObservation` instead of calling `writeScrollDriftRecord` (B8) |
| [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) | Absorb B8: `StreamGapTracker` on `message_update`, `"scroll_drift"` handler on `subscribeTuiResponsiveness`, and responsiveness health reporting (async I/O only) |
| [`forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) | `/model-info` (`45a44dbdb`), `responseMetricsProvider` wiring (`ffe0cb5a7`), and `/runtime` (`8455fde29`) already removed on trunk; keep `pi.core-responsiveness` entry filter (~`:5067`) |
| [`forks/pi/packages/coding-agent/src/core/session-manager.ts`](../../forks/pi/packages/coding-agent/src/core/session-manager.ts) | `responseMetrics`/`thinkingTimings` write imports already removed (`ffe0cb5a7`) with tolerant historical JSONL reads preserved; remove `CORE_TELEMETRY_LIMITS` writer (~`:43,2317`) |
| [`forks/pi/packages/coding-agent/src/index.ts`](../../forks/pi/packages/coding-agent/src/index.ts) | `responseMetricsView` (`ffe0cb5a7`), `formatRuntimeInfo`/`getRuntimeInfo` (`8455fde29`), and `TransportRecordingStatus` (`0e69ca0a0`) already removed on trunk; re-exports `H1` (`AssistantBlockFolder`, `AssistantBlockMatcher`, `AssistantBlockSegment`) and `H4` (`RequestStartEvent`, `MessageUpdateEvent`, `MessageEndEvent`) types from `core/extensions/index.ts` (`H5` types are exported from `core/extensions/index.ts`; `H2` `TransportAttemptEvent` is exported from `@earendil-works/pi-ai`) |

## Reuse before you write

- **Extension test loader (Node 24):** mirror [`tests/extensions/working-stopwatch.test.mjs`](../../tests/extensions/working-stopwatch.test.mjs) (`stripTypeScriptTypes` + `data:text/javascript;base64` import) for pure unit tests, or pass `--import ./tests/helpers/pi-sdk-resolver.mjs` (used by [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs)) when importing `@earendil-works/pi-*` types/helpers.
- **Public-export contract loader:** [`tests/helpers/pi-public-source-loader.mjs`](../../tests/helpers/pi-public-source-loader.mjs) validates that extensions only import declared public package exports.
- **Existing `forks/pi` unit tests to port as behavioral specs:**
  - B2a: already ported on trunk (`45a44dbdb`) into [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs); core `model-info.test.ts` is deleted
  - B3: already ported on trunk (`8cac0e82d`) into [`forks/pi-subagents/test/unit/workflow-source-folder.test.ts`](../../forks/pi-subagents/test/unit/workflow-source-folder.test.ts); the core `workflow-source.test.ts` and `workflow-source-transcript.test.ts` are deleted
  - B4: core `response-metrics*.test.ts` suites were deleted on trunk (`ffe0cb5a7`) and ported into [`tests/extensions/response-metrics.test.mjs`](../../tests/extensions/response-metrics.test.mjs) (backfilled in `af681d13f`), [`forks/pi/packages/agent/test/h4-stream-timings.test.ts`](../../forks/pi/packages/agent/test/h4-stream-timings.test.ts), and [`forks/pi/packages/coding-agent/test/resumed-answer-metrics.test.ts`](../../forks/pi/packages/coding-agent/test/resumed-answer-metrics.test.ts)
  - B2b: core `runtime-info.test.ts` was deleted on trunk (`8455fde29`) and its `/runtime` reporting coverage was partially ported into [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs), while `ctx.getRuntimeProvenance()` is tested by [`forks/pi/packages/coding-agent/test/suite/runtime-provenance-context.test.ts`](../../forks/pi/packages/coding-agent/test/suite/runtime-provenance-context.test.ts) alongside core [`runtime-provenance.test.ts`](../../forks/pi/packages/coding-agent/test/runtime-provenance.test.ts); Task `s2c` (`c6`) ports the remaining snapshot-only/determinism assertions from `runtime-info.test.ts` and adds new unit coverage for `getRuntimeInfo` and `formatRuntimeInfo` branches in `tests/extensions/runtime-inspect.test.mjs`
  - B5: `8455fde29` added [`tests/extensions/model-fallback.test.mjs`](../../tests/extensions/model-fallback.test.mjs) for `extensions/model-fallback.ts` and rewrote [`forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts`](../../forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts) onto the `H5` `model_error` seam (alongside core [`model-fallback-diagnostic.test.ts`](../../forks/pi/packages/coding-agent/test/model-fallback-diagnostic.test.ts)); Task `s2c` (`c6`) backfills the remaining defensive settings-parsing and default-export unit coverage in `tests/extensions/model-fallback.test.mjs`
  - B7: [`forks/pi/packages/ai/test/api-performance.test.ts`](../../forks/pi/packages/ai/test/api-performance.test.ts), [`codex-performance.test.ts`](../../forks/pi/packages/ai/test/codex-performance.test.ts), [`api-performance-recorder.test.ts`](../../forks/pi/packages/coding-agent/test/api-performance-recorder.test.ts), [`api-performance-shutdown.test.ts`](../../forks/pi/packages/coding-agent/test/api-performance-shutdown.test.ts), [`performance-correlation.test.ts`](../../forks/pi/packages/coding-agent/test/performance-correlation.test.ts)
  - B8: [`core-telemetry.test.ts`](../../forks/pi/packages/coding-agent/test/core-telemetry.test.ts), [`event-loop-lag.test.ts`](../../forks/pi/packages/coding-agent/test/event-loop-lag.test.ts), [`stream-gap-logger.test.ts`](../../forks/pi/packages/coding-agent/test/stream-gap-logger.test.ts), [`forks/pi/packages/tui/test/scroll-drift-logger.test.ts`](../../forks/pi/packages/tui/test/scroll-drift-logger.test.ts)
- **Existing sibling-fork activity helpers:** mirror `registerToolActivity` / `registerMessageActivity` / `registerMessageHints` usage in [`forks/pi-subagents/src/extension/control-notices.ts`](../../forks/pi-subagents/src/extension/control-notices.ts) (`~55-56`) and [`forks/pi-background-tasks/index.ts`](../../forks/pi-background-tasks/index.ts) (`~1756-1761`).
- **Existing TUI responsiveness bus:** [`forks/pi/packages/tui/src/responsiveness.ts`](../../forks/pi/packages/tui/src/responsiveness.ts) (`TUI_RESPONSIVENESS_KINDS`, `subscribeTuiResponsiveness`, `getTuiResponsivenessObservation`) is already consumed by [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) — reuse it for `"scroll_drift"` rather than inventing a second TUI observer bus.

## House style that isn't obvious

- **Zero sync I/O in `extensions/`:** **Constraint.** [`tests/extensions/extension-sync-guard.test.mjs`](../../tests/extensions/extension-sync-guard.test.mjs) fails on any `*Sync` or `execFileSync` call in `extensions/*.ts` outside its `ALLOWLIST` + `ALLOWED_COUNTS` pin. Use `node:fs/promises` everywhere in new extensions; do not add allowlist entries unless a load-time settings read is strictly required and pinned.
- **Extension pack manifest:** **Constraint.** Every new `.ts` file in [`extensions/`](../../extensions/) must be added to [`extensions/pack.json`](../../extensions/pack.json) (`contributes`) so packaged builds install it into `.pi/agent/extensions/`.
- **Fork unit runner & typecheck:** run `npm run test:fork-units -- --fork pi` (or `--fork pi-subagents`, `--fork pi-background-tasks`) and `bash tools/gate/pi-fork-typecheck.sh` whenever `forks/pi/` changes.
- **CI `patch/*` projection:** **Constraint.** Commit `343595046` ([`.github/workflows/publish-patch-branches.yml`](../../.github/workflows/publish-patch-branches.yml)) auto-projects `main:forks/*` onto `origin/patch/*` on push to `main`. Never hand-edit or push `patch/*` delivery branches from a lane.

## Traps

- **`cached-telemetry.ts` imports `sanitizeWorkspaceSlug` from `transport-recording.ts`** ([`cached-telemetry.ts:19`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts#L19)). Deleting `transport-recording.ts` without keeping `sanitizeWorkspaceSlug` in core breaks compaction typecheck. **Constraint:** keep `sanitizeWorkspaceSlug` in a small core helper (or inline into `cached-telemetry.ts`).
- **`startup-perf.ts` imports `EventLoopLagMonitor` and warning helpers from `event-loop-lag.ts`** ([`startup-perf.ts:32-39`](../../forks/pi/packages/coding-agent/src/core/startup-perf.ts#L32-L39)). `startup-perf.ts` stays in core (Category A2). **Constraint:** keep the minimal lag-sampling helper used by `startup-perf.ts` in core when moving `core-telemetry.ts` into `extensions/perf-flight-recorder.ts`.
- **`stream-gap-logger.ts` and `scroll-drift-logger.ts` use synchronous `fs.*Sync` calls** ([`stream-gap-logger.ts:51-66`](../../forks/pi/packages/coding-agent/src/core/stream-gap-logger.ts#L51-L66), [`scroll-drift-logger.ts:52-67`](../../forks/pi/packages/tui/src/scroll-drift-logger.ts#L52-L67)). Porting them verbatim into `extensions/perf-flight-recorder.ts` fails both `extension-sync-guard.test.mjs` and `npm run perf:profile` (`fsSyncCalls === 0`). **Constraint:** rewrite both writers to use async `node:fs/promises` (matching `perf-flight-recorder.ts`'s existing async append queue).
- **`routine-tool-transcript.ts` checks `instanceof WorkflowSourceActivityItem`** ([`routine-tool-transcript.ts:19,35,44,156,556`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts#L19-L44)). Replacing `WorkflowSourceActivityItem` in `assistant-message.ts` without updating `routine-tool-transcript.ts` breaks grouping and typecheck.
- **`custom-message.ts:getActivityItems()` expands producer-supplied `disposition.items` (`TranscriptActivity.items`) into per-item rows** ([`custom-message.ts:186-220`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts#L186-L220)), while [`forks/pi-background-tasks/tui.ts`](../../forks/pi-background-tasks/tui.ts) (`classifyBackgroundTaskWatchActivity` / `classifyBackgroundTaskCompletionActivity`) builds `items` from `details.watches[]` and `details.tasks[]`. Preserve this generic `TranscriptActivity.items` batch expansion.
- **D-SU5 opt-out folding vs. returning `undefined` from `MessageActivityProvider` / `EntryActivityProvider`:** Under [D-SU5](unified-semantic-ui-protocol.md#decision-ledger), `CustomMessageComponent.routineActivity()` and `CustomEntryComponent.routineActivity()` use opt-out folding (matching the opt-out folding pattern of `ToolExecutionComponent` in `activity-default-classification.test.ts`, where missing or throwing providers still fall back to foldable activity — generic kind `"tool"` or a built-in renderer kind for tools, and kind `"observation"` for unclassified custom messages and entries). Returning `undefined` no longer keeps a message readable — providers that must keep malformed or human-facing messages unfolded must return `{ disposition: "communication", origin, reason }`. Removing `COMMUNICATION_MESSAGE_TYPES` from `custom-message.ts` without returning `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` from `supervisorRequestActivity` / `supervisorReplyActivity` (and registering communication providers for `SLASH_RESULT_TYPE`, `SLASH_TEXT_RESULT_TYPE`, `"subagent-supervisor-blocked"`, `SUBAGENT_WATCHDOG_WARNING_TYPE`) would silently fold those messages. Conversely, leaving `"subagent_supervisor_request"` in `COMMUNICATION_MESSAGE_TYPES` violates P2 and breaks valid `subagent_supervisor_request` receipt folding because `isCommunication()` returns `true` before `routineActivity()` checks `disposition === "activity"`.
- **Historical session files carry `responseMetrics`, `thinkingTimings`, and `pi.core-responsiveness` entries.** Keep tolerant read/ignore behavior in [`session-manager.ts`](../../forks/pi/packages/coding-agent/src/core/session-manager.ts), [`interactive-mode.ts:4957`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4957), [`tree-selector.ts:345`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tree-selector.ts#L345), and [`export-html/template.js:459`](../../forks/pi/packages/coding-agent/src/core/export-html/template.js#L459) so older session logs render cleanly.
- **`runtime-build.ts` is shared with Category A2 compaction** ([`cached-executor.ts:20`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-executor.ts#L20), [`cached-telemetry.ts:18`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts#L18)). Keep `runtime-build.ts` and `runtime-provenance.ts` in core; only `runtime-info.ts` moves to `extensions/runtime-inspect.ts`.
- **`response-waiting.ts` is already decoupled from core `response-metrics.ts`** (`ffe0cb5a7`): [`response-waiting.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/response-waiting.ts) defines its own local `WaitingMetricsFacts` / `preStreamPhaseLabel` and falls back to `"waiting for response"` / `"streaming response"` when no metrics provider is supplied. Keep it free of any re-introduced core `response-metrics` dependency.

## Tasks

### Task s1a: Extract B1 transcript heuristics into sibling forks

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `rg 'isAsyncAgentLaunch|subagent_supervisor|subagent-slash|subagent-supervisor|subagent_watchdog|manage_todo_list|background-task-watch|background-task-completion|COMMUNICATION_MESSAGE_TYPES' forks/pi/packages/coding-agent/src/modes/interactive/components/` returns zero matches.
  - **c2:** `forks/pi-subagents`, `forks/pi-background-tasks`, and `forks/pi-manage-todo-list` register their own tool/message/entry activity via `registerToolActivity` / `registerMessageActivity` / `registerEntryActivity`, preserving compact transcript grouping, multi-item batch rows for `background-task-watch` and `background-task-completion`, valid `subagent_supervisor_request` / `subagent_supervisor_reply` receipt folding, and explicit `{ disposition: "communication", origin, reason }` opt-out for malformed supervisor requests/replies and always-communication `pi-subagents` messages/entries (`subagent-slash-result`, `subagent-slash-text-result`, `subagent-supervisor-blocked`, `subagent_watchdog_warning`).
  - **c3:** `bash tools/gate/pi-fork-typecheck.sh`, `npm run test:fork-units -- --fork pi-subagents`, `npm run test:fork-units -- --fork pi-background-tasks`, `npm run test:extensions`, and the `node:test` gates (`forks/pi/packages/coding-agent/test/extension-collapsed-invariant.test.ts` and `forks/pi-subagents/test/unit/subagent-activity.test.ts` under `--experimental-strip-types --import ./tests/helpers/pi-sdk-resolver.mjs`) pass.
- **Settled:** **do not re-open.** Core `forks/pi` must never hardcode tool names, message shapes, or communication `customType` allowlists owned by sibling forks (principle P2 in [§1](upstream-extension-points.md#1-verdict-and-principles), B1 in [§3.3](upstream-extension-points.md#33-movable-feature-logic-and-required-hooks-category-b), and designer decision `D-EP1` in [Decision Ledger](upstream-extension-points.md#decision-ledger)). Under [D-SU5](unified-semantic-ui-protocol.md#decision-ledger), `CustomMessageComponent` and `CustomEntryComponent` use opt-out activity folding where `undefined` falls back to foldable `observation` activity; sibling forks keep malformed supervisor requests/replies and human-facing messages readable by returning `{ disposition: "communication", origin, reason }` from `registerMessageActivity` / `registerEntryActivity` (never via a core `COMMUNICATION_MESSAGE_TYPES` set).
- **Preconditions:** Worktree clean. On trunk, the sibling-specific `tool-execution.ts` heuristics and hardcoded `background-task-watch`/`background-task-completion` branches in `custom-message.ts` are already removed, while generic `TranscriptActivity.items` batch expansion and the initial `registerToolActivity` / `registerMessageActivity` registrations in `pi-subagents`, `pi-background-tasks`, and `pi-manage-todo-list` are already in place; the remaining B1 violation in `forks/pi` is `COMMUNICATION_MESSAGE_TYPES` in [`custom-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts) (`~48-54`, checked at `isCommunication()` `~152-157`). Stop and report if `TranscriptActivity` no longer accepts `{ disposition: "communication", origin, reason }`.
- **Tests first:**
  1. Add a core-isolation + `CustomMessageComponent` disposition test in [`forks/pi/packages/coding-agent/test/extension-collapsed-invariant.test.ts`](../../forks/pi/packages/coding-agent/test/extension-collapsed-invariant.test.ts) (which runs under `node:test` without requiring `vitest`) asserting that:
     - `tool-execution.ts` and `custom-message.ts` match zero occurrences of `/isAsyncAgentLaunch|subagent_supervisor|subagent-slash|subagent-supervisor|subagent_watchdog|manage_todo_list|background-task-watch|background-task-completion|COMMUNICATION_MESSAGE_TYPES/`;
     - a `CustomMessageComponent` with `customType: "subagent_supervisor_request"` and a provider returning `{ disposition: "activity", origin: "supervisor", reason: "receipt", label: "ask", status: "info" }` folds as `receipt` (`routineActivity(true)?.kind === "receipt"`);
     - a `CustomMessageComponent` with a provider returning `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` stays unfolded (`routineActivity(true) === undefined`) and renders multi-line without any core allowlist.
     Also extend the matching forbidden regex in [`forks/pi/packages/coding-agent/test/tool-execution-component.test.ts`](../../forks/pi/packages/coding-agent/test/tool-execution-component.test.ts) (`~900-910`) so both files stay aligned.
  2. Add unit tests in [`forks/pi-subagents/test/unit/subagent-activity.test.ts`](../../forks/pi-subagents/test/unit/subagent-activity.test.ts) asserting:
     - `supervisorRequestActivity()` returns `{ disposition: "activity", origin: "supervisor", reason: "receipt", ... }` for valid typed native requests and `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` whenever `requestId`, `runId`, `agent`, `reason`, or `requestBody` is missing or malformed;
     - `supervisorReplyActivity()` returns `{ disposition: "activity", origin: "supervisor", reason: "receipt", ... }` for valid typed replies and `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` whenever reply data is missing or malformed;
     - `forks/pi-subagents/src/extension/index.ts` registers `registerMessageActivity` returning `{ disposition: "communication", ... }` for `SLASH_RESULT_TYPE`, `SLASH_TEXT_RESULT_TYPE`, `"subagent-supervisor-blocked"`, and `SUBAGENT_WATCHDOG_WARNING_TYPE`, and `registerEntryActivity` returning `{ disposition: "communication", ... }` for `SUBAGENT_WATCHDOG_WARNING_TYPE`.
  - Red commands:
    - `node --experimental-strip-types --import ./tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/extension-collapsed-invariant.test.ts`
    - `node --experimental-strip-types --import ./tests/helpers/pi-sdk-resolver.mjs --test forks/pi-subagents/test/unit/subagent-activity.test.ts`
- **Change:**
  - [`forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts): delete `COMMUNICATION_MESSAGE_TYPES` and remove `COMMUNICATION_MESSAGE_TYPES.has(this.message.customType)` from `isCommunication()`, leaving only `disposition?.disposition === "communication"` and `isExplicitCommunicationDetails(this.message.details)`.
  - [`forks/pi-subagents/src/intercom/supervisor-ui.ts`](../../forks/pi-subagents/src/intercom/supervisor-ui.ts): update `supervisorRequestActivity()` and `supervisorReplyActivity()` so valid typed routing/reply data returns `{ disposition: "activity", origin: "supervisor", reason: "receipt", label: ..., status: "info" }`, while missing or malformed routing/reply data returns `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` instead of `undefined`.
  - [`forks/pi-subagents/src/extension/index.ts`](../../forks/pi-subagents/src/extension/index.ts): register explicit communication providers via `activityApi.registerMessageActivity` for `SLASH_RESULT_TYPE` (`{ disposition: "communication", origin: "async", reason: "dialogue" }`), `SLASH_TEXT_RESULT_TYPE` (`{ disposition: "communication", origin: "async", reason: "dialogue" }`), `"subagent-supervisor-blocked"` (`{ disposition: "communication", origin: "supervisor", reason: "actionable" }`), and `SUBAGENT_WATCHDOG_WARNING_TYPE` (`{ disposition: "communication", origin: "async", reason: "actionable" }`), plus `activityApi.registerEntryActivity` for `SUBAGENT_WATCHDOG_WARNING_TYPE` (`{ disposition: "communication", origin: "async", reason: "actionable" }`).
  - [`forks/pi-subagents/docs/transcript-activity.md`](../../forks/pi-subagents/docs/transcript-activity.md) (`~37-44`): document alongside the code change that missing or malformed typed routing data on native supervisor requests/replies stays readable by returning `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }` from the message/entry activity provider (opting out of Pi core's default activity folding without any core allowlist).
  - [`forks/pi-subagents/test/peer/producer-activity.test.mjs`](../../forks/pi-subagents/test/peer/producer-activity.test.mjs) (`~69-71`): replace `assert.equal(classifyAsk(...), undefined)` and `assert.equal(classifyReply(...), undefined)` with `assert.deepEqual(..., { disposition: "communication", origin: "supervisor", reason: "dialogue" })` (switching from strict `assert.equal` reference comparison to `assert.deepEqual` structural comparison) to match D-SU5 opt-out semantics (note: `producer-hint-budget.test.mjs:125` `c.routineActivity(true) === undefined` remains satisfied by `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }`; `test/peer/producer-*.test.mjs` require `PI_SUBAGENTS_ACTIVITY_SDK` and are not part of `npm run test:fork-units`).
  - Verify `forks/pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts`, `forks/pi-background-tasks/index.ts` + `tui.ts`, and `forks/pi-manage-todo-list/src/index.ts` + `src/activity.ts` already satisfy `c1` and `c2` without regressions.
- **Gates:**
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi-subagents`
  - `npm run test:fork-units -- --fork pi-background-tasks`
  - `npm run test:extensions`
  - `node --experimental-strip-types --import ./tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/extension-collapsed-invariant.test.ts forks/pi-subagents/test/unit/subagent-activity.test.ts`
- **Fences:** Tier-3 fence (implementer discipline): do not touch `workflow-source.ts`, `model-info.ts`, `response-metrics.ts`, `extensions/`, or `patch/*` refs.
- **Commit message:** `refactor(pi,pi-subagents): replace core COMMUNICATION_MESSAGE_TYPES allowlist with producer communication dispositions`
- **Report:** Red test output, green gate outputs, and confirmation that `rg` for `c1` returns zero matches.

### Task s1b: Extract B2a /model-info into extensions/runtime-inspect.ts

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `extensions/runtime-inspect.ts` exists, is registered in `extensions/pack.json`, and implements `/model-info` with byte-identical output to the former core `formatModelInfo`.
  - **c2:** `forks/pi/packages/coding-agent/src/core/model-info.ts` is deleted and `/model-info` is removed from `slash-commands.ts` and `interactive-mode.ts`.
  - **c3:** Ported `tests/extensions/runtime-inspect.test.mjs`, `tests/extensions/extension-sync-guard.test.mjs`, and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled:** **do not re-open.** `/model-info` moves into `extensions/` using existing `pi.registerCommand` and model-registry reads with zero new core hooks (B2a in [§3.3](upstream-extension-points.md#33-movable-feature-logic-and-required-hooks-category-b) and [§5](upstream-extension-points.md#5-staged-extraction-order)).
- **Preconditions:** Worktree clean; `forks/pi/packages/coding-agent/src/core/model-info.ts` exists. Stop and report if `formatModelInfo` is imported outside `interactive-mode.ts` and `model-info.test.ts`.
- **Tests first:** Create `tests/extensions/runtime-inspect.test.mjs` porting all cases from [`forks/pi/packages/coding-agent/test/model-info.test.ts`](../../forks/pi/packages/coding-agent/test/model-info.test.ts) plus command registration:
  ```js
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import test from "node:test";

  const src = readFileSync(new URL("../../extensions/runtime-inspect.ts", import.meta.url), "utf8");
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`);

  test("registers /model-info and formats wireId, workingContextWindow, and cost", async () => {
    const commands = new Map();
    const notices = [];
    mod.default({ registerCommand: (name, def) => commands.set(name, def) });
    assert.ok(commands.has("model-info"));
    await commands.get("model-info").handler("", {
      model: {
        id: "claude-sonnet-4",
        name: "Sonnet 4",
        wireId: "anthropic/claude-sonnet-4",
        provider: "openrouter",
        api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1",
        contextWindow: 200000,
        workingContextWindow: 160000,
        maxTokens: 16384,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
      ui: { notify: (msg) => notices.push(msg) },
    });
    assert.match(notices[0], /Wire id:\s+anthropic\/claude-sonnet-4/);
    assert.match(notices[0], /Working window:\s+160,000 tokens/);
  });
  ```
  Red command: `node --test tests/extensions/runtime-inspect.test.mjs`
- **Change:**
  - `extensions/runtime-inspect.ts` (**new**): export `getModelInfo`, `formatModelInfo`, and default extension registering `/model-info` via `pi.registerCommand("model-info", ...)` (pure formatting, zero sync I/O).
  - [`extensions/pack.json`](../../extensions/pack.json): add `{ "kind": "files", "from": "runtime-inspect.ts", "into": ".pi/agent/extensions/runtime-inspect.ts" }`.
  - Delete [`forks/pi/packages/coding-agent/src/core/model-info.ts`](../../forks/pi/packages/coding-agent/src/core/model-info.ts) and [`forks/pi/packages/coding-agent/test/model-info.test.ts`](../../forks/pi/packages/coding-agent/test/model-info.test.ts).
  - [`forks/pi/packages/coding-agent/src/core/slash-commands.ts`](../../forks/pi/packages/coding-agent/src/core/slash-commands.ts) (`~22`) and [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) (`~136,4100-4101,6698`): remove built-in `/model-info` wiring.
- **Gates:**
  - `node --test tests/extensions/runtime-inspect.test.mjs tests/extensions/extension-sync-guard.test.mjs`
  - `bash tools/gate/pi-fork-typecheck.sh`
- **Fences:** Tier-3 fence: do not touch `/runtime`, `runtime-info.ts`, or `tool-execution.ts` (those belong to Tasks `s2c` and `s1a`).
- **Commit message:** `refactor(extensions,pi): extract /model-info into extensions/runtime-inspect.ts`
- **Report:** Red test output and green gate outputs.

### Task s2a: Add H1 assistant block folder and move B3 workflow-source into pi-subagents

- **After:** s1a
- **Seat:** build
- **Waits on questions:** none
- **Status:** The code half is **already on trunk.** Commit `8cac0e82d` (`feat(pi,pi-subagents): add H1 assistant block folder and move workflow-source out of core`, reachable from `main`) added `H1`, moved the B3 splitter into `forks/pi-subagents`, and deleted the core `workflow-source.ts` with its two tests. A build run against `85cf34d55` confirmed `c1`–`c4` on that tree. This task is therefore no longer a code change. What remains is to re-check `c1`–`c4` and to add the one piece `8cac0e82d` left out: the producer documentation (`c5`). *Designer amendment, 2026-12-20; the owner may overturn it.*
- **Criteria:**
  - **c1:** `pi.registerAssistantBlockFolder(id, matcher)` (`H1`) is implemented on `ExtensionAPI` and `ExtensionRunner`, returning an idempotent `() => void` unregister function, enforcing first-owner-wins on duplicate `id`, running matchers in registration order over remaining Markdown segments only, and catching/logging throwing matchers without disrupting render.
  - **c2:** `forks/pi/packages/coding-agent/src/modes/interactive/components/workflow-source.ts` is deleted; `rg 'workflow-source|reply-workflow-script|WorkflowSourceActivityItem' forks/pi/packages/` returns zero matches.
  - **c3:** `forks/pi-subagents` registers the workflow-source fence folder via `H1`, preserving closed and unclosed (`closed: false`) streaming fence behavior, and passes ported `workflow-source` unit tests.
  - **c4:** `bash tools/gate/pi-fork-typecheck.sh`, `npm run test:fork-units -- --fork pi-subagents`, and `npm run perf:profile` (`fsSyncCalls === 0`) pass.
  - **c5:** [`forks/pi-subagents/docs/transcript-activity.md`](../../forks/pi-subagents/docs/transcript-activity.md) has a section on workflow-source folding. It says that `pi-subagents` registers `splitWorkflowSource` (from `src/extension/workflow-source-folder.ts`) as `H1` folder id `pi-subagents:workflow-source` through an optional `pi.registerAssistantBlockFolder?.(...)` call. It says that only exact `` ```js workflow `` / `` ```javascript workflow `` fences fold, and that an unclosed fence folds with `closed: false` while streaming. It says that Pi core owns the fold/expand rendering, and that a runtime without `registerAssistantBlockFolder` shows the script as ordinary Markdown. The section also names `test/unit/workflow-source-folder.test.ts` as the regression test.
- **Settled:** **do not re-open.** Exact `H1` contract from [§4](upstream-extension-points.md#4-the-five-new-core-hooks): pure synchronous `split(text) -> Segment[]` returning plain Markdown or `{ kind: "folded", label, body, lineCount, closed }`; `AssistantMessageComponent` owns fold/expand rendering and cache invalidation (memoized by `renderVersion` and text length); first-owner wins on duplicate `id`; throwing matcher caught once, logged, and bypassed; zero I/O on render path.
- **Preconditions:** Worktree clean. On trunk, `forks/pi/packages/coding-agent/src/modes/interactive/components/workflow-source.ts` is **absent** and these files exist: [`assistant-block-folders.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-block-folders.ts) (`applyAssistantBlockFolders`), [`test/assistant-block-folder.test.ts`](../../forks/pi/packages/coding-agent/test/assistant-block-folder.test.ts), [`forks/pi-subagents/src/extension/workflow-source-folder.ts`](../../forks/pi-subagents/src/extension/workflow-source-folder.ts) (`splitWorkflowSource`), and [`forks/pi-subagents/test/unit/workflow-source-folder.test.ts`](../../forks/pi-subagents/test/unit/workflow-source-folder.test.ts). `registerAssistantBlockFolder` is in `core/extensions/types.ts` and `loader.ts`, `getAssistantBlockFolders()` is in `runner.ts`, and `forks/pi-subagents/src/extension/index.ts` (`~715-720`) registers `"pi-subagents:workflow-source"`. Stop and report if any of these is missing, or if `c1`–`c4` fail on the base tree. That would be a regression to report, not something to re-implement here.
- **Tests first:** No new test. `c5` is documentation only and changes no behavior. The existing regression tests for this behavior already landed with `8cac0e82d`: `assistant-block-folder.test.ts` and `workflow-source-folder.test.ts`. Run them, and the other gates, before and after the docs edit.
- **Change:**
  - [`forks/pi-subagents/docs/transcript-activity.md`](../../forks/pi-subagents/docs/transcript-activity.md): add a `## Workflow-source folding` section (place it after "Native supervisor receipts and internal coordination") stating the facts in `c5`. Check every claim against `workflow-source-folder.ts`, `index.ts`, and `assistant-block-folders.ts` before writing it.
  - No source, test, or `forks/pi` change. The H1/B3 code is already delivered.
- **Gates:**
  - `node --experimental-strip-types --import ./tests/helpers/pi-sdk-resolver.mjs --test forks/pi/packages/coding-agent/test/assistant-block-folder.test.ts`
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi-subagents`
  - `npm run perf:profile`
  - `rg 'workflow-source|reply-workflow-script|WorkflowSourceActivityItem' forks/pi/packages/` returns zero matches
- **Fences:** Tier-3 fence: change nothing outside `forks/pi-subagents/docs/transcript-activity.md`. In particular, do not touch `response-metrics.ts`, `runtime-info.ts`, `agent-session.ts` fallback code, or any H1/B3 source or test already on trunk.
- **Commit message:** `docs(pi-subagents): document H1 workflow-source block folding`
- **Report:** Green gate outputs for `c1`–`c4`, the empty `rg` confirmation for `c2`, and the new `transcript-activity.md` section for `c5`.

### Task s2b: Add H4 stream-timing timestamps and move B4 response-metrics into extensions/

- **After:** s2a
- **Seat:** build
- **Waits on questions:** none
- **Status:** The code extraction is **already on trunk.** Commit `ffe0cb5a7` (`feat(pi,extensions): add H4 stream-timing timestamps and extract response-metrics`, reachable from `main`) added `H4` monotonic timestamps in `agent-loop.ts`, extracted `extensions/response-metrics.ts` and registered it in `extensions/pack.json`, migrated `working-stopwatch.ts` and `queued-message-watch.ts` to `pi.events` (`"response_metrics:update"`), removed `getResponseMetrics` and core `response-metrics.ts` / `thinking-timings.ts`, and rewrote the consumer tests. A build run against `fd70847b4` confirmed `c1`–`c5` on that tree. This task is therefore no longer the original code extraction. What remains is to re-check `c1`–`c5` and close the two pieces `ffe0cb5a7` left out (`c6`): unit-test coverage in `tests/extensions/response-metrics.test.mjs` for the ported exported helpers and callback whose five core test suites were deleted (`preStreamPhaseLabel`, `validResponseMetrics`, `ResponseMetricsTracker` basis classification including attested zero and opaque thinking, and `registerMessageHints("response-metrics", ...)` invocation), plus listing `response-metrics` in `extensions/README.md`. *Designer amendment, 2026-12-20; the owner may overturn it.*
- **Criteria:**
  - **c1:** `agent-loop` stamps monotonic `performance.now()` timestamps (`requestStartedAtMs`, `responseAtMs`, `firstDeltaAtMs`, `answerAtMs`, `thinkingStartedAtMs`, `thinkingEndedAtMs`) on `request_start`, `message_update`, and `message_end` events (`undefined` when absent, never `0` or negative).
  - **c2:** `extensions/response-metrics.ts` exists, is registered in `extensions/pack.json`, preserves `MIN_ELAPSED_MS_FOR_RATE = 1000` and `responseAtMs` vs `answerAtMs` distinction, publishes immutable snapshots on `pi.events` (`"response_metrics:update"`), and registers custom-message hints via `registerMessageHints("response-metrics", ...)`.
  - **c3:** `extensions/working-stopwatch.ts`, `extensions/queued-message-watch.ts`, `footer-data-provider.ts`, `assistant-message.ts`, and `response-waiting.ts` no longer call `ctx.getResponseMetrics()`; stopwatch and queue consumers degrade cleanly to elapsed wall-clock time when `extensions/response-metrics.ts` is absent.
  - **c4:** `response-metrics.ts` and `thinking-timings.ts` are deleted from `forks/pi/packages/coding-agent/src/core/`, while historical session JSONL entries with `responseMetrics`/`thinkingTimings` still load without error.
  - **c5:** `npm run test:extensions` (including `tests/extensions/response-metrics.test.mjs`, `working-stopwatch*.test.mjs`, `queued-message-watch.test.mjs`, and `extension-sync-guard.test.mjs`) and `bash tools/gate/pi-fork-typecheck.sh` pass.
  - **c6:** [`tests/extensions/response-metrics.test.mjs`](../../tests/extensions/response-metrics.test.mjs) exercises the ported contract surface whose five core test suites were deleted in `ffe0cb5a7`:
    - `preStreamPhaseLabel`: returns `"awaiting first token"` before `connectMs`, `"connecting · awaiting first token"` once `connectMs` is set, `"thinking · N"` when `reasoningDeltas` is positive, and `undefined` once `answerAtMs` or `endedAt` is set;
    - `validResponseMetrics`: accepts valid v1 payloads and rejects unknown keys, `0`/negative timestamps, and `outputTokens` when `basis === "unknown"`;
    - `ResponseMetricsTracker` basis classification: `"sdk-reported"` for positive `output` or attested zero (`output: 0` with `provider.raw.output_tokens === 0`) versus unattested `output: 0` without observed content staying `"unknown"`, `"sdk-estimate"` (rendered with `~` prefix by `responseMetricsView`) from visible content when no current or previously reported output exists, and `"unknown"` (omitting `outputTokens`) for opaque/redacted thinking blocks when the tracker has no current or previously reported output (while positive/attested-zero output or a previously `"sdk-reported"` basis still yields/retains `"sdk-reported"`);
    - `registerMessageHints("response-metrics", ...)` callback invocation: returns `{ label, status: "info" }` from `details.label` or `latestView?.label`, and `undefined` when neither is present;
    and [`extensions/README.md`](../../extensions/README.md) lists `` `response-metrics` `` in its `Included:` list.
- **Settled:** **do not re-open.** Exact `H4` contract from [§4](upstream-extension-points.md#4-the-five-new-core-hooks): `agent-loop` is sole stamper of timing fields; `answerAtMs` fires on first visible text or tool call (not reasoning deltas); missing timestamps are `undefined`; single `response-metrics` extension is sole writer of derived metrics snapshots on `pi.events`; consumers degrade cleanly to elapsed wall-clock time when extension is absent.
- **Preconditions:** Worktree clean. On trunk, `forks/pi/packages/coding-agent/src/core/response-metrics.ts` and `thinking-timings.ts` are **absent**, and these files exist: [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts), [`tests/extensions/response-metrics.test.mjs`](../../tests/extensions/response-metrics.test.mjs), [`extensions/README.md`](../../extensions/README.md), [`forks/pi/packages/agent/test/h4-stream-timings.test.ts`](../../forks/pi/packages/agent/test/h4-stream-timings.test.ts), and [`forks/pi/packages/coding-agent/test/resumed-answer-metrics.test.ts`](../../forks/pi/packages/coding-agent/test/resumed-answer-metrics.test.ts). Stop and report if any of these is missing, or if `c1`–`c5` fail on the base tree. That would be a regression to report, not something to re-implement here.
- **Tests first:** Add the `c6` unit tests to [`tests/extensions/response-metrics.test.mjs`](../../tests/extensions/response-metrics.test.mjs) against the existing exports of [`extensions/response-metrics.ts`](../../extensions/response-metrics.ts), then run `node --test tests/extensions/response-metrics.test.mjs`. If all new assertions pass against existing code, record the green test output (this is a coverage backfill on already-landed code, not a new runtime feature); if any assertion fails, stop and fix the genuine contract defect in `extensions/response-metrics.ts` before committing.
- **Change:**
  - [`tests/extensions/response-metrics.test.mjs`](../../tests/extensions/response-metrics.test.mjs): add unit tests covering every branch named in `c6` (`preStreamPhaseLabel`, `validResponseMetrics`, `ResponseMetricsTracker` basis classification for positive/attested-zero reported output, estimate, and opaque thinking without current or previously reported output, and `registerMessageHints("response-metrics", ...)` callback invocation).
  - [`extensions/README.md`](../../extensions/README.md): add `` `response-metrics` `` to the `Included:` list (alphabetical order between `quota-resume` and `session-lifecycle`).
  - No `forks/pi/` changes, and no `extensions/response-metrics.ts` edits unless a `c6` test exposes a real contract defect.
- **Gates:**
  - `npm run test:extensions`
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi`
  - `npm run perf:profile`
  - `rg 'getResponseMetrics' forks/pi/packages/coding-agent/src/ extensions/` returns zero matches
- **Fences:** Tier-3 fence: change only `tests/extensions/response-metrics.test.mjs` and `extensions/README.md` (plus a targeted fix in `extensions/response-metrics.ts` only if a `c6` test exposes a genuine defect). Do not touch `runtime-info.ts`, `modelFallbacks`, `api-performance-recorder.ts`, or any `forks/pi/` file already delivered in `ffe0cb5a7`.
- **Commit message:** `test(extensions): backfill response-metrics unit coverage and list in README`
- **Report:** Green gate outputs for `c1`–`c6`, empty `rg 'getResponseMetrics'` confirmation, and summary of the added `response-metrics.test.mjs` cases and `extensions/README.md` update.

### Task s2c: Add H5 model_error fallback and getRuntimeProvenance, move B2b /runtime and B5 modelFallbacks

- **After:** s2b
- **Satisfied dependency:** Task `s1b` was delivered in commit `45a44dbdb` (`/model-info` extraction); it no longer needs an open queue dependency.
- **Seat:** build
- **Waits on questions:** none
- **Status:** The code extraction is **already on trunk.** Commit `8455fde29` (`feat(pi,extensions): add H5 model_error and runtime provenance, extract /runtime and model-fallback`, reachable from `main`) added `H5` (`model_error` event + `ctx.getRuntimeProvenance()`), extracted `/runtime` into [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) and `modelFallbacks` into [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts), registered `model-fallback.ts` in [`extensions/pack.json`](../../extensions/pack.json), deleted core `runtime-info.ts` and `runtime-info.test.ts`, removed built-in `/runtime` slash wiring, added `runtime-provenance-context.test.ts`, `tests/extensions/model-fallback.test.mjs`, and `/runtime` tests in `tests/extensions/runtime-inspect.test.mjs`, and rewrote `agent-session-model-fallback.test.ts` onto `H5`. A build run against `af681d13f` confirmed `c1`–`c5` on that tree. This task is therefore no longer the original code extraction. What remains is to re-check `c1`–`c5` and close the two pieces `8455fde29` left out (`c6`): unit-test coverage backfill in `tests/extensions/runtime-inspect.test.mjs` and `tests/extensions/model-fallback.test.mjs` for the remaining exported helpers/defensive branches, plus listing `model-fallback` and `runtime-inspect` in `extensions/README.md`. *Designer amendment, 2026-12-20; the owner may overturn it.*
- **Criteria:**
  - **c1:** `ctx.getRuntimeProvenance()` returns a read-only snapshot of `runtimeBuildIdentity` plus loaded extension identities (`name`, `path`, `version`, `commit`, `dirty`, `origin`, `entryDigest`, `uncertainty`; `extensions: []` under `--no-extensions`).
  - **c2:** `extensions/runtime-inspect.ts` implements `/runtime` using `ctx.getRuntimeProvenance()`, `node:inspector` URL presence, and optional transport/responsiveness health providers (reporting `"unavailable"` when absent); `forks/pi/packages/coding-agent/src/core/runtime-info.ts` is deleted.
  - **c3:** `pi.on("model_error", handler)` (`H5`) fires after built-in retries exhaust or on non-retryable errors (e.g. HTTP 451), receives `{ model, error, reason, visited }`, runs handlers in registration order (first valid applicable fallback wins), caps retries at `maxFallbackHops = 3` with per-turn `visited` cycle guard, skips unknown/virtual/visited/unapplicable candidates, runs `_omitRecoveryAttempt` cleanup, and catches/logs throwing handlers so the original error surfaces verbatim.
  - **c4:** `extensions/model-fallback.ts` exists, is registered in `extensions/pack.json`, reads existing `modelFallbacks` settings key without schema migration, and handles `model_error`.
  - **c5:** `npm run test:extensions`, `bash tools/gate/pi-fork-typecheck.sh`, and `npm run test:fork-units -- --fork pi` pass.
  - **c6:** Backfill unit-test coverage for `runtime-inspect` and `model-fallback` and list both extensions in `extensions/README.md`:
    - [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs) directly exercises `getRuntimeInfo` and `formatRuntimeInfo`:
      - ported assertions from the deleted core `runtime-info.test.ts`: calling `getRuntimeInfo(provenance)` on unstamped-source provenance preserves `build` (`origin: "source_unstamped"`, `forkCommit: null`, `buildDigest: null`, `dirty: null`) and `inspector.automaticEnablement === "disabled_missing_authoritative_yolo_contract"` without activating an inspector or performing filesystem reads (reporting `status: "disabled"`, `origin: "not_started"` when no inspector URL is active), and `formatRuntimeInfo(info)` is deterministic/idempotent across repeated calls;
      - additional unit coverage for `extensions/runtime-inspect.ts`: `getRuntimeInfo(provenance)` returns the full shape `{ schemaVersion: 1, build, extensions, transport: undefined, responsiveness: undefined, inspector: { status, origin, automaticEnablement: "disabled_missing_authoritative_yolo_contract" } }` with `status`/`origin` matching `!!inspectorUrl()`, and `formatRuntimeInfo(info)` renders `dirty: true` as `"dirty"`, `dirty: false` as `"clean"`, `dirty: null` as `"unknown"`, null `version`/`commit`/`entryDigest`/`buildDigest`/`forkCommit` as `"unknown"`, null `uncertainty` as `"none"`, and partial `transport`/`responsiveness` health objects without `observedHealth`/`health` as `"unavailable"` on their observed-health lines;
    - [`tests/extensions/model-fallback.test.mjs`](../../tests/extensions/model-fallback.test.mjs) exercises the remaining `extensions/model-fallback.ts` branches:
      - the default export registers a `"model_error"` handler on `pi`;
      - missing `settings.json`, malformed JSON, non-object `modelFallbacks`, and non-array/empty `modelFallbacks[key]` return `undefined` without throwing;
      - non-string entries inside `modelFallbacks[key]` are filtered out while valid string candidates are returned;
    - and [`extensions/README.md`](../../extensions/README.md) lists `` `model-fallback` `` and `` `runtime-inspect` `` in its `Included:` list (alphabetical order: `` `model-fallback` `` between `` `footer` `` and `` `or-route` ``; `` `runtime-inspect` `` between `` `response-metrics` `` and `` `session-lifecycle` ``).
- **Settled:** **do not re-open.** Exact `H5` contract from [§4](upstream-extension-points.md#4-the-five-new-core-hooks): `AgentSession` owns active model selection, `visited` set, `maxFallbackHops = 3`, `_omitRecoveryAttempt` cleanup, and `model_select` (`source: "fallback"`) / `model_fallback` events; `modelFallbacks` keeps its existing `settings.json` key and schema; `runtime-build.ts` and `runtime-provenance.ts` stay in core.
- **Preconditions:** Worktree clean. On trunk, `forks/pi/packages/coding-agent/src/core/runtime-info.ts` and `forks/pi/packages/coding-agent/test/runtime-info.test.ts` are **absent**, and these files exist: [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts), [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts), [`extensions/pack.json`](../../extensions/pack.json), [`extensions/README.md`](../../extensions/README.md), [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs), [`tests/extensions/model-fallback.test.mjs`](../../tests/extensions/model-fallback.test.mjs), [`forks/pi/packages/coding-agent/test/suite/runtime-provenance-context.test.ts`](../../forks/pi/packages/coding-agent/test/suite/runtime-provenance-context.test.ts), and [`forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts`](../../forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts). Stop and report if any of these is missing, or if `c1`–`c5` fail on the base tree. That would be a regression to report, not something to re-implement here.
- **Tests first:** Add the `c6` unit tests to [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs) and [`tests/extensions/model-fallback.test.mjs`](../../tests/extensions/model-fallback.test.mjs) against the existing exports of [`extensions/runtime-inspect.ts`](../../extensions/runtime-inspect.ts) and [`extensions/model-fallback.ts`](../../extensions/model-fallback.ts), then run `node --test tests/extensions/runtime-inspect.test.mjs tests/extensions/model-fallback.test.mjs`. If all new assertions pass against existing code, record the green test output (this is a coverage backfill on already-landed code, not a new runtime feature); if any assertion fails, stop and fix the genuine contract defect in `extensions/runtime-inspect.ts` or `extensions/model-fallback.ts` before committing.
- **Change:**
  - [`tests/extensions/runtime-inspect.test.mjs`](../../tests/extensions/runtime-inspect.test.mjs): add unit tests covering every `runtime-inspect` branch named in `c6`.
  - [`tests/extensions/model-fallback.test.mjs`](../../tests/extensions/model-fallback.test.mjs): add unit tests covering every `model-fallback` branch named in `c6`.
  - [`extensions/README.md`](../../extensions/README.md): add `` `model-fallback` `` (between `` `footer` `` and `` `or-route` ``) and `` `runtime-inspect` `` (between `` `response-metrics` `` and `` `session-lifecycle` ``) to the `Included:` list.
  - No `forks/pi/` changes, and no `extensions/runtime-inspect.ts` or `extensions/model-fallback.ts` edits unless a `c6` test exposes a real contract defect.
- **Gates:**
  - `npm run test:extensions`
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi`
  - `rg 'runtime-info|formatRuntimeInfo' forks/pi/packages/coding-agent/src/ forks/pi/packages/coding-agent/test/` returns zero matches
- **Fences:** Tier-3 fence: change only `tests/extensions/runtime-inspect.test.mjs`, `tests/extensions/model-fallback.test.mjs`, and `extensions/README.md` (plus a targeted fix in `extensions/runtime-inspect.ts` or `extensions/model-fallback.ts` only if a `c6` test exposes a genuine defect). Do not touch `runtime-build.ts`, `runtime-provenance.ts`, `thinking-repetition.ts`, `repeated-tool-calls.ts`, or any `forks/pi/` file already delivered in `8455fde29`.
- **Commit message:** `test(extensions): backfill runtime-inspect and model-fallback coverage and list in README`
- **Report:** Green gate outputs for `c1`–`c6`, empty `rg 'runtime-info|formatRuntimeInfo'` confirmation, and summary of the added `runtime-inspect.test.mjs` / `model-fallback.test.mjs` cases and `extensions/README.md` update.

### Task s4a: Add H2 transport-attempt observer and move B7 API performance recording into extensions/

- **After:** s2c
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `ModelRuntime.onTransportAttempt(observer)` and optional `onTransportPhase` in `packages/ai` (`H2`) emit immutable, content-free `TransportAttemptEvent` structs on every completed or failed transport attempt (including retries) and Codex WS phase transitions (`connect`/`reuse`/`fallback`), with zero observers incurring zero allocation beyond one check and observer exceptions swallowed.
  - **c2:** `extensions/api-performance.ts` exists, is registered in `extensions/pack.json`, preserves `LocalPerformanceRecorder` bounds (`maxQueued = 128`, `256 KiB` line cap, drop-newest with `dropped` counter, `8 MiB` rotation across `4` retained files, and a `250 ms` bounded asynchronous drain on `beforeExit` and `session_shutdown`), preserves the existing JSONL path/schema, and answers `/runtime` transport health queries. Explicit `process.exit()` bypasses asynchronous lifecycle draining; wrapping `process.exit` and adding synchronous exit-path disk writes are out of scope (`D-EP2`).
  - **c3:** `api-performance-recorder.ts`, `performance-correlation.ts`, and `transport-recording.ts` are deleted from `forks/pi/packages/coding-agent/src/core/` while `sanitizeWorkspaceSlug` remains available to `cached-telemetry.ts`.
  - **c4:** `npm run test:extensions` (including ported `tests/extensions/api-performance.test.mjs` and `extension-sync-guard.test.mjs`), `bash tools/gate/pi-fork-typecheck.sh`, and `npm run perf:profile` (`fsSyncCalls === 0`) pass.
- **Settled:** **do not re-open.** Exact `H2` contract from [§4](upstream-extension-points.md#4-the-five-new-core-hooks) and [OQ-EP2](upstream-extension-points.md#decision-ledger) = A: `packages/ai` emits immutable content-free attempt structs; extension owns JSONL buffering, retention, rotation, and async disk writes; zero sync I/O on render/event paths; `provider-response-capture.ts` remains unconditionally in core.
- **Preconditions:** Task `s2c` landed; `model-runtime.ts:76-100,245,302,803-830` and `cached-telemetry.ts:19` match the Map. Stop and report if `openai-codex-responses.ts:1651` phase observer signature has changed incompatibly.
- **Tests first:** Create `tests/extensions/api-performance.test.mjs` porting backpressure (`maxQueued = 128`, drop-newest + `dropped` counter), `256 KiB` line cap, `8 MiB` rotation across `4` files, and `250 ms` shutdown drain tests from [`api-performance-recorder.test.ts`](../../forks/pi/packages/coding-agent/test/api-performance-recorder.test.ts) and [`api-performance-shutdown.test.ts`](../../forks/pi/packages/coding-agent/test/api-performance-shutdown.test.ts):
  ```js
  import assert from "node:assert/strict";
  import { mkdtempSync, rmSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  import { readFileSync } from "node:fs";
  import { stripTypeScriptTypes } from "node:module";
  import test from "node:test";

  const src = readFileSync(new URL("../../extensions/api-performance.ts", import.meta.url), "utf8");
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`);

  test("enforces maxQueued=128 drop-newest and 256 KiB line cap without throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-api-perf-"));
    try {
      const rec = new mod.LocalPerformanceRecorder(dir, { maxQueued: 128 });
      const oversized = { kind: "attempt", provider: "openai", pad: "x".repeat(300 * 1024) };
      rec.record(oversized);
      const health = rec.getHealth();
      assert.equal(health.droppedOversized >= 1, true);
      await rec.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  ```
  Red command: `node --test tests/extensions/api-performance.test.mjs`
- **Change:**
  - [`forks/pi/packages/ai/src/api/performance.ts`](../../forks/pi/packages/ai/src/api/performance.ts) & [`openai-codex-responses.ts`](../../forks/pi/packages/ai/src/api/openai-codex-responses.ts) (`~1651`): slim down to pure `TransportAttemptEvent` / `onTransportPhase` emission with zero disk I/O.
  - [`forks/pi/packages/coding-agent/src/core/model-runtime.ts`](../../forks/pi/packages/coding-agent/src/core/model-runtime.ts) (`~76-100,245,302,803-830`), [`model-registry.ts`](../../forks/pi/packages/coding-agent/src/core/model-registry.ts) (`~31,61-62`), [`sdk.ts`](../../forks/pi/packages/coding-agent/src/core/sdk.ts) (`~20`), [`runner.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts), [`types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts): expose `onTransportAttempt(observer): () => void` on `ModelRuntime` / `ExtensionAPI`; remove `LocalPerformanceRecorder` ownership from core.
  - Move `sanitizeWorkspaceSlug` into a small core helper (or [`cached-telemetry.ts`](../../forks/pi/packages/coding-agent/src/core/compaction/cached-telemetry.ts)) before deleting [`transport-recording.ts`](../../forks/pi/packages/coding-agent/src/core/transport-recording.ts), [`api-performance-recorder.ts`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts), and [`performance-correlation.ts`](../../forks/pi/packages/coding-agent/src/core/performance-correlation.ts).
  - `extensions/api-performance.ts` (**new**): port `LocalPerformanceRecorder`, correlation state, and directory resolution using async `node:fs/promises` (keeping the `250 ms` bounded `beforeExit`/`session_shutdown` drain); publish health for `/runtime` via `pi.events`. Add entry to [`extensions/pack.json`](../../extensions/pack.json).
- **Gates:**
  - `npm run test:extensions`
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `npm run test:fork-units -- --fork pi`
  - `npm run perf:profile`
- **Fences:** Tier-3 fence: do not touch `provider-response-capture.ts`, `startup-perf.ts`, or `core-telemetry.ts` (B8 belongs to Task `s4b`).
- **Commit message:** `feat(pi,extensions): add H2 transport-attempt observer and extract api-performance`
- **Report:** Red test output, green gate outputs, and confirmation that `cached-telemetry.ts` still typechecks and passes `pi/packages/coding-agent-cached-compaction-telemetry`.

### Task s4b: Move B8 core responsiveness, lag, stream-gap, and scroll-drift telemetry into extensions/perf-flight-recorder.ts

- **After:** s4a
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `core-telemetry.ts`, `stream-gap-logger.ts`, and `scroll-drift-logger.ts` disk writers are removed from `forks/pi`, while `startup-perf.ts` and `provider-response-capture.ts` remain unconditionally in core (with `startup-perf.ts` keeping only the minimal lag-sampling helper it imports).
  - **c2:** `forks/pi/packages/tui/src/responsiveness.ts` adds `"scroll_drift"` to `TUI_RESPONSIVENESS_KINDS`, and `layout.ts` emits `"scroll_drift"` via `getTuiResponsivenessObservation` with zero disk I/O in `packages/tui`.
  - **c3:** `extensions/perf-flight-recorder.ts` absorbs `StreamGapTracker` (driven by `message_update` / `turn_start` / `turn_end`), `"scroll_drift"` recording (driven by `subscribeTuiResponsiveness`), and responsiveness health reporting for `/runtime`, using async `node:fs/promises` exclusively (zero `*Sync` calls).
  - **c4:** `pi.core-responsiveness` read-time filters remain intact in `interactive-mode.ts:4957`, `tree-selector.ts:345`, and `export-html/template.js:459`.
  - **c5:** `npm test`, `npm run test:fork-units`, `npm run perf:profile` (`fsSyncCalls === 0`), and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled:** **do not re-open.** Per [OQ-EP2](upstream-extension-points.md#decision-ledger) = A, `B8` (`core-telemetry.ts`, `event-loop-lag.ts`, `stream-gap-logger.ts`, `scroll-drift-logger.ts` from `cf6b6acb5`) moves into `extensions/perf-flight-recorder.ts`; only `startup-perf.ts` and `provider-response-capture.ts` remain unconditionally in core; existing `pi.core-responsiveness` session-file filters stay in core.
- **Preconditions:** Task `s4a` landed; `stream-gap-logger.ts`, `scroll-drift-logger.ts`, `layout.ts:9`, and `startup-perf.ts:32-39` match the Map. Stop and report if `subscribeTuiResponsiveness` observer cap (`4`) is exceeded in tests.
- **Tests first:** Extend [`tests/extensions/perf-flight-recorder.test.mjs`](../../tests/extensions/perf-flight-recorder.test.mjs) with async tests ported from [`stream-gap-logger.test.ts`](../../forks/pi/packages/coding-agent/test/stream-gap-logger.test.ts) and [`scroll-drift-logger.test.ts`](../../forks/pi/packages/tui/test/scroll-drift-logger.test.ts), verifying inter-delta pauses `>= 300 ms` write metadata-only JSONL asynchronously to `stream-gaps.jsonl` (respecting `PI_STREAM_GAP_LOG=0`), `"scroll_drift"` responsiveness events write `scroll-drift.jsonl` asynchronously (respecting `PI_SCROLL_DRIFT_LOG=0`), and `extension-sync-guard.test.mjs` reports zero sync calls in `perf-flight-recorder.ts`:
  ```js
  test("records inter-delta stream gaps and TUI scroll_drift events asynchronously", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-pfr-b8-"));
    try {
      const gapRecords = [];
      const tracker = new mod.StreamGapTracker({
        thresholdMs: 300,
        burstWindowMs: 50,
        now: () => clock,
        onRecord: (r) => gapRecords.push(r),
      });
      let clock = 1000;
      tracker.onTurnStart({ provider: "anthropic", model: "claude", api: "anthropic-messages", turnIndex: 1 });
      tracker.onTextDelta("hello");
      clock = 1450;
      tracker.onTextDelta(" world");
      clock = 1520;
      tracker.onTurnEnd();
      assert.equal(gapRecords.length, 1);
      assert.equal(gapRecords[0].gapMs, 450);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  ```
  Red command: `node --test tests/extensions/perf-flight-recorder.test.mjs`
- **Change:**
  - [`forks/pi/packages/tui/src/responsiveness.ts`](../../forks/pi/packages/tui/src/responsiveness.ts) (`~2-18`): add `"scroll_drift"` to `TUI_RESPONSIVENESS_KINDS`.
  - [`forks/pi/packages/tui/src/layout.ts`](../../forks/pi/packages/tui/src/layout.ts) (`~9`) & [`scroll-view.ts`](../../forks/pi/packages/tui/src/components/scroll-view.ts) (`~2`): keep pure `hashScrollLine` / `detectScrollDrift` (small pure helper in `packages/tui`), emit `"scroll_drift"` via `getTuiResponsivenessObservation()?.emit("scroll_drift", record.anchorDelta, JSON.stringify(record))`, and delete disk-writing [`scroll-drift-logger.ts`](../../forks/pi/packages/tui/src/scroll-drift-logger.ts).
  - [`forks/pi/packages/coding-agent/src/core/agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts) (`~117,168`) & [`session-manager.ts`](../../forks/pi/packages/coding-agent/src/core/session-manager.ts) (`~43,2317`): remove `CoreTelemetry` and `StreamGapTracker` wiring; delete [`core-telemetry.ts`](../../forks/pi/packages/coding-agent/src/core/core-telemetry.ts) and [`stream-gap-logger.ts`](../../forks/pi/packages/coding-agent/src/core/stream-gap-logger.ts). Keep the minimal lag helper required by [`startup-perf.ts`](../../forks/pi/packages/coding-agent/src/core/startup-perf.ts) (`~32-39`).
  - [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts): add `StreamGapTracker` wired to `message_update` (`text_delta`) / `turn_start` / `turn_end`, handle `"scroll_drift"` inside the existing `subscribeTuiResponsiveness` callback, write bounded rotated JSONL asynchronously via `node:fs/promises`, and answer `/runtime` responsiveness health queries via `pi.events`.
  - Keep read-time filters for historical `pi.core-responsiveness` entries in [`interactive-mode.ts:4957`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L4957), [`tree-selector.ts:345`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tree-selector.ts#L345), and [`export-html/template.js:459`](../../forks/pi/packages/coding-agent/src/core/export-html/template.js#L459).
- **Gates:**
  - `npm test`
  - `npm run test:fork-units`
  - `npm run perf:profile`
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `bin/pi-forks check`
- **Fences:** Tier-3 fence: do not touch `startup-perf.ts`'s boot instrumentation, `provider-response-capture.ts`, `thinking-repetition.ts`, `repeated-tool-calls.ts`, or `pi.core-responsiveness` read filters.
- **Commit message:** `refactor(pi,extensions): move B8 responsiveness, stream-gap, and scroll-drift telemetry into perf-flight-recorder`
- **Report:** Red test output, full green gate outputs (`npm test`, `npm run test:fork-units`, `npm run perf:profile` confirming `fsSyncCalls === 0`, `pi-fork-typecheck.sh`), and final `rg 'workflow-source|reply-workflow-script|isAsyncAgentLaunch' forks/pi/packages/` empty confirmation.

## Ships with

- **Tests by level and case:**
  - Unit (extensions): `tests/extensions/runtime-inspect.test.mjs` (`/model-info`, `/runtime`, unavailable health), `tests/extensions/response-metrics.test.mjs` (`MIN_ELAPSED_MS_FOR_RATE`, `answerAtMs` vs `responseAtMs`, `undefined` timestamps), `tests/extensions/model-fallback.test.mjs` (ordered candidates, `visited`, unconfigured no-op), `tests/extensions/api-performance.test.mjs` (`maxQueued = 128`, `256 KiB` cap, `8 MiB` × `4` rotation, `250 ms` drain), `tests/extensions/perf-flight-recorder.test.mjs` (`StreamGapTracker` burst/pause, `"scroll_drift"` async JSONL, opt-out env vars).
  - Unit (forks): `assistant-block-folder.test.ts` (`H1` ordering, duplicate-id, throwing matcher, `closed: false`), `pi-subagents/test/unit/workflow-source-folder.test.ts`, `pi/packages/tui` `scroll_drift` emission test.
  - Integration / gates: `npm test` (includes `tests/extensions/extension-sync-guard.test.mjs`, `test:perf`, `test:native-tui`, `test:profiler`), `npm run test:fork-units`, `npm run perf:profile` (`fsSyncCalls === 0`), `bash tools/gate/pi-fork-typecheck.sh`, `bin/pi-forks check`.
- **Tests that break and must be rewritten (never relaxed):**
  - [`tests/extensions/working-stopwatch.test.mjs`](../../tests/extensions/working-stopwatch.test.mjs) and [`tests/extensions/queued-message-watch.test.mjs`](../../tests/extensions/queued-message-watch.test.mjs) — already rewritten on trunk (`ffe0cb5a7`) to drive `pi.events` (`"response_metrics:update"`) and assert clean wall-clock degradation when absent.
  - [`forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts`](../../forks/pi/packages/coding-agent/test/suite/agent-session-model-fallback.test.ts) — already rewritten on trunk (`8455fde29`) to register an `H5` `model_error` handler instead of relying on core reading `modelFallbacks`.
- **Docs to update when the final stage (`s4b`) lands:**
  - [`extensions/README.md`](../../extensions/README.md) — ensure `api-performance.ts` is listed (`response-metrics` landed in `af681d13f`; `model-fallback` and `runtime-inspect` are added in Task `s2c`).
  - Check behavioral claims in [`docs/reference/interactive-frame-budget.md`](../reference/interactive-frame-budget.md), [`docs/reference/scroll-stability.md`](../reference/scroll-stability.md), [`docs/reference/self-profiling-harness.md`](../reference/self-profiling-harness.md), and [`docs/reference/status-bar.md`](../reference/status-bar.md) for any claim that `stream-gap-logger.ts`, `scroll-drift-logger.ts`, or `getResponseMetrics()` lives in core.
  - Update [`roadmap.md`](../../roadmap.md) and graduate/retire this plan only once all tasks (`s1a`–`s4b`) land and verify.
- **Surfaces neither code nor docs:**
  - [`extensions/pack.json`](../../extensions/pack.json) — add every new extension file.
  - `settings.json` keys `modelFallbacks` and API-performance settings — keep existing keys and schemas unchanged.
  - Environment switches `PI_STREAM_GAP_LOG`, `PI_SCROLL_DRIFT_LOG`, `PI_PERF_FLIGHT_RECORDER` — preserve exact opt-out values (`0`, `off`, `false`).
- **Cheap vs. stop-and-ask:**
  - **Cheap and yours:** exact `pi.events` channel names (`"response_metrics:update"`, `"runtime_inspect:health_query"`), internal helper file names inside `forks/pi-subagents/src/extension/`, and internal queue data structures inside `extensions/api-performance.ts`.
  - **Stop and ask:** any change to `settings.json` keys, any change to on-disk JSONL record schemas (`stream-gaps.jsonl`, `scroll-drift.jsonl`, `perf-stalls.jsonl`, API performance JSONL), or any removal of `B6` (`thinking-repetition.ts` / `repeated-tool-calls.ts`) or Category A2 invariants.

## Don't

- **Don't execute Stage 3 or add `H3`:** [OQ-EP3](upstream-extension-points.md#decision-ledger) = A keeps `thinking-repetition.ts` and `repeated-tool-calls.ts` (`B6`) in `forks/pi` core.
- **Don't open upstream PRs on `earendil-works/pi`:** [OQ-EP1](upstream-extension-points.md#decision-ledger) = A defers upstream PRs until local extraction is proved end-to-end.
- **Don't manually re-export `patch/pi` or edit `patch/*` refs:** CI auto-projects `main:forks/*` onto `origin/patch/*` since `343595046` ([`.github/workflows/publish-patch-branches.yml`](../../.github/workflows/publish-patch-branches.yml)).
- **Don't extract Category A2 subsystems:** compaction, session persistence, TUI rendering/scroll stability, `startup-perf.ts`, `provider-response-capture.ts`, and `runtime-build.ts` stay in `forks/pi`.
- **Don't copy sync `fs.*Sync` calls into `extensions/`:** `extension-sync-guard.test.mjs` and `npm run perf:profile` (`fsSyncCalls === 0`) enforce async I/O on the extension surface.

## Blockers

None. [OQ-EP1](upstream-extension-points.md#decision-ledger), [OQ-EP2](upstream-extension-points.md#decision-ledger), and [OQ-EP3](upstream-extension-points.md#decision-ledger) are settled in [upstream-extension-points.md](upstream-extension-points.md#decision-ledger), and Stage 0 is satisfied by CI (`343595046`).
