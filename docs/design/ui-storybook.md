---
title: "Generic UI Storybook and visual review harness"
date: 2026-12-17
status: draft
stage: DESIGN
planning-actions: all
next: "Review docs/storybook/status-bar-preview.html and settle OQ-US1 through OQ-US2."
tags: [pi, tui, storybook, svg, html, screenshots, testing, design]
summary: "Build a deterministic UI Storybook generator that runs matt-pi's real Go (pi-native-tui) and TypeScript (extensions) renderers on curated fixtures, converts ANSI/cell output to crisp SVG cards in a self-contained HTML gallery, and supports headless PNG screenshots for visual review."
vantage:
  status-chip: true
---

# Generic UI Storybook and visual review harness

**Status:** 2026-12-17. **Draft / Open Design** (`status: draft`, `stage: DESIGN`). **Needs your ruling:** 2 open questions ([`OQ-US1`](#OQ-US1)–[`OQ-US2`](#OQ-US2)). **Initial preview:** [docs/storybook/status-bar-preview.html](../storybook/status-bar-preview.html) demonstrates the HTML/SVG gallery format for the [status bar](status-bar.md) and `pi-native-tui` surfaces.

> **In short.** Reviewing terminal UI changes by reading ANSI unit-test strings or launching live sessions by hand misses visual hierarchy, wrapping bugs, and color contrast. A single generic Storybook runner invokes our **real** Go and TypeScript renderers against deterministic fixtures, turns their exact cell/ANSI output into crisp terminal-chrome SVGs inside one browsable HTML gallery, and can snapshot PNGs on demand so humans and agents can inspect every UI surface side by side.

---

## 1. Problem and Surface Inventory

`matt-pi` now spans multiple visual surfaces across two runtimes:

1. **Go (`pi-native-tui`):**
   - Transcript Markdown blocks (headings, shaded code blocks, Chroma syntax highlighting, box-drawn tables, inline red/green diffs, collapsible tool cards, OSC-8 links).
   - Interactive overlays and pickers (`/model`, `/settings`, `/resume`, autocomplete popup, selection highlight).
   - Semantic extension renderers (`metricsBar` status bar, `tree` + `actions` fleet widget, `list` todo widget).
2. **TypeScript (`extensions/`):**
   - Classic Pi ANSI fallback for the [status bar](status-bar.md).
   - Semantic/ANSI extension widgets (`pi-subagents`, `pi-manage-todo-list`, quota/session notices).

Without a shared visual harness, each feature is verified only by ad-hoc screenshots or raw escape-sequence assertions.

---

## 2. Architecture: Real Renderers -> Cell Grid -> SVG/HTML (+ Optional PNG)

```
  fixtures/*.json  ──▶  Go story runner (pi-native-tui) ──┐
                   └──▶  TS story runner (extensions)    ──┴──▶  Normalized Frame JSON (cells + 24-bit SGR)
                                                                       │
                                                                       ▼
                                                        SVG/HTML Gallery Compiler
                                                                       │
                                          ┌────────────────────────────┴────────────────────────────┐
                                          ▼                                                         ▼
                           docs/storybook/index.html                                  optional PNG export
                      (filter by surface, width, state, theme)                    (headless Chromium / agent review)
```

- **Real renderers, never hand-drawn mocks (once built):** Story runners call the actual Go packages (`internal/markdown`, `internal/viewport`, picker/semantic renderers) and TypeScript formatters (`planStatusBar` / ANSI renderer) on deterministic `StoryFixture` inputs (`width`, `theme`, `state`, `data`).
- **Normalized Frame JSON:** Every runner emits `{ id, title, category, width, rows: [{ cells: [{ ch, fg, bg, bold, italic, underline, dim }] }] }`, stripping non-deterministic timestamps or PIDs at the fixture boundary.
- **Deterministic SVG renderer:** Maps each row/cell into monospace `<svg>` text/rect runs inside calm terminal chrome (showing exact column ruler `80` / `120` / `160` and palette swatches).
- **Interactive HTML gallery:** Pure static HTML + minimal inline JS for filtering by **Surface**, **Width (`48`/`80`/`120`/`160`)**, **State (`idle`/`streaming`/`warning`/`empty`)**, and **Side-by-side comparison** (e.g., `pi-native-tui` semantic vs. classic Pi ANSI).

---

## 3. Pure vs. Effectful Split and Failure Modes

- **Pure core:**
  - `frameToSvg(frame)` and `buildGalleryHtml(stories)` are pure, deterministic transforms from `FrameJson[]` to SVG/HTML strings.
- **Effectful shell (single writer):**
  - `npm run storybook:build` (or `just storybook`) runs the Go and TS fixture runners in parallel, collects `FrameJson`, and atomically writes the output directory (`docs/storybook/` or configured `--out` dir).
  - Optional `storybook:screenshots` uses headless Chromium (already available via `chrome-devtools` / Playwright when needed) to emit PNGs into `$YOLO_DURABLE_DIR/storybook-png/` (never `/tmp` and never polluting git with binary PNG churn unless explicitly requested).
- **Failure modes & degenerate inputs:**
  - *Go toolchain unavailable or offline:* Go runner builds/runs with `-mod=vendor` (`GOPROXY=off`).
  - *Empty / zero-row fixture or missing glyph:* SVG renderer emits an explicit empty-state badge (`0 rows`) rather than crashing.
  - *Wide Unicode / Nerd Font glyphs:* Column advances respect `wcwidth` cell positions from the real renderer so boxes and right-aligned columns stay aligned in SVG.

---

## 4. What Done Looks Like

- One command (`npm run storybook:build`) regenerates `docs/storybook/index.html` from real Go and TS renderers in `<5s`.
- Every UI component in `pi-native-tui` and `extensions/` has at least `idle`, `active/overflow`, and `narrow (80-col)` stories.
- Opening `docs/storybook/index.html` in a browser (or capturing PNGs via headless Chromium) lets the owner review every UI surface in one place before or after landing changes.

---

## Open Questions

### Primary Storybook artifact format
<!-- vantage: question id=OQ-US1 leaning="A (Self-contained HTML gallery with embedded real-renderer SVGs) — zero-server file:// viewing, diffable in git, crisp at any zoom, and fast to regenerate." -->

💬 You want to review all UI surfaces in real visual previews — whether SVG/HTML or PNG screenshots — without spinning up a heavy dev server every time. Choosing the primary artifact format decides how stories are stored, viewed, and diffed.

- **A — Self-contained HTML gallery (`docs/storybook/index.html`) with embedded real-renderer SVGs + on-demand PNG export:** Generates crisp, zoomable SVGs directly from the real Go/TS renderers into one static HTML file viewable directly in any browser (`file://` or HTTP), with optional headless PNG snapshots when needed.
- **B — Individual PNG screenshot files per story:** Render every story via a headless terminal + Chromium into separate `.png` files and an index page, trading larger binary diffs and slower runs for exact font-rasterized bitmaps.

_Leaning:_ **A (Self-contained HTML gallery with embedded real-renderer SVGs) — zero-server `file://` viewing, diffable in git, crisp at any zoom, and fast to regenerate.**

---

### CI verification and golden drift policy
<!-- vantage: question id=OQ-US2 leaning="A (Run real renderers + SVG/HTML build check in CI; keep PNGs on-demand) — catches broken renders and layout regressions without flaky font-rasterization pixel diffs." -->

💬 Headless PNG pixel diffs often flake across machines when system fonts or subpixel antialiasing differ by one pixel, whereas running the real Go/TS story runners and asserting deterministic `FrameJson` + clean `storybook:build` generation catches layout and SGR regressions reliably.

- **A — Run story runners + `storybook:build` determinism check in CI; keep PNG capture on-demand:** Verify every story renders without errors and produces valid `FrameJson` + SVG/HTML in CI, and reserve PNG screenshots for human/agent visual review.
- **B — Commit golden PNGs and fail CI on pixel-diff:** Gate CI on pixel-level PNG comparison against committed golden images.

_Leaning:_ **A (Run story runners + `storybook:build` determinism check in CI; keep PNGs on-demand) — catches broken renders and layout regressions without flaky font-rasterization pixel diffs.**
