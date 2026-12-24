---
title: Native TUI Real-RPC E2E Testing, Chaos Verification, and CI Parity Gate Hardening
status: settled
stage: DESIGN
created: 2026-12-23
---

# Native TUI Real-RPC E2E Testing, Chaos Verification, and CI Parity Gate Hardening

## Goal

Eliminate the testing blind spots that allowed full-screen visual and protocol regressions to slip past green CI:

1. Exercise `pi-native-tui` against the **real** Node `pi --mode rpc` backend and real workspace extensions inside a real PTY, not only a synthetic mock RPC script.
2. Stress-test `pi-native-tui`'s concurrent Bubble Tea update loop, viewport scroll anchoring, mouse hover/click hit-testing, and picker/theme state transitions under `-race`.
3. Refresh the committed Storybook PTY captures, wire `npm run storybook:check` into GitHub Actions, and collapse the duplicate `native-tui-qa.yml` and `native-tui-visual.yml` workflows into one authoritative gate.

## Non-goals

- Do not require live LLM API keys or network access in CI; the real-RPC E2E suite must run offline with a deterministic local stub provider or scripted session fixture.
- Do not commit binary PNG screenshots to git; PNGs remain on-demand or uploaded as CI artifacts under `$YOLO_DURABLE_DIR`.

## Invariants and One-Writer Rules

- **Real backend under test:** The E2E PTY suite spawns the compiled `pi-native-tui` binary talking over stdin/stdout NDJSON to the real built `forks/pi` `--mode rpc` process with real `extensions/footer.ts`, `extensions/working-stopwatch.ts`, and `extensions/runtime-inspect.ts` loaded.
- **Deterministic offline execution:** All tests run with `GOPROXY=off`, `-mod=vendor`, isolated temporary `PI_CODING_AGENT_DIR` under `$YOLO_DURABLE_DIR` (cleaned up on exit), and deterministic clocks/fixtures.
- **Single CI workflow owner:** One GitHub Actions workflow owns Native TUI race tests, formatter comparison, Storybook parity check, real-RPC E2E smoke tests, and PTY visual QA.

## Work Streams

### Add real-RPC end-to-end PTY smoke suite for `pi-native-tui`

Add an offline end-to-end PTY test suite in `tests/perf/` (or `tests/tools/`) that launches the real compiled `pi-native-tui` binary connected to the real Node `pi --mode rpc` process with real workspace extensions loaded, verifying full-stack protocol, rendering, and interaction behavior that mock-RPC tests cannot catch.

<!-- tillr: item id="item-native-tui-real-rpc-e2e-pty" paths="tests/,tools/,yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-full-session-visual-parity-gate" -->

- **c1:** A new Node test suite (`tests/tools/native-tui-real-rpc-e2e.test.mjs`, wired into `package.json` as `test:native-tui-e2e` and included in CI) builds/resolves `pi-native-tui` and the local `forks/pi` CLI, creates an isolated agent directory with sample sessions and a custom theme JSON, and drives `pi-native-tui` in a real PTY (`120x36`) connected to real `pi --mode rpc` loading real `extensions/footer.ts` and `extensions/runtime-inspect.ts`.
- **c2:** The E2E suite verifies at least these live end-to-end flows against real RPC: (a) clean startup renders the welcome header and semantic status-bar footer from `extensions/footer.ts`; (b) resuming a multi-turn session JSONL via `/resume` (or `--session`) renders user-message blocks, activity groups, and assistant markdown; (c) `Ctrl+I`, `Ctrl+O`, and `Ctrl+Shift+I` toggle 3-mode activity presentation without scroll-anchor drift; (d) `/theme` opens, arrowing live-previews a custom theme, `Esc` reverts, and `Enter` persists `"theme"` to the isolated `settings.json`; and (e) `/info` (real extension slash command) executes through RPC and renders output without crashing or hanging on exit (`Ctrl+D`).
- **c3:** On failure, the test captures the final VT screen text and RPC stderr into `$YOLO_DURABLE_DIR` (never `/tmp`) for diagnosis, cleans up child processes reliably on timeout or failure, and passes offline via `npm run test:native-tui-e2e`.

### Add Go `-race` interactive state-machine chaos test for `pi-native-tui`

Extend the chaos-testing discipline of `tests/perf/scroll-stability-chaos.test.mjs` to the Go frontend in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so concurrent RPC events, resizes, scrolling, mouse hover/click/drag, pickers, and theme switches are fuzz-tested together under `-race`.

<!-- tillr: item id="item-native-tui-interactive-chaos-test" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-full-session-visual-parity-gate" -->

- **c1:** A deterministic seeded chaos test (`app_chaos_test.go`) drives `App.Update` and `App.View` across at least 500 randomized interleaved steps covering: streaming `thinking_delta`/`text_delta` and `tool_execution_*` events, terminal resizes (`80x24`, `120x36`, `160x48`), mouse wheel scroll up/down, `MouseMotionMsg` hover sweeps, stationary click-to-toggle vs drag-to-select releases, `Ctrl+I`/`Ctrl+O`/`Ctrl+Shift+I`/`Ctrl+Shift+O`, opening/filtering/cancelling `/model` and `/theme` pickers with live theme preview, and `tea.BackgroundColorMsg` dark/light flips.
- **c2:** Every step asserts invariants: zero panics, zero data races under `go test -mod=vendor -race ./...`, `vp.ScrollTop` remains in valid bounds `[0, maxScrollTop]`, `!vp.FollowEnd` scroll anchor does not jump to bottom during streaming appends or theme re-renders, `App.View()` never exceeds terminal height, and hover/selection indices never panic on shrunk viewports.
- **c3:** Any failure prints the deterministic seed so the exact sequence is reproducible, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes cleanly.

### Refresh Storybook PTY captures, wire `storybook:check` into CI, and consolidate duplicate Native TUI workflows

Eliminate stale Dec 18 PTY frames, ensure `npm run storybook:check` gates every PR/push touching Native TUI or Storybook, and merge `.github/workflows/native-tui-qa.yml` and `.github/workflows/native-tui-visual.yml` into a single authoritative workflow.

<!-- tillr: item id="item-native-tui-ci-storybook-gate-consolidation" paths=".github/workflows/,tools/storybook/,tests/" blocked_by="item-native-tui-full-session-visual-parity-gate" -->

- **c1:** `tools/storybook/pty-frames.json` and `tools/storybook/pi-pty-frames.json` are regenerated from the post-parity codebase (including main-session user-message/welcome/activity/thinking parity and `/theme` scenarios) and `docs/storybook/index.html` is rebuilt cleanly via `npm run storybook:build`.
- **c2:** The duplicate `.github/workflows/native-tui-qa.yml` workflow is removed and `.github/workflows/native-tui-visual.yml` becomes the single Native TUI CI workflow, running: `npm run test:native-tui`, `npm run test:native-tui-compare`, `npm run storybook:check`, `npm run test:native-tui-visual`, and (when present) `npm run test:native-tui-e2e` on all Native TUI, Storybook, and Pi activity-component paths.
- **c3:** `tests/test_ci_workflows.py` (and `npm run test:forks` / `npm run test:tools` / `npm run storybook:check`) passes with zero workflow duplication or unexpected storybook diffs.
