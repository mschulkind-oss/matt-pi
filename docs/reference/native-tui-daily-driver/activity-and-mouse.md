---
title: "Native TUI activity presentation and mouse interaction"
status: accepted
stage: CURRENT
verified: 2026-12-26
verified_commit: 495ec28684
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
  - yolo-packs/pi-native-tui/src/internal/markdown/
tags: [pi, tui, native-tui, activity, keybindings, mouse, visual-parity, reference]
summary: "Three-mode Pi-core activity presentation (head-tail, inspect, full), italic Markdown thinking cards, activity keybindings, MouseModeAllMotion hover highlighting, and click-to-toggle vs. drag-to-select."
vantage:
  status-chip: true
---

# Native TUI activity presentation and mouse interaction

**Status:** Verified 2026-12-26 against `495ec28684`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Compositor and transcript](compositor-and-transcript.md), [Themes and live preview](themes.md), and [Daily-driver workflows](daily-driver-workflows.md).

---

## Invariants and one-writer rules

- **Layout-neutral hover and preserved drag-to-select.** Hover highlighting pads `HoverBg` (`selectedBg`) to the viewport line width without altering row count or scroll offset, yields to active text selection, and never intercepts drags (`selStart != selEnd`) or `Alt+M` (`tea.MouseModeNone`).
- **Deterministic global override reset.** Global activity keybindings (`Ctrl+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`) clear all per-group and per-card click overrides while preserving `!FollowEnd` scroll anchoring through the shared rebuild pipeline.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `App.activityMode`, `activityGroup.{expanded,inspect,collapsed}`, `toolCardEntry.expanded` | `App` under `a.mu` on Bubble Tea's `Update` loop | Serialized by `a.mu`; global activity keybindings deterministically clear local per-group and per-card click overrides. |
| `App.hoverActive`, `App.hoverLine` | `App` under `a.mu` (`updateHoverLocked`, drag start, `Alt+M`, `settleRebuildLocked`) | Ephemeral UI state; never mutates `viewport.State` or emits RPC frames. |

---

## How it works

### Three-mode activity presentation and Pi-core keybindings

`App` tracks transcript activity density via a three-mode `activityPresentation` enum (`activityHeadTail`, `activityInspect`, `activityFull`) in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go):

- **`activityHeadTail` (default resting view):** Each activity group shows its first two and last two card rows (Pi's `head-tail` resting view, `activityHeadRows`/`activityTailRows`), with a `… N more · <breakdown>` line between them when at least two cards are hidden. Groups of up to five cards show every row. The breakdown counts the omitted cards in the 19 Pi Core routine-tool categories (`omittedCategories`, in Core's order), with unknown names counted last as `other items`. Tool detail bodies and semantic transcript items stay closed unless a card row is clicked.
- **Resting view setting (`/settings` → `Activity view`):** `activityView.restingMode` in `settings.json` picks the resting view. `head-tail (Core Parity)` (unset or any other value) is the view above. `summary (Collapse-Everything)` draws one `· activity · …` count row per group, whatever its size; clicking it opens the group's list and `[collapse]` returns to the one row. The toggle saves only `restingMode` and keeps `headRows`, `tailRows` and unknown fields. Design: [M1 of the lockstep audit](../../design/native-tui-lockstep-parity-audit.md#m1-activity-rows-and-the-resting-view-setting).
- **`activityInspect`:** Each group draws a `[collapse]` summary header (`<time> [collapse] · N calls · ...`) above one 1-line header row per card (`groupListLocked`), with tool detail bodies closed unless overridden per card (`entry.expanded`). Semantic transcript items remain collapsed.
- **`activityFull`:** Every group draws its `[collapse]` header, and every activity row and tool detail body expands; `semantic.RenderTranscriptItem` renders semantic transcript entries expanded.

Activity row categories follow Pi: bash tool calls use category `shell` with a `$ <command>` description, and file tools read `read <path>[:start-end]`, `write <path>`, or `edit <path>`. Category color comes from the active theme's accent token, and row clocks, elapsed times and token counts use the theme's `dim` token (`markdown.Tones`; built-in `fgAccentSettled` when the theme sets none). Summary lines, the `[collapse]` header and the `… N more` line use `muted`. An expanded thinking card draws its body as italic `thinkingText` Markdown (`markdown.ThinkingLines`) with no gutter bar and no raw `**` markers; collapsed thinking summaries also strip `**` markers. Thinking-card visibility is independently gated by `App.showThinking` (`Ctrl+T`, see [Daily-driver workflows](daily-driver-workflows.md)).

### Rows while arguments stream, nested calls, and durations

Tool rows follow the Pi event stream in `handleRPCEvent` ([`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):

- **Row before the call starts:** A `toolcall_start`, `toolcall_delta` or `toolcall_end` event that carries a tool-call id and a tool name adds a card with status `pending` as soon as it arrives, before `tool_execution_start`. Its summary comes from the name alone, because the streamed arguments are not parsed into it. Its start time is the request start time when Pi has sent one (`takeRequestStartLocked`). A later `tool_execution_start` with the same id promotes that row to `running`, fills in the summary from the real arguments, and sets `Running`. A call that is not in the list yet is appended as `running`. If `message_end` arrives with `stopReason` `"aborted"` or `"error"` before `tool_execution_start`, any remaining `pending` card is marked failed (`Status = "error"`, `IsError = true`, `Running = false`).
- **Nested calls get no row:** `tool_execution_start`, `tool_execution_update` and `tool_execution_end` events that carry a non-empty `parentToolCallId` are ignored. A nested call has no row of its own, and its output is not copied into its parent's card.
- **Durations come from Pi when Pi sends them:** `tool_execution_end` sets the card's `ElapsedMs` from Pi's `durationMs` when that field is present. Otherwise it uses the time from the card's start to the end event, clamped at zero. The card's `EndedAt` is set to the local time when the end event arrives. A `request_start` event stores its timestamp in `requestStartMs`, and the next row that needs a start time takes it.

Keybindings in `App.handleEditorKey` mirror Pi core ([`keybindings.ts`](../../../forks/pi/packages/coding-agent/src/core/keybindings.ts)):

| Key | Pi core action | Behavior |
| :--- | :--- | :--- |
| `Ctrl+I`, `Alt+I` | `app.tools.inspect` | Toggles `activityInspect` ↔ `activityHeadTail` (entering `activityInspect` from `activityHeadTail` or `activityFull`) and clears per-group/per-card overrides. |
| `Ctrl+O` | `app.tools.expand` | Toggles `activityFull` ↔ `activityHeadTail` (entering `activityFull` from `activityHeadTail` or `activityInspect`) and clears per-group/per-card overrides. |
| `Ctrl+Shift+I`, `Alt+Shift+I` | `app.tools.collapseAll` | Forces `activityHeadTail` and clears all per-group (`expanded`, `inspect`, `collapsed`) and per-card (`expanded`) overrides. |
| `Ctrl+Shift+O` | `app.tools.expandAll` | Forces `activityFull` and clears all per-group and per-card overrides. |
| `Ctrl+L` | `app.model.select` | Sets `"Loading models..."` notice and opens the `/model` picker (`loadPickerCmd(pickerModel)`), inline in the editor's place by default or as a box with `pickerStyle: "modal"`. |

On every global transition, `toggleAllActivityLocked` calls `rerenderTranscriptLocked(true)`, snapshotting `vp.ScrollTop` and `vp.FollowEnd`, resetting per-group/per-card overrides across sorted `transcriptBlocksLocked()`, applying `viewport.MutationSetLines`, and settling scroll offset and selection via `settleRebuildLocked`.

### Mouse hover and click-to-toggle

- **Full-motion hover tracking:** When mouse capture is enabled (`!mouseDisabled`), `App.View()` requests `tea.MouseModeAllMotion`; `Alt+M` toggles `tea.MouseModeNone` ↔ `tea.MouseModeAllMotion` and clears `hoverActive`. On `tea.MouseMotionMsg` while `!a.selecting`, `updateHoverLocked` maps screen Y into `docLine = vp.ScrollTop + (m.Y - topY)` and highlights rows accepted by `hoverableLocked`:
  - the `[collapse]` header and the `… N more` line of an `activityGroup` (`g.collapseLine`, `g.moreLine`),
  - individual tool/thinking card header rows (`g.startLine + entry.headerLine == docLine`), and
  - `semanticEntry` transcript rows (hover feedback only; not click-activated).
  `highlightLineHover` applies the active theme's `HoverBg` (`selectedBg`), re-injects it after embedded `\x1b[0m` and `\x1b[m` resets (Lip Gloss emits the latter), and pads trailing spaces to the viewport line width while yielding to active text selection.
- **Click-to-toggle vs. drag-to-select:** On `tea.MouseReleaseMsg` inside the viewport, drags (`selStart != selEnd`) run `extractSelectedText` and emit `tea.SetClipboard` (OSC-52 copy) without toggling rows. Stationary left-clicks (`selStart == selEnd`) clear `hasSelection` and invoke `activateRowLocked(selStart.Line)`, which handles activity-group rows only: clicking `[collapse]` sets `g.collapsed` so the group returns to head-tail rows (leaving global `activityMode` unchanged), clicking `… N more` sets `g.inspect = true` to open the group's list view, clicking a card header toggles `entry.expanded`, and clicking a `semanticEntry` row, detail body line, or plain transcript line returns `false` (no-op). Returning every group to head-tail uses `Ctrl+I` / `Ctrl+Shift+I`.

---

## Edge cases and failure modes

- **Hover gating and hover-only rows:** `updateHoverLocked` clears `hoverActive` when mouse capture is disabled (`Alt+M`), while dragging, when any picker/overlay/dialog is open, when the viewport is empty, or when the pointer leaves the viewport.
- **Empty transcript on activity toggle:** `toggleAllActivityLocked` updates `activityMode` and returns cleanly when there are no transcript blocks.

## What this does not cover

- **Per-row click expansion on `semanticEntry` rows:** Semantic custom-message transcript rows highlight on hover and expand/collapse via global `Ctrl+O` (`activityFull`); per-entry click state on `semanticEntry` is not implemented.

---

## Current values

Verified at `495ec28684`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Resting activity head / tail rows | `2` head + `2` tail (`… N more` when `>= 2` hidden) | `activityHeadRows`/`activityTailRows` in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) |
| Default dark / light `HoverBg` | `#1C2430` / `#DDF4FF` (overridden by theme `selectedBg`) | `DefaultPalette` & `paletteFromTheme` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Mouse capture mode (enabled / `Alt+M` off) | `tea.MouseModeAllMotion` / `tea.MouseModeNone` | `App.View` in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) |
