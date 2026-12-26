---
title: "Native TUI daily driver — architecture map and overview"
status: accepted
stage: CURRENT
verified: 2026-12-24
verified_commit: 410bb06fb7
covers:
  - yolo-packs/pi-native-tui/pack.json
  - yolo-packs/pi-native-tui/src/
  - forks/pi/packages/coding-agent/src/core/extensions/types.ts
  - forks/pi/packages/coding-agent/src/core/extensions/runner.ts
  - forks/pi/packages/coding-agent/src/core/keybindings.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/
  - forks/pi/packages/tui/src/keybindings.ts
  - extensions/footer.ts
  - forks/pi-subagents/src/tui/fleet-status.ts
  - forks/pi-manage-todo-list/src/ui/todo-widget.ts
  - tests/perf/native-tui-rpc.test.mjs
tags: [pi, tui, native-tui, rpc, markdown, extensions, themes, keybindings, mouse, visual-parity, streaming, bash, session-commands, session-tree, search, external-editor, clipboard, reference]
summary: "Overview, component map, shared terms, cross-cutting invariants, and decision record for pi-native-tui's Proto 3 Bubble Tea v2 frontend, main-session visual parity, daily-driver and power-user workflows, and semantic extension RPC protocol."
vantage:
  status-chip: true
---

# Native TUI daily driver — architecture map and overview

**Status:** Verified 2026-12-24 against `410bb06fb7`.

`pi-native-tui` is an out-of-process Go terminal frontend for Pi that pairs a `bubbletea/v2` (`tea.Program` + `ultraviolet`) terminal loop with a custom O(1) scrollback viewport, main-session visual parity (scrollable welcome header, shaded full-width user-message blocks, calm 24-bit streaming typography, Pi-core activity rows and italic thinking blocks, and 21-token Pi JSON themes with `/theme` live preview), daily-driver and power-user interactive workflows (mid-stream steer/follow-up queueing, fast thinking and model shortcuts, direct `!`/`!!` shell execution, built-in session slash commands, `/tree`/`/fork`/`/clone` branching overlays, ephemeral in-transcript search and prompt jumping, `Ctrl+G` external editor handoff, CGo-free `Ctrl+V` PNG image paste, `<agentDir>/keybindings.json` customization with dynamic `/hotkeys`, pickers, and mouse hover/click-to-toggle), and an intent-based semantic extension protocol over `--mode rpc` with automatic ANSI-line fallback.

## Reference pages

| Page | Owns |
| :--- | :--- |
| [Compositor and transcript](compositor-and-transcript.md) | `bubbletea/v2` shell, O(1) `internal/viewport`, scrollable welcome header, shaded user-message blocks, shared `rebuildTranscriptLocked` pipeline, and 24-bit Markdown/diff/tool-card rendering. |
| [Activity presentation and mouse](activity-and-mouse.md) | Three-mode `activityPresentation` (`head-tail`, `inspect`, `full`), Pi-core activity keybindings, `MouseModeAllMotion` hover tracking, and click-to-toggle vs. drag-to-select. |
| [Themes and live preview](themes.md) | Embedded and user Pi JSON themes, 21-token `internal/theme.Tokens` plumbing, `"light/dark"` appearance pairs, `/theme` live preview, and atomic `settings.json` persistence. |
| [Daily-driver workflows](daily-driver-workflows.md) | Input precedence, non-blocking RPC dispatch, editor and inline-by-default pickers (`pickerStyle`, unhandled hint keys), streaming steer/follow-up queueing, thinking & model shortcuts, direct `!`/`!!` shell mode, and `/copy`, `/name`, `/session`, `/export`, `/quit`, `/hotkeys`. |
| [Power-user navigation](power-user-navigation.md) | Read-only `/tree` inspector and `/fork`/`/clone` branching overlays, ephemeral `Ctrl+F`/`/search` transcript search and prompt-to-prompt jumping, `Ctrl+G` external editor handoff, `Ctrl+V` PNG clipboard paste, and `<agentDir>/keybindings.json` with dynamic `/hotkeys`. |
| [Semantic extension protocol](semantic-protocol.md) | `viewport_resize` capability handshake, `setSemanticSurface` / `semantic_action` RPC framing, 12 `SemanticNode` primitives, migrated extensions, and automatic ANSI-line fallback. |
| [Smoke suite and chaos test](e2e-and-chaos-testing.md) | Offline PTY smoke suite against a real `pi --mode rpc` process, and the seeded, replayable `App` chaos test under Go's race detector. |

## Component map

| Component | Lives in | Key symbols | Page |
| :--- | :--- | :--- | :--- |
| Go `tea.Program` shell, welcome header, user-message & text blocks, streaming queue, shortcuts, direct shell mode, quick session overlays, branching overlays, transcript search, external editor, clipboard paste, custom keybindings, activity keys, mouse, pickers, editor, themes | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) | `App`, `AppConfig`, `NewApp`, `Editor`, `ThemePalette`, `DefaultPalette`, `pickerOverlay`, `infoPanel`, `userMessageEntry`, `textBlock`, `bashExecEntry`, `sessionTreeState`, `transcriptSearch`, `pendingImage`, `keybindingTable`, `writeWelcomeHeaderLocked`, `rebuildTranscriptLocked` | [Compositor](compositor-and-transcript.md), [Activity](activity-and-mouse.md), [Themes](themes.md), [Workflows](daily-driver-workflows.md), [Power-user](power-user-navigation.md) |
| Embedded built-in Pi themes | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/themes/) | `dark.json`, `light.json` | [Themes](themes.md) |
| Pi theme token contract | [`yolo-packs/pi-native-tui/src/internal/theme/`](../../../yolo-packs/pi-native-tui/src/internal/theme/) | `Tokens`, `FgSGR`, `BgSGR` | [Themes](themes.md) |
| O(1) scrollback viewport | [`yolo-packs/pi-native-tui/src/internal/viewport/`](../../../yolo-packs/pi-native-tui/src/internal/viewport/) | `State`, `Mutation` | [Compositor](compositor-and-transcript.md) |
| Proto 1 cell grid & RLE ANSI diff | [`yolo-packs/pi-native-tui/src/internal/grid/`](../../../yolo-packs/pi-native-tui/src/internal/grid/) | `Buffer`, `Cell`, `RenderANSI` | [Compositor](compositor-and-transcript.md) |
| Streaming 24-bit Markdown, diffs, tool cards | [`yolo-packs/pi-native-tui/src/internal/markdown/`](../../../yolo-packs/pi-native-tui/src/internal/markdown/) | `TrimPartialClosingFence`, `ToolCard`, `ThinkingLines`, `Tones` | [Compositor](compositor-and-transcript.md), [Activity](activity-and-mouse.md) |
| Semantic primitive renderer | [`yolo-packs/pi-native-tui/src/internal/semantic/`](../../../yolo-packs/pi-native-tui/src/internal/semantic/) | `Render`, `Options`, `RenderedSurface`, `HitTarget` | [Semantic protocol](semantic-protocol.md) |
| NDJSON RPC client, session/branch helpers, & semantic types | [`yolo-packs/pi-native-tui/src/internal/rpc/`](../../../yolo-packs/pi-native-tui/src/internal/rpc/) | `Client`, `UICapabilities`, `SessionStats`, `SessionTree`, `ForkMessage`, `SemanticNode`, `SemanticAction`, `GetLastAssistantText`, `SetSessionName`, `GetSessionStats`, `ExportHTML`, `GetTree`, `GetForkMessages`, `Fork`, `Clone` | [Workflows](daily-driver-workflows.md), [Power-user](power-user-navigation.md), [Semantic protocol](semantic-protocol.md) |
| Offline Go dependencies | [`yolo-packs/pi-native-tui/src/go.mod`](../../../yolo-packs/pi-native-tui/src/go.mod) | `-mod=vendor` under `vendor/` (23 modules) | [Compositor](compositor-and-transcript.md) |
| Core Pi extension UI contract, RPC dispatch, & keybinding schema | [`forks/pi/packages/coding-agent/src/core/extensions/`](../../../forks/pi/packages/coding-agent/src/core/extensions/), [`forks/pi/packages/coding-agent/src/modes/rpc/`](../../../forks/pi/packages/coding-agent/src/modes/rpc/), [`forks/pi/packages/coding-agent/src/core/keybindings.ts`](../../../forks/pi/packages/coding-agent/src/core/keybindings.ts), [`forks/pi/packages/tui/src/keybindings.ts`](../../../forks/pi/packages/tui/src/keybindings.ts) | `ExtensionUIContext.setSemanticSurface`, `onSemanticAction`, `RpcExtensionUIRequest`, `RpcFrontendEvent`, `runRpcMode`, `KEYBINDINGS`, `TUI_KEYBINDINGS` | [Semantic protocol](semantic-protocol.md), [Workflows](daily-driver-workflows.md), [Power-user](power-user-navigation.md) |
| Migrated extensions | [`extensions/footer.ts`](../../../extensions/footer.ts), [`forks/pi-subagents/src/tui/fleet-status.ts`](../../../forks/pi-subagents/src/tui/fleet-status.ts), [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) | `registerFooter`, `planStatusBar`, `FleetStatusWidget`, `TodoWidget` | [Semantic protocol](semantic-protocol.md) |
| Integration test suites | [`native-tui-real-rpc-e2e.test.mjs`](../../../tests/tools/native-tui-real-rpc-e2e.test.mjs), [`app_chaos_test.go`](../../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_chaos_test.go) | `PtySession`, `withSession`, `TestAppChaos` | [Smoke suite and chaos test](e2e-and-chaos-testing.md) |

**Reads with:** [the interactive frame-budget reference](../interactive-frame-budget.md), [the scroll-stability reference](../scroll-stability.md), [the status bar reference](../status-bar.md), [the UI Storybook reference](../ui-storybook.md), [the unified semantic UI protocol reference](../unified-semantic-ui-protocol.md), and [native TUI daily-driver research](../../research/native-tui-ux-and-protocol.md).

---

## Terms

- **Proto 3** *(coined here)* — the hybrid Go compositor architecture that runs `charm.land/bubbletea/v2` (`tea.Program` + `ultraviolet` renderer), `charm.land/bubbles/v2`, and `charm.land/lipgloss/v2` alongside Pi's own O(1) `internal/viewport` and `internal/rpc` packages, rather than using `bubbles/v2/viewport`.
- **Partial closing fence** — an incomplete trailing backtick or tilde line (such as `` ` `` or `` `` ``) emitted mid-stream before a fenced code block finishes closing. Not a complete closing fence; trimmed during streaming so code blocks render without flickering.
- **Activity presentation mode** — the three-state transcript expansion enum (`activityHeadTail`, `activityInspect`, `activityFull`) mirroring Pi core's routine-tool transcript presentation ([`routine-tool-transcript.ts`](../../../forks/pi/packages/coding-agent/src/modes/interactive/components/routine-tool-transcript.ts)).
- **Transcript block** *(coined here)* — a tracked renderable transcript region (`activityGroup`, `semanticEntry`, `userMessageEntry`, or `textBlock`, including `bashExecEntry` blocks) storing its source alongside `[startLine, startLine+lineCount)` in `a.vp`, excluding surrounding blank separator lines and unowned `AppendTranscriptLines` rows.
- **Theme appearance pair** — Pi's `"<light>/<dark>"` value for `"theme"` in `<agentDir>/settings.json` (for example `"light/dark-readable"`), where the frontend selects the left half for light terminal backgrounds and the right half for dark terminal backgrounds without mutating the stored setting.
- **Semantic surface** — a structured UI payload emitted via `setSemanticSurface` into a named slot (`footer`, `header`, `aboveEditor`, `belowEditor`, or `overlay`) so a capable RPC frontend can lay out and style the component natively. Not pre-formatted ANSI text.
- **Semantic action** — an inbound `semantic_action` event sent from the frontend to Pi RPC when the user clicks, toggles, or triggers an action on a semantic node.

## Cross-cutting invariants

1. **O(1) streaming and stationary scrollback.** `cmd/pi-native-tui` uses `internal/viewport` rather than `bubbles/v2/viewport`. Streaming tail updates, welcome-header redraws, activity/thinking toggles, theme switches, and width-changing resizes preserve `!FollowEnd` scroll anchoring and never emit `\x1b[3J`.
2. **Single-writer terminal loop.** `tea.Program` owns stdin/stdout via `ultraviolet`'s synchronized diff; Node.js RPC writes exclusively NDJSON frames over its pipe. Every `App` state mutation runs under `a.mu` on Bubble Tea's `Update` loop.
3. **Offline vendored builds.** All 23 Go dependencies are committed under `yolo-packs/pi-native-tui/src/vendor/` and built with `-mod=vendor`.
4. **Proto 1 decoupling preserved.** `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, `internal/semantic`, and `internal/theme` have no dependency on `tea.Program`, keeping `internal/grid` intact as a fallback.
5. **Non-blocking RPC and automatic ANSI-line fallback.** Outbound queue/abort frames run on `a.sendCh`, model/thinking/session RPCs return typed `tea.Msg` values via `tea.Cmd`, long-running `bash` RPC calls run in a detached goroutine off `a.sendCh`, and pre-rendered ANSI extension surfaces remain the automatic fallback whenever `ctx.ui.uiCapabilities?.semantic` is absent or false.

---

## Why it's this way

Rulings about the integration suites are in [that page's own table](e2e-and-chaos-testing.md#why-its-this-way), which reuses the numbers `D1`–`D3` for different decisions.

| ID | Ruling |
| :--- | :--- |
| OQ-NT1 | Adopt Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` widgets + `lipgloss/v2` + `goldmark` + `chroma/v2` vendored with `-mod=vendor`), keeping `internal/viewport`, `internal/rpc`, `internal/grid`, `internal/markdown`, `internal/semantic`, and `internal/theme` decoupled from `tea.Program` so Proto 1 (`internal/grid`) remains a clean fallback. |
| OQ-NT2 | Ship the full calm 24-bit surface renderer (backtick-free code blocks, Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, OSC-8 links, `/model`/`/settings`/`/theme`/`/resume` pickers, selection/copy-on-select) with Mermaid deferred post-v1. |
| OQ-NT3 | Add the minimal `setSemanticSurface` / `semantic_action` RPC hook (with ANSI-line fallback) in core Pi and migrate [`extensions/footer.ts`](../../../extensions/footer.ts) (`metricsBar`), `pi-subagents` fleet status (`tree` + `actions`), and `pi-manage-todo-list` (`list`) in v1. |
| D1 | Replace binary `activityExpanded` with a 3-mode `activityPresentation` (`activityHeadTail`, `activityInspect`, `activityFull`) and map `Ctrl+I`/`Alt+I`, `Ctrl+O`, `Ctrl+Shift+I`/`Alt+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L` to Pi core actions while preserving `!FollowEnd` scroll anchoring *(designer/operator decision; owner may overturn)*. |
| D2 | Embed pre-resolved hex copies of Pi core `dark.json` / `light.json` and load `<agentDir>/themes/*.json` with depth-8 `vars` indirection, hex/256-color resolution, path-traversal rejection, and per-token fallback to `DefaultPalette(isDark)` *(designer/operator decision; owner may overturn)*. |
| D3 | Support Pi's `"light/dark"` pair syntax in `<agentDir>/settings.json` on startup and `tea.BackgroundColorMsg` (reapplying stored `App.themeSetting` without modifying it), and persist `/theme` choices via atomic rename preserving unrelated keys and refusing malformed or non-object JSON except empty files and JSON `null` (initialized as `{}`) *(designer/operator decision; owner may overturn)*. |
| D4 | Use `tea.MouseModeAllMotion` when mouse capture is enabled (keeping `Alt+M` → `tea.MouseModeNone`), highlight hoverable `[collapse]`, `… N more`, card-header, and `semanticEntry` rows with full-width `HoverBg` (`selectedBg`) behind selection precedence, and scope click-without-drag (`selStart == selEnd`) activation to activity-group rows while keeping `semanticEntry` hover-only and drag-to-select copy intact *(designer/operator decision; owner may overturn)*. |
| D5 | Store the welcome header as a 13/14-line content-height block at lines `0..welcomeLines-1` of `a.vp` written exclusively by `writeWelcomeHeaderLocked`, freeze the launch shimmer on its settled frame without replay, and reset `/new` and `/resume` via `sessionHydratedMsg{reset: true}` *(designer decision; owner may overturn)*. |
| D6 | Track user messages as unwrapped `userMessageEntry` blocks rendered literally at full width with `UserMessageBg` and regular-weight `UserMessageText` (no `> ` prefix; excluding user-message Markdown, long-input folding, and OSC 133 prompt markers), finalize streaming before mid-reply prompts, strip trailing fill spaces on copy, and reflow on width resize via `MutationResize.Lines` while clearing selection only when a selected row's plain text changes *(designer decision; owner may overturn)*. |
| D7 | Align activity rows and thinking blocks with Original Pi: `shell`/`$ ` and `read `/`write `/`edit ` labels, theme `accent`/`muted` colors, resting head-tail view with clickable `… N more` and `[collapse]` list header, and italic `thinkingText` Markdown without `│` gutters or raw `**` markers *(operator/designer decision; owner may overturn)*. |
| D8 | Keep `internal/viewport` a flat line buffer and track assistant Markdown (including `streamingBlock`) and compaction/branch markers as `textBlock` entries in one shared `rebuildTranscriptLocked` pipeline; plumb 21 Pi tokens through `internal/theme.Tokens` with nil fallbacks (leaving syntax-highlighted code, diff backgrounds, and pre-colored RPC chrome unchanged) and drive `/theme` live preview via `App.previewTheme` without mutating `themeSetting` or `settings.json` until `Enter`. The required 200-message preview Go benchmark against the 50 ms frame-budget threshold remains deferred verification *(designer decision; owner may overturn)*. |
| D9 | Wire streaming `Enter` (`steer`), `Alt+Enter` (`follow_up`, removed from editor `InsertNewline` while keeping `Shift+Enter` and `Ctrl+J`), `Alt+Up` empty-editor dequeue (`clear_queue`), `Esc` turn abort (`abort`), and an optimistic local queued-message strip (`queuedSteer`/`queuedFollowUp`) above the editor cleared on `agent_end` *(designer/operator decision; owner may overturn)*. |
| D10 | Preserve `Ctrl+P` autocomplete-up precedence when autocomplete is open and dispatch RPC `cycle_model` forward when closed (never forwarding `ctrl+p` to the editor); bind both `Ctrl+Shift+P` and `Alt+P` to client-side backward cycling (`get_available_models` + `set_model` + `get_state`) rather than extending `forks/pi` RPC `cycle_model`; wire `Shift+Tab`, `Ctrl+T` (`showThinking` filter), and `/thinking [level]` to existing thinking RPCs *(designer decision; owner may overturn)*. |
| D11 | Implement `!` (in-context) and `!!` (`excludeFromContext: true`) direct shell execution over existing RPC `bash`, `abort_bash`, and `bash_execution_update`, running `bash` in a detached goroutine off `a.sendCh` so `Esc` abort is never head-of-line blocked, tracking `bashActive *bashExecEntry` as a reflowable `textBlock` with a 20-line preview window and `bashMode` theme border accent, and hydrating `role == "bashExecution"` entries on resume *(designer/operator decision; owner may overturn)*. |
| D12 | Add `/copy`, `/name`, `/session`, `/export`, `/quit`, and `/hotkeys` to built-in slash autocomplete backed by typed `internal/rpc` helpers (`get_last_assistant_text`, `set_session_name`, `get_session_stats`, `export_html`) and a theme-styled scrollable `infoPanel` modal overlay (with `/hotkeys` populated dynamically from `keybindingTable` per `D16`) *(designer/operator decision; owner may overturn)*. |
| D13 | Ship `/tree` as a read-only interactive session-tree inspector over `get_tree` with `Ctrl+O`/`Shift+Ctrl+O` filter cycling (`default`, `user-only`, `all`) rather than silently mapping `/tree` confirmation to RPC `fork`; deliver branching through `/fork` (`get_fork_messages` + `fork` + atomic `get_state`/`get_messages` reload) and `/clone` (`clone` + `get_state`), reserving in-place leaf navigation for a future `navigate_tree` RPC addition *(designer decision; owner may overturn)*. |
| D14 | Implement `Ctrl+F`/`/search` in-transcript search as an ephemeral view-layer highlight overlay scanned only on search keystrokes (never mutating `viewport.State` lines or streaming append cost) with wrap-around navigation centering matches with `FollowEnd` disarmed, paired with clamped prompt-to-prompt jumping over `App.userMessages` `startLine` anchors *(designer/operator decision; owner may overturn)*. |
| D15 | Hand off `Ctrl+G` external editing to `$VISUAL`/`$EDITOR`/`vi` through Bubble Tea's `tea.ExecProcess` over a cleaned-up `.md` temp file, and implement CGo-free `Ctrl+V` PNG clipboard paste via bounded async platform CLI probes (`wl-paste` → `xclip` on Linux, `osascript` on macOS) with a pending-image pill strip, empty-editor `Backspace` removal, and `images[]` attachment on `prompt`/`steer`/`follow_up` while preserving pending images across slash commands *(designer/operator decision; owner may overturn)*. |
| D16 | Load `<agentDir>/keybindings.json` across all 61 Pi core `app.*` and `tui.altScreen.*` action IDs with six compatibility default overrides (`tui.altScreen.search`, `previousPrompt`, `nextPrompt`, `app.model.cycleBackward`, and unbinding `pageUp`/`pageDown`), per-scope default disjointness across the 19 dispatched editor actions and 14 `tui.altScreen.*` actions, search-mode interception precedence ahead of `handleEditorKey`, resilient fallback with debug-log warnings, and live binding display in `/hotkeys` *(designer decision; owner may overturn)*. |
