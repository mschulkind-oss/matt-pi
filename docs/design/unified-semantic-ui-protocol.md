---
title: "Unify classic Pi and pi-native-tui around one semantic UI protocol and atomic RPC"
date: 2026-12-19
status: in-review
stage: DESIGN
next: "Rule OQ-SU1 (v1 semantic surface scope vs. blocking modals) so the companion plan seed can be completed."
tags: [pi, tui, native-tui, rpc, semantic-ui, consolidation, architecture]
summary: "Design a shared SemanticNode renderer in classic Pi, a Neovim-inspired ui_attach and atomic ui_flush RPC contract, an in-place pi-native-tui adaptation, and dual-target ANSI deletion across extensions while preserving full ANSI fallbacks."
vantage:
  status-chip: true
---

# Unify classic Pi and `pi-native-tui` around one semantic UI protocol and atomic RPC

**Status:** 2026-12-19. Nothing built; design grounded in [`da140522bd14`](../../roadmap.md) and [split-ui-prior-art.md](../research/split-ui-prior-art.md).

> **In short.** Adding a single `SemanticNode` renderer inside classic Pi lets first-party and forked extensions emit structured UI once and delete their duplicate ANSI layout code, while hardening Pi's RPC bridge with `ui_attach`, pre-attach diagnostic buffering, and atomic `ui_flush` commits eliminates frame tearing in `pi-native-tui` without moving typing or scrolling off the Go loop.

**Why it matters.** Today every semantic-capable extension maintains two parallel UI renderers (one `SemanticNode` emitter for `pi-native-tui` and one hand-rolled ANSI layout engine for classic Pi), and `pi-native-tui` mutates live chrome on every individual RPC event with no attach handshake or frame boundary.

**The shape.** One additive `SemanticNode` contract rendered by both classic Pi (`pi-tui`) and `pi-native-tui` (Go), joined over transport-agnostic NDJSON by `ui_attach`, buffered pre-attach diagnostics, and microtask-coalesced `ui_flush` commits, with full ANSI fallbacks preserved for unported extensions.

**Cost.** Adds one compact semantic renderer module to `forks/pi` and extends `metricsBar`, `tree`, and `list` with additive layout/tone fields; deletes ~1,300+ lines of duplicate ANSI rendering across ported extensions.

**Start at [§3](#3-unified-semantic-primitive-catalog-and-action-contract)** for the primitive contract and [§5](#5-neovim-inspired-rpc-protocol-hardening) for the `ui_attach` and `ui_flush` protocol.

**Needs your ruling:** [OQ-SU1](#OQ-SU1).

**Reads with:** [the companion plan seed](./unified-semantic-ui-protocol-plan.md) (seeded during design; incomplete while [OQ-SU1](#OQ-SU1) is open), [split-ui-prior-art.md](../research/split-ui-prior-art.md) (Neovim, Kakoune, Xi-editor, and OpenCode evaluation), [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md) (current `pi-native-tui` and semantic RPC baseline), [status-bar.md](../reference/status-bar.md) (settled status-bar layout rulings), [upstream-extension-points.md](./upstream-extension-points.md) (core hook boundary), and [ui-storybook.md](../reference/ui-storybook.md) (shared visual verification harness).

---

## 1. Verdict and principles

Render `SemanticNode` surfaces natively in both classic Pi (`forks/pi`) and `pi-native-tui`, harden the `--mode rpc` bridge with `ui_attach`, pre-attach diagnostic buffering, and atomic `ui_flush` commits, and delete duplicate ANSI layout code from ported extensions while keeping legacy ANSI fallbacks (`setFooter`, `setHeader`, `setWidget`, `custom`) working identically for unported extensions.

Five principles govern every choice in this design (designer decisions, recorded in the [Decision Ledger](#decision-ledger) and open to owner override):

- **P1. Write UI once for both runtimes.** Ported extensions emit `SemanticNode` trees through `ctx.ui.setSemanticSurface()` and receive user interactions through `ctx.ui.onSemanticAction()`. Neither classic Pi nor `pi-native-tui` requires a separate hand-rolled ANSI renderer for those surfaces.
- **P2. Full ANSI fallbacks stay intact.** Unported and third-party extensions using `setFooter`, `setHeader`, `setWidget`, or `custom()` continue to render in classic Pi and over RPC in `pi-native-tui` without modification.
- **P3. Keep editing, wrapping, and scrollback synchronous in Go.** Following the Xi-editor lesson in [split-ui-prior-art.md](../research/split-ui-prior-art.md), keystroke echo, prompt wrapping, Markdown/code rendering, and `!followEnd` scrollback stay local and synchronous inside `pi-native-tui`. RPC carries semantic surfaces, session events, and explicit user actions, never keystroke-by-keystroke grid cells.
- **P4. Pure render and planning; effectful shell; one writer.** Both the classic Pi semantic renderer and the RPC flush coordinator separate pure layout/state reduction from effectful terminal or pipe I/O, with a single named writer for every piece of state.
- **P5. Minimal, upstream-idiomatic core diff.** Everything added to `forks/pi` follows the thin-hook rules in [upstream-extension-points.md](./upstream-extension-points.md): zero extension-specific logic in core, zero synchronous filesystem I/O on render paths, and clean degradation when no frontend attaches.

## 2. Terms and current baseline

### 2.1 Terms

- **Classic Pi** *(coined here)*: Pi running in-process in Node.js with its `pi-tui` terminal compositor (`InteractiveMode`). Not `pi-native-tui` and not headless print mode.
- **Smart frontend** *(from [split-ui-prior-art.md](../research/split-ui-prior-art.md))*: an out-of-process UI client (`pi-native-tui`) that owns local editing, Markdown/code rendering, word wrapping, and scrollback anchoring while talking to Pi over `--mode rpc`. Not a dumb terminal cell grid like Neovim's `--embed` TUI.
- **Semantic surface** *(from [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md#terms))*: a structured UI tree emitted through `setSemanticSurface` into a named slot (`header`, `aboveEditor`, `belowEditor`, `footer`, or `overlay`) so each host lays out and themes it natively. Not pre-rendered ANSI text.
- **Semantic action** *(from [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md#terms))*: a typed user interaction event (`surfaceKey`, `actionId`, optional `targetId` and `payload`) emitted by the active frontend back to extension listeners registered via `onSemanticAction`. Not raw terminal keystroke bytes.
- **Attach handshake (`ui_attach`)** *(coined here, modeled on Neovim's `nvim_ui_attach`)*: an explicit request-response RPC command that establishes protocol version, initial viewport size, and frontend capability flags, and returns buffered startup diagnostics. Not a fire-and-forget resize notification.
- **Atomic UI flush (`ui_flush`)** *(coined here, modeled on Neovim's `flush`)*: a sequenced RPC marker emitted at the end of a microtask batch of UI surface mutations so the frontend commits all surface changes and chrome-height updates in one frame. Not a terminal screen clear or redraw command.
- **Tier 1 surface** *(coined here)*: a non-blocking, persistent or status-oriented UI surface in `header`, `aboveEditor`, `belowEditor`, or `footer` (with optional lightweight click/shortcut actions). Examples: status bar, todo list, subagent fleet strip, background-task strip.
- **Tier 2 modal** *(coined here)*: a blocking `Promise<T>` dialog or full-screen interactive dashboard that captures focus, scrollable log panes, or multi-field text input until dismissed (currently implemented via `ctx.ui.custom<T>()`). Examples: subagent fleet dashboard, task dashboard, `pi-automode` permission approval prompt.

### 2.2 Current baseline in the repository

Inspected at commit `da140522bd14`:

| Layer | What exists today | Concrete gaps |
| :--- | :--- | :--- |
| **`forks/pi` interactive mode** | [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts) renders `setHeader`, `setWidget` (sorted by `priority`), `setFooter`, and `custom` overlays. | `uiCapabilities` is `undefined`; `setSemanticSurface` and `onSemanticAction` are not implemented on `InteractiveMode`. |
| **`forks/pi` RPC mode** | [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) implements `setSemanticSurface`, `onSemanticAction`, `setFooter`/`setHeader`/`setWidget`, and `custom_overlay_*`; `takeOverStdout()` isolates NDJSON on `stdout`. | Capabilities are piggybacked on fire-and-forget `viewport_resize`; startup diagnostics go only to `stderr` before attach; UI requests emit individually with no `ui_flush` barrier. |
| **`pi-native-tui` (Go)** | [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) renders all 8 `SemanticNode` kinds via [`internal/semantic/render.go`](../../yolo-packs/pi-native-tui/src/internal/semantic/render.go) and keeps ANSI fallback widgets and overlays working. | Each RPC UI event mutates live state and chrome height immediately (can tear across 60 FPS ticks); dropped events on saturated channels trigger no resync; semantic overlays do not wire mouse `HitTarget` clicks; `StartProcess` couples startup to a local child process. |
| **First-party & forked extensions** | [`extensions/footer.ts`](../../extensions/footer.ts), [`todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts), and [`fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) emit `SemanticNode` when `uiCapabilities?.semantic` is true and fall back to hand-rolled ANSI otherwise. | ~1,300+ lines of duplicate ANSI layout/width code remain across Tier 1 surfaces; [`pi-background-tasks`](../../forks/pi-background-tasks/tui.ts) and small status widgets are unported; Tier 2 modals depend on `ctx.ui.custom<T>()`. |

## 3. Unified semantic primitive catalog and action contract

### 3.1 Primitive catalog (v1)

The eight primitives already defined in [`types.ts`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts#L194-L258) and rendered in [`render.go`](../../yolo-packs/pi-native-tui/src/internal/semantic/render.go) remain the core vocabulary: `metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, and `actions`.

To delete duplicate ANSI layout code without losing fidelity against settled behavior in [status-bar.md](../reference/status-bar.md) ([OQ-SB1](../reference/status-bar.md#why-its-this-way) and [OQ-SB2](../reference/status-bar.md#why-its-this-way)), v1 adds one display primitive (`text`) and small additive fields to existing nodes:

| Primitive / API | Additive v1 fields | Why it is required |
| :--- | :--- | :--- |
| **`SemanticTone` (shared enum)** | Extend from `"muted" \| "accent" \| "warning" \| "error" \| "success"` to add `"text" \| "dim" \| "cyan"`. | Matches the settled status-bar palette in [status-bar.md](../reference/status-bar.md#current-values) so `footer.ts` renders identically in classic Pi and `pi-native-tui`. |
| **`metricsBar`** | Optional `wideThresholdCols?: number` (default `140`), `narrowMode?: "collapse" \| "wrap"` (default `"collapse"`). On `SemanticMetricItem`: optional `priority?: number` (default `1`; higher drops first on narrow widths), optional `spans?: Array<{ text: string; tone?: SemanticTone }>`, optional `minWidth?: number`. | Preserves adaptive 1-to-2-row layout ([OQ-SB2](../reference/status-bar.md#why-its-this-way)), priority collapse vs. wrap ([OQ-SB1](../reference/status-bar.md#why-its-this-way)), and multi-tone segments (context bar + dirty counters) once `renderStatusBarAnsi` is deleted. |
| **`tree`** | On `SemanticTreeNode`: optional `tone?: SemanticTone`, optional `meta?: string` (right-aligned elapsed/token/count metadata). | Eliminates the ~915-line ANSI fallback in [`fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) and [`fleet-roster.ts`](../../forks/pi-subagents/src/tui/fleet-roster.ts). |
| **`list`** | On `SemanticListItem`: optional `tone?: SemanticTone`. | Eliminates the ANSI fallback in [`todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) (which highlights `in-progress` items in `warning`) and supports [`pi-background-tasks`](../../forks/pi-background-tasks/tui.ts) status strips. |
| **`text` (new 9th primitive)** | `{ kind: "text"; title?: string; lines: Array<{ text: string; tone?: SemanticTone }>; wrap?: boolean; actions?: SemanticAction[] }` (`wrap` defaults to `true`). | Covers single- and multi-line wrapped prose banners (such as `pi-session-recap` and `or-route` reports) without misusing `list` or `diff`. |
| **`setSemanticSurface` options** | Add optional `priority?: number` (default `0`, matching `ExtensionWidgetOptions.priority`). | Guarantees deterministic ordering when semantic widgets and legacy `setWidget` components share `aboveEditor` or `belowEditor`. |

> [!NOTE]
> Blocking semantic dialogs (`requestSemanticDialog<T>`) and stateful `log`, `form`, or `input` primitives are **not** included in this base catalog; whether to add them in v1 is routed to [OQ-SU1](#OQ-SU1).

### 3.2 Slot ownership, ordering, and action contract

- **Slot precedence:** Each `surfaceKey` owns at most one active entry. Setting a `surfaceKey` to `node: undefined` removes it. Within `aboveEditor` and `belowEditor`, entries sort by ascending `(priority, insertionOrder)` across both semantic surfaces and legacy `setWidget` entries. For `footer` and `header`, the last active surface wins; clearing it restores the built-in footer/header (or any remaining legacy `setFooter`/`setHeader`). For `overlay`, the most recently opened semantic or legacy overlay takes top z-order while dialogs (`select`/`confirm`/`input`/`editor`) remain above all overlays.
- **One writer per surface key:** The owning extension is the sole writer of its `surfaceKey`. Core never mutates a `SemanticNode` in place; hosts treat received nodes as immutable snapshots.
- **Action dispatch:** When a user clicks a hit target or activates a shortcut on a semantic surface, the active host emits `{ surfaceKey, actionId, targetId?, payload? }`. Core dispatches to all `onSemanticAction` listeners in registration order, catching and logging any listener exception so one bad handler never blocks others or crashes the render loop.

### 3.3 Degenerate inputs and forbidden behaviors

- **Empty collections:** A `metricsBar` with empty `items` and `right`, a `list` with zero `items`, a `tree` with zero `nodes`, or a `text` node with zero `lines` renders zero lines (not an empty bordered box).
- **Unknown `kind` or unknown fields:** Both classic Pi and `pi-native-tui` ignore unknown JSON fields and render an unrecognized `SemanticNode.kind` as a single dim line (`[unsupported surface: <kind>]`) instead of throwing or dropping sibling children inside a `panel`.
- **Oversized or non-positive widths:** Widths `< 1` clamp to `1`; every rendered line is bounded to the target width using ANSI-aware truncation (`truncateToWidth` in TypeScript, `lipgloss`/`ansi.Truncate` in Go).
- **Forbidden behavior:** Neither renderer may perform synchronous filesystem, git, or network I/O during layout or paint.

## 4. Classic Pi semantic renderer in `forks/pi`

### 4.1 Pure renderer and effectful shell

Classic Pi adds one self-contained renderer module in `forks/pi/packages/coding-agent/src/modes/interactive/components/` with a strict pure/effectful boundary:

1. **Pure layout function:** `renderSemanticNode(node, width, theme) -> { lines: string[], hitTargets: SemanticHitTarget[] }`. It maps every `SemanticNode` kind (`metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, `actions`, `text`) to ANSI-styled lines using `Theme` tokens and `pi-tui`'s `visibleWidth`, `truncateToWidth`, and `wrapTextWithAnsi`. It performs zero I/O, holds zero mutable state, and can be invoked directly by unit tests and `tools/storybook/ts-runner.mjs`.
2. **Effectful `Component` wrapper:** `SemanticSurfaceComponent` implements `pi-tui`'s `Component` interface (`render(width)`, `renderVersion()`, `handleInput(data)`, `handleMouse(event)`, `invalidate()`). It caches rendered lines keyed by `(width, surfaceVersion)` so `Container` skips re-rendering unchanged surfaces, translates mouse clicks against `hitTargets`, maps `SemanticAction.shortcut` keys when focused (such as in an `overlay`), and invokes the `onSemanticAction` callback.

### 4.2 Integration into `InteractiveMode`

`InteractiveMode.createExtensionUIContext()` sets:

- `uiCapabilities: { components: true, overlays: true, semantic: true }`
- `setSemanticSurface(surfaceKey, slot, node, options)`: stores or removes the surface in `InteractiveMode`'s surface map, mounts or updates its `SemanticSurfaceComponent` in the matching slot container (`headerContainer`, `widgetContainerAbove`, `widgetContainerBelow`, `footerContainer`, or `this.ui.showOverlay`), and calls `this.ui.requestRender()`.
- `onSemanticAction(handler)`: registers the handler in a set and returns an idempotent unsubscribe function.

| State in Classic Pi | Single writer | Rule |
| :--- | :--- | :--- |
| Semantic surface registry (`Map<surfaceKey, Entry>`) | `InteractiveMode.setSemanticSurface` and `resetExtensionUI` | Keyed by `surfaceKey`; `resetExtensionUI` clears all semantic surfaces on session teardown. |
| Slot container children (`aboveEditor` / `belowEditor`) | `InteractiveMode` rebuild helper | Merges semantic surfaces and legacy `setWidget` entries by `(priority, insertionOrder)`. |
| `onSemanticAction` listener set | `InteractiveMode.onSemanticAction` and returned unsubscriber | Dispatched synchronously with per-listener try/catch isolation. |

### 4.3 Upstreamability alignment

Keeping the renderer inside `coding-agent/src/modes/interactive/components/` leaves `packages/tui` completely untouched and avoids any reverse dependency on extensions (matching P1–P3 of [upstream-extension-points.md](./upstream-extension-points.md#1-verdict-and-principles)). When `setSemanticSurface` is called in `--mode print`, `noOpUIContext` keeps its existing no-op stub.

## 5. Neovim-inspired RPC protocol hardening

All RPC framing stays newline-delimited JSON (NDJSON) over `stdin`/`stdout` pipes today, while separating framing from process spawning so a Unix-socket transport can be added later without changing message types or `App` logic.

```mermaid
sequenceDiagram
    participant Core as Pi Core
    participant Pipe as NDJSON Transport
    participant UI as pi-native-tui

    Note over Core: stdout guarded and startup diagnostics buffered up to 200
    UI->>Pipe: ui_attach (protocolVersion 1, size, capabilities)
    Pipe->>Core: ui_attach
    Core-->>UI: response (protocolVersion 1, sessionId, preAttachDiagnostics)
    Note over Core: Instantiate deferred factories and emit initial surfaces
    Core-->>UI: extension_ui_request (setSemanticSurface / setWidget / setFooter)
    Core-->>UI: ui_flush (seq 1)
    Note over UI: Commit pendingUI and MutationSetChromeHeight atomically
    UI->>Core: semantic_action (surfaceKey, actionId, targetId)
```

### 5.1 `ui_attach`, `ui_detach`, and `ui_resync`

- **`ui_attach` (frontend -> core):**
  - Fields: `{ type: "ui_attach", id: string, protocolVersion: 1, columns: number, rows: number, capabilities: { components: boolean, overlays: boolean, semantic: boolean, truecolor?: boolean, osc8?: boolean } }`.
  - Behavior: updates `viewport` and `uiCapabilities`, instantiates any deferred legacy factories (`setFooter`, `setHeader`, `setWidget`), replays all currently active semantic surfaces and legacy widgets, drains the pre-attach diagnostic buffer into the response, and emits a closing `ui_flush`.
  - Response: `{ type: "response", id, command: "ui_attach", success: true, data: { protocolVersion: 1, sessionId: string, capabilities, preAttachDiagnostics: RpcDiagnostic[], droppedDiagnostics: number } }`.
  - Concurrency: a second `ui_attach` while already attached is idempotent: it replaces dimensions and capabilities, replays current surfaces, and emits a fresh `ui_flush` with the next `seq`.
  - Legacy compatibility: existing clients or tests that send `viewport_resize` with `capabilities` (without ever calling `ui_attach`) keep working as today; `viewport_resize` without `capabilities` remains the normal resize notification after attach.
- **`ui_detach` (frontend -> core):** optional clean disconnect command returning `success: true`, clearing `uiCapabilities` to `{ components: false, overlays: false, semantic: false }` and pausing UI emissions until the next `ui_attach`.
- **`ui_resync` (frontend -> core):** requests a full snapshot replay of all active semantic surfaces, legacy widgets/header/footer/status, and open remote overlays, terminated by a `ui_flush`. Triggered automatically by `pi-native-tui` whenever it detects a `ui_flush` sequence gap or inbound event drop (`droppedEvents > 0`).

### 5.2 Pre-attach diagnostic buffering

- Before the first `ui_attach` completes in `--mode rpc`, `rpc-mode.ts` appends startup and extension load diagnostics (`level: "error" | "warning" | "info"`, `source`, `message`) to a bounded FIFO ring buffer (`maxPreAttachDiagnostics = 200`).
- If more than 200 diagnostics arrive before attach, the oldest entry is evicted and `droppedDiagnostics` increments.
- Diagnostics continue to be written to `stderr` via [`diagnostics-stderr.ts`](../../forks/pi/packages/coding-agent/src/modes/diagnostics-stderr.ts) so non-attaching callers and crash logs still see them, while `takeOverStdout()` keeps `stdout` strictly valid NDJSON.
- On `ui_attach`, the response includes `preAttachDiagnostics` and `droppedDiagnostics`, and the buffer is cleared. `pi-native-tui` surfaces any warnings/errors in its startup notice/transcript banner rather than losing them.

### 5.3 Atomic `ui_flush` commit boundaries

- **Producer (`rpc-mode.ts`):** All UI surface emissions (`setSemanticSurface`, `setFooter`, `setHeader`, `setWidget`, `setStatus`, `setWorkingState`, `custom_overlay_open`, `custom_overlay_update`, `custom_overlay_close`) mark a `uiDirty` flag and schedule a single `queueMicrotask` flush (unified with existing `flushComponentRenders()`). At the end of the microtask turn, `rpc-mode.ts` writes `{ type: "ui_flush", seq: ++flushSeq }` (`seq` starts at `1`, monotonically increasing per process).
- **Consumer (`pi-native-tui`):**
  - When attached to a server advertising `protocolVersion >= 1`, incoming UI surface mutations stage into a `pendingUI` buffer on `App` without touching committed surfaces or calling `vp.ApplyMutation(MutationSetChromeHeight)`.
  - When `ui_flush` arrives, a pure `applyPendingUI(committed, pending)` step computes the next committed surface set and chrome height, and `App` swaps it in atomically before Bubble Tea's next `View()` frame.
  - If `flush.seq > lastFlushSeq + 1` (or `Client.DroppedEvents()` increased since the last flush), `App` commits the current batch and enqueues one `ui_resync` (debounced at `250 ms`, max 1 in flight) so a saturated channel never leaves stale widgets on screen.
  - **Backward compatibility with older RPC servers:** If `ui_attach` fails with an unknown-command error (or `protocolVersion` is absent), `pi-native-tui` logs the fallback once, falls back to sending `viewport_resize` with capabilities, and commits each UI mutation immediately instead of waiting for `ui_flush`.

### 5.4 Tolerant parsing and transport-agnostic framing

- **Unknown events:** `internal/rpc/client.go` already preserves unknown `Event.Type` frames without failing; `App.handleRPCEvent` ignores unrecognized event types silently (recording a debug log entry when debug logging is enabled).
- **Transport seam:** `internal/rpc` defines a minimal `Transport` interface (`io.ReadWriteCloser` plus optional `Stderr() io.Reader`) with `StdioProcessTransport` as the sole v1 implementation. `Client` depends only on `Transport`, never on `os/exec.Cmd`.

### 5.5 State ownership and one-writer table

| State | Pure decision | Effectful shell / single writer | Concurrency rule |
| :--- | :--- | :--- | :--- |
| Pre-attach diagnostics | Bounded ring-buffer append/evict | `rpc-mode.ts` diagnostic collector | Single JS event loop; drained once on `ui_attach`. |
| `ui_flush` sequence & dirty batch | Microtask dirty flag + `linesEqual` diff | `rpc-mode.ts` `flushUI()` | Coalesced per microtask; `writeRawStdout` serializes NDJSON lines. |
| Staged vs. committed UI surfaces in Go | `applyPendingUI(committed, pending)` | `App.Update()` on Bubble Tea goroutine | All mutations run on `Update()` loop; `View()` reads committed state only. |
| Scrollback viewport & chrome height | `viewport.State.ApplyMutation` | `App.Update()` on `ui_flush` (or resize/transcript) | Single `MutationSetChromeHeight` per `ui_flush`; `!followEnd` never re-arms. |

## 6. `pi-native-tui` adaptation and extension consolidation

### 6.1 Modular in-place adaptation of `pi-native-tui`

Rather than rewriting the 3,188-line `cmd/pi-native-tui` package from scratch and risking regressions in the working Bubble Tea v2 editor, pickers, selection, and 40+ tests, `pi-native-tui` is adapted in place in four focused slices (designer decision):

1. **RPC protocol layer (`internal/rpc`):** Add `Transport` interface, `UIAttach` / `UIDetach` / `UIResync` methods, `ui_flush` event decoding, `text` primitive and additive `SemanticNode` fields (`tone`, `spans`, `priority`, `meta`, `narrowMode`, `wideThresholdCols`).
2. **Semantic renderer (`internal/semantic`):** Support the additive fields (`metricsBar` adaptive 1-to-2-row collapse/wrap matching [status-bar.md](../reference/status-bar.md), `tree` `meta`/`tone`, `list` `tone`, `text` primitive, and unknown-kind single-line fallback).
3. **Atomic commit loop (`cmd/pi-native-tui`):** Replace fire-and-forget startup `viewport_resize` with `UIAttach` (displaying any `preAttachDiagnostics`), stage UI surface updates in `pendingUI`, commit atomically on `ui_flush`, and trigger `ui_resync` on sequence gaps.
4. **Semantic overlay hit-testing fix:** Wire `surf.Targets` from `activeSemanticOverlayLocked()` into `a.semanticHits` during `View()` and allow `handleMouseClick` to hit-test active semantic overlay targets (closing the existing mouse-click gap on semantic overlays while still blocking clicks through to background transcript/widgets).

Synchronous Go ownership of the prompt editor, `@`/`/` autocomplete, `goldmark`/`chroma` Markdown/diff rendering, word wrapping, and `internal/viewport` `!followEnd` scrollback remains unchanged.

### 6.2 Extension consolidation and ANSI deletion inventory

Once classic Pi advertises `uiCapabilities.semantic = true` and renders `SemanticNode` natively, ported extensions call `setSemanticSurface` unconditionally (using `noOpUIContext` safely in print mode) and delete their duplicate ANSI layout paths:

| Extension | Slot & primitive(s) | Duplicate ANSI code deleted (~LOC) | Preserved behavior / notes |
| :--- | :--- | :--- | :--- |
| [`extensions/footer.ts`](../../extensions/footer.ts) | `footer` (`metricsBar`) | ~245 LOC (`renderSegment`, `joinSegments`, `renderStatusBarAnsi`, `defaultColorize`, `collapseRowToWidth`, `wrapSegmentsIntoRows`) | Pure `planStatusBar` emits `metricsBar` with `priority`, `spans`, `narrowMode`, `wideThresholdCols`; `STATUS_BAR_STORY_FIXTURES` feed both TS and Go renderers. |
| [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) | `aboveEditor` (`list`) | ~26 LOC (`STATUS_ICONS` + `setWidget` ANSI factory) + local `SemanticNode` stub | Imports `SemanticNode` from `@earendil-works/pi-coding-agent`; uses `tone: "warning"` for `in-progress` items. |
| [`forks/pi-subagents/src/tui/fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) + [`fleet-roster.ts`](../../forks/pi-subagents/src/tui/fleet-roster.ts) | `aboveEditor` / `belowEditor` (`tree` + `actions`) | ~915 LOC (`render`, `projectFrame`, `renderTreeRow`, `updateFallbackWidget`, `fleetRosterLine`) | Keeps `onSemanticAction` (`refresh`, `inspect`, `select`) working in both classic Pi and `pi-native-tui`. |
| [`forks/pi-background-tasks`](../../forks/pi-background-tasks/tui.ts) (`TaskStatusWidget`) | `belowEditor` (`metricsBar` / `list`) | ~100 LOC (`TaskStatusWidget` ANSI rendering + `ctx.mode === "rpc"` plain-text branch) | Preserves `priority: 10` via `setSemanticSurface` options. |
| Small status widgets ([`working-stopwatch.ts`](../../extensions/working-stopwatch.ts), [`quota-resume.ts`](../../extensions/quota-resume.ts), [`queued-message-watch.ts`](../../extensions/queued-message-watch.ts)) | `aboveEditor` (`metricsBar`) | ~50 LOC combined (`setWidget` ANSI wrappers and `ctx.mode === "tui"` gate) | Simple single-line `metricsBar` surfaces with `priority`. |

**Explicitly untouched in Tier 1 consolidation:**

- **RPC snapshot shims in `forks/pi-subagents`:** `encodeAsyncStatusSnapshotWidget` ([`render.ts`](../../forks/pi-subagents/src/tui/render.ts#L3466)) and `encodeInspectReply` ([`slash-commands.ts`](../../forks/pi-subagents/src/slash/slash-commands.ts#L715-L716)) pass structured JSON through `setWidget` for external RPC consumers. They are not ANSI renderers and stay untouched unless migrated in a dedicated follow-up.
- **Tier 2 interactive modals and dashboards:** [`SubagentFleetComponent`](../../forks/pi-subagents/src/tui/fleet.ts#L824-L1524), [`TaskDashboardComponent`](../../forks/pi-background-tasks/tui.ts#L1171-L1789), [`donor-ui.ts`](../../forks/pi-automode/extensions/auto-mode/donor-ui.ts), [`model-selector.ts`](../../forks/pi-automode/extensions/auto-mode/model-selector.ts), and `forks/pi-extensions` modals (`pi-condense`, `pi-permission-system`) remain on `ctx.ui.custom()` ANSI overlays unless [OQ-SU1](#OQ-SU1) selects Option B.

## 7. Testing, visual parity, and Storybook integration

All five existing test and visual QA suites remain mandatory gates throughout implementation, extended to verify classic Pi and `pi-native-tui` from shared `SemanticNode` fixtures:

| Existing gate | Command | How this design reuses and extends it |
| :--- | :--- | :--- |
| **Go unit & race suite** | `npm run test:native-tui` | Keeps all 40+ existing tests green; adds `ui_attach` handshake, `preAttachDiagnostics`, `ui_flush` atomic commit, sequence-gap `ui_resync`, legacy-server fallback, and semantic overlay mouse hit-test tests. |
| **TS vs. Go structural comparison** | `npm run test:native-tui-compare` | Keeps all 48 activity-row/summary comparisons green; adds `metricsBar`, `tree`, `list`, and `text` semantic fixture comparisons across `80`, `120`, and `160` columns between classic Pi's `renderSemanticNode` and Go's `internal/semantic.Render`. |
| **Real-PTY visual matrix** | `npm run test:native-tui-visual` | Runs the 10-scenario PTY matrix (`tools/native-tui-qa.mjs`) over the `ui_attach` + `ui_flush` protocol, verifying zero torn frames during multi-surface updates. |
| **Unified Storybook build** | `npm run storybook:build` | Renders shared `SemanticNode` fixtures (starting with `STATUS_BAR_STORY_FIXTURES` and fleet/todo fixtures) through both `ts-runner.mjs` (classic Pi renderer) and `storybook-runner` (Go renderer) side by side in [`docs/storybook/index.html`](../storybook/index.html). |
| **Cell-level parity check** | `npm run storybook:check` | Enforces cell-level parity against `tools/storybook/accepted-diffs.json` so classic Pi and `pi-native-tui` never silently drift on shared semantic fixtures. |

In addition, `npm run test:fork-units` covers the new `forks/pi` classic renderer, `ui_attach`, pre-attach diagnostic buffering, and `ui_flush` microtask coalescing, and `npm test` (including `tests/extensions/extension-sync-guard.test.mjs` and `tests/perf/native-tui-rpc.test.mjs`) verifies zero sync I/O regressions and 60 FPS responsiveness under Node stalls.

## 8. Non-goals, costs, risks, and sequencing

### 8.1 Non-goals

- **No Unix-socket `--listen`/`--attach` daemon in v1.** NDJSON framing stays transport-agnostic so a socket transport can layer on later, but v1 does not build daemon lifecycle, socket permissions, or remote filesystem RPC for `@` autocomplete or `/resume`.
- **No async RPC for typing, wrapping, or scrollback.** `pi-native-tui` remains a smart frontend; keystrokes and scroll gestures never round-trip to Node.js.
- **No removal of ANSI fallbacks for unported extensions.** `setFooter`, `setHeader`, `setWidget`, and `custom()` remain supported in both classic Pi and `pi-native-tui`.
- **No change to default `pi` launch mode.** Classic `InteractiveMode` remains the default when invoking `pi`; `pi-native-tui` remains opt-in.

### 8.2 Risks and mitigations

| Risk | Mitigation |
| :--- | :--- |
| **R1. Visual regression in classic Pi status bar after deleting `renderStatusBarAnsi`.** | Run `STATUS_BAR_STORY_FIXTURES` through `renderSemanticNode` at `80`, `120`, and `160` columns and gate on `npm run test:native-tui-compare` and `npm run storybook:check` before deleting the legacy ANSI path. |
| **R2. Deadlock or blank chrome against an older Pi RPC binary that lacks `ui_attach`/`ui_flush`.** | `pi-native-tui` checks the `ui_attach` response; on unknown-command error or missing `protocolVersion`, it logs once and falls back to `viewport_resize` + immediate per-event commit. |
| **R3. `forks/pi` merge friction on upstream Pi rebases.** | Isolate classic semantic rendering into one new file in `modes/interactive/components/` with minimal touch points in `interactive-mode.ts` and `rpc-mode.ts`, following [upstream-extension-points.md](./upstream-extension-points.md). |
| **R4. `ui_flush` drops under bursty streaming leave stale widgets.** | Carry a monotonic `seq` on every `ui_flush`; any gap or non-zero `droppedEvents` delta triggers a debounced `ui_resync` snapshot replay. |

### 8.3 Sequencing

Build in four vertical slices so every step keeps all existing suites green:

1. **Schema and classic Pi renderer:** Add the additive `SemanticNode` fields and `text` primitive to `forks/pi`, implement `renderSemanticNode` + `SemanticSurfaceComponent` in `InteractiveMode`, enable `uiCapabilities.semantic = true`, and add `forks/pi` unit tests.
2. **RPC protocol hardening:** Add `ui_attach`, `ui_detach`, `ui_resync`, pre-attach diagnostic buffering, and microtask-coalesced `ui_flush` to `rpc-mode.ts` with backward-compatible `viewport_resize` handling.
3. **`pi-native-tui` adaptation:** Add `Transport`, `UIAttach`, `pendingUI` + `ui_flush` atomic commit, `ui_resync`, additive `internal/semantic` support, and semantic overlay mouse hit-testing; verify `test:native-tui`, `test:native-tui-compare`, `test:native-tui-visual`, and `storybook:check`.
4. **Extension consolidation and ANSI deletion:** Migrate Tier 1 extensions (`footer.ts`, `pi-manage-todo-list`, `pi-subagents` fleet-status, `pi-background-tasks` status widget, and small status widgets) to write-once `setSemanticSurface`, delete their duplicate ANSI renderers, and verify all five parity/storybook gates plus `npm test` and `npm run test:fork-units`.

## 9. What done looks like

The consolidation is complete when all five observable outcomes hold:

1. **Classic Pi renders semantic surfaces natively:** Running classic `pi` with `extensions/footer.ts`, `pi-manage-todo-list`, and `pi-subagents` displays the status bar, todo list, and fleet status via `setSemanticSurface` (`uiCapabilities.semantic === true`) with working `onSemanticAction` interactions.
2. **Duplicate ANSI renderers are deleted:** `renderStatusBarAnsi` and its row-collapse/wrap helpers are gone from [`extensions/footer.ts`](../../extensions/footer.ts), the ANSI widget fallback is gone from [`todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts), and the ANSI fallback renderer is gone from [`fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) and [`fleet-roster.ts`](../../forks/pi-subagents/src/tui/fleet-roster.ts).
3. **Unported ANSI fallbacks still work:** Extensions using `setWidget` or `custom()` overlays (including `SubagentFleetComponent` and `TaskDashboardComponent` if [OQ-SU1](#OQ-SU1) picks A) render without regression in both classic Pi and `pi-native-tui`.
4. **Atomic RPC lifecycle is observable:** `pi-native-tui` attaches via `ui_attach`, displays pre-attach diagnostics if any occurred, commits multi-surface updates atomically on `ui_flush` (visible in `--debug-log` as `ui_attach` and `ui_flush` events with monotonic `seq`), and recovers cleanly via `ui_resync` on simulated sequence gaps.
5. **All verification gates pass:** `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, and `npm run storybook:check` all exit `0`.

---

## Open Questions

1. 💬 **OQ-SU1: Should v1 consolidate only passive and lightweight-action widgets, or also replace blocking modals and dashboards?**

   An operator opens `/subagents` or `/tasks` or hits a `pi-automode` permission prompt. Today, passive strips (status bar, todo list, fleet status) use fire-and-forget `setSemanticSurface`, while interactive modals (~1,500 lines across three forks) await `Promise<T>` from `ctx.ui.custom()` and render via ANSI overlays in both classic Pi and `pi-native-tui`. Expanding v1 to replace those modals requires adding blocking `requestSemanticDialog` plus scrollable log, form, and text-input primitives in both TypeScript and Go.

   - **A (Tier 1 widgets only in v1):** Consolidate status bars and widget strips (~1,300 lines deleted); keep interactive dashboards and approval modals on `ctx.ui.custom()`. Keeps `forks/pi` small and upstreamable.
   - **B (Tier 1 and Tier 2 in v1):** Add blocking semantic dialogs plus `log`, `form`, and `input` primitives now to replace the dashboards and approval modals too (~1,800 more lines deleted, larger core protocol and Go state machine).

   <!-- vantage: question id=OQ-SU1 leaning="A (Tier 1 widgets only in v1): deletes the dual-target ANSI boilerplate on all persistent surfaces while keeping forks/pi small and upstreamable." -->

   _Leaning:_ A (Tier 1 widgets only in v1): deletes the dual-target ANSI boilerplate on all persistent surfaces while keeping `forks/pi` small and upstreamable.

   **Answer:**
   > _(empty: fill in when decided)_

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D-SU1 | *Designer decision (owner may overturn):* Place classic Pi's `SemanticNode` renderer in `coding-agent/src/modes/interactive/components/` as a pure `renderSemanticNode` function plus `SemanticSurfaceComponent` shell, leaving `packages/tui` untouched. | 2026-12-19 | [§4 Classic Pi semantic renderer](#4-classic-pi-semantic-renderer-in-forkspi) | — |
| D-SU2 | *Designer decision (owner may overturn):* Add `ui_attach`, `ui_detach`, `ui_resync`, a 200-entry pre-attach diagnostic ring buffer, and microtask-coalesced `ui_flush` (`seq`) over NDJSON, with automatic fallback to `viewport_resize` + immediate commit for older RPC servers. | 2026-12-19 | [§5 Neovim-inspired RPC protocol hardening](#5-neovim-inspired-rpc-protocol-hardening) | — |
| D-SU3 | *Designer decision (owner may overturn):* Adapt `pi-native-tui` in place (adding `Transport`, `pendingUI` flush staging, `ui_resync`, and semantic overlay mouse hit-testing) rather than rewriting `cmd/pi-native-tui` from scratch, keeping editing, wrapping, and `!followEnd` scrollback synchronous in Go. | 2026-12-19 | [§6.1 Modular in-place adaptation](#61-modular-in-place-adaptation-of-pi-native-tui) | — |
| D-SU4 | *Designer decision (owner may overturn):* Extend `metricsBar`, `tree`, and `list` with additive tone/priority/span/meta fields, add a `text` primitive, and add `priority` to `setSemanticSurface` options so deleted ANSI paths keep full visual parity with [status-bar.md](../reference/status-bar.md). | 2026-12-19 | [§3.1 Primitive catalog (v1)](#31-primitive-catalog-v1) | — |
| — | Prior owner ruling ([`OQ-NT3`](../reference/native-tui-daily-driver.md#why-its-this-way)): `setSemanticSurface` / `semantic_action` RPC hook lives in core with ANSI fallback. | 2026-12-17 | [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md#why-its-this-way) | ✅ |
| — | Prior owner ruling ([`OQ-SB1`](../reference/status-bar.md#why-its-this-way), [`OQ-SB2`](../reference/status-bar.md#why-its-this-way)): Status bar uses adaptive 1-to-2-row layout (`140` cols) and supports `"collapse"` (default) and `"wrap"` narrow modes. | 2026-12-17 | [status-bar.md](../reference/status-bar.md#why-its-this-way) | ✅ |
| — | Prior owner ruling ([`OQ-EP1`](./upstream-extension-points.md#decision-ledger)): Extract and prove locally first before opening upstream PRs on `earendil-works/pi`. | 2026-12-18 | [upstream-extension-points.md](./upstream-extension-points.md#decision-ledger) | — |
