---
title: Native TUI Daily-Driver Streaming, Shortcuts, Shell Mode, and Quick Session Commands
status: settled
stage: DESIGN
created: 2026-12-23
---

# Native TUI Daily-Driver Streaming, Shortcuts, Shell Mode, and Quick Session Commands

## Goal

Close the highest-frequency daily-driver functional gaps between Pi core (`forks/pi/packages/coding-agent`) and `pi-native-tui` (`yolo-packs/pi-native-tui/src/`) by wiring up RPC capabilities that **already exist** in `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`:

1. Steering and follow-up message queueing while the assistant is streaming (plus dequeue with `Alt+Up` and queue preview above the editor).
2. Fast keyboard shortcuts for thinking level (`Shift+Tab`, `Ctrl+T`, `/thinking`) and model cycling (`Ctrl+P` / `Shift+Ctrl+P`).
3. Direct shell execution mode (`!` added to context, `!!` silent/excluded from context) with `bashExecution` transcript rendering and `Esc` abort.
4. High-frequency session slash commands (`/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`).

## Non-goals

- Do not invent new RPC protocols where `rpc-mode.ts` already defines `steer`, `follow_up`, `clear_queue`, `cycle_model`, `cycle_thinking_level`, `set_thinking_level`, `bash`, `abort_bash`, `get_last_assistant_text`, `set_session_name`, `get_session_stats`, and `export_html`.
- Do not change drag-to-select clipboard copy, `Alt+M` mouse toggle, or the 3-mode activity keybindings (`Ctrl+I`, `Ctrl+O`, `Ctrl+Shift+I`, `Ctrl+Shift+O`).

## Invariants and One-Writer Rules

- **Streaming queue state:** `App` owns `queuedSteer []string` and `queuedFollowUp []string` under `a.mu`, mirrored from local submissions and cleared on `agent_end`, `clear_queue`, or `Alt+Up` dequeue; outbound RPC calls (`steer`, `follow_up`, `clear_queue`) run asynchronously on `a.sendCh` so the Bubble Tea loop never blocks.
- **Bash execution state:** `App` owns `bashRunning bool` and the active bash transcript block under `a.mu`; pressing `Esc` while `bashRunning` sends `abort_bash` rather than `abort`.
- **Theme consistency:** Queued-message indicators, `bashExecution` blocks, and `/session` / `/hotkeys` panels consume the active `ThemePalette` tokens rather than hardcoded ANSI colors.

## Work Streams

### Add streaming steer and follow-up queueing (`Enter`, `Alt+Enter`, `Alt+Up`)

Match Pi core's streaming input behavior in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` and `internal/rpc/` so users can steer or queue follow-up messages while the agent is actively responding instead of sending raw `prompt` calls.

<!-- tillr: item id="item-native-tui-streaming-steer-and-followup" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-full-session-visual-parity-gate" -->

- **c1:** While the agent is streaming (`a.isStreaming` / `agent_start`..`agent_end`), pressing `Enter` on non-empty non-slash editor text dispatches RPC `steer` (`{"type":"steer","message":...}`), and pressing `Alt+Enter` dispatches RPC `follow_up` (`{"type":"follow_up","message":...}`), appending the queued message to a compact queued-messages strip above the editor showing `Steering:` / `Follow-up:` entries and `Alt+↑ to edit` hint.
- **c2:** Pressing `Alt+Up` while the editor is empty (and queued messages exist) calls RPC `clear_queue` and restores the queued text back into the editor for editing; pressing `Esc` while streaming continues to abort the turn (`abort`) and clears stale queue display on `agent_end`.
- **c3:** When idle (`!a.isStreaming`), `Enter` and `Alt+Enter` submit normal `prompt` calls unchanged; slash commands (`/model`, `/theme`, `/abort`, etc.) still execute locally while streaming.
- **c4:** Focused Go unit tests verify `steer` vs `follow_up` RPC framing during streaming, queued-message strip rendering, `Alt+Up` dequeue + `clear_queue`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add fast model and thinking shortcuts (`Shift+Tab`, `Ctrl+T`, `Ctrl+P`, `/thinking`)

Wire Pi core's daily-driver model and thinking shortcuts in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to existing RPC commands (`cycle_thinking_level`, `set_thinking_level`, `cycle_model`).

<!-- tillr: item id="item-native-tui-model-and-thinking-shortcuts" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-streaming-steer-and-followup" -->

- **c1:** `Shift+Tab` calls RPC `cycle_thinking_level`, updates local `sessionState.ThinkingLevel`, and displays a brief status notice (`Thinking: <level>`); if the active model does not support reasoning, it displays the RPC error/notice cleanly without crashing.
- **c2:** `Ctrl+T` toggles thinking-block visibility (`showThinking`, default `true`) across the transcript and re-renders existing activity/thinking blocks in place while preserving `!FollowEnd` scroll anchoring.
- **c3:** `Ctrl+P` calls RPC `cycle_model` (forward) and `Shift+Ctrl+P` cycles backward through available/scoped models (updating `sessionState.Model` and showing a brief notice), while `Up`/`Down` continue to navigate prompt history cleanly.
- **c4:** `/thinking` is registered in `builtinSlashCommands()`: `/thinking <level>` calls `set_thinking_level`, and bare `/thinking` opens a filterable picker of `get_available_thinking_levels` (highlighting the current level).
- **c5:** Focused Go unit tests cover `Shift+Tab`, `Ctrl+T` (with scroll-anchor preservation), `Ctrl+P` / `Shift+Ctrl+P`, and `/thinking`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add direct shell execution mode (`!` and `!!`)

Support Pi core's `! <cmd>` (run shell command and include output in conversation context) and `!! <cmd>` (run shell command excluded from context) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` using existing RPC `bash` and `abort_bash` commands.

<!-- tillr: item id="item-native-tui-direct-bash-mode" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-streaming-steer-and-followup" -->

- **c1:** Submitting editor text starting with `!!` strips `!!` and calls RPC `bash` with `{"command": cmd, "excludeFromContext": true}`; submitting text starting with single `!` strips `!` and calls RPC `bash` with `{"command": cmd, "excludeFromContext": false}`. Empty `!` / `!!` (whitespace only) is a no-op with a brief notice.
- **c2:** While the editor starts with `!` or `!!`, the editor border/prompt visually indicates shell mode (matching Pi core's bash-mode accent cue using active theme tokens).
- **c3:** Running and completed bash commands render as styled `bashExecution` transcript blocks (showing `$ <command>`, excluded-from-context badge when `!!`, output lines, exit code / error styling on non-zero exit), and `loadTranscriptLocked` also renders persisted `bashExecution` messages when resuming a session.
- **c4:** Pressing `Esc` while a direct bash command is running dispatches RPC `abort_bash` and marks the block cancelled.
- **c5:** Focused Go unit tests cover `!` vs `!!` RPC framing, `bashExecution` rendering (live, exit 0, non-zero exit, resumed transcript), and `Esc` → `abort_bash`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Wire quick session slash commands (`/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`)

Add the remaining high-frequency built-in Pi slash commands to `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so users do not need to drop back to classic Pi for routine session operations.

<!-- tillr: item id="item-native-tui-quick-session-commands" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-model-and-thinking-shortcuts" -->

- **c1:** `/copy` calls RPC `get_last_assistant_text`, writes the text to the terminal clipboard via `tea.SetClipboard` (OSC-52), and shows `"Copied last assistant message"` (or `"No assistant message to copy"` when empty).
- **c2:** `/name <title>` calls RPC `set_session_name` with the trimmed argument and updates the local session title / notice (bare `/name` reports usage or current session name without mutating).
- **c3:** `/session` calls RPC `get_session_stats` and displays a formatted summary (session ID/name, message counts, token totals, cache read/write, and cost) as a dismissible overlay or transcript notice; `/export [path]` calls RPC `export_html` (passing `outputPath` when provided) and notifies the exported file path.
- **c4:** `/quit` exits `pi-native-tui` cleanly (identical to `Ctrl+D` on empty editor), and `/hotkeys` opens a dismissible (`Esc`/`q`) keyboard-shortcuts overlay listing all active `pi-native-tui` keybindings grouped by category. All six commands appear in `/` autocomplete with descriptions.
- **c5:** Focused Go unit tests verify all six commands (happy paths + empty/error edge cases) and autocomplete registration, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.
