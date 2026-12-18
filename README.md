# Pi (`matt-pi`)

This repository is **Matt's modified Pi**: a Pi coding agent distribution with a set of fork
patches, reusable extensions, profiling tools, and fork tooling kept together. It is not a neutral
upstream Pi distribution and it is not a general-purpose drop-in for other people's profiles.
Upstream Pi lives at [earendil-works/pi](https://github.com/earendil-works/pi).

Today the supported way to run this tree is through **YOLO Jail**. A standalone installer
(`npm`, `npx`, or a non-jail launcher) does not exist yet. Product configuration, credentials, model
seats, and launch wiring are supplied by the consuming environment rather than stored here.

## What is in this repository

| Path | What it holds |
| :--- | :--- |
| `pack.json` | The single aggregate YOLO pack for the whole product: patched Pi program, six patched extension forks with their guarded host-only package, reusable extensions, and the profiler program and skill. |
| `forks/` | Plain source snapshots of the seven fork trees: `pi`, `pi-subagents`, `pi-background-tasks`, `pi-manage-todo-list`, `pi-automode`, `pi-session-search`, `pi-extensions`. No old Git history is required; snapshots are the source trees. |
| `extensions/` | Reusable Pi extensions selected from the product pack, plus a portable YOLO pack manifest (`extensions/pack.json`). Personal/work-only settings stay outside this repository. |
| `yolo-packs/pi-fork/` | YOLO pack that builds and delivers the patched Pi (`patch/pi`). |
| `yolo-packs/pi-fork-extensions/` | YOLO pack manifest for the six patched extension forks and their Pi package list. |
| `yolo-packs/pi-profiler/` | The `pi-profiler` Go binary, reporting skill, and source. |
| `yolo-packs/fork-pins/` | Recorded fork pin, remote, and upstream-base triples. |
| `bin/` | `pi-forks` fork authoring driver and `patch-branches-publish` publisher. |
| `tools/queued-message-states/`, `tools/session-liveness/` | Product suites for queue state and liveness behavior. |
| `tests/` | Fork driver tests, product extension tests, and patch-series checks. |
| `docs/` | Design and research notes. |
| [`docs/reference/cached-compaction.md`](docs/reference/cached-compaction.md) | As-built reference for default-off, per-route cache-preserving compaction summaries, content-free telemetry, offline report CLI, and bounded manual route-probe harness. |

## Running with YOLO Jail (current path)

1. YOLO selects packs by repository path. Select the repository root once through `pack.json`
   to receive the whole product (patched Pi, six patched extension forks, reusable extensions,
   and the profiler program plus skill). Choose the root pack bare if the skill must keep the
   unprefixed name `pi-performance-report`. The `extensions/`, `yolo-packs/pi-fork/`,
   `yolo-packs/pi-fork-extensions/`, and `yolo-packs/pi-profiler/` packs remain for selecting
   one piece at a time.
2. Validate a pack from a clean checkout without launching:

   ```sh
   yolo pack lint .
   yolo pack lint extensions
   yolo pack lint yolo-packs/pi-fork
   yolo pack lint yolo-packs/pi-fork-extensions
   yolo pack lint yolo-packs/pi-profiler
   ```

3. A launch is the final proof of a fork patch branch; a jail-side build is a substitute for
   compiling and testing, not for a real launch.

If you are adapting this for your own use, copy the portable pieces you need (`extensions/`,
`forks/`, tooling) and supply your own profiles, credentials, model seats, and YOLO config. Those
environment-specific pieces are deliberately absent here.

## High-level changes in this fork

These are the themes, not an exhaustive diff against upstream:

- **Provider and routing work.** OpenRouter route reporting (`or-route.ts`), Bedrock flex-tier
  selection for flex-only models (`bedrock-flex.ts`), Codex prompt-cache lifetime metadata
  (`codex-cache-lifetime.ts`), and core routing/cache/usage records.
- **Transcript, display, and terminal UI.** Collapsed routine-tool activity, compact vs legacy
  presentation, configurable inspection views, thinking/response rendering fixes, a repo-owned
  footer (`footer.ts`), foreground run timing (`working-stopwatch.ts`), and a completion bell
  (`turn-bell.ts`).
- **Session reliability and visibility.** Queued-message journal and status
  (`queued-message-watch.ts`), session start/resume/fork markers (`session-lifecycle.ts`), tool-call
  liveness watchdogs in core, quota-failure waits and durable pending-message delivery
  (`quota-resume.ts`), and usage capture.
- **Forked extensions.** Patched `pi-subagents`, background tasks, todo list, automode, session
  search, and session-recap (`pi-extensions`).
- **Performance diagnostics.** An in-process stall flight recorder and CPU capture
  (`perf-flight-recorder.ts`), the attachable inspector (`pi-inspector.ts`), the standalone
  `pi-profiler` binary, and saved-profile reporting.
- **Fork delivery tooling.** `pi-forks` for patch-branch/series authoring, sealed fingerprint
  builds, lane checkouts, drift checks, and `patch-branches-publish` for reviewed rewrites.

## Direction: thin core, rich extensions

The target architecture is to modify upstream Pi core as little as possible and put behavior in
extensions. The fork's core patches should be focused on **evolving extension support itself**
(hooks, entry renderers/hints/activity, provider and payload hooks, usage/request records, liveness
or interface gaps an extension cannot fill) plus the small set of core-only fixes that cannot be
expressed outside the process. New behavior should first try to live in `extensions/`, with core
changes justified by a missing extension seam rather than by convenience.

## Patch branches and local hooks

Each fork has a `patch/<fork>` branch in this repository, based on its upstream
`upstream_base` with one snapshot commit on top. The pack `patch_branch` locators point at
those branches, so the repository itself is the delivery source.

Tracked git hooks live in `hooks/`:

- `pre-push` refuses direct rewrites of `patch/*` branches and publishes the other required
  patch branches through `bin/patch-branches-publish`.
- `post-merge` and `post-rewrite` fetch remote `patch/*` refs and fast-forward local copies
  when that is safe, leaving diverged branches untouched.

Enable them in any clone with `./hooks/install` (or `git config core.hooksPath hooks`). The
hooks resolve paths from their own location, so pointing Git at any checkout of this
repository is enough; nothing depends on an external workspace.

## Model fallbacks

Per-model fallbacks make provider content-policy refusals recoverable without changing the
default model. Configure ordered exact model references in settings:

```json
{
  "modelFallbacks": {
    "openrouter/deepseek/deepseek-v4.1-flash-1214:floor@300k": [
      "openrouter/deepseek/deepseek-v4.1-flash-1214:morph-fp8"
    ]
  }
}
```

On a deterministic provider content-policy refusal (`HTTP 451` or `censorship_blocked`), Pi
switches the session model to the first available fallback and retries the failed turn or
compaction summary. The switch is session-only, stays in effect for the rest of the session,
and does not rewrite the global default. Other errors keep their normal retry behavior.

## Build and test## Build and test

The repository is self-contained for its own checks. You need Node 24+, Python 3.11+, Git, and Go
(for the profiler). A local Pi SDK install is needed only by a few SDK-integration tests; the
extension tests fall back to the YOLO Pi install when present.

```sh
npm test                      # extensions, product tools, fork driver, patch-series, profiler
npm run test:extensions       # reusable extension unit/regression suites
npm run test:tools            # queued-message-states + session-liveness suites
npm run test:forks            # pi-forks driver suite + pin inventory checks
npm run test:patch-series     # static patch-series/pack checks
npm run test:profiler         # Go profiler tests (cd yolo-packs/pi-profiler/src)
npm run build                 # build the pi-profiler binary (CGO_ENABLED=0)
```

The profiler can also be built directly:

```sh
cd yolo-packs/pi-profiler/src
CGO_ENABLED=0 go build -trimpath -o ./pi-profiler-go ./cmd/pi-profiler
```

The seven fork trees are source snapshots, not built packages. Building a fork individually uses
that fork's own package scripts (for example `npm ci && npm run build:pkg` in
`forks/pi-subagents`), and the Pi fork build recipe belongs to `yolo-packs/pi-fork` and requires
upstream Pi dependencies. Old Git history is intentionally not included.

## CI and fork upkeep

CI is self-contained:

- `.github/workflows/ci.yml` runs the product suites and build (`npm test`, `npm run build`) on
  pushes to `main` and `patch/**`, on pull requests, nightly, and on manual dispatch. Its
  `fork-extensions` matrix runs each active extension fork's own checks through
  `tools/run-fork-ci.sh`; `pi`, `pi-extensions`, and `pi-background-tasks` build the local Pi fork
  when they need its patched runtime or types. The full `pi` check suite runs in the
  scheduled/dispatch-only `fork-deep` job.
- `.github/workflows/fork-drift.yml` runs hourly. `tools/fork-drift.py check` resolves each pack's
  followed upstream target (release, release prefix, branch head, or pinned ref), replays the fork
  snapshot delta over its recorded `upstream_base` in a bare cache, and reports `current`,
  `drift-clean`, or `conflict`. A conflict opens or updates a single issue naming the files an
  agent must reconcile and fails the run; clean drift is left for the daily update.
- `.github/workflows/fork-update.yml` runs daily. `tools/fork-drift.py update --apply` advances
  cleanly-applying snapshots, their manifest entries, and fork pins, opens a PR for the updates, and
  reports conflicts through the same agent issue.

Local equivalents:

```sh
python3 tools/fork-drift.py check --json
python3 tools/fork-drift.py update --apply --fork pi-automode
bash tools/run-fork-ci.sh pi-automode
python3 -m unittest tests/test_fork_drift.py
```

`tools/fork-drift.py` reads `follow` and `source` from each pack, so changing a fork's upstream
policy is a pack change, not a workflow change. Snapshot files are collected from the repository
index plus untracked non-ignored files, so local `node_modules` or build output never enters a
fork delta.

## License

Original code in this repository is dual-licensed under **Apache-2.0 OR MIT** (`LICENSE` and
`LICENSE-MIT`). The fork trees under `forks/` keep their upstream MIT licenses and notices; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). [`extensions/footer.ts`](./extensions/footer.ts) now uses an original,
purpose-built status bar implementation; the MIT attribution for the earlier `pi-archimedes` port is
retained in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for historical releases. Releasable fork
branches must keep upstream ancestry and notices.
