---
title: "Native TUI real-RPC smoke suite and seeded chaos test"
status: accepted
stage: CURRENT
verified: 2026-12-25
verified_commit: b6f5fe8a13
covers:
  - tests/tools/native-tui-real-rpc-e2e.test.mjs
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go
tags: [pi, tui, native-tui, e2e, pty, rpc, chaos, race-detector, testing, reference]
summary: "The two integration suites that guard pi-native-tui: an offline PTY smoke suite driving the compiled Go binary against a real pi --mode rpc process, and a seeded, replayable chaos test of the App state machine under Go's race detector."
vantage:
  status-chip: true
---

# Native TUI real-RPC smoke suite and seeded chaos test

**Status:** Verified 2026-12-25 against `b6f5fe8a13`. MEASURED: both `npm run test:native-tui-e2e` and `TestAppChaos` under `-race` pass on this tree.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [UI Storybook reference](../ui-storybook.md) (the visual gates and the CI workflow that runs both suites), [Scroll stability](../scroll-stability.md) (the equivalent chaos matrix for Original Pi), and [Activity presentation and mouse](activity-and-mouse.md).

Two suites guard the boundaries that unit tests and mocked RPC scripts cannot reach. The **real-RPC smoke suite** runs the compiled frontend in a pseudo-terminal (PTY) against a real Node `pi --mode rpc` process. The **chaos test** drives the frontend's state machine through random but replayable event sequences while Go's race detector watches.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Real-RPC smoke suite | [`native-tui-real-rpc-e2e.test.mjs`](../../../tests/tools/native-tui-real-rpc-e2e.test.mjs) | `buildNativeTui`, `resolvePiCli`, `makeAgentDir`, `PtySession`, `withSession`, `captureDiagnostics` |
| Terminal screen model | [`vt-screen.mjs`](../../../tools/storybook/vt-screen.mjs) | `VTScreen` |
| Chaos test | [`app_chaos_test.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go) | `TestAppChaos`, `runChaosSeed`, `chaosApp`, `chaosTrace` |

---

## Terms

- **Real-RPC** *(coined here)* — a test in which the frontend's RPC peer is the actual built Pi command-line program, with real extensions loaded. Not a test against a script that replays canned RPC messages, which is what the Storybook full-session gate uses for `pi-native-tui`.
- **Chaos test** — a test that applies a long random sequence of events and checks the same invariants after every one. Here the sequence is fixed by a seed, so it is not open-ended fuzzing: the same seed always produces the same actions.
- **Anchor check** *(coined here)* — the assertion, applied only to steps that stream content or re-render the theme, that a reader who has scrolled up is not moved. Resize, mouse, and activity-toggle steps are exempt because they may legitimately move the viewport.

## Invariants and one-writer rules

- **No model call.** No smoke flow submits a prompt. Conversation content comes from a session file written by the test, and interaction uses local commands.
- **No network in the Go build.** The binary is built from vendored modules with the module proxy disabled.
- **Nothing under `/tmp` in the smoke suite.** Binaries, per-test state, and diagnostics all resolve through `durableDir()`.
- **No user state.** Every smoke test gets its own agent directory, so a developer's settings, themes, and sessions are neither read nor written.
- **One mutator in the chaos test.** Only the test goroutine calls `App.Update` and `App.View`. The background goroutine calls `App.ViewportSnapshot`, which takes the same lock and never mutates; that is what keeps a seed's action sequence deterministic.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| Compiled smoke-suite binary | `buildNativeTui` | Built once, when the test file loads. |
| Per-test root (agent directory, working directory, session file, RPC log) | `withSession` | Deleted when the test passes; kept when it fails. |
| Failure diagnostics | `captureDiagnostics` | Written only on failure, one directory per test name, so a later failure of the same test overwrites the earlier one. |

---

## How it works

### Real-RPC smoke suite

```mermaid
flowchart LR
    Test["Node test runner"]
    Bridge["Python PTY bridge\n(own process group)"]
    Go["pi-native-tui"]
    Node["pi --mode rpc\n+ footer.ts\n+ runtime-inspect.ts"]
    VT["VTScreen model"]
    Diag["durableDir()"]

    Test -- "keystrokes" --> Bridge
    Bridge -- "PTY" --> Go
    Go <-- "NDJSON" --> Node
    Bridge -- "terminal output" --> VT
    VT -- "screen text" --> Test
    Test -. "on failure" .-> Diag
```

Setup runs when the file loads, before any test. `buildNativeTui` compiles the frontend, then `resolvePiCli` picks the Pi program: `PI_FORK_CLI` if that path exists, then the local `forks/pi` build, then the installed fork. If none exists the whole file fails with a message naming the remedy.

`withSession` then gives each test a fresh root: an agent directory with empty settings and one custom theme (`e2e-amber`), an empty working directory, and an RPC log. `PtySession` starts a small Python bridge that owns the PTY, feeds its output to `VTScreen`, and polls the rendered screen text.

| Flow | Input | What the test asserts |
| :--- | :--- | :--- |
| (a) Startup | none | The welcome header, `cwd:`, and `model:` appear with both extensions loaded. |
| (b) Resume | `--session` with a two-turn file containing a `read` tool call | Both user turns, the assistant's text, and the `read` activity appear. |
| (c) Activity toggles | `Ctrl+O`, `Ctrl+I`, `Ctrl+Shift+I` | `Ctrl+O` reveals the tool body, the final `Ctrl+Shift+I` hides it, and the second user turn stays on screen throughout. |
| (d) Theme picker | `/theme`, `Down`, `Esc`, then `/theme`, `e2e`, `Enter` | Preview does not write `"theme"`; `Esc` closes the picker (inline by default); `Enter` saves `e2e-amber` to the isolated `settings.json`. |
| (e) Extension command and exit | `/info`, then `Ctrl+D` | The process survives the command and exits after `Ctrl+D`. |

> [!WARNING]
> Two flows assert less than their test names say. Flow (a) loads [`footer.ts`](../../../extensions/footer.ts) but does not assert any footer text, and flow (e) does not assert what `/info` prints or the exit code. A regression that only blanks the footer or the `/info` output passes this suite.

### Smoke-suite cleanup and diagnostics

The bridge runs in its own process group, and `withSession` always finishes by killing that group. This takes down the bridge, `pi-native-tui`, and its `pi --mode rpc` child together, including after a timeout or a failed assertion.

On failure, `captureDiagnostics` saves the final screen, the tail of the terminal output with escape sequences removed, the bridge's stderr, and the frontend's RPC log. The error message ends with the directory's path. CI uploads the suite's durable directory; see the [CI workflow](../ui-storybook.md#authoritative-ci-workflow).

### Seeded chaos test

`TestAppChaos` runs one subtest per default seed. Each builds an `App` with temporary theme and settings files and no RPC client, then injects events directly. Every step picks one weighted random action, applies it, and checks the invariants below.

| Action group | Share of steps | Anchor check |
| :--- | :--- | :--- |
| Mouse: wheel, hover sweep, stationary click, drag to select | about a quarter | no |
| Streaming assistant text and thinking | about a quarter | yes |
| Tool start, update, and end, some ending in error | under a fifth | yes |
| Model and theme pickers: open, navigate, filter, commit, cancel | about a tenth | theme open and picker keys only |
| Activity presentation keys | under a tenth | no |
| Terminal resize across three sizes | a few percent | no |
| Light/dark background change | a few percent | yes |
| Agent start and end | a few percent | no |

Those shares apply while no picker is open. An open picker swallows most input, so while one is open about a third of steps close it instead; without that bias, the transcript, mouse, and resize paths would rarely run.

After every step the test requires:

1. **No panic** in `App.Update` or `App.View`.
2. **A valid scroll offset**, between zero and the last full screen of the transcript.
3. **A stable anchor** on anchor-checked steps: a scrolled-up viewport does not start following the end, and if the line count did not change, its top line does not move.
4. **A view that fits**: `App.View` never returns more lines than the terminal has rows, including immediately after shrinking.

The race detector adds a fifth condition across the whole run: no unsynchronized access between the mutating goroutine and the concurrent snapshot reader. It applies only when the test runs with `-race`, as `npm run test:native-tui` does.

### Replaying a chaos failure

A failure prints the seed, the step, the most recent actions, and a command that replays that seed alone through `PI_CHAOS_SEED`. An unparsable value fails the test rather than falling back to the default seeds. Replay reproduces the action sequence exactly; the timing of the snapshot reader still varies, so a race report may need more than one run.

> [!WARNING]
> In the printed action list, the number in a `key_N` entry does not identify the activity key that was sent: the label and the key come from separate random draws. Replay the seed to see which key it was.

## What this does not cover

- **Live model streaming.** The smoke suite never runs a model turn. Streaming is covered by the chaos test's injected events.
- **The request stopwatch.** [`working-stopwatch.ts`](../../../extensions/working-stopwatch.ts) is active only during a model turn, so the smoke suite does not load it. Extension and Storybook formatter tests cover it.
- **Visual parity.** The smoke suite checks screen text, not colors or cell styles. The [Storybook gates](../ui-storybook.md) own those.
- **RPC behavior under chaos.** The chaos test has no RPC peer, so it cannot find protocol or process-lifecycle bugs.

> [!WARNING]
> Do not replace the Pi process in the smoke suite with a mock to make it faster. Startup, extension loading, session loading, and settings persistence across the process boundary are the reason the suite exists. Do not convert the chaos test to `go test -fuzz` either: fuzz targets do not generate new inputs during an ordinary `go test` run, so the routine gate would stop exercising random sequences.

---

## Why it's this way

These ids belong to this page. The [overview's decision table](README.md#why-its-this-way) uses the same numbers for unrelated rulings.

| ID | Ruling |
| :--- | :--- |
| D1 | Drive the compiled frontend against the real Pi RPC process with [`footer.ts`](../../../extensions/footer.ts) and [`runtime-inspect.ts`](../../../extensions/runtime-inspect.ts) in a PTY, offline from session files, with process-group cleanup and durable failure diagnostics *(designer/operator decision; owner may overturn)*. |
| D2 | Leave [`working-stopwatch.ts`](../../../extensions/working-stopwatch.ts) out of the smoke suite, because no smoke flow runs a model turn *(designer decision; owner may overturn)*. |
| D3 | Use fixed default seeds, single-seed replay, a recent-action trace, and a concurrent read-only snapshot goroutine, so every race-detector run of the Go tests includes the chaos test *(designer/operator decision; owner may overturn)*. |

## Current values

Verified at `b6f5fe8a13`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Smoke suite command | `npm run test:native-tui-e2e` (also matched by `npm run test:tools`) | [`package.json`](../../../package.json) |
| Chaos test command | `npm run test:native-tui` (all Go tests with `-race`) | [`package.json`](../../../package.json) |
| Smoke PTY size | `120×36` | `COLS`, `ROWS` in [`native-tui-real-rpc-e2e.test.mjs`](../../../tests/tools/native-tui-real-rpc-e2e.test.mjs) |
| Smoke tests | 1 setup check and 5 flows | [`native-tui-real-rpc-e2e.test.mjs`](../../../tests/tools/native-tui-real-rpc-e2e.test.mjs) |
| Durable directory | `native-tui-real-rpc-e2e/` under the configured durable artifact directory (with repo-local fallback; never `/tmp`) | `durableDir` |
| Diagnostic files | `final-screen.txt`, `pty-raw-tail.txt`, `pty-stderr.txt`, `rpc-stderr.jsonl` | `captureDiagnostics` |
| Screen wait timeout | 15 s by default; 20 s for resumed transcripts | `PtySession.waitFor` and flows (b), (c) |
| Exit timeout after `Ctrl+D` | 8 s | `PtySession.quit` |
| Go build timeout | 300 s | `buildNativeTui` |
| Pi program override | `PI_FORK_CLI` | `resolvePiCli` |
| Chaos seeds and length | `1`, `7`, `42`; 600 steps each | `chaosSeeds`, `chaosSteps` in [`app_chaos_test.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go) |
| Chaos replay | `PI_CHAOS_SEED=<n>` | `TestAppChaos` |
| Chaos terminal sizes | `80×24`, `120×36`, `160×48` | `chaosSizes` |
| Picker close bias | 35% of steps while a picker is open | `runChaosSeed` |
| Failure trace length | 12 actions | `chaosTrace.push` |
