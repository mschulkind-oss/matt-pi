---
title: "Unified Semantic UI Protocol: Implementation Plan Seed"
date: 2026-12-19
status: draft
stage: DESIGN
next: "Survey the live tree and expand this seed into concrete implementation items covering Tier 1 and Tier 2 (per OQ-SU1 = B)."
depends-on:
  - unified-semantic-ui-protocol.md#OQ-SU1
tags: [pi, tui, native-tui, rpc, semantic-ui, plan-seed]
summary: "Design-time implementation seed capturing file touchpoints, symbol notes, and verification checks surfaced while authoring unified-semantic-ui-protocol.md."
vantage:
  status-chip: true
---

# Unified Semantic UI Protocol: Implementation Plan Seed

**Status:** 2026-12-19. Seeded during design; [unified-semantic-ui-protocol.md](./unified-semantic-ui-protocol.md) is now `accepted` ([`OQ-SU1`](./unified-semantic-ui-protocol.md#OQ-SU1) = B: Tier 1 and Tier 2 in v1). Ready for a planner to survey the live tree and expand into concrete implementation items.

**Precedence:** [unified-semantic-ui-protocol.md](./unified-semantic-ui-protocol.md) is the authority on behavior. Nothing here makes a design decision.

Per [OQ-SU1](./unified-semantic-ui-protocol.md#OQ-SU1) (ruled **B** on 2026-12-19), this milestone includes both Tier 1 passive/lightweight-action surfaces and Tier 2 blocking interactive dashboards and approval modals via `requestSemanticDialog<T>` plus `log`, `form`, and `input` primitives.

## Surfaced touchpoints (for planner verification)

- **`forks/pi` types & stubs:**
  - `forks/pi/packages/coding-agent/src/core/extensions/types.ts` (`SemanticNode`, `SemanticMetricItem`, `SemanticTreeNode`, `SemanticListItem`, `SemanticTextNode`, `SemanticLogNode`, `SemanticFormNode`, `SemanticInputNode`, `ExtensionUIContext.setSemanticSurface` options `priority`, `ExtensionUIContext.requestSemanticDialog<T>`, `ExtensionUIContext.updateSemanticDialog`).
  - `forks/pi/packages/coding-agent/src/core/extensions/runner.ts` (`noOpUIContext` stubs).
- **`forks/pi` classic renderer:**
  - New module under `forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts` (`renderSemanticNode` pure function + `SemanticSurfaceComponent` wrapper, including `log` scrolling and `form`/`input` editing for blocking dialogs).
  - `forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts` (`createExtensionUIContext`, slot containers, focus-capturing modal overlay for `requestSemanticDialog<T>`, `updateSemanticDialog`, `resetExtensionUI`).
  - Planner check: verify whether `forks/pi/packages/tui/src/utils.ts` (`visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`) and `Theme` tokens already cover `"dim"`, `"text"`, and `"cyan"` tones without adding theme tokens.
- **`forks/pi` RPC hardening:**
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts` (`ui_attach`, `ui_detach`, `ui_resync`, `ui_flush`, `semantic_dialog_open`, `semantic_dialog_update`, `semantic_dialog_close`, `semantic_dialog_result`, `RpcDiagnostic`).
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts` (200-entry pre-attach diagnostic ring buffer, `ui_attach` response, `queueMicrotask` `ui_flush` coalescing with monotonic `seq`, `ui_resync` snapshot replay, blocking `semantic_dialog_*` request/response lifecycle).
  - Planner check: verify how `main.ts` passes `startupDiagnostics` into `runRpcMode` so pre-attach diagnostics are captured before `ui_attach` arrives.
- **`pi-native-tui` Go adaptation:**
  - `yolo-packs/pi-native-tui/src/internal/rpc/types.go` and `client.go` (`Transport` seam, `UIAttach`, `UIDetach`, `UIResync`, `ui_flush` decoding, `semantic_dialog_*` framing, `text`/`log`/`form`/`input` and additive `SemanticNode` fields).
  - `yolo-packs/pi-native-tui/src/internal/semantic/render.go` (`metricsBar` adaptive 1-to-2-row collapse/wrap matching [status-bar.md](../reference/status-bar.md), `tree` `meta`/`tone`, `list` `tone`, `text`/`log`/`form`/`input` primitives, unknown-kind fallback).
  - `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` (`pendingUI` staging + atomic `ui_flush` commit, sequence-gap `ui_resync`, legacy-server fallback, blocking `semantic_dialog_*` modal focus capture and `semantic_dialog_result`, and wiring `surf.Targets` into `a.semanticHits` for active semantic overlays).
- **Tier 1 extension consolidation:**
  - `extensions/footer.ts` (delete `renderStatusBarAnsi` and ANSI row-collapse/wrap helpers; keep single-file packaging per `extensions/pack.json` and zero extra `readFileSync` per `tests/extensions/extension-sync-guard.test.mjs`).
  - `forks/pi-manage-todo-list/src/ui/todo-widget.ts` (delete local `SemanticNode` stub and `setWidget` ANSI factory).
  - `forks/pi-subagents/src/tui/fleet-status.ts` and `fleet-roster.ts` (delete ~915 LOC ANSI fallback; leave `encodeAsyncStatusSnapshotWidget` and `encodeInspectReply` RPC shims untouched).
  - `forks/pi-background-tasks/index.ts` and `tui.ts` (`TaskStatusWidget`).
  - `extensions/working-stopwatch.ts`, `extensions/quota-resume.ts`, `extensions/queued-message-watch.ts`.
- **Tier 2 modal consolidation (per [OQ-SU1](./unified-semantic-ui-protocol.md#OQ-SU1) = B):**
  - `forks/pi-subagents/src/tui/fleet.ts` (`SubagentFleetComponent` -> `requestSemanticDialog` with `tree` + `log` + `actions`).
  - `forks/pi-background-tasks/tui.ts` (`TaskDashboardComponent` -> `requestSemanticDialog` with `list` + `log` + `actions`).
  - `forks/pi-automode/extensions/auto-mode/donor-ui.ts` and `model-selector.ts` (`requestSemanticDialog` with `form`/`picker` + `actions`).
  - `forks/pi-extensions` modals (`pi-condense`, `pi-permission-system` -> `requestSemanticDialog` with `form`/`panel` + `actions`).
- **Semantic transcript items (per [D-SU5](./unified-semantic-ui-protocol.md#decision-ledger)):**
  - `forks/pi/packages/coding-agent/src/core/extensions/types.ts` (`SemanticTranscriptItem`: `{ summary, tone?, disposition?: "activity" | "notice" | "communication", detail?: SemanticNode }`).
  - `forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts` and `custom-entry.ts` (opt-out activity folding + 1-line collapsed clamp already landed; wire `detail?: SemanticNode` expansion via `renderSemanticNode` once slice 1 lands).
  - `yolo-packs/pi-native-tui/src/internal/semantic/render.go` (render `SemanticTranscriptItem.summary` as 1-line collapsed row and `detail` on `Ctrl+O`).
  - `tests/extensions/collapsed-output-contract.test.mjs` (mechanical CI contract gate enforcing 1-line collapsed output and zero background fills).
- **Verification commands to keep green:**
  - `npm test`
  - `npm run test:fork-units`
  - `npm run test:native-tui`
  - `npm run test:native-tui-compare`
  - `npm run test:native-tui-visual`
  - `npm run storybook:build`
  - `npm run storybook:check`
