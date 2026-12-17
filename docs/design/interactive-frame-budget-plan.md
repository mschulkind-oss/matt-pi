---
title: "Interactive frame-budget implementation plan (seed)"
date: 2026-12-16
status: draft
stage: DESIGN
next: "Run the self-profiler baseline, then complete this plan for the out-of-process native TUI architecture."
depends-on:
  - ./interactive-frame-budget.md
  - ../reference/self-profiling-harness.md
---

# Interactive frame-budget implementation plan (seed)

**Status:** 2026-12-16 — seeded during design; not a hand-off, and incomplete until [`interactive-frame-budget.md`](./interactive-frame-budget.md) is accepted.

## Surfaced touchpoints (verify against tree when planning)

- `forks/pi/packages/tui/src/tui-alt-screen.ts` & `forks/pi/packages/tui/src/utils.ts` — `paintBox`, `isImageLine`, `clusterWidth`, `visibleWidth`, `writeUtf8String` were the top non-invalidation TUI paint samples in `MATT-PI-3`; check exact seam for `TerminalPaintBackend` if an interim Rust `napi-rs` accelerator is needed before the out-of-process native TUI lands ([OQ-FB3](interactive-frame-budget.md#decision-ledger)).
- `extensions/perf-flight-recorder.ts` — currently tracks `DEFAULT_JANK_MS = 50` and `thresholdMs = 150`; check where per-component slow-render attribution hooks in (record-only, no throttling, per [OQ-FB2](interactive-frame-budget.md#decision-ledger)).
- `yolo-packs/pi-profiler/src/internal/perf/` — Go analyzer that reads `.cpuprofile` + `perf-stalls.jsonl`; check adding frame-budget pass/fail verdict output matching the 60 FPS / 30 FPS SLO ([OQ-FB1](interactive-frame-budget.md#decision-ledger)).
- Out-of-process native TUI frontend (`Ratatui`/`opentui_rust` or Go) over Pi NDJSON RPC + declarative/overlay extension widget protocol ([OQ-FB3](interactive-frame-budget.md#decision-ledger)): verify RPC seams for `footer`, `pi-subagents`, `pi-background-tasks`, and `ctx.ui.custom()`, plus `cargo`/`rustc` availability in `yolo-jail`.
