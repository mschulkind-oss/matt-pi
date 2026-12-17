---
title: "Native TUI daily driver — Bubble Tea v2 compositor, 24-bit typography, and semantic extension protocol"
status: accepted
stage: CURRENT
verified: 2026-12-17
verified_commit: ed5add940
covers:
  - yolo-packs/pi-native-tui/pack.json
  - yolo-packs/pi-native-tui/src/
  - forks/pi/packages/coding-agent/src/core/extensions/types.ts
  - forks/pi/packages/coding-agent/src/core/extensions/runner.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/
  - extensions/footer.ts
  - forks/pi-subagents/src/tui/fleet-status.ts
  - forks/pi-manage-todo-list/src/ui/todo-widget.ts
  - tests/perf/native-tui-rpc.test.mjs
tags: [pi, tui, native-tui, rpc, markdown, extensions, reference]
summary: "As-built reference for pi-native-tui's Proto 3 Bubble Tea v2 compositor, O(1) internal/viewport, calm 24-bit streaming typography and pickers, and the ~130 LOC semantic extension RPC protocol with automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI daily driver — Bubble Tea v2 compositor, 24-bit typography, and semantic extension protocol

**Status:** Verified 2026-12-17 against `ed5add940`.

`pi-native-tui` is an out-of-process Go terminal frontend for Pi that pairs a `bubbletea/v2` (`tea.Program` + `ultraviolet`) terminal loop with a custom O(1) scrollback viewport, calm 24-bit streaming Markdown/diff/tool-card rendering, interactive pickers and completion, and an intent-based semantic extension protocol over `--mode rpc`. Pre-rendered ANSI lines (`setFooter`, `setWidget`, `custom_overlay_*`) remain intact as the automatic fallback for unported extensions and non-semantic RPC hosts.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Go `tea.Program` shell, pickers, editor, theme | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) | `App`, `AppConfig`, `NewApp`, `Editor` |
| O(1) scrollback viewport | [`yolo-packs/pi-native-tui/src/internal/viewport/`](../../yolo-packs/pi-native-tui/src/internal/viewport/) | `State`, `Mutation` |
| Proto 1 cell grid & RLE ANSI diff | [`yolo-packs/pi-native-tui/src/internal/grid/`](../../yolo-packs/pi-native-tui/src/internal/grid/) | `Buffer`, `Cell`, `RenderANSI` |
| Streaming 24-bit Markdown, diffs, tool cards | [`yolo-packs/pi-native-tui/src/internal/markdown/`](../../yolo-packs/pi-native-tui/src/internal/markdown/) | `TrimPartialClosingFence`, `ToolCard` |
| Semantic primitive renderer | [`yolo-packs/pi-native-tui/src/internal/semantic/`](../../yolo-packs/pi-native-tui/src/internal/semantic/) | `Render`, `Options`, `RenderedSurface`, `HitTarget` |
| NDJSON RPC client & semantic types | [`yolo-packs/pi-native-tui/src/internal/rpc/`](../../yolo-packs/pi-native-tui/src/internal/rpc/) | `Client`, `UICapabilities`, `SemanticNode`, `SemanticAction` |
| Offline Go dependencies | [`yolo-packs/pi-native-tui/src/go.mod`](../../yolo-packs/pi-native-tui/src/go.mod) | `-mod=vendor` under `vendor/` |
| Core Pi extension UI contract | [`forks/pi/packages/coding-agent/src/core/extensions/`](../../forks/pi/packages/coding-agent/src/core/extensions/) | `ExtensionUIContext.setSemanticSurface`, `onSemanticAction` |
| Core Pi RPC semantic dispatch | [`forks/pi/packages/coding-agent/src/modes/rpc/`](../../forks/pi/packages/coding-agent/src/modes/rpc/) | `RpcExtensionUIRequest`, `RpcFrontendEvent`, `runRpcMode` |
| Dual-target status bar extension | [`extensions/footer.ts`](../../extensions/footer.ts) | `registerFooter`, `planStatusBar` |
| Subagent fleet status widget | [`forks/pi-subagents/src/tui/fleet-status.ts`](../../forks/pi-subagents/src/tui/fleet-status.ts) | `FleetStatusWidget` (`tree` + `actions`) |
| Todo list widget | [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) | `TodoWidget` (`list`) |

**Reads with:** [the interactive frame-budget reference](interactive-frame-budget.md), [the scroll-stability reference](scroll-stability.md), [the status bar reference](status-bar.md), and [native TUI daily-driver research](../research/native-tui-ux-and-protocol.md).

---

## Terms

- **Proto 3** *(coined here)* — the hybrid Go compositor architecture that runs `charm.land/bubbletea/v2` (`tea.Program` + `ultraviolet` renderer), `charm.land/bubbles/v2`, and `charm.land/lipgloss/v2` alongside Pi's own O(1) `internal/viewport` and `internal/rpc` packages, rather than using `bubbles/v2/viewport`.
- **Partial closing fence** — an incomplete trailing backtick or tilde line (such as `` ` `` or `` `` ``) emitted mid-stream before a fenced code block finishes closing. Not a complete closing fence; trimmed during streaming so code blocks render as shaded surfaces without flickering.
- **Semantic surface** — a structured UI payload emitted via `setSemanticSurface` into a named slot (`footer`, `header`, `aboveEditor`, `belowEditor`, or `overlay`) so a capable RPC frontend can lay out and style the component natively. Not pre-formatted ANSI text.
- **Semantic action** — an inbound `semantic_action` event sent from the frontend to Pi RPC when the user clicks, toggles, or triggers an action on a semantic node.

## Invariants and one-writer rules

1. **O(1) streaming and stationary scrollback.** `cmd/pi-native-tui` uses `internal/viewport` rather than `bubbles/v2/viewport` (whose `SetContentLines` scans every line and resets `YOffset` on transient shrinks). Appending or updating the streaming tail preserves `!followEnd` and never emits `\x1b[3J`.
2. **Single-writer terminal loop.** `tea.Program` owns stdin/stdout and flushes screen updates through `ultraviolet`'s synchronized diff. Node.js RPC writes exclusively NDJSON frames over its pipe.
3. **Offline vendored builds.** All Go dependencies are committed under `yolo-packs/pi-native-tui/src/vendor/` and built with `-mod=vendor` so builds and tests succeed without network access.
4. **Proto 1 decoupling preserved.** `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, and `internal/semantic` have no dependency on `tea.Program`, keeping the `internal/grid` compositor intact as a fallback.
5. **Automatic ANSI-line fallback.** `setFooter`, `setWidget`, and `custom_overlay_*` remain intact in `rpc-mode.ts` and in migrated extensions whenever `ctx.ui.uiCapabilities?.semantic` is absent or false. `interactive-mode.ts` is untouched.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| Terminal TTY output | `tea.Program` (`ultraviolet` diff) | Only the Go process writes ANSI output to stdout. |
| Scrollback line buffer | `viewport.State` in `App` | Updated via `MutationAppendLines` / `MutationUpdateTail` / `MutationSetLines`; never cleared with `\x1b[3J`. |
| Semantic surface state | Extension via `ctx.ui.setSemanticSurface` | Keyed by `surfaceKey`; passing `node: undefined` clears the surface. |
| Active color palette | `App` on `tea.BackgroundColorMsg` | Adapts both `cmd/pi-native-tui` and `internal/semantic` between dark and light palettes. |

---

## How it works

### Hybrid `bubbletea/v2` compositor and terminal capabilities

`cmd/pi-native-tui` initializes `tea.NewProgram` inside `App.Run()`, delegating terminal raw mode, input parsing, synchronized output, colon-delimited 24-bit SGR, styled underlines, OSC-8 hyperlinks, Kitty keyboard events, OSC-52 clipboard writes (`tea.SetClipboard`), bracketed paste (`tea.PasteMsg`), and terminal background detection (`tea.BackgroundColorMsg`) to `bubbletea/v2` (`ultraviolet`).

`internal/grid` remains in the tree untouched as the Proto 1 fallback, and `internal/viewport` continues to manage scrollback and pinned chrome height independently of `tea.Program`.

### Calm 24-bit Markdown, diffs, and tool cards

`internal/markdown` parses GitHub-Flavored Markdown with `goldmark` and highlights fenced code blocks with `chroma/v2` (`github-dark` style, `terminal16m` formatter) in a restraint-first 24-bit palette:

- **Backtick-free streaming code blocks:** `TrimPartialClosingFence` strips trailing incomplete closing fence lines while `streaming` is true, and code blocks render as full-width shaded surfaces with a left accent bar (`▎`) and a muted language/streaming header from the first streamed line.
- **Structured transcript elements:** Headings, nested lists, italic blockquotes, box-drawn GFM tables, inline code spans, and OSC-8 clickable `file://` links.
- **Diffs and tool cards:** Unified diffs use distinct subtle add/delete background and foreground tints; tool executions render as `▸`/`▾` collapsible `ToolCard` entries. Exact hex palette values live in [Current values](#current-values).

### Daily-driver interactive UX

- **Multi-line editor and completion:** `editor.go` and `autocomplete.go` provide soft wrapping, word navigation, prompt history, and `/` slash-command plus `@` file-path autocomplete.
- **Filterable pickers:** `picker.go` implements `bubbles/v2/list` fuzzy pickers for `/model`, `/settings`, and `/resume`, backed by RPC helpers (`get_available_models`, session listing, and `SetModel`).
- **Scrollback and selection:** Mouse-wheel scrolling, scrollbar chrome, and drag text selection with OSC-52 copy-on-select (`tea.SetClipboard`).

### Semantic extension protocol over Pi RPC

1. **Capability handshake:** `pi-native-tui` advertises `capabilities: { components: true, overlays: true, semantic: true }` on startup `viewport_resize`, exposed to extensions as `ctx.ui.uiCapabilities?.semantic`.
2. **Surface updates:** Extensions call `ctx.ui.setSemanticSurface(surfaceKey, slot, node)` (or pass `undefined` to clear), emitting an `extension_ui_request` frame with `method: "setSemanticSurface"`.
3. **User interaction:** `internal/semantic` renders eight composable `SemanticNode` primitives (`metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, `actions`) with `lipgloss/v2` and records `HitTarget` screen bounds. User clicks or row/tree interactions emit `semantic_action` (`RpcFrontendEvent`) back to `rpc-mode.ts`, which dispatches to handlers registered via `ctx.ui.onSemanticAction()`.
4. **Core Pi footprint and migrated extensions:** `forks/pi` defines the optional methods on `ExtensionUIContext`, `noOpUIContext` stubs in `runner.ts`, and RPC framing in `rpc-types.ts` and `rpc-mode.ts`. In v1, `extensions/footer.ts` (`metricsBar`), `forks/pi-subagents/src/tui/fleet-status.ts` (`tree` + `actions`), and `forks/pi-manage-todo-list/src/ui/todo-widget.ts` (`list`) emit semantic nodes when `uiCapabilities.semantic` is true and fall back to ANSI lines otherwise.

---

## Edge cases and failure modes

- **Non-semantic RPC hosts or unported extensions:** When `uiCapabilities.semantic` is false or absent, migrated extensions fall back to `ctx.ui.setFooter()` / `ctx.ui.setWidget()` ANSI lines; `pi-native-tui` renders declarative ANSI widgets as before.
- **Unclosed streaming code fences:** `TrimPartialClosingFence` only trims trailing lines composed strictly of fewer fence characters than the opening fence, preventing premature closure or flicker without altering valid code lines.
- **Light vs. dark terminals:** `tea.BackgroundColorMsg` updates `IsDark` in both `App` and `internal/semantic` palette selection so contrast stays legible on light and dark terminals.
- **Backend stalls:** Outbound `sendCh` writes are non-blocking so a paused Node.js RPC process cannot stall the `tea.Program` event loop.

## What this does not cover

- **Mermaid diagram rendering:** Kitty Graphics Protocol (`U=1`) placeholders and Unicode box-drawing Mermaid rendering remain deferred post-v1; Mermaid blocks render as fallback text.
- **Default CLI launch mode:** Pure-TS `InteractiveMode` remains the default `pi` launch path.
- **In-process semantic rendering:** `interactive-mode.ts` is not modified for semantic surfaces.

---

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-NT1 | Adopt Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` widgets + `lipgloss/v2` + `goldmark` + `chroma/v2` vendored with `-mod=vendor`), keeping `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, and `internal/semantic` decoupled from `tea.Program` so Proto 1 (`internal/grid`) remains a clean fallback. |
| OQ-NT2 | Ship the full calm 24-bit surface renderer (backtick-free shaded code blocks, Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, OSC-8 links, `/model`/`/settings`/`/resume` pickers, selection/copy-on-select) with Mermaid deferred post-v1. |
| OQ-NT3 | Add the minimal `setSemanticSurface` / `semantic_action` RPC hook (with ANSI-line fallback) in core Pi and migrate `extensions/footer.ts` (`metricsBar`), `pi-subagents` fleet status (`tree` + `actions`), and `pi-manage-todo-list` (`list`) in v1. |

## Current values

Verified at `ed5add940`. The prose above explains what each of these is for; this table is the only place the exact values are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Vendored Go dependencies | 23 modules under `vendor/` (`-mod=vendor`) | `yolo-packs/pi-native-tui/src/go.mod` |
| Chroma style & formatter | `github-dark`, `terminal16m` | `yolo-packs/pi-native-tui/src/internal/markdown/codeblock.go` |
| Code surface & header bg | `#161B22` / `#1E2530` | `bgCodeSurface`, `bgCodeHeader` in `internal/markdown/palette.go` |
| Tool card & inline code bg | `#141922` / `#1E293B` | `bgToolCard`, `bgInlineCode` in `internal/markdown/palette.go` |
| Diff add / delete bg | `#12261E` / `#2A1519` | `bgDiffAdd`, `bgDiffDel` in `internal/markdown/palette.go` |
| Semantic dark / light surface bg | `#161B22` / `#F6F8FA` | `getPalette` in `yolo-packs/pi-native-tui/src/internal/semantic/render.go` |
| Semantic node kinds | `metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, `actions` | `SemanticNode.Kind` in `internal/rpc/types.go` and `internal/semantic/render.go` |
