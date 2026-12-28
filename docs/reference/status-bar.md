---
title: "Status bar — purpose-built matt-pi footer and metricsBar emitter"
status: accepted
stage: CURRENT
verified: 2026-12-17
verified_commit: 3e331c42d
covers:
  - extensions/footer.ts
  - tests/extensions/status-bar.test.mjs
  - tests/extensions/footer-cold-git-render.test.mjs
  - tests/extensions/footer-running-totals.test.mjs
  - tests/extensions/footer-semantic.test.mjs
tags: [pi, extensions, status-bar, footer, tui, reference]
summary: "As-built reference for the purpose-built matt-pi status bar in extensions/footer.ts: pure adaptive layout planner, debounced async git poller, O(1) session accounting, and dual metricsBar/ANSI emission."
vantage:
  status-chip: true
---

# Status bar — purpose-built `matt-pi` footer and `metricsBar` emitter

**Status:** Verified 2026-12-17 against `3e331c42d`.

The `matt-pi` status bar answers four questions at a glance — workspace and git state, active model and thinking level, context window usage, and session spend — in one standalone extension. A pure layout planner computes an adaptive one-to-two-row layout from an immutable snapshot, while a single-writer effectful shell owns load-time settings, debounced asynchronous git polling, O(1) session accounting, and dual-target output: typed `metricsBar` semantic nodes for `pi-native-tui` and calm 24-bit ANSI lines for classic Pi.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Pure layout planner & ANSI renderer | `extensions/footer.ts` | `planStatusBar`, `renderStatusBarAnsi`, `StatusSnapshot`, `StatusBarPlan` |
| Configuration parser & loader | `extensions/footer.ts` | `parseStatusBarConfig`, `loadStatusBarConfig`, `DEFAULT_STATUS_BAR_CONFIG`, `StatusBarConfig` |
| Git porcelain parser & async poller | `extensions/footer.ts` | `parseGitPorcelainV2`, `GitSnapshot` |
| Dual-target lifecycle shell | `extensions/footer.ts` | `registerFooter` (default export) |
| Storybook fixtures | `extensions/footer.ts` | `STATUS_BAR_STORY_FIXTURES`, `StatusBarStoryFixture` |
| Unit & integration suites | `tests/extensions/` | `status-bar.test.mjs`, `footer-cold-git-render.test.mjs`, `footer-running-totals.test.mjs`, `footer-semantic.test.mjs` |

**Reads with:** [the interactive frame-budget reference](interactive-frame-budget.md), [the native TUI daily-driver reference](native-tui-daily-driver/README.md), and [the scroll stability reference](scroll-stability.md).

---

## Terms

- **Status snapshot** — an immutable point-in-time record of everything the status bar can display (working directory, optional git state, model ID, thinking level, optional context usage, session token/cost/compaction totals, and extension status pills). Not live UI state or a mutable cache; the pure planner consumes snapshots without performing I/O.
- **Logical zone** — one of the two visual groups in a status bar frame: the **Identity & Git zone** (workspace directory, git branch/worktree badge, dirty counters, and extension status pills) and the **Model & Telemetry zone** (active model, thinking glyph, context meter, and token/cost totals). Not a fixed screen row; wide terminals place both zones on one row while narrower terminals split them across two rows.
- **Narrow mode** — the overflow policy applied below the wide-terminal threshold when segments exceed available columns: `"collapse"` shrinks the context bar and drops lower-priority segments to stay within two rows, whereas `"wrap"` wraps segments across as many rows as needed so nothing is hidden.
- **Semantic surface** — a structured UI payload emitted via `setSemanticSurface` over Pi's RPC bridge so an external frontend such as `pi-native-tui` can reflow columns and apply its own palette natively. Not pre-formatted ANSI text.

## Invariants and one-writer rules

1. **Zero I/O in the planner.** `planStatusBar()` and `renderStatusBarAnsi()` are pure functions of `(snapshot, width, config)` with no filesystem, git, or clock calls. Both unit tests and the Storybook runner invoke them directly.
2. **Zero synchronous I/O on the render or event path.** The only synchronous filesystem call in `extensions/footer.ts` is a single load-time `readFileSync` of `settings.json` inside `loadStatusBarConfig()`, pinned by `tests/extensions/extension-sync-guard.test.mjs`. All git operations run asynchronously via `execFile`, and cold startup defers the first git spawn off the render frame via `setImmediate`.
3. **Never contend on `.git/index.lock`.** Every `git` invocation passes `--no-optional-locks` so background status polls never block concurrent commits or worktree operations.
4. **Never write to stdout or stderr.** All output flows exclusively through `ctx.ui.setSemanticSurface()` (semantic hosts) or the `ctx.ui.setFooter()` render callback (classic Pi).
5. **O(1) session accounting on the hot path.** When `SessionManager` exposes `getUsageTotals()` and `getCompactionCount()`, the shell reads running totals in O(1) time without walking session history.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `gitSnapshot` and `linkedWorktreeCache` | `runGitPoll()` inside `registerFooter` | At most one `git` poll in flight (`gitInFlight`); triggers arriving mid-poll set `gitPending` and coalesce into one debounced follow-up rather than stacking processes. |
| Semantic surface `"status-bar"` (slot `"footer"`) | `emitSemantic()` and `session_shutdown` handler | Emitted only when `ctx.ui.uiCapabilities?.semantic` is truthy and `setSemanticSurface` is present; cleared with `undefined` on `session_shutdown`. Classic `setFooter()` is not registered in semantic mode. |
| `accountCache` (legacy fallback) | `readSessionTotals()` and `readContextSnapshot()` | Incrementally scans only newly appended entries when `SessionManager` lacks O(1) running totals, and memoizes context usage by session/leaf/entry-count/model key when `getRevision()` is absent. |

## How it works

### Pure layout planner and adaptive rows

`planStatusBar()` builds segments for the Identity & Git zone and the Model & Telemetry zone, omitting disabled segments, absent git data, and zero-valued git counters or compaction counts:

- **Identity & Git zone:** workspace directory basename, git branch (with optional truncation and a linked-worktree badge when inside a git worktree) or detached-HEAD short SHA, compact dirty/ahead/behind counters, optional session name (`getSessionName()`, omitted when unset), and normalized extension status pills sorted with alerts first.
- **Model & Telemetry zone:** active model ID, thinking-level glyph and label, context window meter (`━` bar, percentage, and compaction suffix when positive), and compact token-in/out and dollar-cost totals.

From those segments, `planStatusBar()` produces two outputs in one pass:

1. **Terminal rows (`rows`):** At or above the wide-terminal threshold, both zones share a single row (Identity & Git left-aligned, Model & Telemetry right-aligned) and pass through width collapse if needed. Below the wide-terminal threshold, the planner splits Identity & Git onto row 1 and Model & Telemetry onto row 2, then applies the configured `narrowMode`:
   - In `"collapse"` mode (default), `collapseRowToWidth()` first shrinks the context bar in steps (full width, half width, percentage only) and then drops the lowest-priority droppable segments from the wider zone until the row fits, preserving priority-1 essentials (`branch`, alert pills, `model`, and `context %`).
   - In `"wrap"` mode, `wrapSegmentsIntoRows()` wraps segments greedily across left-aligned rows so every enabled segment remains visible.
2. **Semantic payload (`semanticNodes`):** A single `metricsBar` `SemanticNode` carrying the full logical Identity & Git plus Model items in `items` and the context meter plus combined totals in `right`, leaving column reflow and styling to the semantic frontend.

### Dual-target emission and lifecycle

`registerFooter()` loads configuration once at registration time, then subscribes to Pi session lifecycle events:

- On `session_start`, it resets per-session git and worktree caches and checks `ctx.ui.uiCapabilities?.semantic`.
  - When semantic rendering is active, it emits the initial `metricsBar` surface immediately and schedules the first async git poll via `setImmediate`.
  - Otherwise, it registers a `ctx.ui.setFooter()` component whose `render(width)` schedules the cold git poll on first render and returns `renderStatusBarAnsi(plan.rows, width)`, and subscribes to `footerData.onBranchChange()` to trigger debounced refreshes.
- On `turn_end` and `agent_end`, it schedules a debounced git poll and refreshes the active target.
- On `model_select`, `session_compact`, `session_tree`, and `session_switch`, it refreshes the active target immediately without forcing a git poll.
- On `session_shutdown`, it clears the `"status-bar"` semantic surface (if active), marks the instance disposed, clears any pending debounce timer, and unsubscribes the branch listener.

### Debounced asynchronous git poller

The poller runs `git --no-optional-locks status --porcelain=v2 --branch -uall` with a short timeout so a slow filesystem or wedged repository cannot stall updates. On the first successful status call in a session, it also runs `git --no-optional-locks rev-parse --git-dir --git-common-dir` once to detect linked worktrees and caches the boolean for the rest of the session.

Before the first async git poll completes, `buildSnapshot()` falls back to `footerData.getGitBranch()` (with zero dirty counts) so the initial frame still shows the branch name without spawning synchronously.

> [!WARNING]
> **Single-file extension packaging:** `extensions/pack.json` installs `extensions/footer.ts` as a standalone file into `.pi/agent/extensions/footer.ts`, and Pi auto-loads every `.ts` file in that directory. Keep helper code inside `extensions/footer.ts` rather than splitting sibling `.ts` modules into `extensions/`.

> [!WARNING]
> **Never omit `--no-optional-locks` or move `execFile` onto the render frame:** Dropping `--no-optional-locks` causes `.git/index.lock` contention during parallel git work. Spawning `git` synchronously inside `render()` regresses cold-frame latency and trips `tests/extensions/footer-cold-git-render.test.mjs`.

### Configuration

`loadStatusBarConfig()` reads `settings.json` from `getAgentDir()` once at extension load time and parses only the top-level `"statusBar"` object via `parseStatusBarConfig()`. Every field is validated independently and falls back to its default on missing, wrong-typed, or out-of-range input without throwing.

> [!WARNING]
> **Do not reintroduce legacy `pi-archimedes` compatibility paths:** `$PI_ARCHIMEDES_LOG`, `archimedes.sessionName`, file-append diagnostics (`appendFileSync`), and top-level `"footer"` settings fallbacks were deliberately removed ([`OQ-SB3`](#why-its-this-way)). Adding `appendFileSync` or a second `readFileSync` call site trips `tests/extensions/extension-sync-guard.test.mjs`.

## Edge cases and failure modes

- **Non-git directory or git error/timeout:** `runGitPoll()` records `gitSnapshot = null` and refreshes the UI; the planner omits the branch and dirty-counter segments cleanly while rendering all other segments.
- **Detached `HEAD`:** `parseGitPorcelainV2()` reads `# branch.head (detached)` and `# branch.oid <sha>` from the same status output (zero extra git calls) and displays `@<7-char-sha>`.
- **Unknown context window (`context: null` or null/non-finite percent):** Renders `—%` in dim/muted style rather than `0%` or `NaN%`.
- **Extreme narrow terminals (`width < 50` or non-finite/non-positive width):** `planStatusBar()` and `renderStatusBarAnsi()` clamp width to at least `1` column and use `truncateToWidth()` as a final safety bound, never panicking or emitting negative slice widths.
- **Malformed `settings.json`:** Unreadable files, invalid JSON, or invalid individual fields fall back silently to `DEFAULT_STATUS_BAR_CONFIG` per field.
- **Render exception in classic Pi:** The `setFooter()` `render()` wrapper catches unexpected errors and returns `[]` so a status-bar fault cannot crash the host TUI loop.

## What this does not cover

- 1:1 behavioral parity with `pi-archimedes` settings, debug logging env vars, or multi-paragraph extension status wrapping.
- Interactive dashboards, clickable fleet trees, or todo lists (those live in dedicated semantic surfaces such as `pi-subagents` and `pi-manage-todo-list`).
- Go-side rendering of `metricsBar` payloads inside `pi-native-tui` (owned by `yolo-packs/pi-native-tui/src/internal/semantic`, documented in [the native TUI semantic protocol reference](native-tui-daily-driver/semantic-protocol.md)).
- Visual gallery generation from `STATUS_BAR_STORY_FIXTURES` (owned by the Storybook tooling in `tools/storybook/`).

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-SB1 | Support both narrow-terminal overflow policies via `statusBar.narrowMode` (`"collapse"` capped at 2 rows by priority, or `"wrap"` for unbounded multi-line wrapping), defaulting to `"collapse"` so the footer never steals half the terminal on narrow panes unless opted in. |
| OQ-SB2 | Use an adaptive 1-to-2-row calm layout (single row at or above the wide threshold, two clean rows below) rather than always forcing 1 cramped row or always spending 2 rows on wide monitors. |
| OQ-SB3 | Read settings exclusively from the `"statusBar"` namespace in `settings.json` and drop legacy `PI_ARCHIMEDES_LOG`, `archimedes.sessionName`, and `"footer"` compatibility code to keep the extension self-contained and free of hidden sync I/O. |
| OQ-SB4 | Formally retire the pre-status-bar `provider/` model prefix, multi-model token-share rows (`modelRows`), and `cacheHit`/`cacheRead`/`cacheWrite` percentage metrics from the footer to keep the 1–2-row bar calm and compact (detailed provider and cache telemetry belongs in `/info`), while retaining `getSessionName()` when a session name is set. |

## Current values

Verified at `3e331c42d`. The prose above explains what each of these is for; this table is the only place the exact values themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Wide-terminal 1-row threshold | `140` columns | `WIDE_THRESHOLD_COLS` in `extensions/footer.ts` |
| Git poll debounce | `1500` ms | `GIT_DEBOUNCE_MS` in `extensions/footer.ts` |
| Git subprocess timeout | `2000` ms | `GIT_TIMEOUT_MS` in `extensions/footer.ts` |
| Git status command args | `--no-optional-locks status --porcelain=v2 --branch -uall` | `GIT_STATUS_ARGS` in `extensions/footer.ts` |
| Git worktree detection args | `--no-optional-locks rev-parse --git-dir --git-common-dir` | `GIT_WORKTREE_ARGS` in `extensions/footer.ts` |
| Default settings | `narrowMode: "collapse"`, `compact: false`, `branchMaxLength: 0`, all 7 `segments` `true` | `DEFAULT_STATUS_BAR_CONFIG` in `extensions/footer.ts` |
| Settings file path | `join(getAgentDir(), "settings.json")` (`"statusBar"` key) | `loadStatusBarConfig` in `extensions/footer.ts` |
| Context bar widths | `10` cells (default), `5` cells (`compact: true` or first collapse step), `0` cells (second collapse step) | `planStatusBar` / `collapseRowToWidth` in `extensions/footer.ts` |
| Context color bands | `<70%` `success`, `70–89%` `warning`, `>=90%` `error`, unknown `dim`/`muted` | `contextToneForPercent` in `extensions/footer.ts` |
| Thinking glyphs | `off: ○`, `minimal/low: ◔`, `medium: ◑`, `high: ◕`, `xhigh: ●` | `THINKING_GLYPHS` in `extensions/footer.ts` |
| 24-bit ANSI palette (RGB) | `text (216,222,233)`, `muted (127,136,158)`, `dim (86,95,137)`, `accent (122,162,247)`, `cyan (125,207,255)`, `success (158,206,106)`, `warning (224,175,104)`, `error (247,118,142)` | `PALETTE` in `extensions/footer.ts` |
| Alert pill keys & pattern | keys `coordinator`, `pi-automode`, `quota`, `rate-limit`; regex `/⚠\|error\|limit\|blocked/i` | `collectStatusPills` in `extensions/footer.ts` |
| Semantic surface target | key `"status-bar"`, slot `"footer"`, node `kind: "metricsBar"` | `emitSemantic` in `extensions/footer.ts` |
| Exported story fixtures | `idle`, `streaming-pills`, `context-warning-92`, `dirty-worktree` | `STATUS_BAR_STORY_FIXTURES` in `extensions/footer.ts` |
