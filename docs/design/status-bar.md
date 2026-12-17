---
title: "Purpose-built matt-pi status bar"
date: 2026-12-17
status: draft
stage: DESIGN
planning-actions: all
next: "Review docs/storybook/status-bar-preview.html and settle OQ-SB1 through OQ-SB3."
tags: [pi, extensions, status-bar, footer, tui, design]
summary: "Replace the 1,830-line pi-archimedes footer port in extensions/footer.ts with a small, purpose-built matt-pi status bar inspired by pi-archimedes, Starship, and lualine — emitting semantic metricsBar nodes for pi-native-tui and calm ANSI lines for classic Pi."
vantage:
  status-chip: true
---

# Purpose-built `matt-pi` status bar

**Status:** 2026-12-17. **Draft / Open Design** (`status: draft`, `stage: DESIGN`). Replaces the earlier plan for a 1:1 clean-room rewrite of `pi-archimedes` in [extensions/footer.ts](../../extensions/footer.ts): instead of reproducing all 1,830 lines of ported helpers and legacy env hooks, we define the exact status bar functionality we want, draw inspiration from `pi-archimedes`, Starship, and `tmux`/`lualine`, and build a compact, dual-target status bar. **Needs your ruling:** 3 open questions ([`OQ-SB1`](#OQ-SB1)–[`OQ-SB3`](#OQ-SB3)). **Visual preview:** open [docs/storybook/status-bar-preview.html](../storybook/status-bar-preview.html) to compare options and widths in a browser.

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

**Dual-target emission:**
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
  - *Narrow terminal (`width < 50`):* never panic or emit negative slice widths; drop low-priority segments gracefully per [`OQ-SB1`](#OQ-SB1).
  - *Stale/malformed settings:* fall back to documented defaults per field without throwing.

---

## 4. What Done Looks Like

- `extensions/footer.ts` (or `extensions/status-bar.ts`) is rewritten cleanly with zero `pi-archimedes` code or references left in active source (retaining historical attribution in [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) only if required for prior releases).
- Both `pi-native-tui` (`metricsBar` semantic surface) and classic Pi (`InteractiveMode` ANSI footer) render from the same pure planner.
- Stories for all key states (`idle`, `streaming + pills`, `92% context warning`, `dirty worktree`, `80/120/160` cols) render in [the UI Storybook](ui-storybook.md) and pass unit + `60fps-pass` perf tests.

---

## Open Questions

### Narrow-terminal layout strategy
<!-- vantage: question id=OQ-SB1 leaning="A (Priority collapse to at most 2 rows) — keeps vertical budget predictable (never 3+ lines) while preserving branch, model, and context % on 80-col panes." -->

💬 When you split a Ghostty/Kitty window or run inside a `48–80` column subagent pane, all status segments no longer fit on one line. Today `extensions/footer.ts` word-wraps into 3 or more rows and splits oversized extension statuses across lines, eating transcript height. Choosing the narrow-width rule sets the layout contract for both classic Pi and `pi-native-tui`.

- **A — Priority collapse capped at 2 rows:** Keep critical segments (`branch`, `model`, `context %`, high-priority alert pills) and drop low-priority segments (`cwd` full path, `↑in ↓out` token breakdown, secondary pills) in priority order so the status bar never exceeds 2 rows.
- **B — Unbounded multi-line wrapping (status quo):** Wrap overflowing segments and extension statuses onto 3+ rows so nothing is ever hidden, sacrificing vertical transcript space in narrow splits.
- **C — Strict 1-row truncation:** Keep a single row at all widths and truncate overflowing segments with `…`.

_Leaning:_ **A (Priority collapse to at most 2 rows) — keeps vertical budget predictable (never 3+ lines) while preserving branch, model, and context % on 80-col panes.**

---

### Default telemetry density
<!-- vantage: question id=OQ-SB2 leaning="A (Calm 2-row default on <=120 cols, 1-row on >=140 cols) — separates workspace identity from model/context/cost without crowding." -->

💬 On a wide `160`-column monitor everything fits comfortably on one row, whereas on a `100–120`-column laptop pane putting directory, branch, git counters, model, thinking, context bar, tokens, and cost on a single line feels cramped. Choosing the default density determines what you see on every prompt.

- **A — Adaptive 1-to-2 row calm layout (1 row when `>=140` cols, 2 clean rows below):** Row 1 shows workspace + branch + dirty counters + active extension pills; Row 2 shows model + thinking + context bar + cost/tokens (merged onto 1 row with `·` or split alignment when wide enough).
- **B — Always-1-row ultra-compact:** Always fit on 1 row by omitting token counts and shrinking the context bar to a tiny percentage.
- **C — Always-2-row dashboard:** Keep workspace/git on Row 1 and full metrics (including request clock/rate and token breakdown) on Row 2 even on ultrawide monitors.

_Leaning:_ **A (Calm 2-row default on <=120 cols, 1-row on >=140 cols) — separates workspace identity from model/context/cost without crowding.**

---

### Settings namespace and legacy Archimedes hooks
<!-- vantage: question id=OQ-SB3 leaning="A (Clean statusBar settings namespace; drop PI_ARCHIMEDES_LOG and archimedes.sessionName) — removes legacy compatibility baggage cleanly." -->

💬 Today [extensions/footer.ts](../../extensions/footer.ts) reads settings under `settings.json` `"footer"`, honors `$PI_ARCHIMEDES_LOG`, and reads `archimedes.sessionName` entries from old session files (also referenced in [extensions/turn-bell.ts](../../extensions/turn-bell.ts)). Deciding whether to keep those legacy hooks affects both the rewrite's simplicity and existing user configs.

- **A — Clean `statusBar` namespace and drop `archimedes` hooks:** Use `settings.json` `"statusBar"` with minimal toggles (optional segment visibility and `compact` mode), and drop `PI_ARCHIMEDES_LOG` and `archimedes.sessionName` compatibility code.
- **B — Read `"footer"` as fallback and keep `archimedes.sessionName`:** Support both `"statusBar"` and `"footer"` in `settings.json` and retain `archimedes.sessionName` session-entry parsing while still dropping `PI_ARCHIMEDES_LOG`.

_Leaning:_ **A (Clean `statusBar` settings namespace; drop `PI_ARCHIMEDES_LOG` and `archimedes.sessionName`) — removes legacy compatibility baggage cleanly.**
