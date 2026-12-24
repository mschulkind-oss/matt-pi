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



### Add in-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt jumping

Allow users to search long scrollback transcripts and jump between user prompts in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` without breaking O(1) streaming or scroll anchoring.



### Add external editor (`Ctrl+G`) and clipboard image paste (`Ctrl+V`)

Close the two remaining editor input gaps in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` using pure Go + standard platform tools (no CGo).



### Support custom `<agentDir>/keybindings.json` in `pi-native-tui`

Load Pi core's `<agentDir>/keybindings.json` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` so user keybinding customizations apply identically across classic Pi and `pi-native-tui`.

> **Designer decision (overturnable by owner):** Pi core defines `tui.altScreen.*` in `forks/pi/packages/tui/src/keybindings.ts` (`TUI_KEYBINDINGS`) and merges/overrides them in `forks/pi/packages/coding-agent/src/core/keybindings.ts` (`KEYBINDINGS`), where non-Windows defaults include `tui.altScreen.pageUp: "pageUp"`, `tui.altScreen.pageDown: "pageDown"`, `tui.altScreen.search: "ctrl+shift+f"`, `tui.altScreen.previousPrompt: ["ctrl+shift+up", "ctrl+up"]`, `tui.altScreen.nextPrompt: ["ctrl+shift+down", "ctrl+down"]`, and `app.model.cycleBackward: "shift+ctrl+p"` (Windows/WSL falls back to `"ctrl+f"`, `"ctrl+up"`, `"ctrl+down"`, and `"alt+p"`). Meanwhile, `pi-native-tui` already ships and advertises `Ctrl+F` search (`app.go`, `transcript_search.go`, welcome header) and `PgUp`/`Alt+PgUp`/`PgDn`/`Alt+PgDn` prompt jumping (`app.go`, `transcript_search_test.go`), plus `Alt+P` backward model cycling (`app.go`, `model_thinking_test.go`), and has no viewport page-scroll handler in `App.handleEditorKey`, so legacy terminals that cannot distinguish `Ctrl+Shift+F` from `Ctrl+F` keep working. To preserve shipped `pi-native-tui` bindings alongside Pi core's defaults without colliding inside `tui.altScreen.*`, `pi-native-tui` adjusts six defaults relative to Pi core's non-Windows `KEYBINDINGS`: `tui.altScreen.search` (`["ctrl+f", "ctrl+shift+f"]`), `tui.altScreen.previousPrompt` (`["pgup", "alt+pgup", "ctrl+shift+up", "ctrl+up"]`), `tui.altScreen.nextPrompt` (`["pgdown", "alt+pgdown", "ctrl+shift+down", "ctrl+down"]`), `app.model.cycleBackward` (`["ctrl+shift+p", "alt+p"]`), and unbinding `tui.altScreen.pageUp` (`[]`) and `tui.altScreen.pageDown` (`[]`). All other `app.*` and `tui.altScreen.*` action IDs retain Pi core's non-Windows `KEYBINDINGS` defaults so shared `<agentDir>/keybindings.json` files parse without unknown-action warnings. Key matching is per action ID (as in Pi core's `KeybindingsManager.matches`), and `App.handleEditorKey` dispatches only the 19 actions listed in `c2` (so `tui.altScreen.previousPrompt` and `tui.altScreen.nextPrompt` unambiguously own `pgup`/`alt+pgup` and `pgdown`/`alt+pgdown`, while `tui.altScreen.pageUp`/`tui.altScreen.pageDown` are not dispatched). Default-key disjointness holds *within* each active scope separately — the 19 `c2` editor actions are pairwise disjoint with one another, and the 14 `tui.altScreen.*` actions are pairwise disjoint with one another — while cross-mode overlaps in the full schema table between non-dispatched search-mode/overlay entries and editor-mode `app.*` entries remain legal (specifically `"esc"` between `tui.altScreen.searchClose` and `app.interrupt`, and `"ctrl+g"` between `tui.altScreen.searchNext` and `app.editor.external`; `tui.altScreen.searchClose`, `tui.altScreen.searchNext`, and `tui.altScreen.searchPrevious` are retained for schema compatibility and are not dispatched by `App.handleEditorKey`). When transcript search is open, `App.handleTranscriptSearchKeyLocked` runs ahead of `App.handleEditorKey`'s switch (keeping its shipped `esc`, `enter`/`ctrl+n`, `shift+enter`/`ctrl+p`, `backspace`, and text handling, plus treating the resolved `tui.altScreen.search` binding as a no-op). Any explicit entry in `<agentDir>/keybindings.json` (including `[]` to unbind) replaces that action's entire default list, so users who want exact classic-Pi-only keys (e.g., `"tui.altScreen.search": "ctrl+shift+f"`) can override cleanly.

<!-- tillr: item id="item-native-tui-custom-keybindings" paths="yolo-packs/pi-native-tui/src/" blocked_by="" -->

- **c1:** A pure `keybindings.go` module defines Pi core's `app.*` and `tui.altScreen.*` action IDs (from `forks/pi/packages/coding-agent/src/core/keybindings.ts` and `forks/pi/packages/tui/src/keybindings.ts`) with Pi core's non-Windows `KEYBINDINGS` defaults except for the six `pi-native-tui` compatibility defaults recorded above (`app.model.cycleBackward`: `["ctrl+shift+p", "alt+p"]`, `tui.altScreen.search`: `["ctrl+f", "ctrl+shift+f"]`, `tui.altScreen.previousPrompt`: `["pgup", "alt+pgup", "ctrl+shift+up", "ctrl+up"]`, `tui.altScreen.nextPrompt`: `["pgdown", "alt+pgdown", "ctrl+shift+down", "ctrl+down"]`, `tui.altScreen.pageUp`: `[]`, `tui.altScreen.pageDown`: `[]`). It matches keys per action ID (so cross-mode schema overlaps such as `"esc"` on `tui.altScreen.searchClose`/`app.interrupt` and `"ctrl+g"` on `tui.altScreen.searchNext`/`app.editor.external` coexist cleanly), parses `<agentDir>/keybindings.json` on startup (supporting string or string-array overrides per action ID that replace that action's default list, including `[]` to unbind, while ignoring `"$schema"` and unknown action IDs), normalizes key syntax to Bubble Tea v2 `tea.KeyPressMsg.String()` canonical form (lowercase, modifier order `ctrl+alt+shift+<key>` so `"shift+ctrl+p"` normalizes to `"ctrl+shift+p"`, and aliases `"escape"` → `"esc"`, `"pageUp"` → `"pgup"`, `"pageDown"` → `"pgdown"`), and falls back cleanly to defaults on missing, malformed, or invalid entries with a debug log warning.
- **c2:** `App.handleEditorKey` dispatches only these 19 mapped actions (`app.interrupt`, `app.clear`, `app.exit`, `app.model.select`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.thinking.cycle`, `app.thinking.toggle`, `app.tools.inspect`, `app.tools.expand`, `app.tools.collapseAll`, `app.tools.expandAll`, `app.message.followUp`, `app.message.dequeue`, `app.editor.external`, `app.clipboard.pasteImage`, `tui.altScreen.search`, `tui.altScreen.previousPrompt`, `tui.altScreen.nextPrompt`) through the loaded keybindings table (matching per action ID instead of hardcoded `case` literals; `tui.altScreen.pageUp`, `tui.altScreen.pageDown`, `tui.altScreen.searchClose`, `tui.altScreen.searchNext`, and `tui.altScreen.searchPrevious` are not dispatched by `App.handleEditorKey`, so `tui.altScreen.previousPrompt`/`tui.altScreen.nextPrompt` own `pgup`/`alt+pgup` and `pgdown`/`alt+pgdown` in native dispatch). Existing precedence is preserved: when transcript search is open, `App.handleTranscriptSearchKeyLocked` runs before `App.handleEditorKey`'s dispatch (retaining its shipped `esc`, `enter`/`ctrl+n`, `shift+enter`/`ctrl+p`, `backspace`, and text handling and treating the resolved `tui.altScreen.search` binding as a no-op), and when autocomplete is open, `a.autocomplete.Active` keeps `up`/`ctrl+p` autocomplete selection ahead of `app.model.cycleForward`.
- **c3:** `/hotkeys` renders the live resolved keybindings (including any user overrides or unbound actions from `<agentDir>/keybindings.json`).
- **c4:** Focused Go unit tests verify default bindings (including both shipped `pi-native-tui` compatibility keys and Pi core keys for `app.model.cycleBackward`, `tui.altScreen.search`, `tui.altScreen.previousPrompt`, and `tui.altScreen.nextPrompt`, plus `tui.altScreen.pageUp` and `tui.altScreen.pageDown` defaulting to empty `[]`), pairwise default-key disjointness *within* the 19 simultaneously active `c2` actions and *within* the 14 `tui.altScreen.*` actions (allowing the two documented cross-mode schema overlaps `"esc"` on `tui.altScreen.searchClose`/`app.interrupt` and `"ctrl+g"` on `tui.altScreen.searchNext`/`app.editor.external`), key syntax normalization (`shift+ctrl+p`, `escape`, `pageUp`, `pageDown`), custom overrides (single string, array, empty array `[]` to unbind), malformed JSON fallback, and `/hotkeys` reflection, and `(cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./...)` passes.
