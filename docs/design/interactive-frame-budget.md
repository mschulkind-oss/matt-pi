---
title: "Interactive TUI meets a 60 FPS frame budget under heavy sessions and active extensions"
date: 2026-12-16
status: in-review
stage: DESIGN
next: "Rule OQ-FB1, OQ-FB2, and OQ-FB3; then run the self-profiler baseline and complete the frame-budget plan."
tags: [pi, tui, performance, fps, rust, design]
summary: "Establish an explicit 60 FPS (16.6ms p95) / 30 FPS (33.3ms p99) interactive frame budget, enforce per-layer render discipline across TUI and extensions, and decide whether to glue in a Rust napi-rs cell-buffer renderer and/or split the UI event loop."
vantage:
  status-chip: true
---

# Interactive TUI meets a 60 FPS frame budget under heavy sessions and active extensions

**Status:** 2026-12-16. Design only; builds on O(1) invalidation fixes (`22fdda807`, `6792238e4`) and the [native TUI research](../research/native-tui-architecture.md).

> **In short.** Typing, scrolling, and pointer interaction should feel instantaneous — hitting 60 FPS (16.67ms frame budget) at p95 and never dropping below 30 FPS (33.33ms) at p99, with zero jank windows (>= 50ms) and zero stalls (>= 150ms) during real heavy sessions. Component-level JS micro-fixes alone cannot guarantee that while the UI shares one Node.js thread and one 700 MB V8 heap with the agent loop and every extension: hitting this bar permanently requires **structural UI isolation** (an out-of-process native Rust/Go TUI over Pi RPC, or a `worker_threads` UI/agent split), backed by real-session self-profiling.

**Why it matters.** Today `extensions/perf-flight-recorder.ts` records jank at `>= 50ms` (20 FPS) and stalls at `>= 150ms` (< 7 FPS), but there is no enforced interactive frame-time target and no architectural boundary preventing an extension or paint loop from burning 30–100ms on the UI thread. Without a hard budget and a plan for native acceleration / thread isolation, every new extension or longer transcript re-introduces lag.

**The shape.** One explicit frame-budget specification; one pure budget-verdict classifier shared by `perf-flight-recorder`, `pi-profiler`, and the self-profiling harness; four-layer optimization discipline (invalidation, extension isolation, native paint/diff, and event-loop isolation); and a clear decision gate for Rust acceleration and UI/agent separation.

**Cost.** Enforcing strict frame budgets adds a native build step if we adopt a Rust `napi-rs` renderer (with a pure-TS fallback) and requires a declarative widget boundary if we later move to an out-of-process Rust UI frontend.

**Start at [§2](#2-interactive-frame-budget-slos)** for the concrete numbers and [§3](#3-four-layer-responsiveness-architecture) for the staged path from TS hygiene to Rust acceleration and thread isolation.

**Needs your ruling:** [OQ-FB1](#OQ-FB1), [OQ-FB2](#OQ-FB2), [OQ-FB3](#OQ-FB3).

**Reads with:** [the plan seed](interactive-frame-budget-plan.md), [native TUI architecture research](../research/native-tui-architecture.md), [the self-profiling harness design](self-profiling-harness.md), and [the scroll-stability design](scroll-stability.md).

## 1. Goals and non-goals

**Goals.**

- **G1 — Explicit FPS targets.** Define concrete p95/p99 frame-time, jank, and stall budgets for interactive typing, scrolling, streaming, and active subagent fleets.
- **G2 — Per-component render accounting.** Identify which component or extension broke a frame budget without waiting for a manual CPU profile.
- **G3 — Sub-millisecond paint & width path.** Eliminate JS string-scanning/ANSI-diffing overhead (`paintBox`, `visibleWidth`, `clusterWidth`, `isImageLine`) — via a Rust `napi-rs` cell-buffer engine if JS remains a meaningful share of the budget after Tier 2 baseline measurement.
- **G4 — Unblockable input & scrolling.** Decide and stage the event-loop isolation path so heavy agent/extension/GC work cannot freeze typing or scrolling.

**Non-goals.**

- Rewriting Pi's agent loop, tool execution, or LLM providers in Rust.
- Breaking existing TypeScript extensions without a documented migration/fallback path.
- Chasing 120+ FPS on terminal emulators that cap refresh at 60Hz.

## 2. Interactive frame-budget SLOs

Measured across the five scenarios in [the self-profiling harness](self-profiling-harness.md#4-scenario-catalog) and observed live by `perf-flight-recorder.ts`:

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
- `TUI.doRender()` tracks per-top-level-child render duration in lightweight monotonic timestamps (zero allocation on the fast path) so any component exceeding the `4 ms` single-render budget is immediately attributable in `perf-flight-recorder`.

### Layer 3 — Native Rust `napi-rs` paint, width & cell-diff engine (glue-in)
- As detailed in [native TUI architecture research](../research/native-tui-architecture.md#path-1--drop-in-rust-napi-rs-rendering-accelerator-inside-pi-tui-glue-in-speedup), expose a clean internal `TerminalPaintBackend` interface inside `pi-tui`:
  - **Default native backend (Rust `napi-rs`):** double-buffered cell grid, ANSI-aware `visibleWidth`/`clusterWidth`/`truncateToWidth`, `paintBox`, and RLE cell-level ANSI diff emission with `\x1b[?2026h`/`\x1b[?2026l` synchronized output.
  - **Pure-TS fallback backend:** existing JS implementation used automatically if the native binary is unavailable.
- **Pure vs. effectful split:** cell layout & diff generation is pure (`(prevGrid, nextCommands, width, height) -> ansiBytes`); writing `ansiBytes` to `Terminal` is the sole effectful step.

### Layer 4 — UI / Agent event-loop isolation
- If Tier 2 self-profiles after Layers 1–3 still show main-thread stalls from LLM SSE parsing, compaction, JSONL I/O, GC, or extension work, decouple the UI loop from the agent/extension loop via either:
  - **Worker-thread split** (UI thread owns `Terminal`, `Editor`, `ScrollView`, and native cell buffer; worker owns `AgentSession` + extensions), or
  - **Native Rust TUI frontend** (`Ratatui` / `opentui_rust`) speaking Pi's NDJSON RPC plus a declarative widget/footer line protocol.

### One-writer rules & failure paths

| State | Single writer | Failure / fallback behavior |
| :--- | :--- | :--- |
| `TerminalPaintBackend` selection | `pi-tui` startup loader | If native `.node` addon fails to load or ABI-mismatches, log one diagnostic and fall back to the pure-TS backend — never crash startup. |
| Frame-budget verdict | Pure `evaluateFrameBudget()` classifier | Shared by Tier 2 self-profiler and `pi-profiler`; missing frame timings fail closed (`status: "incomplete"`). |
| Per-component slow-render telemetry | `TUI.doRender()` -> `perf-flight-recorder` | Strictly threshold-only (zero log writes for frames under budget); never blocks rendering. |

## 4. What done looks like

- Running `npm run perf:profile` across all 5 scenarios meets the ruled FPS target ([OQ-FB1](#OQ-FB1)) with `0` jank windows (`>= 50 ms`) and `0` stalls (`>= 150 ms`).
- When any extension or core component regresses a frame past `4 ms`, `perf-flight-recorder` and `pi-profiler` name the exact component rather than reporting `cause=unknown`.
- If the native Rust `napi-rs` backend is adopted ([OQ-FB3](#OQ-FB3)), `npm run build` compiles it cleanly inside `yolo-jail`, `pi-tui` falls back cleanly to TS when absent, and paint/width/diff CPU drops to `< 2 ms` per frame.

## Open Questions

1. 💬 **OQ-FB1: What interactive FPS target should gate our performance work — 60 FPS (16.6ms p95) with a 30 FPS (33.3ms p99) floor, or a uniform 30 FPS (33.3ms p95) target?**

   A user types in the editor and scrolls through a 500-message transcript while an agent streams and 20 subagents update in the fleet widget. Targeting 60 FPS (16.6ms p95, 33.3ms p99) makes typing and wheel scrolling feel native-editor crisp and gives headroom before hitting the 50ms jank threshold, but almost certainly motivates the Rust `napi-rs` paint/width accelerator (Layer 3). Targeting 30 FPS (33.3ms p95, 50ms p99) is likely achievable in pure TypeScript alone after our O(1) invalidation fixes, with less build/packaging complexity.

   - **A — 60 FPS target (16.6ms p95) with 30 FPS hard floor (33.3ms p99) and 0 jank >= 50ms.** Sets the bar where terminal interaction genuinely feels lag-free and justifies native acceleration where JS hits its ceiling. (recommended)
   - **B — 30 FPS target (33.3ms p95) with 0 jank >= 50ms.** Achievable sooner in pure TypeScript; defers native acceleration unless a scenario misses 33.3ms.

   <!-- vantage: question id=OQ-FB1 leaning="A (60 FPS target 16.6ms p95, 30 FPS floor 33.3ms p99) — gives real headroom below 50ms jank and makes typing/scrolling feel genuinely snappy." -->

   _Leaning:_ A (60 FPS target 16.6ms p95, 30 FPS floor 33.3ms p99) — gives real headroom below 50ms jank and makes typing/scrolling feel genuinely snappy.

   **Answer:**
   > _(empty — fill in when decided)_

2. 💬 **OQ-FB2: When a single component or extension exceeds the 4ms render budget in a live session, should Pi only record it to `perf-flight-recorder`, or also throttle/warn visibly?**

   During a live session, an extension widget (for instance a misbehaving status bar or custom card) starts taking 25ms per `render(width)`. Recording the component name and duration to `perf-flight-recorder` gives clean evidence for `/stalls` and `pi-profiler` without disturbing the user. Adding automatic throttling (e.g., capping that widget to 2Hz after repeated overruns) protects typing/scrolling immediately, at the cost of making that widget visually lag behind real time until fixed.

   - **A — Record to `perf-flight-recorder` only (zero visual disruption, clear `/stalls` attribution).** Keeps runtime behavior predictable while making offenders immediately visible in `/stalls` and Tier 2 self-profiles. (recommended)
   - **B — Record AND auto-throttle offending non-core widgets to 2Hz after repeated >8ms overruns.** Protects 60 FPS typing even against third-party/external extensions, at the cost of extra scheduling complexity.

   <!-- vantage: question id=OQ-FB2 leaning="A (Record to perf-flight-recorder only) — start with truthful attribution and fix offenders via our own harness before adding automatic throttling." -->

   _Leaning:_ A (Record to `perf-flight-recorder` only) — start with truthful attribution and fix offenders via our own harness before adding automatic throttling.

   **Answer:**
   > _(empty — fill in when decided)_

3. 💬 **OQ-FB3: Which structural UI-isolation architecture should we build to permanently eliminate main-thread and GC stalls?**

   Our parallel spikes proved that optimizing individual JS components is whack-a-mole as long as the UI shares one Node.js event loop and V8 heap with the agent, JSONL/compaction, and every extension (Spike 1's standalone N-API paint swap speeds up width/diff by 10–30× but still freezes solid during any 250ms main-thread stall). The real choice is between two structural isolation architectures:

   - **A — Out-of-process native TUI frontend (Rust `Ratatui`/`opentui_rust` or Go) over Pi's NDJSON RPC + declarative/overlay extension widget protocol (Spike 3).** UI runs in its own native process with zero V8 GC (`0.27ms` p95, `0` stalls during 4×250ms Node freezes, `0` scroll drift). Highest responsiveness ceiling; requires migrating `footer`, `pi-subagents`, `pi-background-tasks`, and `ctx.ui.custom()` onto a declarative widget + remote-overlay RPC protocol. (recommended)
   - **B — Node `worker_threads` UI / Agent split (Spike 2), optionally paired with a native N-API width/paint helper.** Keeps 100% TypeScript and isolates typing/scrolling from agent/extension stalls (`250.7ms → 18.4ms` p99, `0` stalls), but the UI thread remains on V8 (a repeat run still hit a `46.6ms` UI GC spike) and `ctx.ui.custom()` modals still need a key-forwarding bridge.

   <!-- vantage: question id=OQ-FB3 leaning="A (Out-of-process native TUI over Pi RPC) — only full process isolation removes both extension blocking and V8 GC pauses from the typing/scrolling loop permanently." -->

   _Leaning:_ A (Out-of-process native TUI over Pi RPC) — only full process isolation removes both extension blocking and V8 GC pauses from the typing/scrolling loop permanently.

   **Answer:**
   > _(empty — fill in when decided)_
