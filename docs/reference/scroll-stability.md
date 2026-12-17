---
title: "Scroll stability — viewport anchoring while scrolled up"
status: accepted
stage: CURRENT
verified: 2026-12-17
verified_commit: 5cd3ecbbe
covers:
  - forks/pi/packages/tui/src/components/scroll-view.ts
  - forks/pi/packages/tui/src/layout.ts
  - forks/pi/packages/tui/src/tui.ts
  - forks/pi/packages/tui/src/tui-alt-screen.ts
  - forks/pi/packages/tui/src/tui-main-screen.ts
  - forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts
  - forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts
  - tests/perf/scroll-stability-chaos.test.mjs
tags: [pi, tui, scrolling, reliability, reference]
summary: "As-built reference for scroll-position anchoring while scrolled up, single-writer scroll and history-window invariants, mid-stream diagnostic deferral, and the 12-mutation chaos-matrix regression suite."
vantage:
  status-chip: true
---

# Scroll stability — viewport anchoring while scrolled up

**Status:** Verified 2026-12-17 against `5cd3ecbbe`.

While a user is scrolled up reading earlier transcript output, the viewport behaves as a stationary camera onto that passage until an explicit user action scrolls back to the bottom. Four cooperating components enforce this guarantee: `ScrollView` owns scroll offset and follow-end state, `layout` forwards viewport hints and applies anchor deltas, `Container` computes height deltas for lazy off-screen materialization, and `RoutineToolTranscriptContainer` pins the top of the rolling history window while `InteractiveMode` keeps mid-stream diagnostics out of the middle of the transcript.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Scroll offset & follow-end state | `forks/pi/packages/tui/src/components/scroll-view.ts` | `ScrollView`, `updateLayout`, `adjustScrollAnchor`, `scrollToEnd` |
| Viewport hint & anchor pass | `forks/pi/packages/tui/src/layout.ts` | `measureHeight`, `layoutComponent`, `VirtualScrollViewport` |
| Virtualization & anchor delta | `forks/pi/packages/tui/src/tui.ts` | `Container.renderVirtual`, `VirtualContainerLines`, `scrollAnchorDelta` |
| History-window pinning | `forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts` | `RoutineToolTranscriptContainer`, `pinnedWindowStartIndex`, `lastRenderedWindowStartIndex` |
| Mid-stream diagnostic deferral | `forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts` | `InteractiveMode`, `handleEventLoopLagWarning`, `pendingEventLoopLagWarning`, `ensureStrayOutputNotice` |
| Screen renderers | `forks/pi/packages/tui/src/` | `TuiAltScreen`, `TuiMainScreen` |
| Regression suite | `tests/perf/scroll-stability-chaos.test.mjs` | Scenarios 5, 5b, and 5c |

**Reads with:** [the self-profiling harness reference](self-profiling-harness.md) and [the interactive frame-budget design](../design/interactive-frame-budget.md).

---

## Terms

- **Follow-end mode** — the state in which a scroll viewport tracks the bottom of its content as new lines append; disabled when the user scrolls up and re-enabled only by an explicit user scroll-to-end action. Not a sticky flag that background layout shrinks may re-arm automatically.
- **Anchor line** — the content line positioned at the top row of the visible scroll viewport while follow-end mode is off; scroll stability keeps this line at the same screen row across concurrent mutations.
- **History window** — the bounded tail slice of transcript children rendered by default so long sessions stay fast; entries older than the window sit behind an older-history banner until loaded or pinned.
- **Scrollback wipe** — emitting the ANSI Erase Saved Lines sequence (`\x1b[3J`), which clears the host terminal's scrollback buffer and destroys whatever earlier output the user was reading in main-screen mode.

## Invariants and one-writer rules

1. **Stationary anchor while scrolled up.** In `TuiAltScreen`, while follow-end mode is off (`!scrollView.isFollowingEnd`), no concurrent mutation at or below the viewport — streaming text deltas, tool cards, turn settlement, new turns past the history window, warnings, notices, compaction summaries, extension widgets, or overlays — shifts the visible anchor line.
2. **No scrollback wipe during active reading.** `TuiAltScreen` never emits `\x1b[3J`. `TuiMainScreen` avoids triggering its `fullRender(true)` (`\x1b[2J\x1b[H\x1b[3J`) fallback when only tail lines change during a turn.
3. **Clean resume at the bottom.** Invoking `ScrollView.scrollToEnd()` (or scrolling explicitly to the end without `disableFollow`) re-arms follow-end mode, clears any temporary history-window pin, and trims the visible slice back to the configured history window.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `currentScrollTop` and `followingEnd` | `ScrollView` | `updateLayout()` may clamp `currentScrollTop` and apply `scrollAnchorDelta`, but never flips `followingEnd` from `false` to `true`. Only explicit user scroll methods (`scrollToEnd`, `scrollBy`, `scrollTo` without `disableFollow`, or `scrollToStart` when content fits) may re-arm `followingEnd`. |
| `pinnedWindowStartIndex` and `lastRenderedWindowStartIndex` | `RoutineToolTranscriptContainer` | Pinned on entry to `!viewport.followEnd` with no hard child ceiling; cleared immediately on `viewport.followEnd === true`, `clear()`, or explicit history-window controls (`setHistoryWindowLimit`, `loadOlderHistory`, `showAllHistory`, `resetHistoryWindow`). |
| `pendingEventLoopLagWarning` | `InteractiveMode` | Coalesced to the latest formatted warning during active streaming or auto-retry; flushed once at `agent_settled` (or `auto_retry_end` when not streaming). |

## How it works

### Viewport hint and anchor pass

During layout, both `measureHeight()` and `layoutComponent()` in `forks/pi/packages/tui/src/layout.ts` construct a `VirtualScrollViewport` (`{ scrollTop, viewportHeight, followEnd }`) from the `ScrollView` state and forward it to the scroll child's `renderVirtual()`. After laying out the child, `layoutComponent()` reads `scrollContentLines.scrollAnchorDelta`; if non-zero while `!node.state.isFollowingEnd`, it calls `ScrollView.adjustScrollAnchor(delta)` before `ScrollView.updateLayout()` clamps `currentScrollTop` and translates the child box by `previousScrollTop - node.state.scrollTop`.

### Uncapped history-window pinning

`RoutineToolTranscriptContainer.renderVirtual()` checks the incoming `VirtualScrollViewport`:

- When `!viewport.followEnd` and `pinnedWindowStartIndex` is unset, it pins `pinnedWindowStartIndex` to the current window start (`lastBuiltStructure?.startIndex ?? lastRenderedWindowStartIndex ?? resolveVisibleWindow().startIndex`). In `resolveVisibleWindow()`, if `pinnedWindowStartIndex` is earlier than the newly computed rolling `startIndex`, the pinned index wins so newly appended tail entries never evict older entries above `scrollTop`.
- When `viewport.followEnd` becomes `true` while a pin is active, it clears `pinnedWindowStartIndex` and invalidates `lastRenderedVirtual`, `visibleWindowCache`, `transcriptVersionCache`, and `structuralVersionCache` so the next render immediately trims the transcript back to `historyWindowLimit`.

> [!WARNING]
> Do not drop `lastRenderedWindowStartIndex` or skip clearing `lastRenderedVirtual` on unpin. `touch()` clears `lastBuiltStructure` when `addChild()` runs after a view-only scroll in `TuiAltScreen`; without `lastRenderedWindowStartIndex`, pinning falls back to the post-append window start and shifts the viewport. Without clearing `lastRenderedVirtual`, the unpinned render reuses the stale pinned `VirtualLineSource` until the next content mutation.

### Lazy materialization and anchor compensation

When a `Container` exceeds its lazy child-count threshold and receives a `VirtualScrollViewport`, `Container.renderVirtual()` keeps height estimates for off-screen stale children and materializes only the visible viewport plus an overscan margin (roughly two viewports, with a small fixed floor).

- When `!viewport.followEnd` and a newly materialized child whose `offsets[index] < viewport.scrollTop` changes height relative to its previous estimate, `Container.updateVirtualChildRenders()` adds `entry.height - oldHeight` to `scrollAnchorDelta` and propagates any nested `VirtualLineSource.scrollAnchorDelta` upward to `layoutComponent()`.
- Cached off-screen rendered line arrays are evicted via an O(1) LRU set capped at a bounded entry count, while keeping exact measured heights in `virtualChildRenders` so uncapped history pinning stays memory-bounded without losing layout stability.

### Transient shrink protection

Turn settlement briefly shrinks content height (for example, removing `streamingComponent` before inserting the finalized `AssistantMessageComponent`). `ScrollView.updateLayout()` clamps `currentScrollTop` to `[0, maxScrollTop]` when `!followingEnd` without ever setting `followingEnd = true`.

> [!WARNING]
> Never re-arm `followingEnd = true` inside `ScrollView.updateLayout()` when `currentScrollTop === maxScrollTop`. A transient shrink that momentarily brings `maxScrollTop` down to `currentScrollTop` silently re-attaches a scrolled-up user to the bottom on the very next append.

### Mid-stream diagnostic deferral and tail-only notices

- `InteractiveMode.handleEventLoopLagWarning()` checks whether the session is streaming (`session?.isStreaming || streamingComponent !== undefined`) or retrying (`isAutoRetrying || session?.isRetrying`). If so, it stores the latest formatted warning in `pendingEventLoopLagWarning` instead of mutating `chatContainer`, and flushes it once on `agent_settled` (or `auto_retry_end` when no longer streaming).
- `InteractiveMode.ensureStrayOutputNotice()` appends the dismissible `StrayOutputNoticeComponent` at the tail of `chatContainer` via `addChild()`. `showWarning()`, `showError()`, and `showStatus()` likewise append at the tail or in the status container.

> [!WARNING]
> Never splice notices or warnings ahead of `streamingComponent` in `chatContainer`. Splicing above the tail mutates lines above `prevViewportTop`, which shifts scrolled-up alt-screen content and triggers `TuiMainScreen`'s `fullRender(true)` (`\x1b[3J`) fallback.

### Alt-screen vs. main-screen contract

- **`TuiAltScreen`** renders into the alternate screen buffer, never emits `\x1b[3J`, and enforces full exact anchor invariance across all 12 mutation categories.
- **`TuiMainScreen`** renders into the terminal's primary scrollback buffer and is not a virtualized scroll view. It still issues `fullRender(true)` (`\x1b[2J\x1b[H\x1b[3J`) if lines above `prevViewportTop` change (`firstChanged < prevViewportTop` or deleted lines pull the viewport up). Keeping mid-stream updates strictly at the tail preserves terminal scrollback during active turns.

## Edge cases and failure modes

- **Empty transcript or content shorter than viewport:** `scrollTop` stays `0` and no history pinning occurs.
- **Explicit `/clear`, session reload, or history-window controls:** `clear()`, `setHistoryWindowLimit()`, `loadOlderHistory()`, `showAllHistory()`, and `resetHistoryWindow()` all clear `pinnedWindowStartIndex` and `lastRenderedWindowStartIndex` so intentional resets take effect immediately.
- **Terminal resize while scrolled up:** Changing terminal width re-wraps lines; `ScrollView` preserves `isFollowingEnd === false`, does not jump `scrollTop` to `0` or the bottom, emits no `\x1b[3J`, and keeps the viewport anchored near the pre-resize region.
- **Repeated event-loop lag warnings in one turn:** Coalesced in `pendingEventLoopLagWarning` so `chatContainer` receives at most one warning when the turn settles.

## What this does not cover

- Keyboard or mouse scroll bindings, wheel acceleration, and scrollbar styling.
- Redesigning `TuiMainScreen` into a full virtualized scroll viewport.
- Preserving exact scroll position across an explicit user-triggered `/clear` or session switch (those reset history by intent).

## Chaos-matrix verification

`tests/perf/scroll-stability-chaos.test.mjs` runs permanently in `npm test` (via `npm run test:perf`) against the real `TuiAltScreen`, `TuiMainScreen`, `InteractiveMode`, and extension components using a headless in-memory terminal. It covers three scenarios:

- **Scenario 5 (12-mutation chaos matrix in `TuiAltScreen`):** Populates a mixed transcript past `historyWindowLimit`, scrolls up into mid-history (`!isFollowingEnd`), records the visible viewport slice, and fires all 12 mutation categories in sequence:
  1. Streaming assistant text deltas growing across wrapped lines.
  2. Tool execution start, partial update, end, and routine tool grouping.
  3. Turn completion with transient content-height shrink.
  4. Appends far past `historyWindowLimit`.
  5. `showWarning`, `showError`, and `showStatus`.
  6. Repeated `handleEventLoopLagWarning` mid-stream and at idle.
  7. Stray stdout/stderr notice show and dismiss mid-stream and at idle.
  8. Compaction and branch summary entries.
  9. `pi-subagents` `SubagentFleetStatus` widget growth and shrink.
  10. `pi-background-tasks` status widget appear, tick, and disappear.
  11. `footer` multi-row growth and shrink.
  12. Overlay open and dismiss.

  After every step, it asserts zero visible line drift, `isFollowingEnd === false`, and zero `\x1b[3J` sequences; after `scrollToEnd()`, it asserts `isFollowingEnd === true`, `pinnedWindowStartIndex === undefined`, and visibility of the latest appended message.
- **Scenario 5b (terminal resize while scrolled up):** Resizes narrower and wider while `!isFollowingEnd`, asserting `isFollowingEnd === false`, `scrollTop > 0`, zero `\x1b[3J`, and anchor-region proximity.
- **Scenario 5c (`TuiMainScreen` guard):** Exercises mid-stream coalesced lag warnings, tail streaming deltas, footer invalidation, status updates, and `agent_settled` flush in regular mode, asserting zero `\x1b[3J` output and single post-settlement flush.

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-SS1 | Full anchor invariance across all 12 mutation categories is guaranteed in `TuiAltScreen`; `TuiMainScreen` keeps a no-`\x1b[3J` / deferred-diagnostics guard for tail-only updates rather than being rewritten into a virtual scroll view. |
| OQ-SS2 | `pinnedWindowStartIndex` stays uncapped while `!followEnd` (relying on `Container.renderVirtual`'s LRU cache to bound memory) and trims back to `historyWindowLimit` immediately on `scrollToEnd()`, preventing any secondary eviction jump while reading. |

## Current values

Verified at `5cd3ecbbe`. The prose above explains what each of these is for; this table is the only place the numbers themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Lazy virtualization threshold | `32` children | `VIRTUAL_LAZY_THRESHOLD` in `forks/pi/packages/tui/src/tui.ts` |
| Virtual off-screen LRU cache cap | `256` cached children | `VIRTUAL_LRU_MAX_CACHED` in `forks/pi/packages/tui/src/tui.ts` |
| Virtual overscan margin | `max(2 × viewportHeight, 100)` rows | `Container.updateVirtualChildRenders` in `forks/pi/packages/tui/src/tui.ts` |
| Default older-history page size | `100` entries | `DEFAULT_TRANSCRIPT_HISTORY_PAGE` in `forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts` |
| Auto scrollbar hide delay | `1000` ms | `ScrollView` constructor in `forks/pi/packages/tui/src/components/scroll-view.ts` |
| Chaos-matrix fixture sizing | `64` initial entries, `historyWindowLimit = 30`, `40` tail appends | `tests/perf/scroll-stability-chaos.test.mjs` |
