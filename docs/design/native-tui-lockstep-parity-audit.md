---
title: Pi Core vs. Pi Native TUI — Exhaustive Component, State-Machine, and Lockstep Harness Audit
status: accepted
date: 2026-12-24
---

# Pi Core vs. Pi Native TUI — Exhaustive Audit & Lockstep Parity Harness

## Why Previous Tests Missed Real Gaps

1. **Wiring checks instead of rendered behavior:** Earlier audits checked whether an event/command handler existed rather than comparing exact rendered layout, borders, colors, hints, and state transitions against `forks/pi/packages/coding-agent/src/modes/interactive/`.
2. **Static happy-path PTY tests only:** `full-session-parity.mjs` mocked RPC on the native side and captured a single static frame; `menu-parity.mjs` only opened 7 static menus without testing hotkeys or live agent states; `accepted-diffs.json` had a global `palette-only-colors` wildcard masking color regressions.

---

## 1. P0 Event & State-Machine Bugs Found (`interactive-mode.ts` vs `app.go`)

### 1.1 Wire-Schema Bugs (Silently Dropped / Mangled Events)
- `model_context_shrink_warning` (`interactive-mode.ts:4618` sends `warning`; `app.go:3156` reads `message` → silently dropped).
- `hook_stall` & `tool_call_stall` (`interactive-mode.ts:4630-4636` sends `notice`; `app.go:3156` reads `message` → silently dropped).
- `loop_detected` (`interactive-mode.ts:4638` sends `{shape, action, toolName, streak}`; `app.go:3156` reads `message` → silently dropped).
- `model_fallback` (`interactive-mode.ts:4622` sends `{fromModel, toModel, reason}`; `app.go:3140` reads `message` and does not update `sessionState.Model`).
- `queue_update` (`interactive-mode.ts:4567` sends `notice`; `app.go:2993` drops it).

### 1.2 Compaction, Retry & Working Spinner Bugs
- `workingVisible` defaults to `false` in `NewApp` (`app.go:229`) instead of `true` (`interactive-mode.ts:942`).
- `activityTickMsg` (`app.go:742, 4820`) never ticks for `isCompacting`, freezing the compaction spinner on `⠋`.
- When `isStreaming && workingVisible && isCompacting`, `app.go` renders **two** compaction spinners simultaneously (standalone row + top border).
- `Esc` does **not** abort compaction (`isCompacting`) or auto-retry (`abort_retry`), contradicting `(escape to cancel)` hints. For compaction the gap is native-only: the existing `abort` RPC command already cancels manual and automatic compaction (`AgentSession.abort()` calls `abortCompaction()`), but native sends `abort` on `Esc` only while `isStreaming`.
- Pi's startup diagnostics, including "Could not restore model x/y. Using a/b.", reach native in the `ui_attach` response (`preAttachDiagnostics`), but `App.Run` ignores that field, so the user never sees them.
- `compaction_end` (`app.go:3099`) discards the `GetState` result and never refreshes context usage/tokens; empty `compaction_end` falls into `default:` and falsely renders a compaction card; hydration (`app.go:5250`) collapses `compactionSummary`/`branchSummary` to raw `── compactionSummary ──` markers.
- `RetryStatusIndicator` (live countdown embedded in top border for `auto_retry_start` / `summarization_retry_*`) is missing.
- Unhandled events: `request_start`, `turn_start`, `agent_settled`, `summarization_retry_scheduled/attempt_start/finished`, `context_limit_changed`, `message_update` (`toolcall_*` + `usage`), `message_end` (`aborted`/`error` trailers), `tool_execution_*` (`parentToolCallId`, `durationMs`), `entry_appended` (`custom`, `usage`, `custom_message`, `compaction`).

### 1.3 Keybinding & Queued-Strip Bugs (`Esc`, `Ctrl+C`, `Ctrl+Enter`, `Ctrl+B`, `Alt+↑`)
- **`Ctrl+C`:** Single press on empty idle editor quits immediately (Core requires double `Ctrl+C` within 500ms); `Ctrl+C` while streaming aborts instead of double-press exit.
- **`Esc`:** Checks `bashActive` before `autocomplete.Active`; while streaming, does not restore queued messages to editor (and `agent_end` wipes them even when `willRetry: true`); double-Esc window is 400ms vs Core's 500ms and rejects whitespace-only editor.
- **`Ctrl+Enter`:** Does not call `clear_queue` before abort-and-send / background-and-steer (duplicate queue delivery); discards `background_running_tool` response (no confirmation, no fallback on `backgrounded: false`); breaks `/` and `!` commands.
- **`Ctrl+B`:** Discards `background_running_tool` response (no `"Moved bash command to background task <id>"` feedback); hint stays stale until `tool_execution_end`.
- **Queued Strip & `Alt+↑`:** No `compactionQueuedMessages` queue; hardcoded `"alt+enter"` breaks remapped `app.message.followUp`; `Alt+↑` fails when editor is non-empty, joins with `\n` instead of `\n\n`, and ignores `clear_queue` response; missing `deliveringNow` and `sendNowNotice` states.

---

## 2. High-Severity Component Parity Gaps (All 62 Core Components Audited)

1. **H1 — Editor Borders & Embedded Status Indicators:** Embed working, compaction (`Compacting context...` / `Auto-compacting...` / `Context overflow detected, Auto-compacting...`), retry countdown, and branch-summary indicators cleanly in the top border (mutually exclusive, single spinner, live tick). Keep Native's double-line `═` + bottom-left/right `native` badges as the intentional Native identifier.
2. **H2 — 2-Line Core Footer & Live Context Telemetry:** Match `footer.ts` (Line 1: `~`-shortened `pwd (branch) • sessionName` + extension statuses in the right half; Line 2: `↑in ↓out Rcache Wcache $cost CH% ctx%/window (auto) ↻compactions` with 70%/90% warning/error colors + `(provider) model • thinking → routed`). The data source, refresh rule and layout are settled in [H2 footer decisions](#h2-footer-decisions).
3. **H3 — Expanded Tool Cards:** Apply `ToolPendingBg` / `ToolSuccessBg` / `ToolErrorBg` full-width box fills, inline shell mode, and image content blocks.
4. **H4 — Diff Rendering:** Parse Pi's `+123`/`-123` line-numbered diffs using theme tokens (`toolDiffAdded`, `toolDiffRemoved`, `toolDiffContext`) + intra-line word-level `inverse` highlighting.
5. **H5 — User Messages:** Markdown rendering + large-paste and long-input folding (`ctrl+o to expand`).
6. **H6 — Direct `!` Bash Execution Block:** Top/bottom `─` borders colored `bashMode` (or `dim` for `!!`), animated spinner, expandable/collapsible output, Core `(cancelled)` / `(exit N)` formatting (omit `exit 0`).
7. **H7 — Compaction & Branch Summary Hydration:** Preserve summary text, token-reduction metadata, and expandable `info` (`·`) activity rows on resume instead of raw markers.
8. **H8 — Selectors, `/tree` & Extension Dialogs:** Inline `/tree` label editor, fold connectors (`⊞`/`⊟`), horizontal viewport scrolling, `1–9` direct select & descriptions & countdown timer in extension dialogs.
9. **M1 — Routine Tool Transcript & Core-Parity vs. Collapse-Everything Toggle:** Support all 19 Core activity categories, `dim` timestamps/durations, hover highlight, and a `/settings` toggle between Core Parity default and Collapse-Everything mode.

### H2 footer decisions

These are designer decisions, which the owner may overturn. None of this is built yet. "Core" is Pi's own interactive TUI, and [`footer.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/footer.ts) in it is the reference for every string, width and color below. It is not [`extensions/footer.ts`](../../extensions/footer.ts), the matt-pi status bar, which has its own layout and thresholds.

**When it shows.** The two-line footer replaces native's one-line default footer. As in Core, an extension that sets a footer (`setFooter` lines, or a semantic surface in the `footer` slot) replaces both lines.

**Data source: one `get_session_stats` call.** That response already carries session-wide token totals, cost and `contextUsage`, computed from saved session entries, so it is correct after a resume.

- Go's `SessionStats` gains an optional `contextUsage` with `contextWindow` and a nullable `percent`.
- The other facts exist only inside Pi, so the RPC handler in [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) adds one object, `footer`, to the same response. The change is additive: `AgentSession.getSessionStats()` and the existing fields stay as they are.

| Field in `footer` | Source in Pi |
|---|---|
| `cwd` | The session manager's `getCwd()` |
| `gitBranch` (string or null) | `getGitBranch()` on the `FooterDataProvider` that RPC mode already runs |
| `latestCacheHitRate` (0–100, absent when unknown) | `getLatestCacheHitRate()` |
| `compactionCount` | `getCompactionCount()` |
| `usingSubscription` | The same test Core's footer uses for `(sub)` |
| `availableProviderCount` | Unique providers, counted as Core's `updateAvailableProviderCount()` does; RPC mode never sets the provider's own count |
| `routedModel` (`name`, optional `thinkingLevel`; absent when not routed) | `session.routedModel`, with the model id when it has no name |

Model, thinking level, session name and `(auto)` come from the session state native already holds; `(auto)` is `autoCompactionEnabled` from `get_state`, which `/settings` also flips locally.

**Rejected sources:**

- **Adding fields to `get_state`:** it would duplicate totals that `get_session_stats` already owns.
- **Adding up usage from `message_end` events:** it misses everything before a resume, and native would own a second copy of Pi's accounting.
- **Polling git from Go:** Pi already watches `HEAD`, including worktrees and reftable repositories.

**Refresh.**

- Refresh on every `message_end` and every `compaction_end`, including failed and cancelled compactions. The `compaction_end` refresh replaces the `get_state` call whose result is discarded today.
- Also refresh after a session loads (startup, resume, new, fork, clone) and after the model changes, or those footers would be blank or show the old window.
- Run the call off the serial outbound queue, which `/compact` can hold.
- Allow one call in flight. Triggers that arrive meanwhile set one pending flag, which starts one more call when the first returns.
- Drop a response whose `sessionId` is not the current session's. If a call fails, keep the last values and write a debug log entry.
- Pi saves a message in the same synchronous step that emits its `message_end`, so a call made on that event includes the message.
- Right after a compaction Pi reports `percent: null` until the next response. Show `?/200k (auto)`, as Core does, not the old percentage.
- A branch switched in another terminal appears at the next refresh. There is no branch-change event over RPC, and this work adds none.

**Line 1.**

- The left side is the `~`-shortened `cwd`, then ` (branch)` and ` • session name` when set. Before the first response, use native's workspace directory and no branch.
- Extension statuses are the `setStatus` entries sorted by key, with newlines, tabs and repeated spaces collapsed, joined by one space.
- With statuses present they get `min(width, max(12, floor(width / 2)))` columns on the right, and the path is padded or cut to the rest, less one separating space. Core starts the status text at the left edge of that area rather than flush with the terminal's right edge; native does the same. Where the work item says "right-aligned extension statuses", it means this right-half area.
- Statuses no longer get their own row while this footer shows. The row stays for an extension that sets `setFooter` lines.

**Line 2.**

- Use Core's three layouts and its fixed column widths: all fields at 120 columns or more; context, input, output and cost at 70–119; context only below 70. The model stays right-aligned in all three.
- Before the first response, leave the left side blank instead of showing zeros.
- The context text (percent, window and `(auto)`) is `warning` above 70% and `error` above 90%, compared with the unrounded percent. Exactly 70 or 90 does not cross. Everything else is `dim`. When the theme sets no such token, use the palette's `WarningFg`, `ErrorFg` and `MutedFg`.
- Round halves up, as JavaScript's `toFixed` and `Math.round` do: 1,250 tokens is `1.3k`. Go's `%.1f` prints `1.2k`.
- Leave out Core's `xp` marker and its temporary path-line hint; neither reaches native over RPC.

**Height.** One function returns the footer's lines, and both drawing and viewport height use it, so they cannot disagree. It returns two lines, or none when there is neither a model nor a workspace directory, as today.

**Tests.**

- Go, under `npm run test:native-tui`: both lines at 120, 100 and 60 columns; statuses in the right half with no extra row; colors at 70, 70.1, 90 and 90.1; the rounding case; refresh after `message_end`; `?` after `compaction_end`, then a number after the next `message_end`; a late response for another session ignored; triggers during a call producing exactly one more call; and viewport height with the two-line footer.
- Pi, in the coding-agent RPC tests: the `footer` object is present and the existing `get_session_stats` fields are unchanged.

---

## 3. Lockstep Side-by-Side State-Driver Harness (Design & Rollout)

Drive **BOTH real Pi Core and real `pi-native-tui` (backed by real `pi --mode rpc`)** against a single in-process **Deterministic Scripted `anthropic-messages` SSE Server (`127.0.0.1:0`)** with per-side URL prefixes (`/side/pi/*`, `/side/native/*`) and named stream barriers (`hold-thinking`, `hold-stream-text`, `hold-compact`, `hold-retry`) plus a filesystem bash gate and shared `harness-ext.mjs`.

- **27 lockstep steps across 3 parallel process pairs (~15–25s total):**
  - **Group A (Fresh live lifecycle):** welcome, `/` & `@` autocomplete, live streaming thinking, streaming markdown + `read` tool call, foreground `bash` + queued steer, `Ctrl+B` backgrounding, mid-compaction + steer, post-compaction footer refresh, `429` auto-retry, `400` fatal error.
  - **Group B (Resumed session + overlays):** resume with pre-hydration warnings, `Ctrl+O` expanded tools & diffs, scrolled-up indicator + `Ctrl+End`, extension dialogs (`select`, `confirm`, `input`, `editor`).
  - **Group C (All 10 menus + hotkeys):** `/resume` (`Ctrl+N`, `Tab`), `/model` (search), `/settings`, `/tree` (`Ctrl+U`), `/fork`, `/hotkeys`, `/scoped-models`, `/session`, `/history`, `/theme`.
- **3-layer automated diff:** Band segmentation (`transcript`, `pre-editor`, `editor`, `footer`) + cell-level text/ANSI/RGB diff (strict scoped allow-list, no global `palette-only` wildcard) + hard `#rrggbb` theme invariants + interactive side-by-side HTML/SVG report in `$YOLO_DURABLE_DIR/lockstep-parity/`.

### Implementation Slices
1. **Slice 1 (`item-lockstep-pty-and-vt-foundation`):** Shared `tools/storybook/pty-bridge.mjs` + upgraded `vt-screen.mjs` (SGR `inverse`, wide-char `w=2`, `#rrggbb`, `?2026h/l` sync tracking).
2. **Slice 2 (`item-lockstep-sse-server-and-fixtures`):** `tools/storybook/lockstep/{sse-server.mjs,harness-ext.mjs,fixtures.mjs}` + unit tests.
3. **Slice 3 (`item-lockstep-runner-and-diff-gate`):** `tools/storybook/lockstep/{scenarios.mjs,normalize-diff.mjs}`, `tools/storybook/lockstep-parity.mjs`, `tests/tools/lockstep-parity.test.mjs`, wired as `npm run storybook:lockstep`.
4. **Slice 4 (`item-native-tui-p0-event-and-state-parity`):** Fix all P0 wire-schema bugs, spinner/compaction/retry embedded indicators, `Esc`/`Ctrl+C`/`Ctrl+Enter`/`Ctrl+B`/queued-strip state-machine parity, and 2-line Core footer with live context telemetry ([H2 footer decisions](#h2-footer-decisions)). The mechanisms below are designer decisions (the owner may overturn either):
   - **`Esc` during compaction:** when `isCompacting`, send the existing `abort` command; do not add an `abort_compaction` command. Native's `/compact` handler must also stop holding the serial outbound queue until compaction ends, or the `abort` waits behind it; run the call off the queue, as `submitBashLocked` does for `bash`. The existing `compaction_end` handler then shows the cancelled notice. Test that `Esc` during a held `/compact` sends `abort` before the `compact` response arrives.
   - **Startup diagnostics:** append each `preAttachDiagnostics` entry to the scrollable transcript at its own level (`error`, `warning` or `info`), and keep it when a resumed transcript hydrates, as extension startup warnings already are. If `droppedDiagnostics` is above zero, add one warning giving the count. When no model is available at all, `pi --mode rpc` exits before attaching, so this path cannot show that message.
