---
title: "Upstream extension points & fork isolation"
status: accepted
stage: CURRENT
verified: 2026-12-22
verified_commit: b2b900a6da
covers:
  - forks/fork-snapshots.manifest.json
  - forks/pi/
  - forks/pi-subagents/src/matt-pi/
  - forks/pi-background-tasks/matt-pi/
  - forks/pi-manage-todo-list/src/matt-pi/
  - forks/pi-session-search/src/matt-pi/
  - forks/pi-automode/tests/matt-pi/
  - extensions/session-recap/
  - tools/sync-fork-upstream.mjs
  - tools/project-patch-branches.py
tags: [pi, forks, extension-points, upstream, reference]
summary: "As-built reference for matt-pi's thin-core, rich-extensions architecture: isolated matt-pi/* modules across all six active forks, owned extensions/session-recap/, persistent shallow upstream sync cache, and CI-projected origin/patch/* branches."
vantage:
  status-chip: true
---

# Upstream extension points & fork isolation

**Status:** Verified 2026-12-22 against `b2b900a6da` (core extraction landed in `3d8898dd5`; clean-room `pi-subagents` & extension fork isolation landed in `f84d9765e`, `bef83787d`, `ddfd53f2a`, `fe044e29b`; `forks/pi` synced to upstream `v1.11.0` in `b03b977d8`).

`matt-pi` keeps `main:forks/*` as the single source of truth for all six active forks (`pi`, `pi-subagents`, `pi-background-tasks`, `pi-manage-todo-list`, `pi-session-search`, `pi-automode`) while minimizing merge friction against upstream releases.

## Architecture

1. **Thin core, rich extensions.** Custom behaviors live in `extensions/` (including owned `extensions/session-recap/`, retired out of `forks/pi-extensions`) behind minimal, upstream-idiomatic core hooks (`appendUsage`, `registerMessageHints`, `setSemanticSurface`, `requestSemanticDialog`, `runtime_inspect`).
2. **Clean-room `matt-pi/*` fork modules.** Fork-specific customizations inside each extension fork are isolated under `matt-pi/*` modules (e.g., `forks/pi-subagents/src/matt-pi/`, `forks/pi-background-tasks/matt-pi/`, `forks/pi-manage-todo-list/src/matt-pi/`, `forks/pi-session-search/src/matt-pi/`) with tests under `test/matt-pi/*` (or `__tests__/matt-pi/*`), leaving upstream files with minimal hook call sites.
3. **CI-projected `origin/patch/*` branches.** Pushing to `main` triggers `.github/workflows/publish-patch-branches.yml`, which runs `tools/project-patch-branches.py` to project `main:forks/<name>` onto `origin/patch/<name>`. Local `hooks/pre-push` warns when a `main` push modifies `forks/*/.github/workflows/*` (which GitHub's `GITHUB_TOKEN` cannot push).
4. **Fast persistent shallow upstream sync.** `tools/sync-fork-upstream.mjs` maintains a persistent `--depth=1` cache per fork under `$YOLO_DURABLE_DIR/upstream-cache/<fork>` and performs synthetic 3-way merges (`git commit-tree`) against `forks/fork-snapshots.manifest.json`.

## Verification

- `npm run test:tools` (covers `sync-fork-upstream.test.mjs`, `run-fork-units.test.mjs`)
- `npm run test:fork-units`
- `.github/workflows/ci.yml` and `.github/workflows/publish-patch-branches.yml`
