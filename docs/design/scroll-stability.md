---
title: "Scroll position stays anchored while scrolled up — under every concurrent mutation"
date: 2026-12-17
status: accepted
stage: BUILT
next: "Graduate scroll-stability.md to a system doc now that core fixes and the permanent 12-mutation chaos-matrix test are live in npm test."
tags: [pi, tui, scrolling, reliability, design]
summary: "Guarantee that while the user is scrolled up reading earlier history, no concurrent message, stream delta, warning, notice, extension update, or history-window shift moves the visible anchor line or wipes terminal scrollback, verified by an exhaustive mutation-matrix test."
vantage:
  status-chip: true
---

# Scroll position stays anchored while scrolled up — under every concurrent mutation

**Status:** 2026-12-17. Built (`215f14d6f` promoted the permanent 12-mutation chaos-matrix test `tests/perf/scroll-stability-chaos.test.mjs` covering Scenarios 5/5b/5c into `npm test` and fixed resume/notice edge cases, building on the earlier core fixes: deferred mid-stream event-loop lag warnings, `RoutineToolTranscript` `pinnedWindowStartIndex` + `lastRenderedWindowStartIndex`, `ScrollView.updateLayout()` no longer re-arming `followingEnd` on transient shrink, and `layout.ts` `measureHeight` forwarding `viewportHint` for scroll nodes).

> **In short.** When a user scrolls up to read earlier output, the terminal viewport is a read-only camera onto that passage until the user explicitly scrolls back to the bottom. No concurrent mutation — streaming text, new tool cards, warnings, status lines, subagent updates, background-task widgets, compactions, or overlay dismissals — may shift the visible lines or erase scrollback.

**Why it matters.** Scroll jumps break reading flow at the exact moment the user is trying to inspect an earlier error, diff, or tool result while the agent keeps working. Two separate mechanisms caused jumps in live sessions: mid-turn `chatContainer` mutations triggering `TuiMainScreen`'s `fullRender(true)` (`\x1b[2J\x1b[H\x1b[3J`, which erases scrollback), and `RoutineToolTranscript`'s rolling history window evicting oldest entries from the top of the visible slice while `ScrollView.scrollTop` stayed fixed. Fixing one call site at a time misses the next warning or extension widget that mutates layout above the viewport.

**The shape.** One pure anchor-preservation decision per render frame; one single writer for `scrollTop` (`ScrollView`) and one single writer for visible-window pinning (`RoutineToolTranscript`); deferred transcript diagnostics during active turns; and an exhaustive **Scroll-Stability Chaos Matrix** test that scrolls up and fires every mutation source in the product against both renderers.

**Cost.** Pinning the history window while scrolled up temporarily keeps newly appended tail entries alongside the pinned head until the user returns to the bottom, and deferring transient diagnostics until `agent_settled` delays non-critical warnings by up to one turn.

**Start at [§3](#3-the-viewport-anchor-invariant)** for the exact behavioral contract and one-writer rules, and [§4](#4-exhaustive-mutation-matrix-test) for the chaos test matrix.

**Needs your ruling:** None.

**Reads with:** [the plan seed](scroll-stability-plan.md), [the self-profiling harness reference](../reference/self-profiling-harness.md), and [the interactive frame-budget design](interactive-frame-budget.md).

## 1. Goals and non-goals

**Goals.**

- **G1 — Stationary anchor while scrolled up.** While `!followEnd`, the content line at the top of the viewport before a concurrent mutation remains at the same screen row after the mutation.
- **G2 — Never wipe scrollback during active reading.** Neither `TuiAltScreen` nor `TuiMainScreen` may emit `\x1b[3J` (erase scrollback) in response to a concurrent message, warning, status update, or extension render while scrolled up.
- **G3 — Exhaustive regression coverage.** Every mutation source in Pi core and shipped extensions is exercised in a single automated chaos-matrix test while scrolled up.
- **G4 — Clean resume at the bottom.** Returning to the bottom (`followEnd: true`) immediately releases any temporary window pin and flushes any deferred transient notices without visual glitches.

**Non-goals.**

- Changing keyboard/mouse scroll bindings, wheel acceleration, or scrollbar styling.
- Redesigning `TuiMainScreen` into a full virtualized viewport (full anchor invariance applies to `TuiAltScreen`; `TuiMainScreen` keeps a no-`\x1b[3J` / deferred-diagnostics guard when only tail lines change without becoming a virtual scroll view).
- Preserving exact scroll position across an explicit user-triggered `/clear` or session switch (those reset history by intent).

## 2. Failure modes that move the viewport today

A scrolled-up viewport moves whenever any of four things happens:

1. **Top-of-window eviction without anchor compensation.** When `historyWindowLimit` is active and new children append at the bottom, advancing `startIndex` drops older children above `scrollTop`, shifting every remaining line up.
2. **Height growth or shrinkage above `scrollTop`.** A settled component above the viewport changing height (e.g., an extension widget expanding, a tool group collapsing/expanding, a lazy child materializing at a different height than its estimate, or a notice spliced above `streamingComponent`) shifts all lines below it unless `scrollAnchorDelta` compensates `scrollTop`.
3. **Mid-stream `chatContainer` mutations in main-screen mode.** Appending or splicing into `chatContainer` while lines above `prevViewportTop` shift triggers `TuiMainScreen`'s `firstChanged < prevViewportTop` fallback (`fullRender(true)`), which emits `\x1b[2J\x1b[H\x1b[3J`.
4. **Accidental `followEnd` re-engagement or clamping.** A transient shrink in `contentHeight` (e.g., removing `streamingComponent` before adding the finalized message, or dismissing a notice) that momentarily makes `scrollTop >= maxScrollTop` can re-arm `followingEnd = true` inside `ScrollView.updateLayout`, snapping the user to the bottom on the very next append.

Failure mode #4 is subtle and easy to miss in unit tests: `ScrollView.updateLayout` currently sets `this.followingEnd = true` whenever `this.followEnd && this.currentScrollTop === maxScrollTop && !this.followSuppressedAtEnd`. If content briefly shrinks to meet `scrollTop` during a turn transition, the user is silently re-attached to the bottom.

## 3. The Viewport Anchor Invariant

### 3.1 Pure decision vs. effectful shell

- **Pure anchor decision:** Given `(previousAnchorState, viewport, childHeightsBefore, childHeightsAfter, windowStartBefore, windowStartAfter)`, compute `{ nextPinnedStart, scrollAnchorDelta, keepFollowSuppressed }`.
  - When `viewport.followEnd` is `false`:
    - `nextPinnedStart` never advances past `windowStartBefore` (no top eviction while scrolled up, with no hard child ceiling; `Container.renderVirtual` already LRU-evicts off-screen rendered lines).
    - Every height delta for any child with `offset < viewport.scrollTop` accumulates into `scrollAnchorDelta` — not only newly materialized lazy children, but any height change above `scrollTop`.
    - `keepFollowSuppressed` remains `true` across layout shrinks caused by background mutations; only an explicit user scroll-to-end action (`scrollToEnd()`, `scrollBy(+delta)` reaching bottom, or `scrollTo(maxScrollTop)` without `disableFollow`) may re-arm `followingEnd`.
  - When `viewport.followEnd` is `true`:
    - `nextPinnedStart` clears (`undefined`), restoring normal history windowing.
    - `scrollAnchorDelta` is `0`.
- **Effectful shell:**
  - `ScrollView` applies `adjustScrollAnchor(scrollAnchorDelta)` and clamps `currentScrollTop` during `updateLayout`.
  - `InteractiveMode` buffers transient diagnostic warnings (`onEventLoopLagWarning`, non-fatal background notices) while `session.isStreaming || streamingComponent !== undefined` and flushes them at `agent_settled`.
  - `TuiAltScreen` emits terminal bytes without `\x1b[3J` and preserves exact anchor invariance across all 12 mutation categories; `TuiMainScreen` defers mid-stream diagnostics and avoids unnecessary `fullRender(true)` (`\x1b[3J`) triggers when only tail lines change.

### 3.2 One-writer rules

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `ScrollView.currentScrollTop` & `followingEnd` | `ScrollView` | Background `updateLayout()` may clamp `currentScrollTop` and apply `scrollAnchorDelta`, but may never flip `followingEnd` from `false` to `true`. |
| `RoutineToolTranscript.pinnedWindowStartIndex` | `RoutineToolTranscript` | Set on entry to `!viewport.followEnd` with no hard child ceiling (relying on `Container.renderVirtual`'s LRU cache); cleared and trimmed back to `historyWindowLimit` immediately on `viewport.followEnd === true`, `clear()`, or explicit history-window controls (`loadOlderHistory`, `showAllHistory`, `resetHistoryWindow`, `setHistoryWindowLimit`). |
| `pendingEventLoopLagWarning` | `InteractiveMode` | Coalesced during active turns; flushed once at `agent_settled`. |

### 3.3 Degenerate & edge cases

- **Empty transcript or content shorter than viewport:** `scrollTop` is `0`; no pinning occurs.
- **Explicit `/clear` or session reload while scrolled up:** clears `pinnedWindowStartIndex`, resets `scrollTop = 0`, and re-arms `followingEnd = this.followEnd`.
- **Terminal resize while scrolled up:** width change re-wraps lines; anchor preservation adjusts `scrollTop` to keep the same child (or nearest row) visible rather than jumping to row 0 or bottom.
- **Repeated lag warnings in one turn:** coalesced to the latest warning so `chatContainer` receives at most one warning when the turn settles.
- **Forbidden behavior:** `updateLayout()` must never re-enable `followingEnd` on a non-user layout change; `TuiAltScreen` must never emit `\x1b[3J`; mid-stream diagnostic callbacks must never synchronously splice above `streamingComponent` in `chatContainer`.

## 4. Exhaustive mutation-matrix test

Build a single deterministic **Scroll-Stability Chaos Matrix** test that mounts a populated transcript (at least 60 mixed entries with `historyWindowLimit` active, e.g., 30), scrolls up to a known mid-history anchor line (`!followEnd`), records `(scrollTop, visibleScreenSlice)`, and then fires **every concurrent mutation source in sequence and in burst combinations**:

1. Streaming assistant text deltas (`message_update` growing from 1 line to 40 wrapped lines).
2. Tool call lifecycle (`tool_execution_start`, streaming partial output, `tool_execution_end`, routine tool grouping collapse).
3. Turn completion (`streamingComponent` removed, finalized `AssistantMessageComponent` added — specifically testing transient content-height shrink!).
4. Multiple new user/assistant turns appended at the bottom past `historyWindowLimit`.
5. `showWarning(...)`, `showError(...)`, and `showStatus(...)`.
6. `onEventLoopLagWarning` firing repeatedly mid-stream and at idle.
7. Stray stdout/stderr capture notice (`ensureStrayOutputNotice` / dismiss).
8. Compaction and branch summary entries appended.
9. `pi-subagents` fleet status widget growing/shrinking (0 → 5 → 0 active runs).
10. `pi-background-tasks` status widget appearing, ticking, and disappearing.
11. `extensions/footer.ts` growing/shrinking (1-row → multi-model breakdown rows → 1-row).
12. Overlay / modal dialog opening and dismissing while scrolled up.

**Assertions after every single mutation step:**
- The visible content lines in the scroll viewport match the pre-mutation anchor slice identically (zero line drift).
- `scrollView.isFollowingEnd` remains `false`.
- Captured terminal output contains zero `\x1b[3J` sequences.
- After explicitly invoking `scrollToEnd()`, `isFollowingEnd` becomes `true`, normal `historyWindowLimit` resumes, and the latest appended message is visible.

## 5. What done looks like

- Scrolling up in a live heavy session while an agent streams, runs tools, spawns subagents, and triggers warnings leaves the reading viewport completely rock-steady.
- The Scroll-Stability Chaos Matrix test runs in `npm test` (under 2 seconds) and passes across all 12 mutation categories.
- No layout shrink during turn settlement can silently re-engage `followingEnd`.

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-SS1 | Guarantee exact anchor invariance across all 12 mutation categories in `TuiAltScreen`, plus a no-`\x1b[3J` / deferred-diagnostics guard in `TuiMainScreen` without turning `TuiMainScreen` into a virtual scroll view. | 2026-12-16 | [§1](#1-goals-and-non-goals), [§3.1](#31-pure-decision-vs-effectful-shell) | Partial (core fixes landed; permanent chaos-matrix test pending) |
| OQ-SS2 | Keep `pinnedWindowStartIndex` pinned without a hard child ceiling while `!followEnd` (relying on `renderVirtual`'s LRU cache), trimming back to `historyWindowLimit` on `scrollToEnd()`. | 2026-12-16 | [§3.1](#31-pure-decision-vs-effectful-shell), [§3.2](#32-one-writer-rules) | Partial (core pin landed; resize/matrix verification pending) |
