---
title: "Self-profiling harness implementation plan (seed)"
date: 2026-12-16
status: draft
stage: DESIGN
next: "Survey the tree and complete this plan, then implement Tier 1, Tier 2, and test:fork-units."
depends-on:
  - ./self-profiling-harness.md
---

# Self-profiling harness implementation plan (seed)

**Status:** 2026-12-16 — seeded during design; not a hand-off, and incomplete until `self-profiling-harness.md` is accepted.

## Surfaced touchpoints (verify against tree when planning)

- `tests/helpers/pi-sdk-resolver.mjs` — existing ESM loader hook; check whether extending it to resolve `get-east-asian-width`, `yaml`, and `unbash` from `/home/agent/.local/share/pi-fork/node_modules` and `/home/agent/.pi/agent/yolo-patched/*/node_modules` unlocks running fork tests directly under Node 24 without duplicate installs (for `npm run test:fork-units`, per [OQ-SP2](self-profiling-harness.md#decision-ledger)).
- `yolo-packs/pi-profiler/src/` — existing Go CPU profile analyzer (`npm run build:profiler` produces `./pi-profiler-go`); check its CLI flags for headless offline analysis of a `.cpuprofile` path + JSON report output.
- `extensions/perf-flight-recorder.ts` — already uses `node:inspector` (`captureInProcessCpuProfile`); check what helper can be shared or mirrored cleanly by the Tier 2 runner.
- `package.json` — scripts to add (`perf:profile` and `test:fork-units`, per [OQ-SP1](self-profiling-harness.md#decision-ledger) and [OQ-SP2](self-profiling-harness.md#decision-ledger)).
- Durable output path: `$YOLO_DURABLE_DIR/pi-profiler/self/` (never `/tmp`, per repo work rules).
