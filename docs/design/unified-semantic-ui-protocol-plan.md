---
title: "Unified Semantic UI Protocol: Implementation Plan Seed"
date: 2026-12-19
status: draft
stage: DESIGN
next: "Wait for OQ-SU1 ruling in unified-semantic-ui-protocol.md, then hand off to a planner to survey the live tree and complete this plan."
depends-on:
  - unified-semantic-ui-protocol.md#OQ-SU1
tags: [pi, tui, native-tui, rpc, semantic-ui, plan-seed]
summary: "Design-time implementation seed capturing file touchpoints, symbol notes, and verification checks surfaced while authoring unified-semantic-ui-protocol.md."
vantage:
  status-chip: true
---

# Unified Semantic UI Protocol: Implementation Plan Seed

**Status:** 2026-12-19. Seeded during design; not a hand-off, and incomplete until [unified-semantic-ui-protocol.md](./unified-semantic-ui-protocol.md) is accepted.

**Precedence:** [unified-semantic-ui-protocol.md](./unified-semantic-ui-protocol.md) is the authority on behavior. Nothing here makes a design decision.

Blocked on [OQ-SU1](./unified-semantic-ui-protocol.md#OQ-SU1) because the v1 scope of Tier 2 blocking modals shapes whether `requestSemanticDialog` and `log`/`form`/`input` primitives are built in this milestone.

## Surfaced touchpoints (for planner verification)

- **`forks/pi` types & stubs:**
  - `forks/pi/packages/coding-agent/src/core/extensions/types.ts` (`SemanticNode`, `SemanticMetricItem`, `SemanticTreeNode`, `SemanticListItem`, `ExtensionUIContext.setSemanticSurface` options `priority`).
  - `forks/pi/packages/coding-agent/src/core/extensions/runner.ts` (`noOpUIContext` stubs).
- **`forks/pi` classic renderer:**
  - New module under `forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts` (`renderSemanticNode` pure function + `SemanticSurfaceComponent` wrapper).
  - `forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts` (`createExtensionUIContext`, slot containers, `resetExtensionUI`).
  - Planner check: verify whether `forks/pi/packages/tui/src/utils.ts` (`visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`) and `Theme` tokens already cover `"dim"`, `"text"`, and `"cyan"` tones without adding theme tokens.
- **`forks/pi` RPC hardening:**
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts` (`ui_attach`, `ui_detach`, `ui_resync`, `ui_flush`, `RpcDiagnostic`).
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts` (200-entry pre-attach diagnostic ring buffer, `ui_attach` response, `queueMicrotask` `ui_flush` coalescing with monotonic `seq`, `ui_resync` snapshot replay).
  - Planner check: verify how `main.ts` passes `startupDiagnostics` into `runRpcMode` so pre-attach diagnostics are captured before `ui_attach` arrives.
- **`pi-native-tui` Go adaptation:**
  - `yolo-packs/pi-native-tui/src/internal/rpc/types.go` and `client.go` (`Transport` seam, `UIAttach`, `UIDetach`, `UIResync`, `ui_flush` decoding, additive `SemanticNode` fields).
  - `yolo-packs/pi-native-tui/src/internal/semantic/render.go` (`metricsBar` adaptive 1-to-2-row collapse/wrap matching [status-bar.md](../reference/status-bar.md), `tree` `meta`/`tone`, `list` `tone`, `text` primitive, unknown-kind fallback).
  - `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` (`pendingUI` staging + atomic `ui_flush` commit, sequence-gap `ui_resync`, legacy-server fallback, and wiring `surf.Targets` into `a.semanticHits` for active semantic overlays).
- **Tier 1 extension consolidation (subject to [OQ-SU1](./unified-semantic-ui-protocol.md#OQ-SU1)):**
  - `extensions/footer.ts` (delete `renderStatusBarAnsi` and ANSI row-collapse/wrap helpers; keep single-file packaging per `extensions/pack.json` and zero extra `readFileSync` per `tests/extensions/extension-sync-guard.test.mjs`).
  - `forks/pi-manage-todo-list/src/ui/todo-widget.ts` (delete local `SemanticNode` stub and `setWidget` ANSI factory).
  - `forks/pi-subagents/src/tui/fleet-status.ts` and `fleet-roster.ts` (delete ~915 LOC ANSI fallback; leave `encodeAsyncStatusSnapshotWidget` and `encodeInspectReply` RPC shims untouched).
  - `forks/pi-background-tasks/index.ts` and `tui.ts` (`TaskStatusWidget` only under Option A of [OQ-SU1](./unified-semantic-ui-protocol.md#OQ-SU1)).
  - `extensions/working-stopwatch.ts`, `extensions/quota-resume.ts`, `extensions/queued-message-watch.ts`.
- **Verification commands to keep green:**
  - `npm test`
  - `npm run test:fork-units`
  - `npm run test:native-tui`
  - `npm run test:native-tui-compare`
  - `npm run test:native-tui-visual`
  - `npm run storybook:build`
  - `npm run storybook:check`
