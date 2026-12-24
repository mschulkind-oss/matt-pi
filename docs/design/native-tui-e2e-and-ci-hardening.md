---
title: "Real-RPC PTY smoke tests, seeded -race chaos fuzzing, and one authoritative CI parity gate for pi-native-tui"
status: accepted
stage: DECIDED
stage-since: 2026-12-24
next: "Add 'docs/storybook/**' to pull_request.paths in .github/workflows/native-tui-visual.yml and assert PR gallery coverage in tests/test_ci_workflows.py, then advance to BUILT and graduate"
tags: [pi, tui, native-tui, e2e, chaos, testing, storybook, ci]
summary: "Offline real-RPC PTY smoke testing, deterministic seeded Go -race interactive chaos verification, refreshed Storybook PTY captures, and consolidated GitHub Actions parity gating for pi-native-tui."
vantage:
  status-chip: true
---

# Real-RPC PTY smoke tests, seeded -race chaos fuzzing, and one authoritative CI parity gate for pi-native-tui

**Status:** 2026-12-24 (`7eac49030d`). Four of five decisions are shipped and verified; one pull-request trigger gap remains before graduation ([`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) lists `docs/storybook/**` under `push.paths` only, not under `pull_request.paths`). MEASURED on shipped layers: `TestAppChaos` passes under `-race` across 3 seeds × 600 steps (1,800 steps in 15.51s, 0 races, 0 panics); `npm run test:native-tui-e2e` passes 6/6 live PTY tests in 23.4s; `npm run storybook:check` passes 48 frame pairs (12 identical, 36 accepted, 0 unexpected) plus full-session parity (0 unexpected diffs); [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) passes 5/5 tests in 0.001s.

> **In short.** `pi-native-tui` closes the full-screen visual and protocol blind spots that previously slipped past mock-only CI by pairing an offline real-RPC PTY smoke suite and a seeded Go `-race` state-machine chaos fuzzer with refreshed Storybook PTY captures enforced by a single GitHub Actions workflow.

**Why it matters.** Synthetic mock-RPC scripts and isolated formatter diffs missed regressions across the real Node `pi --mode rpc` boundary, concurrent Bubble Tea `Update`/`View` interleavings, and stale Dec 18 PTY frames, while two overlapping CI workflows split ownership and left `storybook:check` unenforced on pull requests.

**The shape.** Three verification layers owned by one CI workflow: a Node + Python PTY E2E harness in [`native-tui-real-rpc-e2e.test.mjs`](../../tests/tools/native-tui-real-rpc-e2e.test.mjs), a seeded Go `-race` chaos fuzzer in [`app_chaos_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go), and refreshed Storybook captures gated by [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) and [`test_ci_workflows.py`](../../tests/test_ci_workflows.py).

**Cost.** CI runs the compiled `pi-native-tui` binary against a real built `forks/pi` Node process (~23s) and executes 1,800 `-race` chaos steps (~15.5s) on triggered runs, and deletes the duplicate `native-tui-qa.yml` workflow.

**Start at [Real-RPC PTY end-to-end smoke suite](#real-rpc-pty-end-to-end-smoke-suite)** — the full-stack boundary test that exercises the real Go and Node processes together.

**Needs your ruling:** None.

**Reads with:** [UI Storybook reference](../reference/ui-storybook.md) (primary CI/Storybook graduation target), [native TUI daily driver reference](../reference/native-tui-daily-driver/README.md) (primary runtime/testing graduation target), [scroll stability reference](../reference/scroll-stability.md) (viewport anchoring invariants extended to Go), and [main-session visual parity design](./native-tui-main-session-parity.md) (the visual parity work this gate locks in).

---

## Goals and non-goals

### Goals

- Exercise the compiled `pi-native-tui` binary inside a real `120×36` PTY connected over stdin/stdout NDJSON to the real built `forks/pi` `--mode rpc` backend with real workspace extensions ([`footer.ts`](../../extensions/footer.ts) and [`runtime-inspect.ts`](../../extensions/runtime-inspect.ts)) loaded, entirely offline.
- Fuzz `pi-native-tui`'s Bubble Tea `App.Update` / `App.View` state machine and `a.mu` snapshot concurrency across randomized interleavings of streaming RPC events, resizes, scrolling, mouse hover/click/drag, pickers, live theme preview, and background-color flips under Go's `-race` detector with deterministic replayable seeds.
- Regenerate committed Storybook PTY captures ([`pty-frames.json`](../../tools/storybook/pty-frames.json), [`pi-pty-frames.json`](../../tools/storybook/pi-pty-frames.json)) and [`index.html`](../../docs/storybook/index.html) from the post-parity tree, gate every PR and `main` push touching Native TUI or Storybook (both `tools/storybook/**` and `docs/storybook/**`) with `npm run storybook:check`, and collapse the two overlapping Native TUI workflows into [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml).

### Non-goals

- Requiring live LLM API keys, external network access, or live model streaming in CI; offline E2E flows use a deterministic multi-turn session fixture (`--session`) and local RPC commands (`/theme`, `/info`).
- Loading [`working-stopwatch.ts`](../../extensions/working-stopwatch.ts) in the offline smoke suite (that extension drives an active-turn stopwatch during live LLM streaming and is covered separately by extension and Storybook formatter tests).
- Committing binary PNG screenshots to git; PNG rasterization stays on-demand or uploaded as CI artifacts from the configured durable artifact directory.
- Replacing unit tests for individual Go packages or TypeScript formatters; these suites guard integration, concurrency, and visual-parity boundaries.

---

## Real-RPC PTY end-to-end smoke suite

[`native-tui-real-rpc-e2e.test.mjs`](../../tests/tools/native-tui-real-rpc-e2e.test.mjs) (wired in [`package.json`](../../package.json) as `npm run test:native-tui-e2e` and discovered automatically by `npm run test:tools`) drives the real compiled Go frontend against the real Node RPC backend inside a pseudo-terminal.

```mermaid
flowchart LR
    Test["Node test runner\n(native-tui-real-rpc-e2e.test.mjs)"]
    Bridge["Python3 pty.openpty() bridge\n(120x36 TIOCSWINSZ, own pgrp)"]
    Go["pi-native-tui-go\n(compiled -mod=vendor, GOPROXY=off)"]
    Node["forks/pi --mode rpc\n(-e footer.ts -e runtime-inspect.ts)"]
    VT["VTScreen model\n(vt-screen.mjs)"]
    Diag["durableDir()/\nnative-tui-real-rpc-e2e/"]

    Test -- "keystrokes (stdin)" --> Bridge
    Bridge -- "PTY master/slave" --> Go
    Go <-- "NDJSON stdin/stdout" --> Node
    Bridge -- "PTY stdout" --> VT
    VT -- "waitFor() assertions" --> Test
    Test -. "on failure only" .-> Diag
```

### Offline setup and isolation

- **Binary build (`buildNativeTui`):** Compiles `./cmd/pi-native-tui` once per suite invocation into `<durableDir>/bin/pi-native-tui-go` using `CGO_ENABLED=0`, `GOPROXY=off`, `GOFLAGS=-mod=vendor`, `-mod=vendor`, and `-trimpath` (300 s build timeout).
- **Pi CLI resolution (`resolvePiCli`):** Resolves `PI_FORK_CLI` first, then the local fork build `forks/pi/packages/coding-agent/dist/bundle/cli.js`, then the installed `~/.local/share/pi-fork/.../dist/bundle/cli.js`. Missing all three fails fast before launching any PTY.
- **Isolated agent state (`makeAgentDir`, `withSession`):** Every test gets a fresh temporary root under `durableDir()` (`<durableRoot>/native-tui-real-rpc-e2e/`, resolved from the environment's durable artifact directory or the repo-local fallback, never `/tmp`) containing an empty `settings.json`, a custom `themes/e2e-amber.json` derived from [`dark.json`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/dark.json), a clean `work/` cwd, and a per-run `native-tui.jsonl` RPC diagnostic log (`PI_NATIVE_TUI_PERF_LOG=off`).
- **Process-group lifecycle (`PtySession`):** Spawns the Python 3 PTY bridge with `detached: true` so `kill()` delivers `SIGKILL` to the entire process group (`-pid`), terminating the bridge, `pi-native-tui-go`, and its child `pi --mode rpc` process together even on assertion failure or timeout.

### Verified live flows

| Test | Trigger / input | Verified behavior |
| :--- | :--- | :--- |
| Setup | Suite start | Compiled `pi-native-tui-go` and resolved `pi` CLI both exist on disk. |
| `(a)` Clean startup | Fresh PTY with `-e footer.ts -e runtime-inspect.ts` | Welcome header (`pi · native-tui`, `cwd:`, `model:`) renders cleanly within 15 s with real extensions attached over RPC. |
| `(b)` Multi-turn resume | `--session e2e-session.jsonl` (v3 fixture: 2 user turns, `read src/parser.ts` tool call/result, markdown) | Both user turns, assistant markdown (`bold`), and the `read` activity group render within 20 s. |
| `(c)` 3-mode activity toggles | `Ctrl+O` (`\x0f`) → `Ctrl+I` (`\x09`) → `Ctrl+Shift+I` (`\x1b[105;6u`) | `Ctrl+O` expands tool body (`export function parse`), `Ctrl+Shift+I` collapses it back to head/tail, and the second user turn and chrome stay visible across all transitions. |
| `(d)` `/theme` preview & save | `/theme`, `Down`, `Esc`, `/theme`, `e2e`, `Enter` | Live preview highlights `▸ light` without writing `"theme"` to `settings.json`; `Esc` reverts and closes; selecting `e2e-amber` persists `{"theme": "e2e-amber"}` to the isolated `settings.json`. |
| `(e)` Real extension command & exit | `/info` (from [`runtime-inspect.ts`](../../extensions/runtime-inspect.ts)) then `Ctrl+D` (`\x04`) | Command executes through real RPC without crashing (1.5 s settle) and `Ctrl+D` on an empty editor exits cleanly within 8 s. |

### Failure diagnostics

When any assertion or timeout throws inside `withSession`, `captureDiagnostics` writes four files under `durableDir()` (`<durableRoot>/native-tui-real-rpc-e2e/<test-name>/`) before rethrowing with the directory path appended to the error message:

- `final-screen.txt` — rendered plain-text snapshot from [`vt-screen.mjs`](../../tools/storybook/vt-screen.mjs).
- `pty-raw-tail.txt` — ANSI-stripped last 20,000 characters of raw PTY output.
- `pty-stderr.txt` — stderr from the Python PTY bridge.
- `rpc-stderr.jsonl` — copy of `PI_NATIVE_TUI_LOG` containing RPC lifecycle and stderr diagnostics.

On passing tests, `withSession` deletes its per-test temporary root directory cleanly.

---

## Seeded Go `-race` interactive state-machine chaos test

[`app_chaos_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go) brings the randomized chaos-testing discipline of [`scroll-stability-chaos.test.mjs`](../../tests/perf/scroll-stability-chaos.test.mjs) into `cmd/pi-native-tui` so every concurrent state transition in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) is fuzzed under Go's race detector.

### Seeded harness and concurrency model

- **Deterministic seeds and replay:** `TestAppChaos` runs `chaosSeeds = []uint64{1, 7, 42}` with `math/rand/v2` PCG (`NewPCG(seed, seed^0x9e3779b97f4a7c15)`), driving `chaosSteps = 600` interleaved steps per seed (1,800 steps total). Setting `PI_CHAOS_SEED=<uint64>` replays a single seed verbatim; invalid values fail immediately with a parse error.
- **Isolated app setup (`chaosApp`):** Constructs an `App` (`120×36`) backed by `t.TempDir()` containing two user themes (`red`, `blue`) and `settings.json` (`{"theme":"dark"}`) so `/theme` commits exercise real atomic persistence harmlessly without external RPC processes.
- **Concurrent reader goroutine:** While the main test goroutine runs `App.Update` and `App.View`, a background goroutine continuously calls `app.ViewportSnapshot()` until `stopReader` closes. Because `ViewportSnapshot` is read-only under `a.mu`, it exercises lock-safety under `-race` without disturbing the deterministic action sequence.

### Action mix

Each step picks a weighted randomized action (with a 35% early-close bias of `Esc` or `Enter` whenever a picker is open so overlays do not starve transcript, mouse, and resize coverage):

| Action group | Weight | Exercises |
| :--- | :--- | :--- |
| Streaming deltas | 24% | `text_delta` (14%) and `thinking_delta` (10%) with Markdown, inline code, fenced Go blocks, CJK (`日本語`), and long wrapping lines (`anchorCheck = true`). |
| Tool execution lifecycle | 18% | `tool_execution_start` (6%), `tool_execution_update` (6%), and `tool_execution_end` with 20% error rate (6%) across `read`/`edit`/`bash`/`write` (`anchorCheck = true`). |
| Agent lifecycle | 3% | `agent_start` / `agent_end` boundaries. |
| Terminal resize | 5% | `tea.WindowSizeMsg` across `80×24`, `120×36`, and `160×48`. |
| Mouse interaction | 26% | Wheel scroll up/down (6%), `MouseMotionMsg` hover sweeps across viewport rows (6%), stationary click-to-toggle (8%), and drag-to-select across distinct cells (6%). |
| Activity keys | 8% | `Ctrl+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`. |
| Pickers & live theme preview | 11% | Open `/model` via real `Ctrl+L` path (4%), open `/theme` (3%, `anchorCheck = true`), and picker arrows/filter/backspace/`Esc`/`Enter` (4%, `anchorCheck = true`). |
| Appearance flips | 5% | `tea.BackgroundColorMsg` toggling `color.White` / `color.Black` (`anchorCheck = true`). |

### Per-step invariants and diagnostics

After every step, `runChaosSeed` verifies five hard invariants and fails through `chaosTrace.fail` with `seed`, `step`, `action`, the rolling 12-action history, and a copy-paste `PI_CHAOS_SEED=<n> go test ...` reproducer:

1. **Zero panics** in both `App.Update` and `App.View`.
2. **Zero data races** under `go test -mod=vendor -race ./...` (covering `App.Update`, `App.View`, and concurrent `App.ViewportSnapshot`).
3. **Bounded scroll offset:** `0 <= vp.ScrollTop <= max(0, lines - vh)`.
4. **Scroll-anchor invariance (`anchorCheck` steps):** When `!before.follow`, `after.follow` must remain `false` (streaming appends, tool events, theme picker navigation, and background flips never snap a scrolled-up reader to the bottom), and when `before.lines == after.lines`, `after.top == before.top`.
5. **Strict view height:** `strings.Count(app.View().Content, "\n") + 1 <= after.rows`, preventing vertical overflow even immediately after shrinking to `80×24`.

---

## Storybook PTY refresh and consolidated CI parity gate

### Refreshed captures and dual `storybook:check` gate

- **Regenerated PTY fixtures:** [`pty-frames.json`](../../tools/storybook/pty-frames.json) holds all 20 post-parity `pi-native-tui` PTY QA scenarios (`01-startup-empty` through `20-light-theme-picker` across `80×24`, `120×36`, and `160×42`); [`pi-pty-frames.json`](../../tools/storybook/pi-pty-frames.json) holds all 6 Original Pi comparison scenarios (`01-startup-empty`, `05-rich-transcript-all`, `06-expanded-tools-and-diff`, `06b-ctrl-o-repressed`, `03-model-picker-search`, `04-resume-picker` at 120 cols); [`index.html`](../../docs/storybook/index.html) is rebuilt via `npm run storybook:build`.
- **Two-part `npm run storybook:check`:** Defined in [`package.json`](../../package.json) as `node tools/storybook/diff.mjs --check && node tools/storybook/full-session-parity.mjs --check`:
  1. [`diff.mjs`](../../tools/storybook/diff.mjs) compares 48 frame pairs (16 fixtures × 80/120/160 cols) against [`accepted-diffs.json`](../../tools/storybook/accepted-diffs.json) and fails on any unexpected cell diff.
  2. [`full-session-parity.mjs`](../../tools/storybook/full-session-parity.mjs) drives Original Pi and `pi-native-tui` through the same multi-turn session in a PTY and checks plain-text equivalence plus `userMessageBg` fill on native user rows outside the `palette-only-colors` allow-list.

### Single authoritative CI workflow: shipped vs intended trigger coverage

The duplicate `native-tui-qa.yml` workflow is deleted. [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) is the sole GitHub Actions workflow owning Native TUI verification:

| Trigger | Shipped paths (`7eac49030d`) | Intended paths (design target) |
| :--- | :--- | :--- |
| `push` (`main`) | `yolo-packs/pi-native-tui/**`, `tools/native-tui-*`, `tools/storybook/**`, `docs/storybook/**`, [`activity-row.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts), [`activity-summary.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-summary.ts), [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml), [`package.json`](../../package.json) | Same (already matches target). |
| `pull_request` | Same set **without** `docs/storybook/**` | Same full set as `push` (`main`), **including** `docs/storybook/**`. |
| `workflow_dispatch` | Manual run enabled | Same (already matches target). |

> [!WARNING]
> **Unshipped PR trigger gap:** At `7eac49030d`, `docs/storybook/**` appears only under `push.paths` in [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml), not under `pull_request.paths`. A pull request that modifies only the committed Storybook gallery (`docs/storybook/index.html`) therefore does not trigger the gate until `docs/storybook/**` is added to `pull_request.paths` and asserted inside the `pull_request:` section by [`test_ci_workflows.py`](../../tests/test_ci_workflows.py).

- **Concurrency:** `group: native-tui-visual-${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress: true`.
- **Ordered gate steps:** Installs Chromium (if absent) for PNG rasterization, builds the local `forks/pi` fork (`npm ci --ignore-scripts` + `node scripts/fork-build.mjs`), then runs all five checks sequentially:
  1. `npm run test:native-tui` (Go `-race` unit + `TestAppChaos` suite)
  2. `npm run test:native-tui-compare` (Pi vs `pi-native-tui` formatter comparison)
  3. `npm run storybook:check` (cell-level accepted-diffs + full-session visual parity gate)
  4. `npm run test:native-tui-visual` (20-scenario `120×36` PTY visual QA suite)
  5. `npm run test:native-tui-e2e` (real-RPC PTY end-to-end smoke suite)
- **Artifacts:** Uploads the `native-tui-compare`, `native-tui-qa`, and `native-tui-real-rpc-e2e` subdirectories from the workflow's workspace-scoped durable artifact directory with `if: always()`, `if-no-files-found: ignore`, and 14-day retention.
- **Structural regression guard:** [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) currently asserts that `native-tui-qa.yml` does not exist and that `native-tui-visual.yml` retains all five checks, Chromium setup, `tools/storybook/**` and activity-component triggers, and artifact uploads. Completing `D5` extends it to parse or scope the `pull_request:` block and assert `docs/storybook/**` is present there as well. Because [`gate-policy.json`](../../config/tillr/gate-policy.json) enforces `"landing_strategy": "before-merge"` and [`forks-meta-tests.json`](../../tools/gate/checks/forks-meta-tests.json) runs `npm run test:forks` (which executes [`test_ci_workflows.py`](../../tests/test_ci_workflows.py)), the designer's staging decision (subject to owner override) is to land the pre-fix assertion decorated with `@unittest.expectedFailure` first—proving the assertion fails against the current workflow while exiting 0—and remove `@unittest.expectedFailure` atomically in the follow-up commit that adds `'docs/storybook/**'` to `pull_request.paths`, rather than exempting a red commit from the gate or collapsing the test-write and workflow-edit tasks.

---

## Pure-decision / effectful-shell split and one-writer rules

| Layer | Pure decision logic | Effectful shell |
| :--- | :--- | :--- |
| Real-RPC PTY E2E ([`native-tui-real-rpc-e2e.test.mjs`](../../tests/tools/native-tui-real-rpc-e2e.test.mjs)) | `sampleSessionLines`, `stripAnsi`, `VTScreen` cell state transitions in [`vt-screen.mjs`](../../tools/storybook/vt-screen.mjs) | `buildNativeTui` (`go build`), `resolvePiCli`, `makeAgentDir`, `PtySession` (`python3` PTY subprocess + process-group `SIGKILL`), `captureDiagnostics` |
| Go `-race` chaos ([`app_chaos_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go)) | PCG action selection, `chaosState.maxTop()`, scroll-anchor and view-height invariant predicates, `chaosTrace` formatting | `chaosApp` (`t.TempDir()` theme/settings files), `App.Update`/`App.View`, concurrent `App.ViewportSnapshot()` goroutine |
| Storybook & CI gate ([`diff.mjs`](../../tools/storybook/diff.mjs), [`full-session-parity.mjs`](../../tools/storybook/full-session-parity.mjs), [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml)) | Cell-level diff classification against [`accepted-diffs.json`](../../tools/storybook/accepted-diffs.json), full-session plain-text and `userMessageBg` checks | `storybook:pty-frames` / `storybook:pi-pty-frames` capture scripts, atomic `storybook:build` gallery writer, GitHub Actions runner and artifact upload |

### One-writer rules

| Artifact or state | Single owner | Ordering / cleanup rule |
| :--- | :--- | :--- |
| Native TUI CI gate | [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) | Sole workflow; [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) fails if `native-tui-qa.yml` reappears or a required gate step is dropped. |
| E2E compiled binary & per-test temp dirs | `native-tui-real-rpc-e2e.test.mjs` via `durableDir()` (`native-tui-real-rpc-e2e/`) | Binary built once per suite under `bin/`; each test uses a unique `mkdtempSync` root deleted on pass; diagnostics written only on failure. |
| `App` viewport & UI state during chaos | `App` under `a.mu` | Main goroutine mutates serially via `App.Update`; background reader only calls `App.ViewportSnapshot()`. |
| Committed Storybook captures & HTML | `npm run storybook:pty-frames`, `npm run storybook:pi-pty-frames`, `npm run storybook:build` | Regenerated explicitly from post-parity code; CI runs read-only `npm run storybook:check` and never mutates tracked files. |

---

## Alternatives considered

| Alternative | Verdict |
| :--- | :--- |
| **Keep mocking `pi --mode rpc` in E2E tests** | Rejected — mock NDJSON scripts cannot catch real Node CLI startup, extension loading (`footer.ts`, `runtime-inspect.ts`), `--session` hydration, or real `settings.json` persistence bugs. |
| **Run live LLM calls in CI E2E tests** | Rejected — introduces API key management, network flakiness, and non-deterministic responses; a pre-recorded v3 session fixture plus real local RPC commands (`/theme`, `/info`) tests the full binary-to-binary stack deterministically offline. |
| **Use `go test -fuzz` instead of seeded PCG steps for chaos testing** | Rejected for default CI — unbounded fuzz targets do not run by default in `go test -race ./...`; a fixed-seed PCG suite (`seeds 1, 7, 42 × 600 steps`) runs on every `npm run test:native-tui` invocation with instant `PI_CHAOS_SEED=<n>` replay. |
| **Keep `native-tui-qa.yml` and `native-tui-visual.yml` as separate workflows** | Rejected — duplicated Node/Go/fork-build setup, diverged path triggers, and left `storybook:check` outside the PR gate. |

---

## Edge cases, risks, and forbidden behavior

| Risk / edge case | Mitigation |
| :--- | :--- |
| **Orphaned `pi --mode rpc` child processes on E2E timeout or failure** | `PtySession` spawns the Python bridge with `detached: true` and `finally` sends `SIGKILL` to `-child.pid`, killing the entire process group reliably. |
| **Missing local `forks/pi` build during offline runs** | `resolvePiCli` checks `PI_FORK_CLI`, then `forks/pi/packages/coding-agent/dist/bundle/cli.js`, then the installed `~/.local/share/pi-fork` bundle, failing immediately with an explicit remedy if absent. |
| **Non-reproducible chaos failures or starved actions behind an open modal** | Deterministic PCG seeds (`1, 7, 42`), `PI_CHAOS_SEED=<n>` single-seed replay, 12-action ring trace on failure, and a 35% early picker-close bias so modal overlays never starve transcript/mouse/resize steps. |
| **Gallery-only PR bypassing `storybook:check`** | Tracked as open build work (`D5`): mirror `docs/storybook/**` from `push.paths` into `pull_request.paths` in [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) and assert `pull_request:` coverage in [`test_ci_workflows.py`](../../tests/test_ci_workflows.py). |
| **Accidental workflow re-duplication or silently dropped CI steps** | [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) runs in `npm run test:forks` and fails if `native-tui-qa.yml` exists or any of the five gate commands is missing from [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml). |

**Forbidden behavior:** Never write E2E temp dirs or failure diagnostics to `/tmp` (always resolve through `durableDir()` to the configured durable artifact directory); never invoke network-dependent Go module fetches (`GOPROXY=off`, `-mod=vendor`); never commit binary PNG screenshots to git; never let `App.Update` jump a scrolled-up `!FollowEnd` viewport to bottom on streaming appends or theme re-renders.

---

## What done looks like

### Shipped and verified at `7eac49030d`

1. `npm run test:native-tui-e2e` builds `pi-native-tui` offline, spawns real `pi --mode rpc` with [`footer.ts`](../../extensions/footer.ts) and [`runtime-inspect.ts`](../../extensions/runtime-inspect.ts) inside a `120×36` PTY, passes all 6 tests (setup + flows `(a)`–`(e)`), cleans up process groups and temp roots, and captures diagnostics via `durableDir()` (`native-tui-real-rpc-e2e/`) on failure.
2. `(cd yolo-packs/pi-native-tui/src && GOPROXY=off go test -mod=vendor -race -run TestAppChaos ./cmd/pi-native-tui/)` passes all 3 seeds × 600 steps with zero races, zero panics, bounded scroll offsets, preserved `!FollowEnd` anchors, and exact `PI_CHAOS_SEED=<n>` replay diagnostics.
3. [`pty-frames.json`](../../tools/storybook/pty-frames.json) (20 scenarios), [`pi-pty-frames.json`](../../tools/storybook/pi-pty-frames.json) (6 scenarios), and [`index.html`](../../docs/storybook/index.html) are regenerated from post-parity code, and `npm run storybook:check` reports 0 unexpected diffs across both the 48-pair accepted-diffs check and the full-session parity check.
4. `native-tui-qa.yml` is deleted, [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) runs all five Native TUI checks on `main` pushes (including `docs/storybook/**`) and on PRs touching Native TUI or `tools/storybook/**` with artifact upload, and `python3 -m unittest tests/test_ci_workflows.py -v` passes 5/5 tests.

### Remaining before advancing to `BUILT` and graduating

5. Add `'docs/storybook/**'` to `pull_request.paths` in [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) so pull requests touching only the committed Storybook gallery trigger the gate, and assert that `docs/storybook/**` is present under `pull_request:` in [`test_ci_workflows.py`](../../tests/test_ci_workflows.py).

---

## Decision Ledger

All entries below record designer and operator design decisions (not owner rulings; the owner may overturn any row). Zero open questions remain.

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | Drive the real compiled `pi-native-tui` binary against real `forks/pi` `--mode rpc` with [`footer.ts`](../../extensions/footer.ts) and [`runtime-inspect.ts`](../../extensions/runtime-inspect.ts) inside a `120×36` Python PTY bridge in [`native-tui-real-rpc-e2e.test.mjs`](../../tests/tools/native-tui-real-rpc-e2e.test.mjs), offline via `--session` fixtures, with detached process-group cleanup and failure diagnostics via `durableDir()` (designer/operator decision; structural fix). | 2026-12-23 | [Real-RPC PTY end-to-end smoke suite](#real-rpc-pty-end-to-end-smoke-suite) | ✅ |
| D2 | Exclude [`working-stopwatch.ts`](../../extensions/working-stopwatch.ts) from the offline smoke suite because offline flows do not execute a live streaming LLM turn; keep stopwatch coverage in extension and Storybook formatter tests (designer decision; scope boundary). | 2026-12-24 | [Goals and non-goals](#goals-and-non-goals) | ✅ |
| D3 | Implement deterministic seeded PCG chaos testing (`seeds 1, 7, 42 × 600 steps`, `PI_CHAOS_SEED=<n>` replay, 12-action trace) with a concurrent read-only `ViewportSnapshot()` goroutine in [`app_chaos_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go) so every `go test -mod=vendor -race ./...` run guards streaming, resize, mouse, picker, and theme concurrency (designer/operator decision; structural fix). | 2026-12-23 | [Seeded Go `-race` interactive state-machine chaos test](#seeded-go--race-interactive-state-machine-chaos-test) | ✅ |
| D4 | Regenerate [`pty-frames.json`](../../tools/storybook/pty-frames.json), [`pi-pty-frames.json`](../../tools/storybook/pi-pty-frames.json), and [`index.html`](../../docs/storybook/index.html), delete the duplicate `native-tui-qa.yml`, consolidate all five Native TUI gates (including `storybook:check` and `test:native-tui-e2e`) into [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml), and lock the workflow contract in [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) (designer/operator decision; structural fix). | 2026-12-23 | [Storybook PTY refresh and consolidated CI parity gate](#storybook-pty-refresh-and-consolidated-ci-parity-gate) | ✅ |
| D5 | Mirror `'docs/storybook/**'` from `push.paths` into `pull_request.paths` in [`native-tui-visual.yml`](../../.github/workflows/native-tui-visual.yml) and assert `pull_request:` gallery coverage in [`test_ci_workflows.py`](../../tests/test_ci_workflows.py) so PRs editing only the committed Storybook gallery cannot bypass `storybook:check`; stage the red-before-green split under the `before-merge` `forks-meta-tests` gate by landing the pre-fix assertion with `@unittest.expectedFailure` first and removing `@unittest.expectedFailure` atomically in the workflow-fix commit, rejecting a gate-exempt red commit or collapsing the test-write and workflow-edit tasks (designer decision; structural fix and staging mechanism; owner may overturn). | 2026-12-24 | [Single authoritative CI workflow: shipped vs intended trigger coverage](#single-authoritative-ci-workflow-shipped-vs-intended-trigger-coverage) | — |
