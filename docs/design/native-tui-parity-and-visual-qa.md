---
title: "Native TUI Session Formatting Parity & Full-Screen Visual QA"
date: 2026-12-18
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute docs/design/native-tui-parity-and-visual-qa-plan.md via Tillr drain."
tags: [pi-native-tui, visual-qa, transcript-parity, testing]
summary: "Bring pi-native-tui's session transcript formatting (timestamps, fixed-width columns, status glyphs, activity summaries, and expand/collapse) to structural parity with Pi, backed by side-by-side Pi vs pi-native-tui comparison tests and full-screen real-PTY visual QA across every displayable surface."
vantage:
  status-chip: true
---

# Native TUI Session Formatting Parity & Full-Screen Visual QA

**Status:** 2026-12-18. Decided and queued for implementation in [`native-tui-parity-and-visual-qa-plan.md`](native-tui-parity-and-visual-qa-plan.md).

## Problem

`pi-native-tui` (`yolo-packs/pi-native-tui/src/`) already renders Markdown, tool cards, semantic widgets, pickers, and the status bar in Go/Bubble Tea v2, and `tools/native-tui-qa.mjs` exercises 10 real-PTY scenarios. Two gaps remain before `pi-native-tui` is a true daily-driver replacement for Pi's interactive TUI:

1. **Session transcript formatting parity:** Pi's interactive transcript (`forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts`, `activity-summary.ts`, and `routine-tool-transcript.ts`) embodies months of careful layout work — 11-column start/end timestamps (`HH:MM:SS AM/PM`), fixed-width columns (elapsed time, output/reasoning token markers, origin tag, tool type, truncated description), deterministic status glyphs (`…`, `~`, `✓`, `?`, `!`, `×`, `·`), grouped activity-summary rows (`file`, `code`, `todo`, `shell`, `background`, `memory`, `agent`, `other`), and `Ctrl+O` expand/collapse behavior. `pi-native-tui` currently renders simpler `▸ <tool> <summary> ✓` lines without fixed-width column alignment, timestamps, or activity summaries.
2. **Complete visual & comparison coverage:** UI regressions (editor/footer overflow, clashing hardcoded backgrounds, popup bleed, table alignment) slip through unit tests when surfaces aren't tested in combination across viewports and themes. We need both:
   - **Full-screen real-PTY visual QA** covering every displayable surface (interactive dialogs, custom & semantic overlays, semantic `table`/`diff` widgets, multi-line wrapped editor input & paste, expanded `▾ edit` unified diffs, light theme `IsDark=false`, and `80×24` / `120×36` / `160×42` viewports) wired into CI.
   - **Side-by-side Pi vs `pi-native-tui` comparison tests** that feed identical session transcripts into Pi's formatter and `pi-native-tui`'s renderer, generating before/after visual PNGs and asserting structural parity (column positions, timestamp format, glyph mapping, summary categories, and expand/collapse transitions — allowing intentional palette/theme differences).

## Decisions

- **D1 — Structural parity, flexible palette:** Colors and terminal themes may differ slightly between Pi and `pi-native-tui` (and `pi-native-tui` always inherits the terminal's native background rather than painting clashing dark-navy fills). Column alignment, 11-char `HH:MM:SS AM/PM` start/end clocks, elapsed formatting (`120ms`, `1.2s`, `1m5s`), status glyphs (`… ~ ✓ ? ! × ·`), deterministic activity-summary category order, and `Ctrl+O` expand/collapse placement must match Pi's `activity-row.ts` and `activity-summary.ts` specifications.
- **D2 — Single deterministic fixture corpus for comparison tests:** Both Pi's TypeScript transcript formatter and `pi-native-tui`'s Go renderer consume shared JSON fixture scenarios (collapsed routine calls, running tool with live elapsed clock, error/warning/cancelled states, reasoning/output token markers, multi-line bash summaries, grouped activity summaries, and expanded `Ctrl+O` view) at `80`, `120`, and `160` columns. Comparison tests strip ANSI color codes to verify exact plain-text column alignment and also render side-by-side PNG pairs (`pi-before.png` vs `native-tui-after.png`) under `$YOLO_DURABLE_DIR/native-tui-compare/`.
- **D3 — Real-PTY visual QA matrix in CI:** Expand `tools/native-tui-qa.mjs` to cover every displayable surface (dialogs, overlays, semantic tables/diffs, multiline paste, expanded unified diffs, light theme, narrow/standard/wide viewports) with hard mechanical assertions (zero row overflow, editor & footer always visible on non-overlay frames, zero clashing hardcoded navy fills, aligned table borders) and run it in GitHub Actions on PRs touching `yolo-packs/pi-native-tui/` or `tools/native-tui-qa.mjs`.

## Non-Goals

- Pixel-identical color schemes between Pi and `pi-native-tui` (colors/themes may differ; formatting, placement, columns, timestamps, indicators, and expand/collapse are what must match).
- Rewriting Pi's TypeScript TUI; `forks/pi` remains the reference implementation for transcript formatting.
