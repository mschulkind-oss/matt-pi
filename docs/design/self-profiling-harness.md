---
title: "Self-profiling and perf-regression harness exercises every TUI and extension path locally"
date: 2026-12-16
status: in-review
stage: DESIGN
next: "Rule OQ-SP1 and OQ-SP2; then complete the self-profiling harness plan."
tags: [pi, performance, profiling, testing, design]
summary: "Replace reactive user-reported CPU profiles with a two-tier local harness: fast deterministic resource/scaling guards in npm test, and an automated node:inspector + pi-profiler self-profiling runner covering every major TUI and extension path."
vantage:
  status-chip: true
---

# Self-profiling and perf-regression harness exercises every TUI and extension path locally

**Status:** 2026-12-16. Design only; nothing is implemented. Motivated by `MATT-PI-2` and `MATT-PI-3`, where regressions in real TUI + extension interactions (`stampRenderRevision` attribution, `modelNameRegistry` hot-path reads, `BackgroundTaskStatusWidget` idle timers, `footer.ts` uncached renders) passed isolated unit tests and were only caught by live CPU profiles.

> **In short.** We should never wait for a human session to stall before seeing a CPU profile. Build a deterministic, offline, fake-provider harness that mounts the real Pi TUI together with every shipped extension, exercises all major interactive paths, enforces zero-waste structural guards in `npm test`, and profiles itself with `node:inspector` + our own `pi-profiler` Go analyzer on demand.

**Why it matters.** Isolated unit tests mock away the exact interactions that cause production stalls: a real `Text` inside `Footer` invalidating a 500-child `RoutineToolTranscript`; a 500ms background-task timer waking `TUI.requestRender()` when zero tasks are running; `pi-subagents`'s `fleet-status` calling `fs.readFileSync` + `JSON.parse` on every rendered row; or `emitBoundary` calling `buildSessionProjection()` five times back-to-back. Exercising the real stack locally with deterministic inputs lets us catch every one of those in seconds.

**The shape.** Two cleanly separated tiers sharing one scripted workload library:
- **Tier 1 (Deterministic structural & resource guards):** fast, timing-independent assertions (counts of `renderVersion()` child scans, `requestRender()` idle wakeups, `fs.*Sync`/`readdir` calls, `child_process.spawn` calls, and scroll-anchor invariants) that cannot flake on busy machines.
- **Tier 2 (Automated CPU self-profiler):** runs realistic multi-second workloads under `node:inspector` (`Profiler.enable` / `Profiler.start`), writes `.cpuprofile` + `perf-stalls.jsonl` under `$YOLO_DURABLE_DIR/pi-profiler/self/`, and invokes our `pi-profiler` Go binary to rank hotspots and evaluate frame/stall budgets.

**Cost.** Maintaining a fake-provider interactive driver and keeping it aligned when extension registration hooks evolve. Running Tier 2 takes ~15–30 seconds of wall time, so it stays separated from fast edit-test loops unless opted in.

**Start at [§3](#3-the-two-tier-architecture)** for the Tier 1 / Tier 2 split and [§4](#4-scenario-catalog) for the five required scenarios.

**Needs your ruling:** [OQ-SP1](#OQ-SP1), [OQ-SP2](#OQ-SP2).

**Reads with:** [the plan seed](self-profiling-harness-plan.md), [the scroll-stability design](scroll-stability.md), and [the interactive frame-budget design](interactive-frame-budget.md).

## 1. Goals and non-goals

**Goals.**

- **G1 — Zero-flake CI guards (Tier 1).** Catch O(N) version scans, hot-path sync I/O, idle timer wakeups, and redundant tree walks via deterministic counters — never wall-clock flakiness.
- **G2 — Full-stack coverage across all shipped extensions.** Exercise `extensions/footer.ts`, `extensions/perf-flight-recorder.ts`, `extensions/usage-capture.ts`, `forks/pi-subagents` (`fleet-status`, `model-names`, `native-supervisor-channel`), `forks/pi-background-tasks` (`BackgroundTaskStatusWidget`), `forks/pi-automode`, and `forks/pi-extensions` (`pi-session-recap`) mounted inside the real TUI.
- **G3 — Automated self-profiling (`npm run perf:profile`).** One command captures CPU profiles across all scenarios and runs `pi-profiler` to print ranked self/inclusive hotspots and budget verdicts.
- **G4 — Zero network, zero live LLM cost.** All scenarios use an in-process deterministic fake streaming provider with seeded token deltas and tool calls.

**Non-goals.**

- Replacing live-session `perf-flight-recorder` or `pi-profiler --on-stall` (those remain essential for host-scheduler contention and real-provider edge cases).
- Micro-benchmarking V8 internals or tracking sub-millisecond variance across CPU models in CI.
- Profiling third-party external extensions not owned by `matt-pi` (e.g., `tillr-status.ts`, which lives in `project:tillr`).

## 2. Why deterministic counters beat wall-clock assertions in CI

Containerized CI and shared workstations experience host CPU contention (`schedWaitMs` in `MATT-PI-3`). A wall-clock assertion like "frame < 5ms" flakes under load, whereas **structural counters are 100% deterministic**:
- `childRenderVersionCalls` on a 500-child transcript during 100 sibling `Footer`/`Editor` updates must be `0` (not "fast").
- `fs.readFileSync` + `fs.statSync` calls during a 200-frame render burst must be `0`.
- `tui.requestRender()` calls during a 2-second idle window with 0 active tasks/runs must be `0`.
- `buildSessionProjection` tree walks during a single turn boundary must be `<= 1`.

Wall-clock frame times, jank counts, and CPU sample shares belong in **Tier 2 (`npm run perf:profile`)**, where `node:inspector` + `pi-profiler` produce full flame/hotspot evidence and compare against the budgets in [the interactive frame-budget design](interactive-frame-budget.md).

## 3. The two-tier architecture

### 3.1 Pure decision vs. effectful shell

- **Pure scenario & verdict layer:**
  - Scenario descriptors declare deterministic event sequences (initial transcript size, scripted keystrokes, scroll deltas, fake stream chunks, subagent state transitions, background-task lifecycles, warning injections).
  - Pure budget evaluator takes `(counters, frameTimings, profilerReport)` and returns `{ pass, violations[] }`.
- **Effectful runner shell:**
  - Boots the real `TuiAltScreen` (with a headless in-memory `Terminal` capturing raw ANSI output) + `InteractiveMode` / component tree + real extension factories.
  - Installs reversible counter hooks around `fs`, `child_process`, `tui.requestRender`, and `renderVersion` (Tier 1) or attaches `node:inspector` `Profiler` + `perf-flight-recorder` (Tier 2).
  - Writes Tier 2 artifacts exclusively under `$YOLO_DURABLE_DIR/pi-profiler/self/<timestamp>-<scenario>/` (never `/tmp`, never tracked repo paths) and invokes `pi-profiler` to render the hotspot summary.

### 3.2 One-writer rules

| Artifact / state | Single writer | Rule |
| :--- | :--- | :--- |
| Instrumentation hooks (`fs`, `child_process`, `requestRender`) | Harness `CounterScope` | Installed before scenario start and unconditionally restored in `finally`; scenarios never run concurrently in the same process. |
| Self-profile bundles (`cpuprofile.json`, `report.json`) | Tier 2 runner | Written under `$YOLO_DURABLE_DIR/pi-profiler/self/<run-id>/`; read-only to `pi-profiler`. |
| Budget thresholds | Single shared config module | Referenced by both Tier 1 tests and Tier 2 verdict evaluator so limits never drift. |

### 3.3 Degenerate & failure paths

- **Missing `pi-profiler` binary:** Tier 2 auto-builds via `npm run build:profiler` if the binary is absent, or exits non-zero with the exact build command if `go` is unavailable — never silently skips analysis.
- **Scenario crash or uncaught exception:** `finally` restores all patched hooks, stops the `node:inspector` session, writes whatever partial profile was captured, and fails with a non-zero exit code.
- **Empty scenario / 0 frames rendered:** Treated as a test failure (`framesRendered === 0`), preventing vacuously green runs.

## 4. Scenario catalog

Every scenario runs against the real TUI + all shipped extensions. **Toy 3-line `Text` stubs are forbidden for Tier 2 profiling:** Spike 0 demonstrated that synthetic minimal fixtures can report `~1.2ms` p95 while real 8-hour sessions with 700 MB heaps, syntax-highlighted markdown, giant tool outputs, and concurrent extensions still stall. Tier 2 must replay **real heavy session transcripts** (anonymized/sanitized JSONL fixtures containing large bash/diff outputs, nested markdown/code blocks, thinking blocks, and compaction checkpoints) under realistic heap pressure:

1. **`idle-all-extensions`:** Session open at idle for 3 simulated seconds with 0 running subagents and 0 active background tasks.
   - *Catches:* stray `setInterval(() => requestRender())` (like `BackgroundTaskStatusWidget`), idle `readdir`/`statSync`/`spawn` polling storms.
2. **`heavy-real-transcript-typing-and-scroll`:** Replay a real multi-hundred-turn session JSONL (large diffs, syntax-highlighted markdown, collapsed/expanded routine tool groups, bash outputs) with realistic heap occupancy; drive 200 editor keystrokes + 100 scroll-up/down steps + live footer updates.
   - *Catches:* unattributed `stampRenderRevision()`, revision-ring overflow, O(N) `renderVersion`/`structuralVersion`/`updateVirtualChildRenders`, markdown/highlighting cost, GC pauses, and uncached `footer.ts` renders.
3. **`subagent-fleet-and-supervisor`:** 20 concurrent simulated subagent runs across multiple models, `fleet-status` widget rendering 200 frames, `resolveModelDisplayName` across all rows, and supervisor channel `listRequestFilesAsync` polls.
   - *Catches:* hot-path `readSource`/`parseJson`/`statSync` in `model-names.ts`, `derivedDisplayName` recomputation, `readdir({ withFileTypes: true })` allocations, O(runs × frames) string formatting.
4. **`streaming-and-turn-boundaries`:** Rapid fake-provider token deltas (60 chunks/sec with large markdown/code blocks), tool start/end bursts, turn settlement (`emitBoundary` / `agent_settled`), compaction/branch-summary checkpoints, and concurrent background extension work.
   - *Catches:* unmemoized `buildSessionProjection()`, mid-stream render stalls, compaction attribution regressions, main-thread contention between streaming and extensions.
5. **`scroll-up-chaos-matrix`:** Shares the 12-mutation matrix defined in [the scroll-stability design](scroll-stability.md#4-exhaustive-mutation-matrix-test) while scrolled up.
   - *Catches:* viewport drift, `\x1b[3J` scrollback wipes, accidental `followingEnd` re-engagement.

## 5. What done looks like

- `npm test` runs all Tier 1 deterministic guards across all 5 scenarios in under 10 seconds with zero flakiness.
- `npm run perf:profile` runs all 5 scenarios under `node:inspector`, feeds every `.cpuprofile` through `pi-profiler`, and prints a single ranked hotspot + frame-budget table for the developer to act on immediately.
- Re-introducing any of the `MATT-PI-2` or `MATT-PI-3` bugs (removing `owner` from `Text`'s `stampRenderRevision`, removing `model-names.ts` caching, removing `BackgroundTaskStatusWidget`'s idle check, or removing `footer.ts` memoization) deterministically fails Tier 1.

## Open Questions

1. 💬 **OQ-SP1: Where should Tier 2 CPU self-profiling (`npm run perf:profile`) run — manual/on-demand, or also as a CI job?**

   Tier 1 deterministic counter guards run in under 10 seconds and belong in default `npm test`. Tier 2 runs multi-second `node:inspector` CPU profiles across 5 scenarios (~20–30s total) and invokes the Go `pi-profiler` analyzer. Putting Tier 2 inside default `npm test` slows every local edit-test cycle, while keeping it purely manual risks forgetting to run it before a release.

   - **A — Tier 1 in `npm test`; Tier 2 as `npm run perf:profile` plus a dedicated CI workflow.** Keeps local `npm test` fast (<10s) while running full CPU self-profiles automatically on PRs/releases and whenever we run `npm run perf:profile` locally. (recommended)
   - **B — Both Tier 1 and Tier 2 inside `npm test`.** Every local `npm test` pays ~25s extra, guaranteeing profiles are always fresh.
   - **C — Tier 1 in `npm test`; Tier 2 strictly manual.** Zero CI cost, but hotspots not covered by a Tier 1 counter are only found when someone remembers to run `npm run perf:profile`.

   <!-- vantage: question id=OQ-SP1 leaning="A (Tier 1 in npm test; Tier 2 as npm run perf:profile plus a dedicated CI workflow) — keeps local iteration fast while making self-profiling automatic before landing." -->

   _Leaning:_ A (Tier 1 in `npm test`; Tier 2 as `npm run perf:profile` plus a dedicated CI workflow) — keeps local iteration fast while making self-profiling automatic before landing.

   **Answer:**
   > _(empty — fill in when decided)_

2. 💬 **OQ-SP2: Should we also wire the fork unit-test suites (`forks/pi`, `forks/pi-subagents`, `forks/pi-automode`, `forks/pi-background-tasks`, `forks/pi-extensions`) into `npm test` or a separate script?**

   Today `npm run test:forks` only checks `bin/pi-forks.list` metadata and patch-branch cleanliness — it does not execute the Vitest or `node --test` suites living inside `forks/*` (and some forks lack installed `node_modules` in the jail unless resolved via the Pi runtime or installed). Wiring them into a runnable gate catches fork regressions immediately, including the new tests we just added in `forks/pi/packages/tui/test/` and `forks/pi/packages/coding-agent/test/`.

   - **A — Add `npm run test:fork-units` (with a shared resolver/setup) and run it in CI + pre-publish, keeping `npm test` focused on fast product + Tier 1 tests.** Avoids bloating every quick local `npm test` with full upstream Pi Vitest suites while ensuring fork unit tests actually execute before landing. (recommended)
   - **B — Run all fork unit suites inside default `npm test`.** One command runs everything, at the cost of a much slower default test loop and requiring fork devDependencies to be provisioned.
   - **C — Only run our targeted regression tests from `forks/*` inside `npm test`.** Fast and focused, but leaves the rest of the fork test suites unexecuted locally.

   <!-- vantage: question id=OQ-SP2 leaning="A (Add npm run test:fork-units and run in CI + pre-publish) — closes the blind spot without making the inner dev loop sluggish." -->

   _Leaning:_ A (Add `npm run test:fork-units` and run in CI + pre-publish) — closes the blind spot without making the inner dev loop sluggish.

   **Answer:**
   > _(empty — fill in when decided)_
