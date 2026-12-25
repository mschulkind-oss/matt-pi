---
title: Pi Core vs. Pi Native TUI — Complete Parity Inventory
status: accepted
stage: DECIDED
date: 2026-12-24
---

# Pi Core vs. Pi Native TUI — Complete Parity Inventory

Exhaustive inventory extracted directly from `forks/pi/packages/coding-agent/` (Pi Core) and `yolo-packs/pi-native-tui/src/` (Native Pi) + `extensions/`.

**Dispositions (for owner sign-off):**
- **Match** — must behave equivalently to Pi Core and be enforced by an automated parity test.
- **Skip** — intentionally not carrying over to Native Pi (e.g. legacy Ink/TUI-mode-only knobs or out-of-scope flows).
- **Defer** — valuable, but lower priority than daily-driver parity.

**Status legend:** `Match` (shipped & equivalent), `Partial` (implemented with gaps), `Missing` (not implemented in Native).

---

## 1. Built-in Slash Commands (26 in Pi Core)

| Command | Core Description | Native Status | Proposed Disposition | Parity Test |
|---|---|---|---|---|
| `/settings` | Open settings menu | Partial (5 settings vs 35) | **Match** (core subset + Theme) | Tested (`menu-parity.mjs`) |
| `/model [p/m]` | Select model (current first) | Match (arg + picker) | **Match** | Tested (`menu-parity.mjs`) |
| `/tree` | Navigate session tree / switch branch | Partial (read-only view, no branch switch / labels) | **Match** (add branch switch + labels) | Tested (`menu-parity.mjs`) |
| `/thinking [lvl]` | Set thinking level | Match | **Match** | Needs Test |
| `/context-limit` | Set context token limit | Missing | **Defer** | — |
| `/scoped-models` | Enable/disable models for `Ctrl+P` cycling | Missing | **Match** | Needs Test |
| `/export [path]` | Export session (HTML / JSONL) | Match | **Match** | Needs Test |
| `/import <path>` | Import a JSONL session | Missing | **Defer** | — |
| `/share` | Share session via Radius / GitHub gist | Missing | **Skip** (or passthrough) | — |
| `/bug [desc]` | Report a bug | Missing | **Skip** | — |
| `/copy` | Copy last assistant message | Match | **Match** | Needs Test |
| `/name [title]` | Set session display name | Match | **Match** | Needs Test |
| `/session` | Show session info and stats | Match | **Match** | Needs Test |
| `/changelog` | Show changelog entries | Missing | **Skip** | — |
| `/hotkeys` | Show all keyboard shortcuts | Match | **Match** | Tested (`menu-parity.mjs`) |
| `/fork` | Fork from a previous user message | Match | **Match** | Tested (`menu-parity.mjs`) |
| `/clone` | Duplicate session at current position | Match | **Match** | Needs Test |
| `/trust` | Save project trust decision | Missing | **Defer** | — |
| `/login [prov]` | Configure provider authentication | Missing | **Defer** (CLI passthrough works) | — |
| `/logout` | Remove provider authentication | Missing | **Defer** | — |
| `/new` | Start a new session | Match | **Match** | Needs Test |
| `/compact` | Manually compact session context | Match | **Match** | Needs Test |
| `/resume` | Resume another session (mtime, tail rename, clean list) | Partial (missing scope All/Folder, rename `Ctrl+R`, delete `Ctrl+D`, sort toggle) | **Match** (add `Ctrl+R` rename, `Ctrl+D` delete, `Tab` all-folders) | Tested (`menu-parity.mjs`) |
| `/history` | Show prompt history | Missing | **Match** | Needs Test |
| `/reload` | Reload extensions, skills, prompts, themes, keybindings | Missing | **Match** | Needs Test |
| `/quit` | Quit Pi | Match | **Match** | Needs Test |
| `/theme` *(Native extra)* | Quick theme picker | Match | **Match** (keep) | Tested (`menu-parity.mjs`) |
| `/search` *(Native extra)* | Transcript search | Match | **Match** (keep) | Needs Test |

---

## 2. Keybindings & Shortcuts (Pi Core `keybindings.ts`)

| Action | Default Key | Native Status | Proposed Disposition | Parity Test |
|---|---|---|---|---|
| `app.interrupt` | `Esc` | Match | **Match** | Needs Test |
| `app.clear` | `Ctrl+C` | Match | **Match** | Needs Test |
| `app.exit` | `Ctrl+D` | Match | **Match** | Needs Test |
| `app.suspend` | `Ctrl+Z` | Missing | **Defer** | — |
| `app.thinking.cycle` | `Shift+Tab` | Match | **Match** | Needs Test |
| `app.thinking.save` | *(unbound)* | Missing | **Skip** | — |
| `app.model.cycleForward` | `Ctrl+P` | Match | **Match** | Needs Test |
| `app.model.cycleBackward` | `Ctrl+Shift+P` / `Alt+P` | Match | **Match** | Needs Test |
| `app.model.select` | `Ctrl+L` | Match | **Match** | Needs Test |
| `app.tools.expand` | `Ctrl+O` | Match | **Match** | Needs Test |
| `app.tools.inspect` | `Ctrl+I` / `Alt+I` | Partial | **Match** | Needs Test |
| `app.tools.collapseAll` | *(bound)* | Partial | **Match** | Needs Test |
| `app.tools.expandAll` | `Ctrl+Shift+O` | Match | **Match** | Needs Test |
| `app.thinking.toggle` | `Ctrl+T` | Match | **Match** | Needs Test |
| `app.editor.external` | `Ctrl+G` | Match | **Match** | Needs Test |
| `app.message.copy` | `Ctrl+X` | Missing | **Match** | Needs Test |
| `app.message.followUp` | `Alt+Enter` | Match | **Match** | Needs Test |
| `app.message.sendNow` | `Ctrl+Enter` | Match (just landed) | **Match** | Needs Test |
| `app.message.dequeue` | `Alt+Up` | Match | **Match** | Needs Test |
| `app.clipboard.pasteImage` | `Ctrl+V` | Match | **Match** | Needs Test |
| `app.session.*` (in `/resume`) | `Tab` scope, `Ctrl+S` sort, `Ctrl+N` named, `Ctrl+R` rename, `Ctrl+D` delete, `Ctrl+P` path | Missing | **Match** (`Ctrl+R`, `Ctrl+D`, `Ctrl+N`, `Tab`) | Needs Test |
| `app.tree.*` (in `/tree`) | `Ctrl+O` / `Ctrl+D/T/U/L/A` filters, `Shift+L` label, `←/→` fold | Partial (`Ctrl+O` filter only) | **Match** | Needs Test |
| `tui.altScreen.previousPrompt` / `nextPrompt` | `PgUp`/`PgDn` / `Ctrl+Up`/`Down` | Match | **Match** | Needs Test |
| `tui.altScreen.search` | `Ctrl+F` | Match | **Match** | Needs Test |
| Editor: Prompt history | `Up` / `Down` | Match (just landed; needs hydration from resumed session) | **Match** | Tested (unit) |
| Editor: Undo / Kill / Yank / Word nav | `Ctrl+_`, `Ctrl+K`, `Ctrl+U`, `Ctrl+W`, `Ctrl+Y`, `Alt+←/→` | Partial (`bubbles/textarea` defaults; verify all) | **Match** | Needs Test |
| Editor: `!` / `!!` shell execution | `!cmd`, `!!cmd` | Match | **Match** | Needs Test |
| Editor: Double-Esc action | `Esc Esc` | Missing | **Match** | Needs Test |

---

## 3. Transcript & Session Lifecycle Messages / Events (`interactive-mode.ts`)

| Event / Message Type | Core Behavior | Native Status | Proposed Disposition | Parity Test |
|---|---|---|---|---|
| `session-lifecycle-v1` ("Started / Resumed / Forked at ...") | Rendered inline in transcript on startup/resume/fork (`extensions/session-lifecycle.ts`) | **Missing** (`ctx.mode !== "tui"` skips writing AND Native doesn't render `custom` entries!) | **Match** | Needs Test |
| `entry_appended` + `registerEntryRenderer` | Renders extension custom entries (`session-lifecycle`, `working-stopwatch` aborted runs, etc.) inline in transcript | **Missing** | **Match** | Needs Test |
| `session-recap` widget on resume | Shows recap summary widget above editor when resuming (`extensions/session-recap`) | **Missing** (`ctx.mode !== "tui"` blocks it!) | **Match** | Needs Test |
| `turn-bell` on turn end | Rings terminal bell when turn completes (`extensions/turn-bell.ts`) | **Missing** (`ctx.mode !== "tui"` blocks it!) | **Match** | Needs Test |
| `compaction_start` / `compaction_end` | Shows compacting spinner + compaction summary banner in transcript | **Missing** | **Match** | Needs Test |
| `auto_retry_start` / `auto_retry_end` | Shows retry countdown & attempt notice | **Missing** | **Match** | Needs Test |
| `queue_update` | Live-syncs queued steering/follow-up strip from backend (clears steer when delivered between tool calls!) | **Missing** (Native mirrors locally & only clears on `agent_end`!) | **Match** | Needs Test |
| `session_info_changed` | Updates session title in header/footer live after `/name` or auto-rename | **Missing** | **Match** | Needs Test |
| `thinking_level_changed` | Updates editor border color & footer live | Partial (local only) | **Match** | Needs Test |
| `model_fallback` / `model_context_shrink_warning` | Inline warning when model falls back or context shrinks | **Missing** | **Match** | Needs Test |
| `tool_call_stall` / `hook_stall` / `loop_detected` | Inline stall/loop warning | **Missing** | **Match** | Needs Test |
| `bash_execution_update` | Streams `!` / `!!` command output live | Partial | **Match** | Needs Test |
| `agent_settled` | Marks turn fully settled | **Missing** | **Defer** | — |
| `summarization_retry_*` | Compaction summarization retry notices | **Missing** | **Defer** | — |
| `message_start` / `message_update` / `message_end` | Streaming thinking, text, tool calls | Match | **Match** | Tested (`full-session-parity.mjs`) |
| `tool_execution_start` / `update` / `end` | Compact activity rows (`shell`, `read`, `edit`, etc.) | Match | **Match** | Tested (`full-session-parity.mjs`) |
| Transient `notify` messages | Auto-clear after a few seconds | Match (just fixed for theme/resume/model; audit remaining `a.notifyText =`) | **Match** | Tested (unit) |

---

## 4. Settings Menu (All 35 Items in Pi Core `settings-selector.ts`)

| Setting | Native Status | Proposed Disposition | Notes |
|---|---|---|---|
| **Thinking level** | Match | **Match** | In `/settings` + `Shift+Tab` |
| **Steering mode** (`one-at-a-time` / `all`) | Match | **Match** | In `/settings` |
| **Follow-up mode** (`one-at-a-time` / `all`) | Match | **Match** | In `/settings` |
| **Auto-compact** | Match | **Match** | In `/settings` |
| **Auto-retry** | Match | **Match** | In `/settings` |
| **Theme** (Light / Dark / Custom) | Partial (`/theme` only, not inside `/settings`) | **Match** | Add to `/settings` too |
| **Hide thinking** | Missing | **Match** | Respect `hideThinkingBlock` in `settings.json` + toggle in `/settings` |
| **Activity view** (restingMode, headRows, tailRows) | Partial | **Match** | Expose in `/settings` |
| **Double-escape action** (`tree` / `fork` / `none`) | Missing | **Match** | Wire `Esc Esc` + setting |
| **Tree filter mode** | Missing | **Match** | Default filter for `/tree` |
| **Show images** / **Image width** / **Auto-resize** / **Block images** | Missing | **Defer** | Terminal image rendering |
| **Quiet startup** | Missing | **Match** | Suppress verbose welcome header |
| **Show link URLs** | Missing | **Defer** | Markdown link rendering |
| **Mermaid diagrams** | Missing | **Defer** | Diagram rendering |
| **Warnings** / **Notices** / **Cache warming** / **Transport** / **HTTP idle timeout** / **Default project trust** / **Default thinking per model** | Missing | **Defer** | Backend settings persisted to `settings.json` |
| **Transcript presentation** (compact/legacy) | N/A | **Skip** | Native is compact-first |
| **TUI mode** / **Fullscreen exit output** / **Fullscreen scrollbar** / **Fullscreen copy on select** / **Fullscreen wheel scrolling** / **Clear on shrink** / **Show hardware cursor** / **Editor padding** / **Output padding** / **Autocomplete max items** / **Terminal progress** / **Collapse changelog** / **Skill commands** / **Session share destination** | N/A | **Skip** | Core Ink/Node TUI implementation knobs |

---

## 5. Planned Parity Test Gates (So Nothing Ever Drifts Again)

| Gate | File | What It Enforces | Status |
|---|---|---|---|
| **Formatter / Component Visual Diff** | `tools/storybook/diff.mjs` | 48 fixture pairs across 80/120/160 cols | Live in CI |
| **Full-Session Transcript & Theme RGB Parity** | `tools/storybook/full-session-parity.mjs` | Shared `dark-readable` theme, exact RGB for `userMessageBg` / `shell` / `thinkingMedium` border, blank lines below prompts, top+bottom borders | Live in CI |
| **Menu Equivalence Gate** | `tools/storybook/menu-parity.mjs` | Side-by-side PTY run of Original Pi vs Native (real Pi `--mode rpc`) on `/resume`, `/theme`, `/settings`, `/tree`, `/fork`, `/model`, `/hotkeys` | Live in CI |
| **Lifecycle & RPC Event Parity Gate** *(planned)* | `tools/storybook/lifecycle-parity.mjs` | `Started/Resumed at ...` boundary markers, `queue_update` clearing steer between tool calls, `compaction_*`, `auto_retry_*`, `session_info_changed`, `Ctrl+Enter` interrupt-and-send, `Up`/`Down` prompt history | Next |
| **Command & Keybinding Matrix Gate** *(live)* | `tests/tools/parity-matrix.test.mjs` | Mechanically checks every `Match`-disposition command, keybinding, RPC event, and extension `ctx.hasUI` gate | Live |

---

## 6. Remaining `Match` Implementation Slices (Wave 5)

Each slice is independent and safe to run in parallel via `tillr-drain`:

1. **`item-native-tui-resume-hotkeys`** — Add Pi Core `/resume` picker hotkeys to `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` (`picker.go`, `app.go`) and `yolo-packs/pi-native-tui/src/internal/rpc/` (`helpers.go`, `types.go`). The concrete mechanisms below are designer decisions (the owner may overturn any of them):
   - **`Ctrl+R` inline rename:** Single-writer split by target. When the highlighted session's canonical path matches the active session (`a.sessionState.SessionFile` in `app.go`) and `a.cfg.Client != nil`, call the existing `(*rpc.Client).SetSessionName(ctx, name)` (`set_session_name` RPC in `internal/rpc/helpers.go`) so the live Pi subprocess remains the sole writer of the open file and keeps its in-memory `leafId`, `sessionName`, and `session_info_changed` notifications in sync. For any inactive session (or when `a.cfg.Client == nil`), add and call `rpc.RenameSession(sessionPath, name string) error` in `internal/rpc/helpers.go`: sanitize `name` (replace `\r`/`\n` with spaces, trim, reject empty), read the last non-header entry's `id` in `sessionPath` (or JSON `null` if none), generate a fresh 8-hex-char `id`, and append one newline-terminated JSONL line (`{"type":"session_info","id":"<8-hex>","parentId":<lastID-or-null>,"timestamp":"<RFC3339-UTC>","name":"<sanitized>"}`, prefixing `\n` if the file does not end with `\n`) so Pi Core's `SessionManager` branch tree stays intact on resume. In `pickerOverlay`, `Ctrl+R` enters an inline `Rename Session` prompt prefilled with `session.Name` (`Enter` saves; empty/whitespace-only is a no-op; `Esc` cancels back to the list without closing `/resume`), then refreshes the active scope while keeping selection on the renamed path.
   - **`Ctrl+D` delete with inline confirmation:** If the highlighted session's canonical path matches `a.sessionState.SessionFile`, refuse deletion with an inline error notice (`"Cannot delete the currently active session"`) without entering confirmation. Otherwise, use inline confirmation inside `pickerOverlay` (no separate dialog overlay): `Ctrl+D` sets `confirmingDeletePath`, highlights the row in error color, replaces the picker footer hint with `Delete session? Enter confirm · Esc cancel`, and intercepts all keys (`Enter` confirms, `Esc`/`Ctrl+C` cancels confirmation without closing `/resume`, other keys ignored). Add and call `rpc.DeleteSession(sessionPath string) error` in `internal/rpc/helpers.go` to verify `sessionPath` is a regular `.jsonl` session file (not a directory or `.jsonl.*` sidecar) and remove it permanently from disk via `os.Remove(sessionPath)` (no external `trash` CLI dependency). On success, refresh the active scope and show `"Session deleted"` inline; on error, show the error inline without closing `/resume`.
   - **`Ctrl+N` named-only filter toggle:** In `pickerOverlay.Update` (`picker.go`), override the generic `case "down", "ctrl+n"` binding when `p.kind == pickerResume` so `ctrl+n` toggles a `namedOnly` filter (`down` still moves the cursor down). When `namedOnly` is true, `applyFilter()` restricts candidates to sessions with `strings.TrimSpace(item.session.Name) != ""` before query matching, and displays the state (`Name: Named` vs `Name: All`) in the `/resume` header/footer.
   - **`Tab` Current Folder / All Folders scope toggle:** Local filesystem scan (no new RPC). Add `rpc.ListAllSessions(agentDir string) ([]SessionInfo, error)` in `internal/rpc/helpers.go`, resolving `agentDir` identically to `rpc.DefaultSessionDir` (explicit `agentDir`, then `PI_CODING_AGENT_DIR`, then `~/.pi/agent`), scanning every subdirectory (including symlinked directories) under `<agentDir>/sessions/`, applying the same `.jsonl`/non-sidecar filter and `parseSessionFileSummary` parser as `rpc.ListSessions`, and returning sessions sorted newest-first (`Modified` desc, then `Timestamp` desc, then `Path` desc; missing `<agentDir>/sessions` returns `nil, nil`). Add `Cwd string` (`json:"cwd,omitempty"`) to `rpc.SessionInfo` (`internal/rpc/types.go`), populated from the `"session"` header entry's `cwd` field in `scanSessionChunk`. Pressing `Tab` in `/resume` toggles between `Current Folder` (`rpc.ListSessions(wsDir, agentDir)`) and `All Folders` (`rpc.ListAllSessions(agentDir)`), reloading asynchronously while preserving the query and `namedOnly` state, showing the active scope in the header, and displaying shortened `Cwd` in All Folders rows and `filterVal`. Keep `/resume` open with an empty-state hint to press `Tab` when the current folder has no sessions so users can switch to All Folders directly.
   - **Verification:** Add Go `-race` tests covering `Ctrl+R` (active RPC + inactive JSONL append preserving `parentId`), `Ctrl+D` (active-session guard, inline confirm/cancel, `os.Remove`), `Ctrl+N` (named-only filter without moving cursor), and `Tab` (`rpc.ListAllSessions` cross-folder discovery and scope toggle).
2. **`item-native-tui-tree-actions`** — Upgrade `/tree` in `session_branch.go` + `app.go` + `internal/rpc/session_branch.go` with filter hotkeys (`Ctrl+D` default, `Ctrl+T` no-tools, `Ctrl+U` user-only, `Ctrl+L` labeled-only, `Ctrl+A` all), fold/unfold (`←`/`→`), and Enter branch navigation / `Shift+L` label edit (via RPC where supported, with graceful notice fallback). Add Go `-race` tests.
3. **`item-native-tui-scoped-models`** — Implement `/scoped-models` picker in `picker.go` + `app.go` + `theme.go`/settings helper to enable/disable models persisted in `settings.json` (`enabledModels`), and respect `enabledModels` when cycling models with `Ctrl+P` / `Ctrl+Shift+P`. Add Go `-race` tests.
4. **`item-native-tui-double-esc-and-settings`** — Wire `Esc Esc` double-escape action (`tree` / `fork` / `none`, respecting `doubleEscapeAction` in `settings.json`) and add `Hide Thinking`, `Double-Escape Action`, and `Quiet Startup` toggles to `/settings` (persisted to `settings.json` and honored at runtime). Add Go `-race` tests.
5. **`item-native-tui-lifecycle-parity-gate`** — Add `tools/storybook/lifecycle-parity.mjs` and `tests/tools/lifecycle-parity.test.mjs` (wired into `npm run storybook:check` with `--check` support matching `diff.mjs`, `full-session-parity.mjs`, and `menu-parity.mjs`) verifying in a real PTY: `"Resumed at ..."` transcript marker, extension `notify` warnings appended to the scrollable transcript (not glued above input), blank line between activity row and assistant reply, `Ctrl+Enter` interrupt-and-send, and `↑`/`↓` prompt history recall.
   - **Startup hydration vs. pre-hydration `notify` contract (designer clarification, already implemented on trunk; owner may overturn):** `handleSessionHydrated` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` gates one-time startup hydration on `len(m.messages) > 0 && !a.startupHydrated` (verified by `TestStartupContinueHydratesEvenAfterStartupWarnings` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chrome_polish_test.go`). When an extension's `session_start` hook emits `ctx.ui.notify(..., "warning")` before `get_messages` completes, `handleSessionHydrated` snapshots any pre-hydration viewport lines below `a.welcomeLines`, hydrates the resumed transcript via `hydrateMessagesLocked`, appends `formatLifecycleMarker("resumed", time.Now())` (`"Resumed at ..."`), and re-appends the pre-hydration lines below it. No Go changes to `handleSessionHydrated` are needed for this slice; the gate must build `pi-native-tui` fresh from the current tree rather than reusing a stale binary or pre-fix diagnostic.
   - **Scrollable-transcript placement check for `notify` (designer clarification; owner may overturn):** `handleUIRequest` (`case "notify"`) routes extension notifications to `appendTranscriptNoticeLocked` rather than the `notifyText` chrome strip above the editor border. When a resumed transcript fills the viewport and follows the end, the final transcript line naturally sits directly above the editor's top `─` border; the PTY check should therefore verify scrollable-transcript placement either with a resumed fixture that leaves viewport rows below the warning or by scrolling up / appending a subsequent prompt and confirming the warning moves with the transcript rather than staying pinned above the input box.
