---
title: "Native TUI daily-driver workflows: streaming, shortcuts, shell mode, and session commands"
status: accepted
stage: CURRENT
verified: 2026-12-26
verified_commit: 495ec28684
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/compaction_queue.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/send_now.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/queued_messages.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go
  - yolo-packs/pi-native-tui/src/internal/rpc/
  - forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts
tags: [pi, tui, native-tui, streaming, keybindings, bash, session-commands, pickers, reference]
summary: "Input precedence, non-blocking RPC dispatch, editor and pickers, streaming steer/follow-up queueing, fast model and thinking shortcuts, direct !/!! shell execution, quick session slash commands, and known parity limits."
vantage:
  status-chip: true
---

# Native TUI daily-driver workflows

**Status:** Verified 2026-12-26 against `495ec28684`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Compositor and transcript](compositor-and-transcript.md), [Activity presentation and mouse](activity-and-mouse.md), [Themes and live preview](themes.md), and [Power-user navigation](power-user-navigation.md).

---

## Invariants and one-writer rules

- **Non-blocking daily-driver RPC and isolated `bash` goroutine.** Bubble Tea's `Update` loop never blocks on RPC I/O. Outbound queue and abort frames (`steer`, `follow_up`, `clear_queue`, `abort`, `abort_bash`) run through `a.sendCh`; model, thinking, and session helpers return typed `tea.Msg` values via `tea.Cmd`; long-running `bash` RPC calls run in their own detached goroutine off `a.sendCh` so `Esc` (`abort_bash`) is never head-of-line blocked.
- **Layered modal and key precedence.** `infoPanel` sits in the modal overlay chain (`dialog` → `picker` → `infoPanel` → `overlay` → `editor`). In `handleEditorKey`, `Esc` routes in strict order: an open autocomplete closes first (`a.autocomplete.Active`) → a running `!` or `!!` command is aborted (`a.bashActive`, `abort_bash`) → a streaming turn or other operation is aborted (`a.isStreaming` or `a.opStatusLocked()`, `abort`) → double-escape picker on an empty editor (`doubleEscapePickerLocked`) → no-op. `Ctrl+P` moves autocomplete up when `a.autocomplete.Active` and cycles the model forward when closed, never reaching the editor's key handling. `Enter` / `Alt+Enter` dispatch in strict order: `!`/`!!` shell execution → built-in slash commands → streaming `steer`/`follow_up` → normal `prompt`.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `App.queuedSteer`, `App.queuedFollowUp` | `App` under `a.mu` (the streaming branch of `handleEditorKey`, `takeQueuedLocked`, `restoreQueuedToEditorLocked`, `agent_end`, session reset) | Optimistic local slices; cleared on `Alt+Up`, `Esc` (abort), `Ctrl+Enter`, `agent_end`, or `sessionHydratedMsg{reset: true}`. |
| `App.compactionQueue` | `App` under `a.mu` (`queueCompactionMessageLocked`, `flushCompactionQueue`, `restoreQueuedToEditorLocked`, `invalidateCompactionQueueForSessionChangeLocked`) | Front-end-only list of messages sent while Pi is compacting. `queue_update` never writes it, and `agent_end` never clears it. |
| `App.sendNowPending` | `App` under `a.mu` (`beginSendNowLocked`, `endSendNow`) | Set by `Ctrl+Enter`; cleared when that send's RPC calls return. A newer press keeps its own pending state. |
| `App.showThinking` | `App` under `a.mu` (the `Ctrl+T` case in `handleEditorKey`, `visibleCardsLocked`) | Toggled by `Ctrl+T`; a hidden thinking card is left out of the rendered rows on rebuild (`visibleCardsLocked`) without mutating stored `activityGroup.cards`. |
| `App.sessionState.{Model,ThinkingLevel,SessionName}` | `App` under `a.mu` (`handleModelCycled`, `handleThinkingChanged`, the session-name and model updates in `app.go`, `handleSessionHydrated`, `get_state`) | Updated only from completed RPC messages on `Update`; welcome header redraws on change. |
| `App.bashActive`, `bashExecEntry` | `App` under `a.mu` (`submitBashLocked`, `handleBashDelta`, `handleBashDone`, `abortBashLocked`, session reset) | Single active shell run; detached goroutine communicates only via `bashDoneMsg`; `sessionHydratedMsg{reset: true}` drops stale completions via pointer identity. |
| `App.infoPanel` | `App` under `a.mu` (the `/session` and `/hotkeys` handlers in `quick_session.go`, `handleInfoPanelKey`) | Single scrollable modal overlay for `/session` and `/hotkeys`; `Esc`/`Enter`/`q` closes it. |

---

## How it works

### Editor, completion, and modal pickers

- **Multi-line editor:** [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) supports soft-wrapping, `Shift+Enter` / `Ctrl+J` newlines, history navigation, `/` slash-command completion, `@` fuzzy file completion, and bracketed paste.
- **Pickers:** [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go) provides keyboard-navigated filterable pickers for `/model`, `/settings`, `/thinking`, `/theme` (with live preview), and `/resume` (reading local JSONL sessions via `rpc.ListSessions`). The inline picker is the default. It takes the editor's place between two rules, as Pi Core draws it, and the transcript gives up the rows. The layout comes from the `pickerStyle` setting, described in the Picker style bullet below.
- **Picker style (`pickerStyle`):** `settings.json` key `"pickerStyle"`, with two values. `"inline"` (the default) draws the picker in the editor's place. `"modal"` draws a centered rounded box over the transcript, the layout earlier builds used. Change it in `/settings` under **Picker style**, which saves the value with the other settings. Any other value shows the startup warning `settings.json: pickerStyle must be "inline" or "modal"; using "inline"` and the picker is drawn inline. The inline picker is drawn by `picker_inline.go` and the setting is read by `settings.go`.
- **Hint keys native does not act on:** Core's picker hint lines name some keys that native does not handle. The hint text prints the user's own bindings, so the line still shows them, but pressing them does nothing in native unless noted:
  - `/model` and `/thinking`: `Ctrl+S` (set as default / save).
  - `/scoped-models`: `Ctrl+A` (enable all), `Ctrl+X` (clear all), `Alt+Up` / `Alt+Down` (reorder), `Ctrl+S` (save). `Ctrl+P` (provider) is read as move up.
  - `/resume`: `Ctrl+S` (sort). `Ctrl+P` (path) is read as move up.
  - `/settings`: `Space` is typed into the search line and moves the selection to the first row. `Enter` changes the row.
  - Native does not add handlers for these keys; the design keeps the hint text the same as Core's.

### Streaming steer and follow-up queueing

While `a.isStreaming` is true ([`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):

- **Submit keys:** `Enter` sends RPC `steer` (`streamingBehavior: "steer"`) and appends to `a.queuedSteer`. The follow-up action `app.message.followUp` (default `Alt+Enter`; `alt+enter` is removed from `Editor`'s `InsertNewline` bindings while `shift+enter` and `ctrl+j` stay) sends RPC `follow_up` (`streamingBehavior: "followUp"`) and appends to `a.queuedFollowUp`. Both clear the editor and preserve scroll anchoring. The action is remappable through `keybindings.json` (see [Power-user navigation](power-user-navigation.md)).
- **Queued-message strip:** `queuedStripLinesLocked` renders pending entries directly above the editor. Steer lines start `↳ Steering: ` (or `↳ Steering (waiting on <blocker>): ` when a blocker is known), follow-up lines start `↳ Follow-up: `, and each line shows the entry's first line. A multiline entry is cut after its first line and followed by ` …` (`firstLine`). The strip ends with a hint built from the live bindings. With the defaults it reads `Ctrl+Enter to send now · Alt+↑ to edit · Esc to abort`, because `kbDisplayKey` shows the arrow key as `↑`. The strip contributes to pinned chrome height via `MutationSetChromeHeight` and clears on `agent_end` (unless Pi will retry) or session reset.
- **Dequeue into the editor:** `Alt+Up` (`app.message.dequeue`) runs whenever a message is queued, with or without draft text. `restoreQueuedToEditorLocked` joins the steer queue, then the follow-up queue, then any messages held for compaction, with blank lines, and puts them in front of the draft, which keeps its own text after a blank line. It clears the local slices, sends the editor state, and enqueues RPC `clear_queue` on `a.sendCh`. The draft is never discarded.
- **Abort:** `Esc` (`app.interrupt`) while streaming first restores queued messages into the editor, the same way `Alt+Up` does, then enqueues RPC `abort` on `a.sendCh`. If anything was restored, it also sends the editor state and `clear_queue` first. Outside a streaming turn, `Esc` aborts compaction or a retry countdown without restoring anything. A running shell command takes precedence (`abort_bash`).
- **Send now:** `Ctrl+Enter` (`app.message.sendNow`) is ignored while Pi is compacting. While a turn streams, it takes the queued messages and the draft, joins them into one prompt, and sends `clear_queue` before anything else, so nothing is delivered twice. If the model's own `bash` tool call is running (a tool card named `bash`, found by `runningBashLocked`), Pi is first asked to move it to the background (RPC `background_running_tool`). If that succeeds and the prompt is a plain draft, it goes as `steer`. In every other case, including when backgrounding fails, the turn is aborted (`abort`) and the prompt is sent as `prompt`. A user's `!` or `!!` command (`a.bashActive`) is not checked by this path and is not moved to the background. When idle with a draft, it sends the draft as a `prompt`. Its pending state is `sendNowPending`, and the strip shows one of two lines until the send's RPC calls return:
  - `↳ Cancelling current turn to send queued messages…` while a turn streams (`sendNowCancellingLine`).
  - `↳ Waiting for session to settle before sending queued messages…` otherwise (`sendNowSettlingLine`).
  
  There is no failed state. The RPC results of the send are discarded, so a rejected send clears the pending line without a notice.

### Messages sent during compaction

While `a.isCompacting` is true, `Enter` and the follow-up action do not reach `sendCh`. `queueCompactionMessageLocked` moves the message to `a.compactionQueue`, which only the front end keeps, and shows the transient notice `Queued message for after compaction`. Pi's `prompt` refuses to start during compaction (`Cannot submit a prompt while compaction is in progress`, [`agent-session.ts`](../../../forks/pi/packages/coding-agent/src/core/agent-session.ts)), so holding the message here is what keeps it from being lost. Extension slash commands skip the hold. The strip shows each held message with its own prefix and the hint `Waiting for compaction · Alt+↑ to edit · Esc to cancel` with the default bindings.

On `compaction_end`, `flushCompactionQueue` sends the held messages in order. Unless Pi will retry, the first goes out as `prompt` with `streamingBehavior` set from its mode, and the rest follow in their own mode. When Pi is not retrying, only the first message is added to the transcript as a user prompt, at send time. A session change invalidates the flush, and a send that fails puts the unsent messages back at the head of the queue with the notice `Failed to send queued message: <reason>`. The next `agent_settled` retries them through `retryCompactionQueue`.

### Startup diagnostics

After `ui_attach` succeeds, `appendStartupDiagnosticsLocked` appends each of the attach result's `PreAttachDiagnostics` to the transcript at its own level, below the welcome header. A warning without the `Warning:` prefix gets one added. When Pi dropped earlier notices, the transcript adds `1 earlier startup notice was dropped` or `N earlier startup notices were dropped`. When attach fails, nothing is shown and the client falls back to `viewport_resize`, so those notices never appear.

### Fast model and thinking shortcuts

[`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) and [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) wire four non-blocking keyboard/command shortcuts:

- **`Shift+Tab`:** Cycles reasoning effort via RPC `cycle_thinking_level`, updates `sessionState.ThinkingLevel`, and posts a transient notice (or `"Thinking unavailable: current model does not support reasoning"` when the response carries `null`, from `handleThinkingChanged` in [`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go)).
- **`Ctrl+T`:** Flips `a.showThinking` (default `true`), triggers `rerenderTranscriptLocked(true)`. While hidden, each non-redacted thinking card draws no row (`renderCardRowLocked` returns nothing for it, and `visibleCardsLocked` omits it), so no reasoning text or marker reaches the transcript; the group summary header still counts it. Redacted reasoning rows stay visible. Stored cards are never dropped, so toggling back restores them immediately.
- **`/thinking [level]`:** With an argument, sends that level to RPC `set_thinking_level` unchanged; the server decides which levels are valid. Bare `/thinking` opens `pickerThinking` after `get_state` and `get_available_thinking_levels` (`GetAvailableThinkingLevels`). When the server reports no levels, the picker falls back to `off`, `minimal`, `low`, `medium`, `high` (`buildThinkingPickerItems`), with the active level pre-selected.
- **`Ctrl+P` / `Ctrl+Shift+P` / `Alt+P`:** With autocomplete closed, `Ctrl+P` cycles forward and redraws the welcome header. When `enabledModels` in settings.json is empty, it calls RPC `cycle_model`; when it is non-empty, it takes the client-side path below. Both `Ctrl+Shift+P` and `Alt+P` always cycle backward client-side via `cycleModelClientCmdLocked` (`get_available_models`, `set_model`, and `get_state`), stepping with `stepModel` (`previousModel`). That path is limited to the `enabledModels` scope when it is non-empty, and shows `No enabled models available; use /scoped-models` when the scope matches nothing ([`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go), [`scoped_models.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/scoped_models.go)).

### Direct shell execution (`!` and `!!`)

[`bash_execution.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go) implements Pi's inline shell prompt:

- **Visual mode and parsing:** When the editor text starts with `!`, the editor border switches to `BashModeFg` (theme `bashMode`) and the bottom rule displays `bash (in context)` for `!` or `bash (excluded from context)` for `!!`. `parseBashInput` maps `!!<cmd>` to `excludeFromContext = true` and `!<cmd>` to `excludeFromContext = false`. Empty commands (`!` or `!!` with only whitespace) do not submit and show a notice; a second `!` submit while `a.bashActive != nil` is rejected with a notice rather than overlapping.
- **Detached execution and streaming output:** `submitBashLocked` creates a `bashExecEntry` tracked as a `textBlock` (so width resize and theme switches reflow it via `rebuildTranscriptLocked`) and launches a detached goroutine calling `Client.Bash(cmd, excludeFromContext)` off `a.sendCh`. Live `bash_execution_update` events append chunks via `handleBashDelta` and refresh the block with the O(1) tail fast path; `Esc` calls `abortBashLocked` to enqueue `abort_bash` on `a.sendCh` and mark the block cancelled.
- **Completion, preview window, and resume hydration:** `bashDoneMsg` checks pointer identity (`a.bashActive == msg.entry`) so a `/new` or `/resume` mid-command never mutates the new session's transcript, records final output, `exitCode`, `cancelled`, `truncated`, and `fullOutputPath`, and clears `a.bashActive`. Output displays up to `bashPreviewLines` lines with a `… (N earlier lines — Ctrl+O to expand)` notice when `activityMode != activityFull`, expanding fully in `activityFull`. `hydrateMessagesLocked` restores `role == "bashExecution"` entries as `textBlock`s using the same renderer.

### Quick session slash commands

[`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) adds six built-in commands to slash autocomplete (`builtinSlashCommands`) and typed `internal/rpc` helpers:

| Command | Backend / behavior |
| :--- | :--- |
| `/copy` | Calls `Client.GetLastAssistantText`, writes the result via `tea.SetClipboard` (OSC-52), and shows `"Copied last assistant response"` (or `"No assistant response to copy"` when empty). |
| `/name [new name]` | Bare `/name` shows the current `sessionState.SessionName` (or `"Session is unnamed"`); `/name <text>` calls `Client.SetSessionName`, updates `sessionState.SessionName`, and redraws the welcome header. |
| `/session` | Calls `Client.GetSessionStats` and opens a theme-styled scrollable `infoPanel` showing session name, ID, file, message counts, token breakdown, and formatted cost. |
| `/export [path]` | Calls `Client.ExportHTML` (optional output path) and reports `"Exported session to <path>"`. |
| `/quit` | Returns `tea.Quit` from `runQuickSessionCommand`. |
| `/hotkeys` | Opens `infoPanel` with a categorized reference of active keyboard and mouse shortcuts, reflecting live `<agentDir>/keybindings.json` bindings via `newHotkeysPanel(a.kb)` (see [Power-user navigation](power-user-navigation.md)). |

---

### Extension dialogs

Dialogs an extension opens with `select`, `confirm`, `input` and `editor` draw on top of the screen. Their behavior follows the [H8 extension dialog decisions](../../design/native-tui-lockstep-parity-audit.md#h8-extension-dialog-decisions):

- **Select:** `1`–`9` answers at once with that option. Each option's extra lines (from newlines in its string) are drawn under it, and the answer is the whole string. The list shows up to ten options around the selected one, with `(selected/total)` when some are hidden.
- **Countdown:** a `select`, `confirm` or `input` with a timeout shows `(Ns)` at the end of its title. When the time runs out, the dialog closes and sends the same cancelled answer as `Esc`.
- **Editor:** a multi-line field, filled from the extension's prefill. `Enter` sends the whole text, `Shift+Enter` or `Ctrl+J` adds a line, `Esc` cancels, and the external-editor key opens `$VISUAL`, then `$EDITOR`, then `vi`. Its result replaces only that dialog's text, and a failed edit keeps the text and shows the reason inside the dialog.

## Edge cases and failure modes

- **Disconnected RPC client (`a.cfg.Client == nil`):**
  - *Streaming queue (`app.go`):* Skips the outbound RPC frame without an error notice; `queuedSteer`/`queuedFollowUp` update locally and `Alt+Up` still restores and clears locally.
  - *Model and thinking shortcuts (`model_thinking.go`, `app.go`):* RPC-backed shortcuts (`Shift+Tab`, `Ctrl+P`, `Ctrl+Shift+P`/`Alt+P`, `/thinking <level>`) surface `errRPCNotConnected`; bare `/thinking` still opens the default-levels picker and `Ctrl+T` toggles locally.
  - *Direct shell (`bash_execution.go`):* Reports `error: no RPC backend` inside the `bashExecution` block via `bashDoneMsg` and clears `a.bashActive`; `Esc` marks the active block cancelled locally.
  - *Quick session (`quick_session.go`):* RPC-backed commands emit prefixed notices (`Copy failed: …`, `Rename failed: …`, `Session stats unavailable: …`, `Export failed: …`); `/quit`, `/hotkeys`, and bare `/name` run locally.
- **Degenerate inputs and mid-command session reset:** Empty `!` / `!!` submissions, concurrent `!` commands while `a.bashActive != nil`, unknown `/thinking <level>` values, `Alt+Up` with nothing queued, empty `/copy` responses, and single-model backward cycling (`Ctrl+Shift+P`/`Alt+P`) degrade to notices or safe no-ops without crashing. A `/new` or `/resume` during a running `!` command clears `a.bashActive` so the stale `bashDoneMsg` is ignored.

## Known parity limits

These intentional limits and tracked follow-ups carry forward verbatim from the daily-driver parity design:

- **Live streaming output for `!`/`!!` depends on RPC backend emission:** `pi-native-tui` handles `bash_execution_update` events if emitted, while upstream `forks/pi` RPC `bash` currently resolves with the complete output on command completion (live chunking requires an additive RPC event stream in `forks/pi` if desired later).
- **Backward model cycling is client-side:** `Ctrl+Shift+P` and `Alt+P` cycle client-side because `cycle_model` takes no direction parameter. They use the `enabledModels` scope from settings.json when it is set, and otherwise every model from `get_available_models`.
- **Optimistic local queue strip:** The queued-message strip clears on `Alt+Up` (`clear_queue`), `Esc` (abort), `Ctrl+Enter`, `agent_end` (unless Pi will retry), or session reset; individual steer messages are not removed mid-turn before `agent_end` because `forks/pi` RPC does not emit a per-message dequeue event.
- **Full-output truncation path notice:** When a `!`/`!!` command output is truncated by Pi, `pi-native-tui` displays the truncation flag and `fullOutputPath` inside the block; opening that file in an external editor is outside this scope.

---

## Current values

Verified at `495ec28684`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Editor newline keys | `shift+enter`, `ctrl+j` (`alt+enter` reserved for streaming `follow_up`) | `InsertNewline` key set in `NewEditor` in [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) |
| Streaming queue keys | `enter` (`steer`), `alt+enter` (`follow_up`, action `app.message.followUp`), `alt+up` (`app.message.dequeue`, `clear_queue`), `ctrl+enter` (`app.message.sendNow`), `esc` (`app.interrupt`, restore then `abort`) | `App.handleEditorKey` in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go); defaults in [`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go) |
| Send-now pending lines | `↳ Cancelling current turn to send queued messages…` (streaming), `↳ Waiting for session to settle before sending queued messages…` (idle) | `sendNowCancellingLine`, `sendNowSettlingLine` in [`send_now.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/send_now.go) |
| Model & thinking keys | `shift+tab` (`cycle_thinking_level`), `ctrl+t` (`showThinking`), `ctrl+p` (`cycle_model`), `ctrl+shift+p` / `alt+p` (client-side backward cycle) | [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) & [`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) |
| Fallback thinking picker levels | `off`, `minimal`, `low`, `medium`, `high` (used only when the server reports no levels) | `buildThinkingPickerItems` in [`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) |
| Direct shell preview cap | `20` lines (`Ctrl+O` expands to full output) | `bashPreviewLines` in [`bash_execution.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go) |
| Quick session commands | `/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys` | `builtinSlashCommands` in [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) & [`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) |
| `infoPanel` overlay bounds | Max width `78` cols, max height `26` rows, scroll by `Up`/`Down`/`PgUp`/`PgDn`, close on `Esc`/`Enter`/`q` | [`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) |
