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

<!-- tillr: item id="item-native-tui-scrollable-welcome-header" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** On fresh session startup (and after session reset / `/new`), `pi-native-tui` populates the top of the scrollable viewport (`a.vp`) with the welcome logo and startup info block (tracked as a header block so `sessionState` updates, terminal resizes, and theme switches re-render it in place while keeping all `activityGroups`, `semanticEntries`, `streamingStart`, and scroll-anchor offsets accurate).
- **c2:** Sending the first user message appends below the welcome header rather than replacing it; as transcript lines grow past the viewport height, the welcome header scrolls up into scrollback history and becomes visible again when the user scrolls up to the top.
- **c3:** Text selection and hover hit-testing remain offset-accurate across the welcome header and all following messages.
- **c4:** Focused Go unit tests verify that the welcome header stays above the first sent message and is revealed by scrolling up after overflow, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

### Match Pi core user-message block rendering

Render user messages in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to match Original Pi (`forks/pi/packages/coding-agent/src/modes/interactive/components/user-message.ts`): a full-width `userMessageBg` shaded block with regular-weight `userMessageText` and clean horizontal padding, removing the bold yellow `> ` prefix.

<!-- tillr: item id="item-native-tui-user-message-parity" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** User messages render as a full-width shaded block using the active Pi theme's `UserMessageBg` and `UserMessageText` (wrapped to viewport width, padded to full width with `UserMessageBg`, regular weight, no `> ` prefix).
- **c2:** Changing theme via `/theme` or resizing the terminal re-renders existing user message blocks in place with updated width and theme colors while preserving scroll position and selection offsets.
- **c3:** Focused Go unit tests verify full-width `UserMessageBg` fill, absence of `> ` prefix, and resize/theme re-render, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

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

- **c1:** `ThemePalette` and the markdown/toolcard/semantic renderers consume the full active Pi theme token set (`text`, `muted`, `dim`, `accent`, `border`, `borderAccent`, `borderMuted`, `success`, `error`, `warning`, `selectedBg`, `userMessageBg`, `userMessageText`, `thinkingText`, `mdHeading`, `mdLink`, `mdCode`, `mdCodeBlock`, `mdListBullet`, `toolDiffAdded`, `toolDiffRemoved`) instead of hardcoded ANSI colors.
- **c2:** Applying a theme re-renders all existing transcript blocks (welcome header, user messages, assistant markdown, activity groups, thinking blocks, semantic entries) and chrome in place immediately while preserving scroll position.
- **c3:** Navigating up/down (or filtering) inside the `/theme` picker live-previews the currently highlighted theme across the entire screen; pressing `Enter` commits and persists `"theme"` to `<agentDir>/settings.json`, while pressing `Esc` restores the previously active theme without modifying `settings.json`.
- **c4:** Focused Go unit tests verify that switching themes visibly changes rendered transcript ANSI colors, scrolling in `/theme` live-previews each highlighted theme, `Esc` restores the previous theme without writing `settings.json`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor ./...)` passes.

### Add full-screen main-session visual parity gate to storybook

Close the visual-equivalence testing blind spot in `tools/storybook/` and `tests/tools/` by adding a real full-screen main-session transcript comparison between Original Pi and `pi-native-tui` that checks user-message background fill and text (no `> ` prefix), scrollable welcome header, `[collapse]` + `shell`/`read` activity rows, and italic thinking blocks.

<!-- tillr: item id="item-native-tui-full-session-visual-parity-gate" paths="tools/storybook/,tests/tools/,yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-scrollable-welcome-header,item-native-tui-user-message-parity,item-native-tui-activity-and-thinking-parity,item-native-tui-live-theme-preview-and-recolor" -->

- **c1:** `tools/storybook/` includes a full-screen main-session transcript parity check comparing Original Pi and `pi-native-tui` on the same multi-turn session (welcome header + user message block + activity group with `shell`/`read`/`thinking` + assistant markdown), asserting plain-text equivalence (no `> ` user prefix, `shell`/`$ ` and `read ` formatting, no raw `**` or `│` gutter in thinking blocks) AND presence of `userMessageBg` background styling on user message rows (not masked by `palette-only-colors`).
- **c2:** `npm run storybook:check` and `npm run test:tools` execute the new full-session parity gate and pass with zero unexpected diffs.
