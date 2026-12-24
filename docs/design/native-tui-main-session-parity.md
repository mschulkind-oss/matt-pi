---
title: "Main-session visual parity, live theme recoloring, and full-screen gate in pi-native-tui"
status: accepted
stage: BUILT
stage-since: 2026-12-24
next: "Graduate this settled design into docs/reference/native-tui-daily-driver.md and docs/reference/ui-storybook.md via system-doc, preserving Known parity limits and carrying the deferred 200-message theme-preview benchmark"
tags: [pi, tui, native-tui, visual-parity, themes, storybook]
summary: "Scrollable welcome header, shaded full-width user-message blocks, Pi-core activity rows and italic thinking blocks, transcript source-block re-rendering with full Pi theme tokens and /theme live preview, and the full-session PTY visual parity gate."
vantage:
  status-chip: true
---

# Main-session visual parity, live theme recoloring, and full-screen gate in pi-native-tui

**Status:** 2026-12-24 (`5a0c6cc9a5`). MEASURED: 24 focused Go unit tests in `cmd/pi-native-tui` and 6 in `internal/markdown`, 8 tests (7 unit + 1 live PTY) in [`full-session-parity.test.mjs`](../../tests/tools/full-session-parity.test.mjs), and `npm run storybook:check` (48 frame pairs: 12 identical, 36 accepted, 0 unexpected; full-session PTY parity: 0 unexpected diffs) all pass. UNMEASURED (deferred verification): the required Go benchmark for one synchronous theme-preview step over a hydrated 200-message session was omitted in `64f7640a3b` and remains unbuilt, so 200-message preview latency is unmeasured against the 50 ms jank threshold in the [interactive frame-budget reference](../reference/interactive-frame-budget.md#current-values).

> **In short.** `pi-native-tui` closes five visual divergences against Original Pi's main-session transcript by promoting the welcome header and every non-activity transcript entry into tracked source blocks in `App`, plumbing 21 Pi theme tokens into the markdown, activity-row, tool-card, and semantic renderers with live `/theme` preview, and gating plain-text equivalence plus direct `userMessageBg` cell fill in `npm run storybook:check` outside `palette-only-colors`.

**Why it matters.** Side-by-side screenshots exposed a vanishing welcome banner, unshaded `> `-prefixed user prompts, bright-blue `bash` rows without head-tail resting view or `[collapse]`, raw `**`/`│`-gutter thinking blocks, and static transcript colors on theme switches — none of which isolated component diffs caught.

**The shape.** One unified source-block rebuild pipeline in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) over [`user_message.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go), [`transcript_blocks.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_blocks.go), [`internal/theme/tokens.go`](../../yolo-packs/pi-native-tui/src/internal/theme/tokens.go), and [`internal/markdown/`](../../yolo-packs/pi-native-tui/src/internal/markdown/), paired with the PTY parity runner in [`full-session-parity.mjs`](../../tools/storybook/full-session-parity.mjs).

**Cost.** `App` retains unwrapped source text for user messages, assistant markdown, and compaction/branch markers alongside rendered viewport lines, and theme switches or width-changing resizes re-render tracked blocks synchronously.

**Start at [Transcript source blocks and shared rebuild](#transcript-source-blocks-and-shared-rebuild)** — the single tracking and anchoring mechanism that unifies user messages, activity rows, theme recoloring, and width reflow.

**Needs your ruling:** None.

**Reads with:** [native TUI daily driver reference](../reference/native-tui-daily-driver.md) (primary graduation target), [UI Storybook reference](../reference/ui-storybook.md) (parity-gate graduation target), [scroll stability reference](../reference/scroll-stability.md) (viewport anchoring invariants), and [interactive frame-budget reference](../reference/interactive-frame-budget.md) (50 ms jank threshold).

---

## Goals and non-goals

### Goals

- Keep the startup logo and session info banner as a real scrollable header at the top of the transcript viewport (`a.vp`) across sent messages, session hydration, `/new`, and `/resume`.
- Render user messages as full-width `userMessageBg` shaded blocks with regular-weight `userMessageText` and horizontal padding, removing the bold yellow `> ` prefix (matching [`user-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/user-message.ts)).
- Align activity groups and thinking blocks with Original Pi ([`activity-row.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts), [`activity-summary.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-summary.ts), [`routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts), [`assistant-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts)): `shell` / `$ ` and `read `/`write `/`edit ` labels, theme `accent`/`muted` colors, resting head-tail view with clickable `… N more` and `[collapse]` header, and italic `thinkingText` markdown without `│` gutters or raw `**` markers.
- Plumb Pi theme tokens into markdown, tool-card, activity-row, and semantic renderers, recolor existing transcript lines on theme change, and live-preview highlighted themes in `/theme` (reverting on cancel, persisting on `Enter`).
- Close the visual QA blind spot by adding a real-PTY full-session comparison between Original Pi and `pi-native-tui` to `npm run storybook:check` without masking user-message backgrounds behind `palette-only-colors`.

### Non-goals

- Changing [`internal/viewport`](../../yolo-packs/pi-native-tui/src/internal/viewport/) into a block-aware structure; it remains a flat O(1) line buffer.
- Deferring off-screen transcript re-renders asynchronously during theme preview (kept synchronous unless the deferred 200-message preview benchmark exceeds the 50 ms jank threshold in the [interactive frame-budget reference](../reference/interactive-frame-budget.md#current-values), in which case off-screen deferral is filed as separate work).
- The settled parity exclusions itemized in [Known parity limits](#known-parity-limits) (literal user prompts without Markdown/folding/OSC 133 markers, and the three color categories not overridden by theme switching).

---

## Scrollable welcome header

The welcome banner lives at lines `0..welcomeLines-1` of `a.vp` rather than in an empty-state branch of `View` ([`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):

- **Content-driven height:** One blank line, the 5-row logo, one blank line, `pi · native-tui`, `model:`, `cwd:`, optional `session:` (only when named), one blank line, key hints, and one closing blank line — 13 lines without a session name, 14 with one. Rows truncate to terminal width and never wrap, so resizes, theme switches, and animation frames keep the line count invariant. Short terminals show the bottom of the header under normal `FollowEnd` scrolling and reach the logo by scrolling up.
- **Launch shimmer that settles once:** `launchAnimTickMsg` animates up to `launchAnimMaxFrames` (14 in [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go)) and stops once either the frame limit is reached or transcript lines appear below `welcomeLines`. On stopping, it draws the settled frame once and never replays on later redraws, `/new`, or `/resume`. The logo keeps its fixed 24-bit gradient across themes; info rows use the active palette.
- **Single header writer and offset shifting:** `writeWelcomeHeaderLocked` (guarded for live redraws by `redrawWelcomeHeaderLocked`) replaces `0..oldN` with `newLines` and shifts every position at or below `oldN` by `delta = newN - oldN`: `activityGroups`, `semanticEntries`, `userMessages`, `textBlocks` (which includes any active `streamingBlock`), `hoverLine`, transcript `selStart`/`selEnd` (when `!selScreenMode`, clamping endpoints inside the old header), and `!FollowEnd` `ScrollTop`.
- **Write triggers and session resets:** `NewApp` leaves the viewport empty; `Init` writes the header above any initial lines, and `handleSessionHydrated`, model-picker selection, `handleResize`, and `/theme` confirmation redraw it in place. `/new` (`new_session` on `sendCh`, `finishNewSession`, `newSessionCancelled`) and `/resume` deliver `sessionHydratedMsg{reset: true}` so even a zero-message session resets cleanly to the header while clearing selection, hover, and thinking state; startup hydration is not a reset so it cannot erase an initial prompt already on screen. A cancelled `/new` leaves the transcript unchanged; a failed `/new` or failed `/resume` `GetMessages` keeps the current transcript and surfaces an error notice.
- **Empty-transcript boundary:** Blank separator checks in [`user_message.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go) and [`transcript_blocks.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_blocks.go) test `a.vp.LineCount() > a.welcomeLines`, because the header already ends in a blank line.

---

## Shaded user-message blocks

User prompts render through [`user_message.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go) across sent messages, `InitialPrompt`, and hydrated sessions:

- **Normalization:** `normalizeUserMessage` strips ANSI escape sequences and control characters (preserving `\n`), normalizes `\r\n` to `\n`, expands each tab to three spaces (matching Pi core), trims leading and trailing whitespace, and skips empty messages.
- **Full-width shaded layout:** `renderUserMessageLocked` wraps each source line at word boundaries to `cols - 2`, prepends one column of left padding (dropping padding below 3 columns), fills every row — including blank source lines — to full `cols` with `UserMessageBg`, and paints text in regular-weight `UserMessageText` with no `> ` prefix. When the scrollbar is visible it covers only the rightmost column, which is padding. One unshaded blank line precedes the block when `a.vp.LineCount() > a.welcomeLines` and is kept outside the block.
- **Literal text boundary:** User prompt text is shown literally. Unlike Pi core, `pi-native-tui` does not render Markdown inside user messages, fold long or pasted input, or emit OSC 133 terminal prompt markers (see [Known parity limits](#known-parity-limits)).
- **Theme fallback and clipboard hygiene:** `ThemePalette` adds `UserMessageText` (loaded from `userMessageText`, with `DefaultPalette` fallbacks `#E6EDF3` dark / `#1F2328` light in [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go)). `extractSelectedText` strips trailing spaces from every copied line so background fill is never copied.
- **Sending mid-reply:** `appendUserPromptLocked` calls `finalizeStreamingLocked()` before appending the user block so already-streamed assistant text stays above the prompt and subsequent deltas continue below.

---

## Activity rows, `[collapse]` header, head-tail view, and italic thinking

Activity formatting and presentation span [`internal/markdown/`](../../yolo-packs/pi-native-tui/src/internal/markdown/) and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go):

- **Categories and descriptions:** `RowKind` maps `bash` and `powershell` to `shell`. `toolCardDescription` formats bash calls as `$ <cmd>` (or `$` when empty) and file calls as `read <path>[:start-end]` (or `read <path>:<offset>`), `write <path>`, and `edit <path>`.
- **Theme-driven row colors:** `FormatActivityRowTones` applies the active theme's `Accent` to category labels and `Muted` to clock and count metadata instead of hardcoded bright blue (`#60A5FA`), while unthemed callers retain built-in defaults.
- **Head-tail resting view and `[collapse]` header:** Multi-card routine groups default to `activityHeadTail` — the first 2 cards, a `… N more · <breakdown>` omitted-count line, and the last 2 cards, with no `[collapse]` header. Clicking the omitted-count line opens the group's list view (`groupListLocked`), which draws a `[collapse]` summary header above all cards; clicking `[collapse]` returns the group to the resting head-tail view.
- **Italic Markdown thinking blocks:** `ThinkingLines` and `RenderToolCardThemed` render expanded thinking blocks as italic `thinkingText` Markdown with no `│` left gutter bar and no raw `**` markers. Collapsed thinking summaries also strip `**` markers.

---

## Transcript source blocks and shared rebuild

To recolor and reflow the transcript without complicating `internal/viewport`, `App` tracks every renderable region as a **transcript block** *(coined here — a source record plus `[startLine, startLine+lineCount)` range in `a.vp`, excluding surrounding blank separator lines and unowned `AppendTranscriptLines` rows)*:

| Tracked kind | Stored on `App` | Source retained |
| :--- | :--- | :--- |
| Activity groups | `activityGroups` | `toolCardEntry` list, timing, local `expanded`/`inspect`/`collapsed` flags |
| Semantic entries | `semanticEntries` | `rpc.SemanticTranscriptItem` |
| User messages | `userMessages` | Normalized unwrapped text (`userMessageEntry` in [`user_message.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go)) |
| Text blocks | `textBlocks` | Source text, `streaming` flag, and draw closure (`textBlock` in [`transcript_blocks.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_blocks.go)) for assistant Markdown and compaction/branch markers |

- **Streaming as a text block:** A streaming reply is tracked via `App.streamingBlock` (`*textBlock`) from its first `text_delta` and rendered with `Streaming: true` until `finalizeStreamingLocked` clears the pointer (leaving the settled block in `textBlocks`). `refreshTextBlockLocked` keeps the O(1) `MutationUpdateTail` fast path when the block sits at the end of `a.vp` and falls back to `rerenderTranscriptLocked(false)` otherwise.
- **Single rebuild path:** `transcriptBlocksLocked` merges all four kinds sorted by ascending `startLine`. `rebuildTranscriptLocked(reset)` splices re-rendered blocks over `a.vp.Lines()`, preserving untracked lines verbatim and updating every block's `startLine`/`lineCount`. Only activity mode toggles (`toggleAllActivityLocked`) pass `reset = true` to clear expansion overrides; theme changes (`applyThemeLocked`) and width-changing resizes (`handleResize`) pass `reset = false`. Height-only resizes skip re-rendering. Width-changing resizes pass the rebuilt slice inside `viewport.MutationResize{Lines: lines}` so scroll position is never clamped against stale widths.
- **Scroll, selection, and hover settlement:** `settleRebuildLocked` leaves `FollowEnd` untouched when following; otherwise it maps `oldTop` through `transcriptRebuild.lineAfter` (preserving relative row offset clamped to new block length inside a block, or shifting by upstream deltas outside). Transcript selections (`!selScreenMode`) move with their lines and clear (canceling any active drag) only if a selected endpoint's block row text (`rowTextOf`, ANSI and trailing spaces stripped) changed — so theme switches keep selections while rewraps clear them. Rebuild always clears `hoverActive`.

---

## Theme token plumbing and `/theme` live preview

- **21-token contract:** [`internal/theme/tokens.go`](../../yolo-packs/pi-native-tui/src/internal/theme/tokens.go) defines `theme.Tokens` with 21 `color.Color` fields (`Text`, `Muted`, `Dim`, `Accent`, `Border`, `BorderAccent`, `BorderMuted`, `Success`, `Error`, `Warning`, `SelectedBg`, `UserMessageBg`, `UserMessageText`, `ThinkingText`, `MdHeading`, `MdLink`, `MdCode`, `MdCodeBlock`, `MdListBullet`, `ToolDiffAdded`, `ToolDiffRemoved`) plus `FgSGR`/`BgSGR`. `paletteFromTheme` populates `ThemePalette.Tokens`, and `markdown.Options`, `semantic.Options`, tool-card, and activity-row renderers consume it. Any `nil` token keeps the renderer's built-in dark or light color, leaving unthemed callers such as [`cmd/storybook-runner`](../../yolo-packs/pi-native-tui/src/cmd/storybook-runner/) unchanged.
- **Colors theme switching does not override:** Three categories intentionally retain their own colors across theme switches: syntax-highlighted code blocks (which follow the terminal's dark or light background via Chroma), unified diff backgrounds, and already-colored ANSI lines emitted by the Pi process (`setHeader`, `setFooter`, `setWidget`, and remote overlays), for which the frontend has no unstyled source (see [Known parity limits](#known-parity-limits)).
- **Live preview state machine:** `App.previewTheme` overrides `App.themeSetting` inside `applyThemeLocked` when non-empty, so `themeSetting` changes only at startup and on `Enter` confirmation, and `tea.BackgroundColorMsg` during a preview preserves the preview for the new appearance.
- **Picker interactions:** Moving the highlight in `pickerTheme` calls `previewHighlightedThemeLocked` (empty filter highlight clears `previewTheme`) without writing `settings.json`. Closing without a selection (`Esc` once filter is empty, `Ctrl+C`, `Enter` with no match, or picker replacement) calls `endThemePreviewLocked` to restore `themeSetting`. Confirming with `Enter` clears `previewTheme`, updates `themeSetting`, calls `applyThemeLocked` and `redrawWelcomeHeaderLocked`, and persists via `writeThemeSetting` (keeping the theme live with a status notice if persistence fails).
- **Deferred verification (200-message preview benchmark):** The settled design required adding a Go benchmark measuring one synchronous theme-preview step over a hydrated 200-message session and comparing its result against the 50 ms jank threshold in the [interactive frame-budget reference](../reference/interactive-frame-budget.md#current-values) (only the measured latency was non-blocking, to decide whether off-screen deferral should be filed as follow-up work). Commit `64f7640a3b` shipped without that benchmark (`app_test.go` carries only `BenchmarkAppViewO1Scaling`), so the benchmark remains **deferred verification** and 200-message synchronous preview latency is currently `UNMEASURED`.

---

## Full-screen main-session visual parity gate

[`full-session-parity.mjs`](../../tools/storybook/full-session-parity.mjs) runs as the second stage of `npm run storybook:check` ([`package.json`](../../package.json)) and drives both Original Pi (`resolveOriginalPiCli` on a generated v3 JSONL session file, sending `Ctrl+O` to expand activity rows) and `pi-native-tui` (against `writeNativeMockRPC` serving the same 7-message multi-turn fixture) inside Python pseudo-terminals (`120×56` default), parsing output with [`vt-screen.mjs`](../../tools/storybook/vt-screen.mjs).

### Deliberate designer revision of the PTY gate scope

The initial design called for the full-screen PTY gate to assert welcome-header persistence, `[collapse]` transitions, and italic thinking alongside user-message background fill and `shell`/`read` rows. As a **deliberate designer revision** (the owner may overturn and expand the PTY script), the built gate splits end-to-end PTY assertions from deterministic Go unit coverage:

- **Asserted directly in the PTY gate (`checkFullSessionParity`):**
  1. Plain-text presence of both user prompts, assistant Markdown, and final reply on both screens.
  2. Absence of a `> ` or leading `>` prefix on `pi-native-tui` user rows.
  3. `shell` category with `$ ` description and `read src/index.ts` row on both screens.
  4. Thinking text present on `pi-native-tui` with no raw `**` markers and no `│` gutter (and no raw `**` Markdown in the transcript).
  5. Direct `userMessageBg` cell fill (`rowFillBg`) on `pi-native-tui` user-message rows, read directly from VT cell backgrounds and never routed through [`accepted-diffs.json`](../../tools/storybook/accepted-diffs.json)'s `palette-only-colors` allow-list.
- **Explicitly excluded from the PTY gate (verified by Go unit tests instead, not by `full-session-parity.mjs`):**
  1. **Welcome-header persistence and scrollback reveal** — covered in [`welcome_header_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/welcome_header_test.go), not asserted in the PTY capture.
  2. **`[collapse]` group header and click-to-collapse transition** — covered in [`activity_parity_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/activity_parity_test.go), not exercised via PTY mouse input.
  3. **Italic cell styling (`italic` SGR) on thinking rows** — `full-session-parity.mjs` checks thinking text only for presence and the absence of raw `**` markers and a `│` gutter; italic SGR rendering is covered in [`internal/markdown/activity_parity_test.go`](../../yolo-packs/pi-native-tui/src/internal/markdown/activity_parity_test.go).
  4. **Original Pi `userMessageBg` cell fill** — Original Pi's headless PTY capture paints no user-row background in this fixture, so only the `pi-native-tui` side is asserted.

---

## Known parity limits

These settled exclusions remain intentional differences between Original Pi and `pi-native-tui` and must carry forward when this design graduates into `docs/reference/`:

1. **Literal user prompts:** User message text is rendered literally. Pi core's Markdown rendering inside user messages, folding of long or pasted input, and OSC 133 terminal prompt markers (for terminal-native prompt jumping) are not implemented.
2. **Colors not overridden by theme switching:** Syntax-highlighted code blocks keep Chroma's dark/light palette, unified diffs keep their native tint backgrounds, and already-colored ANSI lines emitted by the Pi process (`setHeader`, `setFooter`, `setWidget`, and remote overlays) are not recolored because `pi-native-tui` has no unstyled source for them.
3. **Narrowed full-screen PTY gate scope:** `tools/storybook/full-session-parity.mjs` gates plain-text equivalence, absence of `> ` user prefix, `shell`/`$ ` and `read ` rows, gutterless/markerless thinking text, and native `userMessageBg` cell fill; it does not assert welcome-header persistence, `[collapse]` transitions, italic SGR on thinking rows, or Original Pi's own user-row background (deliberate designer revision recorded in [D5](#decision-ledger); Go unit tests cover the first three independently).
4. **Deferred 200-message theme-preview benchmark:** The Go benchmark required by the settled design to measure one synchronous preview step over a hydrated 200-message session against the 50 ms jank threshold in the [interactive frame-budget reference](../reference/interactive-frame-budget.md#current-values) has not yet been added and remains deferred verification.

---

## Pure-decision / effectful-shell split and one-writer rules

| Mechanism | Pure decision layer | Effectful shell |
| :--- | :--- | :--- |
| Welcome header | `renderWelcomeHeaderLocked`, `renderLaunchBanner`, `shiftTextPos`, `newSessionCancelled` | `writeWelcomeHeaderLocked` applying `MutationSetLines` / `ScrollTo`; `/new` and `/resume` RPC calls on `sendCh` |
| User-message blocks | `normalizeUserMessage`, `renderUserMessageLocked`, `extractSelectedText` | `appendUserPromptLocked` finalizing streaming and applying `MutationAppendLines` |
| Activity & thinking | `RowKind`, `toolCardDescription`, `FormatActivityRowTones`, `ThinkingLines`, `RenderToolCardThemed`, `groupListLocked` | `App` click/key handlers and `updateActivityGroupLocked` |
| Source-block rebuild & `/theme` preview | `transcriptRebuild.lineAfter`, `rowTextOf`, `theme.FgSGR`/`BgSGR`, `paletteFromTheme` | `applyThemeLocked`, `rerenderTranscriptLocked`, `handleResize` (`MutationResize`), `previewHighlightedThemeLocked`, `endThemePreviewLocked`, `writeThemeSetting` |
| Full-session parity gate | `fullSessionMessages`, `rowText`, `rowFillBg`, `checkFullSessionParity` | `captureScreen` (Python PTY driver), `go build`, `runFullSessionParity` CLI |

### One-writer rules

| State | Single writer | Concurrency / ordering rule |
| :--- | :--- | :--- |
| Welcome header lines (`0..welcomeLines`) and `App.welcomeLines` | `writeWelcomeHeaderLocked` under `a.mu` | Every insert, redraw, resize, theme update, and animation tick goes through one function that shifts all tracked blocks and selection/scroll offsets atomically. |
| Tracked blocks (`activityGroups`, `semanticEntries`, `userMessages`, `textBlocks`) | `App` under `a.mu` (`append*`, `writeWelcomeHeaderLocked`, `rebuildTranscriptLocked`, `hydrateMessagesLocked`) | Serialized on Bubble Tea's `Update` loop under `a.mu`; `hydrateMessagesLocked` clears all four slices and `streamingBlock` together. |
| `App.previewTheme` | `previewHighlightedThemeLocked`, `endThemePreviewLocked`, and `pickerTheme` confirm in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) under `a.mu` | Never modifies `App.themeSetting` and never triggers `writeThemeSetting`. |
| `<agentDir>/settings.json` `"theme"` key | `writeThemeSetting` after releasing `a.mu` on `Enter` in `pickerTheme` | Atomic write; never called during preview, `Esc`, `Ctrl+C`, or `tea.BackgroundColorMsg`. |

---

## Edge cases, failure modes, and forbidden behavior

- **Empty or whitespace-only user prompts:** `normalizeUserMessage` returns `""` and `appendUserMessageLocked` appends nothing.
- **Ultra-narrow terminals (`cols < 3`):** `renderUserMessageLocked` drops left/right padding and wraps to `maxInt(1, cols)` instead of panicking or wrapping to non-positive widths.
- **Zero-message `/new` and cancelled or failed session switches:** `sessionHydratedMsg{reset: true}` rebuilds the viewport to the welcome header even when `len(messages) == 0`; a cancelled `new_session` or failed `GetMessages` preserves the current transcript.
- **Prompt sent during streaming:** `appendUserPromptLocked` finalizes the current `streamingBlock` before appending, preventing subsequent `text_delta` events from overwriting the user's message.
- **Unset theme tokens or unthemed callers:** Nil `theme.Tokens` fields fall back per token to built-in dark/light colors; `storybook-runner` output is unaffected.
- **Forbidden behavior:** Never emit `\x1b[3J`, never re-enable `FollowEnd` on header redraw or transcript rebuild, never collapse expanded activity groups on theme switch or resize, never copy user-message background fill spaces in `extractSelectedText`, never write `settings.json` during `/theme` preview or cancel, and never route the full-session `userMessageBg` check through `palette-only-colors`.

---

## What done looks like

Verified at `5a0c6cc9a5` across [`welcome_header_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/welcome_header_test.go), [`app_user_message_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_user_message_test.go), [`activity_parity_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/activity_parity_test.go), [`internal/markdown/activity_parity_test.go`](../../yolo-packs/pi-native-tui/src/internal/markdown/activity_parity_test.go), [`theme_preview_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme_preview_test.go), and [`full-session-parity.test.mjs`](../../tests/tools/full-session-parity.test.mjs):

1. Startup displays a 13-line (14 with session name) scrollable welcome header whose shimmer settles once and stays above sent and hydrated messages; `/new` and `/resume` reset cleanly to the header.
2. User messages render literally as full-width `userMessageBg` blocks in regular-weight `userMessageText` without `> `, rewrap on width resize, recolor on theme change, and copy without trailing fill spaces.
3. Activity groups show `shell`/`$ ` and `read `/`write `/`edit ` labels in theme `accent`/`muted` colors, rest in head-tail view with clickable `… N more` and `[collapse]` header, and render thinking as italic `thinkingText` Markdown without `│` gutters or raw `**` markers.
4. Switching or previewing themes in `/theme` recolors tracked transcript blocks via `theme.Tokens` (leaving Chroma code highlighting, diff backgrounds, and pre-colored RPC chrome unchanged) while preserving scroll position and line counts; `Esc` restores the prior theme without touching `settings.json` and `Enter` persists it. **Deferred verification:** the required Go benchmark of one preview step over a hydrated 200-message session (compared against the 50 ms jank threshold in the [interactive frame-budget reference](../reference/interactive-frame-budget.md#current-values)) has not yet been built.
5. `npm run storybook:check` passes both `tools/storybook/diff.mjs --check` (48 frame pairs, 0 unexpected) and `tools/storybook/full-session-parity.mjs --check` (0 unexpected diffs under the narrowed PTY gate scope recorded in [D5](#decision-ledger)).

**Graduation candidate:** This design is `stage: BUILT` with zero open questions and is ready to graduate into [the native TUI daily-driver reference](../reference/native-tui-daily-driver.md) and [the UI Storybook reference](../reference/ui-storybook.md) via `system-doc` (retaining [Known parity limits](#known-parity-limits) and the deferred 200-message preview benchmark).

---

## Decision Ledger

All entries below record designer and operator design decisions (not owner rulings; the owner may overturn any row). Zero open questions remain.

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | Store the welcome header as a 13/14-line content-height block at lines `0..welcomeLines-1` of `a.vp` written exclusively by `writeWelcomeHeaderLocked`, freeze the shimmer on its settled frame without replay, and make `/new` and `/resume` reset via `sessionHydratedMsg{reset: true}` (designer decision; structural fix). | 2026-12-24 | [Scrollable welcome header](#scrollable-welcome-header) | ✅ |
| D2 | Track user messages as unwrapped `userMessageEntry` blocks rendered literally at full width with `UserMessageBg` and regular-weight `UserMessageText` (dark `#E6EDF3` / light `#1F2328` fallbacks, no `> ` prefix; excluding Pi core's user-message Markdown, long-input folding, and OSC 133 prompt markers), finalize streaming before appending mid-reply prompts, strip trailing fill spaces on copy, and reflow on width resize via `MutationResize.Lines` while clearing selection only when a selected row's plain text changes (designer decision; structural fix). | 2026-12-24 | [Shaded user-message blocks](#shaded-user-message-blocks), [Known parity limits](#known-parity-limits) | ✅ |
| D3 | Align activity rows and thinking blocks with Original Pi: `shell`/`$ ` and `read `/`write `/`edit ` labels, theme `accent`/`muted` colors, resting head-tail view with clickable `… N more` and `[collapse]` list header, and italic `thinkingText` Markdown without `│` gutters or raw `**` markers (operator/designer decision; structural fix). | 2026-12-24 | [Activity rows, `[collapse]` header, head-tail view, and italic thinking](#activity-rows-collapse-header-head-tail-view-and-italic-thinking) | ✅ |
| D4 | Keep `internal/viewport` a flat line buffer and track assistant Markdown (including `streamingBlock`) and compaction/branch markers as `textBlock` entries alongside activity groups, semantic entries, and user messages in one shared `rebuildTranscriptLocked` pipeline; plumb 21 Pi tokens through `internal/theme.Tokens` with nil fallbacks (leaving syntax-highlighted code, diff backgrounds, and pre-colored RPC chrome unchanged) and drive `/theme` live preview through `App.previewTheme` without mutating `themeSetting` or `settings.json` until `Enter`. The required 200-message preview Go benchmark against the 50 ms frame-budget threshold remains deferred verification (designer decision; structural fix). | 2026-12-24 | [Transcript source blocks and shared rebuild](#transcript-source-blocks-and-shared-rebuild), [Theme token plumbing and `/theme` live preview](#theme-token-plumbing-and-theme-live-preview), [Known parity limits](#known-parity-limits) | ✅ |
| D5 | **Designer revision narrowing PTY gate scope:** Gate full-screen main-session visual parity in `npm run storybook:check` via [`full-session-parity.mjs`](../../tools/storybook/full-session-parity.mjs) checking plain-text equivalence, absence of `> ` user prefix, `shell`/`$ ` and `read ` activity rows, thinking-text presence without raw `**` markers or `│` gutter, and direct native `userMessageBg` cell fill outside `palette-only-colors`; exclude welcome-header persistence, `[collapse]` click transitions, and italic SGR cell checks from the PTY script in favor of Go unit tests (designer revision; owner may overturn; structural fix). | 2026-12-24 | [Full-screen main-session visual parity gate](#full-screen-main-session-visual-parity-gate), [Known parity limits](#known-parity-limits) | ✅ |
