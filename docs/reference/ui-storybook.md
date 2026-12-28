---
title: "UI Storybook — deterministic Go and TypeScript visual review harness"
status: accepted
stage: CURRENT
verified: 2026-12-26
verified_commit: 495ec28684
covers:
  - tools/storybook/
  - tools/storybook/lockstep/
  - tools/native-tui-compare.mjs
  - tools/native-tui-qa.mjs
  - yolo-packs/pi-native-tui/src/cmd/storybook-runner/
  - tests/tools/storybook.test.mjs
  - tests/tools/storybook-diff.test.mjs
  - tests/tools/storybook-dev-server.test.mjs
  - tests/tools/full-session-parity.test.mjs
  - tests/tools/menu-parity.test.mjs
  - tests/tools/lifecycle-parity.test.mjs
  - docs/storybook/
  - .github/workflows/native-tui-visual.yml
  - tests/test_ci_workflows.py
tags: [pi, tui, storybook, svg, html, screenshots, parity, testing, reference]
summary: "As-built reference for the matt-pi visual parity storybook, cell-level accepted-diffs gate, full-session, menu, and lifecycle PTY parity gates, Original Pi vs pi-native-tui comparison & visual QA suites, the single Native TUI CI workflow, and just dev SSE live-reload hub."
vantage:
  status-chip: true
---

# UI Storybook — deterministic Go and TypeScript visual review harness

**Status:** Verified 2026-12-26 against `495ec28684` by reading the tools, the workflow, and their tests; the full PTY and rendering suites and the lockstep gate were not re-run for this check. MEASURED at an earlier commit, `b6f5fe8a13`: `tests/test_ci_workflows.py` passed 6/6. `storybook:check` was last recorded passing at `7eac49030d`.

The UI Storybook renders `matt-pi` terminal surfaces using the real Go (`pi-native-tui`) and TypeScript (`extensions/` and Original Pi) rendering code against curated deterministic fixtures, compiles them into a unified 3-tab self-contained HTML hub (`docs/storybook/index.html`) with side-by-side cell-level diffs governed by `tools/storybook/accepted-diffs.json`, gates formatter, main-session, menu, and lifecycle parity through the four checks of `npm run storybook:check`, serves live-reloading previews via `just dev`, and pairs with the 48-check comparison suite (`npm run test:native-tui-compare`) and 20-scenario full-screen PTY visual matrix (`npm run test:native-tui-visual`).

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Go story runner | `yolo-packs/pi-native-tui/src/cmd/storybook-runner` | `FrameJson`, `RowJson`, `CellJson`, `buildStories`, `linesToRows` |
| TypeScript story runner | `tools/storybook/ts-runner.mjs` | `collectTsStories`, `ansiLinesToRows` |
| Pure SVG & HTML compiler | `tools/storybook/frame-to-svg.mjs`, `tools/storybook/hub.mjs` | `frameToSvg`, `graphemeWidth`, `buildHubHtml` |
| Gallery build CLI | `tools/storybook/build.mjs` | `buildStorybook`, `buildHubCards`, `buildPtyPairs` |
| Live-reload dev server | `tools/storybook/dev-server.mjs` | `createDevServer`, `createRebuilder`, `resolveWatchTargets` |
| Formatter cell-diff gate | `tools/storybook/diff.mjs`, `tools/storybook/accepted-diffs.json` | `runStorybookDiff`, `diffFrames`, `validateAcceptedDiffs` |
| Full-session PTY parity gate | `tools/storybook/full-session-parity.mjs` | `fullSessionMessages`, `writePiSessionFile`, `writeNativeMockRPC`, `rowText`, `checkFullSessionParity`, `runFullSessionParity` |
| Menu parity gate | `tools/storybook/menu-parity.mjs` | `writeMenuParityFixture`, `captureMenuParity`, `checkMenuParity` |
| Lifecycle parity gate | `tools/storybook/lifecycle-parity.mjs` | `LIFECYCLE_STEPS`, `captureLifecycleParity`, `checkLifecycleParity` |
| Lockstep parity runner (on demand) | `tools/storybook/lockstep-parity.mjs`, `tools/storybook/lockstep/` | `runLockstepParity`, `SCENARIOS`, `gateScenario` |
| Committed PTY captures | `tools/storybook/pty-frames.json`, `tools/storybook/pi-pty-frames.json` | written by `tools/native-tui-qa.mjs` and `tools/storybook/pi-pty-runner.mjs` |
| CI workflow and its guard | `.github/workflows/native-tui-visual.yml`, `tests/test_ci_workflows.py` | `CiWorkflowTest` |
| On-demand PNG exporter | `tools/storybook/screenshots.mjs` | `captureStorybookScreenshots`, `findChromiumBinary`, `resolveScreenshotOutDir` |
| Unit & determinism suites | `tests/tools/storybook.test.mjs`, `tests/tools/full-session-parity.test.mjs` | `npm run storybook:build` determinism, runner tests, and full-session parity gate tests |

**Reads with:** [the status bar reference](status-bar.md) and [the native TUI daily-driver reference](native-tui-daily-driver/README.md).

---

## Terms

- **FrameJson** — the normalized intermediate representation emitted by both story runners: a story record carrying metadata (`id`, `title`, `category`, `surface`, `state`, `width`, `runtime`, optional `note`) and `rows` of styled terminal cells (`ch`, `fg`, `bg`, `bold`, `italic`, `underline`, `dim`, and optional cell width `w`). Not raw ANSI text or a screenshot.
- **Story runner** — an executable adapter for one runtime (`cmd/storybook-runner` for Go, `ts-runner.mjs` for TypeScript) that invokes real production renderers on deterministic fixtures and writes a `FrameJson` array to stdout.
- **Gallery compiler** — the pure transform (`frameToSvg` and `buildHubHtml`) that turns `FrameJson` records into terminal-chrome SVGs with column rulers inside one offline HTML page with interactive filters.
- **Column ruler** — the header strip at the top of each rendered SVG card. It marks the standard story widths that fit the frame, plus the frame's own last column, so wrapping and alignment bugs are immediately visible.

## Invariants and one-writer rules

1. **Real renderers only.** Story runners invoke the actual Go packages (`internal/markdown`, `internal/grid`, `bubbles/v2/list`, `lipgloss/v2`) and TypeScript renderers (`extensions/footer.ts`, `extensions/working-stopwatch.ts`, and Pi's `semantic-surface.ts`), never hand-drawn mock frames. The data they render is fixture data.
2. **Pure, deterministic gallery compilation.** `frameToSvg()` and `buildHubHtml()` perform zero I/O, emit zero timestamps or process IDs, and include zero external network URLs. Repeated `npm run storybook:build` runs produce byte-identical HTML.
3. **Offline Go builds.** `buildStorybook()` runs the Go story runner with `GOPROXY=off` and `-mod=vendor` so builds succeed inside offline `yolo-jail` containers.
4. **Single atomic gallery writer.** `tools/storybook/build.mjs` runs the Go and TypeScript runners in parallel, writes to a temporary file beside the target, and atomically renames it into place.
5. **No `/tmp` and no golden PNGs in git.** On-demand PNG exports default to `$YOLO_DURABLE_DIR/storybook-png/` (falling back to `.yolo/durable/storybook-png/`), and CI verifies real-renderer execution and HTML determinism rather than pixel diffs ([`OQ-US1`](#why-its-this-way), [`OQ-US2`](#why-its-this-way)).
6. **Direct full-session cell-background check outside `palette-only-colors`.** `tools/storybook/full-session-parity.mjs` inspects `VTScreen` cell backgrounds directly for `userMessageBg` fill on `pi-native-tui` user-message rows and never routes that check through `tools/storybook/accepted-diffs.json`'s `palette-only-colors` allow-list.
7. **One Native TUI workflow.** `.github/workflows/native-tui-visual.yml` is the only GitHub Actions workflow that owns Native TUI verification. `tests/test_ci_workflows.py` fails if the retired `native-tui-qa.yml` returns.
8. **CI never rewrites captures.** The committed PTY captures and the HTML gallery change only when someone runs their capture or build command, or edits a watched file while `just dev` is running. The gate commands are read-only with respect to tracked files.

## How it works

### Go and TypeScript story runners

`tools/storybook/build.mjs` invokes two independent runners in parallel and concatenates their `FrameJson` arrays:

- **Go runner (`yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go`):** Renders rich Markdown documents (headings, GFM tables, OSC-8 links, Chroma Go code blocks), streaming unclosed code fences, unified diffs (`markdown.RenderDiffLines`), collapsed/expanded tool cards (`markdown.RenderToolCard`), the model picker in both layouts: the default inline picker, a list between two rules, and the opt-in `pickerStyle: "modal"` rounded box (`bubbles/v2/list` + `lipgloss/v2`). This runner cannot import the app's `main` package, so both are stand-ins drawn here, not the app's `picker_inline.go` or `picker.go`, wide Unicode/CJK table alignment, empty frames, and the semantic-surface stories from `buildSemanticStories`. Each line slice is drawn into `grid.NewBuffer` (`linesToRows`) so wide-character cell positions and 16/256/24-bit colors are preserved in `FrameJson`.
- **TypeScript runner (`tools/storybook/ts-runner.mjs`):** Resolves Pi SDK packages via `tests/helpers/pi-sdk-resolver.mjs`, renders `STATUS_BAR_STORY_FIXTURES` from `extensions/footer.ts` using `planStatusBar()` and Pi's `renderSemanticNode()`, and renders active/finished/failed request statuses from `extensions/working-stopwatch.ts` (`formatRequestStatus()`). It also passes fixture nodes through `renderSemanticNode()` for each semantic primitive (lists, pickers, trees, forms, panels, and so on) and for the subagent fleet and background-task strips and dashboards. `ansiLinesToRows()` parses 16-color, xterm-256, and 24-bit RGB SGR sequences into normalized `FrameJson` cells and trims trailing unstyled spaces.

### Pure SVG and self-contained HTML compiler

`frameToSvg()` in `tools/storybook/frame-to-svg.mjs` renders each `FrameJson` into an `<svg class="term">` card with dark terminal chrome, a column ruler, merged background `<rect>` runs, and XML-escaped `<tspan>` text runs grouped by contiguous cell style.

`buildHubCards()` decides what the page shows. It pairs the shared transcript fixtures, stories that have the same id in both runners, and committed full-screen captures with the same scenario and width. Each pair becomes a side-by-side card with its cell diff. A story without a partner gets a single card marked "not compared".

`buildHubHtml()` in `tools/storybook/hub.mjs` wraps the cards in a single self-contained HTML document with inline CSS and JavaScript. It has three view tabs (Compare, Original Pi, and Our Pi), filters for diff **Status** and terminal **Width**, a **Canvas** switch for the terminal background, and a **Diff overlay** toggle that tints the differing cells.

### Live-reload dev server

`just dev` serves the gallery on the loopback interface and rebuilds it when the native frontend, the Storybook or Native TUI tools, `extensions/`, or Pi's `activity-*.ts` components change. Rebuilds are debounced and never overlap. A successful rebuild reloads the browser over server-sent events (SSE); a failed one shows the build output in a banner and leaves the last good page in place. The reload script is added only to the served copy, so the file on disk stays static.

### The `storybook:check` gate

`npm run storybook:check` runs four checks in order and stops at the first that fails:

1. **Formatter cell diff** (`diff.mjs`) renders the shared fixtures in `tools/native-tui-compare-fixtures.json` through Pi's TypeScript formatters and the Go formatters at each fixture width, then compares them cell by cell. Every difference must match a rule in `accepted-diffs.json`: a `palette-only` rule accepts color differences only, and a `component-chrome` rule accepts named border characters and must record an owner and a reason. Anything else is unexpected and fails. The file has no `component-chrome` rule now: the two picker-box rules were removed when the inline picker became the default, and no picker chrome difference may be accepted. The class stays for any future rule.
2. **Full-session parity** (`full-session-parity.mjs`) is described [below](#full-screen-main-session-visual-parity-gate).
3. **Menu parity** (`menu-parity.mjs`) is described [below](#menu-and-lifecycle-parity-gates).
4. **Lifecycle parity** (`lifecycle-parity.mjs`) is described in the same section.

> [!WARNING]
> No check in this gate reads the committed PTY captures. If `pty-frames.json` or `pi-pty-frames.json` falls behind the code, `storybook:check` still passes and the gallery shows old screens. After a change to full-screen rendering, regenerate both captures and rebuild the gallery.

### Full-screen main-session visual parity gate

`tools/storybook/full-session-parity.mjs` drives Original Pi (`resolveOriginalPiCli` on a generated v3 JSONL session file, sending `Ctrl+O` to expand activity rows) and `pi-native-tui` (against `writeNativeMockRPC` serving the same multi-turn fixture) in Python pseudo-terminals, parses both outputs with `tools/storybook/vt-screen.mjs`, and runs `checkFullSessionParity`:

1. Plain-text presence of both user prompts, assistant Markdown, and final reply on both screens.
2. Absence of a `> ` or leading `>` prefix on `pi-native-tui` user rows.
3. `shell` category with `$ ` description and `read src/index.ts` row on both screens.
4. Thinking text present on `pi-native-tui` with no raw `**` markers and no `│` gutter. The fixture's two bold phrases must also appear without their `**` markers; other raw Markdown is not checked.
5. Direct `userMessageBg` cell fill (`rowFillBg`) on `pi-native-tui` user-message rows, evaluated directly on VT cell backgrounds outside `palette-only-colors`. When Original Pi's capture also has a fill, the two colors must match.
6. A blank line below each user prompt on `pi-native-tui`.
7. Top and bottom border rules around the `pi-native-tui` prompt editor, in the same color as Original Pi's when both are found.
8. The same color for the `shell` activity label on both screens.

`tests/tools/full-session-parity.test.mjs` covers the checks with synthetic frames and runs the live gate once.

### Menu and lifecycle parity gates

Both gates run Original Pi and `pi-native-tui` in pseudo-terminals, each against its own copy of the same generated workspace, settings, themes, and session files. Unlike the full-session gate, `pi-native-tui` talks to a real `pi --mode rpc` process here.

**Menu parity** opens the core menus in both frontends:

- `/resume` must list renamed and recent sessions in last-modified order. `pi-native-tui` must also hide usage sidecar files, files that are not sessions, and empty sessions.
- `/tree` and `/fork` must show, in `pi-native-tui`, the user turns that Original Pi shows; `/tree` must also agree on their order.
- `/model` must open and mark the active model, and `/hotkeys` must list `Ctrl` shortcuts when Original Pi does.
- `/theme` and `/settings` are checked in `pi-native-tui` only, against a fixed list of expected entries.

**Lifecycle parity** plays the same keystrokes into a resumed session in both frontends. A local mock model server supplies the replies, so no credentials or network are needed. Both must show the "Resumed at" marker, an extension's startup warning, a blank row below resumed prompts, a compaction indicator in the editor's top border during `/compact`, and a later extension notice in transcript order. Both must also recall the last prompt with `Up` and send with `Ctrl+Enter`, leaving the editor empty.

### Lockstep parity runner

`npm run storybook:lockstep` drives both frontends (with `pi-native-tui` backed by a real `pi --mode rpc` process and a shared local scripted SSE model server) through the 29 scenarios in `tools/storybook/lockstep/scenarios.mjs` (the count at `495ec28684`; `SCENARIOS` is the source of truth) — including extension dialogs `B04`–`B07` via `tools/storybook/lockstep/harness-ext.mjs` — and compares every captured state with the layered diff and scoped allow-list in `tools/storybook/lockstep/normalize-diff.mjs`. It writes `report.json`, `index.html`, and per-state SVGs into the `--out` directory (or `lockstep-parity/` under the configured durable artifact directory), and exits non-zero unless every scenario in `SCENARIOS` runs and passes; a run narrowed with `--only` therefore exits non-zero even when the filtered subset passes. It is not part of `storybook:check`, though `.github/workflows/native-tui-visual.yml` runs `npm run storybook:lockstep` as a blocking CI step. The [lockstep parity audit](../design/native-tui-lockstep-parity-audit.md) tracks the remaining parity gaps it surfaces.

### Lockstep gate: command, output, captures, and rules

The lockstep gate is the runner described above. This section gives the details needed to run it, read it, and change its scenarios or accepted differences. A **capture** is a named point in a scenario where both screens are compared. A **band** is one of four horizontal strips of a screen. A **rule** is one entry in the scoped allow-list of accepted differences.

- **Command.** `npm run storybook:lockstep -- --out <dir> [--only <id-prefix>] [--pi-bin <cli.js>] [--native-bin <binary>]`. Without `--out`, output goes to `lockstep-parity/` under `$YOLO_DURABLE_DIR`. With neither, the runner exits `2`. `--pi-bin` overrides the Pi CLI that `resolveOriginalPiCli` would pick, and `--native-bin` replaces the native binary, which is otherwise built with `go`.
- **Run one scenario.** `--only` keeps the scenarios whose id starts with the prefix. `--only C10` runs `C10-theme-menu`, and `--only C` runs the whole menu group. A narrowed run still writes `report.json`, `index.html`, and SVGs for the scenarios it ran. It exits `1` even when all of them pass, because `report.pass` also requires every scenario in `SCENARIOS` to have run (`summarizeReport` in `tools/storybook/lockstep-parity.mjs`).
- **Output.** `report.json` is rewritten after each scenario, so an interrupted run keeps its results. Each scenario has a verdict with counts by band and diff kind. `index.html` shows the screens side by side and lists the failing diffs. `svg/<id>--<state>-pi.svg` and `svg/<id>--<state>-native.svg` hold the two screens for each state, and the state `final` is the screen after the last step. The scratch directory `.work/` under `--out` is cleared when a run starts and removed when the run ends, even if a scenario throws (`fs.rmSync` in `tools/storybook/lockstep-parity.mjs`). If the process is killed, `.work/` can be left behind until the next run.
- **Steps.** A scenario is a list of steps: `send` (keys), `wait` (a pattern with a time limit), `gone` (a text that must leave that side's screen before the scenario continues), `settle` (a pause in milliseconds), `capture` (a named state), `touch` (creates a file in the scenario's working directory), and the `hold` and `release` gates that pause the scripted model stream. `validateScenarios` rejects a `wait` that matches text the same scenario typed earlier, so a wait can only succeed on a screen the product drew. It also rejects a duplicate capture name and the reserved name `final`. A scenario with `needs` is not driven: its verdict fails with `not driven: needs <reason>`, and the gate fails.
- **Captures.** A `{ capture: "<state>" }` step compares both screens at that point, after both sides have arrived. The final screen is always compared too, and a scenario passes only when every state passes.
- **Masking.** Before the cells are compared, both frames have run-to-run noise replaced by a placeholder: a running row's elapsed time, clock times, elapsed minutes and seconds, elapsed seconds or milliseconds (including a retry countdown), spinner glyphs (braille and circle-quarter characters), and the date after `Resumed at`. Only the glyph changes, so colors and text attributes are still compared. Words beside a masked value are not masked, so a changed word next to a clock still fails. The masks are `MASKS` in `tools/storybook/lockstep/normalize-diff.mjs`.
- **Layers.** Each frame is cut into the bands `transcript`, `pre-editor`, `editor` and `footer` by its two editor rules (the two rows of `─` or `═` that bound the input editor). When both frames have two rules, the bands are compared one by one. When only one side lacks them (an overlay hides its editor), the whole screen is compared as `transcript`, and the verdict records `comparedAs: "transcript"` and `overlay`, which names the side that lacks the rules. Such a scenario can still pass if no unaccepted difference remains. The gate fails on segmentation only when both frames lack the rules. Cell differences have the kinds `glyph`, `column`, `fg`, `bg`, `attr` and `layout`. Every color that is set must be a lowercase `#rrggbb`.
- **Rule fields.** `tools/storybook/lockstep/accepted-diffs.json` holds the allow-list. Each rule needs:
  - `id`, unique within the file.
  - `band` and `kind`, one concrete band and one diff kind. A wildcard is rejected.
  - `scenarios`, a non-empty list of scenario ids. A wildcard is rejected.
  - `reason` and `owner`.
  - `decision`, a link that starts with `docs/` or `https://`.
  - `match`, optional, with the keys `states`, `rows` and `cols` (each a `[min, max]` range), `piChars` and `nativeChars` (character lists), and `piRow` and `nativeRow` (regular expressions). Glyph rules, and transcript-band rules other than layout ones, need at least one of `rows`, `cols`, `piChars`, `nativeChars`, `piRow` or `nativeRow`. A layout rule cannot use the cell-only keys (`cols`, `piChars`, `nativeChars`, `piRow`, `nativeRow`).

  A rule is added only when an existing decision covers the difference. Adding one to turn a scenario green is not a fix. `validateAllowList` checks these fields when the gate starts.
- **Scenarios.** Ids are grouped as `A` (fresh live lifecycle), `B` (resumed session and overlays, including the extension dialogs `B04`–`B07` in `tools/storybook/lockstep/harness-ext.mjs`), and `C` (menus). `SCENARIOS` in `tools/storybook/lockstep/scenarios.mjs` holds the list.
- **Not in `storybook:check`.** `npm run storybook:check` does not run the lockstep gate; `.github/workflows/native-tui-visual.yml` runs `npm run storybook:lockstep` as its final check.

### Authoritative CI workflow

`.github/workflows/native-tui-visual.yml` runs on pushes to `main`, on pull requests, and on manual dispatch. Pushes and pull requests use the same path filter: the native frontend, the Native TUI and Storybook tools, the committed gallery in `docs/storybook/`, Pi's two activity formatters, `package.json`, and the workflow itself. A newer run on the same ref cancels the older one.

The job builds the local Pi fork, makes sure Chromium is available for PNG rendering, and then runs seven checks in order:

1. Go unit tests and the [seeded chaos test](native-tui-daily-driver/e2e-and-chaos-testing.md#seeded-chaos-test), under the race detector.
2. Coverage-guided Go fuzz smoke (`npm run test:native-tui-fuzz`).
3. The Pi and `pi-native-tui` formatter comparison.
4. `storybook:check`.
5. The full-screen PTY visual QA scenarios.
6. The [real-RPC smoke suite](native-tui-daily-driver/e2e-and-chaos-testing.md#real-rpc-smoke-suite).
7. The 29-scenario Lockstep Core-vs-Native parity suite (`npm run storybook:lockstep`).

It always uploads the comparison, visual QA, smoke-suite, and lockstep-parity output directories, so a failed run keeps its evidence. The `storybook:check` PTY gates work in the operating system's temporary directory and delete it afterward, so their only evidence is the job log.

`tests/test_ci_workflows.py` guards this contract. It requires the five commands, the Chromium step, and the artifact upload, and it reads the `pull_request:` block separately so that gallery coverage under `push:` alone does not satisfy it. It does not check the order of the steps.

> [!WARNING]
> The path filter does not cover everything the checks exercise. A change only to `extensions/footer.ts`, `extensions/runtime-inspect.ts`, Pi's RPC mode, or a test file under `tests/tools/` does not start this workflow. Run the affected suite locally, or start the workflow by hand.

### On-demand PNG capture

`tools/storybook/screenshots.mjs` (`npm run storybook:screenshots`) resolves a headless Chromium binary from `CHROMIUM_BIN` or `PATH`, loads the built HTML gallery via `file://`, and writes desktop viewport PNGs into the durable screenshot directory.

## Edge cases and failure modes

- **Empty or zero-row frames:** `frameToSvg()` renders an explicit `0 rows · empty frame` placeholder box under the column ruler rather than producing a zero-height SVG or throwing.
- **Wide Unicode and Nerd Font glyphs:** `frameToSvg()` isolates multi-column glyphs (`w > 1` or `graphemeWidth(ch) > 1`) into individual `<tspan>` elements positioned at their exact column `x` coordinate so browser font metrics cannot shift subsequent columns.
- **Missing HTML or missing Chromium:** `captureStorybookScreenshots()` and `findChromiumBinary()` fail with actionable error messages naming the missing file or binary and the command/env var (`npm run storybook:build` or `CHROMIUM_BIN`) needed to resolve it.
- **Non-array runner output:** `buildStorybook()` validates that both runners emit JSON arrays and throws immediately if either runner fails or emits malformed JSON.

## What this does not cover

- **PTY-excluded main-session checks (narrowed full-session gate scope):** `tools/storybook/full-session-parity.mjs` does not assert welcome-header persistence/scrollback, `[collapse]` header click transitions, italic cell styling (`italic` SGR) on thinking rows (it checks thinking text only for presence and absence of raw `**` markers and a `│` gutter), or that Original Pi's own user row has a background fill (the colors are compared only when it does). Welcome-header persistence, `[collapse]` transitions, and italic SGR rendering are verified separately by Go unit tests (`welcome_header_test.go`, `activity_parity_test.go`, and `internal/markdown/activity_parity_test.go`).
- Live interactive keyboard/mouse choreography beyond the deterministic fixtures (covered by the [real-RPC smoke suite and seeded chaos test](native-tui-daily-driver/e2e-and-chaos-testing.md), other `pi-native-tui` Go tests, and `tests/extensions/`).
- Automated pixel-diff gating in CI ([`OQ-US2`](#why-its-this-way)). Gallery PNG capture is on-demand. The comparison and visual QA suites also render PNGs, as evidence for a person to look at.
- Hand-drawn static preview HTML (`docs/storybook/status-bar-preview.html` predates the automated runners and is not generated by `storybook:build`).

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-US1 | Generate a self-contained HTML gallery (`docs/storybook/index.html`) with embedded real-renderer SVGs and on-demand headless Chromium PNG export, rather than committing binary PNGs or requiring a running dev server. |
| OQ-US2 | Verify real Go/TS story runners and byte-identical `storybook:build` HTML determinism in automated tests/CI, keeping PNG capture on-demand rather than gating CI on pixel diffs. |
| D1 | **Designer revision narrowing full-session PTY gate scope:** Gate full-screen main-session parity in `npm run storybook:check` via `tools/storybook/full-session-parity.mjs` checking plain-text equivalence, absence of `> ` user prefix, `shell`/`$ ` and `read ` activity rows, thinking-text presence without raw `**` markers or `│` gutter, and direct native `userMessageBg` cell fill outside `palette-only-colors`; exclude welcome-header persistence, `[collapse]` click transitions, and italic SGR cell checks from the PTY script in favor of Go unit tests *(designer revision; owner may overturn)*. |
| D4 | Keep one Native TUI workflow that runs all five checks, including `storybook:check` and the real-RPC smoke suite. A second workflow duplicated the setup, drifted in its path filters, and left `storybook:check` outside pull requests *(designer/operator decision; owner may overturn)*. |
| D5 | Give pull requests the same `docs/storybook/**` path filter as pushes to `main`, and test the `pull_request:` block by itself, so a gallery-only pull request cannot skip the gate *(designer decision; owner may overturn)*. |

## Current values

Verified at `495ec28684`. The prose above explains what each of these is for; this table is the only place the exact values themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Build command | `npm run storybook:build` (`node tools/storybook/build.mjs`) | `package.json` |
| Parity gate command | `npm run storybook:check` (`diff.mjs`, `full-session-parity.mjs`, `menu-parity.mjs`, `lifecycle-parity.mjs`, each with `--check`) | `package.json` |
| Formatter diff corpus | 16 fixtures at `80`, `120`, `160` columns (48 frame pairs) | `tools/native-tui-compare-fixtures.json` |
| Full-session PTY defaults | `120×56`, 7-message multi-turn fixture | `tools/storybook/full-session-parity.mjs` |
| Menu and lifecycle PTY defaults | `120×36` | `tools/storybook/menu-parity.mjs`, `tools/storybook/lifecycle-parity.mjs` |
| Lockstep command and output | `npm run storybook:lockstep`; `lockstep-parity/` under the configured durable artifact directory or `--out <dir>` | `package.json`, `tools/storybook/lockstep-parity.mjs` |
| Lockstep scenario count | `29` at `495ec28684` (`A` 10, `B` 9, `C` 10) | `SCENARIOS` in `tools/storybook/lockstep/scenarios.mjs` |
| Lockstep bands and diff kinds | `transcript`, `pre-editor`, `editor`, `footer`; `glyph`, `column`, `fg`, `bg`, `attr`, `layout` | `BANDS`, `DIFF_KINDS` in `tools/storybook/lockstep/normalize-diff.mjs` |
| Native PTY capture command | `npm run storybook:pty-frames` (20 scenarios at `120×36`, `80×24`, `160×42`) | `package.json`, `tools/native-tui-qa.mjs` |
| Original Pi PTY capture command | `npm run storybook:pi-pty-frames` (6 scenarios, 120 columns) | `package.json`, `tools/storybook/pi-pty-runner.mjs` |
| CI checks, in order | `test:native-tui`, `test:native-tui-fuzz`, `test:native-tui-compare`, `storybook:check`, `test:native-tui-visual`, `test:native-tui-e2e`, `storybook:lockstep` | `.github/workflows/native-tui-visual.yml` |
| CI artifact and retention | `native-tui-visual-artifacts`, 14 days | `.github/workflows/native-tui-visual.yml` |
| CI contract test | `python3 -m unittest tests/test_ci_workflows.py` (also in `npm run test:forks`) | `tests/test_ci_workflows.py` |
| Screenshot command | `npm run storybook:screenshots` (`node tools/storybook/screenshots.mjs`) | `package.json` |
| Default HTML output | `docs/storybook/index.html` (override with `--out`) | `DEFAULT_OUT` in `tools/storybook/build.mjs` |
| Default PNG output dir | `$YOLO_DURABLE_DIR/storybook-png/` (fallback `.yolo/durable/storybook-png/`) | `resolveScreenshotOutDir` in `tools/storybook/screenshots.mjs` |
| Default screenshot viewport | `1440×2400` (`gallery-desktop.png`) | `captureStorybookScreenshots` in `tools/storybook/screenshots.mjs` |
| Go story widths | `80`, `120`, `160` columns | `buildStories` in `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` |
| TS story widths | `48`, `80`, `120`, `160` columns (status bar); `80`, `120` (stopwatch); `80`, `120`, `160` (semantic surfaces, not every story at every width) | `collectTsStories` in `tools/storybook/ts-runner.mjs` |
| Column ruler ticks | `0`, `48`, `80`, `120`, `160`, and the frame's last column | `renderRuler` in `tools/storybook/frame-to-svg.mjs` |
| Dev server address and debounce | `http://127.0.0.1:8919` (`PORT` overrides the port), 250 ms | `DEFAULT_PORT`, `DEBOUNCE_MS` in `tools/storybook/dev-server.mjs` |
| SVG cell geometry | `CELL_W = 7.2`, `ROW_H = 18`, `RULER_H = 22`, `PAD_X = 14`, `PAD_Y = 10` | `tools/storybook/frame-to-svg.mjs` |
| Chromium binary candidates | `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable` | `DEFAULT_CANDIDATES` in `tools/storybook/screenshots.mjs` |
