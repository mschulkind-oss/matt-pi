---
title: "Daily-driver streaming, shortcuts, shell mode, and quick session commands in pi-native-tui"
status: accepted
stage: BUILT
stage-since: 2026-12-24
next: "Graduate this settled design into docs/reference/native-tui-daily-driver.md via system-doc, preserving Known parity limits"
tags: [pi, tui, native-tui, streaming, shortcuts, bash, session-commands]
summary: "Mid-stream steer and follow-up queueing with Alt+Up dequeue, fast thinking and model shortcuts, direct ! and !! shell execution with Esc abort, and six high-frequency session slash commands over existing Pi RPC."
vantage:
  status-chip: true
---

# Daily-driver streaming, shortcuts, shell mode, and quick session commands in pi-native-tui

**Status:** 2026-12-24 (`65f9d7f3b7`). MEASURED: 43 focused Go `-race` unit tests pass in [`cmd/pi-native-tui`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) across [`streaming_queue_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/streaming_queue_test.go) (9), [`model_thinking_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking_test.go) (9), [`bash_execution_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution_test.go) (10), and [`quick_session_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session_test.go) (15), exercising real [`internal/rpc`](../../yolo-packs/pi-native-tui/src/internal/rpc/) pipes.

> **In short.** Closing the four highest-frequency daily-driver gaps in `pi-native-tui` requires zero changes to Pi core's RPC protocol: mid-stream steering and follow-up queueing, model and thinking shortcuts, direct `!`/`!!` shell execution, and six session slash commands all wire onto commands and events already exposed by [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) while keeping Bubble Tea's `Update` loop non-blocking and single-writer.

**Why it matters.** Routine coding-agent actions — steering a live turn, switching models or reasoning depth, running a quick shell check, and copying, naming, inspecting, or exporting a session — previously forced users back to classic Pi even though the RPC backend already implemented every one of them.

**The shape.** Four focused modules in [`cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) ([`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) streaming queue, [`model_thinking.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go), [`bash_execution.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go), and [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go)) paired with typed RPC helpers in [`helpers.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/helpers.go) and [`types.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/types.go), reusing `textBlock` transcript rebuilds and `ThemePalette` tokens.

**Cost.** `Alt+Enter` no longer inserts an editor newline (`Shift+Enter` and `Ctrl+J` remain), client-side backward model cycling scans all available models rather than `--models` scope, and `/hotkeys` displays a static table until custom keybindings land.

**Start at [Key precedence and RPC routing](#key-precedence-and-rpc-routing)** — the input hierarchy and async dispatch split that every daily-driver shortcut obeys.

**Needs your ruling:** None.

**Reads with:** [native TUI daily driver reference](../reference/native-tui-daily-driver.md) (primary graduation target; owns the shared `textBlock` rebuild and welcome-header pipeline), [power-user navigation design](native-tui-power-user-navigation.md) (`item-native-tui-custom-keybindings` follow-up for dynamic `/hotkeys`), and [scroll stability reference](../reference/scroll-stability.md) (viewport anchoring invariants).

---

## Goals and non-goals

### Goals

- Match Pi core's streaming input behavior so `Enter` steers the active turn, `Alt+Enter` queues a follow-up, a queued strip previews pending messages above the editor, `Alt+Up` dequeues into an empty editor, and `Esc` aborts a streaming turn.
- Wire Pi core's daily-driver thinking and model shortcuts (`Shift+Tab`, `Ctrl+T`, `/thinking`, `Ctrl+P`, `Ctrl+Shift+P` / `Alt+P`) to existing RPC commands without blocking the terminal loop or breaking autocomplete precedence.
- Support direct shell execution (`!<cmd>` included in model context, `!!<cmd>` excluded from model context) with live `bash_execution_update` streaming, theme-tinted shell mode, `bashExecution` transcript rendering and resume hydration, and `Esc` abort.
- Wire six built-in session slash commands (`/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`) with slash-command autocomplete entries and dismissible scrollable overlays for `/session` and `/hotkeys`.

### Non-goals

- Adding or changing RPC protocol commands in [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) where `steer`, `follow_up`, `clear_queue`, `abort`, `cycle_model`, `get_available_models`, `set_model`, `get_state`, `cycle_thinking_level`, `set_thinking_level`, `get_available_thinking_levels`, `bash`, `abort_bash`, `get_last_assistant_text`, `set_session_name`, `get_session_stats`, and `export_html` already exist.
- Changing drag-to-select clipboard copy, `Alt+M` mouse capture toggle, or the three-mode activity presentation keybindings (`Ctrl+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`).
- Loading user `<agentDir>/keybindings.json` overrides or dynamically reflecting them in `/hotkeys` (owned by `item-native-tui-custom-keybindings` in [power-user navigation design](native-tui-power-user-navigation.md)).

---

## Key precedence and RPC routing

All four daily-driver mechanisms share one key-dispatch order in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) and one non-blocking RPC dispatch model so the Bubble Tea `Update` loop never stalls on pipe I/O.

### Input layer precedence

1. **Modal overlays first:** `handleKeyPress` routes key events to an open `infoPanel` (`/session` or `/hotkeys`, via `handleInfoPanelKey`) before remote overlays, semantic dialogs, pickers, or the editor. While an `infoPanel` is open, `View()` suppresses slash/file autocomplete and renders the panel centered at `Z=2`.
2. **Editor `Esc` order:** Inside `handleEditorKey`, `Esc` resolves in strict priority order:
   1. Active direct shell command (`a.bashActive != nil && a.bashActive.running && !a.bashActive.cancelled`) → `abortBashLocked()` (`abort_bash`).
   2. Active autocomplete popup → dismiss autocomplete without sending an RPC frame.
   3. Active streaming assistant turn (`a.isStreaming`) → async RPC `abort`.
3. **Editor `Ctrl+P` order:** When autocomplete is active with items (`a.autocomplete.Active && len(a.autocomplete.Items) > 0`), `Ctrl+P` moves autocomplete selection up; when autocomplete is closed, `Ctrl+P` triggers forward model cycling (`cycle_model`) and never reaches the text editor.
4. **Editor submit (`Enter` / `Alt+Enter`) order:** After accepting any active slash completion, `handleEditorKey` checks trimmed input in order:
   1. Quick session slash commands (`parseQuickSessionCommand` for `/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`).
   2. `/thinking [level]` (`parseThinkingCommand`) and existing built-in slash commands (`/model`, `/settings`, `/theme`, `/resume`, `/new`, `/compact`, `/abort`, `/clear`).
   3. Direct shell commands (`parseBashInput` for `!` / `!!`).
   4. Streaming queue (`a.isStreaming && !strings.HasPrefix(trimmed, "/")`) → `steer` (`Enter`) or `follow_up` (`Alt+Enter`).
   5. Idle user prompt → `appendUserPromptLocked` + RPC `prompt`.

### Non-blocking outbound dispatch

`App` uses three distinct async paths depending on whether ordering or long-running cancellation matters:

| Dispatch path | Used by | Why |
| :--- | :--- | :--- |
| Ordered `a.sendCh` worker (`enqueueSend`) | `steer`, `follow_up`, `clear_queue`, `abort`, `abort_bash`, `editor_state` | Preserves FIFO ordering with prompt/editor-state frames without blocking `Update`. |
| Bubble Tea `tea.Cmd` returning a typed `tea.Msg` | `cycle_thinking_level`, `set_thinking_level`, `cycle_model`, backward `get_available_models` + `set_model` + `get_state`, and `/copy`, `/name`, `/session`, `/export` (`quickSessionMsg`) | Delivers responses (`thinkingChangedMsg`, `modelCycledMsg`, `quickSessionMsg`) back onto Bubble Tea's single-writer `Update` loop. |
| Detached goroutine launched from `enqueueSend` | Long-running RPC `bash` (`bashDoneMsg`) | Runs off `a.sendCh` after `SendEditorState("")` so a subsequent `abort_bash` is never head-of-line blocked behind a running shell command. |

---

## Streaming steer and follow-up queueing

Streaming input handling lives in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) and [`editor.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go):

- **Editor newline split:** `NewEditor` binds `InsertNewline` to `shift+enter` and `ctrl+j`, freeing `alt+enter` to submit follow-up messages while streaming (or submit a normal prompt when idle).
- **Mid-stream submit:** When `a.isStreaming` is true and trimmed input is non-empty and does not start with `/`, `Enter` appends `promptText` to `a.queuedSteer` and enqueues RPC `steer` (`{"message": promptText}`), while `Alt+Enter` appends to `a.queuedFollowUp` and enqueues RPC `follow_up` (`{"message": promptText}`). Whitespace-only input is ignored; slash commands continue to run locally without entering the queue.
- **Queued-message strip:** While `len(a.queuedSteer)+len(a.queuedFollowUp) > 0`, `queuedStripLinesLocked` renders one truncated line per steer (`Steering: <firstLine>`), one per follow-up (`Follow-up: <firstLine>`), and a trailing `Alt+↑ to edit` hint in `pal.MutedFg` directly above the editor separator. Multiline queued entries collapse to `<first line> …` via `firstLine`. `computeViewportHeightLocked` reserves the strip's exact height so viewport chrome math stays accurate.
- **Dequeue (`Alt+Up`):** When `a.editor.IsEmpty()` and at least one message is queued, `Alt+Up` concatenates `queuedSteer` followed by `queuedFollowUp` with `"\n"`, clears both local slices, restores the text into `a.editor`, updates viewport height, and asynchronously sends `SendEditorState(restored)` plus RPC `clear_queue`. When the editor already contains draft text or the queue is empty, `Alt+Up` is a no-op.
- **Turn completion and abort:** `Esc` while streaming (with no active shell command or autocomplete popup) enqueues RPC `abort`. Receiving `agent_end` in `handleRPCEvent` sets `a.isStreaming = false`, finalizes thinking and streaming blocks, clears `queuedSteer` and `queuedFollowUp`, and recomputes viewport height.

---

## Fast model and thinking shortcuts

Model and thinking shortcuts live in [`model_thinking.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go), [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go), [`autocomplete.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go), and [`picker.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go):

- **Cycle thinking level (`Shift+Tab`):** `cycleThinkingCmdLocked` calls RPC `cycle_thinking_level`. `handleThinkingChanged` handles three outcomes: transport/RPC error displays the error text; a `null` or empty `data` payload reports `"Thinking unavailable: current model does not support reasoning"`; a level payload updates `a.sessionState.ThinkingLevel` and notifies `"Thinking: <level>"`.
- **Toggle thinking visibility (`Ctrl+T`):** Flips `App.showThinking` (initialized to `true` in `NewApp`) and calls `rerenderTranscriptLocked(true)`. `visibleCardsLocked` filters out cards where `entry.card.Name == "thinking"` across both expanded list view (`renderActivityGroupLocked`) and resting head-tail view (`renderHeadTailLocked`); an activity group containing only thinking cards renders zero lines while hidden. Scroll anchoring while `!FollowEnd` is preserved by the shared rebuild pipeline.
- **Slash command (`/thinking [level]`):** Registered in `builtinSlashCommands`. `parseThinkingCommand` recognizes bare `/thinking` (clearing editor state and opening `pickerThinking` loaded via `get_available_thinking_levels` and `get_state`, falling back to `["off", "minimal", "low", "medium", "high"]` if `levels` is empty, marking the current level `"current"`, and calling `set_thinking_level` on `Enter`) and `/thinking <level>` (calling `set_thinking_level` directly via `setThinkingCmdLocked`).
- **Forward model cycle (`Ctrl+P`):** When autocomplete is closed, `cycleModelCmdLocked` calls RPC `cycle_model` (respecting Pi core's `--models` scope). `handleModelCycled` updates `a.sessionState.Model` and `a.sessionState.ThinkingLevel`, redraws the welcome header (`redrawWelcomeHeaderLocked`), and notifies `"Model: <provider>/<id>"`; a `null` response displays `"Only one model available"` without crashing.
- **Backward model cycle (`Ctrl+Shift+P` and `Alt+P`):** Binds both `"ctrl+shift+p"` (disambiguated by Bubble Tea v2's `modifyOtherKeys` / Kitty setup) and `"alt+p"` as the legacy-terminal and Windows/WSL fallback matching Pi core's `app.model.cycleBackward`. Because RPC `cycle_model` takes no direction parameter and this design does not modify `forks/pi`, `cycleModelBackwardCmdLocked` implements backward cycling client-side under a 5 s timeout: it calls `get_available_models`, selects the wrapped predecessor with pure `previousModel` (or notifies `"Only one model available"` when fewer than two models exist), calls `set_model`, optionally syncs `ThinkingLevel` via `get_state`, redraws the welcome header, and notifies `"Model: <provider>/<id>"`.

---

## Direct shell execution mode (`!` and `!!`)

Direct shell execution lives in [`bash_execution.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go), [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go), [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go), and [`types.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/types.go):

- **Shell-mode border accent:** `isBashModeText` detects any editor buffer starting with `!`. In `App.View()`, the horizontal separator above the editor switches from `pal.BorderFg` to `pal.BashModeFg`, loaded from Pi's `"bashMode"` theme token (`DefaultPalette` fallbacks `#5EB286` dark / `#40976C` light).
- **Command parsing and submission guards:** `parseBashInput` parses `!<cmd>` (`excluded = false`, output added to model context) and `!!<cmd>` (`excluded = true`, output excluded from model context), trimming surrounding whitespace.
  - Empty command (`!` or `!!` followed only by whitespace): no RPC frame is sent; notifies `"Shell command is empty: type a command after ! or !!"`.
  - Command already running (`a.bashActive != nil`): restores `promptText` into the editor and notifies `"A shell command is still running: press Esc to cancel it"`.
- **Tracked transcript block and live streaming:** `submitBashLocked` calls `finalizeStreamingLocked()`, creates a `bashExecEntry{running: true}`, appends it as a tracked `textBlock` (`appendBashEntryLocked`) so it reflows on width changes and recolors on theme switches, sets `a.bashActive`, clears editor state, and runs RPC `bash` (`{"command": command, "excludeFromContext": excluded}`) in a detached goroutine off `a.sendCh`. While running, `handleRPCEvent` routes `bash_execution_update` events (`{"delta": ...}`, emitted by [`agent-session.ts`](../../forks/pi/packages/coding-agent/src/core/agent-session.ts#L7266)) to `handleBashDelta`, appending to `a.bashActive.output` and refreshing the `textBlock`.
- **Abort (`Esc`) and completion:** Pressing `Esc` while `a.bashActive` is running marks `entry.cancelled = true`, refreshes the block immediately, and sends RPC `abort_bash` on `a.sendCh`. When the `bash` RPC returns, `handleBashDone` updates final output (if non-empty), `exitCode`, `cancelled`, or `errText`, clears `a.bashActive` if it still matches `m.entry`, and refreshes `e.tb`. If the user switched or reset sessions mid-command, `hydrateMessagesLocked` already cleared `a.bashActive`, so a late `bashDoneMsg` leaves the new transcript untouched.
- **Rendering and resume hydration:** `renderBashExecutionLocked` draws `$ <command>` in bold `pal.BashModeFg`, an optional `[excluded from context]` line for `!!`, the newest `bashPreviewLines` (20) output lines with a `… N earlier lines hidden` note above them when truncated, and a status line (`running… (Esc cancels)`, `cancelled`, bold `error: <msg>`, bold `exit <N>` for non-zero exits in `bashErrorColor`, or `exit 0`). [`rpc.TranscriptMessage.UnmarshalJSON`](../../yolo-packs/pi-native-tui/src/internal/rpc/types.go) decodes `role == "bashExecution"` fields (`command`, `output`, `exitCode`, `cancelled`, `excludeFromContext`), and `hydrateMessagesLocked` restores persisted shell blocks on `/resume`.

---

## Quick session slash commands

Quick session commands live in [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go), [`autocomplete.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go), [`helpers.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/helpers.go), and [`types.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/types.go):

- **Registration and parsing:** All six commands (`copy`, `name`, `session`, `export`, `quit`, `hotkeys`) are registered with descriptions in `builtinSlashCommands`. `parseQuickSessionCommand` matches exact command words and trims any trailing argument; `runQuickSessionCommand` runs local actions immediately and wraps RPC actions in `quickRPC` (which guards against `client == nil` without panicking) returning a `quickSessionMsg`.
- **Command contracts:**
  - **`/copy`:** Calls `Client.GetLastAssistantText` (`get_last_assistant_text`). When non-empty, copies via `tea.SetClipboard(text)` (OSC 52) and notifies `"Copied last assistant message"`; when empty or `null`, notifies `"No assistant message to copy"`.
  - **`/name [title]`:** With no argument, notifies `"Session name: <current>"` if named or `"Usage: /name <title>"` if unnamed without sending an RPC call. With an argument, calls `Client.SetSessionName` (`set_session_name`), updates `a.sessionState.SessionName`, and notifies `"Session named: <title>"`.
  - **`/session`:** Calls `Client.GetSessionStats` (`get_session_stats` → `rpc.SessionStats`) and opens a dismissible `infoPanel` displaying session name, ID, file path, message and tool counts, token totals with cache read/write, and cost (`$%.4f`).
  - **`/export [path]`:** Calls `Client.ExportHTML` (`export_html`, omitting `outputPath` when empty so Pi selects its default path) and notifies `"Exported session: <path>"`.
  - **`/quit`:** Returns `tea.Quit` directly, matching `Ctrl+D`.
  - **`/hotkeys`:** Opens a dismissible `infoPanel` titled `"Keyboard shortcuts"` rendering grouped shortcut descriptions.
- **Info-panel overlay (`infoPanel`):** Centered modal box (`width` clamped to `44..100` columns and terminal width) styled with `pal.AccentFg`, `pal.MutedFg`, and `pal.BorderFg`. Closes on `Esc` or `q`; scrolls with `Up`/`k`, `Down`/`j`, `PgUp`/`PgDn` (8-line step), `Home`, and `End`.

---

## Known parity limits

These verified behaviors remain intentional limits or tracked follow-ups and must carry forward when this design graduates into [`docs/reference/native-tui-daily-driver.md`](../reference/native-tui-daily-driver.md):

1. **Unscoped client-side backward model cycling:** `Ctrl+Shift+P` and `Alt+P` cycle over all models returned by `get_available_models` rather than Pi core's `--models` scoped subset (which forward `Ctrl+P` / `cycle_model` respects), because `rpc-mode.ts` `cycle_model` takes no direction parameter.
2. **Static `/hotkeys` table pending custom keybindings:** `hotkeyGroups` in [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go#L205-L244) is a static table that omits shortcuts added in parallel commits (`Shift+Tab`, `Ctrl+T`, `Ctrl+Shift+P`/`Alt+P`, `Alt+Enter`, `Alt+Up`, `Esc` abort, `!`/`!!`) and does not read `<agentDir>/keybindings.json`. Dynamic keybinding resolution and `/hotkeys` reflection are tracked by `item-native-tui-custom-keybindings` in [power-user navigation design](native-tui-power-user-navigation.md).
3. **Optimistic local streaming queue mirror:** `queuedSteer` and `queuedFollowUp` are updated optimistically on submit and cleared on `agent_end` or `Alt+Up`; outbound `steer`, `follow_up`, and `clear_queue` calls on `a.sendCh` discard RPC response payloads and errors rather than reconciling mid-turn consumption or surfacing failed queue calls.
4. **Deferred welcome-header refresh after `/name`:** `handleQuickSessionMsg` updates `a.sessionState.SessionName` and `a.notifyText` without calling `a.redrawWelcomeHeaderLocked()`, so the scrollable welcome header's `session:` row reflects the new name on the next header redraw (resize, theme change, or model cycle).
5. **`Ctrl+T` override reset and `!`/`!!` precedence during streaming:** `Ctrl+T` calls `rerenderTranscriptLocked(true)`, which clears local per-group/per-card click-expansion overrides while preserving `!FollowEnd` scroll anchoring. Submitting `!cmd` or `!!cmd` while `a.isStreaming` is true runs RPC `bash` directly rather than queueing as steer/follow-up.

---

## Pure-decision / effectful-shell split and one-writer rules

| Mechanism | Pure decision layer | Effectful shell |
| :--- | :--- | :--- |
| Streaming queue | `queuedStripLinesLocked`, `firstLine`, `computeViewportHeightLocked` | `handleEditorKey` (`Enter`, `Alt+Enter`, `Alt+Up`, `Esc`), `handleRPCEvent` (`agent_end`), `enqueueSend` (`steer`, `follow_up`, `clear_queue`, `abort`) |
| Model & thinking shortcuts | `rpcResultErr`, `isNullData`, `parseThinkingCommand`, `previousModel`, `buildThinkingPickerItems`, `visibleCardsLocked` | `cycleThinkingCmdLocked`, `setThinkingCmdLocked`, `cycleModelCmdLocked`, `cycleModelBackwardCmdLocked`, `handleThinkingChanged`, `handleModelCycled`, `rerenderTranscriptLocked` |
| Direct shell mode | `parseBashInput`, `isBashModeText`, `renderBashExecutionLocked`, `bashErrorColor`, `rpc.TranscriptMessage.UnmarshalJSON` | `submitBashLocked`, `abortBashLocked`, `handleBashDelta`, `handleBashDone`, `appendBashEntryLocked`, detached `bash` RPC goroutine |
| Quick session commands | `parseQuickSessionCommand`, `newSessionStatsPanel`, `newHotkeysPanel`, `infoPanel.View` | `runQuickSessionCommand`, `quickRPC`, `handleQuickSessionMsg`, `handleInfoPanelKey`, `rpc.Client` helpers (`GetLastAssistantText`, `SetSessionName`, `GetSessionStats`, `ExportHTML`) |

### One-writer rules

| State | Single writer | Concurrency / ordering rule |
| :--- | :--- | :--- |
| `App.queuedSteer`, `App.queuedFollowUp` | `App` under `a.mu` (`handleEditorKey` submit / `Alt+Up`, `handleRPCEvent` `agent_end`) | Serialized on Bubble Tea's `Update` loop; outbound `steer`/`follow_up`/`clear_queue` run asynchronously on `a.sendCh`. |
| `App.showThinking` | `handleEditorKey` (`ctrl+t`) under `a.mu` | Immediately followed by `rerenderTranscriptLocked(true)` under the same lock acquisition. |
| `App.sessionState.Model`, `App.sessionState.ThinkingLevel`, `App.sessionState.SessionName` | `App` under `a.mu` (`handleModelCycled`, `handleThinkingChanged`, `handleQuickSessionMsg`, `handleSessionHydrated`, picker confirm) | Never mutated from RPC goroutines; every RPC result arrives via a typed `tea.Msg`. |
| `App.bashActive` and active `bashExecEntry` fields | `App` under `a.mu` (`submitBashLocked`, `abortBashLocked`, `handleBashDelta`, `handleBashDone`, `hydrateMessagesLocked`) | At most one active shell command at a time; detached `bash` goroutine never touches `bashExecEntry` directly and reports solely through `bashDoneMsg`. |
| `App.infoPanel` | `App` under `a.mu` (`runQuickSessionCommand`, `handleQuickSessionMsg`, `handleInfoPanelKey`) | Dismissed solely on `Esc` or `q` (or overwritten by opening another panel). |

---

## Edge cases, failure modes, and forbidden behavior

- **Degenerate inputs:** Whitespace-only input while streaming is a no-op; bare `!` or `!!` shows an empty-command notice without calling RPC `bash`; bare `/name` inspects or prints usage without mutating; `/copy` with `null` or empty assistant text notifies instead of writing an empty clipboard; `previousModel` with 0 or 1 models returns `false` and shows `"Only one model available"`; `buildThinkingPickerItems` with an empty level list falls back to the five standard levels (`off`, `minimal`, `low`, `medium`, `high`).
- **Disconnected RPC client (`a.cfg.Client == nil`):** None of the four mechanisms panic when the client is nil, though offline behavior differs by path:
  - **Streaming queue ([`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):** `Enter` (`steer`), `Alt+Enter` (`follow_up`), `Alt+Up` (`clear_queue`), and `Esc` (`abort`) skip the outbound RPC call without an error notice; local queue state still updates on submit, and `Alt+Up` still restores queued lines into the editor and clears the local queue.
  - **Model and thinking shortcuts ([`model_thinking.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking.go), [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)):** `Shift+Tab`, `/thinking <level>`, `Ctrl+P`, and `Ctrl+Shift+P`/`Alt+P` surface a typed error notice (`errRPCNotConnected`); bare `/thinking` opens the picker populated with the five default levels (reporting `errRPCNotConnected` only when a level is confirmed); `Ctrl+T` toggles thinking visibility locally.
  - **Direct shell mode ([`bash_execution.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution.go)):** `!`/`!!` submission reports `error: no RPC backend` inside the `bashExecution` transcript block via `bashDoneMsg` and clears `a.bashActive`; `Esc` still marks an active block cancelled locally and skips `abort_bash`.
  - **Quick session commands ([`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go)):** RPC-backed commands (`/copy`, `/name <title>`, `/session`, `/export`) return a typed `quickSessionMsg` error surfaced with the command's notice prefix (`Copy failed: …`, `Rename failed: …`, `Session stats unavailable: …`, `Export failed: …`); `/quit`, `/hotkeys`, and bare `/name` run locally.
- **RPC errors and defaults:** Backward model cycling enforces a `5 s` RPC timeout; direct shell output preview caps at `20` lines (`bashPreviewLines`); `showThinking` defaults to `true`. Unsuccessful RPC responses on live connections surface the same prefixed status notices, `thinkingChangedMsg`/`modelCycledMsg` notices, or `bashExecution` error lines (while streaming-queue `sendCh` calls discard responses as noted in [Known parity limits](#known-parity-limits)).
- **Session reset during in-flight shell command:** `hydrateMessagesLocked` sets `a.bashActive = nil`, so a `bashDoneMsg` arriving after `/new` or `/resume` records completion on the orphaned struct without touching the active transcript.
- **Forbidden behavior:** Never block Bubble Tea's `Update` loop on synchronous RPC calls; never run long-lived RPC `bash` on `a.sendCh` where it would block `abort_bash`; never forward `Ctrl+P` into the editor when autocomplete is closed; never allow `Alt+Up` to discard non-empty editor draft text; never re-arm `FollowEnd` when `Ctrl+T` re-renders a scrolled-up transcript; never hardcode ANSI colors where `ThemePalette` tokens apply.

---

## What done looks like

Verified at `65f9d7f3b7` with 43 focused Go `-race` tests across [`streaming_queue_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/streaming_queue_test.go), [`model_thinking_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/model_thinking_test.go), [`bash_execution_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/bash_execution_test.go), and [`quick_session_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session_test.go):

1. While streaming, `Enter` dispatches `steer` and `Alt+Enter` dispatches `follow_up` with a visible queued strip above the editor; `Alt+Up` restores queued lines into an empty editor via `clear_queue` (ignoring non-empty editors); `Esc` aborts via `abort`; `agent_end` clears the strip; slash commands and idle submits work unchanged.
2. `Shift+Tab` cycles thinking level via `cycle_thinking_level`, `Ctrl+T` toggles thinking cards without breaking scroll anchoring, `/thinking` opens the thinking picker and `/thinking <level>` sets the level directly, `Ctrl+P` keeps autocomplete precedence and cycles forward via `cycle_model` when closed, and `Ctrl+Shift+P` / `Alt+P` cycle backward client-side via `get_available_models` + `set_model`.
3. `!cmd` and `!!cmd` tint the editor border with `bashMode`, run RPC `bash` with `excludeFromContext` set appropriately, stream `bash_execution_update` deltas, render bounded 20-line `bashExecution` blocks (with `[excluded from context]` badge and error-colored non-zero exits), restore persisted blocks on `/resume`, and abort on `Esc` via `abort_bash`.
4. `/copy`, `/name`, `/session`, `/export`, `/quit`, and `/hotkeys` appear in slash autocomplete and execute their respective RPC calls or local overlays with theme-consistent styling and clear error reporting.

**Graduation candidate:** This design is `stage: BUILT` with zero open questions and is ready to graduate into [the native TUI daily driver reference](../reference/native-tui-daily-driver.md) via `system-doc` (retaining [Known parity limits](#known-parity-limits)).

---

## Decision Ledger

All entries below record designer and operator design decisions (not owner rulings; the owner may overturn any row). Zero open questions remain.

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | Wire streaming `Enter` (`steer`), `Alt+Enter` (`follow_up`, removed from editor `InsertNewline` while keeping `Shift+Enter` and `Ctrl+J`), `Alt+Up` empty-editor dequeue (`clear_queue`), `Esc` turn abort (`abort`), and an optimistic local queued-message strip (`queuedSteer`/`queuedFollowUp`) above the editor cleared on `agent_end` (designer/operator decision; structural fix). | 2026-12-23 | [Streaming steer and follow-up queueing](#streaming-steer-and-follow-up-queueing), [Known parity limits](#known-parity-limits) | ✅ |
| D2 | Preserve `Ctrl+P` autocomplete-up precedence when autocomplete is open and dispatch RPC `cycle_model` forward when closed (never forwarding `ctrl+p` to the editor); bind both `Ctrl+Shift+P` and `Alt+P` to client-side backward cycling (`get_available_models` + `set_model` + `get_state`) rather than extending `forks/pi` RPC `cycle_model`; wire `Shift+Tab`, `Ctrl+T` (`showThinking` filter), and `/thinking [level]` to existing thinking RPCs (designer decision; owner may overturn; structural fix). | 2026-12-23 | [Fast model and thinking shortcuts](#fast-model-and-thinking-shortcuts), [Known parity limits](#known-parity-limits) | ✅ |
| D3 | Implement `!` (in-context) and `!!` (`excludeFromContext: true`) direct shell execution over existing RPC `bash`, `abort_bash`, and `bash_execution_update`, running `bash` in a detached goroutine off `a.sendCh` so `Esc` abort is never head-of-line blocked, tracking `bashActive *bashExecEntry` as a reflowable `textBlock` with a 20-line preview window and `bashMode` theme border accent, and hydrating `role: "bashExecution"` entries on resume (designer/operator decision; structural fix). | 2026-12-23 | [Direct shell execution mode (`!` and `!!`)](#direct-shell-execution-mode--and-), [Pure-decision / effectful-shell split and one-writer rules](#pure-decision--effectful-shell-split-and-one-writer-rules) | ✅ |
| D4 | Add `/copy`, `/name`, `/session`, `/export`, `/quit`, and `/hotkeys` to built-in slash autocomplete backed by typed `internal/rpc` helpers (`get_last_assistant_text`, `set_session_name`, `get_session_stats`, `export_html`) and a theme-styled scrollable `infoPanel` modal overlay, keeping `/hotkeys` static until `item-native-tui-custom-keybindings` lands dynamic `<agentDir>/keybindings.json` resolution (designer/operator decision; structural fix). | 2026-12-23 | [Quick session slash commands](#quick-session-slash-commands), [Known parity limits](#known-parity-limits) | ✅ |
