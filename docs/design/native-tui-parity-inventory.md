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
| `summarization_retry_*` | Retry countdown and error notice while a compaction or branch summary retries | **Missing** | **Match** ([H1 status indicator decisions](native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions)) | Needs Test |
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
| **Activity view** (restingMode, headRows, tailRows) | Partial | **Match** | Expose `restingMode` in `/settings`, as Core does; [M1 of the lockstep audit](native-tui-lockstep-parity-audit.md#m1-activity-rows-and-the-resting-view-setting) specifies it. `headRows`/`tailRows` have no Core `/settings` row either; native keeps its fixed 2 and 2 for now |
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
| **Lifecycle & RPC Event Parity Gate** *(planned)* | `tools/storybook/lifecycle-parity.mjs` | `Started/Resumed at ...` boundary markers, `queue_update` clearing steer between tool calls, `compaction_*`, `auto_retry_*`, `session_info_changed`, `Ctrl+Enter` interrupt-and-send, `Up`/`Down` prompt history. The first slice covers only the behaviors listed under item 5 of [§6](#6-remaining-match-implementation-slices-wave-5); the other events here stay planned | Next |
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
   - **What the gate asserts (designer decision; owner may overturn).** Run Original Pi and native against the same scripted model server, with a dummy provider key so results do not depend on host credentials. The gate covers these six behaviors and no others:
     1. **Resume and startup warnings:** both sides show `Resumed at ...`, plus the warning a fixture extension sends with `ctx.ui.notify(..., "warning")` from `session_start`. "Startup warnings" means these extension warnings only.
     2. **Compaction indicator:** while the server holds a manual `/compact` open, the editor's top border carries the compaction label. Border matching must accept native's `═` as well as Original Pi's `─`. Exact label wording is not compared here; it belongs to the lockstep audit's H1 gap.
     3. **Transcript notices:** a `notify` warning sent after startup lands in the scrollable transcript, checked as described in the placement bullet above.
     4. **Spacing:** one blank line separates an activity row from the assistant reply below it.
     5. **`Ctrl+Enter`:** with assistant text streaming, no bash command running and nothing queued, the turn is interrupted, the draft appears as a user message, and the editor empties. The running-bash case follows [`background-foreground-command-ctrl-b.md`](background-foreground-command-ctrl-b.md) and is not repeated here.
     6. **Prompt history:** `↑` recalls the last submitted prompt and `↓` returns to the empty draft.
   - **Native fix included in this slice (designer decision; owner may overturn):** plain `↑`/`↓` never reach prompt history on trunk, because earlier `up` and `down` cases in `handleEditorKey` (`app.go`) match first. Autocomplete keeps priority; otherwise plain `↑`/`↓` must call `HistoryUp`/`HistoryDown`. Fix this with a Go test in the same change, since behavior 6 cannot pass without it.
   - **Not part of this slice (designer decision; owner may overturn):** two native gaps found while building the gate go to Slice 4 of the [lockstep audit](native-tui-lockstep-parity-audit.md#implementation-slices): showing Pi's "Could not restore model" startup warning, and cancelling compaction with `Esc`. The gate must not assert either one, and neither blocks it. Neither needs a new RPC command.

---

## 7. Companion Fork Item: `item-pi-background-tasks-streaming-line-mode` (MATT-PI-19)

This companion `forks/pi-background-tasks` item is anchored here as its governing design record. The concrete mechanisms below are designer decisions (the owner may overturn any of them):

- **Tool schema, validation, and default `completionPolicy` (`forks/pi-background-tasks/index.ts`, `forks/pi-background-tasks/matt-pi/watchers.ts`):**
  - Export `export type WatcherMode = "exit" | "line";` and `export const DEFAULT_WATCHER_MODE: WatcherMode = "exit";` in `forks/pi-background-tasks/matt-pi/watchers.ts`.
  - Add optional `mode` (`StringEnum(["exit", "line"] as const)`) to `Parameters` in `forks/pi-background-tasks/index.ts` for `action: "start"`. Keep the public tool surface minimal (convention over configuration: do not add extra debounce/backpressure tool parameters; export named defaults in `matt-pi/` with injectable options on the internal helper for deterministic unit tests).
  - **No silent fallback:** if `mode === "line"` and `restartPolicy === "never"` (explicitly or by omission), reject `action: "start"` with an explicit error (`mode="line" requires a persistent watcher (restartPolicy="on-wake" or "always")`).
  - **Default `completionPolicy`:** when `params.completionPolicy` is omitted, default to `"wake"` when `restartPolicy === "on-wake" || watcherMode === "line"`, and `"notify"` otherwise — so `{ action: "start", command: "...", restartPolicy: "always", mode: "line" }` wakes the model without requiring callers to repeat `completionPolicy: "wake"`. Explicit `completionPolicy: "notify"` or `"silent"` is honored (`"notify"` shows a UI notice on flushed line batches without triggering a model turn; `"silent"` suppresses both model wakes and UI notices).
- **Stdout-only incremental line framing (`forks/pi-background-tasks/core.ts`, `forks/pi-background-tasks/matt-pi/`):**
  - Existing `onOutput` (`TaskOutputEvent`) mixes `stdout` and `stderr` and truncates `preview` to `MAX_OUTPUT_PREVIEW_BYTES` (256 bytes), so line-mode watchers must not rely on `onOutput`.
  - Add an optional `onStdout?: (event: TaskStdoutEvent) => void` callback on `BackgroundTaskManagerOptions` and `BackgroundTaskCallbacks` in `forks/pi-background-tasks/core.ts` (`TaskStdoutEvent`: `{ task: TaskSnapshot; chunk: Buffer; startByte: number; nextByte: number }`), invoked only for accepted `child.stdout` bytes inside a `try { ... } catch {}` guard matching `#notifyOutput`. Keep `child.stderr` writing to the task log file and `onOutput` as today, without triggering line wakes.
  - Place the pure, timer-injectable line-framing, debounce, and coalescing state machine in `forks/pi-background-tasks/matt-pi/` (`watchers.ts` or a sibling `matt-pi/line-watcher.ts`) to preserve clean-room `matt-pi/*` fork isolation. Decode `stdout` incrementally as UTF-8 (`StringDecoder("utf8")`), split strictly on `\n` (stripping a single trailing `\r`), ignore empty/whitespace-only lines (`line.trim().length === 0`), buffer trailing partial lines across chunks until `\n` completes them, and cap a single partial line buffer at `MAX_LINE_BUFFER_BYTES = 64 * 1024` bytes (truncating overlong lines with an explicit truncation marker once `\n` arrives).
- **Line batching and debounce window (resolves conflict point 1):**
  - Complete stdout lines are **batched** within a trailing debounce window rather than waking one-for-one per line.
  - Export `DEFAULT_LINE_DEBOUNCE_MS = 100` (matching `WAKE_BATCH_MS = 100` in `forks/pi-background-tasks/index.ts`) and `DEFAULT_LINE_MAX_WAIT_MS = 500`.
  - When the first non-empty complete line enters an empty pending batch for a line-mode watcher task, record `batchStartedAt` and arm a trailing debounce timer for `DEFAULT_LINE_DEBOUNCE_MS` (100 ms). Each subsequent line resets the trailing timer up to `DEFAULT_LINE_MAX_WAIT_MS` (500 ms) from `batchStartedAt` so continuous streams still flush promptly without starving. Flush immediately if the batch hits the pending line or byte cap. A flushed batch joins its lines with `\n` into one wake payload.
- **Backpressure policy when a wake is undelivered (resolves conflict point 2):**
  - **Coalesce in a bounded in-memory pending buffer; never pause `child.stdout` for LLM delivery latency.** `child.stdout` stays flowing into the durable task log file at all times (`core.ts`'s `source.pause()` / `task.stream.once("drain", () => source.resume())` remains strictly for disk-write backpressure so long-lived streaming commands such as `flapboard watch` and `tillr-watch --follow` do not block on OS pipe buffers or drop remote heartbeats).
  - **Single in-flight wake per line-mode watcher task:** while `deliveryLedger.hasUnobservedForTask(task.id)` is true (an earlier wake for that task is still `"pending"` or `"enqueued"` and not yet `"observed"`), do not enqueue a second wake for that task. Coalesce newly arrived complete stdout lines into that task's pending buffer capped at `MAX_PENDING_LINE_WAKE_LINES = 200` lines and `MAX_PENDING_LINE_WAKE_BYTES = 16 * 1024` bytes. On overflow, keep the newest lines, drop the oldest buffered lines, and accumulate `droppedLineCount` so the next delivered wake explicitly prepends `[<N> earlier lines omitted; inspect full log via background_task logs]` (full output remains in the task log file; no silent data loss).
  - **Delivery & hold lifecycle:** extend `CompletionDeliveryLedger` in `forks/pi-background-tasks/index.ts` with a dedicated line-wake record kind (`kind: "line"` via `addLineWake(...)` producing unique `deliveryId = line:${watcherId}:${sequence}`, since `addWatch` deduplicates one-shot `watch.id` values and `watchMessage` states `"Each listed one-shot watch has fired"`). Deliver via `deliverWakeBatches` (`pi.sendMessage` with `{ deliverAs: "steer", triggerTurn }`) and support fallback injection in `pi.on("context", ...)`. Do **not** add a still-running line-mode task to `holdsAwaitingSettle` when delivering a line wake (release `sessionHolds` only when the task finishes, is stopped, or on `session_shutdown`). When deliveries become observed in `pi.on("context", ...)` and `pi.on("agent_settled", ...)` (alongside `flushPendingOnWakeRearms()`), flush any non-empty coalesced buffer for still-running line-mode watchers. Clear pending line buffers and debounce timers on manual stop, watcher disable/pause, task exit, and `session_shutdown`.
- **Exit handling, `restartPolicy`, and circuit-breaker rules (resolves conflict points 3 & 4):**
  - **Process exit follows existing `restartPolicy` and circuit-breaker rules (point 3):** when a line-mode watcher's subprocess exits unexpectedly (disconnect, crash, EOF), `handleFinished` cleans up the task's line-framer/debounce state (flushing any complete buffered lines not yet delivered unless manually stopped or shutting down) and invokes `watcherRegistry.handleTaskFinished(completion)` unchanged. `restartPolicy: "always"` restarts after `delayMs` with exponential backoff up to `MAX_BACKOFF_INTERVAL_MS` on fast exits and pauses via the circuit breaker after `maxFastExits` fast exits within `fastExitWindowMs`; `restartPolicy: "on-wake"` likewise restarts and holds re-arming in `pendingOnWakeRearms` while `deliveryLedger.hasUnobservedForTask(task.id)` is true; manual stop (`markTaskManuallyStopped` / `task.status === "stopped"`), disable, or pause does not restart.
  - **Line wakes do not count toward the fast-exit circuit breaker (point 4):** stdout line wakes never append to `fastExitTimestamps` or trip the fast-exit circuit breaker. The breaker guards exclusively against rapid process-exit/crash loops (`durationMs < FAST_EXIT_DURATION_MS` in `WatcherRegistry.handleTaskFinished`); bursts of stdout lines from a healthy streaming process are regulated solely by the debounce window and single-in-flight coalescing backpressure.
- **`WatcherRegistry` persistence shape and auto-resume (resolves conflict point 5):**
  - Add `readonly mode: WatcherMode;` to `PersistedWatcher` and `readonly mode?: WatcherMode;` to `RegisterWatcherInput` in `forks/pi-background-tasks/matt-pi/watchers.ts`.
  - `WatcherRegistry.register(input)` sets `mode: input.mode ?? DEFAULT_WATCHER_MODE` (`"exit"`).
  - `normalizeWatcher(value)` (used by `WatcherRegistry.restoreFromEntries` when reading `WATCHER_REGISTRY_ENTRY_TYPE = "background-task-watchers"` entries) treats an omitted `mode` (`value.mode === undefined`) as a legacy entry and defaults it to `DEFAULT_WATCHER_MODE` (`"exit"`), accepts `"exit"` or `"line"`, and rejects any explicitly present unrecognized `value.mode` by returning `undefined` (matching how `normalizeWatcher` rejects an unrecognized `restartPolicy`, with no silent fallback to `"exit"`).
  - `WatcherRegistry.serialize()`, `list()`, and `get()` preserve `mode`; `formatWatcherList` and `action=start` output surface `mode` (e.g., `mode=line`).
  - `reconcileSessionWatchers` and `startPersistedWatcher` in `forks/pi-background-tasks/index.ts` automatically attach line-mode stdout wake handling whenever a watcher with `mode === "line"` is auto-resumed across session restarts or restarted after process exit.
- **Verification:** Add unit tests under `forks/pi-background-tasks/test/matt-pi/watchers.test.ts` (and `index.test.ts` / `core.test.ts` as needed) covering: (1) `WatcherRegistry` persistence round-trip for `mode: "line"`, default `"exit"` on legacy persisted entries omitting `mode`, rejection (`undefined` / skipped) of persisted entries with an explicitly unrecognized `mode`, and auto-resume via `restoreFromEntries` + `reconcile`; (2) stdout-only incremental line framing (split chunks, CRLF, empty lines ignored, stderr ignored) and trailing debounce + max-wait batching into a single wake without process exit; (3) single-in-flight coalescing backpressure while a wake is unobserved (oldest lines dropped with explicit omission count above caps, coalesced batch flushed once observed, child stdout not paused); and (4) `restartPolicy: "always"` restart + fast-exit circuit breaker on unexpected exit while verifying rapid line wakes never count as fast exits.
