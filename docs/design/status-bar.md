---
title: "Purpose-built matt-pi status bar"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Write companion implementation plan docs/design/status-bar-plan.md and execute via tillr."
tags: [pi, extensions, status-bar, footer, tui, design]
summary: "Replace the 1,830-line pi-archimedes footer port in extensions/footer.ts with a small, purpose-built matt-pi status bar inspired by pi-archimedes, Starship, and lualine — emitting semantic metricsBar nodes for pi-native-tui and calm ANSI lines for classic Pi."
vantage:
  status-chip: true
---

# Purpose-built `matt-pi` status bar

**Status:** 2026-12-17. **Accepted / Decided** (`status: accepted`, `stage: DECIDED`; unbuilt). All open questions ([`OQ-SB1`](#OQ-SB1)–[`OQ-SB3`](#OQ-SB3)) are settled in the Decision Ledger; next step is writing the companion implementation plan. **Visual preview:** open [docs/storybook/status-bar-preview.html](../storybook/status-bar-preview.html) to compare options and widths in a browser.

> **In short.** A status bar should answer four questions at a glance — *where am I, what is running, how full is my context, and what is it costing* — without wrapping into four noisy lines or dragging along 1,800 lines of `pi-archimedes` compatibility scaffolding. One pure planner computes a compact 1–2 row layout from a typed snapshot, then emits either semantic `metricsBar` primitives for `pi-native-tui` or calm 24-bit ANSI lines for classic Pi.

---

## 1. Problem, Inspiration, and Non-Goals

[extensions/footer.ts](../../extensions/footer.ts) is a 1,830-line port from `pi-archimedes` carrying inlined logging (`PI_ARCHIMEDES_LOG`), `archimedes.sessionName` fallback reads, word-wrapping for arbitrary multi-paragraph extension statuses, and bespoke git/metrics formatting. Meanwhile, `pi-native-tui` introduces a native `metricsBar` semantic surface over RPC, and the actual information needed during a coding session is much smaller.

- **Inspiration:**
  - *`pi-archimedes`:* compact Nerd Font icons, color-ramped thinking glyphs (`○ ◔ ◑ ◕ ●`), linked-worktree indicator, and context percentage bar (`━`).
  - *Starship:* priority-ordered left-to-right segments that omit absent or clean details automatically rather than rendering empty placeholders.
  - *`tmux` / `lualine`:* crisp two-zone alignment (workspace identity on the left, model/telemetry on the right) with calm contrast rather than bright background pills everywhere.
- **Non-goals:**
  - 1:1 behavioral parity with every `pi-archimedes` setting, debug env var, or multi-line status wrapping edge case.
  - Polling git synchronously on the render path or writing diagnostic logs to stdout/stderr.
  - Turning the status bar into an interactive dashboard (deep fleet/todo views belong in `pi-subagents` / `pi-manage-todo-list` semantic surfaces).

---

## 2. Segment Inventory and Dual-Target Rendering

Every status bar frame displays two logical zones:

1. **Identity & Git Zone (left/top):**
   - **Workspace directory** (repo basename, plus linked-worktree badge when inside a git worktree).
   - **Git branch + compact dirty counters** (`●staged ~unstaged Uuntracked ↑ahead ↓behind`), omitting zero counts and omitting the git segment entirely outside a git repository.
   - **Extension status pills** (e.g., quota/rate alerts, background task count), prioritized so critical warnings survive narrow widths.
2. **Model & Telemetry Zone (right/bottom):**
   - **Active model + thinking glyph** (`◕ high`, `◑ medium`, etc.).
   - **Context window meter** (`━` bar + `XX%`, shifting from calm muted/green `<70%` to amber `70–89%` and red `>=90%`).
   - **Session spend & token totals** (`↑in ↓out` and `$cost`, plus compaction count `↻N` when `>0`).

**Adaptive layout & narrow-terminal modes ([`OQ-SB1`](#OQ-SB1), [`OQ-SB2`](#OQ-SB2)):**
- **Default density:** Use an adaptive 1-to-2 row calm layout — 1 row when `width >= 140` columns (Identity/Git left, Model/Telemetry right), and 2 clean rows below `140` columns.
- **Narrow-terminal overflow (`statusBar.narrowMode`):** Support both `"collapse"` (default: priority-collapse low-priority fields such as full `cwd`, `↑in ↓out` token breakdown, and secondary pills so critical `branch`, `model`, `context %`, and alert pills stay within 2 rows) and `"wrap"` (unbounded multi-line wrapping so no segment is hidden).

**Settings & dual-target emission ([`OQ-SB3`](#OQ-SB3)):**
- **Clean `"statusBar"` namespace:** Read settings exclusively from `settings.json` `"statusBar"` (e.g., `narrowMode`, `compact`, segment visibility toggles) and drop legacy `$PI_ARCHIMEDES_LOG` and `archimedes.sessionName` compatibility code.
- When running under `pi-native-tui` (or any host exposing `setSemanticSurface`), emit a typed `metricsBar` payload so the Go frontend reflows columns natively and applies its 24-bit palette.
- When running in classic Pi (`InteractiveMode`), render the same planned rows to ANSI lines via `ctx.ui.setFooter(...)` with `24-bit` SGR muted hierarchy.

---

## 3. Pure vs. Effectful Split and Failure Modes

- **Pure layout planner (`planStatusBar(snapshot, width, config)`):**
  - Takes an immutable `StatusSnapshot` (cwd, git status or `null`, model, thinking level, context usage, session totals, extension statuses), terminal `width`, and `StatusBarConfig`.
  - Returns `{ rows, semanticNodes }` deterministically with zero I/O, making it directly testable in unit tests and the [UI Storybook](ui-storybook.md) (`80`, `120`, `160`, and `48` columns).
- **Effectful shell (single writer):**
  - **Git poller:** single debounced async `execFile("git", ...)` runner (`1500 ms` debounce, `2000 ms` timeout, max 1 in-flight; newer triggers coalesce rather than stacking).
  - **Snapshot & emitter:** owns the single `render()`/`setSemanticSurface` write on session events, model switches, and completed git polls; never writes directly to stdout/stderr.
- **Degenerate inputs & failure modes:**
  - *Non-git directory or `git` timeout/error:* omit git branch/counters cleanly (`git: null`) and continue rendering all other segments.
  - *Detached `HEAD`:* display short SHA (`@abcdef1`) instead of `(HEAD detached at ...)`.
  - *Unknown context window (`null`):* show `—%` in dim style instead of `0%` or `NaN%`.
  - *Narrow terminal (`width < 50`):* never panic or emit negative slice widths; apply the configured `statusBar.narrowMode` (`"collapse"` or `"wrap"`).
  - *Stale/malformed settings:* fall back to documented defaults per field without throwing.

---

## 4. What Done Looks Like

- `extensions/footer.ts` (or `extensions/status-bar.ts`) is rewritten cleanly with zero `pi-archimedes` code or references left in active source (retaining historical attribution in [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) only if required for prior releases).
- Both `pi-native-tui` (`metricsBar` semantic surface) and classic Pi (`InteractiveMode` ANSI footer) render from the same pure planner.
- Stories for all key states (`idle`, `streaming + pills`, `92% context warning`, `dirty worktree`, `80/120/160` cols) render in [the UI Storybook](ui-storybook.md) and pass unit + `60fps-pass` perf tests.

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-SB1 | Support both narrow-terminal modes via `statusBar.narrowMode` (`"collapse"` capped at 2 rows by priority, or `"wrap"` for unbounded multi-line wrapping), defaulting to `"collapse"`. | 2026-12-17 | [§2](#2-segment-inventory-and-dual-target-rendering) | No |
| OQ-SB2 | Default to the adaptive 1-to-2 row calm layout (1 row when `width >= 140` cols, 2 clean rows below). | 2026-12-17 | [§2](#2-segment-inventory-and-dual-target-rendering) | No |
| OQ-SB3 | Use a clean `"statusBar"` namespace in `settings.json` and drop `PI_ARCHIMEDES_LOG` and `archimedes.sessionName` compatibility code. | 2026-12-17 | [§2](#2-segment-inventory-and-dual-target-rendering) | No |
