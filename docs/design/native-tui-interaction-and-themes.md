---
title: "Main-session interaction and Pi themes in pi-native-tui without altering transcript layout"
status: accepted
stage: BUILT
stage-since: 2026-12-23
next: "Graduate this settled design into docs/reference/native-tui-daily-driver.md via system-doc"
tags: [pi, tui, native-tui, keybindings, themes, mouse]
summary: "Pi-core three-mode activity presentation keybindings, standard Pi JSON theme loading with /theme picker persistence, and MouseModeAllMotion hover/click-to-toggle on activity rows in pi-native-tui."
vantage:
  status-chip: true
---

# Main-session interaction and Pi themes in pi-native-tui without altering transcript layout

**Status:** 2026-12-23 (`85391ea`). MEASURED: 16 focused Go unit tests pass in 0.058s (`go test -mod=vendor ./cmd/pi-native-tui`) and `npm run storybook:check` passes across 48 frame pairs (12 identical, 36 accepted, 0 unexpected).

> **In short.** `pi-native-tui` closes main-session keybinding, theme, and activity-row mouse parity gaps with Pi core by adding a three-mode activity state machine, Pi-format JSON theme resolution with a `/theme` picker, and full-motion hover highlights plus click-to-toggle on activity-group summaries and tool/thinking card headers — without changing transcript geometry, markdown/tool-card layout, or drag-to-select clipboard copy.

**Why it matters.** Prior to these changes, `pi-native-tui` exposed only a binary `Ctrl+O` activity toggle, rendered a single hardcoded dark/light palette that ignored `~/.pi/agent/themes/*.json` and `settings.json`, and captured mouse motion only while dragging, leaving activity rows inert to hover and coarse to click.

**The shape.** Three isolated mechanisms inside [`cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/): an `activityPresentation` state machine in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go), a Pi-compatible JSON theme loader and `/theme` overlay across [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) and [`picker.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go), and `MouseModeAllMotion` hover tracking plus click-without-drag activity-row activation in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go).

**Cost.** Switching active mouse capture from `MouseModeCellMotion` to `MouseModeAllMotion` processes pointer-motion events whenever mouse capture is enabled; hover updates short-circuit when dragging, when a modal is open, or when `Alt+M` disables mouse capture.

**Start at [Activity presentation state machine](#activity-presentation-state-machine)** — the three-mode model that both keyboard shortcuts and mouse click-to-toggle operate on.

**Needs your ruling:** None.

**Reads with:** [native TUI daily driver reference](../reference/native-tui-daily-driver.md) (graduation target), [scroll stability reference](../reference/scroll-stability.md) (viewport anchoring invariants), and [UI Storybook reference](../reference/ui-storybook.md) (visual parity gate).

---

## Goals and non-goals

### Goals

- Match Pi core's main-session activity presentation keybindings (`Ctrl+I` / `Alt+I`, `Ctrl+O`, `Ctrl+Shift+I` / `Alt+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L`) as defined in [`keybindings.ts`](../../forks/pi/packages/coding-agent/src/core/keybindings.ts) and [`routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts).
- Honor Pi core's standard JSON theme format ([`theme/`](../../forks/pi/packages/coding-agent/src/modes/interactive/theme/)), `<agentDir>/themes/*.json` custom themes, `<agentDir>/settings.json` single and `"light/dark"` pair values, and an interactive `/theme` picker with non-destructive persistence.
- Match Pi core's activity-row hover highlight and click-to-toggle interaction ([`activity-row.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts)) on collapsed activity-group summaries and tool/thinking card headers while preserving drag-to-select clipboard copy and `Alt+M` mouse capture toggling.

### Non-goals

- Redesigning main-session transcript layout, spacing, header/footer geometry, or Markdown/tool-card structure.
- Altering drag-to-select copy (`selStart != selEnd`) or `Alt+M` (`tea.MouseModeNone`) native terminal selection escape.
- Relaxing `npm run storybook:check` or `npm run test:native-tui` gates.
- Supporting arbitrary runtime okhsl evaluation in Go; the embedded built-in [`dark.json`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/dark.json) and [`light.json`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/light.json) pre-resolve Pi core's okhsl values to `#RRGGBB` while keeping identical token names and `vars` indirection.
- Per-row click-to-toggle on semantic custom-message transcript entries (`semanticEntry`): those rows highlight on hover and expand/collapse with global `Ctrl+O` (`activityFull`), while click activation is scoped to activity-group summary rows and tool/thinking card headers.

---

## Activity presentation state machine

`pi-native-tui` replaces its former binary `activityExpanded` flag with a three-mode `activityPresentation` enum in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go):

| Mode | Group rendering | Tool detail bodies | Semantic transcript items |
| :--- | :--- | :--- | :--- |
| `activitySummary` (default) | Multi-card routine groups collapse to one summary row | Closed | Collapsed |
| `activityInspect` | Every activity row renders as a compact 1-line header | Closed (unless overridden per card) | Collapsed |
| `activityFull` | Every activity row renders with its header | Expanded | Expanded |

A group renders per-card header rows (`groupRowsDetailedLocked`) whenever any of five conditions holds: the group contains only a single card, the group is expanded (`isGroupExpandedLocked`), any card in the group errored (`groupHasError`), global mode is `activityInspect`, or the group has a local `inspect` flag from clicking its summary row. Individual cards follow `entry.expanded` when set, otherwise `isGroupExpandedLocked(g)`.

### Keybinding transitions

| Key | Pi core action | State transition |
| :--- | :--- | :--- |
| `Ctrl+I`, `Alt+I` | `app.tools.inspect` | Toggles `activityInspect` ↔ `activitySummary` (entering `activityInspect` from `activitySummary` or `activityFull`); resets per-group and per-card overrides. |
| `Ctrl+O` | `app.tools.expand` | Toggles `activityFull` ↔ `activitySummary` (entering `activityFull` from `activitySummary` or `activityInspect`); resets per-group and per-card overrides. |
| `Ctrl+Shift+I`, `Alt+Shift+I` | `app.tools.collapseAll` | Forces `activitySummary` and clears all per-group (`expanded`, `inspect`) and per-card (`expanded`) overrides. |
| `Ctrl+Shift+O` | `app.tools.expandAll` | Forces `activityFull` and clears all per-group and per-card overrides. |
| `Ctrl+L` | `app.model.select` | Sets `"Loading models..."` status notice and dispatches `loadPickerCmd(pickerModel)` to open the `/model` selector overlay. |

### Scroll-anchor preservation

`toggleAllActivityLocked` separates line recomputation from viewport mutation:

1. Snapshot `oldTop := vp.ScrollTop` and `wasFollow := vp.FollowEnd` before mutating lines.
2. Collect activity groups and semantic entries sorted by ascending `startLine`, reset per-group/per-card overrides, and rebuild the full transcript line slice while updating each block's `startLine` and `lineCount`.
3. When `!wasFollow`, preserve the reader's visual anchor: if `oldTop` fell inside a resized block, clamp its relative offset into the block's new range; if `oldTop` fell below a resized block, accumulate the line-count delta into `newTop`.
4. Shift `streamingStart` when streaming follows rebuilt blocks, apply `viewport.MutationSetLines`, and call `vp.ScrollTo(newTop, vh, true)` when `!wasFollow`.

---

## Standard Pi themes and `/theme` picker

Theme loading and selection live in [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go), [`picker.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go), [`autocomplete.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go), and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go).

### Discovery and resolution

- **Agent directory precedence:** `AppConfig.AgentDir`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`.
- **Built-in and user themes:** Built-in `dark` and `light` JSON files are embedded via `//go:embed` ([`themes/dark.json`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/dark.json), [`themes/light.json`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/light.json)). User themes live at `<agentDir>/themes/<name>.json` and override a built-in of the same name.
- **Name validation:** `validThemeName` rejects empty strings, `.`, `..`, and any name containing `/` or `\` so no setting or filename can escape `<agentDir>/themes/`.
- **Value resolution (`resolveThemeValue`):** Resolves `#RGB` or `#RRGGBB` hex strings (normalized to uppercase `#RRGGBB`), xterm 256-color integer indices `0..255` (16 standard colors, 6×6×6 color cube, 24 grayscale steps), and `vars` references up to recursion depth 8 (breaking cycles cleanly).
- **Per-token fallback (`paletteFromTheme`):** Starts from `DefaultPalette(isDark)` and overwrites only resolvable tokens, mapping `accent` → `AccentFg`, `borderMuted` → `BorderFg`, `muted` → `MutedFg` and `SpinnerFg`, `text` → `NotifyFg` and `SelectionFg`, `selectedBg` → `SelectionBg` and `HoverBg`, `scrollbarTrack` → `ScrollbarTrack`, `scrollbarThumb` → `ScrollbarThumb`, `userMessageBg` → `UserMessageBg`, `toolPendingBg` → `ToolPendingBg`, `toolSuccessBg` → `ToolSuccessBg`, and `toolErrorBg` → `ToolErrorBg`. Unconfigured, missing, malformed, or cyclic tokens keep their `DefaultPalette(isDark)` colors.

### Startup, appearance pairs, and `/theme` persistence

- **Startup and background changes:** `NewApp` reads `"theme"` from `<agentDir>/settings.json` (`readThemeSetting`) into `App.themeSetting` and applies the dark appearance until `tea.BackgroundColorMsg` arrives. Both single theme names (`"dark-readable"`) and Pi's `"light/dark"` pair syntax (`"light/dark-readable"`, split on the first `/` with both halves non-empty) are supported. On `tea.BackgroundColorMsg`, `applyThemeLocked(m.IsDark())` reapplies the stored `App.themeSetting` for the reported terminal background (selecting the matching pair half without altering `App.themeSetting`), updates `App.palette`, and syncs `editor.SetDark` and `picker.SetDark`.
- **`/theme` picker:** `/theme` is registered in `builtinSlashCommands()` alongside `/model`, `/settings`, and `/resume`. Opening `/theme` builds a `pickerTheme` overlay (`"Select Theme"`) listing built-ins (`"built-in"` or `"custom (overrides built-in)"`), sorted custom user themes (`"custom"`), and the active `"light/dark"` pair (`"light/dark pair"`) when set, appending `" · current"` to the active setting.
- **Non-destructive atomic persistence:** Selecting an item closes the picker, assigns `App.themeSetting`, calls `applyThemeLocked(a.palette.IsDark)`, and persists via `writeThemeSetting(agentDir, setting)`. `writeThemeSetting` unmarshals existing `settings.json` into `map[string]json.RawMessage`, updates only `"theme"`, ensures `<agentDir>` exists, and writes via `<path>.tmp` + `os.Rename`. If an existing `settings.json` is not a valid JSON object, the file is left untouched, `"Theme applied but not saved: <err>"` appears in `notifyText`, and `theme_persist_error` is logged.

---

## Mouse hover states and click-to-toggle

Mouse interaction on transcript rows is owned by [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) and never alters transcript row count or scroll offset on hover.

### Capture mode and hover classification

- **Full-motion capture:** When mouse capture is enabled (`!mouseDisabled`), `App.View()` requests `tea.MouseModeAllMotion` so motion events arrive without a button held. `Alt+M` continues toggling `tea.MouseModeNone` ↔ `tea.MouseModeAllMotion` and immediately clears `hoverActive`.
- **Hover gating (`updateHoverLocked`):** Runs on `tea.MouseMotionMsg` only when `!a.selecting`. Clears `hoverActive` immediately if mouse capture is disabled, any modal (`picker`, `overlays`, `dialogs`) is open, the viewport has zero lines, or `m.Y` falls outside `[viewportTopY, viewportTopY+vh)`. Starting a drag (`a.selecting = true`) also clears `hoverActive`.
- **Hoverable rows (`hoverableLocked`):** Maps `m.Y` to `docLine = vp.ScrollTop + (m.Y - topY)` and highlights three row classes:
  - Collapsed `activityGroup` summary rows (`!groupRowsDetailedLocked(g)`).
  - Individual tool/thinking card header rows (`g.startLine + entry.headerLine == docLine`) when a group renders detailed rows.
  - `semanticEntry` transcript rows (`e.startLine <= docLine < e.startLine+e.lineCount`) for visual hover feedback (hover-only; not click-activated).
  Expanded tool-detail body lines and plain transcript lines do not highlight on hover.
- **Hover rendering (`highlightLineHover`):** Selection highlight always takes precedence over hover highlight in `App.View()`. For an unselected hovered row, `highlightLineHover` prepends the active theme's `HoverBg` (`selectedBg`), re-injects it after any embedded `\x1b[0m` reset, and pads trailing spaces to `lineW` so column width and vertical layout remain constant.

### Click-to-toggle versus drag-to-select

On `tea.MouseReleaseMsg` inside the viewport:

- **Drag (`selStart != selEnd`):** Runs the existing plain-text extraction (`extractSelectedText`) and OSC-52 clipboard copy command without toggling any activity row.
- **Click without drag (`selStart == selEnd`):** Clears `hasSelection` and calls `activateRowLocked(selStart.Line)`, which handles activity-group summaries and individual card headers only:
  - Clicking a collapsed `activityGroup` summary row sets `g.inspect = true` and re-renders only that group as 1-line card headers, leaving global `activityMode` unchanged.
  - Clicking a card header row toggles `entry.expanded` and re-renders that group to open or close that card's details.
  - Clicking a `semanticEntry` row, an expanded detail body line, or a plain transcript line returns `false` with no state change. `semanticEntry` carries no per-entry `expanded` override and toggles exclusively with global `activityMode == activityFull` (`Ctrl+O` / `Ctrl+Shift+O` / `Ctrl+Shift+I`).
  - Returning an individually inspected group to a collapsed summary row is done via `Ctrl+I` / `Ctrl+Shift+I` (global mode transition resets `g.inspect` and per-card overrides).

**Parity boundary.** Semantic rows highlighting on hover without per-row click activation does not leave this design's parity goal open (`stage: BUILT`): the click-to-toggle parity goal targets Pi core's activity rows (`activity-row.ts`) — collapsed activity groups and individual tool/thinking card headers — all of which are built and verified. Semantic custom-message entries (`semanticEntry`) are a `pi-native-tui` semantic-protocol transcript surface; adding per-entry click expansion to `semanticEntry` is out of scope here and would be a separate semantic-protocol change if desired later.

---

## Pure-decision / effectful-shell split and one-writer rules

Every state transition separates pure calculation from terminal, viewport, or filesystem side effects:

| Mechanism | Pure decision layer | Effectful shell |
| :--- | :--- | :--- |
| Activity presentation | `activityPresentation` transitions, `groupRowsDetailedLocked`, `cardExpandedLocked`, and scroll-anchor `newTop` math in `toggleAllActivityLocked` | `App.handleEditorKey` dispatching `viewport.MutationSetLines` / `vp.ScrollTo` and `loadPickerCmd(pickerModel)` |
| Pi themes & `/theme` | `validThemeName`, `resolveThemeValue`, `xterm256Hex`, `normalizeHexColor`, `paletteFromTheme`, `parseThemePair`, `themeNameForAppearance`, `buildThemePickerItems` | `readThemeSetting`, `loadThemeByName`, `listUserThemeNames`, `writeThemeSetting` (atomic rename), `App.applyThemeLocked` updating `palette` / `editor` / `picker` |
| Hover & click-to-toggle | `hoverableLocked`, `highlightLineHover`, `normalizeSelection`, `extractSelectedText` | `App.View()` setting `tea.MouseModeAllMotion`, `updateHoverLocked`, `activateRowLocked` invoking `updateActivityGroupLocked`, and OSC-52 `tea.SetClipboard` |

### One-writer rules

| State | Single writer | Concurrency / ordering rule |
| :--- | :--- | :--- |
| `App.activityMode`, `activityGroup.{expanded,inspect}`, `toolCardEntry.expanded` | `App` under `a.mu` on Bubble Tea's `Update` loop | Serialized by `a.mu`; global keybinding resets overwrite local click overrides deterministically. |
| `App.themeSetting` | `NewApp` (startup read via `readThemeSetting`) and `handlePickerKey` (`/theme` confirmation under `a.mu`) | Assigned only on startup and explicit `/theme` selection; `tea.BackgroundColorMsg` never mutates `App.themeSetting`. |
| `App.palette` (and `editor`/`picker` dark mode) | `App.applyThemeLocked` under `a.mu` | Reads the stored `App.themeSetting` and resolves the active appearance on startup (`NewApp`), on `tea.BackgroundColorMsg` (reapplying the stored setting for the new background), and on `/theme` confirmation. |
| `<agentDir>/settings.json` `"theme"` key | `writeThemeSetting` called from `handlePickerKey` after releasing `a.mu` | Atomic `<path>.tmp` + `os.Rename`; preserves all unrelated keys; refuses to overwrite malformed non-object JSON. |
| `App.hoverActive`, `App.hoverLine` | `App` under `a.mu` (`updateHoverLocked`, drag start, `Alt+M`) | Ephemeral UI state; never mutates `viewport.State` or triggers RPC traffic. |

---

## Edge cases, failure modes, and forbidden behavior

- **Empty transcript or zero activity blocks:** `toggleAllActivityLocked` updates `activityMode` and returns without touching `viewport.State`. `updateHoverLocked` leaves `hoverActive = false`.
- **Missing, malformed, or path-escaping theme names:** `validThemeName` rejects path traversal (`../escape`), and missing or unparseable JSON files fall back to `DefaultPalette(isDark)` without crashing or blocking startup.
- **Cyclic or out-of-range theme `vars`:** `resolveThemeValue` caps recursion at depth 8 and rejects xterm indices outside `0..255` or non-hex strings, falling back per token to `DefaultPalette(isDark)`.
- **Corrupt `settings.json` on `/theme` save:** `writeThemeSetting` refuses to overwrite a file that fails to unmarshal as a JSON object; the chosen theme still applies live in-session, an explicit status notice warns the user, and `theme_persist_error` is logged.
- **Clicking hover-only or non-activity rows:** Clicking a `semanticEntry` row, expanded detail body line, or plain transcript line returns `false` from `activateRowLocked` with no state change.
- **Modal precedence and `Alt+M`:** Hover highlighting is suppressed while a picker, overlay, or dialog is open, during active drag selection, and whenever `Alt+M` disables mouse capture (`tea.MouseModeNone`).
- **Forbidden behavior:** Never emit `\x1b[3J`, never reset `!FollowEnd` on activity mode changes, never shift transcript row width or line count on hover, never trigger row toggle on a drag (`selStart != selEnd`), and never strip unrelated keys from `settings.json`.

---

## What done looks like

All criteria are verified on `85391ea` by focused unit suites ([`app_activity_keys_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_activity_keys_test.go), [`theme_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme_test.go), [`app_activity_hover_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_activity_hover_test.go)) and the visual parity gate:

1. `Ctrl+I` / `Alt+I` toggles `summary` ↔ `inspect` (1-line headers, details closed); `Ctrl+O` toggles `summary` ↔ `full` (headers + details expanded); `Ctrl+Shift+I` / `Alt+Shift+I` collapses all and clears overrides; `Ctrl+Shift+O` expands all; `Ctrl+L` opens `/model`; scrolled-up viewport anchoring holds across toggles.
2. Built-in `dark`/`light` themes and `<agentDir>/themes/*.json` load with `vars` indirection and hex/256-color resolution; `"light/dark"` pairs switch live on startup and `tea.BackgroundColorMsg` without mutating `App.themeSetting`; `/theme` lists built-ins, custom themes, and active pair, applies immediately, and persists `"theme"` non-destructively to `settings.json`.
3. `App.View().MouseMode` uses `tea.MouseModeAllMotion` when mouse capture is enabled (`Alt+M` toggles `MouseModeNone`); hovering collapsed summary rows, card headers, or `semanticEntry` rows highlights full width with `HoverBg` (`selectedBg`) without layout shift; left-clicking a collapsed summary row switches its group to `inspect`; left-clicking a card header toggles its detail (`semanticEntry` clicks are an intentional no-op); dragging across an activity row still copies selected text via OSC-52 without toggling.
4. `npm run storybook:check` reports zero unexpected frame diffs across 48 frame pairs (16 fixtures × 80/120/160 cols).

---

## Decision Ledger

All entries below record designer and operator design decisions (not owner rulings; the owner may overturn any row). Zero open questions remain.

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | Replace binary `activityExpanded` with a 3-mode `activityPresentation` (`summary`, `inspect`, `full`) and map `Ctrl+I`/`Alt+I`, `Ctrl+O`, `Ctrl+Shift+I`/`Alt+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L` to Pi core actions while preserving `!FollowEnd` scroll anchoring (designer/operator decision; structural fix). | 2026-12-23 | [Activity presentation state machine](#activity-presentation-state-machine) | ✅ |
| D2 | Embed pre-resolved hex copies of Pi core `dark.json` / `light.json` and load `<agentDir>/themes/*.json` with depth-8 `vars` indirection, hex/256-color resolution, path-traversal rejection, and per-token fallback to `DefaultPalette(isDark)` (designer/operator decision; structural fix). | 2026-12-23 | [Standard Pi themes and `/theme` picker](#standard-pi-themes-and-theme-picker) | ✅ |
| D3 | Support Pi's `"light/dark"` pair syntax in `<agentDir>/settings.json` on startup and `tea.BackgroundColorMsg` (reapplying stored `App.themeSetting` without modifying it), and add `/theme` picker persistence using atomic rename that preserves all unrelated keys and refuses to overwrite non-object JSON (designer/operator decision; structural fix). | 2026-12-23 | [Startup, appearance pairs, and `/theme` persistence](#startup-appearance-pairs-and-theme-persistence) | ✅ |
| D4 | Use `tea.MouseModeAllMotion` when mouse capture is enabled (keeping `Alt+M` → `tea.MouseModeNone`), highlight hoverable summary, card-header, and `semanticEntry` rows with full-width `HoverBg` (`selectedBg`) behind selection precedence, and scope click-without-drag (`selStart == selEnd`) activation to activity-group summaries and individual card headers while leaving `semanticEntry` rows hover-only (global `Ctrl+O` expansion) and drag-to-select copy intact (designer/operator decision; structural fix). | 2026-12-23 | [Mouse hover states and click-to-toggle](#mouse-hover-states-and-click-to-toggle) | ✅ |
