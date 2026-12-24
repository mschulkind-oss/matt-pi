---
title: Native TUI Main-Session Visual Parity & Full-Screen Gate
status: settled
created: 2026-12-23
---

# Native TUI Main-Session Visual Parity & Full-Screen Gate

## Goal

Make the `pi-native-tui` main session transcript visually and functionally equivalent to Original Pi (`forks/pi/packages/coding-agent`) across every visible difference exposed in side-by-side screenshots, and close the visual-testing blind spot that allowed them to ship unnoticed.

## Observed Divergences (Original Pi vs `pi-native-tui`)

1. **Welcome header vanishes on first message:** `renderEmptyStateLocked` in `app.go` only renders when `a.vp.LineCount() == 0`, so sending the first message deletes the logo/info banner instead of keeping it at the top of scrollback.
2. **User message block:** Original Pi (`user-message.ts`) renders a full-width `userMessageBg` shaded block with regular-weight `userMessageText` and no prefix. `pi-native-tui` renders a bold yellow `> ` prefix with no background fill.
3. **Activity row categories, colors, descriptions, and `[collapse]` header:** Original Pi (`activity-row.ts`, `activity-summary.ts`, `routine-tool-transcript.ts`) shows the `[collapse]` group header row when expanded (`10:16:56 PM [collapse] · 3 calls · ...`), uses category `shell` (not `bash`) with `$ <cmd>` descriptions, prefixes file rows with `read ` / `write ` / `edit ` (including line ranges like `read roadmap.md:1-60`), uses theme `accent` / `muted` category colors (not bright blue), and keeps resting `head-tail` rows visible instead of collapsing immediately into one summary line.
4. **Thinking block rendering:** Original Pi renders expanded/inline thinking blocks as italic `thinkingText` rendered markdown (no raw `**...**` markers, no `│` left gutter bar, no dimmed-out truncation tail). `pi-native-tui` renders a `│` left gutter bar with raw unparsed `**...**` markers and non-italic white text.
5. **Visual QA blind spot:** `npm run storybook:check` only diffed isolated synthetic formatters and picker overlays under a global `palette-only-colors` allow-list; it never compared real Original Pi vs `pi-native-tui` full-screen main-session transcripts (user message background fill, welcome header persistence, `[collapse]` header, `shell`/`read` row formatting, and italic thinking markdown).

## Work Streams

### Keep startup logo and info banner in scrollable transcript history

Move the startup logo and info banner in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` from the `a.vp.LineCount() == 0` empty-state branch into a real top-of-transcript header block stored in the scrollable viewport (`a.vp`), so sending the first message appends naturally beneath it and scrolling up reveals it.

The rules below are the designer's decisions of 2026-12-24, not owner rulings; the owner may overturn any of them. "Header" means the block of lines at the top of `a.vp` holding the logo and startup info. Function names are in `app.go` unless another file is given.

1. **Height follows content, never the viewport.** The header is one blank line, the 5-row logo, one blank line, the `pi · native-tui`, `model:` and `cwd:` rows, the `session:` row when the session has a name, one blank line, the key-hint row, and one closing blank line: 13 lines, or 14 with a session name. Drop the `vh >= 11` gate and the padding to `vh` that `renderEmptyStateLocked` applies today; `View` already pads a short transcript with blank rows. Rows are truncated to the terminal width, never wrapped. Resizes, theme switches, and animation frames therefore keep the line count, and only the `session:` row appearing or disappearing changes it. On a terminal too short for the whole header, normal follow-the-end scrolling shows its last rows and the logo is reached by scrolling up.
2. **The logo shimmer stays, then freezes.** Keep the existing startup animation: `launchAnimTickMsg` every 45 ms up to `launchAnimMaxFrames` (`theme.go`), redrawing the header in place. Replace the `a.vp.LineCount() > 0` stop condition with "the transcript has lines below the header". When either limit is reached, set `launchAnimFrame` to `launchAnimMaxFrames`, redraw once so the logo rests on its settled frame, and stop ticking. Later redraws, including after `/new` and `/resume`, use the settled frame and never replay the animation. The logo keeps its fixed gradient in every theme; the info rows use the active palette.
3. **One function writes the header and shifts everything below it.** Record the header's line count on `App` (the header always starts at line 0) and route every insert and redraw through one function. With `delta` = new count − old count, it replaces the old header lines and adds `delta` to every position at or below the old header end: each `activityGroup.startLine`, each `semanticEntry.startLine`, `streamingStart` when it is not `-1`, `hoverLine`, and the `selStart` / `selEnd` lines of a transcript selection (not one made in screen mode, `selScreenMode`). A selection endpoint inside the header is clamped to the new header. `ScrollTop` follows `updateActivityGroupLocked`: untouched while `FollowEnd` is true; otherwise read before the mutation, shifted by `delta` when it was below the header, clamped to the header when it was inside, and restored with `ScrollTo(..., true)`. `internal/viewport` stays a flat line buffer and needs no block type.
4. **When it is written.** `NewApp` leaves the viewport empty; `Init` inserts the header, above any lines already appended. Redraw it after each write to `sessionState` (`handleSessionHydrated` and the model picker), in `handleResize` once `a.cols` is updated, and after each `applyThemeLocked` call made while the app is running. `hydrateMessagesLocked` puts it back at the top of the new viewport before adding messages, so resumed sessions have it too, as in Original Pi, whose `headerContainer` sits above the chat (`interactive-mode.ts`). Remove the empty-state branch in `View`.
5. **`/new` must reset the transcript.** Today `/new` only sends `new_session` and leaves the old transcript on screen. Keep that call on the outbound queue, so a prompt typed afterwards cannot overtake it. If it succeeds and the response's `cancelled` is false, fetch state and messages and deliver a `sessionHydratedMsg` marked as a reset; if it is cancelled, change nothing; if it fails, show the error and keep the transcript. A reset rebuilds the transcript even when there are zero messages, which `handleSessionHydrated` skips today. `/resume` is also a reset. Startup hydration is not, so it cannot erase an initial prompt already on screen. A reset also clears the selection, hover, and `activeThinkingIdx`.
6. **"Empty" now means nothing below the header.** The checks that add a blank separator when `a.vp.LineCount() > 0` (the initial prompt in `Init`, `appendCustomMessageLocked`, and the user and assistant cases of `hydrateMessagesLocked`) compare against the header's line count instead, because the header already ends in a blank line. `hydrateMessagesLocked` sets `streamingStart` to `-1`, not `0`, since line 0 now belongs to the header.

<!-- tillr: item id="item-native-tui-scrollable-welcome-header" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** On fresh session startup (and after session reset / `/new`), `pi-native-tui` populates the top of the scrollable viewport (`a.vp`) with the welcome logo and startup info block (tracked as a header block so `sessionState` updates, terminal resizes, and theme switches re-render it in place while keeping all `activityGroups`, `semanticEntries`, `streamingStart`, and scroll-anchor offsets accurate), following rules 1–6 above.
- **c2:** Sending the first user message appends below the welcome header rather than replacing it; as transcript lines grow past the viewport height, the welcome header scrolls up into scrollback history and becomes visible again when the user scrolls up to the top.
- **c3:** Text selection and hover hit-testing remain offset-accurate across the welcome header and all following messages.
- **c4:** Focused Go unit tests verify that the welcome header stays above the first sent message and is revealed by scrolling up after overflow; that its line count is the same across viewport heights, widths, themes, and animation frames; that the animation ends on the settled frame, both at its frame limit and when a message arrives first; that a `session:` row appearing while the user is scrolled up keeps the same line at the top of the screen and keeps activity-row clicks on target; and that `/new` leaves only the header while a cancelled `/new` changes nothing; and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

### Match Pi core user-message block rendering

Render user messages in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to match Original Pi (`forks/pi/packages/coding-agent/src/modes/interactive/components/user-message.ts`): a full-width `userMessageBg` shaded block with regular-weight `userMessageText` and clean horizontal padding, removing the bold yellow `> ` prefix.

<!-- tillr: item id="item-native-tui-user-message-parity" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** User messages render as a full-width shaded block using the active Pi theme's `UserMessageBg` and `UserMessageText` (wrapped to viewport width, padded to full width with `UserMessageBg`, regular weight, no `> ` or `❯ ` prefix). A sent message, a replayed history message, and the command-line initial prompt all use the same renderer.
- **c2:** Changing theme (via `/theme` or a terminal background change) or terminal width re-renders existing user message blocks in place with updated width and theme colors. The scroll position and text selection follow the rules under **Scroll position** and **Selection** below.
- **c3:** Focused Go unit tests verify full-width `UserMessageBg` fill, absence of a prefix on all three paths, theme and width re-render, scroll and selection behavior with a block above and at the top of the viewport, correct block positions after an activity group above a user message changes height, and a message sent while a reply is streaming, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

The rules below are the designer's decisions, not owner rulings; the owner may overturn any of them. Nothing here is built yet.

**Tracking a message.** The viewport keeps holding plain lines and learns nothing about messages. The app records each user message as a *transcript block*: the source of a rendered region plus the line where it starts and its line count. Activity groups and semantic entries (extension-supplied transcript items) are already tracked this way, and `transcriptBlocksLocked` in `app.go` lists both. User messages become a third kind in that list, storing their unwrapped text. The list is cleared wherever the other two are cleared, and every edit that shifts later blocks, including `updateActivityGroupLocked`, shifts user messages too. The welcome header and live-theme items add their blocks to this same list. If one of them lands first, extend its version rather than adding a second mechanism.

**What re-renders.** Move the rebuild loop now inside `toggleAllActivityLocked` into one shared function, called by that toggle, by `applyThemeLocked`, and by `handleResize` when the width changes. It re-renders every tracked block, not only user messages, and keeps all other lines as they are. Only the toggle resets expansion state; a theme or width change must not collapse anything. Assistant markdown is not tracked today, so it keeps its old wrapping and colors until the live-theme item tracks it. A height-only resize re-renders nothing. On a width change, build the new lines first and pass them in `MutationResize.Lines`, so the viewport never clamps the scroll position against the old lines.

**Scroll position.** Keep the toggle's existing rule. While following the end, stay at the end. Otherwise the top visible line is the anchor: if it is outside every block, it moves by the lines added or removed above it; if it is inside a block, it keeps its row offset within that block, limited to the block's last row. A re-render never turns follow-end on.

**Selection.** Applies to selections made in the transcript; a selection over the rest of the screen is left alone. Each endpoint moves with its line as above and keeps its column. If an endpoint is inside a block and the text of its row changed (compared without styling or trailing spaces), clear the selection and end any drag in progress, because the old column no longer names the same text. A theme change therefore keeps a selection in a user message, while a resize that rewraps the selected row clears it. A re-render also clears the hover highlight, which the next mouse movement restores.

**Copied text.** Remove trailing spaces from each copied line in `extractSelectedText`, so the block's fill is never copied.

**Sending during a reply.** Streaming updates replace everything from the start of the reply to the end of the transcript, which today erases a message sent mid-reply. Before adding a user message, call `finalizeStreamingLocked`. Text already streamed stays above the message and the rest of the reply continues below it.

**Layout.** Trim leading and trailing whitespace from the message and add nothing if it is then empty. Strip escape sequences and control characters, and turn each tab into three spaces as Pi core does; `SanitizeTranscriptText` is unsuitable because it joins lines. Wrap each source line at word boundaries, breaking words that are too long, to the terminal width minus two. Give each row one column of padding on the left and fill to the full terminal width; below three columns, drop the padding. Blank source lines become filled blank rows. When the scrollbar is visible it covers only the last column, which is padding. Put one unshaded blank line before the block when the transcript is not empty; that line is not part of the block.

**Text color.** Add `UserMessageText` to `ThemePalette` and load it from `userMessageText` in `paletteFromTheme`. The `DefaultPalette` fallbacks are `#E6EDF3` for dark and `#1F2328` for light, the same values as its default text color (`NotifyFg`). A missing or unresolvable token keeps the fallback, like every other token.

**Not in this item.** Message text is shown literally. Pi core also renders markdown in user messages, folds long or pasted input, and emits terminal prompt markers (OSC 133 escape sequences, which let a terminal jump between prompts). Those remain known differences.

### Match Pi core activity rows, `[collapse]` header, head-tail view, and italic thinking blocks

Align `yolo-packs/pi-native-tui/src/internal/markdown/toolcard.go` and `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` with Original Pi's `activity-row.ts`, `activity-summary.ts`, `routine-tool-transcript.ts`, and `assistant-message.ts` so activity groups and thinking blocks look indistinguishable from Original Pi.

<!-- tillr: item id="item-native-tui-activity-and-thinking-parity" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** Activity rows match Original Pi's categories, descriptions, and theme colors: bash tool calls use category `shell` with `$ <cmd>` descriptions (not `bash` without `$ `), file operations prefix `read <path>[:start-end]` / `write <path>` / `edit <path>`, and category labels use the active Pi theme's accent/muted colors rather than hardcoded bright blue.
- **c2:** Expanded (`inspect` / `full`) activity groups render Original Pi's `[collapse]` summary header row above the child rows (`<time> [collapse] · N calls · ...`, clickable to collapse), and resting mode matches Original Pi's `head-tail` presentation instead of hiding live/recent rows behind a bare summary line.
- **c3:** Thinking blocks render as clean italic `thinkingText` markdown (parsing `**headings**` / inline markdown without leaving raw `**` asterisks, removing the `│` left gutter bar and dimmed truncation fade).
- **c4:** Focused Go unit tests cover `shell`/`read`/`write`/`edit` row formatting, `[collapse]` header rendering and click-to-collapse, resting `head-tail` rows, and italic markdown thinking rendering, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

### Wire full-screen theme tokens and live preview in `/theme` picker

Make Pi themes actually recolor the entire `pi-native-tui` display (chrome, markdown headings/code/links/bullets, user messages, activity rows, thinking blocks, semantic surfaces) and live-preview each theme as the user scrolls through `/theme` (reverting to the prior theme on `Esc`, persisting on `Enter`).

<!-- tillr: item id="item-native-tui-live-theme-preview-and-recolor" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** `ThemePalette` and the markdown/toolcard/semantic renderers consume the full active Pi theme token set (`text`, `muted`, `dim`, `accent`, `border`, `borderAccent`, `borderMuted`, `success`, `error`, `warning`, `selectedBg`, `userMessageBg`, `userMessageText`, `thinkingText`, `mdHeading`, `mdLink`, `mdCode`, `mdCodeBlock`, `mdListBullet`, `toolDiffAdded`, `toolDiffRemoved`) instead of hardcoded ANSI colors, following the token table below. The existing hardcoded colors stay only as the fallback for a token the theme does not set.
- **c2:** Applying a theme re-renders all existing transcript blocks (user messages, assistant markdown including a reply still streaming, compaction and branch markers, activity groups, thinking blocks, semantic entries) and the chrome that `pi-native-tui` draws itself, in place and immediately, while preserving scroll position and each activity group's expansion state. The welcome header recolors too, wherever it is drawn when this item is built. The mechanism is the source-block model below, which this item owns.
- **c3:** Navigating (keys or mouse wheel) or filtering inside the `/theme` picker live-previews the currently highlighted theme across the entire screen; pressing `Enter` on a theme commits it and persists `"theme"` to `<agentDir>/settings.json`, while closing the picker any other way (such as `Esc` or `Ctrl+C`) restores the previously active theme without modifying `settings.json`. The preview rules below settle the edge cases.
- **c4:** Focused Go unit tests verify that switching themes visibly changes rendered transcript ANSI colors, scrolling in `/theme` live-previews each highlighted theme, `Esc` restores the previous theme without writing `settings.json`, and the cases listed under "Tests and measurement" below hold; `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

The rest of this section is the design seat's decision on how to build c1–c4, not an owner ruling; the owner may overturn it.

**Source-block model (c2).** Before this item, the viewport (`internal/viewport`) holds finished ANSI lines, and only activity groups and semantic entries keep the data needed to draw them again (`transcriptBlocksLocked` in `app.go`). Every other transcript line loses its source once appended. This item closes that gap in `app.go`; `internal/viewport` needs no new mutation.

- Add a *text block* (coined here): a record of one non-activity transcript entry, holding its `startLine`, its `lineCount`, and a render function that draws it from its source text at a given width using the current `a.palette`. Keep these in `App.textBlocks`, and return them from `transcriptBlocksLocked` with the activity groups and semantic entries, in line order.
- Create a text block wherever `app.go` appends a user prompt (`appendUserPromptLocked`, the `InitialPrompt` path in `Init`, and the `user` case of `hydrateMessagesLocked`), assistant markdown (streamed and hydrated), or a `compactionSummary` / `branchSummary` marker. Thinking blocks are already activity cards and need no text block. Blank separator lines stay outside every block and are copied unchanged. Lines passed to the exported `AppendTranscriptLines` have no known source and also stay unchanged.
- Move the splice-and-anchor loop out of `toggleAllActivityLocked` into a shared helper that re-renders a chosen set of blocks. The helper updates the start of **every** tracked block, including the ones it does not re-render, and applies one `MutationSetLines`. `toggleAllActivityLocked` resets expansion state and then re-renders activity groups and semantic entries, as it does today. A theme change re-renders all blocks and must not call `reset`.
- Keep the existing scroll rule. When following the end, stay at the end. Otherwise, if the top visible line is inside a block, keep its row within that block (clamped to the new length); if it is outside, shift it by the line-count change above it. Blocks render at `a.cols`, so at an unchanged width a theme change alters colors and not line counts.
- Any update to a single block (including `updateActivityGroupLocked`) replaces exactly that block's own lines and shifts every tracked block after it. Keep the `MutationUpdateTail` fast path when the block is last.
- Track a streaming reply as a text block from its first `text_delta`. Point `App` at that block in place of `streamingStart` and `streamingText`, and render it with `Streaming: true` until `finalizeStreamingLocked` clears the pointer; the block itself stays. A prompt sent while a reply streams then keeps its own lines. Today the next delta overwrites it, because the update replaces everything from `streamingStart` to the end.
- `hydrateMessagesLocked` clears `textBlocks` and the streaming pointer along with the other transcript state.
- Call the re-render from the end of `applyThemeLocked`, so startup, `tea.BackgroundColorMsg`, preview, confirm, and cancel all share one path.

**Working beside the sibling items.** The welcome-header and user-message items may land before or after this one, so neither order may be assumed. While the welcome header is still drawn by `renderEmptyStateLocked`, it already takes the current palette on every frame and needs no block. If a sibling has already added a tracked record for its block, return that record from `transcriptBlocksLocked` instead of adding a second one. If this item lands first, the siblings register their blocks as text blocks. This item keeps the current user-prompt layout and only changes its colors; the shaded full-width layout belongs to the user-message item. Re-rendering on terminal resize also stays with the siblings, which can call the same helper.

**Token plumbing (c1).** Add a package `internal/theme` with a `Tokens` struct: one `color.Color` field per token in c1, where nil means "not set by the theme". `paletteFromTheme` fills it, and `ThemePalette` carries it. `markdown.Options` and `semantic.Options` each gain a `Tokens` field, and `RenderToolCardWithOptions` and `FormatActivityRowWithLight` each gain a `Tokens` parameter. A nil token keeps the renderer's current dark or light color, so callers that pass no tokens, such as `cmd/storybook-runner`, produce unchanged output.

| Token | Drives |
| :--- | :--- |
| `text`, `muted` | Body text and secondary text in the markdown, activity-row, and semantic renderers |
| `dim` | The settled code-block bar and the tool-output gutter (`fgAccentSettled`) |
| `accent` | Streaming and running accents, the activity category label, and the semantic accent |
| `border` | The semantic renderer's borders |
| `borderMuted` | Markdown table, quote, and rule lines, plus the existing `BorderFg` chrome |
| `borderAccent` | The compaction and branch markers (Original Pi uses this token for the compaction label in `tree-selector.ts`) |
| `success`, `error`, `warning` | Status colors in the markdown and semantic renderers |
| `selectedBg` | The semantic selected row, plus the existing selection and hover backgrounds |
| `userMessageText`, `userMessageBg` | User prompt text now; the background is loaded here and painted by the user-message item |
| `thinkingText` | The body of an expanded thinking card |
| `mdHeading`, `mdLink`, `mdListBullet` | Headings, links, and list markers |
| `mdCode`, `mdCodeBlock` | Inline code, and code-block text that has no syntax lexer |
| `toolDiffAdded`, `toolDiffRemoved` | Added and removed diff text in the markdown and semantic renderers |

Three things keep their current colors: syntax-highlighted code, which follows the terminal's dark or light background; diff backgrounds; and lines that arrive already colored from the Pi process (`setHeader`, `setFooter`, `setWidget`, and remote overlays). The frontend has no source for that last group.

**Preview rules (c3).** Add `App.previewTheme`, empty when no preview is active. `applyThemeLocked` uses it when set and `App.themeSetting` otherwise, so `themeSetting` still changes only at startup and on confirm, and a background-color report during a preview does not end the preview.

- The picker opens with the cursor on the active theme, as Original Pi's `theme-selector.ts` does. If the active setting is not in the list, the cursor starts on the first row. Opening the picker never changes colors.
- After each `pickerOverlay.Update` on the theme picker, from `handlePickerKey` or from the `tea.MouseWheelMsg` case in `Update`, compare the highlighted item with the one before the update. If it changed, preview the new one. If the filter now matches nothing, clear the preview.
- `Esc` with filter text clears the filter first, as in every picker, and the preview follows the highlight. The next `Esc` closes the picker.
- Closing without a selection clears `previewTheme` and reapplies the active theme. That covers `Esc`, `Ctrl+C`, `Enter` with no matches, and another picker replacing this one in `handlePickerLoaded`. None of these calls `writeThemeSetting`.
- `Enter` on a theme sets `themeSetting`, clears `previewTheme`, applies the theme, and then calls `writeThemeSetting`. A failed write keeps today's behavior: the theme stays applied for the session and a notice says it was not saved.

**Tests and measurement (c4).** Beyond the cases named in c4, cover:

- a theme change recolors a user prompt, settled assistant markdown, a streaming reply, an activity group, and a semantic entry, in both live and hydrated transcripts;
- the scroll position and an individually expanded activity group survive a theme change while scrolled up;
- expanding an activity group above a text block, then changing theme, leaves every line in its correct place;
- a prompt sent while a reply streams survives the next `text_delta`;
- mouse-wheel preview, an empty filter result, `Ctrl+C`, and a `tea.BackgroundColorMsg` during preview.

A theme change re-renders the whole transcript synchronously, as `Ctrl+O` already does for activity groups. Add a Go benchmark of one preview step over a hydrated 200-message session and report its result in the commit body, next to the 50 ms jank threshold in the [frame-budget reference](../reference/interactive-frame-budget.md#current-values). The number is recorded and does not block this item; if it exceeds the threshold, say so in the commit body so that deferring off-screen blocks can be filed as separate work.

### Add full-screen main-session visual parity gate to storybook

Close the visual-equivalence testing blind spot in `tools/storybook/` and `tests/tools/` by adding a real full-screen main-session transcript comparison between Original Pi and `pi-native-tui` that checks user-message background fill and text (no `> ` prefix), scrollable welcome header, `[collapse]` + `shell`/`read` activity rows, and italic thinking blocks.

<!-- tillr: item id="item-native-tui-full-session-visual-parity-gate" paths="tools/storybook/,tests/tools/,yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-scrollable-welcome-header,item-native-tui-user-message-parity,item-native-tui-activity-and-thinking-parity,item-native-tui-live-theme-preview-and-recolor" -->

- **c1:** `tools/storybook/` includes a full-screen main-session transcript parity check comparing Original Pi and `pi-native-tui` on the same multi-turn session (welcome header + user message block + activity group with `shell`/`read`/`thinking` + assistant markdown), asserting plain-text equivalence (no `> ` user prefix, `shell`/`$ ` and `read ` formatting, no raw `**` or `│` gutter in thinking blocks) AND presence of `userMessageBg` background styling on user message rows (not masked by `palette-only-colors`).
- **c2:** `npm run storybook:check` and `npm run test:tools` execute the new full-session parity gate and pass with zero unexpected diffs.
