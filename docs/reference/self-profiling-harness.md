---
title: "Self-profiling and perf-regression harness"
status: accepted
stage: CURRENT
verified: 2026-12-17
verified_commit: 88744543a
covers:
  - tests/perf/
  - tools/run-fork-units.mjs
  - .github/workflows/perf-profile.yml
tags: [pi, performance, profiling, testing, reference]
summary: "Two-tier local performance harness (deterministic structural guards in npm test and automated node:inspector + pi-profiler CPU profiling in npm run perf:profile) plus the shared-resolver fork unit runner."
vantage:
  status-chip: true
---

# Self-profiling and perf-regression harness

**Status:** Verified 2026-12-17 against `88744543a`.

The self-profiling and perf-regression harness exercises the real Pi terminal user interface (`InteractiveMode` and `TuiAltScreen`) mounted with every shipped `matt-pi` extension against an offline, in-process fake streaming provider. It separates fast, timing-independent structural guards (Tier 1, run in `npm test`) from automated `node:inspector` CPU profiling and 60/30 FPS frame-budget analysis via `pi-profiler` (Tier 2, run on demand and in a dedicated CI workflow), alongside a shared-resolver runner for the five fork unit-test suites.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Budget thresholds & pure verdict evaluators | [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) | `TIER1_BUDGETS`, `TIER1_BASELINE_CEILINGS`, `FRAME_BUDGETS`, `evaluateTier1Budget`, `evaluateFrameBudget` |
| Deterministic instrumentation scope | [`tests/perf/counter-scope.mjs`](../../tests/perf/counter-scope.mjs) | `CounterScope`, `withCounterScope` |
| Headless TUI & fake streaming provider | [`tests/perf/headless-driver.mjs`](../../tests/perf/headless-driver.mjs) | `HeadlessTerminal`, `createFakeStreamingProvider`, `createHeadlessTuiSession`, `SHIPPED_EXTENSION_PATHS` |
| Fork dependency ESM resolver | [`tests/perf/perf-resolver.mjs`](../../tests/perf/perf-resolver.mjs) | `registerHooks` (wrapping [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs)) |
| Tier 1 scenario tests (Scenarios 1–4) | [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs) | `node:test` suite run by `npm run test:perf` |
| Tier 1 scroll-stability chaos matrix (Scenario 5) | [`tests/perf/scroll-stability-chaos.test.mjs`](../../tests/perf/scroll-stability-chaos.test.mjs) | `node:test` suite run by `npm run test:perf` |
| Tier 2 CPU self-profiler runner | [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) | `resolveSelfProfileRoot`, `ensureProfilerBinary`, `formatVerdictTable`, `countRecorderStalls` |
| Fork unit-test runner | [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs) | `discoverSuites`, `buildNodeOptions`, `parseArgs` |
| Dedicated Tier 2 CI workflow | [`.github/workflows/perf-profile.yml`](../../.github/workflows/perf-profile.yml) | `perf-profile` job (`npm run perf:profile`) |

**Reads with:** [the scroll-stability design](../design/scroll-stability.md) and [the interactive frame-budget design](../design/interactive-frame-budget.md).

---

## Principles and invariants

**Deterministic structural guard** *(coined here)* — a timing-independent assertion on resource or algorithmic work (such as synchronous filesystem calls, idle render wakeups, or redundant tree walks) rather than elapsed wall-clock time. Not a wall-clock benchmark, which depends on host CPU scheduling and flakes on shared runners.

**One-writer rules:**

| State / artifact | Single writer | Invariant |
| :--- | :--- | :--- |
| Process-global hooks (`fs`, `fs/promises`, `child_process`, `tui.requestRender`, `Container.prototype.renderVersion`, tracked child `renderVersion`, `SessionManager.prototype.buildSessionProjection`) | `CounterScope` ([`tests/perf/counter-scope.mjs`](../../tests/perf/counter-scope.mjs)) | Installed before the measured phase and unconditionally restored in `finally`, syncing ESM builtin exports on both install and restore. Scenarios never run concurrently in the same process. |
| Tier 2 self-profile bundles (`<scenario>.cpuprofile`, `perf-stalls.jsonl`, `capture.json`) | Tier 2 runner ([`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs)) | Written exclusively under `$YOLO_DURABLE_DIR/pi-profiler/self/<timestamp>-<scenario>/`; read-only to `pi-profiler`. |
| Tier 1 & Tier 2 budget thresholds | [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) | Shared module imported by Tier 1 tests and Tier 2 verdict evaluation so target limits never drift. |

**Core invariants:**

- **Zero wall-clock assertions in Tier 1.** Tier 1 tests (`npm run test:perf`) assert structural counters and scroll-anchor invariants only; idle windows use mocked timers (`node:test` timer mocks) so busy CI hosts cannot cause timing flakes.
- **Fail closed on zero frames or missing timings.** `withCounterScope` throws if `framesRendered === 0`, the Tier 2 runner throws if a scenario records zero frames, and `evaluateFrameBudget` returns `status: "incomplete"` (never a pass) on empty or non-finite frame timings.
- **Fail closed on transient artifact paths.** `resolveSelfProfileRoot` refuses unset, relative, or `/tmp` / `/var/tmp` paths (including symlink targets under those directories) so profiles are never written to ephemeral storage or tracked repository paths.
- **Zero network and zero live LLM traffic.** Every scenario runs against `createFakeStreamingProvider` in-process with seeded token chunks and tool calls.

> [!WARNING]
> Do not add wall-clock latency assertions (such as "frame < 5 ms") to Tier 1 `npm test` suites. Containerized CI and shared workstations experience host scheduler wait (`schedWaitMs`), so wall-clock thresholds belong exclusively in Tier 2 (`npm run perf:profile`).

> [!WARNING]
> Do not raise `TIER1_BASELINE_CEILINGS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) to silence a new regression. Those ceilings are temporary ratchets for four pre-existing hotspots on `main`; they move only downward toward `TIER1_BUDGETS`.

### What this harness is not

- Not a replacement for live-session `perf-flight-recorder` or `pi-profiler --on-stall`, which remain required for host-scheduler contention and real-provider edge cases.
- Not a V8 micro-benchmark suite tracking sub-millisecond variance across CPU models in CI.
- Not a profiler for external extensions owned outside `matt-pi` (such as `tillr-status.ts`, which lives in `project:tillr`).

---

## Architecture

The harness splits pure scenario/budget evaluation from the effectful terminal and profiler shell, sharing one headless driver across both tiers:

```mermaid
flowchart LR
  Driver["Headless driver + fake provider\n(tests/perf/headless-driver.mjs)"]
  T1["Tier 1: CounterScope + node:test\n(npm run test:perf)"]
  T2["Tier 2: node:inspector Profiler\n(npm run perf:profile)"]
  Budgets["Pure evaluators & thresholds\n(tests/perf/budgets.mjs)"]
  GoBin["pi-profiler Go analyzer\n(yolo-packs/pi-profiler/src)"]
  Artifacts["Durable bundles\n$YOLO_DURABLE_DIR/pi-profiler/self/"]

  Driver --> T1
  Driver --> T2
  T1 --> Budgets
  T2 --> Artifacts
  Artifacts --> GoBin
  GoBin --> Budgets
  T2 --> Budgets
```

### Headless driver and dependency resolution

`createHeadlessTuiSession` boots a real `InteractiveMode` over `TuiAltScreen` (or main screen when requested) backed by `HeadlessTerminal`, an in-memory terminal that captures raw ANSI output chunks, advertises Kitty keyboard protocol support without frame-ack probing, and auto-replies to primary device-attribute (`DA1`) probes. It creates an isolated temporary session directory (removed on `dispose()`), disables external discovery (`noExtensions`, `noSkills`, `noPromptTemplates`, `noThemes`, `noContextFiles`), and loads the seven shipped extensions listed in `SHIPPED_EXTENSION_PATHS` directly as factories.

It wraps `renderer.doRender` so callers can observe per-frame render durations via `setFrameListener`, and restores the original method during `dispose()`.

Before importing SDK or fork modules, [`tests/perf/perf-resolver.mjs`](../../tests/perf/perf-resolver.mjs) extends [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs) with Node ESM `registerHooks` so bare fork dependencies (such as `yaml`, `typebox`, and `get-east-asian-width`) resolve from shared local fork `node_modules` roots without duplicate installs, substituting an inline no-op stub for `unbash` when absent.

### Tier 1: Deterministic structural guards

`npm run test:perf` (part of `npm test`) executes every `*.test.mjs` file under [`tests/perf/`](../../tests/perf/) in single-digit seconds:

- `CounterScope` patches synchronous `node:fs` read/stat/readdir/access methods, async `readdir` (`fs` and `fs/promises`), `child_process` process-spawning APIs, `tui.requestRender` (tracking both total and idle-window calls via `markIdle`), `Container.prototype.renderVersion`, individual children's `renderVersion` on `trackedContainers`, and `SessionManager.prototype.buildSessionProjection`.
- `evaluateTier1Budget` compares a counter snapshot against `TIER1_BUDGETS` merged with any explicit override map and returns `{ pass, violations }`.
- Four pre-existing hotspots on `main` currently pass through temporary `TIER1_BASELINE_CEILINGS` overrides in [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs) while strict `0`/`1` targets remain encoded in `TIER1_BUDGETS`.

### Tier 2: Automated CPU self-profiler

`npm run perf:profile` runs [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) sequentially across all five scenarios:

1. Validates `$YOLO_DURABLE_DIR` via `resolveSelfProfileRoot` and ensures the `pi-profiler-go` binary exists (auto-building via `npm run build:profiler` if absent, or exiting non-zero with the build command if `go` is unavailable).
2. For each scenario, creates a private bundle directory, sets `PI_PERF_LOG_DIR` to that directory so `perf-flight-recorder` writes `perf-stalls.jsonl` alongside the profile, attaches a `node:inspector/promises` `Session`, enables the V8 CPU profiler, and runs the workload while recording per-frame `doRender` timings.
3. In `finally`, stops the profiler, writes `<scenario>.cpuprofile` and `capture.json` (plus an empty `perf-stalls.jsonl` if no stalls occurred), disconnects the inspector, disposes the headless session, and restores `PI_PERF_LOG_DIR`.
4. Invokes `pi-profiler report <cpuprofile> --stalls <stallsPath> --json --top 10`, combines frame timings with recorder jank/stall counts via `evaluateFrameBudget`, and prints a single ranked hotspot and 60/30 FPS verdict table.

`evaluateFrameBudget` classifies each scenario into one of four verdicts: `60fps-pass`, `30fps-floor`, `fail`, or `incomplete`. By default, `perf-profile.mjs` exits non-zero on `incomplete` verdicts or uncaught errors; passing `--strict` or setting `PERF_PROFILE_STRICT=1` also fails the process on any `fail` verdict.

In CI, [`.github/workflows/perf-profile.yml`](../../.github/workflows/perf-profile.yml) runs `npm run perf:profile` on pull requests, published releases, and manual dispatch, uploading `$YOLO_DURABLE_DIR/pi-profiler/self` as a workflow artifact.

### Fork unit-test runner

`npm run test:fork-units` runs [`tools/run-fork-units.mjs`](../../tools/run-fork-units.mjs) in CI ([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)) while keeping default `npm test` fast. It injects [`tests/helpers/pi-sdk-resolver.mjs`](../../tests/helpers/pi-sdk-resolver.mjs) via `NODE_OPTIONS` (`--import`) so both top-level and child Node processes resolve shared fork packages without duplicate `node_modules` trees.

`discoverSuites` configures unit suites across `forks/pi`, `forks/pi-subagents`, `forks/pi-automode`, `forks/pi-background-tasks`, and `forks/pi-extensions`, skipping suites whose optional host dependencies or runtimes (such as `bun`, `unbash`, or `forks/pi/node_modules`) are absent and reporting the skip reason explicitly.

---

## Scenario catalog

All five scenarios mount the real TUI and every shipped extension via `createHeadlessTuiSession`:

1. **`idle-all-extensions`:** Holds an idle session with zero active subagents or background tasks (mocked timers across a multi-second window in Tier 1; a short real-time sleep in Tier 2). Catches stray interval `requestRender()` wakeups and idle filesystem or process polling.
2. **`heavy-real-transcript-typing-and-scroll`:** Populates `chatContainer` with a few hundred alternating `Markdown` (with fenced diffs) and `Text` entries, then drives a burst of editor keystrokes, periodic footer invalidations, and PageUp/PageDown scroll steps. Catches unattributed render invalidations, `O(N)` child `renderVersion()` scans, markdown/diff render cost, and uncached footer work. *(Replaying sanitized real JSONL session transcripts under multi-hundred-MB heap pressure is not yet implemented; both tiers currently synthesize the transcript in memory.)*
3. **`subagent-fleet-and-supervisor`:** Instantiates `SubagentFleetStatus` with a simulated fleet of 20 runs across four models and drives repeated `resolveModelDisplayName` lookups and widget invalidations/renders. Catches uncached model-name filesystem reads and per-frame formatting overhead. *(Direct `native-supervisor-channel` request-directory polling is not yet exercised by either tier.)*
4. **`streaming-and-turn-boundaries`:** Streams deterministic markdown and fenced-code turns through `session.prompt` via `createFakeStreamingProvider` and counts `buildSessionProjection` calls per turn boundary. Catches redundant session-projection walks and mid-stream render overhead.
5. **`scroll-up-chaos-matrix`:** Scrolls up (`!followEnd`) in a populated transcript and fires concurrent mutations (streaming deltas, tool lifecycle/collapse, turn completion, history-window appends, warnings/errors/status, lag warnings, stray output notices, compaction/branch summaries, subagent/background widgets, footer height changes, overlays, and terminal resize). Tier 1 runs the full 12-mutation matrix plus `TuiMainScreen` and resize checks in [`tests/perf/scroll-stability-chaos.test.mjs`](../../tests/perf/scroll-stability-chaos.test.mjs); Tier 2 runs a concurrent-mutation scroll-up workload and asserts zero `\x1b[3J` scrollback erases.

---

## Failure modes and recovery

| Failure mode | Behavior |
| :--- | :--- |
| `pi-profiler-go` binary missing | `ensureProfilerBinary` runs `npm run build:profiler`; if `go` fails or is missing, exits non-zero with the exact build command. Never silently skips analysis. |
| `YOLO_DURABLE_DIR` unset, relative, or under `/tmp` | `resolveSelfProfileRoot` throws before running any scenario. |
| Scenario throws or crashes mid-run | `CounterScope` (`finally`) restores every patched global hook and resyncs ESM exports; Tier 2 (`finally`) stops the inspector, writes any captured profile, disposes the session, restores `PI_PERF_LOG_DIR`, and exits non-zero. |
| Scenario renders zero frames | `withCounterScope` and Tier 2 both throw, preventing vacuously green runs. |
| Missing or non-finite Tier 2 frame timings | `evaluateFrameBudget` returns `status: "incomplete"`, causing `perf-profile.mjs` to exit non-zero even without `--strict`. |
| Forbidden `\x1b[3J` scrollback erase during scroll-up | Fails both Tier 1 Scenario 5 and Tier 2 `scroll-up-chaos-matrix`. |

---

## Why it's this way

| ID | Ruling | Rationale |
| :--- | :--- | :--- |
| OQ-SP1 | Keep Tier 1 deterministic guards in `npm test` and isolate Tier 2 (`npm run perf:profile`) to on-demand runs plus a dedicated CI workflow on PRs and releases. | Running `node:inspector` CPU profiling across five scenarios adds tens of seconds and host-dependent wall-clock variance; merging it into `npm test` would slow edit-test loops and introduce CI flakes. |
| OQ-SP2 | Run `forks/*` unit suites through `npm run test:fork-units` (with shared resolver) in CI, separate from default `npm test`. | Keeps `npm test` focused on fast product and Tier 1 tests while still exercising fork unit suites without duplicating `node_modules` across snapshots. |

---

## Current values

Verified at `88744543a`. The prose above explains what each setting is for; this table is the only place exact numbers, flags, and paths are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Tier 1 strict targets | `0` idle `requestRender`, `0` `childRenderVersionCalls`, `0` `fsSyncCalls`, `0` `fsReaddirCalls`, `0` `spawnCalls`, `<= 1` `buildSessionProjection` per turn boundary, `>= 1` `framesRendered` | `TIER1_BUDGETS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) |
| Tier 1 temporary baseline ceilings | `idle-all-extensions`: `fsSync <= 700`, `fsReaddir <= 5`; `heavy-real-transcript-typing-and-scroll`: `childRenderVersion <= 3000`; `subagent-fleet-and-supervisor`: `fsSync <= 8000`; `streaming-and-turn-boundaries`: `buildSessionProjection <= 5`, `fsSync <= 100` | `TIER1_BASELINE_CEILINGS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) |
| 60 FPS target / 30 FPS floor | 60 FPS: `p95 <= 16.6 ms`, `p99 <= 33.3 ms`, `component <= 4.0 ms`; 30 FPS floor: `p95 <= 33.3 ms`, `p99 <= 50.0 ms`, `component <= 8.0 ms` | `FRAME_BUDGETS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) |
| Jank / stall thresholds | Jank `>= 50.0 ms` (`maxJankCount: 0`); stall `>= 150.0 ms` (`maxStallCount: 0`) | `FRAME_BUDGETS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) |
| Headless terminal default size | `120 × 40` columns/rows | `HeadlessTerminal` in [`tests/perf/headless-driver.mjs`](../../tests/perf/headless-driver.mjs) |
| Tier 1 Scenario 1 simulated idle window | `3000 ms` in `250 ms` mocked timer ticks | [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs) |
| Tier 2 Scenario 1 real idle sleep | `1200 ms` | [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Scenario 2 transcript & input burst | `300` children, `200` keystrokes, `100` scroll steps | [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs), [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Scenario 3 fleet size & frame burst | `20` runs across `4` models; `200` frames (Tier 1) / `60` frames (Tier 2) | [`tests/perf/tier1-scenarios.test.mjs`](../../tests/perf/tier1-scenarios.test.mjs), [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Tier 2 V8 profiler sampling interval | `1000 µs` | [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Tier 2 artifact root & permissions | `$YOLO_DURABLE_DIR/pi-profiler/self/<timestamp>-<scenario>/` (dirs `0700`, files `0600`) | `resolveSelfProfileRoot` in [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Tier 2 strict-mode flag & env var | `--strict` or `PERF_PROFILE_STRICT=1` | [`tests/perf/perf-profile.mjs`](../../tests/perf/perf-profile.mjs) |
| Tier 2 CI artifact retention | `14` days (`pi-profiler-self`) | [`.github/workflows/perf-profile.yml`](../../.github/workflows/perf-profile.yml) |
| Fork resolver search roots | `PI_CODING_AGENT_PACKAGE_ROOT`, `WORKFLOW_TEST_SDK_ROOT`, `~/.local/share/pi-fork/node_modules`, `~/.pi/agent/yolo-patched/*/node_modules` | [`tests/perf/perf-resolver.mjs`](../../tests/perf/perf-resolver.mjs) |
| npm scripts | `npm run test:perf`, `npm run perf:profile`, `npm run test:fork-units`, `npm run build:profiler` | [`package.json`](../../package.json) |
