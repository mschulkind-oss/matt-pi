---
title: "Native TUI daily-driver workflows: streaming, shortcuts, shell mode, and session commands"
status: accepted
stage: CURRENT
verified: 2026-12-24
verified_commit: 410bb06fb7
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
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

**Status:** Verified 2026-12-24 against `410bb06fb7`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Compositor and transcript](compositor-and-transcript.md), [Activity presentation and mouse](activity-and-mouse.md), [Themes and live preview](themes.md), and [Power-user navigation](power-user-navigation.md).

---

## Invariants and one-writer rules

- **Non-blocking daily-driver RPC and isolated `bash` goroutine.** Bubble Tea's `Update` loop never blocks on RPC I/O. Outbound queue and abort frames (`steer`, `follow_up`, `clear_queue`, `abort`, `abort_bash`) run through `a.sendCh`; model, thinking, and session helpers return typed `tea.Msg` values via `tea.Cmd`; long-running `bash` RPC calls run in their own detached goroutine off `a.sendCh` so `Esc` (`abort_bash`) is never head-of-line blocked.
- **Layered modal and key precedence.** `infoPanel` sits in the modal overlay chain (`dialog` → `picker` → `infoPanel` → `overlay` → `editor`). In `handleEditorKey`, `Esc` routes in strict order: `a.bashActive != nil` (`abort_bash`) → `a.streaming` (`abort`) → `a.acOpen` (close autocomplete) → no-op. `Ctrl+P` moves autocomplete up when `a.acOpen` and cycles the model forward when closed, never reaching `a.editor.HandleKey`. `Enter` / `Alt+Enter` dispatch in strict order: `!`/`!!` shell execution → built-in slash commands → streaming `steer`/`follow_up` → normal `prompt`.

| State | Single writer | Rule |
| :--- | :--- | :--- |
| `App.queuedSteer`, `App.queuedFollowUp` | `App` under `a.mu` (`enqueueStreamingPromptLocked`, `dequeueStreamingPromptLocked`, `agent_end`, session reset) | Optimistic local slices; cleared on `Alt+Up`, `agent_end`, or `sessionHydratedMsg{reset: true}`. |
| `App.showThinking` | `App` under `a.mu` (`toggleThinkingVisibilityLocked`, `visibleCardsLocked`) | Toggled by `Ctrl+T`; a hidden thinking card draws the `✦ Thinking...` marker on rebuild without mutating stored `activityGroup.cards`. |
| `App.sessionState.{Model,ThinkingLevel,SessionName}` | `App` under `a.mu` (`handleModelSwitched`, `handleThinkingLevelSet`, `handleSessionRenamed`, `handleSessionHydrated`, `get_state`) | Updated only from completed RPC messages on `Update`; welcome header redraws on change. |
| `App.bashActive`, `bashExecEntry` | `App` under `a.mu` (`startBashExecutionLocked`, `handleBashExecutionUpdateLocked`, `handleBashDoneLocked`, `abortBashLocked`, session reset) | Single active shell run; detached goroutine communicates only via `bashDoneMsg`; `sessionHydratedMsg{reset: true}` drops stale completions via pointer identity. |
| `App.infoPanel` | `App` under `a.mu` (`openInfoPanelLocked`, `handleInfoPanelKey`) | Single scrollable modal overlay for `/session` and `/hotkeys`; `Esc`/`Enter`/`q` closes it. |

---

## How it works

### Editor, completion, and modal pickers

- **Multi-line editor:** [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) supports soft-wrapping, `Shift+Enter` / `Ctrl+J` newlines, history navigation, `/` slash-command completion, `@` fuzzy file completion, and bracketed paste.
- **Modal pickers:** [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go) provides keyboard-navigated filterable overlays for `/model`, `/settings`, `/thinking`, `/theme` (with live preview), and `/resume` (reading local JSONL sessions via `rpc.ListSessions`).

### Streaming steer and follow-up queueing

While `a.streaming` is true ([`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):

- **Submit keys:** `Enter` sends RPC `steer` (`streamingBehavior: "steer"`) and appends to `a.queuedSteer`; `Alt+Enter` (`alt+enter` removed from `Editor`'s `InsertNewline` bindings while keeping `shift+enter` and `ctrl+j`) sends RPC `follow_up` (`streamingBehavior: "followUp"`) and appends to `a.queuedFollowUp`. Both clear the editor and preserve scroll anchoring.
- **Queued-message strip:** `queuedStripLinesLocked` renders pending entries directly above the editor (`Steer: <first line>` and `Follow-up: <first line>`, collapsing multiline entries to their first non-empty line plus ` (+N lines)` and ending with an `Alt+Up edit · Esc abort` hint). The strip contributes to pinned chrome height via `MutationSetChromeHeight` and clears on `agent_end` or session reset.
- **Dequeue and abort:** When the editor is empty and either queue is non-empty, `Alt+Up` concatenates `queuedSteer` followed by `queuedFollowUp` (separated by `\n\n`) back into the editor, clears both local slices, and enqueues RPC `clear_queue` on `a.sendCh`; when the editor already has text, `Alt+Up` is ignored. `Esc` while streaming (and when no shell command is active) enqueues RPC `abort` on `a.sendCh` and shows `"Aborting…"` without clearing local queues.

### Fast model and thinking shortcuts

[`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) and [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) wire four non-blocking keyboard/command shortcuts:

- **`Shift+Tab`:** Cycles reasoning effort via RPC `cycle_thinking_level`, updates `sessionState.ThinkingLevel`, and posts a transient notice (or `"Thinking levels not supported for current model"` when the response carries `null`).
- **`Ctrl+T`:** Flips `a.showThinking` (default `true`), triggers `rerenderTranscriptLocked(true)`. While hidden, each thinking card draws one `✦ Thinking...` row in its place (`renderCardRowLocked`), with no reasoning text. Redacted reasoning rows stay visible. Stored cards are never dropped, so toggling back restores them immediately.
- **`/thinking [level]`:** With an argument (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`), calls `set_thinking_level` directly (rejecting unknown levels locally); bare `/thinking` opens `pickerThinking` via `get_state` (`AvailableThinkingLevels`, defaulting to the 6 standard levels) with the active level pre-selected.
- **`Ctrl+P` / `Ctrl+Shift+P` / `Alt+P`:** With autocomplete closed, `Ctrl+P` cycles forward via RPC `cycle_model` and redraws the welcome header. Both `Ctrl+Shift+P` and `Alt+P` cycle backward client-side via `get_available_models`, `set_model`, and `get_state`, wrapping from index `0` to `len-1` (`prevModelIndex`).

### Direct shell execution (`!` and `!!`)

[`bash_execution.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go) implements Pi's inline shell prompt:

- **Visual mode and parsing:** When the editor text starts with `!`, the editor border switches to `BashModeFg` (theme `bashMode`) and the bottom rule displays `bash (in context)` for `!` or `bash (excluded from context)` for `!!`. `parseBashInput` maps `!!<cmd>` to `excludeFromContext = true` and `!<cmd>` to `excludeFromContext = false`. Empty commands (`!` or `!!` with only whitespace) do not submit and show a notice; a second `!` submit while `a.bashActive != nil` is rejected with a notice rather than overlapping.
- **Detached execution and streaming output:** `startBashExecutionLocked` creates a `bashExecEntry` tracked as a `textBlock` (so width resize and theme switches reflow it via `rebuildTranscriptLocked`) and launches a detached goroutine calling `Client.Bash(cmd, excludeFromContext)` off `a.sendCh`. Live `bash_execution_update` events append chunks via `handleBashExecutionUpdateLocked` and refresh the block with the O(1) tail fast path; `Esc` calls `abortBashLocked` to enqueue `abort_bash` on `a.sendCh` and mark the block cancelled.
- **Completion, preview window, and resume hydration:** `bashDoneMsg` checks pointer identity (`a.bashActive == msg.entry`) so a `/new` or `/resume` mid-command never mutates the new session's transcript, records final output, `exitCode`, `cancelled`, `truncated`, and `fullOutputPath`, and clears `a.bashActive`. Output displays up to `bashPreviewMaxLines` lines with a `… (N earlier lines — Ctrl+O to expand)` notice when `activityMode != activityFull`, expanding fully in `activityFull`. `hydrateMessagesLocked` restores `role == "bashExecution"` entries as `textBlock`s using the same renderer.

### Quick session slash commands

[`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) adds six built-in commands to slash autocomplete (`builtinSlashCommands`) and typed `internal/rpc` helpers:

| Command | Backend / behavior |
| :--- | :--- |
| `/copy` | Calls `Client.GetLastAssistantText`, writes the result via `tea.SetClipboard` (OSC-52), and shows `"Copied last assistant response"` (or `"No assistant response to copy"` when empty). |
| `/name [new name]` | Bare `/name` shows the current `sessionState.SessionName` (or `"Session is unnamed"`); `/name <text>` calls `Client.SetSessionName`, updates `sessionState.SessionName`, and redraws the welcome header. |
| `/session` | Calls `Client.GetSessionStats` and opens a theme-styled scrollable `infoPanel` showing session name, ID, file, message counts, token breakdown, and formatted cost. |
| `/export [path]` | Calls `Client.ExportHTML` (optional output path) and reports `"Exported session to <path>"`. |
| `/quit` | Calls `a.quit()` and returns `tea.Quit`. |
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
- **Degenerate inputs and mid-command session reset:** Empty `!` / `!!` submissions, concurrent `!` commands while `a.bashActive != nil`, unknown `/thinking <level>` values, `Alt+Up` with non-empty editor text, empty `/copy` responses, and single-model backward cycling (`Ctrl+Shift+P`/`Alt+P`) degrade to notices or safe no-ops without crashing. A `/new` or `/resume` during a running `!` command clears `a.bashActive` so the stale `bashDoneMsg` is ignored.

## Known parity limits

These intentional limits and tracked follow-ups carry forward verbatim from the daily-driver parity design:

- **Live streaming output for `!`/`!!` depends on RPC backend emission:** `pi-native-tui` handles `bash_execution_update` events if emitted, while upstream `forks/pi` RPC `bash` currently resolves with the complete output on command completion (live chunking requires an additive RPC event stream in `forks/pi` if desired later).
- **Backward model cycling uses available models rather than scoped model patterns:** `Ctrl+Shift+P` and `Alt+P` cycle over `get_available_models` client-side because `forks/pi` RPC `cycle_model` does not accept a direction parameter; it does not apply `--models` CLI scoped-cycle filters.
- **Optimistic local queue strip:** The queued-message strip clears on `Alt+Up` (`clear_queue`), `agent_end`, or session reset; individual steer messages are not removed mid-turn before `agent_end` because `forks/pi` RPC does not emit a per-message dequeue event.
- **Full-output truncation path notice:** When a `!`/`!!` command output is truncated by Pi, `pi-native-tui` displays the truncation flag and `fullOutputPath` inside the block; opening that file in an external editor is outside this scope.

---

## Current values

Verified at `410bb06fb7`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Editor newline keys | `shift+enter`, `ctrl+j` (`alt+enter` reserved for streaming `follow_up`) | `Editor.HandleKey` in [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) |
| Streaming queue keys | `enter` (`steer`), `alt+enter` (`follow_up`), `alt+up` (`clear_queue`), `esc` (`abort`) | `App.handleEditorKey` in [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) |
| Model & thinking keys | `shift+tab` (`cycle_thinking_level`), `ctrl+t` (`showThinking`), `ctrl+p` (`cycle_model`), `ctrl+shift+p` / `alt+p` (client-side backward cycle) | [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) & [`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) |
| Default thinking levels | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` | `defaultThinkingLevels` in [`model_thinking.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go) |
| Direct shell preview cap | `20` lines (`Ctrl+O` expands to full output) | `bashPreviewMaxLines` in [`bash_execution.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go) |
| Quick session commands | `/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys` | `builtinSlashCommands` in [`editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) & [`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) |
| `infoPanel` overlay bounds | Max width `78` cols, max height `26` rows, scroll by `Up`/`Down`/`PgUp`/`PgDn`, close on `Esc`/`Enter`/`q` | [`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) |
