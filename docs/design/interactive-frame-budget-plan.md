---
title: "Interactive frame-budget implementation plan (seed)"
date: 2026-12-16
status: draft
stage: DESIGN
next: "Wait for OQ-FB1, OQ-FB2, and OQ-FB3 rulings in interactive-frame-budget.md and Tier 2 baseline profiles, then complete this plan."
depends-on:
  - ./interactive-frame-budget.md
  - ./self-profiling-harness.md
---

# Interactive frame-budget implementation plan (seed)

**Status:** 2026-12-16 — seeded during design; not a hand-off, and incomplete until `interactive-frame-budget.md` is accepted.

## Surfaced touchpoints (verify against tree when planning)

- `forks/pi/packages/tui/src/tui-alt-screen.ts` & `forks/pi/packages/tui/src/utils.ts` — `paintBox`, `isImageLine`, `clusterWidth`, `visibleWidth`, `writeUtf8String` were the top non-invalidation TUI paint samples in `MATT-PI-3`; check exact seam for `TerminalPaintBackend` if [OQ-FB3](interactive-frame-budget.md#OQ-FB3) adopts Rust `napi-rs`.
- `extensions/perf-flight-recorder.ts` — currently tracks `DEFAULT_JANK_MS = 50` and `thresholdMs = 150`; check where per-component slow-render attribution hooks in per [OQ-FB2](interactive-frame-budget.md#OQ-FB2).
- `yolo-packs/pi-profiler/src/internal/perf/` — Go analyzer that reads `.cpuprofile` + `perf-stalls.jsonl`; check adding frame-budget pass/fail verdict output matching [OQ-FB1](interactive-frame-budget.md#OQ-FB1).
- Native Rust build check (if [OQ-FB3](interactive-frame-budget.md#OQ-FB3) selects `napi-rs`): verify `cargo`/`rustc` availability in `yolo-jail` (or `configuring-the-jail` pack) and prebuilt/fallback loading behavior.
