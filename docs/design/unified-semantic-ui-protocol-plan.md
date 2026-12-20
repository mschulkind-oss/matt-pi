---
title: "Unified Semantic UI Protocol — Implementation Plan"
date: 2026-12-19
status: accepted
stage: DECIDED
planning-actions: none
depends-on:
  - unified-semantic-ui-protocol.md
next: "Run Tillr drain through the 5 sequenced items below with visual parity storybook gates enforced at every slice."
tags: [pi, tui, native-tui, rpc, semantic-ui, visual-parity, storybook, plan]
summary: "Sequenced 5-slice implementation plan for unified-semantic-ui-protocol.md (Tier 1 + Tier 2 + SemanticTranscriptItem) with mandatory visual parity storybook and side-by-side diff gates."
vantage:
  status-chip: true
---

# Unified Semantic UI Protocol — Implementation Plan

**Design:** [`unified-semantic-ui-protocol.md`](unified-semantic-ui-protocol.md) (`OQ-SU1 = B`: Tier 1 strips + Tier 2 blocking modals + `D-SU5` `SemanticTranscriptItem`).

**Mandatory Visual Parity Contract (applies to EVERY slice below):**
- Every UI change must be verified through our unified visual parity storybook and comparison pipeline (`npm run storybook:build`, `npm run storybook:check`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, and `git diff --exit-code docs/storybook/index.html`).
- Zero `unexpected` diffs in `tools/storybook/diff.mjs`; any intentional visual change must be justified in `tools/storybook/accepted-diffs.json` only with explicit owner approval backed by a storybook comparison.
- When migrating an extension from hand-rolled ANSI to `SemanticNode` (Slices 4 and 5), add/update deterministic storybook fixtures in `tools/storybook/` so Original Pi (TS) and `pi-native-tui` (Go) render side-by-side at `80`, `120`, and `160` columns before deleting the legacy ANSI renderer.

## Tasks

### Add unified SemanticNode schema, SemanticTranscriptItem, and classic Pi semantic renderer

Implement the additive semantic UI contract and pure classic-Pi renderer in `forks/pi`:
- Extend `forks/pi/packages/coding-agent/src/core/extensions/types.ts` with additive v1 fields (`SemanticTone` adding `"text" | "dim" | "cyan"`, `metricsBar` wide/narrow/priority/spans/minWidth, `tree` tone/meta, `list` tone, new `text`/`log`/`form`/`input` primitives, `priority` on `setSemanticSurface`, `requestSemanticDialog<T>` / `updateSemanticDialog`, and `SemanticTranscriptItem` per `D-SU5`). Add no-op stubs in `forks/pi/packages/coding-agent/src/core/extensions/runner.ts`.
- Create `forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts` with a pure `renderSemanticNode(node, width, theme) -> { lines, hitTargets }` function (zero I/O, ANSI-aware width clamping) plus a `SemanticSurfaceComponent` wrapper supporting mouse hit targets, shortcuts, `log` scrolling, and `form`/`input` editing.
- Wire `uiCapabilities: { components: true, overlays: true, semantic: true }`, `setSemanticSurface`, `requestSemanticDialog<T>`, `updateSemanticDialog`, and `onSemanticAction` into `forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts`, and wire `SemanticTranscriptItem.detail` expansion into `custom-message.ts` / `custom-entry.ts` while preserving the 1-line collapsed clamp.
- Add unit tests in `forks/pi/packages/coding-agent/test/semantic-surface.test.ts`, add classic-Pi semantic fixture rendering to `tools/storybook/ts-runner.mjs`, and verify `npm test`, `npm run test:fork-units`, `npm run storybook:build`, and `npm run storybook:check` exit `0`.

### Harden Pi RPC mode with ui_attach, diagnostic buffering, semantic dialogs, and atomic ui_flush

Implement the Neovim-inspired RPC lifecycle in `forks/pi/packages/coding-agent/src/modes/rpc/`:
- Add `ui_attach`, `ui_detach`, `ui_resync`, `ui_flush` (monotonic `seq`), `semantic_dialog_open` / `semantic_dialog_update` / `semantic_dialog_close` / `semantic_dialog_result`, and `RpcDiagnostic` to `rpc-types.ts`.
- Update `rpc-mode.ts` with a 200-entry pre-attach diagnostic ring buffer returned in the `ui_attach` response, `queueMicrotask`-coalesced `ui_flush` commits, `ui_resync` full snapshot replay, blocking `semantic_dialog_*` lifecycle, and full backward compatibility for older `viewport_resize`-only clients.
- Wire startup diagnostics from `main.ts` into `runRpcMode` so pre-attach warnings are never lost before `ui_attach`.
- Add RPC protocol unit tests covering attach/resync/flush coalescing/dialog cancel/legacy fallback, and verify `npm test`, `npm run test:fork-units`, and `npm run storybook:check` exit `0`.

### Adapt pi-native-tui onto ui_attach, atomic ui_flush, semantic dialogs, and v1 semantic primitives

Update the Go frontend under `yolo-packs/pi-native-tui/src/` in place while keeping editing, wrapping, and `!followEnd` scrollback synchronous in Go:
- Add `Transport` seam, `UIAttach`, `UIDetach`, `UIResync`, `ui_flush` decoding, `semantic_dialog_*` framing, and additive `SemanticNode` (`text`/`log`/`form`/`input`, `metricsBar`/`tree`/`list` fields, `SemanticTranscriptItem`) to `internal/rpc/types.go` and `client.go`.
- Update `internal/semantic/render.go` to render all 12 `SemanticNode` kinds (matching `docs/reference/status-bar.md` adaptive 1-to-2-row `metricsBar` collapse/wrap at `80`/`120`/`160` cols) and `SemanticTranscriptItem` 1-line collapsed summary + `Ctrl+O` detail expansion.
- Update `cmd/pi-native-tui/app.go` with `pendingUI` staging + atomic `ui_flush` commit, sequence-gap `ui_resync`, legacy-server fallback, blocking `semantic_dialog_*` focus capture, and mouse `HitTarget` wiring for semantic overlays.
- Add Go unit/parity tests, update `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` to render all new semantic primitives side-by-side against classic Pi, regenerate `docs/storybook/index.html`, and verify `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.

### Consolidate Tier 1 extensions onto SemanticNode and delete duplicate ANSI renderers

Migrate Tier 1 status/strip extensions to write-once `setSemanticSurface` and delete ~1,300 LOC of duplicate ANSI layout code while proving visual parity via the storybook before and after deletion:
- Migrate `extensions/footer.ts` (delete `renderStatusBarAnsi` and ANSI row-collapse/wrap helpers; preserve single-file packaging per `extensions/pack.json` and zero extra `readFileSync` per `tests/extensions/extension-sync-guard.test.mjs`).
- Migrate `forks/pi-manage-todo-list/src/ui/todo-widget.ts` (delete local `SemanticNode` stub and `setWidget` ANSI factory), `forks/pi-subagents/src/tui/fleet-status.ts` + `fleet-roster.ts` (delete ~915 LOC ANSI fallback while keeping RPC shims intact), `forks/pi-background-tasks/index.ts` + `tui.ts` (`TaskStatusWidget`), and small status widgets (`extensions/working-stopwatch.ts`, `extensions/quota-resume.ts`, `extensions/queued-message-watch.ts`).
- Add/verify deterministic storybook comparison fixtures for every migrated Tier 1 strip at `80`, `120`, and `160` columns in `tools/storybook/`, regenerate `docs/storybook/index.html`, and verify `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.

### Consolidate Tier 2 modals onto requestSemanticDialog and delete duplicate ANSI modal renderers

Migrate Tier 2 blocking dashboards and approval dialogs (per `OQ-SU1 = B`) to `requestSemanticDialog<T>` / `updateSemanticDialog` and delete ~1,800 LOC of duplicate ANSI modal code while preserving legacy `ctx.ui.custom()` fallback for unported extensions:
- Migrate `forks/pi-subagents/src/tui/fleet.ts` (`SubagentFleetComponent` -> `tree` + `log` + `actions`), `forks/pi-background-tasks/tui.ts` (`TaskDashboardComponent` -> `list` + `log` + `actions`), `forks/pi-automode/extensions/auto-mode/donor-ui.ts` + `model-selector.ts` (`form`/`picker` + `actions`), and `forks/pi-extensions` modals (`pi-condense`, `pi-permission-system` -> `form`/`panel` + `actions`).
- Add storybook visual parity fixtures for the migrated Tier 2 semantic modals (`log`, `form`, `input`, dashboard overlays) in `tools/storybook/`, verify classic Pi vs `pi-native-tui` side-by-side parity, regenerate `docs/storybook/index.html`, and verify `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.
