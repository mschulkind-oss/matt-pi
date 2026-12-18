---
title: "Native TUI Session Formatting Parity & Full-Screen Visual QA — Implementation Plan"
date: 2026-12-18
status: accepted
stage: DECIDED
planning-actions: none
depends-on:
  - native-tui-parity-and-visual-qa.md
next: "Run Tillr drain through the 5 sequenced items below."
tags: [pi-native-tui, visual-qa, transcript-parity, plan]
summary: "Sequenced implementation items for Pi-parity activity rows, grouped activity summaries & expand/collapse, side-by-side Pi vs pi-native-tui comparison tests, full-screen visual QA matrix expansion, and CI wiring."
vantage:
  status-chip: true
---

# Native TUI Session Formatting Parity & Full-Screen Visual QA — Implementation Plan

**Design:** [`native-tui-parity-and-visual-qa.md`](native-tui-parity-and-visual-qa.md).

## Tasks

### Implement Pi-parity fixed-width activity rows (clocks, glyphs, elapsed, tokens, columns) in pi-native-tui
<!-- tillr: item id="item-native-tui-activity-rows" paths="yolo-packs/pi-native-tui/src/" -->

Port the column schema and formatting rules from [`forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts) into `yolo-packs/pi-native-tui/src/internal/markdown/` and wire `app.go` tool/thinking rows to use it:
- 11-column start/end timestamps (`HH:MM:SS AM/PM`, `CLOCK_WIDTH = 11`).
- Exact status glyphs (`preparing: "…"`, `running: "~"`, `completed/done/ok: "✓"`, `unfinished/warning: "?"`, `error: "!"`, `cancelled: "×"`, `info: "·"`).
- Elapsed formatting (`<1000ms` → `120ms`, `<60s` → `1.2s`, `>=60s` → `1m5s`) and output/reasoning token markers (`↑` / `~` / reasoning marker) with width-adaptive fixed columns and right-aligned end clock.
- Single-line sanitization for multi-line tool summaries (e.g., multi-line `bash` commands) so rows never wrap or push the editor/footer off-screen.
- Keep terminal-native backgrounds (zero hardcoded navy fills).

- **c1:** `yolo-packs/pi-native-tui/src/internal/markdown/` implements `FormatActivityRow` with 11-char clocks, exact `STATUS_GLYPH` mapping, elapsed formatting, token/reasoning markers, and fixed-width column alignment matching `activity-row.ts` across 80/120/160 columns.
- **c2:** `app.go` renders tool and thinking activity rows using the new fixed-width formatter while preserving single-line truncation and terminal-native backgrounds.
- **c3:** `cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...` passes with dedicated unit tests covering every status glyph, clock/elapsed format, narrow/wide column schemas, and multi-line summary sanitization.

### Implement Pi-parity grouped activity summaries and Ctrl+O expand/collapse in pi-native-tui
<!-- tillr: item id="item-native-tui-activity-summary" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-activity-rows" -->

Port grouped routine activity summaries from [`forks/pi/packages/coding-agent/src/modes/interactive/components/activity-summary.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-summary.ts) and wire `Ctrl+O` expand/collapse transitions in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go`:
- Fixed left anchor, deterministic category order (`file`, `code`, `todo`, `shell`, `background`, `memory`, `agent`, `other`), singular/plural total counters (`call`/`calls`, `thought`/`thoughts`, `skill`/`skills`, etc.), and right-aligned lifecycle/timing slots (`startedAt`, `endedAt`, live `elapsedMs`).
- Smooth `Ctrl+O` toggle between collapsed grouped summary rows and expanded per-tool detail rows (including green/red unified diffs for `edit` and multi-line output for `bash`), preserving viewport scroll anchor and keeping editor + footer visible.

- **c1:** `FormatActivitySummary` in `yolo-packs/pi-native-tui/src/internal/markdown/` matches `activity-summary.ts` category ordering, singular/plural totals, and right-aligned timing slots.
- **c2:** `Ctrl+O` in `app.go` toggles cleanly between collapsed activity summaries and expanded tool detail/diff cards without overflowing terminal rows or losing scroll position.
- **c3:** `cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...` passes with unit tests covering grouped summaries, live elapsed timing, and `Ctrl+O` expand/collapse state transitions.

### Build side-by-side Pi vs pi-native-tui formatting comparison tests and before/after PNGs
<!-- tillr: item id="item-native-tui-pi-comparison-tests" paths="tools/,tests/,yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-activity-summary" -->

Create a deterministic comparison harness (`tools/native-tui-compare.mjs` + shared fixture corpus + `npm run test:native-tui-compare`) that feeds identical transcript fixtures into BOTH Pi's TypeScript `formatActivityRow` / `formatActivitySummary` and `pi-native-tui`'s Go formatter at 80, 120, and 160 columns:
- Strips ANSI color codes to assert structural & column-alignment parity (allowing intentional color/theme differences).
- Generates side-by-side before/after SVG & PNG screenshots (`pi-before` on left, `native-tui-after` on right) under `$YOLO_DURABLE_DIR/native-tui-compare/` for human and agent visual review.

- **c1:** `tools/native-tui-compare.mjs` runs both Pi's TypeScript formatters and `pi-native-tui`'s Go formatters on a shared fixture corpus (clocks, every status glyph, elapsed units, token/reasoning markers, multi-line bash summaries, grouped activity summaries, and collapsed vs expanded states) at 80, 120, and 160 columns.
- **c2:** Automated parity assertions verify plain-text column alignment, timestamps, glyphs, category order, and truncation match Pi across all fixtures and widths, and exit non-zero on any drift.
- **c3:** Side-by-side before/after PNG comparison artifacts are generated cleanly and `npm run test:native-tui-compare` exits 0.

### Expand full-screen PTY visual QA matrix to every displayable surface, viewport, and theme
<!-- tillr: item id="item-native-tui-full-visual-matrix" paths="tools/native-tui-qa.mjs,yolo-packs/pi-native-tui/src/,package.json" blocked_by="item-native-tui-activity-summary" -->

Expand `tools/native-tui-qa.mjs` so every displayable `pi-native-tui` surface and combination is rendered in a real Linux PTY, rasterized to PNG, and mechanically asserted:
- Interactive dialogs (`confirm`, `input`, `select`, `editor`) and `custom_overlay_open` / semantic overlay modals.
- Semantic `table` and `diff` widgets alongside `metricsBar`, `list`, and `tree`.
- Expanded `▾ edit` unified green/red diff card + Pi-parity activity rows and grouped summaries (`Ctrl+O` collapsed vs expanded).
- Multi-line wrapped editor input & paste stress (5-line prompt + widgets + 2-line footer) across `80×24`, `120×36`, and `160×42` viewports.
- Light-terminal theme (`IsDark=false`) scenario + GFM table border alignment fix if any border column drifts.
- Hard mechanical assertions on every frame: zero row overflow, editor + footer visible on every non-overlay frame, zero clashing hardcoded navy fills, and aligned box/table borders.

- **c1:** `tools/native-tui-qa.mjs` exercises dialogs, overlays, semantic `table`/`diff` widgets, expanded unified diffs, Pi-parity activity rows/summaries, multi-line wrapped editor input, light theme, and `80×24` / `120×36` / `160×42` viewports.
- **c2:** Every visual or layout defect uncovered across the expanded PNG set (including GFM table border alignment and picker selection-bar continuity) is fixed in `yolo-packs/pi-native-tui/src/`.
- **c3:** `npm run test:native-tui && npm run test:native-tui-visual` passes with zero failures.

### Wire Native TUI visual QA and Pi parity comparison checks into GitHub Actions CI
<!-- tillr: item id="item-native-tui-visual-ci" paths=".github/workflows/,package.json" blocked_by="item-native-tui-pi-comparison-tests,item-native-tui-full-visual-matrix" -->

Add a GitHub Actions workflow (or job in existing CI) that runs `npm run test:native-tui`, `npm run test:native-tui-compare`, and `npm run test:native-tui-visual` on pull requests and pushes to `main` touching `yolo-packs/pi-native-tui/`, `tools/native-tui-*.mjs`, or Pi's activity-row/summary formatters, uploading generated PNG artifacts on failure (or always with short retention) so regressions are immediately inspectable.

- **c1:** Workflow under `.github/workflows/` runs Go race tests, Pi vs `pi-native-tui` comparison tests, and the full-screen real-PTY visual QA suite on relevant path changes.
- **c2:** Workflow uploads rendered PNGs/text frames as build artifacts for inspection and passes YAML/action validation.
- **c3:** Local `npm run test:native-tui`, `npm run test:native-tui-compare`, and `npm run test:native-tui-visual` all exit 0.
