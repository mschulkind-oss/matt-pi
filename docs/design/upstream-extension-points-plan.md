---
title: "Upstream extension points — Implementation Plan Seed"
date: 2026-12-17
status: draft
stage: DESIGN
planning-actions: none
depends-on:
  - upstream-extension-points.md#OQ-EP1
  - upstream-extension-points.md#OQ-EP2
  - upstream-extension-points.md#OQ-EP3
next: "Wait for OQ-EP1, OQ-EP2, and OQ-EP3 rulings, then complete this plan against the repository tree."
tags: [pi, forks, extensions, upstream, plan]
summary: "Seed of the implementation plan for extracting movable forks/pi features behind thin upstream-idiomatic hooks; parks file touchpoints, consumer migrations, and verification notes surfaced during design."
vantage:
  status-chip: true
---

# Upstream extension points — Implementation Plan Seed

**Status:** 2026-12-17 — seeded during design; not a hand-off, and incomplete until the design is accepted.

> [!NOTE]
> **Precedence.** [The design doc](upstream-extension-points.md) wins on every behavioral, API, and boundary question. This file is a parking lot for file touchpoints, consumer dependencies, and verification notes that surfaced during the audit. A planner will complete the full file map, reuse survey, and task list against the repository tree once [OQ-EP1](upstream-extension-points.md#OQ-EP1)–[OQ-EP3](upstream-extension-points.md#OQ-EP3) are ruled and the design reaches `status: accepted`.

## Surfaced touchpoints by stage

### Stage 0 — Sync `patch/pi` with `HEAD:forks/pi`

- Re-export the 15 post-snapshot commits (`8b9e86d21..3fb8106ce`) onto `patch/pi` and update [`yolo-packs/fork-pins/pi`](../../yolo-packs/fork-pins/pi) before starting any extraction.
- Verify `bin/pi-forks check`, `patch-branch verify`, and `git diff patch/pi HEAD:forks/pi` is empty.

### Stage 1 — Zero-new-hook extractions (B1, B2a)

- **B1 (transcript heuristics):** Audit [`tool-execution.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts) (`isAsyncAgentLaunch` and agent/watch/task branches) and [`custom-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts) and move them into `forks/pi-subagents`, `forks/pi-background-tasks`, and `forks/pi-manage-todo-list` using existing `getCompactHints` / `register*Activity`.
- **B2a (`/model-info`):** Move [`model-info.ts`](../../forks/pi/packages/coding-agent/src/core/model-info.ts) and its slash-command entry in [`slash-commands.ts`](../../forks/pi/packages/coding-agent/src/core/slash-commands.ts) / [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) into [`extensions/`](../../extensions/).

### Stage 2 — UI, timing, fallback, and provenance extractions (`H1`, `H4`, `H5`)

- **B3 (`H1` assistant block folder):**
  - Preserve closed and unclosed (`closed: false`) streaming fence behavior from [`workflow-source.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/workflow-source.ts) and port [`workflow-source.test.ts`](../../forks/pi/packages/coding-agent/test/workflow-source.test.ts) to `forks/pi-subagents`.
  - Remove the `workflow-source.ts` import from [`assistant-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts).
- **B4 (`H4` stream-timing lifecycle events):**
  - Check all four current consumers of `getResponseMetrics()` before removing it from core: [`extensions/working-stopwatch.ts`](../../extensions/working-stopwatch.ts), [`extensions/queued-message-watch.ts`](../../extensions/queued-message-watch.ts), [`footer-data-provider.ts`](../../forks/pi/packages/coding-agent/src/core/footer-data-provider.ts), and [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) (`streamingComponent.setResponseMetricsProvider`).
  - Route the derived `ResponseMetricsView` through a single `response-metrics` extension publishing immutable snapshots on `pi.events` (plus `registerMessageHints` for transcript annotations), with stopwatch/queue consumers degrading cleanly to elapsed wall-clock time if the extension is absent.
  - Keep the `MIN_ELAPSED_MS_FOR_RATE = 1000` suppression and `responseAtMs` / `answerAtMs` distinction (visible text or tool call vs reasoning deltas) from [`response-metrics.ts`](../../forks/pi/packages/coding-agent/src/core/response-metrics.ts).
- **B2b & B5 (`H5` `model_error` fallback + `getRuntimeProvenance`):**
  - Preserve `visited`-set cycle guarding, ordered fallback-candidate skip-on-`_applyModel`-failure behavior, and `_omitRecoveryAttempt` cleanup from [`agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts) when moving `modelFallbacks` policy out of core; keep `modelFallbacks` schema compatibility in [`settings-schema.ts`](../../forks/pi/packages/coding-agent/src/core/settings-schema.ts) / [`settings-manager.ts`](../../forks/pi/packages/coding-agent/src/core/settings-manager.ts).
  - Check [`runtime-info.ts`](../../forks/pi/packages/coding-agent/src/core/runtime-info.ts) and [`runtime-provenance.ts`](../../forks/pi/packages/coding-agent/src/core/runtime-provenance.ts): `getRuntimeInfo` reads `runtimeBuildIdentity`, loaded extension entry digests, `runtime.getTransportRecordingStatus()`, `getCoreTelemetryStatus(owner)`, and `node:inspector` URL presence. Verify how transport/responsiveness health sections resolve once [OQ-EP2](upstream-extension-points.md#OQ-EP2) is ruled.

### Stage 3 — Loop & repetition guards (`H3`, B6)

- Blocked on [OQ-EP3](upstream-extension-points.md#OQ-EP3) — skip this stage entirely if [OQ-EP3](upstream-extension-points.md#OQ-EP3) chooses A.
- Touchpoints if [OQ-EP3](upstream-extension-points.md#OQ-EP3) chooses B: [`thinking-repetition.ts`](../../forks/pi/packages/agent/src/thinking-repetition.ts), [`repeated-tool-calls.ts`](../../forks/pi/packages/coding-agent/src/core/repeated-tool-calls.ts), and recovery wiring in [`agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts).

### Stage 4 — Transport performance & lag telemetry (`H2`, B7, B8)

- Blocked on [OQ-EP2](upstream-extension-points.md#OQ-EP2) — scope (B7 only vs B7 + B8 vs skip) depends on the ruling.
- Touchpoints if B7 moves: [`packages/ai/src/api/performance.ts`](../../forks/pi/packages/ai/src/api/performance.ts), [`api-performance-recorder.ts`](../../forks/pi/packages/coding-agent/src/core/api-performance-recorder.ts), [`performance-correlation.ts`](../../forks/pi/packages/coding-agent/src/core/performance-correlation.ts), [`transport-recording.ts`](../../forks/pi/packages/coding-agent/src/core/transport-recording.ts), and `ModelRuntime` wiring in [`model-runtime.ts`](../../forks/pi/packages/coding-agent/src/core/model-runtime.ts). Preserve `LocalPerformanceRecorder` defaults (`maxQueued = 128`, `256 KiB` line cap, drop-newest on backpressure, `8 MiB` rotation across `4` retained files, `250 ms` `process.exit` drain budget).
- Touchpoints if B8 moves: [`core-telemetry.ts`](../../forks/pi/packages/coding-agent/src/core/core-telemetry.ts), [`event-loop-lag.ts`](../../forks/pi/packages/coding-agent/src/core/event-loop-lag.ts), and [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts). Keep existing `pi.core-responsiveness` entry filters in [`session-manager.ts`](../../forks/pi/packages/coding-agent/src/core/session-manager.ts), [`tree-selector.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tree-selector.ts), [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts), and [`export-html/template.js`](../../forks/pi/packages/coding-agent/src/core/export-html/template.js) so older session files stay clean.

## Verification notes for the planner

- Preserve existing `forks/pi` unit tests as behavioral specs by porting each extracted subsystem's tests into `tests/extensions/` (or the owning sibling fork) in the same commit as the extraction.
- Gate every stage on `npm test`, `npm run test:fork-units`, `npm run perf:profile` (`fsSyncCalls === 0`), and `bin/pi-forks check`.
- Upstreaming cadence for Category A1 hooks and standalone Category A2 bugfixes is blocked on [OQ-EP1](upstream-extension-points.md#OQ-EP1).
