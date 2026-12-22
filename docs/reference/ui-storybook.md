---
title: "UI Storybook — deterministic Go and TypeScript visual review harness"
status: accepted
stage: CURRENT
verified: 2026-12-22
verified_commit: b2b900a6da
covers:
  - tools/storybook/
  - tools/native-tui-compare.mjs
  - tools/native-tui-qa.mjs
  - yolo-packs/pi-native-tui/src/cmd/storybook-runner/
  - tests/tools/storybook.test.mjs
  - tests/tools/storybook-diff.test.mjs
  - tests/tools/storybook-dev-server.test.mjs
  - docs/storybook/
tags: [pi, tui, storybook, svg, html, screenshots, parity, testing, reference]
summary: "As-built reference for the matt-pi visual parity storybook, cell-level accepted-diffs gate, Original Pi vs pi-native-tui PTY comparison & visual QA suites, and just dev SSE live-reload hub."
vantage:
  status-chip: true
---

# UI Storybook — deterministic Go and TypeScript visual review harness

**Status:** Verified 2026-12-22 against `b2b900a6da` (visual parity storybook & `just dev` landed in `d50382308`; native TUI parity & 20-scenario PTY visual QA landed in `075214ca2`).

The UI Storybook renders `matt-pi` terminal surfaces using the real Go (`pi-native-tui`) and TypeScript (`extensions/` and Original Pi) rendering code against curated deterministic fixtures, compiles them into a unified 3-tab self-contained HTML hub (`docs/storybook/index.html`) with side-by-side cell-level diffs governed by `tools/storybook/accepted-diffs.json`, serves live-reloading previews via `just dev` (SSE on port `8919`), and pairs with the 48-check comparison suite (`npm run test:native-tui-compare`) and 20-scenario full-screen PTY visual matrix (`npm run test:native-tui-visual`).

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Go story runner | `yolo-packs/pi-native-tui/src/cmd/storybook-runner` | `FrameJson`, `RowJson`, `CellJson`, `buildStories`, `linesToRows` |
| TypeScript story runner | `tools/storybook/ts-runner.mjs` | `collectTsStories`, `ansiLinesToRows` |
| Pure SVG & HTML compiler | `tools/storybook/frame-to-svg.mjs` | `frameToSvg`, `buildGalleryHtml`, `graphemeWidth` |
| Gallery build CLI | `tools/storybook/build.mjs` | `buildStorybook` |
| On-demand PNG exporter | `tools/storybook/screenshots.mjs` | `captureStorybookScreenshots`, `findChromiumBinary`, `resolveScreenshotOutDir` |
| Unit & determinism suite | `tests/tools/storybook.test.mjs` | `npm run storybook:build` determinism & runner tests |

**Reads with:** [the status bar reference](status-bar.md) and [the native TUI daily-driver reference](native-tui-daily-driver.md).

---

## Terms

- **FrameJson** — the normalized intermediate representation emitted by both story runners: a story record carrying metadata (`id`, `title`, `category`, `surface`, `state`, `width`, `runtime`, optional `note`) and `rows` of styled terminal cells (`ch`, `fg`, `bg`, `bold`, `italic`, `underline`, `dim`, and optional cell width `w`). Not raw ANSI text or a screenshot.
- **Story runner** — an executable adapter for one runtime (`cmd/storybook-runner` for Go, `ts-runner.mjs` for TypeScript) that invokes real production renderers on deterministic fixtures and writes a `FrameJson` array to stdout.
- **Gallery compiler** — the pure transform (`frameToSvg` and `buildGalleryHtml`) that turns `FrameJson` stories into terminal-chrome SVGs with column rulers inside one offline HTML page with interactive filters.
- **Column ruler** — the header strip at the top of each rendered SVG card marking column boundaries (`0`, `80`, `120`, `160`) so wrapping and alignment bugs are immediately visible.

## Invariants and one-writer rules

1. **Real renderers only.** Story runners invoke the actual Go packages (`internal/markdown`, `internal/grid`, `bubbles/v2/list`, `lipgloss/v2`) and TypeScript extension formatters (`extensions/footer.ts`, `extensions/working-stopwatch.ts`), never hand-drawn mock frames.
2. **Pure, deterministic gallery compilation.** `frameToSvg()` and `buildGalleryHtml()` perform zero I/O, emit zero timestamps or process IDs, and include zero external network URLs. Repeated `npm run storybook:build` runs produce byte-identical HTML.
3. **Offline Go builds.** `buildStorybook()` runs the Go story runner with `GOPROXY=off` and `-mod=vendor` so builds succeed inside offline `yolo-jail` containers.
4. **Single atomic gallery writer.** `tools/storybook/build.mjs` runs the Go and TypeScript runners in parallel, writes to a temporary file beside the target, and atomically renames it into place.
5. **No `/tmp` and no golden PNGs in git.** On-demand PNG exports default to `$YOLO_DURABLE_DIR/storybook-png/` (falling back to `.yolo/durable/storybook-png/`), and CI verifies real-renderer execution and HTML determinism rather than pixel diffs ([`OQ-US1`](#why-its-this-way), [`OQ-US2`](#why-its-this-way)).

## How it works

### Go and TypeScript story runners

`tools/storybook/build.mjs` invokes two independent runners in parallel and concatenates their `FrameJson` arrays:

- **Go runner (`yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go`):** Renders rich Markdown documents (headings, GFM tables, OSC-8 links, Chroma Go code blocks), streaming unclosed code fences, unified diffs (`markdown.RenderDiffLines`), collapsed/expanded tool cards (`markdown.RenderToolCard`), rounded model-picker overlays (`bubbles/v2/list` + `lipgloss/v2`), wide Unicode/CJK table alignment, and empty frames. Each line slice is drawn into `grid.NewBuffer` (`linesToRows`) so wide-character cell positions and 16/256/24-bit colors are preserved in `FrameJson`.
- **TypeScript runner (`tools/storybook/ts-runner.mjs`):** Resolves Pi SDK packages via `tests/helpers/pi-sdk-resolver.mjs`, renders `STATUS_BAR_STORY_FIXTURES` from `extensions/footer.ts` using `planStatusBar()` and `renderStatusBarAnsi()`, and renders active/finished/failed request statuses from `extensions/working-stopwatch.ts` (`formatRequestStatus()`). `ansiLinesToRows()` parses 16-color, xterm-256, and 24-bit RGB SGR sequences into normalized `FrameJson` cells and trims trailing unstyled spaces.

### Pure SVG and self-contained HTML compiler

`frameToSvg()` in `tools/storybook/frame-to-svg.mjs` renders each `FrameJson` into an `<svg class="term">` card with dark terminal chrome, a column ruler, merged background `<rect>` runs, and XML-escaped `<tspan>` text runs grouped by contiguous cell style.

`buildGalleryHtml()` wraps all SVG cards in a single self-contained HTML document with inline CSS and JavaScript providing interactive filters by **Surface** (`native-tui`, `status-bar`, `extension`), **Width** (`48`, `80`, `120`, `160` columns), and **State** (`idle`, `streaming`, `warning`, `empty`).

### On-demand PNG capture

`tools/storybook/screenshots.mjs` (`npm run storybook:screenshots`) resolves a headless Chromium binary from `CHROMIUM_BIN` or `PATH`, loads the built HTML gallery via `file://`, and writes desktop viewport PNGs into the durable screenshot directory.

## Edge cases and failure modes

- **Empty or zero-row frames:** `frameToSvg()` renders an explicit `0 rows · empty frame` placeholder box under the column ruler rather than producing a zero-height SVG or throwing.
- **Wide Unicode and Nerd Font glyphs:** `frameToSvg()` isolates multi-column glyphs (`w > 1` or `graphemeWidth(ch) > 1`) into individual `<tspan>` elements positioned at their exact column `x` coordinate so browser font metrics cannot shift subsequent columns.
- **Missing HTML or missing Chromium:** `captureStorybookScreenshots()` and `findChromiumBinary()` fail with actionable error messages naming the missing file or binary and the command/env var (`npm run storybook:build` or `CHROMIUM_BIN`) needed to resolve it.
- **Non-array runner output:** `buildStorybook()` validates that both runners emit JSON arrays and throws immediately if either runner fails or emits malformed JSON.

## What this does not cover

- Live interactive TUI sessions, keyboard navigation, or terminal emulator PTY testing (covered by `pi-native-tui` Go tests and `tests/extensions/`).
- Automated pixel-diff gating in CI (PNG capture is strictly on-demand; [`OQ-US2`](#why-its-this-way)).
- Hand-drawn static preview HTML (`docs/storybook/status-bar-preview.html` predates the automated runners and is not generated by `storybook:build`).

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-US1 | Generate a self-contained HTML gallery (`docs/storybook/index.html`) with embedded real-renderer SVGs and on-demand headless Chromium PNG export, rather than committing binary PNGs or requiring a running dev server. |
| OQ-US2 | Verify real Go/TS story runners and byte-identical `storybook:build` HTML determinism in automated tests/CI, keeping PNG capture on-demand rather than gating CI on pixel diffs. |

## Current values

Verified at `f41a6e117`. The prose above explains what each of these is for; this table is the only place the exact values themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Build command | `npm run storybook:build` (`node tools/storybook/build.mjs`) | `package.json` |
| Screenshot command | `npm run storybook:screenshots` (`node tools/storybook/screenshots.mjs`) | `package.json` |
| Default HTML output | `docs/storybook/index.html` (override with `--out`) | `DEFAULT_OUT` in `tools/storybook/build.mjs` |
| Default PNG output dir | `$YOLO_DURABLE_DIR/storybook-png/` (fallback `.yolo/durable/storybook-png/`) | `resolveScreenshotOutDir` in `tools/storybook/screenshots.mjs` |
| Default screenshot viewport | `1440×2400` (`gallery-desktop.png`) | `captureStorybookScreenshots` in `tools/storybook/screenshots.mjs` |
| Go story widths | `80`, `120`, `160` columns | `buildStories` in `yolo-packs/pi-native-tui/src/cmd/storybook-runner/main.go` |
| TS story widths | `48`, `80`, `120`, `160` columns (status bar); `80`, `120` (stopwatch) | `collectTsStories` in `tools/storybook/ts-runner.mjs` |
| SVG cell geometry | `CELL_W = 7.2`, `ROW_H = 18`, `RULER_H = 22`, `PAD_X = 14`, `PAD_Y = 10` | `tools/storybook/frame-to-svg.mjs` |
| Chromium binary candidates | `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable` | `DEFAULT_CANDIDATES` in `tools/storybook/screenshots.mjs` |
