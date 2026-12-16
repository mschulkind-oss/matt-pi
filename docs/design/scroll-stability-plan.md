---
title: "Scroll-stability implementation plan (seed)"
date: 2026-12-16
status: draft
stage: DESIGN
next: "Wait for OQ-SS1 and OQ-SS2 rulings in scroll-stability.md, then survey the tree and complete this plan."
depends-on:
  - ./scroll-stability.md
---

# Scroll-stability implementation plan (seed)

**Status:** 2026-12-16 — seeded during design; not a hand-off, and incomplete until `scroll-stability.md` is accepted.

## Surfaced touchpoints (verify against tree when planning)

- `forks/pi/packages/tui/src/components/scroll-view.ts` — `updateLayout()` currently re-enables `followingEnd = true` whenever `currentScrollTop === maxScrollTop && !followSuppressedAtEnd`; check how user-initiated `scrollBy`/`scrollTo`/`scrollToEnd` should be distinguished from background layout shrinks.
- `forks/pi/packages/tui/src/tui.ts` — `updateVirtualChildRenders()` currently accumulates `scrollAnchorDelta` only inside `materialize()` for deferred children; check whether height changes on already-materialized children above `viewport.scrollTop` also need `scrollAnchorDelta`.
- `forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts` — already has `pinnedWindowStartIndex` (landed in `22fdda807`); verify behavior on resize and on [OQ-SS2](scroll-stability.md#OQ-SS2).
- `forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts` — `onEventLoopLagWarning` deferred in `22fdda807`; check `ensureStrayOutputNotice`, `showWarning`, `showError`, `showStatus` during streaming and per [OQ-SS1](scroll-stability.md#OQ-SS1).
- `forks/pi/packages/tui/src/tui-main-screen.ts` — `firstChanged < prevViewportTop` -> `fullRender(true)` (`\x1b[3J`); check against [OQ-SS1](scroll-stability.md#OQ-SS1).
- New chaos-matrix test location: `tests/perf/` or `forks/pi/packages/coding-agent/test/` (decide during plan completion alongside `self-profiling-harness.md`).
