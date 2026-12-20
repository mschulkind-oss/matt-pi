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
<!-- tillr: item id="item-semantic-ui-classic-renderer" paths="forks/pi/packages/coding-agent/src/core/extensions/,forks/pi/packages/coding-agent/src/modes/interactive/,tools/storybook/" -->

Implement the additive semantic UI contract and pure classic-Pi renderer in `forks/pi` per `docs/design/unified-semantic-ui-protocol.md` §§3–4 and `D-SU5`:
- **c1:** `forks/pi/packages/coding-agent/src/core/extensions/types.ts` adds the v1 `SemanticNode` fields (`SemanticTone` including `"text" | "dim" | "cyan"`, `metricsBar` wide/narrow/priority/spans/minWidth, `tree` tone/meta, `list` tone, new `text`/`log`/`form`/`input` primitives, `priority` on `setSemanticSurface`, `requestSemanticDialog<T>` / `updateSemanticDialog`, and `SemanticTranscriptItem`) with no-op stubs in `runner.ts`.
- **c2:** `forks/pi/packages/coding-agent/src/modes/interactive/components/semantic-surface.ts` implements a pure `renderSemanticNode(node, width, theme) -> { lines, hitTargets }` function (zero I/O, ANSI-aware width clamping) plus `SemanticSurfaceComponent` (mouse hit targets, shortcuts, `log` scrolling, `form`/`input` editing), wired into `InteractiveMode` (`uiCapabilities.semantic = true`, `setSemanticSurface`, `requestSemanticDialog<T>`, `updateSemanticDialog`, `onSemanticAction`) and `custom-message.ts` / `custom-entry.ts` (`SemanticTranscriptItem.detail` expansion while preserving the 1-line collapsed clamp).
- **c3:** Unit tests in `forks/pi/packages/coding-agent/test/semantic-surface.test.ts` cover all 12 `SemanticNode` kinds, degenerate inputs, modal focus/cancel, and `SemanticTranscriptItem`; `tools/storybook/ts-runner.mjs` renders classic-Pi semantic fixtures.
- **c4:** `npm test`, `npm run test:fork-units`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.

### Harden Pi RPC mode with ui_attach, diagnostic buffering, semantic dialogs, and atomic ui_flush
<!-- tillr: item id="item-semantic-ui-rpc-hardening" paths="forks/pi/packages/coding-agent/src/modes/rpc/,forks/pi/packages/coding-agent/src/main.ts" blocked_by="item-semantic-ui-classic-renderer" -->

Implement the Neovim-inspired RPC lifecycle in `forks/pi/packages/coding-agent/src/modes/rpc/` per `docs/design/unified-semantic-ui-protocol.md` §5:
- **c1:** `rpc-types.ts` defines `ui_attach`, `ui_detach`, `ui_resync`, `ui_flush` (monotonic `seq`), `semantic_dialog_open` / `semantic_dialog_update` / `semantic_dialog_close` / `semantic_dialog_result`, and `RpcDiagnostic`.
- **c2:** `rpc-mode.ts` captures pre-attach diagnostics in a 200-entry ring buffer returned by `ui_attach`, coalesces surface mutations via `queueMicrotask` into atomic `ui_flush` frames with monotonic `seq`, replays full state on `ui_resync`, supports blocking `semantic_dialog_*` lifecycles, and preserves backward compatibility for older `viewport_resize`-only clients; `main.ts` wires startup diagnostics into `runRpcMode`.
- **c3:** RPC unit tests verify `ui_attach`, pre-attach diagnostic replay, `ui_flush` coalescing, `ui_resync`, dialog resolve/cancel/abort, and legacy `viewport_resize` fallback.
- **c4:** `npm test`, `npm run test:fork-units`, and `npm run storybook:check` all exit `0`.

### Adapt pi-native-tui onto ui_attach, atomic ui_flush, semantic dialogs, and v1 semantic primitives
<!-- tillr: item id="item-semantic-ui-native-tui" paths="yolo-packs/pi-native-tui/src/,tools/storybook/,docs/storybook/" blocked_by="item-semantic-ui-rpc-hardening" -->

Adapt `pi-native-tui` (Go) in place per `docs/design/unified-semantic-ui-protocol.md` §6.1 while keeping editing, wrapping, and `!followEnd` scrollback synchronous in Go:
- **c1:** `internal/rpc/types.go` and `client.go` add the `Transport` seam, `UIAttach`, `UIDetach`, `UIResync`, `ui_flush` decoding, `semantic_dialog_*` framing, and additive `SemanticNode` / `SemanticTranscriptItem` fields.
- **c2:** `internal/semantic/render.go` renders all 12 `SemanticNode` kinds (matching `docs/reference/status-bar.md` adaptive 1-to-2-row `metricsBar` collapse/wrap at `80`/`120`/`160` cols) and `SemanticTranscriptItem` 1-line collapsed summary + `Ctrl+O` detail expansion; `cmd/pi-native-tui/app.go` adds `pendingUI` staging + atomic `ui_flush` commit, sequence-gap `ui_resync`, legacy-server fallback, blocking `semantic_dialog_*` modal focus capture, and mouse `HitTarget` wiring for semantic overlays.
- **c3:** `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` renders all v1 semantic primitives side-by-side against classic Pi in `docs/storybook/index.html` with zero `unexpected` diffs.
- **c4:** `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.

### Consolidate Tier 1 extensions onto SemanticNode and delete duplicate ANSI renderers
<!-- tillr: item id="item-semantic-ui-tier1-extensions" paths="extensions/,forks/pi-manage-todo-list/,forks/pi-subagents/src/tui/,forks/pi-background-tasks/,tools/storybook/,docs/storybook/" blocked_by="item-semantic-ui-native-tui" -->

Migrate Tier 1 status/strip extensions to write-once `setSemanticSurface` and delete ~1,300 LOC of duplicate ANSI layout code per `docs/design/unified-semantic-ui-protocol.md` §6.2, proving visual parity through the storybook before and after deletion:
- **c1:** `extensions/footer.ts` deletes `renderStatusBarAnsi` and ANSI row-collapse/wrap helpers while preserving single-file packaging (`extensions/pack.json`) and zero extra `readFileSync` (`tests/extensions/extension-sync-guard.test.mjs`).
- **c2:** `forks/pi-manage-todo-list/src/ui/todo-widget.ts` deletes its local `SemanticNode` stub and ANSI `setWidget` factory; `forks/pi-subagents/src/tui/fleet-status.ts` + `fleet-roster.ts` delete their ~915 LOC ANSI fallback (keeping RPC shims intact); `forks/pi-background-tasks` (`TaskStatusWidget`) and small status widgets (`extensions/working-stopwatch.ts`, `extensions/quota-resume.ts`, `extensions/queued-message-watch.ts`) emit `SemanticNode`.
- **c3:** Deterministic storybook comparison fixtures in `tools/storybook/` cover every migrated Tier 1 strip at `80`, `120`, and `160` columns with zero `unexpected` diffs in `docs/storybook/index.html`.
- **c4:** `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.

### Consolidate Tier 2 modals onto requestSemanticDialog and delete duplicate ANSI modal renderers
<!-- tillr: item id="item-semantic-ui-tier2-modals" paths="forks/pi-subagents/src/tui/,forks/pi-background-tasks/,forks/pi-automode/,forks/pi-extensions/,tools/storybook/,docs/storybook/" blocked_by="item-semantic-ui-tier1-extensions" -->

Migrate Tier 2 blocking dashboards and approval dialogs (per `OQ-SU1 = B`) to `requestSemanticDialog<T>` / `updateSemanticDialog` and delete ~1,800 LOC of duplicate ANSI modal code while preserving legacy `ctx.ui.custom()` fallback for unported extensions:
- **c1:** `forks/pi-subagents/src/tui/fleet.ts` (`SubagentFleetComponent`), `forks/pi-background-tasks/tui.ts` (`TaskDashboardComponent`), `forks/pi-automode/extensions/auto-mode/donor-ui.ts` + `model-selector.ts`, and `forks/pi-extensions` modals (`pi-condense`, `pi-permission-system`) render via `requestSemanticDialog<T>` using `tree`/`list`/`log`/`form`/`picker`/`panel`/`actions` and delete their duplicate ANSI modal layout code.
- **c2:** Unported ANSI `ctx.ui.custom()` fallback overlays continue to pass in both classic Pi and `pi-native-tui`.
- **c3:** Storybook comparison fixtures in `tools/storybook/` verify classic Pi vs `pi-native-tui` side-by-side visual parity for migrated Tier 2 semantic modals (`log`, `form`, `input`, dashboard overlays) with zero `unexpected` diffs in `docs/storybook/index.html`.
- **c4:** `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, `npm run storybook:check`, and `git diff --exit-code docs/storybook/index.html` all exit `0`.
