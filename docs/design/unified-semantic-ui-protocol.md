---
title: "Unify classic Pi and pi-native-tui around one semantic UI protocol and atomic RPC"
date: 2026-12-19
status: accepted
stage: DECIDED
next: "Complete docs/design/unified-semantic-ui-protocol-plan.md against the live tree and queue implementation items."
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

**Cost.** Adds one compact semantic renderer module to `forks/pi`, extends `metricsBar`, `tree`, and `list` with additive layout/tone fields, and adds `requestSemanticDialog<T>` plus `text`, `log`, `form`, and `input` primitives in TypeScript (`forks/pi`) and Go (`pi-native-tui`); deletes ~3,100+ lines of duplicate ANSI rendering across Tier 1 surfaces (~1,300 LOC) and Tier 2 modals/dashboards (~1,800 LOC).

**Start at [§3](#3-unified-semantic-primitive-catalog-and-action-contract)** for the primitive contract and [§5](#5-neovim-inspired-rpc-protocol-hardening) for the `ui_attach` and `ui_flush` protocol.

**Reads with:** [the companion plan seed](./unified-semantic-ui-protocol-plan.md) (ready for planner completion now that [OQ-SU1](#OQ-SU1) is settled), [split-ui-prior-art.md](../research/split-ui-prior-art.md) (Neovim, Kakoune, Xi-editor, and OpenCode evaluation), [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md) (current `pi-native-tui` and semantic RPC baseline), [status-bar.md](../reference/status-bar.md) (settled status-bar layout rulings), [upstream-extension-points.md](./upstream-extension-points.md) (core hook boundary), and [ui-storybook.md](../reference/ui-storybook.md) (shared visual verification harness).

---

## 1. Verdict and principles

Render `SemanticNode` surfaces natively in both classic Pi (`forks/pi`) and `pi-native-tui`, harden the `--mode rpc` bridge with `ui_attach`, pre-attach diagnostic buffering, and atomic `ui_flush` commits, and delete duplicate ANSI layout code from ported extensions while keeping legacy ANSI fallbacks (`setFooter`, `setHeader`, `setWidget`, `custom`) working identically for unported extensions.

Five principles govern every choice in this design (designer decisions, recorded in the [Decision Ledger](#decision-ledger) and open to owner override):

- **P1. Write UI once for both runtimes.** Ported extensions emit `SemanticNode` trees through `ctx.ui.setSemanticSurface()` / `ctx.ui.onSemanticAction()` (Tier 1 surfaces) and `ctx.ui.requestSemanticDialog<T>()` (Tier 2 blocking modals and dashboards). Neither classic Pi nor `pi-native-tui` requires a separate hand-rolled ANSI renderer for those surfaces.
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
| **`log` (new 10th primitive)** | `{ kind: "log"; title?: string; lines: Array<{ text: string; tone?: SemanticTone }>; followEnd?: boolean; maxHeight?: number; actions?: SemanticAction[] }`. | Covers scrollable tail/log panes for subagent and background-task log inspection inside Tier 2 dashboards (per [OQ-SU1](#OQ-SU1)). |
| **`form` (new 11th primitive)** | `{ kind: "form"; title?: string; description?: string; fields: SemanticInputNode[]; submitLabel?: string; cancelLabel?: string; actions?: SemanticAction[] }`. | Covers structured multi-field dialogs and permission approval prompts in Tier 2 modals (per [OQ-SU1](#OQ-SU1)). |
| **`input` (new 12th primitive)** | `{ kind: "input"; id: string; label: string; inputType?: "text" \| "secret" \| "select"; value?: string; placeholder?: string; options?: Array<{ id: string; label: string; description?: string }>; required?: boolean }`. | Represents a single text, secret, or choice field inside `form` or standalone Tier 2 dialogs (per [OQ-SU1](#OQ-SU1)). |
| **`setSemanticSurface` options** | Add optional `priority?: number` (default `0`, matching `ExtensionWidgetOptions.priority`). | Guarantees deterministic ordering when semantic widgets and legacy `setWidget` components share `aboveEditor` or `belowEditor`. |
| **`requestSemanticDialog<T>` (new `ExtensionUIContext` method)** | `requestSemanticDialog<T>(key: string, node: SemanticNode, options?: { title?: string; width?: number; maxHeight?: number; stayOpen?: boolean }): Promise<T \| undefined>`, `updateSemanticDialog(key: string, node: SemanticNode): void`, and `closeSemanticDialog(key: string): void`. | Opens a blocking, focus-capturing modal in classic Pi or over RPC in `pi-native-tui` and supports live updates for streaming log/dashboard refreshes (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)). Default `stayOpen: false` settles on submit/select/action; `stayOpen: true` keeps live dashboards open across `onSemanticAction` + `updateSemanticDialog` cycles until Escape, `close`/`cancel`, or `closeSemanticDialog(key)`. Resolves to `undefined` on Escape, cancel, abort, or disconnect. |
| **`SemanticTranscriptItem` (addendum for transcript outputs)** | `{ summary: string; tone?: SemanticTone; disposition?: "activity" \| "notice" \| "communication"; detail?: SemanticNode }` (default `disposition: "activity"`). | Extends write-once semantic UI to transcript messages/entries (`sendMessage` / `appendEntry` / tool `renderResult`) so collapsed transcript rows are 1-line by schema in both classic Pi and `pi-native-tui`, while `Ctrl+O` expands `detail` through the shared `SemanticNode` renderer. |

### 3.2 Slot ownership, ordering, and action contract

- **Slot precedence:** Each `surfaceKey` owns at most one active entry. Setting a `surfaceKey` to `node: undefined` removes it. Within `aboveEditor` and `belowEditor`, entries sort by ascending `(priority, insertionOrder)` across both semantic surfaces and legacy `setWidget` entries. For `footer` and `header`, the last active surface wins; clearing it restores the built-in footer/header (or any remaining legacy `setFooter`/`setHeader`). For `overlay`, the most recently opened semantic or legacy overlay takes top z-order while dialogs (`select`/`confirm`/`input`/`editor` and `requestSemanticDialog<T>`) remain above all overlays.
- **Blocking dialog lifecycle (`stayOpen: false` vs. `stayOpen: true`, designer decision [`D-SU7`](#decision-ledger), owner may overturn):** `requestSemanticDialog<T>` captures modal focus until settled, cancelled, aborted, or disconnected. `updateSemanticDialog(key, node)` replaces the active dialog's snapshot without resetting manual `log` scroll offset or dropping unsaved `form`/`input` edits, and `closeSemanticDialog(key)` dismisses an active dialog programmatically (resolving its `Promise` to `undefined`).
  - **One-shot dialogs (`stayOpen: false`, default):** `Escape` or a `cancel` action resolves to `undefined`. A `form`/`input` dialog validates `required` fields on `Enter` or `submit` (refusing submit and focusing the first empty required field when missing) and resolves to `Record<string, string>`. A `picker` dialog resolves to the selected item's `id: string` on `Enter` or item-row click (when at least one filtered item exists). Other action-only dialogs emit `onSemanticAction` and settle with `{ actionId, targetId?, payload? }`.
  - **Live interactive dashboards (`stayOpen: true`):** `Escape` or a `close`/`cancel` action resolves to `undefined`, while list/tree selection (`select`), `Enter` (`activate`), tree expansion (`toggle`), and action shortcuts/clicks emit `onSemanticAction` without closing the dialog so extensions refresh the view via `updateSemanticDialog(key, nextNode)` and close via `closeSemanticDialog(key)`.
- **Interactive `picker` contract (designer decision [`D-SU7`](#decision-ledger), owner may overturn):** `kind: "picker"` keeps its existing wire schema (`title`, `placeholder?`, `items`, `actions?`); filter query and active selection are frontend-local interactive state (`pickerFilter`/`selectedId` in classic Pi; `Filter`/`SelectedID` in `pi-native-tui`). Both runtimes filter `items` by case-insensitive fuzzy subsequence matching against `label`, `detail`, and `id`; render `> <query>▏` when the filter is non-empty (or dim `placeholder` when empty and present, omitting the row when both are empty); render `"› "` on the active selected item (defaulting to the first filtered match); keep title + filter row + dim `(no matches)` visible when `node.items` is non-empty and a non-empty filter matches zero items (while an empty `node.items` still renders zero lines per §3.3); move selection on `Up`/`Down`; cancel with `undefined` on `Escape`; and settle with `selectedId: string` on `Enter` or item-row click.
- **Nested controls, `panel` `layout: "split"`, and normalized shortcuts (designer decision [`D-SU7`](#decision-ledger), owner may overturn):** Both runtimes walk nested `panel.children` (not only top-level `node.kind`) when collecting `form`/`input` fields, scrollable `log` panes (`PgUp`/`PgDn`, and `Up`/`Down` when no list/tree/form owns arrows), and selectable `list`/`tree` rows. When a `panel` specifies `layout: "split"` with two children and `width >= 80`, both render side-by-side (`leftWidth = Math.floor(width * 0.38)`, 1-cell `│` divider, right pane) with shifted hit-target columns, falling back to vertical stacking below `80` cols. Both hosts match `SemanticAction.shortcut` against normalized lowercase key names (`"enter"`, `"escape"`, `"ctrl+o"`, `"r"`, etc.) and carry the owning item's or active selection's `targetId`.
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

1. **Pure layout function:** `renderSemanticNode(node, width, theme) -> { lines: string[], hitTargets: SemanticHitTarget[] }`. It maps every `SemanticNode` kind (`metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, `actions`, `text`, `log`, `form`, `input`) to ANSI-styled lines using `Theme` tokens and `pi-tui`'s `visibleWidth`, `truncateToWidth`, and `wrapTextWithAnsi`. It performs zero I/O, holds zero mutable state, and can be invoked directly by unit tests and `tools/storybook/ts-runner.mjs`.
2. **Effectful `Component` wrapper:** `SemanticSurfaceComponent` implements `pi-tui`'s `Component` interface (`render(width)`, `renderVersion()`, `handleInput(data)`, `handleMouse(event)`, `invalidate()`). It caches rendered lines keyed by `(width, surfaceVersion)` so `Container` skips re-rendering unchanged surfaces, translates mouse clicks against `hitTargets`, maps `SemanticAction.shortcut` keys when focused (such as in an `overlay`), handles `log` scrolling and `form`/`input` field editing inside blocking dialogs, and invokes the `onSemanticAction` or dialog-resolution callback.

### 4.2 Integration into `InteractiveMode`

`InteractiveMode.createExtensionUIContext()` sets:

- `uiCapabilities: { components: true, overlays: true, semantic: true }`
- `setSemanticSurface(surfaceKey, slot, node, options)`: stores or removes the surface in `InteractiveMode`'s surface map, mounts or updates its `SemanticSurfaceComponent` in the matching slot container (`headerContainer`, `widgetContainerAbove`, `widgetContainerBelow`, `footerContainer`, or `this.ui.showOverlay`), and calls `this.ui.requestRender()`.
- `requestSemanticDialog<T>(key, node, options)`: mounts a focus-capturing `SemanticSurfaceComponent` via `this.ui.showOverlay` above non-modal overlays, honors `title`/`width`/`maxHeight`/`stayOpen`, tracks it for live `updateSemanticDialog(key, node)` updates and programmatic `closeSemanticDialog(key)` dismissal, and resolves the returned `Promise<T | undefined>` on submit, picker select, settling action, cancel, Escape, or session teardown.
- `updateSemanticDialog(key, node)`: replaces the active dialog's `SemanticNode` snapshot and requests a render while preserving scroll, picker filter, and unsaved input state.
- `closeSemanticDialog(key)`: closes an active dialog by key and resolves its pending `Promise` to `undefined`.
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
- **`ui_resync` (frontend -> core):** requests a full snapshot replay of all active semantic surfaces, active blocking semantic dialogs (`semantic_dialog_open`), legacy widgets/header/footer/status, and open remote overlays, terminated by a `ui_flush`. Triggered automatically by `pi-native-tui` whenever it detects a `ui_flush` sequence gap or inbound event drop (`droppedEvents > 0`).
- **Blocking semantic dialog RPC framing (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)):**
  - `semantic_dialog_open` (core -> frontend): `{ id, key, node, options?: { title?, width?, maxHeight?, stayOpen? } }` opens a focus-capturing modal for `requestSemanticDialog<T>`.
  - `semantic_dialog_update` (core -> frontend): `{ id, key, node }` refreshes the active dialog's content in place.
  - `semantic_dialog_close` (core -> frontend): `{ id, key }` dismisses the dialog when aborted, superseded, or closed via `closeSemanticDialog(key)`.
  - `semantic_dialog_result` (frontend -> core): `{ id, key, cancelled: boolean, value?: unknown }` resolves the extension's pending `Promise<T | undefined>` (`undefined` when `cancelled` is `true` or on disconnect).

### 5.2 Pre-attach diagnostic buffering

- Before the first `ui_attach` completes in `--mode rpc`, `rpc-mode.ts` appends startup and extension load diagnostics (`level: "error" | "warning" | "info"`, `source`, `message`) to a bounded FIFO ring buffer (`maxPreAttachDiagnostics = 200`).
- If more than 200 diagnostics arrive before attach, the oldest entry is evicted and `droppedDiagnostics` increments.
- Diagnostics continue to be written to `stderr` via [`diagnostics-stderr.ts`](../../forks/pi/packages/coding-agent/src/modes/diagnostics-stderr.ts) so non-attaching callers and crash logs still see them, while `takeOverStdout()` keeps `stdout` strictly valid NDJSON.
- On `ui_attach`, the response includes `preAttachDiagnostics` and `droppedDiagnostics`, and the buffer is cleared. `pi-native-tui` surfaces any warnings/errors in its startup notice/transcript banner rather than losing them.

### 5.3 Atomic `ui_flush` commit boundaries

- **Producer (`rpc-mode.ts`):** All UI surface emissions (`setSemanticSurface`, `semantic_dialog_open`, `semantic_dialog_update`, `semantic_dialog_close`, `setFooter`, `setHeader`, `setWidget`, `setStatus`, `setWorkingState`, `custom_overlay_open`, `custom_overlay_update`, `custom_overlay_close`) mark a `uiDirty` flag and schedule a single `queueMicrotask` flush (unified with existing `flushComponentRenders()`). At the end of the microtask turn, `rpc-mode.ts` writes `{ type: "ui_flush", seq: ++flushSeq }` (`seq` starts at `1`, monotonically increasing per process).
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

1. **RPC protocol layer (`internal/rpc`):** Add `Transport` interface, `UIAttach` / `UIDetach` / `UIResync` methods, `ui_flush` event decoding, `semantic_dialog_open` (with typed `SemanticDialogOptions` for `Title`, `Width`, `MaxHeight`, `StayOpen`) / `semantic_dialog_update` / `semantic_dialog_close` / `semantic_dialog_result` framing, `text`/`log`/`form`/`input` primitives, and additive `SemanticNode` fields (`tone`, `spans`, `priority`, `meta`, `narrowMode`, `wideThresholdCols`).
2. **Semantic renderer (`internal/semantic`):** Support the additive fields (`metricsBar` adaptive 1-to-2-row collapse/wrap matching [status-bar.md](../reference/status-bar.md), `tree` `meta`/`tone`, `list` `tone`, `text`, `log` with explicit `LogOffset`, `form` and `input` with `InputValues`/`FocusedID`, interactive `picker` filter row/selection/`(no matches)`, `panel` `layout: "split"`, and unknown-kind single-line fallback).
3. **Atomic commit and modal dialog loop (`cmd/pi-native-tui`):** Replace fire-and-forget startup `viewport_resize` with `UIAttach` (displaying any `preAttachDiagnostics`), stage UI surface updates in `pendingUI`, commit atomically on `ui_flush`, trigger `ui_resync` on sequence gaps, and manage blocking `semantic_dialog_*` focus capture (honoring `Title`/`Width`/`MaxHeight`/`StayOpen`, `picker` fuzzy filtering + selection settlement, `log` scrolling preserved across updates, `form`/`input` editing + `required` validation, nested `panel` controls, and keyboard/mouse `semantic_dialog_result` settlement vs. `stayOpen` `semantic_action` dispatch).
4. **Semantic overlay hit-testing fix:** Wire `surf.Targets` from `activeSemanticOverlayLocked()` into `a.semanticHits` during `View()` and allow `handleMouseClick` to hit-test active semantic overlay targets (closing the existing mouse-click gap on semantic overlays while still blocking clicks through to background transcript/widgets).

Synchronous Go ownership of the prompt editor, `@`/`/` autocomplete, `goldmark`/`chroma` Markdown/diff rendering, word wrapping, and `internal/viewport` `!followEnd` scrollback remains unchanged.

### 6.2 Extension consolidation and ANSI deletion inventory

Once classic Pi advertises `uiCapabilities.semantic = true` and renders `SemanticNode` natively, ported extensions call `setSemanticSurface` unconditionally (using `noOpUIContext` safely in print mode) and delete their duplicate ANSI layout paths:

| Extension | Slot & primitive(s) | Duplicate ANSI code deleted (~LOC) | Preserved behavior / notes |
| :--- | :--- | :--- | :--- |
| [`extensions/footer.ts`](../../extensions/footer.ts) | `footer` (`metricsBar`) | ~245 LOC (`renderSegment`, `joinSegments`, `renderStatusBarAnsi`, `defaultColorize`, `collapseRowToWidth`, `wrapSegmentsIntoRows`) | Pure `planStatusBar` emits `metricsBar` with `priority`, `spans`, `narrowMode`, `wideThresholdCols`; `STATUS_BAR_STORY_FIXTURES` feed both TS and Go renderers. |
| [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) | `aboveEditor` (`list`) | ~26 LOC (`setWidget` ANSI factory + `truncateToWidth` import) | Keeps a minimal v1-aligned local structural `SemanticNode` shim (so standalone CI compiles against registry `@earendil-works/pi-coding-agent >=0.74.0`); keeps exported `STATUS_ICONS` (shared with `forks/pi-manage-todo-list/src/tool.ts`); uses `tone: "warning"` for `in-progress` items. |
| [`forks/pi-subagents/src/tui/fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) + [`forks/pi-subagents/src/tui/fleet-roster.ts`](../../forks/pi-subagents/src/tui/fleet-roster.ts) | `aboveEditor` / `belowEditor` (`tree` + `actions`) | ~915 LOC (`render`, `projectFrame`, `renderTreeRow`, `updateFallbackWidget`, `fleetRosterLine`) | Keeps its local structural `Semantic*` shim (aligned with v1 `tone`/`meta` and `priority` so standalone `release.yml` compiles against locked `@earendil-works/pi-coding-agent@1.2.0`), keeps `onSemanticAction` (`refresh`, `inspect`, `select`) and `registerInlineFleetProjection` async-widget deconfliction, and keeps non-ANSI attention/clock/counter exports (`fleetKnownCounters`, etc.) in `forks/pi-subagents/src/tui/fleet-roster.ts` imported by `forks/pi-subagents/src/tui/fleet-status.ts`, `forks/pi-subagents/src/tui/render.ts`, and `forks/pi-subagents/src/tui/progress-clocks.ts`. |
| [`forks/pi-background-tasks`](../../forks/pi-background-tasks/tui.ts) (`TaskStatusWidget`) | `belowEditor` (`metricsBar` / `list`) | ~100 LOC (`TaskStatusWidget` ANSI rendering + `ctx.mode === "rpc"` plain-text branch) | Uses a local structural `Semantic*` shim (so standalone `ci.yml` compiles against `@earendil-works/pi-coding-agent@^0.84.0`) and preserves `priority: 10` via `setSemanticSurface` options. |
| Small status widgets ([`working-stopwatch.ts`](../../extensions/working-stopwatch.ts), [`quota-resume.ts`](../../extensions/quota-resume.ts), [`queued-message-watch.ts`](../../extensions/queued-message-watch.ts)) | `aboveEditor` (`metricsBar`) | ~50 LOC combined (`setWidget` ANSI wrappers and `ctx.mode === "tui"` gate) | Simple single-line `metricsBar` surfaces with `priority`. |
| [`forks/pi-subagents/src/tui/fleet.ts`](../../forks/pi-subagents/src/tui/fleet.ts) (`SubagentFleetComponent`) | `requestSemanticDialog` (`stayOpen: true`, split `panel` + `tree`/`list` + `log`/`text` + inline `form` + `actions`) | ~700 LOC (Tier 2 modal ANSI rendering & layout) | Consolidates `/subagents-fleet` interactive dashboard in v1 (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)); keeps local structural `Semantic*` shim so standalone `release.yml` compiles against `@earendil-works/pi-coding-agent@1.2.0`. |
| [`forks/pi-background-tasks/tui.ts`](../../forks/pi-background-tasks/tui.ts) (`TaskDashboardComponent`) | `requestSemanticDialog` (`stayOpen: true`, `panel` + `metricsBar` + `list` + `text` + `log` + `actions`) | ~620 LOC (Tier 2 modal ANSI rendering & layout) | Consolidates `/background-tasks` interactive dashboard in v1 (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)); keeps `TaskDashboardReadState`, 1 s live refresh, and local structural `Semantic*` shim for standalone `ci.yml` (`^0.84.0`). |
| [`forks/pi-automode/extensions/auto-mode/model-selector.ts`](../../forks/pi-automode/extensions/auto-mode/model-selector.ts) (`promptForClassifierModel`) | `requestSemanticDialog<string>` (`picker`) | ~90 LOC (Tier 2 `Input`/`SelectList`/`fuzzyFilter` modal) | Consolidates `/automode model` interactive picker in v1 using frontend-local fuzzy filtering and selection (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)); keeps local structural `Semantic*` shim for standalone `publish.yml` (`@earendil-works/pi-coding-agent@0.99.1`). `donor-ui.ts` is explicitly exempted below. |
| `forks/pi-extensions` modals ([`pi-condense`](../../forks/pi-extensions/packages/pi-condense/src/commands.ts) `/pruner` settings + [`tree-browser.ts`](../../forks/pi-extensions/packages/pi-condense/src/tree-browser.ts); [`pi-permission-system`](../../forks/pi-extensions/packages/pi-permission-system/src/config/config-modal.ts) settings + [`permission-prompt-component.ts`](../../forks/pi-extensions/packages/pi-permission-system/src/authority/permission-prompt-component.ts)) | `requestSemanticDialog` (`form` / `tree` / `panel` + `actions`) | ~500 LOC (Tier 2 modal ANSI rendering) | Consolidates `pi-condense` and `pi-permission-system` modals in v1 (per [OQ-SU1](#OQ-SU1) and [`D-SU7`](#decision-ledger)); preserves pure `permission-prompt-decision.ts` reducer and uses local structural `Semantic*` shims for standalone pnpm CI (`0.79.1`). |

**Explicitly untouched in v1 consolidation:**

- **RPC snapshot shims in `forks/pi-subagents`:** `encodeAsyncStatusSnapshotWidget` ([`render.ts`](../../forks/pi-subagents/src/tui/render.ts#L3466)) and `encodeInspectReply` ([`slash-commands.ts`](../../forks/pi-subagents/src/slash/slash-commands.ts#L715-L716)) pass structured JSON through `setWidget` for external RPC consumers. They are not ANSI renderers and stay untouched unless migrated in a dedicated follow-up.
- **[`forks/pi-automode/extensions/auto-mode/donor-ui.ts`](../../forks/pi-automode/extensions/auto-mode/donor-ui.ts) *(designer decision [`D-SU7`](#decision-ledger), owner may overturn)*:** Not a duplicate ANSI renderer — per [`forks/pi-automode/docs/approval-ui.md`](../../forks/pi-automode/docs/approval-ui.md), it has zero copied renderer lines and is a security-audited, fail-closed output decorator over pinned external npm dependency `@gotgenes/pi-permission-system@36.2.1` (`src/authority/permission-prompt-component.ts`) verified by 41+ native security/packaging tests (`donor-ui.test.ts`, `donor-package.test.ts`, `donor-ui-rpc.test.ts`). It already works in both classic Pi and `pi-native-tui` over the preserved `ctx.ui.custom()` overlay fallback (`donor-ui.ts:159`, Principle P2) and stays untouched.
- **Unported third-party `ctx.ui.custom()` extensions:** Remain fully supported via the ANSI overlay fallback in both classic Pi and `pi-native-tui`.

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

Build in five vertical slices (with slice 4 sequenced per package across `s4`–`s4d` per [`D-SU6`](#decision-ledger) and slice 5 sequenced across `s5`, `s5a`, `s5a2`, `s5b`–`s5e` per [`D-SU7`](#decision-ledger)) so every step keeps all existing suites green:

1. **Schema and classic Pi renderer:** Add the additive `SemanticNode` fields, `text`/`log`/`form`/`input` primitives, and `requestSemanticDialog<T>` / `updateSemanticDialog` to `forks/pi`; implement `renderSemanticNode` + `SemanticSurfaceComponent` (including modal focus capture) in `InteractiveMode`; enable `uiCapabilities.semantic = true`; and add `forks/pi` unit tests.
2. **RPC protocol hardening:** Add `ui_attach`, `ui_detach`, `ui_resync`, `semantic_dialog_open` / `semantic_dialog_update` / `semantic_dialog_close` / `semantic_dialog_result`, pre-attach diagnostic buffering, and microtask-coalesced `ui_flush` to `rpc-mode.ts` with backward-compatible `viewport_resize` handling.
3. **`pi-native-tui` adaptation:** Add `Transport`, `UIAttach`, `pendingUI` + `ui_flush` atomic commit, `ui_resync`, `semantic_dialog_*` modal focus capture, additive `internal/semantic` support (`text`/`log`/`form`/`input` + `metricsBar`/`tree`/`list` fields), and semantic overlay mouse hit-testing; verify `test:native-tui`, `test:native-tui-compare`, `test:native-tui-visual`, and `storybook:check`.
4. **Tier 1 extension consolidation and ANSI deletion (per-package split, designer decision [`D-SU6`](#decision-ledger), owner may overturn):** Sequence Tier 1 migration across four bounded per-package slices in the companion plan (`s4` and `s4c` on `tricky`; `s4b` and `s4d` on `build`) — `s4` (`extensions/footer.ts` + status-bar tests + status-bar storybook, plus root `Semantic*` type re-exports in `forks/pi`), `s4b` (`pi-manage-todo-list` + three small status widgets), `s4c` (`pi-subagents` `fleet-status.ts` + `fleet-roster.ts` + TS/Go `actionLabel` chip parity fix), and `s4d` (`pi-background-tasks` `TaskStatusWidget`) — deleting each package's duplicate ANSI renderer and verifying all five parity/storybook gates on each slice plus full `npm test` and `npm run test:fork-units` at completion (`s4d`).
5. **Tier 2 dialog runtime parity and per-package modal consolidation (per [OQ-SU1](#OQ-SU1) and designer decision [`D-SU7`](#decision-ledger), owner may overturn):** Sequence Tier 2 migration across seven bounded slices in the companion plan so each runtime layer and fork lands independently on a `build` or `tricky` seat — `s5` (classic Pi TS Tier 2 dialog runtime parity: interactive `picker` filtering/selection, `stayOpen` + `closeSemanticDialog`, `required` validation, nested `panel` controls & `layout: "split"`, normalized shortcuts), `s5a` (Go `pi-native-tui` Tier 2 dialog parity: `SemanticDialogOptions`, `InputValues`/`LogOffset`, `picker`/`form`/`input`/`log`/nested-`panel`/split/mouse settlement + paired primitive storybook fixtures), `s5a2` (`forks/pi-automode` `model-selector.ts` migration, with `donor-ui.ts` staying untouched on `ctx.ui.custom()` under P2), `s5b` (`pi-background-tasks` `TaskDashboardComponent`), `s5c` (`pi-subagents` `SubagentFleetComponent`), `s5d` (`pi-extensions` `pi-condense` settings + `TreeBrowser`), and `s5e` (`pi-extensions` `pi-permission-system` settings + `presentInlinePermissionPrompt` + final full-repo gate) — verifying paired storybook fixtures on every UI slice.

## 9. What done looks like

The consolidation is complete when all five observable outcomes hold:

1. **Classic Pi renders semantic surfaces and dialogs natively:** Running classic `pi` with `extensions/footer.ts`, `pi-manage-todo-list`, `pi-subagents`, `pi-background-tasks`, `pi-automode`, and `pi-extensions` displays Tier 1 strips via `setSemanticSurface` and migrated Tier 2 modals via `requestSemanticDialog<T>` (`uiCapabilities.semantic === true`) with working `onSemanticAction` interactions.
2. **Duplicate ANSI renderers are deleted (~3,000+ LOC):** `renderStatusBarAnsi` and its row-collapse/wrap helpers are gone from [`extensions/footer.ts`](../../extensions/footer.ts), the ANSI widget fallback is gone from [`todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts), the ANSI fallback renderer is gone from [`fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) and [`fleet-roster.ts`](../../forks/pi-subagents/src/tui/fleet-roster.ts), and the duplicate ANSI modal layouts are gone from `SubagentFleetComponent`, `TaskDashboardComponent`, `model-selector.ts`, and `forks/pi-extensions` modals (`pi-condense`, `pi-permission-system`), while `donor-ui.ts` continues to run on its version-pinned `ctx.ui.custom()` adapter under Principle P2.
3. **Unported ANSI fallbacks still work:** Third-party and unported extensions using `setWidget` or `custom()` overlays render without regression in both classic Pi and `pi-native-tui`.
4. **Atomic RPC lifecycle is observable:** `pi-native-tui` attaches via `ui_attach`, displays pre-attach diagnostics if any occurred, commits multi-surface updates atomically on `ui_flush` (visible in `--debug-log` as `ui_attach` and `ui_flush` events with monotonic `seq`), and recovers cleanly via `ui_resync` on simulated sequence gaps.
5. **All verification gates pass:** `npm test`, `npm run test:fork-units`, `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, `npm run storybook:build`, and `npm run storybook:check` all exit `0`.

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-SU1 | Owner ruling: **B (Tier 1 and Tier 2 in v1)** — consolidate both Tier 1 passive/lightweight-action surfaces (~1,300 LOC) and Tier 2 blocking interactive dashboards & approval modals (~1,800 LOC) by adding `requestSemanticDialog<T>` plus `log`, `form`, and `input` primitives in TS and Go, while preserving `ctx.ui.custom()` ANSI fallback for unported extensions. | 2026-12-19 | [§3.1 Primitive catalog (v1)](#31-primitive-catalog-v1), [§6.2 Extension consolidation](#62-extension-consolidation-and-ansi-deletion-inventory) | — |
| D-SU1 | *Designer decision (owner may overturn):* Place classic Pi's `SemanticNode` renderer in `coding-agent/src/modes/interactive/components/` as a pure `renderSemanticNode` function plus `SemanticSurfaceComponent` shell, leaving `packages/tui` untouched. | 2026-12-19 | [§4 Classic Pi semantic renderer](#4-classic-pi-semantic-renderer-in-forkspi) | — |
| D-SU2 | *Designer decision (owner may overturn):* Add `ui_attach`, `ui_detach`, `ui_resync`, a 200-entry pre-attach diagnostic ring buffer, and microtask-coalesced `ui_flush` (`seq`) over NDJSON, with automatic fallback to `viewport_resize` + immediate commit for older RPC servers. | 2026-12-19 | [§5 Neovim-inspired RPC protocol hardening](#5-neovim-inspired-rpc-protocol-hardening) | — |
| D-SU3 | *Designer decision (owner may overturn):* Adapt `pi-native-tui` in place (adding `Transport`, `pendingUI` flush staging, `ui_resync`, and semantic overlay mouse hit-testing) rather than rewriting `cmd/pi-native-tui` from scratch, keeping editing, wrapping, and `!followEnd` scrollback synchronous in Go. | 2026-12-19 | [§6.1 Modular in-place adaptation](#61-modular-in-place-adaptation-of-pi-native-tui) | — |
| D-SU4 | *Designer decision (owner may overturn):* Extend `metricsBar`, `tree`, and `list` with additive tone/priority/span/meta fields, add a `text` primitive, and add `priority` to `setSemanticSurface` options so deleted ANSI paths keep full visual parity with [status-bar.md](../reference/status-bar.md). | 2026-12-19 | [§3.1 Primitive catalog (v1)](#31-primitive-catalog-v1) | — |
| D-SU5 | *Owner-requested addendum:* Add `SemanticTranscriptItem` (`{ summary, tone?, disposition?: "activity" \| "notice" \| "communication", detail?: SemanticNode }`) and enforce opt-out activity folding + 1-line collapsed clamping (no `\x1b[48;` bg fills) in Pi core (`CustomMessageComponent`, `CustomEntryComponent`) so transcript rows stay 1-line by construction across both classic Pi and `pi-native-tui`. *(Designer clarification, 2026-12-20, owner may overturn: under Principle P2 of [upstream-extension-points.md](./upstream-extension-points.md#1-verdict-and-principles), core never uses hardcoded sibling-fork `customType` allowlists to opt messages out of folding; extensions opt out via `registerMessageActivity` / `registerEntryActivity` returning `{ disposition: "communication", origin, reason }`, per-message/entry `transcriptPresentation: "communication"` in `details`/`data`, or `disposition: "communication"` on `SemanticTranscriptItem`.)* | 2026-12-19 | [§3.1 Primitive catalog (v1)](#31-primitive-catalog-v1) | Core clamp ✅; allowlist removal & semantic transcript schema — |
| D-SU6 | *Designer decision (owner may overturn):* Sequence Tier 1 extension consolidation (step 4) across four bounded per-package slices (`s4` and `s4c` on `tricky` due to multi-file test retargeting and cross-runtime parity fixes; `s4b` and `s4d` on `build`) — `s4` (`extensions/footer.ts` + status-bar tests + status-bar storybook, plus re-exporting the 13 `Semantic*` types from `@earendil-works/pi-coding-agent`'s root `src/index.ts`), `s4b` (`pi-manage-todo-list` + three small status widgets), `s4c` (`pi-subagents` `fleet-status.ts` + `fleet-roster.ts` + TS/Go `actionLabel` chip parity fix), and `s4d` (`pi-background-tasks` `TaskStatusWidget`) — while keeping minimal v1-aligned local structural `Semantic*` type shims in standalone sibling forks (`pi-manage-todo-list`, `pi-subagents`, `pi-background-tasks`) so their registry-pinned standalone CI/release builds stay green without dependency or lockfile changes. | 2026-12-20 | [§6.2 Extension consolidation](#62-extension-consolidation-and-ansi-deletion-inventory), [§8.3 Sequencing](#83-sequencing), [companion plan](./unified-semantic-ui-protocol-plan.md#task-s4-consolidate-tier-1-extensions-onto-semanticnode-and-delete-duplicate-ansi-renderers) | — |
| D-SU7 | *Designer decision (owner may overturn):* Complete the Tier 2 interactive dialog contract in both classic Pi (`forks/pi`) and `pi-native-tui` (Go) and sequence Tier 2 modal consolidation (step 5) across seven bounded slices (`s5` TS runtime, `s5a` Go runtime + primitive storybook, `s5a2` `pi-automode` `model-selector.ts`, `s5b` `pi-background-tasks`, `s5c` `pi-subagents`, `s5d` `pi-condense`, `s5e` `pi-permission-system`): (1) define frontend-local interactive `picker` filtering (case-insensitive fuzzy subsequence matching, live filter row / placeholder, active `"› "` marker, `(no matches)` row, Up/Down, Escape -> `undefined`, Enter/click -> `selectedId: string`) with zero `SemanticNode` wire-schema change; (2) add `stayOpen?: boolean` to `requestSemanticDialog` options and `closeSemanticDialog?(key: string): void` so live dashboards emit `onSemanticAction` + `updateSemanticDialog` without closing on every action while one-shot modals retain submit/select/action settlement and `required`-field validation; (3) support nested `panel` controls (`form`/`input`, `log` scrolling, `list`/`tree` selection), side-by-side `panel` `layout: "split"` (`38%` left at `width >= 80`), normalized lowercase TS shortcuts with `targetId`, and full Go dialog parity (`SemanticDialogOptions` `Title`/`Width`/`MaxHeight`/`StayOpen`, `InputValues`, `LogOffset`, form editing, log scrolling, mouse settlement); (4) explicitly exempt `forks/pi-automode/extensions/auto-mode/donor-ui.ts` under Principle P2 because it has zero duplicate ANSI renderer (fail-closed decorator over pinned `@gotgenes/pi-permission-system@36.2.1` per `forks/pi-automode/docs/approval-ui.md`, already working over `ctx.ui.custom()` in both runtimes) while migrating `model-selector.ts` onto `requestSemanticDialog<string>` (`picker`); and (5) keep minimal local structural `Semantic*` shims in standalone forks (`pi-automode`, `pi-background-tasks`, `pi-subagents`, `pi-extensions`) purely for TypeScript compilation against pinned registry packages (never silently falling back to `undefined` on missing `requestSemanticDialog`). | 2026-12-20 | [§3.1 Primitive catalog (v1)](#31-primitive-catalog-v1), [§3.2 Slot ownership, ordering, and action contract](#32-slot-ownership-ordering-and-action-contract), [§6.2 Extension consolidation](#62-extension-consolidation-and-ansi-deletion-inventory), [companion plan](./unified-semantic-ui-protocol-plan.md#task-s5-consolidate-tier-2-modals-onto-requestsemanticdialog-and-delete-duplicate-ansi-modal-renderers) | — |
| — | Prior owner ruling ([`OQ-NT3`](../reference/native-tui-daily-driver.md#why-its-this-way)): `setSemanticSurface` / `semantic_action` RPC hook lives in core with ANSI fallback. | 2026-12-17 | [native-tui-daily-driver.md](../reference/native-tui-daily-driver.md#why-its-this-way) | ✅ |
| — | Prior owner ruling ([`OQ-SB1`](../reference/status-bar.md#why-its-this-way), [`OQ-SB2`](../reference/status-bar.md#why-its-this-way)): Status bar uses adaptive 1-to-2-row layout (`140` cols) and supports `"collapse"` (default) and `"wrap"` narrow modes. | 2026-12-17 | [status-bar.md](../reference/status-bar.md#why-its-this-way) | ✅ |
| — | Prior owner ruling ([`OQ-EP1`](./upstream-extension-points.md#decision-ledger)): Extract and prove locally first before opening upstream PRs on `earendil-works/pi`. | 2026-12-18 | [upstream-extension-points.md](./upstream-extension-points.md#decision-ledger) | — |
