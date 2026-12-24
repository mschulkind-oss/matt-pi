---
title: "Native TUI semantic extension RPC protocol"
status: accepted
stage: CURRENT
verified: 2026-12-24
verified_commit: d34cde6112
covers:
  - yolo-packs/pi-native-tui/src/internal/semantic/
  - yolo-packs/pi-native-tui/src/internal/rpc/
  - forks/pi/packages/coding-agent/src/core/extensions/types.ts
  - forks/pi/packages/coding-agent/src/core/extensions/runner.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts
  - extensions/footer.ts
  - forks/pi-subagents/src/tui/fleet-status.ts
  - forks/pi-manage-todo-list/src/ui/todo-widget.ts
  - tests/perf/native-tui-rpc.test.mjs
tags: [pi, tui, native-tui, rpc, extensions, semantic-ui, reference]
summary: "Capability handshake, setSemanticSurface / semantic_action RPC framing, 12 SemanticNode primitives, migrated extensions, and automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI semantic extension RPC protocol

**Status:** Verified 2026-12-24 against `d34cde6112`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [the unified semantic UI protocol reference](../unified-semantic-ui-protocol.md), [the status bar reference](../status-bar.md), [the interactive frame-budget reference](../interactive-frame-budget.md), and [Themes and live preview](themes.md).

---

## Invariants and one-writer rules

- **Automatic ANSI-line fallback.** Extensions gate semantic emission on `ctx.ui.uiCapabilities?.semantic`. Unported extensions and non-semantic RPC hosts continue to work via `setFooter`, `setHeader`, and `setWidget` without changes.
- **Native layout ownership.** Once an extension publishes a `SemanticNode` tree via `setSemanticSurface`, `pi-native-tui` owns layout, wrapping, theme styling, and hit-testing; the extension receives only high-level `semantic_action` callbacks.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| Semantic surface state per `(slot, id)` | Owning extension via `setSemanticSurface` | Native frontend owns layout, styling, and hit-testing; extensions receive `semantic_action` callbacks. |

---

## How it works

### Handshake, surface updates, and actions

1. **Capability handshake:** On startup and `SIGWINCH`, `pi-native-tui` sends a `viewport_resize` `RpcFrontendEvent` carrying `capabilities: { components: true, overlays: true, semantic: true }`. Pi RPC exposes this on `ctx.ui.uiCapabilities?.semantic`.
2. **Surface updates:** An extension calls `ctx.ui.setSemanticSurface(slot, id, node)` (or `null` to clear). `rpc-mode.ts` emits a `setSemanticSurface` `RpcExtensionUIRequest` over stdout. [`internal/semantic`](../../../yolo-packs/pi-native-tui/src/internal/semantic/) renders the `SemanticNode` tree into styled lines plus `HitTarget` screen bounds using the active 21-token `internal/theme.Tokens` palette.
3. **User interaction:** Clicking or triggering an interactive node emits a `semantic_action` `RpcFrontendEvent` carrying `{ slot, surfaceId, nodeId, action, payload }`. `rpc-mode.ts` dispatches it to handlers registered via `ctx.ui.onSemanticAction()`.

### Core Pi footprint and migrated extensions

The core Pi fork additions stay scoped to `ExtensionUIContext` ([`types.ts`](../../../forks/pi/packages/coding-agent/src/core/extensions/types.ts)), `noOpUIContext` ([`runner.ts`](../../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts)), [`rpc-types.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts), and [`rpc-mode.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts).

Three v1 extensions emit semantic surfaces when `ctx.ui.uiCapabilities?.semantic` is true and fall back to pre-rendered ANSI lines otherwise:

- [`extensions/footer.ts`](../../../extensions/footer.ts) — `metricsBar` (footer) and `statusLine` (`aboveEditor` plan bar)
- [`forks/pi-subagents/src/tui/fleet-status.ts`](../../../forks/pi-subagents/src/tui/fleet-status.ts) — `tree` + `actions` (`belowEditor`)
- [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) — `list` (`belowEditor`)

---

## Edge cases and failure modes

- **Non-semantic RPC hosts and unported extensions:** When `uiCapabilities.semantic` is false or absent, `setSemanticSurface` is a no-op and extensions emit their pre-rendered ANSI fallback (`setFooter` / `setHeader` / `setWidget`).

## What this does not cover

- **Default CLI launch mode:** `pi` continues to launch Node.js `InteractiveMode` by default; `pi-native-tui` is opt-in via the `pi-native-tui` pack or binary.
- **Tier 2 semantic surfaces (forms, dialogs, inputs, pickers, transcript custom messages):** Covered in [the unified semantic UI protocol reference](../unified-semantic-ui-protocol.md).

---

## Current values

Verified at `d34cde6112`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Semantic surface slots | `footer`, `header`, `aboveEditor`, `belowEditor`, `overlay` | `SemanticSurfaceSlot` in [`rpc-types.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) |
| Semantic node primitives (`12`) | `metricsBar`, `statusLine`, `list`, `tree`, `table`, `panel`, `actions`, `log`, `picker`, `input`, `form`, `confirm` | [`internal/semantic`](../../../yolo-packs/pi-native-tui/src/internal/semantic/) & [`rpc-types.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) |
| RPC protocol test coverage | `tests/perf/native-tui-rpc.test.mjs` | [`tests/perf/native-tui-rpc.test.mjs`](../../../tests/perf/native-tui-rpc.test.mjs) |
