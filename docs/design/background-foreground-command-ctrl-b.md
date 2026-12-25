---
title: Background Running Foreground Commands (Ctrl+B & Ctrl+Enter Auto-Background)
status: accepted
date: 2026-12-24
---

# Background Running Foreground Commands (`Ctrl+B` & `Ctrl+Enter` Auto-Background)

## Problem

When the agent runs a long foreground `bash` tool call (e.g., `go test -race ./...` taking 45s), the entire agent turn blocks until the subprocess exits:
- Queued steering messages sit waiting until the tool finishes.
- The user's only way to get the agent's attention sooner is `Esc` or `Ctrl+Enter`, which **kills** the running command and wastes the work already done.

Claude Code solves this with `Ctrl+B` to move a running foreground command into a background task without killing it, immediately unblocking the turn.

## Design

### 1. Core `bash` Yield-to-Background Seam (`forks/pi` + `forks/pi-background-tasks`)

- **Yieldable foreground `bash` execution (`forks/pi/packages/coding-agent/src/core/tools/bash.ts`):**
  - Track the currently active foreground `bash` child process handle (command string, cwd, PID, stdout/stderr log path/stream, `onYield()` callback) on the session/tool runner.
  - When `yieldForegroundBash()` is invoked:
    1. Stop waiting on the child process without sending `SIGTERM`/`SIGKILL` (keeping stdout/stderr piping into a durable task log file).
    2. Hand the live child process + log handle to `pi-background-tasks` (via a registered background-adoption hook / `adoptProcess`) with `completionPolicy: "wake"`, returning a `taskId`.
    3. Immediately resolve the foreground `bash` tool call with a clear structured tool result:
       ```
       Moved to background task <taskId> (PID <pid>, still running; will wake when complete).
       Output so far:
       <bounded partial tail>
       ```
    4. Because the tool call resolved cleanly, the agent turn immediately checks queued steering messages and continues without cancelling the command.
- **RPC + Extension API (`forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`):**
  - Add RPC command `background_running_tool` (returns `{ backgrounded: true, taskId, pid, command }` or `{ backgrounded: false }` if no backgroundable tool is active).
  - Emit a `tool_backgrounded` event (or standard `tool_execution_end` with `backgrounded: true, taskId`) so both Core TUI and `pi-native-tui` update the activity row immediately (`backgrounded -> <taskId>`).

### 2. UI Keybindings & Hints (Both Pi Core TUI and `pi-native-tui`)

- **Keybinding (`app.tools.background` = `ctrl+b`):**
  - Add `"app.tools.background": "ctrl+b"` to both `forks/pi/packages/coding-agent/src/core/keybindings.ts` and `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go`, and list it in `/hotkeys`.
  - Pressing `Ctrl+B` while a foreground `bash` tool call is active invokes `background_running_tool`: the command moves into `pi-background-tasks` (appearing in the `• Background tasks` footer widget with `completionPolicy: "wake"`), any queued steering message is immediately delivered between tool calls, and the user gets a transcript info line (`Moved bash command to background task <id>`).
- **`Ctrl+Enter` (`app.message.sendNow`) Auto-Background:**
  - When `Ctrl+Enter` is pressed while a foreground `bash` tool call is active:
    1. Automatically invoke `background_running_tool` first (moving the command to background instead of killing it!).
    2. Queue/deliver the editor prompt (and any queued steering) as a steering message so the agent sees the backgrounded tool result + the user's message immediately, without losing the running command.
    3. If no backgroundable tool is running (e.g. pure LLM streaming), keep the existing abort-and-send behavior.
- **Discoverable UI Hint:**
  - While a foreground `bash` tool call is running, show `Ctrl+B to background` in the queued/working hint strip in both Pi Core and `pi-native-tui`.

## Implementation Slices

1. **`item-core-background-foreground-bash`** — Implement yieldable foreground `bash` adoption into `pi-background-tasks` (`forks/pi/packages/coding-agent/src/core/tools/bash.ts`, `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `forks/pi-background-tasks/`) with `background_running_tool` RPC command and unit/integration tests proving a running `sleep`/`echo` command continues to completion in the background and wakes the agent while the foreground turn unblocks immediately.
2. **`item-tui-ctrl-b-and-ctrl-enter-background`** — Wire `Ctrl+B` (`app.tools.background`), `Ctrl+Enter` auto-background-before-steer, and the `Ctrl+B to background` UI hint in both Pi Core (`interactive-mode.ts`, `keybindings.ts`) and `pi-native-tui` (`app.go`, `keybindings.go`, `quick_session.go`) with Go `-race` + Node tests.
