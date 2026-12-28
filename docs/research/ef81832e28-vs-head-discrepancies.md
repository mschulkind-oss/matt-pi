---
title: Visual-Surface Discrepancy Audit — ef81832e28 vs HEAD
status: current
audited: 2026-12-27
baseline_commit: ef81832e2849b75bf1828bb13de1f8fc8f91bb87
head_commit: f1a18c4974fc830c193a023549bddcabbb6a6667
related:
  - docs/research/pre-native-tui-visual-history.md
  - docs/reference/status-bar.md
---

# Visual-Surface Discrepancy Audit: `ef81832e28` (2026-12-15) vs `HEAD` (`f1a18c4974`)

Complete visual-rendering audit comparing the golden pre-`pi-native-tui` baseline **`ef81832e28`** (2026-12-15) against **`HEAD`** (`f1a18c4974`, 2026-12-27) across `extensions/`, `forks/pi/` (`coding-agent` & `tui`), `forks/pi-subagents/`, `forks/pi-background-tasks/`, `forks/pi-manage-todo-list/`, `forks/pi-automode/`, `forks/pi-session-search/`, `tools/storybook/`, and `tests/tools/`.

> **Key takeaway:** Zero P0 regressions remain, and the two highest-visibility historical regressions (`Background work` 13-point fixed-column roster and `Resumed at ...` dim divider) are restored/improved. However, **6 P1** and **6 P2** unintended visual/behavioral regressions remain unrecovered in `HEAD`, largely from three refactors: `f84d9765ef` (`pi-subagents` clean-room rebuild), `ffe0cb5a70` (`response-metrics` extraction), `9649b87d6b` (`footer.ts` semantic consolidation), and the semantic migrations in `pi-background-tasks` / `custom-message.ts`.

---

## 1. Visual-Rendering File Inventory (`ef81832e28..HEAD`)

| Area | Changed Visual Files | Unchanged Core Visual Files |
| :--- | :--- | :--- |
| **`extensions/`** | `footer.ts` (rewritten), `session-lifecycle.ts`, `queued-message-watch.ts`, `working-stopwatch.ts`, `quota-resume.ts`, `turn-bell.ts`, `or-route.ts`, `pi-inspector.ts`; **Added:** `response-metrics.ts`, `session-recap/index.ts`, `idle-compaction.ts`, `model-fallback.ts`, `api-performance.ts`, `runtime-inspect.ts` | `todo-cleanup.ts` |
| **`forks/pi/.../modes/interactive/`** | `components/activity-row.ts`, `assistant-message.ts`, `compaction-summary-message.ts`, `custom-editor.ts`, `custom-entry.ts`, `custom-message.ts`, `extension-editor.ts`, `footer.ts`, `mermaid.ts`, `oauth-selector.ts`, `response-waiting.ts`, `routine-tool-transcript.ts`, `settings-selector.ts`, `stray-output-notice.ts`, `thinking-selector.ts`, `tool-execution.ts`, `external-editor.ts`, `interactive-mode.ts`, `theme/theme-controller.ts`; **Added:** `assistant-block-folders.ts`, `compacted-history-notice.ts`, `semantic-surface.ts`; **Deleted:** `workflow-source.ts` | `user-message.ts`, `welcome.ts`, `compact-transcript.ts`, `activity-summary.ts`, `bash-execution.ts`, `branch-summary-message.ts`, `skill-invocation-message.ts` |
| **`forks/pi/packages/tui/src/`** | `components/box.ts`, `editor.ts`, `loader.ts`, `markdown.ts`, `mouse-region.ts`, `scroll-view.ts`, `spacer.ts`, `text.ts`, `truncated-text.ts`, `tui.ts`, `tui-alt-screen.ts`, `layout.ts`; **Added:** `scroll-drift.ts` | — |
| **`forks/pi-subagents/`** | `src/tui/fleet-status.ts`, `fleet.ts`, `render.ts`, `subagent-messages.ts`; **Moved/Updated in `src/matt-pi/`:** `fleet/fleet-clock.ts` (R100), `fleet/lower-panel-navigation.ts` (R100), `fleet/fleet-roster.ts`, `fleet/model-names.ts`, `fleet/semantic-surface.ts`, `progress-clocks/progress-clocks.ts`, `transcript/activity.ts`; **Deleted in `f84d9765ef`:** `src/extension/workflow-source-folder.ts` | — |
| **`forks/pi-background-tasks/`** | `index.ts`, `tui.ts`; **Moved/Added:** `matt-pi/lower-panel-navigation.ts` (R100), `matt-pi/activity.ts`, `matt-pi/watchers.ts`, `matt-pi/line-watcher.ts` | — |
| **`forks/pi-manage-todo-list/`** | `src/index.ts`, `src/ui/todo-widget.ts`; **Added:** `src/matt-pi/activity.ts` | — |
| **`forks/pi-automode/` & `pi-session-search/`** | `auto-mode/matt-pi/manual.ts`, `matt-pi/donor-ui.ts`, `extension.ts`; `pi-session-search/src/index.ts` (`forks/pi-extensions/` retired in `fe044e29bd`; `session-recap` moved to `extensions/session-recap/`) | — |

---

## 2. Classification Summary Table

### Bucket A — Restored (matches `ef81832e28` again)

| Surface | Files | Verification |
| :--- | :--- | :--- |
| **`Background work` 13-point fixed-column roster** | `forks/pi-subagents/src/tui/fleet-status.ts`, `src/matt-pi/fleet/{fleet-roster,fleet-clock,lower-panel-navigation}.ts` | Restored in `3a41950cc7`, `8fdd27c5fc`, `91939862e6`, `f1a18c4974`: `DEFAULT_FLEET_VIEW_MAX_ROWS = 20`, shared 1 Hz `subscribeFleetPulse`, `registerLowerPanel`, running-first sort, combined `↑ N more · ↓ M more` overflow row, `fleetRosterLine` fixed columns + `[prompt redacted]` filtering. Verified live in `tests/tools/subagent-roster-pty.test.mjs` (`uiCapabilities.components: true` uses live component factory at real `viewport.columns`). |
| **Subagent Fleet overlay (`/fleet`)** | `forks/pi-subagents/src/tui/fleet.ts` | Migrated to semantic dialog (`b0e8b9d41d`), close/overlay fixed in `47d33c2838`; preserves full action set (`refresh`, `steer`, `stop`, `toggle-tools`, `prompt-audit` 1/2/3/g/c, `inspect`, `close`). |
| **Manual approval donor UI in RPC** | `forks/pi-automode/extensions/auto-mode/matt-pi/{manual,donor-ui}.ts` | Checks `uiCapabilities.overlays` so donor approval overlay works in both Pi Core and `pi-native-tui`. |
| **Core transcript components** | `user-message.ts`, `welcome.ts`, `compact-transcript.ts`, `activity-summary.ts`, `bash-execution.ts`, `branch-summary-message.ts`, `skill-invocation-message.ts` | Zero diff between `ef81832e28` and `HEAD`. |

### Bucket B — Intentional Improvements over `ef81832e28`

| Surface | Files / Commits | Improvement |
| :--- | :--- | :--- |
| **Live `compaction` activity row** | `compaction-summary-message.ts`, `routine-tool-transcript.ts`, `interactive-mode.ts` (`9b6572e846`, `96cbfd5fa2`) | Live animated running compaction row with spinner + elapsed clock, mid-compaction steering sequence, and recorded `startedAt`/`durationMs`. |
| **Dim `─── Started/Resumed/Forked at ... ───` divider** | `extensions/session-lifecycle.ts:215-229` (`75589253a9`) | Explicitly styled with `theme.fg("dim", ...)` (and matched in `transcript_blocks.go`), immune to `CompactTranscriptComponent` bypasses. |
| **Live animated spinners on running tools + `Ctrl+B` hint + blocker on Steering** | `activity-row.ts`, `tool-execution.ts`, `queued-message-watch.ts` (`912adbf8a4`, `6c7c22de01`, `1b10ec063c`) | Braille spinner (`runningSpinnerFrame()`) + warning tone on active rows, delayed 5s `↳ Ctrl+B to background` hint on running bash, blocker named directly on Steering row (removing redundant aboveEditor widget). |
| **Native TUI `waiting on model` row & multi-line paste auto-expansion** | `yolo-packs/pi-native-tui/` (`75589253a9`, `d3791232a4`) | Live `waiting on model` row in `pi-native-tui` and CR/CRLF bracketed paste auto-expansion. |
| **Purpose-built calm `status-bar` architecture** | `extensions/footer.ts`, `docs/reference/status-bar.md` (`e3fdce9347`, `9bddac42f8`) | Zero-sync-I/O async git poller (`--no-optional-locks`), adaptive 1–2 row layout (`WIDE_THRESHOLD_COLS = 140`), raw token counts alongside `%` (`24k/200k (12%)`), `statusBar` config namespace. *(See regressions R3 and R7 below for unintended breakage introduced during `9649b87d6b` and unreplaced telemetry.)* |
| **Scroll stability, perf, links, & external editor** | `routine-tool-transcript.ts`, `markdown.ts`, `loader.ts`, `external-editor.ts`, `settings-selector.ts` | Pinned history window while scrolled up, SSH/tmux 160ms loader pacing, `showLinkUrls`/`resolveLink` markdown links, fullscreen scrollback dump for external editor, `session-recap` standalone extension, `SubagentMessageBlock` background-box cleanup (`65bc61f5d7`). |

### Bucket C — Unintended Regressions / Unrecovered Drift from `ef81832e28`

| ID | Sev | Surface | File & Lines (`HEAD`) | Root Commit | Summary |
| :--- | :---: | :--- | :--- | :--- | :--- |
| **R1** | **P1** | Folded custom messages vanish in `list` & `resting` views | `forks/pi/packages/coding-agent/src/modes/interactive/components/custom-message.ts:171-184` | opt-out folding refactor | `routineActivity()` folds unannotated custom messages (`observation`), but `getActivityItems()` returns `[]` unless `disposition?.disposition === "activity"` — silently dropping errored/signalled/omitted `background-task-completion`, `background-task-line`, and third-party custom messages to 0 rows. |
| **R2** | **P1** | ```` ```js workflow ```` assistant block folding broken | `forks/pi-subagents/src/extension/index.ts` (missing `workflow-source-folder.ts`); `forks/pi/.../assistant-block-folders.ts` | `f84d9765ef` | `8cac0e82df` moved `workflow-source.ts` into `pi-subagents/src/extension/workflow-source-folder.ts`; `f84d9765ef` deleted it. `registerAssistantBlockFolder` now has **0 callers** repo-wide, dumping raw JS workflow scripts into chat. |
| **R3** | **P1** | `footer.ts` drops early `session_start` pills, colors `pi-automode` red, drops `getTransientHint()` & `onBranchChange()` | `extensions/footer.ts:323-328, 613-620, 754-768, 802-824` | `9649b87d6b`, `e3fdce9347` | (a) Clears `statusPills` and monkey-patches `ctx.ui.setStatus` inside `session_start`, missing earlier-loaded extensions (`pi-automode`, `quota-resume`). (b) `priorityKeys` forces `pi-automode` to `priority: "alert"` → `tone: "error"` (red). (c) Replaces `FooterComponent` without reading `footerData.getTransientHint()` (e.g. `Ctrl+O` hint swallowed). (d) No `onBranchChange()` watcher and no git re-poll on `session_switch`. |
| **R4** | **P1** | `subagent-messages.ts` lost live 1-row attention cards & full-text completion expansion | `forks/pi-subagents/src/tui/subagent-messages.ts:148-286` | `f84d9765ef` | Clean-room rebuild wiped `controlAttentionLine`, `CONTROL_REASON_PHRASE`, `liveOpenToolCard`, `fitAttentionLine` (even after `65bc61f5d7` preserved them) and `retainedParentText`/`completionView` (full parent context on expanded `subagent-notify`). |
| **R5** | **P1** | `pi-background-tasks` belowEditor widget lost focus highlight, spinner, click action, & has stale closure | `forks/pi-background-tasks/index.ts:1062-1116`, `forks/pi-background-tasks/tui.ts:917-951` | semantic migration | `buildTaskStatusSemanticNode(tasks, watcherHealth)` ignores `panelSelected` (no `>` marker or muted/accent focus toggle), drops spinner glyph & `· Enter inspect`, emits no `"inspect"` action (leaving `onSemanticAction` dead), and `registerLowerPanel.available()` closes over the initial `tasks`/`watcherHealth` snapshot instead of calling `manager.list()`. |
| **R6** | **P1** | Response-metrics extraction dropped 4 visible transcript surfaces | `forks/pi/.../interactive-mode.ts:747,973,4343`, `assistant-message.ts:1001-1188`, `response-waiting.ts`, `extensions/response-metrics.ts:475-485` | `ffe0cb5a70` | Deleted (a) Pi Core live `ResponseWaitingComponent` (`awaiting first token`/`thinking · N` — now dead code in Core while Native added Go-only `waiting on model`), (b) per-answer dim metrics line below completed answers, (c) owner output tokens & reasoning tokens on thinking/tool rows, and (d) resumed per-part `applyThinkingTimings`. |
| **R7** | **P2** | `footer.ts` unreplaced telemetry omissions | `extensions/footer.ts:189-378` | `e3fdce9347` | Dropped session name (`getSessionName()`), `provider/` prefix on model label, multi-model token-share rows (`modelRows`), and configurable `cacheHit`/`cacheRead`/`cacheWrite` metrics without a formal retirement ruling in `docs/reference/status-bar.md`. |
| **R8** | **P2** | `working-stopwatch.ts` & `quota-resume.ts` hardcode 120-col width | `extensions/working-stopwatch.ts:14,79,99`; `extensions/quota-resume.ts:580,799` | semantic migration | Hardcoding `STOPWATCH_WIDTH = 120` / `QUOTA_WIDTH = 120` breaks narrow-terminal degradation (`primary` → `compact` → `state`), slicing `tok/s` mid-number below ~46 cols and fixing quota bar width at 24 cells regardless of pane width. |
| **R9** | **P2** | `pi-subagents` activity classifier targets legacy tool names & loses named summary categories | `forks/pi-subagents/src/matt-pi/transcript/activity.ts:147-148` vs `core-tools.ts:138-280`; `routine-tool-transcript.ts:238-246` | `f84d9765ef` | Registers legacy `"subagent"` / `"bg_wait"` instead of v0.91.0 typed tools (`subagent_status`, `subagent_wait`, `subagent_steer`, `subagent_resume`, `subagent_stop`, `subagent_agents`, and `subagent_reply` which should be `communication`). Using `reason: "receipt"` also lumps todo/agent/background tools into generic `receipts` in folded summaries. |
| **R10** | **P2** | `turn-bell.ts` bell swallowed into RPC child stderr in `pi-native-tui` | `extensions/turn-bell.ts:97-105`, `forks/pi/.../core/output-guard.ts` | `6dc6322a5d` | `takeOverStdout()` redirects `process.stdout.write("\x07")` to the RPC subprocess's stderr pipe instead of ringing the user's terminal. |
| **R11** | **P2** | `pi-manage-todo-list` minor two-tone styling drift | `forks/pi-manage-todo-list/src/ui/todo-widget.ts:58-68` | semantic migration | Semantic `list` node merges accent `" Todo List "` + muted `"— N remaining"` into one title tone and merges accent `"1."` into item label text. |
| **R12** | **P2** | `pi-subagents` above-editor widget lost reason chips & `semantic-goldens.json` still goldens barren `• worker running` | `forks/pi-subagents/src/tui/render.ts`, `tools/storybook/semantic-goldens.json:33-48` | `f84d9765ef` | Upstream v0.91.0 `render.ts` replaced `laneAttentionChip`/`LANE_ATTENTION_NEXT`/`widgetAttentionReason`/`compactJobSignals`; `semantic-goldens.json` still asserts barren `• worker running <MM:SS>` for `fleet-primary` and `fleet-fallback` (affecting `fleetView: false` fallback). |

---

## 3. Detailed Regression Breakdown & Concrete Fix List

1. **Fix R1 (P1) — `custom-message.ts:182`:** Change `if (!activity || disposition?.disposition !== "activity") return [];` to `if (!activity) return []; if (disposition?.disposition !== "activity") return [this];` (matching `CustomEntryComponent.getActivityItems()` at `custom-entry.ts:116`). Also decide whether `classifyBackgroundTaskCompletionActivity` should return `{ disposition: "communication", ... }` when `outputError`/`signal`/`omitted` is set so error/signal/omitted completion cards stay expanded as human-readable notices like `ef81832e28`.
2. **Fix R2 (P1) — `forks/pi-subagents`:** Restore `src/matt-pi/transcript/workflow-source-folder.ts` (from `8cac0e82df:forks/pi-subagents/src/extension/workflow-source-folder.ts`) and call `pi.registerAssistantBlockFolder("subagent-workflow-source", ...)` from `forks/pi-subagents/src/extension/index.ts`, plus restore its unit test.
3. **Fix R3 (P1) — `extensions/footer.ts`:**
   - Expose read-only extension statuses + transient hint + branch-change subscription to semantic footer producers (or attach `observeStatuses` at extension load / read authoritative `footerData` from host) so `session_start` pills from earlier extensions are never missed and `getTransientHint()` renders on `Ctrl+O`.
   - Separate ordering priority from alert/error tone in `collectStatusPills` (`footer.ts:614-618`): keep `"pi-automode"` and `"coordinator"` high-priority for left placement without forcing `tone: "error"` (red); only apply `tone: "error"` to actual alert keys (`"quota"`, `"rate-limit"`) or `/⚠|error|limit|blocked/i`.
   - Trigger `runGitPoll` on `session_switch` and re-subscribe to branch-change notifications.
4. **Fix R4 (P1) — `forks/pi-subagents/src/tui/subagent-messages.ts`:** Restore `controlAttentionLine`, `CONTROL_REASON_PHRASE`, `liveOpenToolCard`, `fitAttentionLine` (with `65bc61f5d7`'s `super(1, 0)` muted styling and `>= 1000ms` stall floor), plus `retainedParentText`/`completionView` for `subagent-notify`, into `src/matt-pi/` and wire from `subagent-messages.ts`.
5. **Fix R5 (P1) — `forks/pi-background-tasks/{index,tui}.ts`:**
   - Pass `selected: panelSelected` into `buildTaskStatusSemanticNode(tasks, watcherHealth, { selected: panelSelected })`; render `>` + `tone: "accent"` when focused vs spinner/bullet + `tone: "muted"` + `· Enter inspect` when unfocused, and attach `{ id: "inspect", label: "Inspect", shortcut: "enter" }` action so click-to-open works via `onSemanticAction`.
   - Replace the stale `tasks`/`watcherHealth` closure in `registerLowerPanel.available()` (`index.ts:1100-1104`) with live `manager.list()` + `watcherRegistry.healthSnapshot(...)` calls.
6. **Fix R6 (P1) — `response-metrics` transcript surfaces:** Either wire `extensions/response-metrics.ts`'s `response_metrics:update` into Pi Core's `ResponseWaitingComponent`, `AssistantMessageComponent` (dim answer metrics line + thinking `reasoningTokens` + resumed `thinkingTimings`), and `ToolExecutionComponent` (`ownerTokens`), or explicitly document retirement of (b)–(d) and restore Core's pre-stream waiting row so Core and Native match.
7. **Fix R7–R12 (P2):**
   - **R7:** Confirm with owner whether session name, `provider/` prefix, multi-model share rows, and `cacheHit` should be restored in `extensions/footer.ts` or formally marked retired in `docs/reference/status-bar.md`.
   - **R8:** Pass structured segments/priority items in `working-stopwatch.ts` (`metricsBar` items with priorities so `· Output X tok/s` drops before slicing digits) and responsive bar sizing in `quota-resume.ts`.
   - **R9:** Register v0.91.0 typed tools in `forks/pi-subagents/src/matt-pi/transcript/activity.ts` (including `subagent_reply` as `communication`).
   - **R10:** Route bell notifications over an RPC UI method (e.g. `ringBell`) or handle in `pi-native-tui` on turn settle rather than writing `\x07` to guarded child stdout.
   - **R11–R12:** Optionally preserve two-tone spans in `todo-widget.ts`, evaluate restoring `laneAttentionChip` in `render.ts`, and replace the stale barren `• worker running` goldens in `tools/storybook/semantic-goldens.json`.

---

## 4. `tools/storybook/` & `tests/tools/` Coverage Audit

### Surfaces WITH Real Rendered-Cell / Live PTY Tests

| Surface | Test Suite | Coverage Strength |
| :--- | :--- | :--- |
| **Core lifecycle, menus, overlays, working-stopwatch + queued-message-watch** | `tools/storybook/lockstep/` (29 scenarios A01–A10, B01–B09, C01–C10) + `tests/tools/{lockstep,full-session,lifecycle,menu}-parity.test.mjs` | **Strong for Core-vs-Native parity** (real VT cell fg/bg/attr/column diff, zero margin normalization, integrity lint in `parity-gate-integrity.test.mjs`). **Blind spot:** compares `HEAD` Core vs `HEAD` Native, so regressions introduced into Pi Core or extensions after `ef81832e28` pass lockstep silently! |
| **Below-editor `Background work` subagent roster** | `tests/tools/subagent-roster-pty.test.mjs` | **Strong** — real `pi-native-tui` ↔ real `pi --mode rpc` ↔ real `forks/pi-subagents/index.ts` in 120×36 PTY; asserts fixed columns and forbids barren `• worker running` / raw JSON. |
| **4-frame live `compaction` + mid-compaction steering** | `tests/tools/compaction-live-sequence-pty.test.mjs` | **Strong** — verifies live spinner, steering queue, completion row, and cleared spinner on both Core and Native. |
| **Resume, activity toggles (`Ctrl+O`/`Ctrl+I`/`Ctrl+Shift+I`), `/theme`, `/info`, waiting-on-model, CR paste** | `tests/tools/native-tui-real-rpc-e2e.test.mjs`, `tests/tools/native-tui-rpc-chaos.test.mjs` | **Strong** — real RPC PTY coverage for interactive reliability and multi-line paste auto-expansion. |

### Surfaces LACKING a Real Rendered-Cell / PTY Test Against `ef81832e28` Expectations

1. **`extensions/footer.ts` live with real sibling extensions (`pi-automode` + `quota-resume` + `Ctrl+O` transient hint):** No PTY test loads `extensions/footer.ts` alongside `pi-automode` and verifies pill survival on `session_start`, non-red `pi-automode` color, or `Ctrl+O` transient hint visibility. (`ts-runner.mjs` and `semantic-goldens.json` only render synthetic `STATUS_BAR_STORY_FIXTURES`.)
2. **`forks/pi-background-tasks` belowEditor widget + lower-panel Down-arrow navigation + dashboard:** Zero live PTY tests; `semantic-goldens.json` actually locks in the regressed unfocused `• Background tasks ...` line with no `>` highlight and no `Enter inspect`.
3. **```` ```js workflow ```` assistant block folding:** Zero PTY or `pi-subagents` integration tests after `f84d9765ef` deleted `workflow-source-folder.test.ts`.
4. **`subagent-messages.ts` live attention cards & expanded completion notices:** Only unit tests on the reverted upstream behavior; no PTY test verifying 1-row open-tool attention cards or `retainedParentText`.
5. **Opt-out folded `CustomMessageComponent` in `list`/`resting` views:** `extension-collapsed-invariant.test.ts` never caught `getActivityItems()` returning `[]` for unannotated custom messages.
6. **`forks/pi-manage-todo-list` live aboveEditor widget & `extensions/session-recap` live widget:** Only mock/unit tests (`semantic-goldens.json` / `tests/extensions/session-recap.test.mjs`), no real-RPC PTY test.
7. **`extensions/working-stopwatch.ts` & `extensions/quota-resume.ts` at narrow widths (`<60` cols):** Lockstep B09 only tests wide 120-col frames.
8. **`extensions/response-metrics.ts` transcript surfaces & `extensions/turn-bell.ts` under RPC:** No PTY test verifies answer metrics line, activity-row owner tokens, or terminal bell delivery in `pi-native-tui`.
