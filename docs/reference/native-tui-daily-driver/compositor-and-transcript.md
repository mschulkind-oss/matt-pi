---
title: "Native TUI compositor, welcome header, and transcript rendering"
status: accepted
stage: CURRENT
verified: 2026-12-24
verified_commit: d34cde6112
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_blocks.go
  - yolo-packs/pi-native-tui/src/internal/viewport/
  - yolo-packs/pi-native-tui/src/internal/grid/
  - yolo-packs/pi-native-tui/src/internal/markdown/
tags: [pi, tui, native-tui, compositor, viewport, markdown, visual-parity, reference]
summary: "Proto 3 Bubble Tea v2 shell, O(1) internal/viewport, scrollable welcome header, shaded full-width user-message blocks, shared transcript source-block rebuild pipeline, and calm 24-bit streaming Markdown, diffs, and tool cards."
vantage:
  status-chip: true
---

# Native TUI compositor, welcome header, and transcript rendering

**Status:** Verified 2026-12-24 against `d34cde6112`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Activity presentation and mouse](activity-and-mouse.md), [Themes and live preview](themes.md), and [the scroll-stability reference](../scroll-stability.md).

---

## Invariants and one-writer rules

- **O(1) streaming and flat viewport buffer.** `cmd/pi-native-tui` keeps [`internal/viewport`](../../../yolo-packs/pi-native-tui/src/internal/viewport/) as a flat line buffer rather than using `bubbles/v2/viewport` (whose `SetContentLines` scans every line and resets `YOffset` on transient shrinks). Tail updates (`MutationUpdateTail`), header redraws, and transcript rebuilds preserve `!FollowEnd` scroll anchoring and never emit `\x1b[3J`.
- **Full-width literal user prompts and clipboard hygiene.** Sent, initial, and hydrated user messages render as tracked `userMessageEntry` blocks filled to full `cols` with `UserMessageBg` and regular-weight `UserMessageText` (no `> ` prefix). `appendUserPromptLocked` finalizes any active `streamingBlock` before appending, and `extractSelectedText` trims trailing spaces per line so background fill is never copied.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| Terminal TTY output | `tea.Program` (`ultraviolet` diff) | Only the Go process writes ANSI output to stdout. |
| Scrollback line buffer | `viewport.State` in `App` | Updated via `MutationAppendLines` / `MutationUpdateTail` / `MutationSetLines` / `MutationResize`; never cleared with `\x1b[3J`. |
| Welcome header (`0..welcomeLines`) and `App.welcomeLines` | `writeWelcomeHeaderLocked` under `a.mu` | Every insert, redraw, resize, theme update, and animation tick runs through one function that shifts all tracked blocks, hover, transcript selection, and `!FollowEnd` `ScrollTop` by `delta`. |
| Tracked blocks (`activityGroups`, `semanticEntries`, `userMessages`, `textBlocks`, `streamingBlock`) | `App` under `a.mu` (`append*`, `writeWelcomeHeaderLocked`, `rebuildTranscriptLocked`, `hydrateMessagesLocked`) | Serialized on Bubble Tea's `Update` loop; `hydrateMessagesLocked` clears all four slices and `streamingBlock` together. |

---

## How it works

### Hybrid `bubbletea/v2` compositor and terminal capabilities

[`cmd/pi-native-tui`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) initializes `tea.NewProgram` inside `App.Run()`, delegating terminal raw mode, input parsing, synchronized output, colon-delimited 24-bit SGR, styled underlines, OSC-8 hyperlinks, Kitty keyboard events, OSC-52 clipboard writes (`tea.SetClipboard`), bracketed paste (`tea.PasteMsg`), and terminal background detection (`tea.BackgroundColorMsg`) to `bubbletea/v2` (`ultraviolet`). [`internal/grid`](../../../yolo-packs/pi-native-tui/src/internal/grid/) remains untouched as the Proto 1 fallback, and [`internal/viewport`](../../../yolo-packs/pi-native-tui/src/internal/viewport/) manages scrollback and pinned chrome height independently of `tea.Program`.

### Scrollable welcome header

The startup logo and session info banner live at lines `0..welcomeLines-1` of `a.vp` ([`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)) rather than in an empty-state branch of `View`:

- **Content-driven height:** One blank line, the 5-row logo, one blank line, `pi · native-tui`, `model:`, `cwd:`, optional `session:` (present only when the session has a name), one blank line, key hints, and one closing blank line. Rows truncate to terminal width and never wrap, keeping the line count invariant across resizes, theme changes, and animation frames.
- **Launch shimmer that settles once:** `launchAnimTickMsg` animates up to `launchAnimMaxFrames` ([`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go)) and freezes on the settled frame once either the frame limit is reached or transcript lines appear below `welcomeLines`, never replaying on later redraws, `/new`, or `/resume`. The logo keeps its fixed 24-bit gradient across themes; info rows use the active palette.
- **Single header writer and session resets:** `writeWelcomeHeaderLocked` (guarded for live redraws by `redrawWelcomeHeaderLocked`) replaces `0..oldN` with `newLines` and shifts `activityGroups`, `semanticEntries`, `userMessages`, `textBlocks` (including any active `streamingBlock`), `hoverLine`, transcript `selStart`/`selEnd` (when `!selScreenMode`, clamping endpoints inside the old header), and `!FollowEnd` `ScrollTop` by `delta = newN - oldN`. It writes in `Init` and redraws on `handleSessionHydrated`, model selection/cycling, `handleResize`, and `/theme` confirmation. `/new` (`new_session` on `sendCh`, `finishNewSession`, `newSessionCancelled`) and `/resume` deliver `sessionHydratedMsg{reset: true}` so even zero-message sessions reset cleanly to the header while clearing selection, hover, and thinking state; startup hydration is not a reset so an initial prompt already on screen is preserved. Separator checks test `a.vp.LineCount() > a.welcomeLines` because the header already ends in a blank line.

### Shaded user-message blocks and transcript source-block rebuild

Sent, `InitialPrompt`, and hydrated user prompts render through [`user_message.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go), while assistant Markdown, compaction/branch markers, and direct shell blocks are tracked through [`transcript_blocks.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_blocks.go):

- **Normalized full-width shaded user blocks:** `normalizeUserMessage` strips ANSI escapes and control characters (preserving `\n`), normalizes `\r\n` to `\n`, expands tabs to spaces, trims surrounding whitespace, and drops empty prompts. `renderUserMessageLocked` wraps each source line at word boundaries, prepends left padding (dropping padding below 3 columns), fills every row (including blank source lines) to full `cols` with `UserMessageBg`, and draws regular-weight `UserMessageText` with no `> ` prefix. When visible, the scrollbar covers only the rightmost padding column. One unshaded blank separator line precedes the block when `a.vp.LineCount() > a.welcomeLines`.
- **Four tracked block kinds and streaming:** `transcriptBlocksLocked()` merges `activityGroups`, `semanticEntries`, `userMessages`, and `textBlocks` in ascending line order. A streaming reply is tracked via `App.streamingBlock` (`*textBlock`) with `Streaming: true` until `finalizeStreamingLocked` clears the pointer, leaving the settled block in `textBlocks`; `refreshTextBlockLocked` uses the O(1) `MutationUpdateTail` fast path when the block sits at the end of `a.vp` and falls back to `rerenderTranscriptLocked(false)` otherwise.
- **Shared rebuild and anchor settlement:** `rebuildTranscriptLocked(reset)` splices re-rendered blocks over `a.vp.Lines()`, preserving untracked lines verbatim and updating every block's `startLine`/`lineCount`. Activity toggles (`toggleAllActivityLocked`) and `Ctrl+T` pass `reset = true`; theme switches (`applyThemeLocked`) and width-changing resizes (`handleResize`, passing rebuilt lines inside `viewport.MutationResize.Lines`) pass `reset = false`, and height-only resizes skip re-rendering. `settleRebuildLocked` keeps `FollowEnd` untouched when following; otherwise `transcriptRebuild.lineAfter` preserves relative row offsets inside blocks (clamped to new block length) and shifts lines outside blocks by upstream deltas. Transcript selections (`!selScreenMode`) move with their lines and clear (ending any active drag) only if a selected endpoint's block row plain text (`rowTextOf`, ANSI and trailing spaces stripped) changed, keeping selections across theme changes while clearing them on rewraps. Hover clears on every rebuild.

### Calm 24-bit Markdown, diffs, and tool cards

[`internal/markdown`](../../../yolo-packs/pi-native-tui/src/internal/markdown/) parses GitHub-Flavored Markdown with `goldmark` and highlights fenced code blocks with `chroma/v2` in a restraint-first 24-bit palette:

- **Backtick-free streaming code blocks:** `TrimPartialClosingFence` strips trailing incomplete closing fence lines while `streaming` is true, and code blocks render on the terminal-native background with a left accent bar (`▎`) and a muted language/streaming header from the first streamed line.
- **Structured transcript elements:** Headings, nested lists, italic blockquotes, box-drawn GFM tables, inline code spans, and OSC-8 clickable `file://` links.
- **Diffs and tool cards:** Unified diffs use distinct subtle add/delete background and foreground tints; tool executions render as `▸`/`▾` collapsible `ToolCard` entries.

---

## Edge cases and failure modes

- **Unclosed streaming code fences:** `TrimPartialClosingFence` trims only trailing lines composed strictly of fewer fence characters than the opening fence, preventing premature closure or flicker without altering valid code lines.
- **Empty prompts and ultra-narrow terminals:** `normalizeUserMessage` returns `""` and appends nothing for empty prompts; below 3 columns (`cols < 3`), `renderUserMessageLocked` drops horizontal padding and wraps to `maxInt(1, cols)`.
- **Zero-message `/new` and cancelled or failed session switches:** `sessionHydratedMsg{reset: true}` rebuilds the viewport to the welcome header even when `len(messages) == 0`; a cancelled `new_session` or failed `GetMessages` preserves the current transcript and shows an error notice.
- **Prompt sent during streaming:** `appendUserPromptLocked` finalizes the active `streamingBlock` before appending so subsequent `text_delta` events never overwrite the user's message.

## What this does not cover

- **Literal user prompts (known Pi-core parity limit):** User message text is shown literally. Pi core's Markdown rendering inside user messages, folding of long or pasted input, and OSC 133 terminal prompt markers (for terminal-native prompt jumping) are not implemented.
- **Mermaid diagram rendering:** Kitty Graphics Protocol (`U=1`) placeholders and Unicode box-drawing Mermaid rendering remain deferred post-v1; Mermaid blocks render as fallback text.

---

## Current values

Verified at `d34cde6112`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Vendored Go dependencies | 23 modules under `vendor/` (`-mod=vendor`) | [`yolo-packs/pi-native-tui/src/go.mod`](../../../yolo-packs/pi-native-tui/src/go.mod) |
| Welcome header height | `13` lines (`14` with session name) | `renderWelcomeHeaderLocked` in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) |
| Launch shimmer frames | `14` | `launchAnimMaxFrames` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| User message wrap / padding / tab width | `cols - 2`, 1-col left pad (dropped for `cols < 3`), tab → `3` spaces | `normalizeUserMessage` & `renderUserMessageLocked` in [`user_message.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/user_message.go) |
| Default dark / light `UserMessageBg` | `#1C2430` / `#EEF3F8` | `DefaultPalette` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Default dark / light `UserMessageText` | `#E6EDF3` / `#1F2328` | `DefaultPalette` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) |
| Chroma styles & formatter | `github-dark` (dark), `github` (light), `terminal16m` | [`codeblock.go`](../../../yolo-packs/pi-native-tui/src/internal/markdown/codeblock.go) |
| Code / tool-card / inline-code bg | Terminal-native (`""`) | `bgCodeSurface`, `bgCodeHeader`, `bgToolCard`, `bgInlineCode` in [`palette.go`](../../../yolo-packs/pi-native-tui/src/internal/markdown/palette.go) |
| Diff add / delete bg (dark) | `#12261E` / `#2A1519` | `bgDiffAdd`, `bgDiffDel` in [`palette.go`](../../../yolo-packs/pi-native-tui/src/internal/markdown/palette.go) |
