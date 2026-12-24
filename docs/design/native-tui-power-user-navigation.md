---
title: "Power-user navigation, transcript search, external editor, image paste, and custom keybindings in pi-native-tui"
status: accepted
stage: BUILT
stage-since: 2026-12-24
next: "Graduate this settled design into docs/reference/native-tui-daily-driver/ via system-doc, preserving Known parity limits"
tags: [pi, tui, native-tui, session-tree, search, external-editor, clipboard, keybindings]
summary: "Read-only /tree inspector and /fork /clone branching overlays over existing Pi RPC, ephemeral in-transcript search and prompt jumping, Ctrl+G external editor handoff and CGo-free Ctrl+V PNG paste, and Pi-compatible keybindings.json with dynamic /hotkeys."
vantage:
  status-chip: true
---

# Power-user navigation, transcript search, external editor, image paste, and custom keybindings in pi-native-tui

**Status:** 2026-12-24 (`8c43db66bb`). MEASURED: 47 focused Go `-race` unit tests pass (`-mod=vendor`) in [`cmd/pi-native-tui`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) across [`session_branch_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch_test.go) (8), [`transcript_search_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search_test.go) (14), [`external_editor_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor_test.go) (5), [`clipboard_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard_test.go) (12), and [`keybindings_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings_test.go) (8).

> **In short.** Closing the remaining Pi-core power-user gaps in `pi-native-tui` needs zero changes to Pi's RPC protocol or vendored CGo-free build: session branching overlays, view-layer transcript search and prompt jumps, TTY-safe external editor handoff, platform-CLI clipboard PNG paste, and shared `keybindings.json` customization all compose cleanly onto Bubble Tea v2's single-writer `Update`/`View` loop.

**Why it matters.** Power users navigating branched sessions, searching multi-thousand-line scrollback, composing prompts in `$VISUAL`/`$EDITOR`, pasting screenshots, or relying on custom Pi keybindings previously had to fall back to classic Pi.

**The shape.** Five focused modules in [`cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) ([`session_branch.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go), [`transcript_search.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go), [`external_editor.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor.go), [`clipboard.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard.go), and [`keybindings.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go)) plus typed RPC helpers in [`internal/rpc/session_branch.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/session_branch.go) and dynamic `/hotkeys` rendering in [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go).

**Cost.** `/tree` ships read-only until `navigate_tree` is added to Pi RPC; six keybinding defaults diverge from Pi core's non-Windows table so legacy terminals and shipped `pi-native-tui` bindings keep working; active search highlights strip ANSI colors on matched lines until `Esc`; clipboard paste probes `image/png` via OS tools rather than native CGo bindings; and two early-return search-mode paths currently leak `a.mu` pending a follow-up fix.

**Start at [Input precedence and session transitions](#input-precedence-and-session-transitions)** — the key-routing hierarchy, per-scope binding rules, and atomic reload contract shared across all four mechanisms.

**Needs your ruling:** None.

**Reads with:** [native TUI daily driver reference](../reference/native-tui-daily-driver/README.md) (primary graduation target), [daily-driver workflows reference](../reference/native-tui-daily-driver/daily-driver-workflows.md) (graduated sibling workflows whose static `/hotkeys` limit is resolved here), and [scroll stability reference](../reference/scroll-stability.md) (viewport anchoring invariants).

---

## Goals and non-goals

### Goals

- Wire `/tree`, `/fork`, and `/clone` session branching workflows in [`cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) to existing Pi RPC commands (`get_tree`, `get_fork_messages`, `fork`, `clone`) with atomic transcript reloads under `a.mu`.
- Provide case-insensitive in-transcript search (`Ctrl+F` / `Ctrl+Shift+F` / `/search [query]`) with ephemeral view-layer highlights and prompt-to-prompt scroll jumping over `userMessages` anchors without degrading O(1) streaming or viewport anchoring.
- Support TTY-safe external editor handoff (`Ctrl+G` → `$VISUAL` / `$EDITOR` / `vi` via `tea.ExecProcess`) and CGo-free clipboard PNG image paste (`Ctrl+V` → `images[]` on `prompt`, `steer`, and `follow_up`).
- Load `<agentDir>/keybindings.json` matching Pi core's action-ID schema with resilient fallback to defaults and live keybinding reflection in `/hotkeys`.

### Non-goals

- Adding `navigate_tree` or other new RPC methods to [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) (tracked as a follow-up item).
- Implementing `/login`, `/logout`, `/share`, or Kitty Graphics Protocol Mermaid rendering.
- Breaking offline vendored Go builds (`-mod=vendor`) or introducing CGo dependencies.

---

## Input precedence and session transitions

All four power-user mechanisms share one key-dispatch hierarchy in [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go) and one atomic session-reload boundary so overlays, search, custom bindings, and branching never corrupt terminal state or viewport invariants.

### Key-routing hierarchy

1. **Modal overlays first:** `handleKeyPress` routes keys to `infoPanel`, remote overlays, semantic dialogs, and active pickers (`pickerTree`, `pickerFork`, and existing pickers) before reaching `handleEditorKey`. Inside `pickerOverlay.Update`, `Ctrl+O` and `Shift+Ctrl+O` (`ctrl+shift+o`) cycle `/tree` filter modes while preserving the active search query; `Esc` clears a non-empty filter query first and closes the picker on the second press.
2. **Search-mode interception:** Inside `handleEditorKey`, when `a.search.active` is true, `handleTranscriptSearchKeyLocked` runs ahead of the main action switch. It handles `esc` (close), `enter`/`ctrl+n` (next match), `shift+enter`/`ctrl+p` (previous match), `backspace` (delete last rune of a non-empty query), and printable text runes (append to query and jump), while non-text control keys return `false` so navigation or global actions can still fall through. Re-pressing the resolved `tui.altScreen.search` shortcut while the search bar is already open, and pressing `backspace` on an empty search query, are **intended** no-ops.

   > [!WARNING]
   > **Built-code deadlock paths ([`transcript_search.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go#L184-L216)):** Both intended no-op paths in `handleTranscriptSearchKeyLocked` — pressing the bound `tui.altScreen.search` key while search is open (lines 186–188) and pressing `backspace` when `a.search.query` is empty (lines 196–200) — return `true` without calling `a.mu.Unlock()`. That leaves `a.mu` locked and deadlocks the next event or `View()` call. See [Known parity limits](#known-parity-limits).

3. **Custom keybinding dispatch:** `handleEditorKey` matches keys against `a.kb.hit(keyStr, action)` for the 19 dispatched editor actions (`kbDispatchedActions`). Autocomplete navigation retains precedence for `up` / `app.model.cycleForward` (`Ctrl+P`), `down` / `Ctrl+N`, and `Tab` when autocomplete is active with items.
4. **Empty-editor `Backspace`:** Before forwarding `backspace` to the text editor, `handleEditorKey` pops the most recent pending pasted image when `a.editor.IsEmpty() && len(a.pendingImages) > 0`.
5. **Submit (`Enter` / `app.message.followUp`) order:** After accepting any active slash completion, `handleEditorKey` routes trimmed input in order: quick session commands → `/search [query]` (`parseSearchCommand`) → `/thinking` → built-in slash commands (`/model`, `/theme`, `/settings`, `/tree`, `/fork`, `/clone`, `/resume`, `/clear`, `/abort`, `/new`, `/compact`) → direct shell commands (`!`/`!!`) → streaming queue (`steer`/`follow_up` with `attachPendingImagesLocked`) → idle prompt (`prompt` with `attachPendingImagesLocked`).

### Atomic session transitions

Confirming `/fork` reloads session state and transcript messages asynchronously via `reloadSessionTranscriptCmd` (`get_state` then `get_messages`) and delivers `sessionHydratedMsg{reset: true}` back onto Bubble Tea's `Update` loop. `handleSessionHydrated` acquires `a.mu` once, clears selection, hover, and thinking indices, and calls `hydrateMessagesLocked`, which atomically resets `streamingText`, `streamingBlock`, `textBlocks`, `isStreaming`, `toolCards`, `toolCardIdx`, `activityGroups`, `semanticEntries`, `userMessages`, `bashActive`, `welcomeLines`, and `viewport.State` (`viewport.NewState`) before replaying the new transcript. If `get_state` or `get_messages` fails, the existing transcript remains intact and an error notice is shown.

---

## Session branching overlays (`/tree`, `/fork`, `/clone`)

Session branching lives in [`session_branch.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch.go), [`internal/rpc/session_branch.go`](../../yolo-packs/pi-native-tui/src/internal/rpc/session_branch.go), [`picker.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go), [`autocomplete.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go), and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go). All three commands (`tree`, `fork`, `clone`) are registered in `builtinSlashCommands`.

### Read-only `/tree` inspector

> **Designer decision (overturnable by owner):** [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L1437-L1471) exposes `get_tree`, `get_fork_messages`, `fork`, and `clone`, with no `navigate_tree` RPC command (`session.navigateTree` exists only on extension `commandContextActions`). Because RPC `fork` rejects non-user entries and creates a brand-new forked session rather than moving the active leaf inside the existing session tree, silently mapping `/tree` confirmation to `fork` is rejected. `/tree` therefore ships as a read-only interactive tree inspector over `get_tree`, while `/fork` and `/clone` provide full branching; in-place leaf navigation belongs to a follow-up item extending `forks/pi` RPC.

- **Loading and forest state:** `/tree` runs `loadPickerCmd(pickerTree)` → `Client.GetTree` (`get_tree`), storing the raw forest (`[]rpc.SessionTreeNode`) and active `leafId` inside `sessionTreeState` on `pickerOverlay.tree` so filter changes need no additional RPC round trips. An empty tree displays `"No session entries yet"`.
- **Filter modes and cycling:** `treeFilterMode` supports three modes — `default` (hides bookkeeping entries: `label`, `custom`, `model_change`, `thinking_level_change`, `context_limit_change`, `usage`, `context_edit`, `session_info`), `user-only` (keeps `type == "message"` with `role == "user"`), and `all` (keeps every entry). `Ctrl+O` cycles forward and `Shift+Ctrl+O` cycles backward (`cycleTreeFilter`), updating the overlay title (`Session Tree · <mode>`) and rebuilding rows while preserving the picker's search query.
- **Depth-first flattening and rendering:** `flattenSessionTree` walks the forest depth-first; hidden nodes do not increment depth, so visible descendants attach to the nearest visible ancestor's level. `buildTreePickerItems` formats each row with the active-leaf bullet (`● ` plus `· active leaf` in the description), box-drawing branch connectors (`├─ ` / `└─ `), role-prefixed first-line summaries truncated to 100 runes (`you:`, `assistant:`, `tool:`, `bash:`, or `[<type>]`), optional `[<label>]` tags, and local `YYYY-MM-DD HH:MM` timestamps.
- **Confirmation behavior:** Pressing `Enter` on a `/tree` row closes the picker and sets `a.notifyText` to `treeReadOnlyNotice` (`"/tree is read-only: in-place branch navigation is not yet exposed over Pi RPC; use /fork to branch from a user message"`), leaving the session untouched.

### `/fork` and `/clone` branching

- **`/fork`:** Runs `loadPickerCmd(pickerFork)` → `Client.GetForkMessages` (`get_fork_messages`) and opens `pickerFork` (`"Fork from Message"`) with first-line previews (`buildForkPickerItems`). An empty list notifies `"No user messages to fork from"`. Confirming an entry closes the picker and dispatches `forkCmd(entryID)` → `Client.Fork` (`fork`), returning `forkDoneMsg`.
  - **Success:** Prefills non-empty `res.Text` into `a.editor` (updating viewport chrome height and asynchronously sending `SendEditorState`), notifies `"Forked session: edit the prompt and send it to continue"`, and triggers `reloadSessionTranscriptCmd("Forked session")` for an atomic transcript rebuild.
  - **Cancelled or error:** Displays `"Fork cancelled"` or `"Fork failed: <err>"` and leaves the editor and transcript untouched.
- **`/clone`:** Runs `cloneCmd()` → `Client.Clone` (`clone`) followed by `Client.GetState` (`get_state`), returning `cloneDoneMsg`.
  - **Success:** Replaces `a.sessionState`, redraws the welcome header (`redrawWelcomeHeaderLocked`), and notifies `"Cloned session"`.
  - **Partial failure vs cancel:** `cloneDoneMsg.cloned` records whether `clone` succeeded before `get_state`, distinguishing `"Clone failed: <err>"` from `"Cloned session, but state refresh failed: <err>"`; a cancelled clone displays `"Clone cancelled"`.

---

## In-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt jumping

Search and prompt navigation live in [`transcript_search.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go), [`autocomplete.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/autocomplete.go), and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go). `/search` is registered in `builtinSlashCommands`.

### Search bar, scanning, and ephemeral highlights

- **Opening and closing:** Pressing any key bound to `tui.altScreen.search` (`Ctrl+F` / `Ctrl+Shift+F` by default) opens an empty search bar (`openTranscriptSearchLocked("")`); submitting `/search` or `/search <query>` opens the bar pre-populated with `<query>` and jumps immediately to the first match. `Esc` clears `a.search` (`closeTranscriptSearchLocked`), removing all highlights and preserving the current scroll position. While the search bar is already open, re-pressing `tui.altScreen.search` or pressing `Backspace` on an empty query is intended to be a no-op, though both early returns currently omit `a.mu.Unlock()` ([Known parity limits](#known-parity-limits)).
- **Matching and navigation:** `findTranscriptMatches` performs case-insensitive, non-overlapping rune-offset matching (`foldRunes` via `unicode.ToLower` to preserve 1:1 rune offsets) over `ansi.Strip(line)` across `a.vp.Lines()`. `Enter` and `Ctrl+N` step forward (`+1`); `Shift+Enter` and `Ctrl+P` step backward (`-1`), recomputing matches against the live viewport so matches appended during streaming stay accurate, clamping `current` if lines shrank, wrapping modulo match count (`stepMatch`), and centering the active match via `a.vp.ScrollTo(maxInt(0, line-vh/2), vh, true)` with `FollowEnd` disarmed.
- **View-layer neutrality and chrome math:** `App.View()` builds a per-line span map (`transcriptSearchHighlights`) and applies `highlightSearchLine` only to the visible slice (`a.vp.VisibleSlice(vh)`), before selection and hover highlights, never mutating `viewport.State` document lines. The active match renders in bold `SelectionBg`/`SelectionFg`; non-active matches render in `BorderFg`/`NotifyFg`. When `a.search.active` is true, `computeViewportHeightLocked` reserves 1 row for `renderSearchBarLocked` (`/ <query>  <count>  · enter next · shift+enter prev · esc close`, showing `"type to search"`, `"0 matches"`, or `"<i+1>/<n>"`). Because scanning runs only on search keystrokes — never on streaming deltas — O(1) streaming append cost is preserved.

### Prompt-to-prompt jumping

- **Anchor source:** `App.userMessages` records each rendered user-message block's ascending `startLine` (kept current by `appendUserMessageLocked` and transcript re-renders).
- **Jump rule:** Keys bound to `tui.altScreen.previousPrompt` (`PgUp` / `Alt+PgUp` / `Ctrl+Shift+Up` / `Ctrl+Up`) call `jumpPromptLocked(-1)`; keys bound to `tui.altScreen.nextPrompt` (`PgDn` / `Alt+PgDn` / `Ctrl+Shift+Down` / `Ctrl+Down`) call `jumpPromptLocked(+1)`. Pure `promptJumpTarget(starts, top, dir)` selects the greatest `start < top` (previous) or smallest `start > top` (next) and calls `a.vp.ScrollTo(target, vh, true)` with `FollowEnd` disarmed. At or beyond the first/last prompt, or when no prompts exist, the jump is a no-op.

---

## External editor (`Ctrl+G`) and clipboard image paste (`Ctrl+V`)

Editor handoff and image paste live in [`external_editor.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor.go), [`clipboard.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard.go), and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go), using pure Go standard library packages and OS CLI tools with zero CGo dependencies.

### External editor handoff (`Ctrl+G`)

- **Command resolution:** `resolveEditorArgv` checks `$VISUAL`, then `$EDITOR`, splitting on whitespace (`strings.Fields`) so multi-argument commands like `code --wait` work, falling back to `vi` (`externalEditorFallback`) when neither is set or both are blank.
- **Temp file and TTY handoff:** `prepareExternalEdit` writes the current `a.editor.Text()` to a temporary Markdown file (`os.CreateTemp("", "pi-native-tui-*.md")`) and appends its path to the resolved argv. `startExternalEdit` launches the child via `execEditorProcess` (wired to Bubble Tea's `tea.ExecProcess`, replaceable in unit tests) so `tea.Program` cleanly releases and restores raw mode and mouse capture around the child editor. Setup failures route through `failedExternalEdit` into the same `externalEditorDoneMsg` path.
- **Completion and cleanup:** `finishExternalEditLocked` always removes the temp file (`defer os.Remove(m.path)`) and recomputes viewport chrome height. On a zero exit and readable file, it strips at most one trailing `\n`, replaces the editor text (`a.editor.SetText`), recomputes autocomplete, and clears `a.notifyText`. On non-zero exit, missing binary, or read failure, prior editor text is preserved untouched and a failure notice is shown.

### Clipboard image paste (`Ctrl+V`)

- **Async platform probes:** Pressing `app.clipboard.pasteImage` (`Ctrl+V`) launches `readClipboardImageCmd` inside a `tea.Cmd` bounded by `clipboardReadTimeout` (`3 s`), returning `clipboardImageMsg` without blocking `Update`. `systemClipboard.ReadImage` selects platform tooling by `runtime.GOOS`:
  - **Linux:** Probes `wl-paste --type image/png`, then falls back to `xclip -selection clipboard -t image/png -o`. Distinguishes no installed tool (`errClipboardToolUnavailable`) from installed tool with no PNG on the clipboard (`errNoClipboardImage`).
  - **macOS (`darwin`):** Runs `osascript` to write `(the clipboard as «class PNGf»)` to a temp file (`pi-clip-*.png`, always removed via `defer os.Remove`) and reads back the PNG bytes, mapping missing `osascript` to `errClipboardToolUnavailable` and script errors or empty output to `errNoClipboardImage`.
  - **Other OSes:** Returns `errClipboardToolUnavailable` (`"Image paste needs wl-paste or xclip (Linux) or osascript (macOS)"`).
- **Pending attachment strip and removal:** Successful reads base64-encode bytes via `encodePendingImage` and append to `a.pendingImages`. `pendingImageStripLines` renders one truncated muted line above the editor (`[image #1 · <N> KB] ...  (Backspace on empty editor removes last)`), reserved in `computeViewportHeightLocked`. Pressing `Backspace` when `a.editor.IsEmpty()` pops the last pending image.
- **RPC attachment and lifecycle:** `attachPendingImagesLocked` embeds `"images": [{"type": "image", "mimeType": ..., "data": ...}]` into outbound `prompt`, `steer`, and `follow_up` RPC payloads and clears `a.pendingImages`. Slash commands do not call `attachPendingImagesLocked`, so running `/model`, `/theme`, `/search`, or other slash commands preserves pending images for the next prompt.

---

## Custom `<agentDir>/keybindings.json` and dynamic `/hotkeys`

Keybinding loading, normalization, and live `/hotkeys` display live in [`keybindings.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings.go), [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go), [`theme.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/theme.go) (`resolveAgentDir`), and [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go).

### Schema, defaults, and compatibility overrides

> **Designer decision (overturnable by owner):** Pi core defines `tui.altScreen.*` in [`packages/tui/src/keybindings.ts`](../../forks/pi/packages/tui/src/keybindings.ts) and merges/overrides them in [`packages/coding-agent/src/core/keybindings.ts`](../../forks/pi/packages/coding-agent/src/core/keybindings.ts) (`KEYBINDINGS`), where non-Windows defaults use `ctrl+shift+f`, `ctrl+shift+up`/`ctrl+up`, `ctrl+shift+down`/`ctrl+down`, `shift+ctrl+p`, and `pageUp`/`pageDown`. Because `pi-native-tui` has no viewport page-scroll handler in `handleEditorKey` and ships `Ctrl+F`, `PgUp`/`Alt+PgUp`/`PgDn`/`Alt+PgDn`, and `Alt+P` so legacy terminals that cannot distinguish `Ctrl+Shift+*` keep working, `kbDefaultSpecs()` recognizes all 61 Pi core actions (47 `app.*` + 14 `tui.altScreen.*`) and adjusts six defaults relative to Pi core's non-Windows `KEYBINDINGS`. Any explicit entry in `<agentDir>/keybindings.json` (including `[]` to unbind) replaces that action's full default list, so users wanting strict classic-Pi bindings can override cleanly.

| Action ID | Pi core non-Windows default | `pi-native-tui` default | Why adjusted |
| :--- | :--- | :--- | :--- |
| `tui.altScreen.search` | `"ctrl+shift+f"` | `["ctrl+f", "ctrl+shift+f"]` | Keeps `Ctrl+F` working on legacy terminals alongside `Ctrl+Shift+F`. |
| `tui.altScreen.previousPrompt` | `["ctrl+shift+up", "ctrl+up"]` | `["pgup", "alt+pgup", "ctrl+shift+up", "ctrl+up"]` | Preserves shipped `PgUp`/`Alt+PgUp` prompt jump alongside Pi core keys. |
| `tui.altScreen.nextPrompt` | `["ctrl+shift+down", "ctrl+down"]` | `["pgdown", "alt+pgdown", "ctrl+shift+down", "ctrl+down"]` | Preserves shipped `PgDn`/`Alt+PgDn` prompt jump alongside Pi core keys. |
| `app.model.cycleBackward` | `"shift+ctrl+p"` | `["ctrl+shift+p", "alt+p"]` | Keeps `Alt+P` legacy/WSL fallback alongside `Ctrl+Shift+P`. |
| `tui.altScreen.pageUp` | `"pageUp"` | `[]` | Unbound so `previousPrompt` owns `pgup` cleanly within `tui.altScreen.*`. |
| `tui.altScreen.pageDown` | `"pageDown"` | `[]` | Unbound so `nextPrompt` owns `pgdown` cleanly within `tui.altScreen.*`. |

### Normalization, scoping, and fallback safety

- **Agent-dir lookup and parsing:** `NewApp` resolves `<agentDir>` via `resolveAgentDir` (`AppConfig.AgentDir` → `PI_CODING_AGENT_DIR` → `~/.pi/agent`) and calls `loadKeybindingTable(app.agentDir)` once at startup. UTF-8 BOMs are stripped; `$schema` keys are ignored silently. Each override accepts a single string or a string array (`parseKbSpecs`); `null`, numbers, objects, or empty/invalid specs fall back to that action's default.
- **Canonical key form:** `normalizeKeySpec` trims and lowercases input, normalizes modifiers (`control`→`ctrl`, `meta`/`option`→`alt`, `shift`) into Bubble Tea v2's canonical `ctrl+alt+shift+<key>` order, maps Pi/DOM aliases (`escape`→`esc`, `return`→`enter`, `pageup`→`pgup`, `pagedown`→`pgdown`, `del`→`delete`), and accepts the 15 named keys (`kbKnownKeyNames`), `f1`–`f12`, or single-rune keys.
- **Per-scope disjointness:** `App.handleEditorKey` dispatches the 19 actions in `kbDispatchedActions` (`app.interrupt`, `app.clear`, `app.exit`, `app.model.select`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.thinking.cycle`, `app.thinking.toggle`, `app.tools.inspect`, `app.tools.expand`, `app.tools.collapseAll`, `app.tools.expandAll`, `app.message.followUp`, `app.message.dequeue`, `app.editor.external`, `app.clipboard.pasteImage`, `tui.altScreen.search`, `tui.altScreen.previousPrompt`, `tui.altScreen.nextPrompt`). Default keys are pairwise disjoint within those 19 dispatched editor actions and pairwise disjoint within the 14 `tui.altScreen.*` actions (enforced by `TestKeybindingDefaultsDisjointWithinScopes`). Cross-mode overlaps between non-dispatched search-mode schema entries (`tui.altScreen.searchClose: "escape"`, `tui.altScreen.searchNext: ["enter", "ctrl+g"]`) and editor `app.*` entries (`app.interrupt`, `app.editor.external`) remain legal for schema compatibility.
- **Resilient fallback and warnings:** Missing `keybindings.json` is silent. Unreadable files, malformed JSON, unknown action IDs, wrong value types, and invalid key specs never prevent startup: each appends a message to `keybindingTable.warnings` (emitted as `"keybindings_warning"` debug-log events in `App.Run`) while leaving unaffected and default bindings intact.
- **Dynamic `/hotkeys`:** `newHotkeysPanel(a.kb)` in [`quick_session.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/quick_session.go#L264-L283) formats every action-backed row in `hotkeyGroups` through `kb.label(action)` (e.g., `"Ctrl+I / Alt+I"`, or `"(unbound)"` for `[]`), reflecting live `<agentDir>/keybindings.json` overrides alongside non-table keys (`Enter`, `/`, `@`, `Tab`, `Alt+M`, `Drag`, overlay keys).

---

## Known parity limits

These audited behaviors in the built tree (`8c43db66bb`) remain intentional limits or tracked follow-ups and must carry forward when this design graduates into [`docs/reference/native-tui-daily-driver/`](../reference/native-tui-daily-driver/README.md):

1. **Read-only `/tree` and hardcoded picker filter keys:** `/tree` cannot move the active session leaf in place until `navigate_tree` is added to [`rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts). In [`picker.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go#L201-L206), `ctrl+o` and `shift+ctrl+o`/`ctrl+shift+o` are matched directly rather than consulting `app.tree.filter.cycleForward` / `app.tree.filter.cycleBackward` in `keybindingTable`.
2. **Mutex unlock defect on two early returns in search mode (follow-up bugfix):** In [`transcript_search.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go#L184-L216), `handleTranscriptSearchKeyLocked` returns `true` without calling `a.mu.Unlock()` on both intended no-op branches: when `tui.altScreen.search` is pressed while search is already open (lines 186–188) and when `backspace` is pressed on an empty query (lines 196–200). Both early returns deadlock the next event or `View()` call until a follow-up fix releases `a.mu` before returning `true` and adds regression tests.
3. **Plain-text ANSI strip on search-matched lines and async reset:** `highlightSearchLine` strips original ANSI SGR styling on lines containing a match while search is active (restoring full styling when `Esc` closes search). `hydrateMessagesLocked` does not clear `a.search` if a session reset arrives asynchronously while the search bar is open.
4. **Literal `"alt+enter"` streaming follow-up check:** [`app.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go#L1490-L1626) matches `a.kb.hit(keyStr, kbMessageFollowUp)` to enter submit handling, but the inner streaming branch tests `if keyStr == "alt+enter"` literally; rebinding `app.message.followUp` to another key therefore submits `steer` instead of `follow_up` while streaming until that branch checks `a.kb.hit(keyStr, kbMessageFollowUp)`.
5. **External editor remote-state sync and PNG-only text-gated image paste:** `finishExternalEditLocked` updates `a.editor` and `a.autocomplete` locally without sending `SendEditorState(text)` until the next keystroke. Clipboard image paste probes `image/png` only, enforces no byte-size cap beyond the `3 s` read timeout, requires non-empty editor text to submit (`!a.editor.IsEmpty()` gates `Enter`), and retains `a.pendingImages` across `Ctrl+C` editor clears (use `Backspace` on an empty editor to remove pending images).

---

## Pure-decision / effectful-shell split and one-writer rules

| Mechanism | Pure decision layer | Effectful shell |
| :--- | :--- | :--- |
| Session branching (`/tree`, `/fork`, `/clone`) | `treeNodeVisible`, `describeTreeEntry`, `firstLineOf`, `formatTreeTimestamp`, `flattenSessionTree`, `buildTreePickerItems`, `treeOverlayTitle`, `buildForkPickerItems`, `rpc.SessionTreeMessage.Text` | `loadPickerCmd`, `handlePickerLoaded`, `pickerOverlay.cycleTreeFilter`, `forkCmd`, `handleForkDone`, `cloneCmd`, `handleCloneDone`, `reloadSessionTranscriptCmd`, `hydrateMessagesLocked`, `rpc.Client` (`GetTree`, `GetForkMessages`, `Fork`, `Clone`) |
| Transcript search & prompt jump | `findTranscriptMatches`, `foldRunes`, `runesEqual`, `transcriptSearch.stepMatch`, `promptJumpTarget`, `parseSearchCommand`, `transcriptSearchHighlights`, `highlightSearchLine`, `searchSpanStyle`, `renderSearchBarLocked` | `openTranscriptSearchLocked`, `closeTranscriptSearchLocked`, `refreshTranscriptSearchLocked`, `stepTranscriptSearchLocked`, `centerActiveMatchLocked`, `jumpPromptLocked`, `handleTranscriptSearchKeyLocked`, `App.View` |
| External editor & image paste | `resolveEditorArgv`, `clipboardNotice`, `encodePendingImage`, `pendingImageStripLines` | `prepareExternalEdit`, `startExternalEdit`, `failedExternalEdit`, `finishExternalEditLocked`, `systemClipboard.ReadImage` (`readLinux`, `readDarwin`), `readClipboardImageCmd`, `attachPendingImagesLocked`, `App.Update` |
| Custom keybindings & `/hotkeys` | `kbDefaultSpecs`, `normalizeKeySpec`, `isKbFunctionKey`, `parseKbSpecs`, `defaultKeybindingTable`, `keybindingTable.specsFor`, `keybindingTable.hit`, `keybindingTable.label`, `kbDisplayKey`, `newHotkeysPanel` | `resolveAgentDir`, `loadKeybindingTable` (`os.ReadFile`), `App.Run` (`logDebug("keybindings_warning", ...)`), `App.handleEditorKey` |

### One-writer rules

| State | Single writer | Concurrency / ordering rule |
| :--- | :--- | :--- |
| `App.picker` (`pickerTree`, `pickerFork`) and `pickerOverlay.tree` | `App` under `a.mu` (`handlePickerLoaded`, `pickerUpdateLocked`, `handlePickerKey`) | `sessionTreeState` is owned exclusively by the open picker overlay; RPC loads arrive via `pickerLoadedMsg`. |
| Session transcript state (`vp`, `activityGroups`, `semanticEntries`, `userMessages`, `textBlocks`, `toolCards`, `bashActive`) | `App` under `a.mu` (`hydrateMessagesLocked`, `handleSessionHydrated`) | `/fork` reloads asynchronously via `reloadSessionTranscriptCmd` and applies reset atomically in a single `a.mu` acquisition. |
| `App.search` (`active`, `query`, `matches`, `current`) | `App` under `a.mu` (`openTranscriptSearchLocked`, `closeTranscriptSearchLocked`, `refreshTranscriptSearchLocked`, `stepTranscriptSearchLocked`, `handleTranscriptSearchKeyLocked`) | Never mutated from `View()` (which only reads `transcriptSearchHighlights()`); never mutates `viewport.State` lines. |
| `App.pendingImages` | `App` under `a.mu` (`clipboardImageMsg` handler, `handleEditorKey` empty-editor `backspace`, `attachPendingImagesLocked`) | Clipboard probe runs in a `tea.Cmd` with a `3 s` timeout and reports back solely through `clipboardImageMsg`. |
| `App.kb` (`*keybindingTable`) | `NewApp` (constructed once at startup) | Effectively immutable after `NewApp`; safe to read across `Update`, `View`, and `Run` without re-reading disk. |

---

## Edge cases, failure modes, and forbidden behavior

- **Degenerate inputs:** Empty tree or empty fork-message list shows an informative notice instead of opening an empty picker; empty search query produces zero matches and displays `"type to search"` (note: pressing `Backspace` on an empty query or re-pressing `tui.altScreen.search` while open hits the unfixed mutex-unlock defect in [Known parity limits](#known-parity-limits)); jumping on an empty transcript or at the first/last prompt is a silent no-op; empty `$VISUAL`/`$EDITOR` falls back to `vi`; empty clipboard output or non-PNG clipboard content degrades to `"No image on clipboard"`; empty keybinding list `[]` explicitly unbinds an action and renders `"(unbound)"` in `/hotkeys`; missing `keybindings.json` loads defaults with zero warnings.
- **Disconnected RPC client (`a.cfg.Client == nil`):** None of the four mechanisms panic when offline:
  - `/tree` and `/fork` return empty `pickerLoadedMsg` and display `"No session entries yet"` / `"No user messages to fork from"`; `forkCmd`, `cloneCmd`, and `reloadSessionTranscriptCmd` return `errRPCNotConnected` and display `"Fork failed: ..."`, `"Clone failed: ..."`, or keep the existing transcript intact.
  - Transcript search, prompt jumping, external editor, clipboard image paste, custom keybindings, and `/hotkeys` operate purely locally (outbound `SendEditorState` and `prompt` calls are skipped when `client == nil`).
- **Timeouts and defaults (with units):** Clipboard probe timeout is `3 s` (`clipboardReadTimeout`); external editor fallback binary is `vi`; tree summary truncation is `100` runes (`firstLineOf`); tree filter starts at `treeFilterDefault`; keybindings load once at startup from `<agentDir>/keybindings.json`.
- **Failure paths:** Failed or cancelled `fork` leaves the editor and transcript unchanged; failed `get_state` after a successful `clone` reports the clone succeeded with a state-refresh warning; non-zero external editor exit or temp-file read failure keeps prior editor text and removes the temp file; malformed `keybindings.json` or invalid per-action overrides fall back to defaults and log `"keybindings_warning"` without blocking startup.
- **Forbidden behavior:** Never map `/tree` selection silently to RPC `fork`; never mutate `viewport.State` document lines to render search highlights; never run external editors without `tea.ExecProcess` TTY handoff; never probe the system clipboard synchronously on Bubble Tea's `Update` loop; never add CGo dependencies or break `-mod=vendor` builds; never fail startup on malformed or partial `keybindings.json`.

---

## What done looks like

Verified at `8c43db66bb` with 47 focused Go `-race` tests (`-mod=vendor`) across [`session_branch_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/session_branch_test.go), [`transcript_search_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search_test.go), [`external_editor_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/external_editor_test.go), [`clipboard_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/clipboard_test.go), and [`keybindings_test.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/keybindings_test.go):

1. **Session branching overlays (tested):** `/tree`, `/fork`, and `/clone` appear in built-in slash autocomplete; `/tree` renders the depth-first session forest with active-leaf marker, `Ctrl+O` / `Shift+Ctrl+O` filter cycling (`default` / `user-only` / `all`), incremental search, and read-only confirmation notice; `/fork` lists prior user messages, prefills returned text on fork, and atomically reloads state and transcript; `/clone` clones the active branch and refreshes session state and welcome header.
2. **In-transcript search and prompt jumping (tested core paths; two broken early-return paths open):**
   - **Tested and passing:** `Ctrl+F` / `Ctrl+Shift+F` and `/search [query]` open the search bar, typing and deleting non-empty queries recomputes case-insensitive ephemeral highlights without mutating `viewport.State`, `Enter`/`Ctrl+N` and `Shift+Enter`/`Ctrl+P` wrap forward/backward while centering the active match and disarming `FollowEnd`, and `Esc` closes the bar and clears highlights cleanly; `PgUp` / `Alt+PgUp` / `Ctrl+Shift+Up` / `Ctrl+Up` and `PgDn` / `Alt+PgDn` / `Ctrl+Shift+Down` / `Ctrl+Down` jump between user-prompt blocks and clamp cleanly at bounds.
   - **Broken and untested (follow-up fix required):** Re-pressing the bound `tui.altScreen.search` shortcut while the search bar is already open, and pressing `Backspace` on an empty search query, both return early from `handleTranscriptSearchKeyLocked` ([`transcript_search.go`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/transcript_search.go#L184-L216)) without releasing `a.mu`, causing a deadlock rather than the intended no-op.
3. **External editor and clipboard image paste (tested):** `Ctrl+G` hands off editor text to `$VISUAL` / `$EDITOR` / `vi` via `tea.ExecProcess`, reloads saved edits (dropping one trailing newline) or preserves prior text on failure while always deleting the temp `.md` file; `Ctrl+V` probes `wl-paste`/`xclip` (Linux) or `osascript` (macOS) off the `Update` loop with a `3 s` timeout, shows `[image #N · K KB]` pills removable via empty-editor `Backspace`, attaches base64 `images[]` to `prompt`/`steer`/`follow_up`, and preserves pending images across slash commands.
4. **Custom keybindings and dynamic `/hotkeys` (tested):** `<agentDir>/keybindings.json` loads at startup with canonical key normalization, 61 recognized Pi core action IDs, per-scope disjoint defaults, resilient fallback with debug-log warnings on malformed entries, 19 dispatched editor actions, and live binding reflection in `/hotkeys`.

**Graduation candidate:** This design is `stage: BUILT` with zero open questions and is ready to graduate into [the native TUI daily driver reference constellation](../reference/native-tui-daily-driver/README.md) via `system-doc` (retaining [Known parity limits](#known-parity-limits) and scheduling the `handleTranscriptSearchKeyLocked` unlock fix).

---

## Decision Ledger

All entries below record designer and operator design decisions (not owner rulings; the owner may overturn any row). Zero open questions remain.

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | Ship `/tree` as a read-only interactive tree inspector over `get_tree` with `Ctrl+O` / `Shift+Ctrl+O` filter cycling (`default`, `user-only`, `all`) rather than silently mapping `/tree` confirmation to RPC `fork`; deliver branching via `/fork` (`get_fork_messages` + `fork` + atomic `get_state`/`get_messages` reload) and `/clone` (`clone` + `get_state`), deferring in-place leaf navigation to a follow-up adding `navigate_tree` to `forks/pi` RPC (designer decision; owner may overturn; structural fix). | 2026-12-23 | [Session branching overlays (`/tree`, `/fork`, `/clone`)](#session-branching-overlays-tree-fork-clone), [Known parity limits](#known-parity-limits) | ✅ |
| D2 | Implement in-transcript search (`Ctrl+F` / `/search [query]`) as an ephemeral view-layer highlight overlay over ANSI-stripped viewport lines scanned on search keystrokes (never mutating `viewport.State` or streaming append cost) with wrap-around navigation centering matches with `FollowEnd` disarmed, paired with clamped prompt-to-prompt jumping over `App.userMessages` `startLine` anchors (designer/operator decision; structural fix). | 2026-12-23 | [In-transcript search (`Ctrl+F` / `/search`) and prompt-to-prompt jumping](#in-transcript-search-ctrlf--search-and-prompt-to-prompt-jumping), [Known parity limits](#known-parity-limits) | ✅ |
| D3 | Implement `Ctrl+G` external editor handoff via `$VISUAL`/`$EDITOR`/`vi` and `tea.ExecProcess` over a cleaned-up `.md` temp file, and CGo-free `Ctrl+V` PNG clipboard paste via `3 s`-bounded async platform CLI probes (`wl-paste` → `xclip` on Linux, `osascript` on macOS) with a pending-image pill strip, empty-editor `Backspace` removal, and `images[]` attachment on `prompt`/`steer`/`follow_up` while preserving pending images across slash commands (designer/operator decision; structural fix). | 2026-12-23 | [External editor (`Ctrl+G`) and clipboard image paste (`Ctrl+V`)](#external-editor-ctrlg-and-clipboard-image-paste-ctrlv), [Known parity limits](#known-parity-limits) | ✅ |
| D4 | Load `<agentDir>/keybindings.json` across all 61 Pi core `app.*` and `tui.altScreen.*` action IDs with six compatibility default overrides (`tui.altScreen.search`, `previousPrompt`, `nextPrompt`, `app.model.cycleBackward`, and unbinding `pageUp`/`pageDown`), per-scope default disjointness across the 19 dispatched editor actions and 14 `tui.altScreen.*` actions, search-mode interception precedence ahead of `handleEditorKey` (with the two early-return unlock defects tracked in [Known parity limits](#known-parity-limits)), resilient fallback with debug-log warnings, and live binding display in `/hotkeys` (designer decision; owner may overturn; structural fix). | 2026-12-24 | [Custom `<agentDir>/keybindings.json` and dynamic `/hotkeys`](#custom-agentdirkeybindingsjson-and-dynamic-hotkeys), [Input precedence and session transitions](#input-precedence-and-session-transitions) | ✅ |
