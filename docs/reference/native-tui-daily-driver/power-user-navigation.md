---
title: "Native TUI power-user navigation: session branching, transcript search, external editor, image paste, and custom keybindings"
status: accepted
stage: CURRENT
verified: 2026-12-26
verified_commit: 495ec28684
covers:
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go
  - yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go
  - yolo-packs/pi-native-tui/src/internal/rpc/session_branch.go
  - forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts
  - forks/pi/packages/coding-agent/src/core/keybindings.ts
  - forks/pi/packages/tui/src/keybindings.ts
tags: [pi, tui, native-tui, session-tree, search, external-editor, clipboard, keybindings, reference]
summary: "Read-only /tree inspector and /fork /clone branching overlays, ephemeral Ctrl+F /search transcript search and prompt-to-prompt jumping, Ctrl+G external editor handoff, CGo-free Ctrl+V PNG image paste, and Pi-compatible keybindings.json with dynamic /hotkeys."
vantage:
  status-chip: true
---

# Native TUI power-user navigation

**Status:** Verified 2026-12-26 against `495ec28684`.

**Part of:** [Native TUI daily driver overview](README.md). **Reads with:** [Daily-driver workflows](daily-driver-workflows.md), [Compositor and transcript](compositor-and-transcript.md), [Activity presentation and mouse](activity-and-mouse.md), and [scroll stability reference](../scroll-stability.md).

---

## Invariants and one-writer rules

- **Layered key precedence with search interception and custom bindings.** `handleKeyPress` routes keys to modal overlays (`infoPanel`, remote overlays, semantic dialogs, and pickers including `pickerTree`/`pickerFork`, drawn inline by default; see [Picker style](daily-driver-workflows.md)) before `handleEditorKey`. Inside `handleEditorKey`, when `a.search.active` is true, `handleTranscriptSearchKeyLocked` runs ahead of the main action switch; otherwise `handleEditorKey` dispatches the 19 configurable editor actions (`kbDispatchedActions`) through `a.kb.hit(keyStr, action)`, preserving autocomplete precedence on `up`/`app.model.cycleForward`, `down`/`ctrl+n`, and `tab`, and popping the last pending image on empty-editor `backspace`.
- **Atomic session reload on `/fork`.** `reloadSessionTranscriptCmd` fetches `get_state` and `get_messages` off the `Update` loop and delivers `sessionHydratedMsg{reset: true}`. `handleSessionHydrated` acquires `a.mu` once and calls `hydrateMessagesLocked` to reset `streamingText`, `streamingBlock`, `textBlocks`, `isStreaming`, `toolCards`, `toolCardIdx`, `activityGroups`, `semanticEntries`, `userMessages`, `bashActive`, `welcomeLines`, and `viewport.State` atomically. If either RPC fails, the existing transcript remains intact.
- **View-layer search highlight neutrality.** `App.View()` applies `transcriptSearchHighlights` and `highlightSearchLine` ephemerally to `a.vp.VisibleSlice(vh)` before selection and hover highlights. `viewport.State` document lines are never mutated, and scanning runs only on search keystrokes so O(1) streaming append cost is preserved.
- **TTY-safe external editor handoff and CGo-free clipboard paste.** `startExternalEdit` suspends Bubble Tea through `tea.ExecProcess` so raw mode and mouse capture are cleanly released and restored around the child editor, and `finishExternalEditLocked` always deletes the temp file. `readClipboardImageCmd` probes OS clipboard binaries inside a bounded `tea.Cmd` off `Update` with zero CGo dependencies.
- **Resilient keybinding startup.** `loadKeybindingTable` runs once in `NewApp`; missing, unreadable, malformed, or partial `<agentDir>/keybindings.json` files never block startup, unknown action IDs are ignored, invalid specs fall back to defaults with `"keybindings_warning"` debug-log events, and per-scope default disjointness holds within both the 19 dispatched editor actions and the 14 `tui.altScreen.*` actions.

> [!WARNING]
> **Known deadlock paths in `handleTranscriptSearchKeyLocked` ([`transcript_search.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go)):** Re-pressing the resolved `tui.altScreen.search` shortcut while the search bar is open and pressing `backspace` on an empty search query are intended to be no-ops, but both early returns return `true` without calling `a.mu.Unlock()`. That leaves `a.mu` locked and deadlocks the next event or `View()` call until fixed (see [Known parity limits](#known-parity-limits)).

| State | Single writer | Concurrency / ordering rule |
| :--- | :--- | :--- |
| `App.picker` (`pickerTree`, `pickerFork`) and `pickerOverlay.tree` | `App` under `a.mu` (`handlePickerLoaded`, `pickerUpdateLocked`, `handlePickerKey`) | `sessionTreeState` belongs exclusively to the open picker overlay; RPC loads arrive via `pickerLoadedMsg`. |
| Session transcript state (`vp`, `activityGroups`, `semanticEntries`, `userMessages`, `textBlocks`, `toolCards`, `bashActive`) | `App` under `a.mu` (`hydrateMessagesLocked`, `handleSessionHydrated`) | `/fork` reloads asynchronously via `reloadSessionTranscriptCmd` and applies resets in one `a.mu` acquisition. |
| `App.search` (`active`, `query`, `matches`, `current`) | `App` under `a.mu` (`openTranscriptSearchLocked`, `closeTranscriptSearchLocked`, `refreshTranscriptSearchLocked`, `stepTranscriptSearchLocked`, `handleTranscriptSearchKeyLocked`) | Read-only from `View()` (`transcriptSearchHighlights`); never mutates `viewport.State` lines. |
| `App.pendingImages` | `App` under `a.mu` (`clipboardImageMsg`, empty-editor `backspace`, `attachPendingImagesLocked`) | Clipboard probe runs off `Update` in a bounded `tea.Cmd` and reports only via `clipboardImageMsg`. |
| `App.kb` (`*keybindingTable`) | `NewApp` (once at startup) | Effectively immutable after construction; safe to read across `Update`, `View`, and `Run`. |

---

## How it works

### Session branching overlays (`/tree`, `/fork`, `/clone`)

[`session_branch.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go), [`internal/rpc/session_branch.go`](../../../yolo-packs/pi-native-tui/src/internal/rpc/session_branch.go), [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go), and [`autocomplete.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go) wire three built-in slash commands onto existing Pi RPC commands in [`rpc-mode.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts):

> [!WARNING]
> Do not map `/tree` confirmation silently to RPC `fork`. [`rpc-mode.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) exposes no in-place tree-navigation RPC command, and RPC `fork` rejects non-user entries while replacing the active session with a new forked session instead of moving the active leaf inside the existing tree.

- **`/tree` (read-only inspector):** Calls `Client.GetTree` (`get_tree`) and caches the raw forest (`[]rpc.SessionTreeNode`) and active `leafId` in `sessionTreeState` on `pickerOverlay.tree` so filter toggles avoid extra RPC round trips. `treeFilterMode` cycles across `default` (hiding bookkeeping entries: `label`, `custom`, `model_change`, `thinking_level_change`, `context_limit_change`, `usage`, `context_edit`, `session_info`), `user-only` (`type == "message"` and `role == "user"`), and `all` via `Ctrl+O` forward and `Shift+Ctrl+O` backward (`cycleTreeFilter`), preserving the picker's incremental search query. `flattenSessionTree` walks depth-first without incrementing depth for hidden nodes so visible children attach to the nearest visible ancestor; `buildTreePickerItems` marks the active leaf (`● ` and `· active leaf`), draws `├─ `/`└─ ` connectors, role-prefixed single-line summaries, `[<label>]` tags, and local timestamps. `Esc` clears a non-empty query before closing; `Enter` closes the overlay and displays `treeReadOnlyNotice` without mutating the session.
- **Sideways scrolling:** A `/tree` row can be wider than the picker, inline or boxed. When the highlighted row's entry text starts too far right to show, every rendered row shifts left by the same number of columns, so that text stays readable. `treeHorizontalScroll` in [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go) follows Pi Core's `renderHorizontalViewport` rule. The shift is zero unless fewer than `min(20, max(4, viewport/3))` columns of entry text would fit after the entry's start column (`anchorCol`, set in `session_branch.go`). When it applies, the shift is `anchorCol` minus a context margin of `min(12, max(2, viewport/4))` columns, and it never passes the widest visible row's overflow. The viewport is the row width less the two-column cursor gutter. Rows above and below the selection shift by the same amount, so the list stays aligned.
- **`/fork`:** Calls `Client.GetForkMessages` (`get_fork_messages`) and opens `pickerFork`. Confirming an entry runs `forkCmd` (`Client.Fork` → `forkDoneMsg`). On success, non-empty returned text prefills `a.editor` (updating chrome height and enqueueing `SendEditorState`) and triggers `reloadSessionTranscriptCmd` for an atomic transcript rebuild. Cancelled or failed forks display a notice and leave the editor and transcript untouched.
- **`/clone`:** Calls `cloneCmd` (`Client.Clone` followed by `Client.GetState` → `cloneDoneMsg`). On success, `handleCloneDone` replaces `a.sessionState`, redraws the welcome header (`redrawWelcomeHeaderLocked`), and shows `"Cloned session"`. `cloneDoneMsg.cloned` distinguishes clone failure from post-clone `get_state` refresh failure; cancellations report `"Clone cancelled"`.

### In-transcript search and prompt-to-prompt jumping

[`transcript_search.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go) and [`app.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) provide viewport search and prompt navigation without altering O(1) streaming:

- **Search bar and scanning:** `tui.altScreen.search` opens an empty search bar (`openTranscriptSearchLocked`); `/search [query]` (`parseSearchCommand`) opens it pre-populated and jumps immediately to the first match. `findTranscriptMatches` performs case-insensitive, non-overlapping rune matching (`foldRunes` via `unicode.ToLower` to preserve 1:1 rune offsets) over `ansi.Strip(line)` across `a.vp.Lines()`. `Enter`/`Ctrl+N` step forward and `Shift+Enter`/`Ctrl+P` step backward (`stepTranscriptSearchLocked`), recomputing matches against the live viewport, wrapping modulo match count (`stepMatch`), and centering the active match via `centerActiveMatchLocked` with `FollowEnd` disarmed. `Esc` closes the bar (`closeTranscriptSearchLocked`), clears highlights, and preserves scroll position. Re-pressing `tui.altScreen.search` while open or pressing `Backspace` on an empty query is intended to be a no-op (currently blocked by the mutex-unlock defect flagged above).
- **Highlighting and chrome math:** `App.View()` highlights only visible matched lines (`highlightSearchLine`) using bold `SelectionBg`/`SelectionFg` for the active match and `BorderFg`/`NotifyFg` for other matches. `computeViewportHeightLocked` reserves one chrome row for `renderSearchBarLocked` while `a.search.active` is true.
- **Prompt-to-prompt jumping:** `jumpPromptLocked` reads ascending `startLine` anchors from `App.userMessages`. Pure `promptJumpTarget` picks the nearest anchor strictly above (`tui.altScreen.previousPrompt`) or strictly below (`tui.altScreen.nextPrompt`) `a.vp.ScrollTop` and scrolls there with `FollowEnd` disarmed, clamping as a no-op at bounds or on empty transcripts.

### External editor handoff and clipboard image paste

[`external_editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor.go) and [`clipboard.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard.go) extend editor input using pure Go and standard OS tools:

- **External editor (`app.editor.external`):** `resolveEditorArgv` checks `$VISUAL`, then `$EDITOR` (splitting on whitespace via `strings.Fields` so multi-arg commands such as `code --wait` work), falling back to `vi`. `prepareExternalEdit` writes `a.editor.Text()` to a temp `.md` file; `startExternalEdit` launches it through `execEditorProcess` (`tea.ExecProcess`), delivering `externalEditorDoneMsg`. `finishExternalEditLocked` always removes the temp file, drops at most one trailing `\n` on success, replaces `a.editor` text, recomputes autocomplete, and preserves prior editor text with an error notice on non-zero exit or read failure.
- **Clipboard image paste (`app.clipboard.pasteImage`):** `readClipboardImageCmd` invokes `systemClipboard.ReadImage` under a single-digit-second timeout so a hung clipboard utility never stalls the UI. Linux probes `wl-paste` for PNG and falls back to `xclip`; macOS (`darwin`) runs `osascript` to write clipboard PNG data to a cleaned-up temp file and reads it back; other OSes return `errClipboardToolUnavailable`. Successful reads base64-encode bytes (`encodePendingImage`) into `a.pendingImages`. `pendingImageStripLines` renders one muted pill line above the editor (reserved in `computeViewportHeightLocked`), empty-editor `Backspace` pops the last image, and `attachPendingImagesLocked` embeds `images: [{"type": "image", "mimeType": ..., "data": ...}]` into outbound `prompt`, `steer`, and `follow_up` payloads before clearing `a.pendingImages`. Slash commands leave `a.pendingImages` intact.

### Custom keybindings and dynamic `/hotkeys`

[`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go), [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) (`resolveAgentDir`), and [`quick_session.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go) share Pi core's `<agentDir>/keybindings.json` schema:

- **Loading and normalization:** `NewApp` resolves `<agentDir>` (`AppConfig.AgentDir` → `PI_CODING_AGENT_DIR` → `~/.pi/agent`) and calls `loadKeybindingTable`. UTF-8 BOMs are stripped and `$schema` is ignored silently. Each override accepts a string or string array (`parseKbSpecs`), replacing that action's entire default list (including `[]` to unbind). `normalizeKeySpec` lowercases input, normalizes modifiers (`control`→`ctrl`, `meta`/`option`→`alt`, `shift`) into Bubble Tea v2's `ctrl+alt+shift+<key>` order, maps Pi/DOM key aliases (`escape`→`esc`, `return`→`enter`, `pageup`→`pgup`, `pagedown`→`pgdown`, `del`→`delete`), and validates named keys, function keys, or single-rune keys.
- **Schema compatibility and per-scope disjointness:** `kbDefaultSpecs` recognizes all 61 Pi core `app.*` and `tui.altScreen.*` actions (47 `app.*`, 14 `tui.altScreen.*`) and overrides six defaults relative to Pi core's non-Windows `KEYBINDINGS` so legacy terminals unable to distinguish `Ctrl+Shift+*` and shipped `pi-native-tui` bindings keep working without colliding inside `tui.altScreen.*` (see [Current values](#current-values)). `App.handleEditorKey` dispatches the 19 actions in `kbDispatchedActions`; default keys are pairwise disjoint within those 19 actions and pairwise disjoint within the 14 `tui.altScreen.*` actions, while cross-mode overlaps between non-dispatched search-mode schema entries (`tui.altScreen.searchClose`, `tui.altScreen.searchNext`) and editor `app.*` entries (`app.interrupt`, `app.editor.external`) remain legal.
- **Dynamic `/hotkeys`:** `newHotkeysPanel(a.kb)` renders each action-backed row in `hotkeyGroups` through `kb.label(action)` (showing `"(unbound)"` for `[]`), keeping `/hotkeys` synchronized with `<agentDir>/keybindings.json`.

---

## Edge cases and failure modes

- **Disconnected RPC client (`a.cfg.Client == nil`):** `/tree` and `/fork` return empty `pickerLoadedMsg` and display `"No session entries yet"` / `"No user messages to fork from"`; `forkCmd`, `cloneCmd`, and `reloadSessionTranscriptCmd` return `errRPCNotConnected` and preserve the existing transcript. Transcript search, prompt jumping, external editor, clipboard paste, custom keybindings, and `/hotkeys` run locally without panicking.
- **Degenerate inputs and tool errors:** Empty trees or fork lists show notices without opening empty pickers; empty search queries yield zero matches (`"type to search"`); prompt jumps clamp silently at bounds; blank `$VISUAL`/`$EDITOR` falls back to `vi`; missing clipboard binaries (`errClipboardToolUnavailable`) and non-PNG clipboards (`errNoClipboardImage`) show distinct notices via `clipboardNotice`; missing `keybindings.json` is silent, while unreadable/malformed JSON, unknown action IDs, wrong value types, or invalid key specs fall back to defaults and emit `"keybindings_warning"` debug-log records in `App.Run`.

## What this does not cover

- In-place active-leaf navigation via a new tree-navigation RPC method in `forks/pi`.
- `/login`, `/logout`, `/share`, or Kitty Graphics Protocol Mermaid rendering.
- CGo clipboard bindings or non-PNG clipboard image transcoding.

## Known parity limits

- **Read-only `/tree` and hardcoded picker filter keys:** `/tree` cannot move the active session leaf in place until a tree-navigation RPC method exists in [`rpc-mode.ts`](../../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts). In `pickerOverlay.Update` ([`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go)), `ctrl+o` and `shift+ctrl+o`/`ctrl+shift+o` are matched directly rather than read from `keybindingTable` (`app.tree.filter.cycleForward` / `app.tree.filter.cycleBackward`).
- **Missing `a.mu.Unlock()` on two early returns in `handleTranscriptSearchKeyLocked`:** In [`transcript_search.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go), pressing the bound `tui.altScreen.search` shortcut while search is open and pressing `backspace` on an empty query both return `true` without releasing `a.mu`, deadlocking the next event or `View()` call instead of acting as no-ops. Core search flows (`Ctrl+F`/`/search`, non-empty query edit/delete, wrap-around navigation, centering, and `Esc`) are unit-tested; these two paths remain broken and untested pending a follow-up fix.
- **ANSI stripping on search-highlighted lines and async session reset:** `highlightSearchLine` replaces original ANSI SGR styling with plain text plus match highlights on matched lines while search is active (full styling returns on `Esc`). `hydrateMessagesLocked` does not clear `a.search` if a session reset arrives asynchronously while the search bar is open.
- **Deferred external-editor `SendEditorState` and PNG-only text-gated image paste:** `finishExternalEditLocked` updates `a.editor` and `a.autocomplete` locally without sending `SendEditorState` until the next edit. Clipboard paste probes `image/png` only with no byte-size cap beyond the probe timeout, requires non-empty editor text to submit (`!a.editor.IsEmpty()` gates `Enter`), and retains `a.pendingImages` across `Ctrl+C` editor clears (use empty-editor `Backspace` to pop images).

---

## Current values

Verified at `495ec28684`.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| Tree summary truncation | `100` runes (`maxRunes`) | `firstLineOf` in [`session_branch.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go) |
| Tree sideways scroll margins | Entry text needs `min(20, max(4, viewport/3))` columns to fit; context margin `min(12, max(2, viewport/4))` columns | `treeHorizontalScroll` in [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go) |
| Tree filter modes | `default` → `user-only` → `all` (`Ctrl+O` / `Shift+Ctrl+O`) | `treeFilterMode` in [`session_branch.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go), `pickerOverlay.Update` in [`picker.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go) |
| External editor env & fallback | `$VISUAL` → `$EDITOR` → `vi`; temp file `pi-native-tui-*.md` | `resolveEditorArgv`, `externalEditorFallback`, `prepareExternalEdit` in [`external_editor.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor.go) |
| Clipboard probe timeout & tools | `3 s` (`clipboardReadTimeout`); Linux `wl-paste --type image/png` → `xclip -selection clipboard -t image/png -o`; macOS `osascript` (`«class PNGf»` via `pi-clip-*.png`) | [`clipboard.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard.go) |
| Keybindings file lookup | `<agentDir>/keybindings.json` (`AppConfig.AgentDir` → `PI_CODING_AGENT_DIR` → `~/.pi/agent`) | `resolveAgentDir` in [`theme.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go), `loadKeybindingTable` in [`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go) |
| Recognized / dispatched actions | `61` recognized (`47` `app.*` + `14` `tui.altScreen.*`); `19` dispatched in `handleEditorKey` | `kbDefaultSpecs`, `kbDispatchedActions` in [`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go) |
| Keybinding compatibility overrides (`6` vs. Pi core non-Windows `KEYBINDINGS`) | `tui.altScreen.search`: `["ctrl+f", "ctrl+shift+f"]`; `tui.altScreen.previousPrompt`: `["pgup", "alt+pgup", "ctrl+shift+up", "ctrl+up"]`; `tui.altScreen.nextPrompt`: `["pgdown", "alt+pgdown", "ctrl+shift+down", "ctrl+down"]`; `app.model.cycleBackward`: `["ctrl+shift+p", "alt+p"]`; `tui.altScreen.pageUp`: `[]`; `tui.altScreen.pageDown`: `[]` | `kbDefaultSpecs` in [`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go) |
| Named keys & function keys | `15` named keys (`kbKnownKeyNames`), `f1`–`f12` (`isKbFunctionKey`), or single-rune keys; aliases in `kbKeyAliases` | [`keybindings.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go) |
| Built-in power-user slash commands | `/tree`, `/fork`, `/clone`, `/search` | `builtinSlashCommands` in [`autocomplete.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go) |
