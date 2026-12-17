---
title: "Interactive TUI meets a 60 FPS frame budget under heavy sessions and active extensions"
date: 2026-12-17
status: accepted
stage: BUILT
planning-actions: none
next: "Graduate interactive-frame-budget.md to docs/reference/interactive-frame-budget.md and archive interactive-frame-budget-plan.md."
tags: [pi, tui, performance, fps, rust, design]
summary: "Establish an explicit 60 FPS (16.6ms p95) / 30 FPS (33.3ms p99) interactive frame budget, record >4ms render overruns to perf-flight-recorder for attribution, and adopt an out-of-process native TUI frontend over Pi RPC to eliminate main-thread and V8 GC stalls."
vantage:
  status-chip: true
---

# Interactive TUI meets a 60 FPS frame budget under heavy sessions and active extensions

**Status:** 2026-12-17. Built (`stage: BUILT`). Attribution and budget measurement (`6693001e7`, `0555dd8da`), the declarative/overlay RPC bridge (`bc8f30acc`), extension capability guards (`34e0ce3e9`), the Go out-of-process native TUI frontend (`5314df374`, `f75a823c7`), the live `uiCapabilities` getter fix (`20d5fe72d`, Task `s6`), and end-to-end 60 FPS stall-isolation verification (`tests/perf/native-tui-rpc.test.mjs`, Task `s5`) have all landed. Builds on O(1) invalidation fixes (`22fdda807`, `6792238e4`) and the [native TUI research](../research/native-tui-architecture.md).

**MEASURED:** `tests/perf/native-tui-rpc.test.mjs` (3/3 consecutive runs) verified the Go `pi-native-tui` frontend over live Pi RPC while the Node backend was frozen for 4 × 250 ms bursts: `evaluateFrameBudget()` returned `status: "60fps-pass"` with 15–16 frames rendered, `p95Ms` and `p99Ms` of `0.22–1.47 ms`, `jankCount=0`, `stallCount=0`, and zero `\x1b[3J` scrollback-clearing sequences.

> **In short.** Typing, scrolling, and pointer interaction should feel instantaneous — hitting 60 FPS (16.67ms frame budget) at p95 and never dropping below 30 FPS (33.33ms) at p99, with zero jank windows (>= 50ms) and zero stalls (>= 150ms) during real heavy sessions. Component-level JS micro-fixes alone cannot guarantee that while the UI shares one Node.js thread and one 700 MB V8 heap with the agent loop and every extension: hitting this bar permanently requires **structural process isolation** via an out-of-process native TUI frontend over Pi RPC, backed by real-session self-profiling.

**Why it matters.** Today `extensions/perf-flight-recorder.ts` records jank at `>= 50ms` (20 FPS) and stalls at `>= 150ms` (< 7 FPS), but there is no enforced interactive frame-time target and no architectural boundary preventing an extension or paint loop from burning 30–100ms on the UI thread. Without a hard 60 FPS budget and process isolation for the UI loop, every new extension or longer transcript re-introduces lag.

**The shape.** One explicit 60 FPS / 30 FPS frame-budget specification; one pure budget-verdict classifier shared by `perf-flight-recorder`, `pi-profiler`, and the self-profiling harness; four-layer optimization discipline (invalidation, `perf-flight-recorder`-only extension attribution, optional interim `napi-rs` paint acceleration, and an out-of-process native TUI frontend over Pi's NDJSON RPC).

**Cost.** Migrating to an out-of-process native TUI requires a declarative widget + remote-overlay RPC protocol for `footer`, `pi-subagents`, `pi-background-tasks`, and `ctx.ui.custom()` extensions, plus a native Rust build step if an interim `napi-rs` paint backend is used before the native frontend lands.

**Start at [§2](#2-interactive-frame-budget-slos)** for the concrete numbers and [§3](#3-four-layer-responsiveness-architecture) for the staged path from TS hygiene to the out-of-process native TUI frontend.

**Needs your ruling:** None.

**Reads with:** [the implementation plan](interactive-frame-budget-plan.md), [native TUI architecture research](../research/native-tui-architecture.md), [the self-profiling harness reference](../reference/self-profiling-harness.md), and [the scroll-stability reference](../reference/scroll-stability.md).

## 1. Goals and non-goals

**Goals.**

- **G1 — Explicit FPS targets.** Define concrete p95/p99 frame-time, jank, and stall budgets for interactive typing, scrolling, streaming, and active subagent fleets.
- **G2 — Per-component render accounting.** Identify which component or extension broke a frame budget without waiting for a manual CPU profile.
- **G3 — Sub-millisecond paint & width path.** Eliminate JS string-scanning/ANSI-diffing overhead (`paintBox`, `visibleWidth`, `clusterWidth`, `isImageLine`) — via a Rust `napi-rs` cell-buffer engine if JS remains a meaningful share of the budget after Tier 2 baseline measurement.
- **G4 — Unblockable input & scrolling.** Isolate the UI from main-thread agent/extension/GC stalls via an out-of-process native TUI frontend over Pi's NDJSON RPC.

**Non-goals.**

- Rewriting Pi's agent loop, tool execution, or LLM providers in Rust.
- Breaking existing TypeScript extensions without a documented migration/fallback path.
- Chasing 120+ FPS on terminal emulators that cap refresh at 60Hz.

## 2. Interactive frame-budget SLOs

Measured across the five scenarios in [the self-profiling harness](../reference/self-profiling-harness.md#scenario-catalog) and observed live by `perf-flight-recorder.ts`:

| Metric | Target (60 FPS class) | Hard ceiling (30 FPS floor) | Existing recorder threshold |
| :--- | :--- | :--- | :--- |
| Typing & scrolling frame time (p95) | `<= 16.6 ms` | `<= 33.3 ms` | — |
| Typing & scrolling frame time (p99) | `<= 33.3 ms` | `<= 50.0 ms` | `DEFAULT_JANK_MS = 50` |
| Single component `render()` cost | `<= 4.0 ms` | `<= 8.0 ms` | — |
| Jank windows (`>= 50 ms`) per 30s scenario | `0` | `0` | `perf-flight-recorder.ts` |
| Event-loop stalls (`>= 150 ms`) per 30s scenario | `0` | `0` | `PI_STALL_THRESHOLD_MS = 150` |
| Idle `requestRender()` wakeups/sec (0 active work) | `0` | `0` | — |

## 3. Four-layer responsiveness architecture

### Layer 1 — O(1) invalidation & zero unattributed stamps
- Every core TUI component and composite widget attributes `stampRenderRevision(this)` and participates in `componentParent` subtree checks (landed in `22fdda807`).
- Guarded permanently by Tier 1 counters in the self-profiling harness.

### Layer 2 — Extension render isolation & caching contract
- Every shipped extension component (`footer`, `pi-subagents` fleet/roster, `pi-background-tasks`, `pi-automode`) must:
  1. Never perform synchronous filesystem reads, JSON parses, or subprocess spawns inside `render(width)`.
  2. Memoize rendered output (via `renderVersion()` or an explicit state fingerprint) so unchanged frames return in `< 0.1 ms`.
  3. Never run an active `setInterval(() => tui.requestRender())` while it has zero active work.
- `TUI.doRender()` tracks per-top-level-child render duration in lightweight monotonic timestamps (zero allocation on the fast path). Any component exceeding the `4 ms` single-render budget is recorded to `perf-flight-recorder` only for `/stalls` and `pi-profiler` attribution — with no automatic runtime widget throttling or visual disruption.

### Layer 3 — Optional interim Rust `napi-rs` paint, width & cell-diff engine
- As detailed in [native TUI architecture research](../research/native-tui-architecture.md#path-1--drop-in-rust-napi-rs-rendering-accelerator-inside-pi-tui-glue-in-speedup), if interim JS paint/width overhead blocks the 60 FPS target before the native frontend lands, expose an internal `TerminalPaintBackend` interface inside `pi-tui`:
  - **Native backend (Rust `napi-rs`):** double-buffered cell grid, ANSI-aware `visibleWidth`/`clusterWidth`/`truncateToWidth`, `paintBox`, and RLE cell-level ANSI diff emission with `\x1b[?2026h`/`\x1b[?2026l` synchronized output.
  - **Pure-TS fallback backend:** existing JS implementation used automatically if the native binary is unavailable.
- **Pure vs. effectful split:** cell layout & diff generation is pure (`(prevGrid, nextCommands, width, height) -> ansiBytes`); writing `ansiBytes` to `Terminal` is the sole effectful step.

### Layer 4 — Out-of-process native TUI frontend over Pi RPC
- Permanently decouple the interactive UI loop and V8 GC from the Node.js agent/extension process by building an **out-of-process native TUI frontend** (Rust `Ratatui` / `opentui_rust` or Go) speaking Pi's NDJSON RPC plus a declarative widget + remote-overlay extension protocol (migrating `footer`, `pi-subagents`, `pi-background-tasks`, and `ctx.ui.custom()`).

### One-writer rules & failure paths

| State | Single writer | Failure / fallback behavior |
| :--- | :--- | :--- |
| `TerminalPaintBackend` selection | `pi-tui` startup loader | If native `.node` addon fails to load or ABI-mismatches, log one diagnostic and fall back to the pure-TS backend — never crash startup. |
| Frame-budget verdict | Pure `evaluateFrameBudget()` classifier | Shared by Tier 2 self-profiler and `pi-profiler`; missing frame timings fail closed (`status: "incomplete"`). |
| Per-component slow-render telemetry | `TUI.doRender()` -> `perf-flight-recorder` | Strictly threshold-only (`> 4 ms`) and record-only (no automatic widget throttling); zero log writes for frames under budget; never blocks rendering. |

## 4. What done looks like

- The out-of-process native TUI frontend (`pi-native-tui-go`) passes `tests/perf/native-tui-rpc.test.mjs` with `evaluateFrameBudget().status === "60fps-pass"` (`<= 16.6 ms` p95, `<= 33.3 ms` p99, `0` jank windows `>= 50 ms`, `0` stalls `>= 150 ms`, `0` scroll drift) under `4×250 ms` injected Node.js freezes, holding zero V8 GC pauses on the UI process.
- When any extension or core component regresses a frame past `4 ms`, `perf-flight-recorder` and `pi-profiler` name the exact component rather than reporting `cause=unknown`, without throttling the widget.
- Running `npm run perf:profile` (non-strict, matching CI `.github/workflows/perf-profile.yml`) completes all 5 pure-TS `InteractiveMode` self-profiling scenarios with zero `incomplete` verdicts and attributed CPU/span reports (pure-TS `InteractiveMode` remains the in-process fallback and is not required to pass `--strict` 60 FPS / 0-stall ceilings while sharing the Node.js thread and V8 heap).

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-FB1 | Target 60 FPS (`<= 16.6 ms` p95) with a 30 FPS hard floor (`<= 33.3 ms` p99) and `0` jank `>= 50 ms`. | 2026-12-16 | [§2](#2-interactive-frame-budget-slos) | Yes (`6693001e7`, `0555dd8da`, `tests/perf/native-tui-rpc.test.mjs`) |
| OQ-FB2 | Record `> 4 ms` component render overruns to `perf-flight-recorder` only for `/stalls` and `pi-profiler` attribution; no automatic widget throttling. | 2026-12-16 | [Layer 2](#layer-2--extension-render-isolation--caching-contract) | Yes (`6693001e7`) |
| OQ-FB3 | Adopt an out-of-process native TUI frontend over Pi's NDJSON RPC + declarative/overlay extension widget protocol to eliminate main-thread and V8 GC stalls. | 2026-12-16 | [Layer 4](#layer-4--out-of-process-native-tui-frontend-over-pi-rpc) | Yes (`bc8f30acc`–`f75a823c7`, `20d5fe72d`, `tests/perf/native-tui-rpc.test.mjs`) |
