---
title: "Unified Visual Parity Storybook & Live-Reload Dev Server — Implementation Plan"
date: 2026-12-18
status: accepted
stage: DECIDED
planning-actions: none
depends-on:
  - visual-parity-storybook.md
next: "Run Tillr drain through the 4 sequenced items below."
tags: [storybook, pi-native-tui, visual-qa, parity, dev-server, plan]
summary: "Sequenced tasks to add the accepted-diffs contract & diff engine, unified static HTML storybook & comparison hub, Original Pi full-screen PTY capture, and `just dev` live-reload server."
vantage:
  status-chip: true
---

# Unified Visual Parity Storybook & Live-Reload Dev Server — Implementation Plan

**Design:** [`visual-parity-storybook.md`](visual-parity-storybook.md).

## Tasks

### Add accepted-diffs contract and cell-level Pi vs pi-native-tui diff engine
<!-- tillr: item id="item-storybook-parity-engine" paths="tools/storybook/,tests/tools/,package.json" -->

Create `tools/storybook/accepted-diffs.json` and `tools/storybook/diff.mjs` to compare any Original Pi (TS) `Frame` against a `pi-native-tui` (Go) `Frame` cell by cell:
- Classify each pair into `identical` (🟢), `accepted` (🟡, with matched rule ID and reason), or `unexpected` (🔴, with exact row/col coordinates and plain-text diff).
- Enforce 100% strict plain-text & column-alignment parity by default (`palette-only` accepted for color differences; zero plain-text/layout drift accepted without explicit owner-approved per-case entries in `accepted-diffs.json` backed by a storybook comparison).
- Add `npm run storybook:check` script and unit tests in `tests/tools/storybook-diff.test.mjs`.

- **c1:** `tools/storybook/accepted-diffs.json` and `tools/storybook/diff.mjs` classify frame pairs into `identical`, `accepted`, and `unexpected` with cell-level diff coordinates and rule reasons.
- **c2:** Running against all 16 fixtures in `tools/native-tui-compare-fixtures.json` at 80/120/160 cols reports zero `unexpected` diffs and fails non-zero if a synthetic column or glyph drift is introduced.
- **c3:** `node --test tests/tools/storybook-diff.test.mjs` and `npm run storybook:check` pass.

### Build unified static HTML storybook and side-by-side comparison hub
<!-- tillr: item id="item-storybook-unified-html-hub" paths="tools/storybook/,tools/native-tui-qa.mjs,docs/storybook/,package.json" blocked_by="item-storybook-parity-engine" -->

Upgrade `tools/storybook/build.mjs` and `tools/storybook/frame-to-svg.mjs` to emit a single self-contained static HTML hub at `docs/storybook/index.html` combining all three pipelines:
- **Tab 1 — Side-by-Side Compare:** Original Pi (left) vs `pi-native-tui` (right) with inline SVGs, cell-level diff overlay toggle, accepted-diff reason badges, status filter chips (`All`, `Unexpected`, `Accepted`, `Identical`), width switcher (`80`, `120`, `160`), and terminal canvas switcher (`#1f201a` Gruvbox dark, `#000000` pure black, `#ffffff` light).
- **Tab 2 — Original Pi Storybook:** Every Tier A component & transcript scenario rendered by Original Pi (TS).
- **Tab 3 — Our Pi (`pi-native-tui`) Storybook:** Every Tier A Go story plus all 20 Tier B full-screen PTY scenarios (reading cached/fresh frames from `tools/native-tui-qa.mjs` via a `--emit-json` flag or helper export).
- Keep `npm run storybook:build` fast and deterministic without requiring Chromium, commit the regenerated `docs/storybook/index.html`, and add a CI freshness check (`npm run storybook:build && git diff --exit-code docs/storybook/index.html`) in `.github/workflows/native-tui-visual.yml` so the checked-in storybook never goes out of date.

- **c1:** `npm run storybook:build` writes a self-contained `docs/storybook/index.html` containing all three tabs (Compare, Original Pi, Our Pi), diff overlay toggle, status filter chips, width switcher, and terminal canvas switcher.
- **c2:** `docs/storybook/index.html` includes all 16 transcript comparison fixtures across 80/120/160 cols plus the full-screen PTY scenarios from `tools/native-tui-qa.mjs`, with zero external network assets.
- **c3:** `npm run storybook:build` and `npm run storybook:check` exit 0.

### Add Original Pi full-screen PTY scenario capture for side-by-side before/after
<!-- tillr: item id="item-storybook-pi-pty-fullscreen" paths="tools/storybook/,tools/native-tui-qa.mjs,tests/tools/" blocked_by="item-storybook-unified-html-hub" -->

Add a real-PTY capture runner (`tools/storybook/pi-pty-runner.mjs`) that launches Original Pi (`forks/pi`) against the same deterministic mock session fixtures for core full-screen scenarios (startup empty state, rich resumed transcript, `Ctrl+O` expand/collapse, `/model` picker, `/resume` picker) and feeds those `Frame` objects into both the **Original Pi Storybook** tab and the **Side-by-Side Compare** tab:
- Declare explicit `component-chrome` accepted-diff rules in `tools/storybook/accepted-diffs.json` for intentional Lipgloss vs Pi modal/picker chrome differences while keeping transcript layout & footer structure checked.
- Keep `npm run storybook:build` resilient if full-screen PTY capture is skipped via `--fast` (e.g., during rapid Tier A iteration) while running both tiers by default.

- **c1:** `tools/storybook/pi-pty-runner.mjs` captures deterministic real-PTY `Frame` JSON for Original Pi across core full-screen scenarios (startup, rich transcript, `Ctrl+O` expand/collapse, `/model`, `/resume`).
- **c2:** Both the Original Pi Storybook tab and Side-by-Side Compare tab render the full-screen Original Pi vs `pi-native-tui` pairs with accepted-diff badges where chrome intentionally differs.
- **c3:** `npm run storybook:build` and `npm run storybook:check` exit 0.

### Add justfile and live-reload `just dev` server for the storybook hub
<!-- tillr: item id="item-storybook-just-dev-livereload" paths="justfile,tools/storybook/,package.json,tests/tools/" blocked_by="item-storybook-unified-html-hub" -->

Add a repository `justfile` (`just dev`, `just storybook`, `just test`, `just done`) and a zero-dependency Node live-reload dev server (`tools/storybook/dev-server.mjs`):
- Serves `docs/storybook/index.html` on `http://127.0.0.1:${PORT:-8919}` (matching the jail's forwarded port `8919`), injecting a tiny dev-only SSE (`/events`) live-reload client into the HTTP response so the static `docs/storybook/index.html` file on disk stays 100% pure static HTML.
- Watches `yolo-packs/pi-native-tui/src/`, `tools/storybook/`, `tools/native-tui-*`, `extensions/`, and `forks/pi/packages/coding-agent/src/modes/interactive/components/activity-*.ts` with debounced rebuilds (Tier A fast rebuild by default, full rebuild via `--full`), pushing SSE `reload` events on success and `error` banners in-browser on build failure.
- Add an automated test (`tests/tools/storybook-dev-server.test.mjs`) verifying HTTP serving, `/events` SSE handshake, and static HTML purity.

- **c1:** `justfile` provides `just dev`, `just storybook`, `just test`, and `just done`; `just dev` starts `tools/storybook/dev-server.mjs` on port `8919` (overridable via `PORT`).
- **c2:** `tools/storybook/dev-server.mjs` serves `docs/storybook/index.html` with injected SSE live reload while keeping the static file on disk free of dev-server script tags, and debounces file-watch rebuilds cleanly.
- **c3:** `node --test tests/tools/storybook-dev-server.test.mjs` passes and `just --list` succeeds.
