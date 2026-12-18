---
title: "Unified Visual Parity Storybook, HTML Diff Report, and Live-Reload Dev Server"
date: 2026-12-18
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute docs/design/visual-parity-storybook-plan.md via Tillr drain."
tags: [storybook, pi-native-tui, visual-qa, parity, dev-server]
summary: "Unify storybook, Pi vs pi-native-tui comparison tests, and 20-scenario full-screen PTY visual QA into one self-contained static HTML hub with explicit accepted-vs-unexpected diff classification, Original Pi full-screen PTY capture, and a `just dev` live-reload browser server."
vantage:
  status-chip: true
---

# Unified Visual Parity Storybook, HTML Diff Report, and Live-Reload Dev Server

**Status:** 2026-12-18. Decided and queued for implementation in [`visual-parity-storybook-plan.md`](visual-parity-storybook-plan.md).

## Problem

Three separate visual pipelines currently exist in `matt-pi` (`tools/storybook/`, `tools/native-tui-compare.mjs`, and `tools/native-tui-qa.mjs`), all emitting the same `Frame` JSON structure and using `frameToSvg()`, yet:
1. Rendered comparisons and full-screen PTY screenshots live only in untracked `$YOLO_DURABLE_DIR/` directories with no interactive HTML diff report.
2. There is no tracked contract distinguishing **🟢 Identical** cells, **🟡 Accepted / Expected Differences** (e.g. palette/theme or Lipgloss modal borders), and **🔴 Unexpected Drift**.
3. There is no browsable side-by-side **Original Pi (TS)** vs **Our Pi (`pi-native-tui` Go)** storybook covering both component/transcript stories and full-screen PTY scenarios.
4. There is no `just dev` workflow to open the static HTML hub in a browser and watch it live-reload as TUI code or fixtures change.

## Decisions

- **D1 — One canonical Scenario Registry feeding dual runners:** Reuse a single scenario catalog across Original Pi (TS) and `pi-native-tui` (Go) rather than maintaining two drifting storybooks:
  - **Tier A (fast, <2s, no PTY):** 16 transcript formatting fixtures (`tools/native-tui-compare-fixtures.json` × 80/120/160 cols) plus existing TS/Go component stories (status bar, working stopwatch, markdown, pickers, semantic widgets).
  - **Tier B (real-PTY full-screen):** all 20 `pi-native-tui` PTY scenarios (`80×24`, `120×36`, `160×42`, dark + light) plus an Original Pi (TS) PTY runner for core full-screen scenarios (startup, rich resumed transcript, `Ctrl+O` expand/collapse, `/model`, `/resume`).
- **D2 — Tracked `accepted-diffs.json` contract:** `tools/storybook/accepted-diffs.json` explicitly encodes allowed diff classes:
  - `palette-only`: fg/bg color differences (e.g. terminal-native background inheritance) — allowed on transcript rows/summaries while keeping **100% strict plain-text & column parity**.
  - `component-chrome`: intentional Bubble Tea / Lipgloss border/chrome differences on modals, pickers, and overlays, each with an explicit `reason`.
  - Any diff not matched by a rule is classified **🔴 Unexpected Drift** and fails `npm run storybook:check`.
- **D3 — Self-contained static HTML hub (`docs/storybook/index.html`):** Built via `npm run storybook:build` using inline SVGs (zero external assets, no giant binary PNGs in git). Provides three tabs (**Side-by-Side Compare**, **Original Pi Storybook**, **Our Pi Storybook**), cell-level diff overlay toggle, status filter chips (`All` / `🔴 Unexpected` / `🟡 Accepted` / `🟢 Identical`), width switcher (`80` / `120` / `160`), and terminal canvas switcher (Gruvbox warm dark `#1f201a`, pure black `#000000`, light `#ffffff`).
- **D4 — `just dev` live-reload dev server:** Add a repo `justfile` (`just dev`, `just storybook`, `just test`, `just done`) backed by a zero-dependency Node HTTP + SSE server (`tools/storybook/dev-server.mjs`, default port `8919` / `$PORT` to match the jail's forwarded host port). Watching TUI source/fixtures triggers an incremental rebuild and pushes an SSE reload event to open browser tabs without polluting the static `docs/storybook/index.html` file.
