---
title: Native TUI Power-User Navigation, Search, External Editor, Image Paste, and Custom Keybindings
status: settled
stage: DESIGN
created: 2026-12-23
---

# Native TUI Power-User Navigation, Search, External Editor, Image Paste, and Custom Keybindings

## Goal

Complete the remaining Pi-core power-user parity features in `pi-native-tui` (`yolo-packs/pi-native-tui/src/`):

1. Interactive `/tree`, `/fork`, and `/clone` session branching overlays backed by existing Pi RPC commands (`get_tree`, `get_fork_messages`, `fork`, `clone`).
2. In-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt scroll jumping.
3. External editor handoff (`Ctrl+G` → `$VISUAL`/`$EDITOR`) and clipboard image paste (`Ctrl+V` → `images[]` in RPC `prompt`).
4. User `keybindings.json` support matching Pi core's action-ID schema (`forks/pi/packages/coding-agent/src/core/keybindings.ts`).

## Non-goals

- Do not implement `/login`, `/logout`, `/share`, or Mermaid Kitty Graphics Protocol rendering in this milestone.
- Do not break offline vendored Go builds (`-mod=vendor`) or add external CGo dependencies.

## Invariants and One-Writer Rules

- **Session tree & fork transitions:** Confirming a branch or fork reloads the transcript via `get_messages` and resets `activityGroups`, `semanticEntries`, `welcomeHeader`, and `viewport.State` atomically under `a.mu`.
- **Search highlight neutrality:** Search match highlights are ephemeral view-layer overlays (like hover and selection) that never mutate `viewport.State` document lines and clear cleanly on `Esc`.
- **External editor TTY handoff:** `Ctrl+G` uses Bubble Tea's `tea.ExecProcess` so `tea.Program` cleanly releases and restores terminal raw mode and mouse capture around the child editor process.
- **Keybinding fallback safety:** Malformed or partial `<agentDir>/keybindings.json` never prevents startup; unknown action IDs are ignored, invalid key specs fall back to defaults with a logged warning, and default bindings remain intact for all unconfigured actions.

## Work Streams

### Add `/tree`, `/fork`, and `/clone` session branching overlays

Wire Pi core's session-tree inspection and session-forking workflows in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to existing RPC commands (`get_tree`, `get_fork_messages`, `fork`, `clone`).

> **Designer decision (overturnable by owner):** `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts` currently exposes `get_tree`, `get_fork_messages`, `fork`, `clone`, and `switch_session`, with no `navigate_tree` RPC command (`session.navigateTree` is bound only inside `commandContextActions` for extensions). Because this item is scoped to `yolo-packs/pi-native-tui/src/` and RPC `fork` (`runtimeHost.fork(entryId)` in `forks/pi/packages/coding-agent/src/core/agent-session-runtime.ts`) rejects non-user entries and replaces the active session with a new forked session rather than moving the active leaf within the existing session tree, silently mapping `/tree` selection to `fork` is rejected. `/tree` therefore ships here as a read-only interactive tree inspector over `get_tree`, while `/fork` and `/clone` provide full branching over existing RPCs; in-place leaf navigation belongs to a follow-up item that adds `navigate_tree` to `forks/pi` RPC. Filter cycling uses `Ctrl+O` forward (`Shift+Ctrl+O` backward) to match Pi core's `app.tree.filter.cycleForward` / `app.tree.filter.cycleBackward` defaults in `forks/pi/packages/coding-agent/src/core/keybindings.ts`.

<!-- tillr: item id="item-native-tui-tree-and-fork-overlays" paths="yolo-packs/pi-native-tui/src/" -->

- **c1:** `/tree` calls RPC `get_tree` (`{tree, leafId}`) and opens a filterable (type-to-search), vertically scrolling read-only tree overlay showing branch indentation, active-leaf marker, timestamps/labels, and filter modes (`default`, `user-only`, `all` cycled forward with `Ctrl+O` — matching Pi core `app.tree.filter.cycleForward`, and optionally backward with `Shift+Ctrl+O`); `Esc` clears the search query or closes the overlay, and pressing `Enter` on any entry is non-destructive (never calls `fork` or mutates the session), closes the overlay, and sets `notifyText` to an explicit notice explaining that in-place branch navigation is not yet exposed over Pi RPC (pointing to `/fork` to branch from a user message).
- **c2:** `/fork` calls RPC `get_fork_messages` and opens a filterable picker of prior user messages; confirming calls RPC `fork` (`{"entryId": id}`), reloads the forked session transcript and `sessionState` (via `get_state` + `get_messages` / `hydrateMessagesLocked`), and prefills the returned `text` into the editor (if non-empty) unless `cancelled: true` (which displays a cancellation notice without resetting the transcript).
- **c3:** `/clone` calls RPC `clone` and displays a confirmation notice (or cancellation notice if `cancelled: true`, or error notice on RPC failure) while updating `sessionState` via `get_state`. All three commands (`/tree`, `/fork`, `/clone`) are registered in `builtinSlashCommands()`.
- **c4:** Focused Go unit tests verify tree rendering, `Ctrl+O` filter cycling, search filtering, and the non-destructive read-only `Enter` notice, `/fork` prefill and cancellation, and `/clone`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add in-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt jumping

Allow users to search long scrollback transcripts and jump between user prompts in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` without breaking O(1) streaming or scroll anchoring.



### Add external editor (`Ctrl+G`) and clipboard image paste (`Ctrl+V`)

Close the two remaining editor input gaps in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` using pure Go + standard platform tools (no CGo).



### Support custom `<agentDir>/keybindings.json` in `pi-native-tui`

Load Pi core's `<agentDir>/keybindings.json` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so user keybinding customizations apply identically across classic Pi and `pi-native-tui`.

<!-- tillr: item id="item-native-tui-custom-keybindings" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-model-and-thinking-shortcuts" -->

- **c1:** A pure `keybindings.go` module defines Pi core's `app.*` and `tui.altScreen.*` action IDs with their exact default key lists (matching `forks/pi/packages/coding-agent/src/core/keybindings.ts`), parses `<agentDir>/keybindings.json` on startup (supporting string or string-array overrides per action ID, normalizing key syntax like `ctrl+shift+i` / `escape`), and falls back cleanly on missing or malformed files with a debug log warning.
- **c2:** `App.handleEditorKey` dispatches mapped actions (`app.interrupt`, `app.clear`, `app.exit`, `app.model.select`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.thinking.cycle`, `app.thinking.toggle`, `app.tools.inspect`, `app.tools.expand`, `app.tools.collapseAll`, `app.tools.expandAll`, `app.message.followUp`, `app.message.dequeue`, `app.editor.external`, `app.clipboard.pasteImage`, `tui.altScreen.search`, `tui.altScreen.previousPrompt`, `tui.altScreen.nextPrompt`) through the loaded keybindings table instead of hardcoded `case` literals.
- **c3:** `/hotkeys` renders the live resolved keybindings (including any user overrides from `keybindings.json`).
- **c4:** Focused Go unit tests verify default bindings, custom overrides (single string, array, empty array to unbind), malformed JSON fallback, and `/hotkeys` reflection, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.
