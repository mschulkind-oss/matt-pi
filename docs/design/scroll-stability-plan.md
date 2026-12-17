---
title: "Scroll-stability implementation plan"
date: 2026-12-16
status: accepted
stage: DECIDED
next: "Execute Item 2 via tillr git-lean (promote permanent 12-mutation chaos-matrix test into npm test)."
depends-on:
  - ./scroll-stability.md
  - ../reference/self-profiling-harness.md
---

# Scroll-stability implementation plan

**Status:** 2026-12-16 — completed against `5aea8986c`. Core fixes landed (`ScrollView.updateLayout()` no longer re-arms `followingEnd` on transient shrink, `RoutineToolTranscript.pinnedWindowStartIndex`, deferred `onEventLoopLagWarning`, and `layout.ts` `viewportHint` forwarding); remaining work is promoting the permanent 12-mutation chaos-matrix test into `npm test` and verifying `TuiMainScreen` + resize edge cases.

## File seams & touchpoints

- **[forks/pi/packages/tui/src/components/scroll-view.ts](../../forks/pi/packages/tui/src/components/scroll-view.ts)** — `updateLayout()` clamps `currentScrollTop` without re-arming `followingEnd = true`; only explicit user scroll-to-end actions (`scrollToEnd()`, `scrollBy(+delta)` reaching bottom, or `scrollTo(maxScrollTop)` without `disableFollow`) may re-arm `followingEnd`.
- **[forks/pi/packages/tui/src/tui.ts](../../forks/pi/packages/tui/src/tui.ts)** — `updateVirtualChildRenders()` accumulates `scrollAnchorDelta` for height changes above `viewport.scrollTop` (both newly materialized lazy children and any settled height delta above `scrollTop`).
- **[forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts)** — keeps `pinnedWindowStartIndex` uncapped while `!followEnd` (relying on `Container.renderVirtual`'s LRU cache, per [OQ-SS2](scroll-stability.md#decision-ledger)) and trims back to `historyWindowLimit` immediately on `scrollToEnd()`.
- **[forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts)** — buffers transient diagnostics (`onEventLoopLagWarning`, `ensureStrayOutputNotice`, non-fatal `showWarning`/`showError`/`showStatus`) while streaming and flushes at `agent_settled` ([OQ-SS1](scroll-stability.md#decision-ledger)).
- **[forks/pi/packages/tui/src/tui-main-screen.ts](../../forks/pi/packages/tui/src/tui-main-screen.ts)** — preserves the no-`\x1b[3J` guard when only tail lines change without turning `TuiMainScreen` into a virtual scroll view ([OQ-SS1](scroll-stability.md#decision-ledger)).
- **[tests/](../../tests/) (`tests/perf/scroll-stability-chaos.test.mjs`)** — new permanent chaos-matrix test (Scenario 5 of the [self-profiling harness](../reference/self-profiling-harness.md#scenario-catalog)).

## Test & acceptance slice

- Mount a populated transcript (>= 60 mixed entries, `historyWindowLimit` active), scroll up (`!followEnd`), and fire all 12 mutation categories (streaming deltas, tool lifecycle/collapse, turn completion shrink, appends past `historyWindowLimit`, warnings/errors/status, repeated lag warnings, stray output notice, compaction/branch entries, `pi-subagents` fleet widget, `pi-background-tasks` widget, `footer.ts` row growth/shrink, overlay open/dismiss) plus terminal width resize.
- Assert after every step: zero line drift in the visible viewport slice, `scrollView.isFollowingEnd === false`, zero `\x1b[3J` sequences emitted, and clean `scrollToEnd()` resume.
- Runs in `< 2s` under `node --test tests/perf/scroll-stability-chaos.test.mjs` and as part of `npm run test:perf` in `npm test`.
