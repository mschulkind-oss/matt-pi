---
title: "Self-profiling harness implementation plan"
date: 2026-12-16
status: accepted
stage: DECIDED
next: "Execute Items 1, 3, and 4 via tillr git-lean (Tier 1 harness, Tier 2 perf:profile + CI, and test:fork-units)."
depends-on:
  - ./self-profiling-harness.md
---

# Self-profiling harness implementation plan

**Status:** 2026-12-16 — completed against `5aea8986c`, ready for implementation. The [self-profiling harness design](self-profiling-harness.md) wins on behavior.

## File map & reuse

- **[tests/](../../tests/) (`tests/perf/`)** — new deterministic fake-provider headless TUI driver, `CounterScope` (hooking `fs.*Sync`/`readdir`, `child_process.spawn`, `tui.requestRender`, and `renderVersion` child scans), shared budget config module, and Tier 1 scenarios 1–4 (`idle-all-extensions`, `heavy-real-transcript-typing-and-scroll`, `subagent-fleet-and-supervisor`, `streaming-and-turn-boundaries`).
- **[tests/helpers/pi-sdk-resolver.mjs](../../tests/helpers/pi-sdk-resolver.mjs)** — existing ESM loader hook; extend (or wrap in a runner under [tools/](../../tools/)) to resolve `yaml`, `get-east-asian-width`, and `unbash` from `~/.local/share/pi-fork/node_modules` and `~/.pi/agent/yolo-patched/*/node_modules` so `npm run test:fork-units` runs fork unit suites directly under Node 24 without duplicate installs.
- **[extensions/perf-flight-recorder.ts](../../extensions/perf-flight-recorder.ts)** — already implements `captureInProcessCpuProfile` via `node:inspector`; reuse or mirror its session lifecycle for Tier 2.
- **[yolo-packs/pi-profiler/src/](../../yolo-packs/pi-profiler/src/)** — Go CPU profile analyzer (`npm run build:profiler` builds `./pi-profiler-go`); Tier 2 auto-builds it if absent and invokes it for ranked hotspots and 60/30 FPS verdicts.
- **[package.json](../../package.json)** — add `test:perf` (included in `test`), `perf:profile` (Tier 2), and `test:fork-units` (excluded from default `test`).
- **[.github/workflows/ci.yml](../../.github/workflows/ci.yml)** and a new `.github/workflows/perf-profile.yml` — wire `npm run test:fork-units` into CI/pre-publish and Tier 2 `npm run perf:profile` into its dedicated PR/release workflow.

## Traps & invariants

- **Zero wall-clock assertions in Tier 1:** Tier 1 tests assert deterministic structural counters only (`childRenderVersionCalls === 0`, `fs.*Sync === 0`, `idleRequestRenderCalls === 0`, `buildSessionProjection <= 1`) so busy CI hosts never flake.
- **`CounterScope` cleanup & fail-closed:** `CounterScope` unconditionally restores all patched hooks in `finally` and fails any scenario where `framesRendered === 0`.
- **Durable Tier 2 artifacts:** `npm run perf:profile` writes `.cpuprofile` and `perf-stalls.jsonl` exclusively under `$YOLO_DURABLE_DIR/pi-profiler/self/<timestamp>-<scenario>/` (never `/tmp`, never tracked repo paths).

## Build slices

1. **Item 1 (Tier 1 harness + scenarios 1–4):** `tests/perf/` driver, `CounterScope`, scenarios 1–4, and `npm run test:perf` wired into `npm test` (`< 10s`).
2. **Item 4 (`npm run test:fork-units`):** shared resolver/runner executing unit suites across `forks/pi`, `forks/pi-subagents`, `forks/pi-automode`, `forks/pi-background-tasks`, and `forks/pi-extensions`, wired into CI.
3. **Item 3 (Tier 2 `npm run perf:profile` + CI):** `node:inspector` runner + `pi-profiler` invocation across all 5 scenarios + dedicated `.github/workflows/perf-profile.yml` (depends on Item 1 and the [interactive frame-budget](interactive-frame-budget.md#decision-ledger) verdict classifier).
