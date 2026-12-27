---
title: Pi Core vs. Pi Native TUI — Exhaustive Component, State-Machine, and Lockstep Harness Audit
status: accepted
stage: DECIDED
date: 2026-12-24
reconciled: 2026-12-27
---

# Pi Core vs. Pi Native TUI — Exhaustive Audit & Lockstep Parity Harness

**Shipped Status (Reconciled 2026-12-27):** All P0 event/state-machine fixes (§1), H1–H8 and M1–M2 component parity items (§2), and Lockstep Harness slices (§3) are shipped and verified on `main`.

- **Blocking CI Parity Gate:** `npm run storybook:lockstep` is **29 / 29 PASS** with **zero `continue-on-error: true`** in `.github/workflows/native-tui-visual.yml` (hard blocking CI gate).
- **Mechanical Gate Integrity:** `tests/tools/parity-gate-integrity.test.mjs` prevents re-introducing `continue-on-error: true`, whitespace-stripping parity assertions, narrow workflow `paths:` filters, or unaudited `mode === "tui"` extension guards.
- **Shipped Visual & Interaction Parity:** Unsent queued steering/follow-up persistence across exit and resume (`unsent_queue`), 1-column left margin (`outputPad = 1`), Pi Core welcome header and `[Extensions]` block, auto scrollbar, inline pickers (`pickerStyle` default `inline`), inline extension dialogs (`select`, `confirm`, `input`, `editor`), and P0+P1 interaction parity (expanded-card click/hover, clickable scroll-to-end pill, `PgUp`/`PgDn` paging, click/drag guards).
- **Evergreen Forks (All 6):** `pi` v1.12.0, `pi-subagents` v0.91.0, `pi-background-tasks`, `pi-manage-todo-list` v0.4.0, `pi-session-search` v1.6.1, and `pi-automode`.

Time limits for stalled provider streams are settled separately, in [`provider-stream-stall-timeout.md`](./provider-stream-stall-timeout.md) (also shipped).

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

1. **H1 — Editor Borders & Embedded Status Indicators:** Embed working, compaction (`Compacting context...` / `Auto-compacting...` / `Context overflow detected, Auto-compacting...`), retry countdown, and branch-summary indicators cleanly in the top border (mutually exclusive, single spinner, live tick). Keep Native's double-line `═` + bottom-left/right `native` badges as the intentional Native identifier. Event sources, precedence, widths and the key label are settled in [H1 status indicator decisions](#h1-status-indicator-decisions).
2. **H2 — 2-Line Core Footer & Live Context Telemetry:** Match `footer.ts` (Line 1: `~`-shortened `pwd (branch) • sessionName` + extension statuses in the right half; Line 2: `↑in ↓out Rcache Wcache $cost CH% ctx%/window (auto) ↻compactions` with 70%/90% warning/error colors + `(provider) model • thinking → routed`). The data source, refresh rule and layout are settled in [H2 footer decisions](#h2-footer-decisions).
3. **H3 — Expanded Tool Cards:** Apply `ToolPendingBg` / `ToolSuccessBg` / `ToolErrorBg` full-width box fills, inline shell mode, and image content blocks.
4. **H4 — Diff Rendering:** Parse Pi's `+123`/`-123` line-numbered diffs using theme tokens (`toolDiffAdded`, `toolDiffRemoved`, `toolDiffContext`) + intra-line word-level `inverse` highlighting.
5. **H5 — User Messages:** Markdown rendering + large-paste and long-input folding (`ctrl+o to expand`).
6. **H6 — Direct `!` Bash Execution Block:** Top/bottom `─` borders colored `bashMode` (or `dim` for `!!`), animated spinner, expandable/collapsible output, Core `(cancelled)` / `(exit N)` formatting (omit `exit 0`).
7. **H7 — Compaction & Branch Summary Hydration:** Preserve summary text, token-reduction metadata, and expandable `info` (`·`) activity rows on resume instead of raw markers.
8. **H8 — Selectors, `/tree` & Extension Dialogs:** Inline `/tree` label editor, fold connectors (`⊞`/`⊟`), horizontal viewport scrolling, `1–9` direct select & descriptions & countdown timer in extension dialogs. The dialogs are settled in [H8 extension dialog decisions](#h8-extension-dialog-decisions).
9. **M1 — Routine Tool Transcript & Core-Parity vs. Collapse-Everything Toggle:** Support all 19 Core activity categories, `dim` timestamps/durations, hover highlight, and a `/settings` toggle between Core Parity default and Collapse-Everything mode. Specified in [the M1 section below](#m1-activity-rows-and-the-resting-view-setting).
10. **M2 — Message Endings, Hidden Thinking & Redacted Reasoning:** Say in the transcript when a response was truncated, aborted or failed; mark hidden thinking with `✦`; and give redacted reasoning its own row. Specified in [the M2 section below](#m2-message-endings-hidden-thinking-and-redacted-reasoning).

### H1 status indicator decisions

Shipped. These are designer decisions, which the owner may overturn. The references are Core's [`status-indicator.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/status-indicator.ts) for wording and [`custom-editor.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/custom-editor.ts) for the border. All the work is in native; Pi's RPC protocol does not change.

#### One status at a time

Native keeps one **operation status**: none, compaction, retry or branch summary. As in Core, a new one replaces the old one; there is no fixed ranking. When it is none, the border shows the working status under today's conditions: streaming, working visible, and no extension stopwatch on screen. The separate working row above the editor goes away, both where it is drawn and where `computeViewportHeightLocked` counts it.

| Event | Operation status afterwards |
| :--- | :--- |
| `compaction_start` | Compaction, with the event's `reason` |
| `compaction_end` | None |
| `auto_retry_start` | Retry countdown |
| `auto_retry_end` | None, if it was retry |
| `summarization_retry_scheduled` | Retry countdown. Also add `errorMessage` to the transcript as an error, as Core does |
| `summarization_retry_attempt_start`, `source: "compaction"` | Compaction, with the event's `reason` |
| `summarization_retry_attempt_start`, `source: "branchSummary"` | Branch summary |
| `summarization_retry_finished` | Compaction if one is still running, otherwise none |
| `turn_start` | None, so a retried turn shows `Working...` instead of `in 0s...` |
| Another session loads | None |

- **`isCompacting` stays separate.** It means "a compaction is running" and also controls the queued strip and `Ctrl+Enter`. It must stay true while a compaction's own retry countdown is showing. Loading another session clears it.
- **After a compaction in the middle of a run**, native goes back to `Working...` at once. Core leaves the border empty until the next turn.

#### Branch summary: what native can show

Native's `/tree` is read-only, so only an extension command that calls `navigateTree` with `summarize` can start a branch summary. Pi sends no event when one starts. The first event native can see is a retry, so the status appears from the first retry onward, and a summary that succeeds on its first attempt shows nothing.

- **Rejected: a new start event in Pi.** It would change the protocol for a case native users cannot start themselves.
- **Later:** when native's `/tree` gains navigation, that work sets this status when it sends the request and clears it when the response arrives.

#### Wording and cancel key

| Status | Text after the spinner |
| :--- | :--- |
| Working | The extension's working message, or `Working...`; line breaks become spaces |
| Compaction, `manual` | `Compacting context... (escape to cancel)` |
| Compaction, `threshold` | `Auto-compacting... (escape to cancel)` |
| Compaction, `overflow` | `Context overflow detected, Auto-compacting... (escape to cancel)` |
| Retry | `Retrying (2/3) in 4s... (escape to cancel)` |
| Branch summary | `Summarizing branch... (escape to cancel)` |

- **Key label:** `escape` stands for the keys bound to `app.interrupt` in native's loaded keybinding table. Write them as Core does: lowercase, several joined with `/`, and `escape` rather than the table's internal `esc`. The existing `label` helper prints `Esc`, so it does not fit here. If the action is unbound, leave out the whole parenthesis.
- **`Esc` must work whenever the hint shows.** The interrupt key sends `abort` for every operation status, including branch summary; Pi's `abort` already cancels all of them. When nothing is streaming, send it off the serial outbound queue. An extension command's `prompt` call holds that queue until the command finishes, so a queued `abort` would arrive too late.
- **Colors:** working and compaction use the border color. Retry uses `warning` for the spinner and branch summary uses `accent`, both with `muted` text.

#### Width

Measure display columns. `status` is the spinner, a space and the text.

1. If the terminal is at least `status + 5` columns wide, draw `══ status ═…`, as today.
2. Otherwise draw the spinner alone: up to three `═`, the spinner, then `═` to the edge. This also applies below 16 columns, where native shows nothing today.

Never shorten or wrap the text. Core shows the first wrapped line at these widths, but the request asks for the spinner only.

**Scrolled-up hint.** `↑ Scrolled up · Ctrl+End to jump to latest` is not a status, so it can share the border. Without this, moving `Working...` into the border would hide the hint during every response. With no status showing, it stays where it is today. With one showing, put the hint at the right, ending in ` ══`, and take the first of these that fits with at least one `═` between the two:

1. full status and hint
2. spinner and hint
3. status alone, by the two width rules above

Core makes the same trade for its own overflow label. The `Ctrl+End` text stays fixed because native does not let that key be remapped.

#### Animation

Use the existing 250 ms tick. It must start, and keep running, for the working status and for every operation status. Today `maybeStartActivityTickLocked` does not start it for working alone, so that spinner can sit still. The countdown is worked out from its end time at each draw, so the number drops once a second and stops at `0s`.

#### What done looks like

Go tests under `npm run test:native-tui` (which runs with `-race`) show that:

1. Each status, including all three compaction reasons, appears once in the border with no spinner row above the editor, and the viewport gains the row that was removed.
2. Every row of the event table holds, including compaction → retry countdown → compaction, with `isCompacting` true throughout.
3. From `agent_start` alone, ticks advance the working spinner. Ticks also advance each operation spinner, and the countdown falls by one after a second.
4. At exactly `status + 5` columns the full text shows; one column less shows only the spinner, as does a 10-column terminal.
5. While scrolled up, all three hint layouts appear at the widths that call for them.
6. A remapped `app.interrupt` changes the label, two keys are joined with `/`, and an unbound action drops the parenthesis.
7. `Esc` during a branch summary sends `abort` before the extension command's `prompt` response arrives.

`TestCompactionSpinnerShowsOnceInTopBorder` expects the old `Compacting...` wording and rejects `Compacting context...`, so the same change updates it. It also updates any native reference page that describes the working row, and any storybook output its check reports as stale.

### M1: activity rows and the resting view setting

Shipped. The operator request for this work fixes four things: the 19 categories, `dim` timestamps and durations, hover highlight, and a persisted toggle between Core's `summary` resting mode and `head-tail` (with unset defaulting to `summary` to match Core). The mechanisms below are designer decisions, and the owner may overturn any of them.

The **resting view** is the compact form an activity group returns to when nobody has opened it. Native has one today, the head-tail view: the first two rows, a `… N more` line, and the last two rows ([current behavior](../reference/native-tui-daily-driver/activity-and-mouse.md#three-mode-activity-presentation-and-pi-core-keybindings)).

#### The setting

Reuse Core's existing key, `activityView.restingMode` in `settings.json` ([Core's settings reference](../../forks/pi/packages/coding-agent/docs/settings.md)). Do not add a key.

| `restingMode` | Value shown in `/settings` | A group at rest |
| :--- | :--- | :--- |
| `"head-tail"`, or unset, or any other value | `head-tail (Core Parity)` | Today's head-tail view, unchanged |
| `"summary"` | `summary (Collapse-Everything)` | One count row, whatever the group's size |

> [!WARNING]
> "Core Parity" names the look of Core's head-tail view, not Core's default. With the key unset, Core rests in `summary` (`getActivityView` in [`settings-manager.ts`](../../forks/pi/packages/coding-agent/src/core/settings-manager.ts)) and native rests in `head-tail`. The request makes the summary the non-default choice, so following Core's unset default would leave the toggle with nothing to switch. Once the key is set to either valid value, both front ends agree.

- **Row:** label it `Activity view`, as Core does. Selecting it switches between the two values.
- **Read:** once at startup, from the agent directory's `settings.json`, like native's other local settings.
- **Write:** on every toggle, write the chosen value explicitly. Change only `restingMode` inside the `activityView` object; `headRows`, `tailRows` and unknown fields must survive. The current `writeSettingValue` replaces a whole top-level key, so it cannot be used as is.
- **Write failure:** keep the new view for this session and show the existing "Setting applied but not saved" notice. Treat an `activityView` that is not an object as a failure and leave the file untouched.
- **Out of scope:** reading `headRows` and `tailRows`. Native keeps 2 and 2.

#### The Collapse-Everything row

- **Content:** `FormatActivitySummary` with `collapse` false, which starts `· activity ·`, drawn in `muted`. Count the same cards as the `[collapse]` header, so opening a group never changes its counts. A group with no visible cards still draws nothing.
- **Running and failed tools:** neither opens a group. The row shows `running` with live elapsed time, and a failed tool counts as completed, as in Core. The error shows once the group is opened.
- **Shell count:** `powershell` counts as `shell` in this row and in the `[collapse]` header, as in Core. `toolKindForSummary` currently counts it as `other`.
- **Mouse:** clicking the row opens that group's list, as `… N more` does. Clicking `[collapse]` returns to the one-row view.
- **Keys:** wherever the four activity keybindings return to the head-tail view today, they return to the chosen resting view.
- **Unaffected:** user messages, assistant text, semantic transcript entries and direct `!` command blocks.

#### Toggling during a session

The change applies at once and keeps the scroll position. This follows `setActivityViewSettings` in Core's [`routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts):

- **Transcript at rest:** redraw every group in the new view and clear per-group and per-card click overrides.
- **Transcript in inspect or full mode:** stay in that mode and keep overrides. The new view appears when a group next returns to rest; a group already closed with `[collapse]` redraws now.

#### The 19 categories

This is the complete `omittedCategories` list from Core's [`routine-tool-transcript.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts), in display order. It applies to the `… N more` line.

| # | Names counted | Label (one / many) |
| ---: | :--- | :--- |
| 1 | `read` | read / reads |
| 2 | `write` | write / writes |
| 3 | `edit` | edit / edits |
| 4 | `shell`, `bash`, `powershell` | command / commands |
| 5 | `code`, `codemode` | script / scripts |
| 6 | `todo` | todo update / todo updates |
| 7 | `background`, `background_task`, `bg_wait` | task control / task controls |
| 8 | `memory`, and any name starting `memory_` | memory operation / memory operations |
| 9 | `agent`, `subagent` | agent call / agent calls |
| 10 | `thinking` | thought / thoughts |
| 11 | `taskResult`, `task` | result update / result updates |
| 12 | `backgroundWake` | wake-up / wake-ups |
| 13 | `watch` | watch update / watch updates |
| 14 | `observation` | observation / observations |
| 15 | `receipt` | receipt / receipts |
| 16 | `event` | event / events |
| 17 | `compaction` | compaction / compactions |
| 18 | `skill` | skill / skills |
| 19 | `source` | source / sources |

Match on the card's own name. Core labels most top-level extension tools `tool` and counts them as other items, so native may say `1 agent call` where Core says `1 other item`; that is intended. Leave out empty categories, and keep `N other item(s)` last for names not listed.

#### Dim cells

Match Core's [`activity-row.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/activity-row.ts). In each activity row, the start clock, elapsed time, token count and end clock use the theme's `dim` token instead of `muted`. If the theme does not set `dim`, use the built-in color in the palette slot that `dim` already fills (`fgAccentSettled`). The category stays `accent` and the description stays `text`. The summary row, the `[collapse]` header and the `… N more` line stay entirely `muted`, clocks included, as in Core.

#### Hover highlight

- **Look:** the theme's `selectedBg` behind the full row width. Text, foreground colors and layout do not change. Without a theme, use native's existing defaults, `#1C2430` on dark and `#DDF4FF` on light.
- **Formatter:** the row formatters in `activity_row.go` accept a `hovered` argument and ignore it today. Make them paint this background.
- **Live app:** `App.View` stays the only painter of live hover. Rows are stored with `hovered` false, so a highlight is never saved into the transcript or painted twice.
- **Full width on every row:** `highlightLineHover` restores its background after `\x1b[0m` but not after `\x1b[m`, the reset that ends lines styled with Lip Gloss (the Go styling library native uses). Handle both, or the padding after the `muted` rows stays unhighlighted.
- **Which rows:** the ones highlighted today, plus the new summary row. Core highlights a whole head-tail block when rows are hidden, because that block is a single click target. Native's rows are separate click targets, so native highlights only the row a click would act on.

#### What done looks like

Go tests under `npm run test:native-tui` (which runs with `-race`) show that:

1. Each of the 19 categories, every alias and a `memory_` name gets the right singular and plural label, in order, with unknown names counted last.
2. The four `dim` cells use the theme's `dim` color, and the `muted` rows do not.
3. A hovered row keeps its text and has `selectedBg` across its full width, including the summary, `[collapse]` and `… N more` rows.
4. An unset key gives head-tail. Toggling redraws groups at rest in both directions, and a restart keeps the choice.
5. Saving preserves `headRows`, `tailRows` and unrelated settings. A file that cannot be updated safely is left untouched, with the notice shown.
6. In Collapse-Everything, one-card, running and failed groups each take one row; clicking opens the group and `[collapse]` closes it.

The same change updates the [activity reference](../reference/native-tui-daily-driver/activity-and-mouse.md) and any storybook output its check reports as stale.

### M2: message endings, hidden thinking and redacted reasoning

Shipped. The operator request for this work asks for three things: a line in the transcript when a response is cut short, hidden-thinking handling (settled below to omit standalone placeholder rows while keeping summary counts), and rows for redacted reasoning. The rules below are designer decisions, and the owner may overturn any of them.

Three terms, as used here:

- A **trailer** is the line under an assistant message that says why it ended early.
- **Hidden thinking** is the state set by `Ctrl+T`, or by `Hide Thinking` in `/settings`.
- **Redacted reasoning** is a thinking block whose text the provider withheld. Pi sends it with `redacted: true`, and its text is either empty or a placeholder.

The wording comes from Core's [`assistant-message.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/assistant-message.ts). The error formatter is in another file, `formatCompactProviderError` in [`interactive-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts).

#### Data from Pi

`message_end` and `get_messages` both carry the whole message, so Pi needs no change. Go drops three fields today and must decode them: `stopReason` and `errorMessage` on the message, and `redacted` on a content block.

#### Trailers

| `stopReason` | Trailer text |
| :--- | :--- |
| `length` | `Response was truncated before completion.` |
| `aborted` | `errorMessage`, or `Operation aborted` when it is empty or exactly `Request was aborted` |
| `error` | `Error: ` and the compact form of `errorMessage`, or `Error: Unknown error` when it is empty |

Every other `stopReason` draws no trailer.

- **Look:** a blank line, then the text in the theme's `error` color, wrapped to the terminal width. Strip escape sequences and control characters, but keep line breaks.
- **Place:** after the message's text and before its tool rows. A message with no text still gets its trailer.
- **Redraw:** a trailer wraps and recolors again when the terminal width or theme changes, as assistant text does. Lines written by `appendTranscriptNoticeLocked` do not, so that function cannot be used as is.
- **Resume:** loading a session draws the same trailers from the saved messages. Core shows the uncompacted error there; native compacts it in both cases, so resuming never changes the text.

**Compact form.** Port `formatCompactProviderError` to Go with the same results, including the cases in [its tests](../../forks/pi/packages/coding-agent/test/interactive-mode-retry-noise.test.ts). It turns a JSON provider error into one line: status, message, then provider details in parentheses. For example, `{"error":{"message":"Overloaded","code":529}}` becomes `529 Overloaded`. Text without a recognizable JSON error is returned unchanged. Add no length limit.

**Automatic retries.** Between `auto_retry_start` and `auto_retry_end`, a message that ends in `error` draws no trailer, as in Core. The first failure arrives before `auto_retry_start`, so it does draw one. When retries run out, the existing `Retry failed: …` notice is the only line that reports the last failure, so it uses the compact form too. `aborted` and `length` always draw their trailer.

#### Hidden thinking (Owner-settled invariant)

Everything other than messages to/from the user stays collapsed inside the activity rows. When `Hide Thinking` is enabled (`!showThinking`), non-redacted thinking rows are **omitted** (`return nil`) rather than emitting a standalone `✦ Thinking...` placeholder row. Hidden thoughts remain accounted for in the activity summary counts (`… N more · M thoughts`), and `B08-hide-thinking-collapsed` in `tools/storybook/lockstep/scenarios.mjs` guards against any phantom `✦ Thinking...` row reappearing.

#### Redacted reasoning

A redacted block draws a normal `thinking` activity row with the description `Reasoning redacted`.

- **Empty text:** the row appears even when the block has no text.
- **Several in a row:** consecutive redacted blocks in one message share one row, from the first block's start to the last one's end.
- **Hidden thinking:** the row stays as it is, because it reveals no reasoning.
- **Opening it:** there is nothing to show, so an opened row adds no body and never prints the provider's placeholder.
- **While streaming:** the stream does not mark a block as redacted, so it looks like ordinary thinking until `message_end`, then changes. Match blocks to rows by the stream's `contentIndex`, not by their text.

#### Out of scope

- Core's `Model ended without a reply` warning.
- Core's `Aborted after N retry attempts` wording, which depends on state that is not in the message.
- Marking unfinished tool rows as failed when a message is aborted.
- Generated thinking summaries and custom hidden-thinking labels.

#### What done looks like

Go tests under `npm run test:native-tui` (which runs with `-race`) show that:

1. Each of the three endings draws its exact text, both live and after a resume, and `stop` and `toolUse` draw none.
2. The compact form matches Core's test cases, and escape sequences in an error never reach the terminal.
3. A trailer wraps again after a width change.
4. An `error` during a retry draws no trailer, and the final `Retry failed` notice is compact.
5. Hiding thinking by either control shows `✦ Thinking...` and none of the reasoning, in the head-tail, inspect and full views. One click opens the block. In Collapse-Everything the group keeps its one count row, even when it holds only hidden thinking.
6. A redacted block draws `Reasoning redacted` with empty text and with placeholder text, consecutive blocks draw one row, and the row is there whether or not thinking is hidden.

`TestCtrlTTogglesThinkingVisibility` keeps its check that hidden reasoning stays off the screen, and gains one for the marker. Its first event has no `assistantMessageEvent`, the only field native reads there, so the secret text never enters the transcript and the check cannot fail. Send `thinking_start` and `thinking_delta` events instead.

The same change updates the `Ctrl+T` description in the [workflows reference](../reference/native-tui-daily-driver/daily-driver-workflows.md), which says hidden thinking cards are filtered out, and any storybook output its check reports as stale.

### H2 footer decisions

Shipped. These are designer decisions, which the owner may overturn. "Core" is Pi's own interactive TUI, and [`footer.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/footer.ts) in it is the reference for every string, width and color below. It is not [`extensions/footer.ts`](../../extensions/footer.ts), the matt-pi status bar, which has its own layout and thresholds.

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

### H8 extension dialog decisions

Shipped (including inline placement matching Pi Core). The work item names four behaviors for the dialogs an extension opens with `ctx.ui.select`, `confirm`, `input` and `editor`: `1–9` direct select, item description lines, a countdown that dismisses the dialog, and a multi-line editor that can hand off to `$EDITOR`. The mechanisms below are designer decisions, and the owner may overturn any of them.

"Core" is Pi's own interactive TUI. Its [`extension-selector.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/extension-selector.ts), [`extension-input.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/extension-input.ts) and [`extension-editor.ts`](../../forks/pi/packages/coding-agent/src/modes/interactive/components/extension-editor.ts) are the reference.

**No Pi change.** Everything below uses fields that Pi already sends over RPC, so the work is native Go code only: nothing under `forks/pi` changes, and there is no fork delivery.

#### Description lines

Core has no separate description for each option. `ctx.ui.select` takes plain strings, and the `description` that Core's selector accepts is one block of text under the title, which no extension can set. An extension can describe a choice by putting more lines in the option string, or describe the whole dialog by putting more lines in the title. Core wraps both and keeps their line breaks. Native replaces the line breaks with spaces and cuts the text at the box width, so the description is lost. Where the work item says "item description lines", it means these extra lines.

- **Option:** draw every line of the option string. Wrap long lines, and indent the lines after the first to align with the option's text.
- **Title and `confirm` message:** keep line breaks and wrap in the same way, in all four dialogs.
- **Answer:** send back the whole option string, unchanged, including its extra lines.

**Rejected:** adding a description field to `select()` and to the RPC request. The current API gives extensions no way to supply one, Core would not show it, and it would add a fork change for something option strings can already do.

#### Select

- **Rows:** `1) label`, with `→ ` and the theme's `accent` color on the selected row, as in Core.
- **Digits:** `1` to `9` answers at once with that option, with no `Enter`. A digit beyond the last option does nothing. Options from the tenth on show their number but need the arrow keys.
- **Long lists:** show at most ten options around the selected one, with `(selected/total)` below when some are hidden. When descriptions make ten too tall for the terminal, show fewer. The selected option must stay visible.
- **Hint line:** `↑↓ navigate  1-9 select  enter select  esc cancel`.
- **`confirm`:** keep native's `y`, `n` and `Enter` prompt. Core draws `confirm` as a numbered Yes/No list, but the work item asks for digits only in select dialogs.

#### Countdown

When a dialog's timeout ends, Pi settles it with the default answer and sends native nothing. Native must therefore remove the dialog itself.

- **Which dialogs:** `select`, `confirm` and `input` with a `timeout` above zero (milliseconds). `editor` has no timeout in Pi.
- **Clock:** store one deadline when the dialog is added, and compute the time left from it. Do not count ticks.
- **Display:** add ` (Ns)` to the end of the title, with seconds rounded up. It must update while the agent is idle.
- **Expiry:** remove the dialog and send the same cancelled response as `Esc`. Pi ignores a response to a dialog it has already settled. If native's timer fires first, the cancelled response gives the same answer as Pi's default.
- **Stacked dialogs:** a covered dialog keeps counting, as in Core. Remove the expired dialog by its request id, not by its position. The dialog on top and its typed text must not change.
- **Stopping:** the timer stops when no open dialog has a deadline. Answering a dialog must not send a second response later.

#### Editor

Give each `editor` dialog its own instance of native's prompt editor, filled from `prefill`, without prompt history or autocomplete. `input` stays a single-line field.

| Key | Action |
| :--- | :--- |
| `Enter` | Send the text as it is; empty text is a valid answer |
| `Shift+Enter`, `Ctrl+J` | New line |
| `Esc`, `Ctrl+C` | Cancel |
| The `app.editor.external` binding (`Ctrl+G` by default) | Open the external editor |

- **More than five lines:** the prompt editor's five-row height also limits its content, because its text widget ignores a typed new line once the text has five lines. The dialog may show five rows and scroll, but it must accept more lines. The same limit in the main prompt is outside this work.
- **Paste:** pasted text goes into the `editor` dialog when it is on top, with line breaks kept. Native drops it today.
- **Cursor:** show the terminal cursor at the edit position inside the dialog.
- **Hint line:** submit, newline, cancel and external editor, with the configured key for the last.

The external editor uses native's existing handoff, including its command order: `$VISUAL`, `$EDITOR`, then `vi`.

- **Result:** tag the handoff with the dialog's request id. The result goes to that dialog and never to the main prompt. If the dialog is gone, discard the result and delete the temporary file.
- **Return:** a successful edit replaces the dialog's text and leaves the dialog open, so the user still submits it.
- **Failure:** keep the text and show the reason inside the dialog in the theme's `warning` color, until the next successful edit.

#### Known limit

When an extension cancels its own dialog through an `AbortSignal`, Pi sends native nothing, so the dialog stays until the user answers it and Pi ignores the answer. Fixing that needs a new RPC message from Pi and is not part of this work.

#### What the dialog tests show

Go tests under `npm run test:native-tui` (which runs with `-race`) show that:

1. A digit answers a `select` with the right option, and an out-of-range digit does nothing.
2. A two-line option and a two-line title show both lines, and the answer contains the whole option string.
3. In a list of more than ten options with descriptions, the selected option stays visible in a short terminal.
4. The seconds count down in the title for `select`, `confirm` and `input`. Expiry removes the dialog and sends one cancelled response, and an answered dialog sends nothing more.
5. When a covered dialog expires, the dialog above it keeps its state.
6. An `editor` dialog accepts typed new lines past the fifth, a prefill longer than five lines and a multi-line paste, and `Enter` sends the full text.
7. An external edit updates the dialog and leaves the main prompt unchanged. A failed edit keeps the text and shows the reason. A result for a closed dialog is discarded.

The same change documents these dialogs in the [daily-driver workflows reference](../reference/native-tui-daily-driver/daily-driver-workflows.md) and updates any storybook output its check reports as stale.

---

## 3. Lockstep Side-by-Side State-Driver Harness (Design & Rollout)

Drive **BOTH real Pi Core and real `pi-native-tui` (backed by real `pi --mode rpc`)** against a single in-process **Deterministic Scripted `anthropic-messages` SSE Server (`127.0.0.1:0`)** with per-side URL prefixes (`/side/pi/*`, `/side/native/*`) and named stream barriers (`hold-thinking`, `hold-stream-text`, `hold-compact`, `hold-retry`) plus a filesystem bash gate and shared `harness-ext.mjs`.

- **29 lockstep scenarios across 3 parallel process pairs (~15–25s total; 29 / 29 PASS as a hard blocking CI gate in `.github/workflows/native-tui-visual.yml` with zero `continue-on-error: true`, enforced by `tests/tools/parity-gate-integrity.test.mjs`):**
  - **Group A (`A01`–`A10`, fresh live lifecycle):** welcome, `/` & `@` autocomplete, live streaming thinking, streaming markdown + `read` tool call, foreground `bash` + queued steer, `Ctrl+B` backgrounding, mid-compaction + steer, post-compaction footer refresh, `429` auto-retry, `400` fatal error.
  - **Group B (`B01`–`B09`, resumed session, product extensions & inline dialogs):** resume with pre-hydration warnings, `Ctrl+O` expanded tools & diffs, scrolled-up indicator + `Ctrl+End`, hidden thinking collapsed (`B08`), product extensions working (`B09`), and live inline extension dialogs (`select`, `confirm`, `input`, `editor` in `B04`–`B07`).
  - **Group C (`C01`–`C10`, all 10 inline menus + hotkeys):** `/resume` (`Ctrl+N`, `Tab`), `/model` (search), `/settings`, `/tree` (`Ctrl+U`), `/fork`, `/hotkeys`, `/scoped-models`, `/session`, `/history`, theme picker via `/settings` → `theme` → `Enter`.
    - **C10 theme picker path (designer decision; owner may overturn):** Core has no `/theme` slash command; its theme picker (`ThemeSubmenu` in `settings-selector.ts`) opens from `/settings`, whose `SettingsList` (`enableSearch: true`) ranks the exact `Theme` row first when filtering `theme`. Native already has a matching `Theme` row in `/settings` (`buildSettingsPickerItems` in `picker.go`) that opens the same `pickerTheme` (`Select Theme`) overlay as native's `/theme` shortcut (`app.go`). C10 therefore drives both sides with the same keystrokes: `/settings`, wait for the settings list, type `theme`, settle, press `Enter`, and wait for the opened theme picker (`Select a theme|Select Theme`). Native keeps `/theme` as its quick command (covered by `menu-parity.mjs`). Rejected: per-side scenario steps (breaks the shared-keystroke lockstep invariant when a shared path already exists in both products) and adding `/theme` to Core (modifies `forks/pi` for a native-extra convenience command).
- **3-layer automated diff:** Band segmentation (`transcript`, `pre-editor`, `editor`, `footer`) + cell-level text/ANSI/RGB diff (strict scoped allow-list, no global `palette-only` wildcard) + hard `#rrggbb` theme invariants + interactive side-by-side HTML/SVG report in `$YOLO_DURABLE_DIR/lockstep-parity/`.
  - **Narrowed lockstep allow-list `match` contract (designer decision; owner may overturn):** Matching only on `(scenario, band, kind)` cannot separate settled differences from defects or unsettled differences inside the same bucket — especially in overlay scenarios such as `C02-model-menu`, where hiding an editor rule puts the whole screen into `band: "transcript"` alongside picker borders, which are a defect until native draws its pickers inline ([`OQ-SB1`](./owner-decisions.md#decision-ledger)). Extend `tools/storybook/lockstep/normalize-diff.mjs` (`validateAllowList`, `applyAllowList`, `gateScenario`) and `tools/storybook/lockstep-parity.mjs` (`runOne` passing the capture `state` name to `gateScenario`) so every rule in `tools/storybook/lockstep/accepted-diffs.json` keeps `id`, `scenarios`, `band`, `kind`, `reason`, `owner`, and `decision` and supports a strict `match` object whose keys are limited to:
    - `states`: non-empty list of capture state names (e.g. `["final"]`, `["compaction-held"]`; no `*`); defaults to matching all states when omitted;
    - `rows`: inclusive 0-based `[minRow, maxRow]` integer pair (`0 <= minRow <= maxRow`);
    - `cols`: inclusive 0-based `[minCol, maxCol]` integer pair (`0 <= minCol <= maxCol`; cell diffs only);
    - `piChars` / `nativeChars`: non-empty lists of non-empty character strings matched against `diff.pi.ch` / `diff.native.ch` (cell diffs only);
    - `piRow` / `nativeRow`: non-empty regex strings matched against Pi Core's or Native's masked plain-text row at `diff.row` from `maskFrame` (cell diffs only; must compile with `new RegExp` and must not be a catch-all pattern that matches both an arbitrary sentinel string and a blank row).
    All specified predicates in `match` are ANDed; `validateAllowList` rejects unknown `match` keys, an empty `match: {}`, and cell-only keys (`cols`, `piChars`, `nativeChars`, `piRow`, `nativeRow`) on `kind: "layout"`. Every `kind: "glyph"` rule (in any band) and every cell-diff rule (`glyph`, `column`, `fg`, `bg`, `attr`) in `band: "transcript"` must provide `match` with at least one cell, position, or row-text predicate (`rows`, `cols`, `piChars`, `nativeChars`, `piRow`, or `nativeRow`; `states` alone is not enough). Rejected: keeping band+kind-only rules (forces either over-broad exceptions that mask picker borders and regressions, or zero settled rules in overlay scenarios) and adding a picker-border exception, which the owner's ruling on [`OQ-SB1`](./owner-decisions.md#decision-ledger) excludes.
- **The first full run also repairs `storybook:check` (designer decision; owner may overturn):** `npm run storybook:check` must pass before the lockstep baseline lands, and a failure that already exists on trunk is repaired in the same task when its cause is in the storybook tools or native code. Storybook parity gates send keys and take snapshots only after the expected text is on screen, with a time limit; a fixed delay alone is not enough. `tools/storybook/lifecycle-parity.mjs` still relies on fixed delays, while `menu-parity.mjs` and the lockstep runner already wait for the footer. Both sides of a gate must also run the same Pi CLI. Rejected: dropping `storybook:check` from the task's gates (the task may change native code that this check covers), accepting the failures as already present (a later regression would look the same), and longer fixed delays (startup time varies too much between runs).

### Implementation Slices
1. **Slice 1 (`item-lockstep-pty-and-vt-foundation`, shipped):** Shared `tools/storybook/pty-bridge.mjs` + upgraded `vt-screen.mjs` (SGR `inverse`, wide-char `w=2`, `#rrggbb`, `?2026h/l` sync tracking).
2. **Slice 2 (`item-lockstep-sse-server-and-fixtures`, shipped):** `tools/storybook/lockstep/{sse-server.mjs,harness-ext.mjs,fixtures.mjs}` + unit tests.
3. **Slice 3 (`item-lockstep-runner-and-diff-gate`, shipped):** `tools/storybook/lockstep/{scenarios.mjs,normalize-diff.mjs}`, `tools/storybook/lockstep-parity.mjs`, `tests/tools/lockstep-parity.test.mjs`, wired as `npm run storybook:lockstep` (29 / 29 PASS, blocking in CI) and guarded by `tests/tools/parity-gate-integrity.test.mjs`.
4. **Slice 4 (`item-native-tui-p0-event-and-state-parity`, shipped):** Fix all P0 wire-schema bugs, spinner/compaction/retry embedded indicators ([H1 status indicator decisions](#h1-status-indicator-decisions)), `Esc`/`Ctrl+C`/`Ctrl+Enter`/`Ctrl+B`/queued-strip state-machine parity (plus `unsent_queue` persistence across exit and resume), and 2-line Core footer with live context telemetry ([H2 footer decisions](#h2-footer-decisions)). The mechanisms below are designer decisions (the owner may overturn either):
   - **`Esc` during compaction:** when `isCompacting`, send the existing `abort` command; do not add an `abort_compaction` command. Native's `/compact` handler must also stop holding the serial outbound queue until compaction ends, or the `abort` waits behind it; run the call off the queue, as `submitBashLocked` does for `bash`. The existing `compaction_end` handler then shows the cancelled notice. Test that `Esc` during a held `/compact` sends `abort` before the `compact` response arrives.
   - **Startup diagnostics:** append each `preAttachDiagnostics` entry to the scrollable transcript at its own level (`error`, `warning` or `info`), and keep it when a resumed transcript hydrates, as extension startup warnings already are. If `droppedDiagnostics` is above zero, add one warning giving the count. When no model is available at all, `pi --mode rpc` exits before attaching, so this path cannot show that message.
