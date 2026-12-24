---
title: "Native TUI daily driver — Bubble Tea v2 compositor, 24-bit typography, Pi themes, main-session interaction, and semantic extension protocol"
status: accepted
stage: CURRENT
verified: 2026-12-23
verified_commit: 1ce86ef81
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
tags: [pi, tui, native-tui, rpc, markdown, extensions, themes, keybindings, mouse, reference]
summary: "As-built reference for pi-native-tui's Proto 3 Bubble Tea v2 compositor, O(1) internal/viewport, calm 24-bit streaming typography, three-mode activity presentation keybindings, Pi JSON themes and /theme picker, MouseModeAllMotion hover/click-to-toggle on activity rows, and the semantic extension RPC protocol with automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI daily driver — Bubble Tea v2 compositor, 24-bit typography, Pi themes, main-session interaction, and semantic extension protocol

**Status:** Verified 2026-12-23 against `1ce86ef81`.

`pi-native-tui` is an out-of-process Go terminal frontend for Pi that pairs a `bubbletea/v2` (`tea.Program` + `ultraviolet`) terminal loop with a custom O(1) scrollback viewport, calm 24-bit streaming Markdown/diff/tool-card rendering, Pi-core activity presentation keybindings and mouse hover/click-to-toggle, standard Pi JSON themes with a `/theme` picker, interactive pickers and completion, and an intent-based semantic extension protocol over `--mode rpc`. Pre-rendered ANSI lines (`setFooter`, `setWidget`, `custom_overlay_*`) remain intact as the automatic fallback for unported extensions and non-semantic RPC hosts.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Go `tea.Program` shell, activity keys, mouse hover/click, pickers, editor, themes | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) | `App`, `AppConfig`, `NewApp`, `Editor`, `ThemePalette`, `DefaultPalette`, `pickerOverlay` |
| Embedded built-in Pi themes | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/) | `dark.json`, `light.json` |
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

**Reads with:** [the interactive frame-budget reference](interactive-frame-budget.md), [the scroll-stability reference](scroll-stability.md), [the status bar reference](status-bar.md), [the UI Storybook reference](ui-storybook.md), [the unified semantic UI protocol reference](unified-semantic-ui-protocol.md), and [native TUI daily-driver research](../research/native-tui-ux-and-protocol.md).

---

## Terms

- **Proto 3** *(coined here)* — the hybrid Go compositor architecture that runs `charm.land/bubbletea/v2` (`tea.Program` + `ultraviolet` renderer), `charm.land/bubbles/v2`, and `charm.land/lipgloss/v2` alongside Pi's own O(1) `internal/viewport` and `internal/rpc` packages, rather than using `bubbles/v2/viewport`.
- **Partial closing fence** — an incomplete trailing backtick or tilde line (such as `` ` `` or `` `` ``) emitted mid-stream before a fenced code block finishes closing. Not a complete closing fence; trimmed during streaming so code blocks render without flickering.
- **Activity presentation mode** — the three-state transcript expansion enum (`activityHeadTail`, `activityInspect`, `activityFull`) mirroring Pi core's routine-tool transcript presentation (`forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts`).
- **Theme appearance pair** — Pi's `"<light>/<dark>"` value for `"theme"` in `<agentDir>/settings.json` (for example `"light/dark-readable"`), where the frontend selects the left half for light terminal backgrounds and the right half for dark terminal backgrounds without mutating the stored setting.
- **Semantic surface** — a structured UI payload emitted via `setSemanticSurface` into a named slot (`footer`, `header`, `aboveEditor`, `belowEditor`, or `overlay`) so a capable RPC frontend can lay out and style the component natively. Not pre-formatted ANSI text.
- **Semantic action** — an inbound `semantic_action` event sent from the frontend to Pi RPC when the user clicks, toggles, or triggers an action on a semantic node.

## Invariants and one-writer rules

1. **O(1) streaming and stationary scrollback.** `cmd/pi-native-tui` uses `internal/viewport` rather than `bubbles/v2/viewport` (whose `SetContentLines` scans every line and resets `YOffset` on transient shrinks). Appending or updating the streaming tail, or toggling activity modes via `toggleAllActivityLocked`, preserves `!FollowEnd` scroll anchoring and never emits `\x1b[3J`.
2. **Single-writer terminal loop.** `tea.Program` owns stdin/stdout and flushes screen updates through `ultraviolet`'s synchronized diff. Node.js RPC writes exclusively NDJSON frames over its pipe.
3. **Offline vendored builds.** All Go dependencies are committed under `yolo-packs/pi-native-tui/src/vendor/` and built with `-mod=vendor` so builds and tests succeed without network access.
4. **Proto 1 decoupling preserved.** `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, and `internal/semantic` have no dependency on `tea.Program`, keeping the `internal/grid` compositor intact as a fallback.
5. **Automatic ANSI-line fallback.** `setFooter`, `setWidget`, and `custom_overlay_*` remain intact in `rpc-mode.ts` and in migrated extensions whenever `ctx.ui.uiCapabilities?.semantic` is absent or false.
6. **Layout-neutral hover and preserved drag-to-select.** Hover highlighting pads `HoverBg` (`selectedBg`) to the viewport line width without altering row count or scroll offset, yields to active text selection, and never intercepts drags (`selStart != selEnd`) or `Alt+M` (`tea.MouseModeNone`).
7. **Non-destructive theme persistence.** Saving `"theme"` via `/theme` writes atomically (`<path>.tmp` + `os.Rename`), preserves every unrelated key in `<agentDir>/settings.json`, and refuses to overwrite malformed JSON or non-object JSON values (arrays or non-null primitives); empty/whitespace-only files and JSON `null` are exceptions that initialize to `{}` and are rewritten with `"theme"`.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| Terminal TTY output | `tea.Program` (`ultraviolet` diff) | Only the Go process writes ANSI output to stdout. |
| Scrollback line buffer | `viewport.State` in `App` | Updated via `MutationAppendLines` / `MutationUpdateTail` / `MutationSetLines`; never cleared with `\x1b[3J`. |
| `App.activityMode`, `activityGroup.{expanded,inspect}`, `toolCardEntry.expanded` | `App` under `a.mu` on Bubble Tea's `Update` loop | Serialized by `a.mu`; global activity keybindings deterministically clear local per-group and per-card click overrides. |
| `App.themeSetting` | `NewApp` (startup `readThemeSetting`) and `handlePickerKey` (`/theme` confirmation under `a.mu`) | Assigned only on startup and explicit `/theme` selection; `tea.BackgroundColorMsg` never modifies `App.themeSetting`. |
| `App.palette` (and `editor`/`picker` dark mode) | `App.applyThemeLocked` under `a.mu` | Reads stored `App.themeSetting` and resolves the active appearance on startup, on `tea.BackgroundColorMsg` (reapplying the stored setting for the new background), and on `/theme` confirmation. |
| `<agentDir>/settings.json` `"theme"` key | `writeThemeSetting` called from `handlePickerKey` after releasing `a.mu` | Atomic `<path>.tmp` + `os.Rename`; preserves all unrelated keys; refuses malformed JSON or non-object values (arrays, non-null primitives), except empty/whitespace-only files and JSON `null`, which unmarshal to a nil map and are initialized to `{}` before writing. |
| `App.hoverActive`, `App.hoverLine` | `App` under `a.mu` (`updateHoverLocked`, drag start, `Alt+M`) | Ephemeral UI state; never mutates `viewport.State` or emits RPC frames. |
| Semantic surface state | Extension via `ctx.ui.setSemanticSurface` | Keyed by `surfaceKey`; passing `node: undefined` clears the surface. |

---

## How it works

### Hybrid `bubbletea/v2` compositor and terminal capabilities

`cmd/pi-native-tui` initializes `tea.NewProgram` inside `App.Run()`, delegating terminal raw mode, input parsing, synchronized output, colon-delimited 24-bit SGR, styled underlines, OSC-8 hyperlinks, Kitty keyboard events, OSC-52 clipboard writes (`tea.SetClipboard`), bracketed paste (`tea.PasteMsg`), and terminal background detection (`tea.BackgroundColorMsg`) to `bubbletea/v2` (`ultraviolet`).

`internal/grid` remains in the tree untouched as the Proto 1 fallback, and `internal/viewport` continues to manage scrollback and pinned chrome height independently of `tea.Program`.

### Calm 24-bit Markdown, diffs, and tool cards

`internal/markdown` parses GitHub-Flavored Markdown with `goldmark` and highlights fenced code blocks with `chroma/v2` (`github-dark` on dark terminals, `github` on light terminals, `terminal16m` formatter) in a restraint-first 24-bit palette:

- **Backtick-free streaming code blocks:** `TrimPartialClosingFence` strips trailing incomplete closing fence lines while `streaming` is true, and code blocks render on the terminal-native background with a left accent bar (`▎`) and a muted language/streaming header from the first streamed line.
- **Structured transcript elements:** Headings, nested lists, italic blockquotes, box-drawn GFM tables, inline code spans, and OSC-8 clickable `file://` links.
- **Diffs and tool cards:** Unified diffs use distinct subtle add/delete background and foreground tints; tool executions render as `▸`/`▾` collapsible `ToolCard` entries. Exact palette values live in [Current values](#current-values).

### Three-mode activity presentation and Pi-core keybindings

`App` tracks transcript activity density via a three-mode `activityPresentation` enum (`activityHeadTail`, `activityInspect`, `activityFull`) in `app.go`:

- **`activityHeadTail` (default):** Each activity group shows its first two and last two card rows (Pi's `head-tail` resting view, `activityHeadRows`/`activityTailRows`), with a `… N more · <breakdown>` line between them when at least two cards are hidden. Groups of up to five cards show every row. Tool detail bodies and semantic transcript items stay closed unless a card row is clicked.
- **`activityInspect`:** Each group draws a `[collapse]` summary header (`<time> [collapse] · N calls · ...`) above one 1-line header row per card (`groupListLocked`), with tool detail bodies closed unless overridden per card (`entry.expanded`). Semantic transcript items remain collapsed.
- **`activityFull`:** Every group draws its `[collapse]` header, and every activity row and tool detail body expands; `semantic.RenderTranscriptItem` renders semantic transcript entries expanded.

Activity row categories follow Pi: bash tool calls use category `shell` with a `$ <command>` description, and file tools read `read <path>[:start-end]`, `write <path>`, or `edit <path>`. Category, clock, and count colors come from the active theme's accent and muted tokens (`markdown.Tones`). An expanded thinking card draws its body as italic `thinkingText` markdown (`markdown.ThinkingLines`) with no gutter bar.

Keybindings in `App.handleEditorKey` mirror Pi core (`forks/pi/packages/coding-agent/src/core/keybindings.ts`):

| Key | Pi core action | Behavior |
| :--- | :--- | :--- |
| `Ctrl+I`, `Alt+I` | `app.tools.inspect` | Toggles `activityInspect` ↔ `activityHeadTail` (entering `activityInspect` from `activityHeadTail` or `activityFull`) and clears per-group/per-card overrides. |
| `Ctrl+O` | `app.tools.expand` | Toggles `activityFull` ↔ `activityHeadTail` (entering `activityFull` from `activityHeadTail` or `activityInspect`) and clears per-group/per-card overrides. |
| `Ctrl+Shift+I`, `Alt+Shift+I` | `app.tools.collapseAll` | Forces `activityHeadTail` and clears all per-group (`expanded`, `inspect`, `collapsed`) and per-card (`expanded`) overrides. |
| `Ctrl+Shift+O` | `app.tools.expandAll` | Forces `activityFull` and clears all per-group and per-card overrides. |
| `Ctrl+L` | `app.model.select` | Sets `"Loading models..."` notice and opens the `/model` selector overlay (`loadPickerCmd(pickerModel)`). |

On every global transition, `toggleAllActivityLocked` snapshots `vp.ScrollTop` and `vp.FollowEnd`, rebuilds sorted `transcriptBlocksLocked()` (activity groups and semantic entries), shifts `streamingStart` when streaming follows rebuilt blocks, applies `viewport.MutationSetLines`, and restores the anchored scroll offset via `vp.ScrollTo(newTop, vh, true)` whenever `!wasFollow`.

### Standard Pi JSON themes and `/theme` picker

`theme.go`, `picker.go`, `autocomplete.go`, and `app.go` implement Pi's JSON theme format (`forks/pi/packages/coding-agent/src/modes/interactive/theme/`):

- **Discovery and precedence:** `resolveAgentDir` checks `AppConfig.AgentDir`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`. Embedded built-ins (`themes/dark.json`, `themes/light.json`, with Pi core's okhsl values pre-resolved to `#RRGGBB`) ship inside the binary via `//go:embed`; user files at `<agentDir>/themes/<name>.json` override built-ins of the same name. `validThemeName` rejects empty names, `.`, `..`, and path separators (`/` or `\`).
- **Value resolution and per-token fallback:** `resolveThemeValue` resolves `#RGB`/`#RRGGBB` hex strings (normalized to uppercase `#RRGGBB`), xterm 256-color indices (`0..255` via `xterm256Hex`), and `vars` references up to depth 8. `paletteFromTheme` starts from `DefaultPalette(isDark)` and maps `accent` → `AccentFg`, `borderMuted` → `BorderFg`, `muted` → `MutedFg` & `SpinnerFg`, `text` → `NotifyFg` & `SelectionFg`, `selectedBg` → `SelectionBg` & `HoverBg`, `scrollbarTrack` → `ScrollbarTrack`, `scrollbarThumb` → `ScrollbarThumb`, `userMessageBg` → `UserMessageBg`, `toolPendingBg` → `ToolPendingBg`, `toolSuccessBg` → `ToolSuccessBg`, and `toolErrorBg` → `ToolErrorBg`. Unresolvable or omitted tokens keep their `DefaultPalette(isDark)` values.
- **Startup and appearance pairs:** `NewApp` reads `"theme"` from `<agentDir>/settings.json` into `App.themeSetting` and applies dark appearance until `tea.BackgroundColorMsg` arrives. Both single names (`"dark-readable"`) and `"light/dark"` pairs (`parseThemePair` splits on the first `/`, requiring both halves non-empty) are supported; `tea.BackgroundColorMsg` calls `applyThemeLocked(m.IsDark())` to select the matching half without mutating `App.themeSetting`.
- **`/theme` picker and persistence:** `/theme` is registered in `builtinSlashCommands()` alongside `/model`, `/settings`, and `/resume`. Selecting `/theme` opens a `pickerTheme` overlay (`"Select Theme"`) listing built-ins (`"built-in"` or `"custom (overrides built-in)"`), sorted custom user themes (`"custom"`), and the active `"light/dark"` pair (`"light/dark pair"`) when set, marking the active entry with `" · current"`. Confirming an item updates `App.themeSetting`, applies the palette immediately, and calls `writeThemeSetting` to update only `"theme"` atomically via `<path>.tmp` + `os.Rename`.

### Daily-driver interactive UX, mouse hover, and click-to-toggle

- **Multi-line editor and completion:** `editor.go` and `autocomplete.go` provide soft wrapping, word navigation, prompt history, and `/` slash-command plus `@` file-path autocomplete.
- **Filterable modal pickers:** `picker.go` implements a Pi-style type-to-search, vertically scrolling `pickerOverlay` for `/model`, `/settings`, `/theme`, and `/resume`, backed by RPC helpers (`get_available_models`, session listing, `SetModel`) and local theme discovery.
- **Full-motion hover tracking:** When mouse capture is enabled (`!mouseDisabled`), `App.View()` requests `tea.MouseModeAllMotion`; `Alt+M` toggles `tea.MouseModeNone` ↔ `tea.MouseModeAllMotion` and clears `hoverActive`. On `tea.MouseMotionMsg` while `!a.selecting`, `updateHoverLocked` maps screen Y into `docLine = vp.ScrollTop + (m.Y - topY)` and highlights rows accepted by `hoverableLocked`:
  - the `[collapse]` header and the `… N more` line of an `activityGroup` (`g.collapseLine`, `g.moreLine`),
  - individual tool/thinking card header rows (`g.startLine + entry.headerLine == docLine`), and
  - `semanticEntry` transcript rows (hover feedback only; not click-activated).
  `highlightLineHover` applies the active theme's `HoverBg` (`selectedBg`), re-injects it after embedded `\x1b[0m` resets, and pads trailing spaces to the viewport line width while yielding to active text selection.
- **Click-to-toggle vs. drag-to-select:** On `tea.MouseReleaseMsg` inside the viewport, drags (`selStart != selEnd`) run `extractSelectedText` and emit `tea.SetClipboard` (OSC-52 copy) without toggling rows. Stationary left-clicks (`selStart == selEnd`) clear `hasSelection` and invoke `activateRowLocked(selStart.Line)`, which handles activity-group rows only: clicking the `[collapse]` header sets `g.collapsed` so the group returns to its head-tail rows (leaving global `activityMode` unchanged), clicking the `… N more` line sets `g.inspect = true` to open the group's list view, clicking a card header toggles `entry.expanded` for that card, and clicking a `semanticEntry` row, detail body line, or plain transcript line returns `false` (no-op). Returning every group to head-tail uses `Ctrl+I` / `Ctrl+Shift+I`.

### Semantic extension protocol over Pi RPC

1. **Capability handshake:** `pi-native-tui` advertises `capabilities: { components: true, overlays: true, semantic: true }` on startup `viewport_resize`, exposed to extensions as `ctx.ui.uiCapabilities?.semantic`.
2. **Surface updates:** Extensions call `ctx.ui.setSemanticSurface(surfaceKey, slot, node)` (or pass `undefined` to clear), emitting an `extension_ui_request` frame with `method: "setSemanticSurface"`.
3. **User interaction:** `internal/semantic` renders 12 composable `SemanticNode` primitives (`metricsBar`, `tree`, `list`, `picker`, `table`, `diff`, `panel`, `actions`, `text`, `log`, `form`, `input`) with `lipgloss/v2` and records `HitTarget` screen bounds. User clicks or row/tree interactions emit `semantic_action` (`RpcFrontendEvent`) back to `rpc-mode.ts`, which dispatches to handlers registered via `ctx.ui.onSemanticAction()`.
4. **Core Pi footprint and migrated extensions:** `forks/pi` defines the optional methods on `ExtensionUIContext`, `noOpUIContext` stubs in `runner.ts`, and RPC framing in `rpc-types.ts` and `rpc-mode.ts`. Consolidated extensions (`extensions/footer.ts`, `pi-subagents`, `pi-manage-todo-list`, and Tier 2 surfaces documented in [the unified semantic UI protocol reference](unified-semantic-ui-protocol.md)) emit semantic nodes when `uiCapabilities.semantic` is true and fall back to ANSI lines otherwise.

---

## Edge cases and failure modes

- **Non-semantic RPC hosts or unported extensions:** When `uiCapabilities.semantic` is false or absent, migrated extensions fall back to `ctx.ui.setFooter()` / `ctx.ui.setWidget()` ANSI lines; `pi-native-tui` renders declarative ANSI widgets as before.
- **Unclosed streaming code fences:** `TrimPartialClosingFence` only trims trailing lines composed strictly of fewer fence characters than the opening fence, preventing premature closure or flicker without altering valid code lines.
- **Missing, malformed, cyclic, or path-escaping themes:** `validThemeName` rejects path traversal (`../escape`), `resolveThemeValue` caps `vars` recursion at depth 8 and rejects invalid hex or out-of-range (`<0` or `>255`) xterm indices, and missing or unparseable theme files fall back per token or wholly to `DefaultPalette(isDark)` without blocking startup.
- **Corrupt or non-object `settings.json` on `/theme` save:** `writeThemeSetting` refuses to overwrite a file that fails to unmarshal into `map[string]json.RawMessage` (syntax errors, arrays, or non-null primitives); the selected theme still applies live in-session, `notifyText` displays `"Theme applied but not saved: <err>"`, and `theme_persist_error` is logged. **Exception:** an empty/whitespace-only file or a file containing the valid JSON value `null` unmarshals without error into a `nil` map, which `writeThemeSetting` replaces with an empty object (`{}`) and rewrites with `"theme"`.
- **Light vs. dark terminals:** `tea.BackgroundColorMsg` calls `applyThemeLocked(m.IsDark())` to reapply the stored `App.themeSetting` (selecting the matching `"light/dark"` pair half) and updates `IsDark` in `App`, `Editor`, `pickerOverlay`, and `internal/semantic`.
- **Hover gating and hover-only rows:** `updateHoverLocked` clears `hoverActive` when mouse capture is disabled (`Alt+M`), while dragging, when any picker/overlay/dialog is open, when the viewport is empty, or when the pointer leaves the viewport. Clicking a `semanticEntry` row, expanded tool-detail body line, or plain transcript line returns `false` from `activateRowLocked` with no state change.
- **Empty transcript on activity toggle:** `toggleAllActivityLocked` updates `activityMode` and returns cleanly when there are no transcript blocks.
- **Backend stalls:** Outbound `sendCh` writes are non-blocking so a paused Node.js RPC process cannot stall the `tea.Program` event loop.

## What this does not cover

- **Mermaid diagram rendering:** Kitty Graphics Protocol (`U=1`) placeholders and Unicode box-drawing Mermaid rendering remain deferred post-v1; Mermaid blocks render as fallback text.
- **Runtime okhsl parsing in Go themes:** Built-in `themes/dark.json` and `themes/light.json` ship with Pi core's okhsl colors pre-resolved to `#RRGGBB`; user themes use `#RGB`/`#RRGGBB` hex, xterm 256-color indices, and `vars` references.
- **Per-row click expansion on `semanticEntry` rows:** Semantic custom-message transcript rows highlight on hover and expand/collapse via global `Ctrl+O` (`activityFull`); per-entry click state on `semanticEntry` is not implemented.
- **Default CLI launch mode:** Pure-TS `InteractiveMode` remains the default `pi` launch path.

---

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-NT1 | Adopt Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` widgets + `lipgloss/v2` + `goldmark` + `chroma/v2` vendored with `-mod=vendor`), keeping `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, and `internal/semantic` decoupled from `tea.Program` so Proto 1 (`internal/grid`) remains a clean fallback. |
| OQ-NT2 | Ship the full calm 24-bit surface renderer (backtick-free code blocks, Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, OSC-8 links, `/model`/`/settings`/`/theme`/`/resume` pickers, selection/copy-on-select) with Mermaid deferred post-v1. |
| OQ-NT3 | Add the minimal `setSemanticSurface` / `semantic_action` RPC hook (with ANSI-line fallback) in core Pi and migrate `extensions/footer.ts` (`metricsBar`), `pi-subagents` fleet status (`tree` + `actions`), and `pi-manage-todo-list` (`list`) in v1. |
| D1 | Replace binary `activityExpanded` with a 3-mode `activityPresentation` (`summary`, `inspect`, `full`) and map `Ctrl+I`/`Alt+I`, `Ctrl+O`, `Ctrl+Shift+I`/`Alt+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L` to Pi core actions while preserving `!FollowEnd` scroll anchoring *(designer/operator decision)*. |
| D2 | Embed pre-resolved hex copies of Pi core `dark.json` / `light.json` and load `<agentDir>/themes/*.json` with depth-8 `vars` indirection, hex/256-color resolution, path-traversal rejection, and per-token fallback to `DefaultPalette(isDark)` *(designer/operator decision)*. |
| D3 | Support Pi's `"light/dark"` pair syntax in `<agentDir>/settings.json` on startup and `tea.BackgroundColorMsg` (reapplying stored `App.themeSetting` without modifying it), and persist `/theme` choices via atomic rename preserving unrelated keys and refusing malformed or non-object JSON except empty files and JSON `null` (initialized as `{}`) *(designer/operator decision)*. |
| D4 | Use `tea.MouseModeAllMotion` when mouse capture is enabled (keeping `Alt+M` → `tea.MouseModeNone`), highlight hoverable summary, card-header, and `semanticEntry` rows with full-width `HoverBg` (`selectedBg`) behind selection precedence, and scope click-without-drag (`selStart == selEnd`) activation to activity-group summaries and card headers while keeping `semanticEntry` hover-only and drag-to-select copy intact *(designer/operator decision)*. |

## Current values

Verified at `1ce86ef81`. The prose above explains what each of these is for; this table is the only place the exact values are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Vendored Go dependencies | 23 modules under `vendor/` (`-mod=vendor`) | `yolo-packs/pi-native-tui/src/go.mod` |
| Chroma styles & formatter | `github-dark` (dark), `github` (light), `terminal16m` | `yolo-packs/pi-native-tui/src/internal/markdown/codeblock.go` |
| Code / tool-card / inline-code bg | Terminal-native (`""`) | `bgCodeSurface`, `bgCodeHeader`, `bgToolCard`, `bgInlineCode` in `internal/markdown/palette.go` |
| Diff add / delete bg (dark) | `#12261E` / `#2A1519` | `bgDiffAdd`, `bgDiffDel` in `internal/markdown/palette.go` |
| Default dark / light `HoverBg` | `#1C2430` / `#DDF4FF` (overridden by theme `selectedBg`) | `DefaultPalette` & `paletteFromTheme` in `cmd/pi-native-tui/theme.go` |
| Theme `vars` max recursion depth | `8` | `resolveThemeValue` in `cmd/pi-native-tui/theme.go` |
| Built-in embedded themes | `dark`, `light` | `builtinThemeNames` & `themes/{dark,light}.json` in `cmd/pi-native-tui/theme.go` |
| Mouse capture mode (enabled / `Alt+M` off) | `tea.MouseModeAllMotion` / `tea.MouseModeNone` | `App.View` in `cmd/pi-native-tui/app.go` |
| Semantic dark / light surface bg | `#161B22` / `#F6F8FA` | `getPalette` in `yolo-packs/pi-native-tui/src/internal/semantic/render.go` |
| Semantic node kinds | `metricsBar`, `tree`, `list`, `picker`, `table`, `diff`, `panel`, `actions`, `text`, `log`, `form`, `input` | `SemanticNode.Kind` in `internal/rpc/types.go` and `internal/semantic/render.go` |
