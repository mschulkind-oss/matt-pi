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



### Add fast model and thinking shortcuts (`Shift+Tab`, `Ctrl+T`, `Ctrl+P`, `/thinking`)

Wire Pi core's daily-driver model and thinking shortcuts in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to existing RPC commands (`cycle_thinking_level`, `set_thinking_level`, `get_available_thinking_levels`, `cycle_model`, `get_available_models`, `set_model`, `get_state`).

<!-- tillr: item id="item-native-tui-model-and-thinking-shortcuts" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** `Shift+Tab` calls RPC `cycle_thinking_level`, updates local `sessionState.ThinkingLevel`, and displays a brief status notice (`Thinking: <level>`); if the active model does not support reasoning, it displays the RPC error/notice cleanly without crashing.
- **c2:** `Ctrl+T` toggles thinking-block visibility (`showThinking`, default `true`) across the transcript and re-renders existing activity/thinking blocks in place while preserving `!FollowEnd` scroll anchoring.
- **c3:** Model cycling and autocomplete precedence (designer decisions; the owner may overturn):
  - While autocomplete is active (`a.autocomplete.Active && len(a.autocomplete.Items) > 0`), `Ctrl+P` keeps its existing autocomplete-selection-up behavior; when autocomplete is closed, `Ctrl+P` calls existing RPC `cycle_model` (forward, respecting core's `--models` scope), updates `sessionState.Model` and `sessionState.ThinkingLevel` from the response (or shows a brief notice without crashing when `data` is `null`), and does not forward `ctrl+p` to the editor.
  - Backward model cycling binds both `"ctrl+shift+p"` (Bubble Tea v2's `KeyPressMsg.String()` for `Shift+Ctrl+P`, disambiguated automatically by Bubble Tea v2's built-in `modifyOtherKeys` / Kitty `KittyDisambiguateEscapeCodes` renderer setup) and `"alt+p"` as a legacy-terminal and Windows/WSL fallback (matching Pi core's `app.model.cycleBackward` fallback). Because existing RPC `cycle_model` takes no `direction` parameter and this item does not extend `forks/pi` RPC protocols, backward cycling is implemented client-side with existing `get_available_models` + `set_model`: locate `sessionState.Model` in the returned list, wrap to the previous model (or show a brief notice and no-op if fewer than two models are available), call `set_model`, update `sessionState.Model` (and sync `sessionState.ThinkingLevel` via `get_state` if available), and display a brief status notice. This client-side backward cycle operates over all available models (`get_available_models`) rather than core's `--models` scoped list.
  - `Up`/`Down` continue to navigate autocomplete (when active) and editor lines cleanly without triggering model cycling.
- **c4:** `/thinking` is registered in `builtinSlashCommands()`: `/thinking <level>` calls `set_thinking_level`, and bare `/thinking` opens a filterable picker of `get_available_thinking_levels` (highlighting the current level).
- **c5:** Focused Go unit tests cover `Shift+Tab`, `Ctrl+T` (with scroll-anchor preservation), `Ctrl+P` (both autocomplete-active precedence and forward `cycle_model` when closed), `"ctrl+shift+p"` and `"alt+p"` backward cycling (wraparound and `<2` models edge case), and `/thinking`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add direct shell execution mode (`!` and `!!`)

Support Pi core's `! <cmd>` (run shell command and include output in conversation context) and `!! <cmd>` (run shell command excluded from context) in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` using existing RPC `bash` and `abort_bash` commands.

<!-- tillr: item id="item-native-tui-direct-bash-mode" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** Submitting editor text starting with `!!` strips `!!` and calls RPC `bash` with `{"command": cmd, "excludeFromContext": true}`; submitting text starting with single `!` strips `!` and calls RPC `bash` with `{"command": cmd, "excludeFromContext": false}`. Empty `!` / `!!` (whitespace only) is a no-op with a brief notice.
- **c2:** While the editor starts with `!` or `!!`, the editor border/prompt visually indicates shell mode (matching Pi core's bash-mode accent cue using active theme tokens).
- **c3:** Running and completed bash commands render as styled `bashExecution` transcript blocks (showing `$ <command>`, excluded-from-context badge when `!!`, output lines, exit code / error styling on non-zero exit), and `loadTranscriptLocked` also renders persisted `bashExecution` messages when resuming a session.
- **c4:** Pressing `Esc` while a direct bash command is running dispatches RPC `abort_bash` and marks the block cancelled.
- **c5:** Focused Go unit tests cover `!` vs `!!` RPC framing, `bashExecution` rendering (live, exit 0, non-zero exit, resumed transcript), and `Esc` → `abort_bash`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Wire quick session slash commands (`/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`)

Add the remaining high-frequency built-in Pi slash commands to `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so users do not need to drop back to classic Pi for routine session operations.


