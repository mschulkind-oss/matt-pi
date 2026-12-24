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

Wire Pi core's session-tree navigation and forking workflows in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` to existing RPC commands (`get_tree`, `get_fork_messages`, `fork`, `clone`).

<!-- tillr: item id="item-native-tui-tree-and-fork-overlays" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-quick-session-commands" -->

- **c1:** `/tree` calls RPC `get_tree` and opens a filterable, vertically scrolling tree overlay showing branch indentation, active-leaf marker, timestamps/labels, and filter modes (`default`, `user-only`, `all` cycled via keybinding); selecting an entry navigates/switches branch cleanly and reloads the transcript.
- **c2:** `/fork` calls RPC `get_fork_messages` and opens a filterable picker of prior user messages; confirming calls RPC `fork` (`{"entryId": id}`), reloads the forked session transcript, and prefills the returned `text` into the editor (if non-empty) unless `cancelled: true`.
- **c3:** `/clone` calls RPC `clone` and displays a confirmation notice (or cancellation notice if `cancelled: true`) while updating `sessionState`. All three commands are registered in `builtinSlashCommands()`.
- **c4:** Focused Go unit tests verify tree rendering/filtering/selection, `/fork` prefill and cancellation, and `/clone`, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add in-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt jumping

Allow users to search long scrollback transcripts and jump between user prompts in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` without breaking O(1) streaming or scroll anchoring.

<!-- tillr: item id="item-native-tui-transcript-search-and-jump" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-quick-session-commands" -->

- **c1:** Pressing `Ctrl+F` (or submitting `/search [query]`) opens a compact search bar above the editor that performs case-insensitive substring matching across plain-text viewport lines, displays match count (`3/17` or `0 matches`), highlights matching spans using active theme colors, and scrolls the viewport to center the active match (`!FollowEnd`).
- **c2:** While search is active, `Enter` / `Ctrl+N` advances to the next match, `Shift+Enter` / `Ctrl+P` jumps to the previous match, and `Esc` closes search and clears highlights while keeping the current scroll position.
- **c3:** Prompt-to-prompt jumping (`PgUp`/`PgDn` or `Alt+PgUp`/`Alt+PgDn` / Pi core `tui.altScreen.previousPrompt` & `nextPrompt` bindings) jumps directly to the previous or next user-message block in the transcript, clamping cleanly at the first/last prompt.
- **c4:** Focused Go unit tests cover search matching, next/prev wraparound, `Esc` cleanup, empty-transcript edge cases, and prompt-to-prompt jump bounds, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Add external editor (`Ctrl+G`) and clipboard image paste (`Ctrl+V`)

Close the two remaining editor input gaps in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` using pure Go + standard platform tools (no CGo).

<!-- tillr: item id="item-native-tui-external-editor-and-image-paste" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-quick-session-commands" -->

- **c1:** Pressing `Ctrl+G` writes the current editor text to a temporary `.md` file, invokes `$VISUAL` (falling back to `$EDITOR`, then `vi`) via `tea.ExecProcess` so terminal raw mode and mouse capture suspend and resume cleanly, loads the saved file contents back into `Editor`, and removes the temp file; non-zero editor exit leaves prior editor text untouched with a notice.
- **c2:** Pressing `Ctrl+V` probes the system clipboard for an image (`wl-paste --type image/png`, `xclip -selection clipboard -t image/png -o`, or `pbpaste` / `osascript` on macOS, injected via a testable interface), base64-encodes the image (`mimeType` + `data`), attaches it to a pending-images list shown as a removable pill above the editor (e.g. `[image #1 · 42 KB]`), and includes `images: [...]` in the next RPC `prompt` / `steer` / `follow_up` call before clearing pending attachments.
- **c3:** When no image is on the clipboard (or clipboard tooling is unavailable), `Ctrl+V` degrades gracefully with a clear notice without blocking the UI loop.
- **c4:** Focused Go unit tests (with stubbed editor command and clipboard provider) verify round-trip `Ctrl+G` editing, error fallback, `Ctrl+V` image attachment + RPC `prompt` payload + clearing, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.

### Support custom `<agentDir>/keybindings.json` in `pi-native-tui`

Load Pi core's `<agentDir>/keybindings.json` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so user keybinding customizations apply identically across classic Pi and `pi-native-tui`.

<!-- tillr: item id="item-native-tui-custom-keybindings" paths="yolo-packs/pi-native-tui/src/" blocked_by="item-native-tui-model-and-thinking-shortcuts,item-native-tui-transcript-search-and-jump" -->

- **c1:** A pure `keybindings.go` module defines Pi core's `app.*` and `tui.altScreen.*` action IDs with their exact default key lists (matching `forks/pi/packages/coding-agent/src/core/keybindings.ts`), parses `<agentDir>/keybindings.json` on startup (supporting string or string-array overrides per action ID, normalizing key syntax like `ctrl+shift+i` / `escape`), and falls back cleanly on missing or malformed files with a debug log warning.
- **c2:** `App.handleEditorKey` dispatches mapped actions (`app.interrupt`, `app.clear`, `app.exit`, `app.model.select`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.thinking.cycle`, `app.thinking.toggle`, `app.tools.inspect`, `app.tools.expand`, `app.tools.collapseAll`, `app.tools.expandAll`, `app.message.followUp`, `app.message.dequeue`, `app.editor.external`, `app.clipboard.pasteImage`, `tui.altScreen.search`, `tui.altScreen.previousPrompt`, `tui.altScreen.nextPrompt`) through the loaded keybindings table instead of hardcoded `case` literals.
- **c3:** `/hotkeys` renders the live resolved keybindings (including any user overrides from `keybindings.json`).
- **c4:** Focused Go unit tests verify default bindings, custom overrides (single string, array, empty array to unbind), malformed JSON fallback, and `/hotkeys` reflection, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.
