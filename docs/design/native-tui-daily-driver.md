---
title: "Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute docs/design/native-tui-daily-driver-plan.md (Tasks n1-n6) in tillr at 2/1 concurrency."
tags: [pi, tui, native-tui, rpc, markdown, extensions, design]
summary: "Promote pi-native-tui from a 60 FPS proof-of-concept into a daily-driver terminal frontend using a hybrid Go compositor (grid + viewport + vendored goldmark/chroma), calm 24-bit streaming typography without raw backtick borders, daily-driver pickers, and an ~130 LOC semantic intent protocol over Pi RPC with automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol

**Status:** 2026-12-17. **Accepted / Decided** (`status: accepted`, `stage: DECIDED`; unbuilt). All open questions ([`OQ-NT1`](#OQ-NT1)–[`OQ-NT3`](#OQ-NT3)) are settled in the Decision Ledger; next step is executing [native-tui-daily-driver-plan.md](native-tui-daily-driver-plan.md). Grounded in the Stage 1 parallel spikes in [native-tui-ux-and-protocol.md](../research/native-tui-ux-and-protocol.md) and the shipped 60 FPS out-of-process RPC shell in [interactive-frame-budget.md](../reference/interactive-frame-budget.md).

> **In short.** `pi-native-tui` already proves that an out-of-process Go frontend holds `0.22–1.47 ms` p95/p99 frame times with zero stalls even when Node freezes. To make it a true daily driver for humans without turning it into a flashy GUI or bloating core Pi, this design keeps our `<1 ms` double-buffered cell compositor, adds calm 24-bit streaming typography (shaded code blocks with no raw triple backticks, syntax highlighting, box-drawn tables, red/green diffs, collapsible tool cards, and built-in pickers), and introduces an ~130 LOC semantic intent protocol (`setSemanticSurface` / `semantic_action`) over `--mode rpc` with automatic ANSI-line fallback.

---

## 1. Hybrid Bubble Tea v2 Compositor and Offline Vendoring

Adopt **Proto 3** ([`OQ-NT1`](#OQ-NT1)): pair `charm.land/bubbletea/v2` (`tea.Program` + `ultraviolet` renderer), `charm.land/bubbles/v2` (`textarea`, `list`, `table`), and `charm.land/lipgloss/v2` with our own O(1) [internal/viewport](../../yolo-packs/pi-native-tui/src/internal/viewport/), [internal/rpc](../../yolo-packs/pi-native-tui/src/internal/rpc/), `github.com/yuin/goldmark`, and `github.com/alecthomas/chroma/v2`:

- **O(1) streaming & stationary scrollback preserved:** Stock `bubbles/v2/viewport` is not used because its `SetContentLines` scans every line (`maxLineWidth`) and resets `YOffset` on transient shrinks. Keeping our `internal/viewport` inside `tea.Program` keeps allocations flat (`~150–161 KB/op`, `~3.77 ms/op` at 50,000 lines) while preserving `!followEnd` and stripping `\x1b[3J`.
- **Single-writer render loop:** `tea.Program` owns stdin/stdout and renders through `ultraviolet`'s synchronized diff (`\x1b[?2026h`…`\x1b[?2026l`).
- **Offline `yolo-jail` vendoring & Proto 1 reversibility:** Commit all 23 modules (~19 MB) under `yolo-packs/pi-native-tui/src/vendor/` and build with `-mod=vendor`. Keep `internal/viewport`, `internal/rpc`, `internal/grid`, and the Markdown/semantic renderers cleanly decoupled from `tea.Program` so reverting to Proto 1 (`internal/grid`) remains straightforward if ever needed.

---

## 2. Terminal Capabilities via `ultraviolet`

Adopting `bubbletea/v2` (`ultraviolet`) provides colon-delimited 24-bit SGR (`38:2::r:g:b`, `48:2::r:g:b`), styled/colored underlines (`4:0`–`4:5`, `58`), OSC-8 hyperlinks, Kitty keyboard protocol, OSC-52 clipboard writes, bracketed paste (`tea.PasteMsg`), and dark/light terminal background detection (`tea.BackgroundColorMsg`) out of the box. Keep [internal/grid](../../yolo-packs/pi-native-tui/src/internal/grid/) intact in the tree as the Proto 1 fallback.

---

## 3. Calm 24-bit Typography, Diffs, Tool Cards, and Daily-Driver Pickers

- **Settled scope ([`OQ-NT2`](#OQ-NT2)):** Ship the full calm 24-bit surface renderer, `internal/grid` SGR/OSC-8 upgrades, and daily-driver pickers in this milestone; keep Mermaid diagrams deferred to post-v1.
- **Restraint-first 24-bit palette:** No animations or neon accents. Use subtle background surfaces for code blocks (`#161B22` / `#1E2530` header), tool cards (`#141922`), and unified diffs (`#12261E` add / `#2A1519` del), muted secondary foregrounds for metadata, and Chroma truecolor syntax highlighting inside code blocks.
- **Streaming-aware fenced code blocks (no raw triple backticks):** Render a full-width shaded surface with a thin left accent bar (`▎`) and a muted language header (`▎ ts` / `· streaming…`) from the very first streamed line, trimming partial trailing `` ` `` / `` `` `` lines so blocks never flicker as closing fences stream in.
- **Structured transcript elements:** Headings, nested lists, italic blockquotes, box-drawn GFM tables (`┌─┬─┐`), inline `` `code` `` spans, OSC-8 clickable `file://` links, and `▸`/`▾` collapsible tool cards with red/green diff hunks.
- **Daily-driver interactive UX:** Upgrade [editor.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) with soft wrapping, word navigation, prompt history, and `/` / `@` autocomplete; add native filterable pickers (`/model`, `/settings`, `/resume`), mouse-wheel + drag text selection / copy-on-select, and scrollbar chrome.
- **Deferred (post-v1):** Mermaid diagram rendering (Kitty Graphics Protocol `U=1` placeholders + Unicode box-drawing fallback) stays explicitly out of v1 scope at the bottom of the backlog.

---

## 4. Semantic Extension Protocol over Pi RPC

- **Settled scope ([`OQ-NT3`](#OQ-NT3)):** Ship the ~130 LOC semantic RPC hook in core Pi and migrate `footer.ts`, `pi-subagents` fleet status, and `pi-manage-todo-list` in v1 while keeping the existing ANSI-line bridge intact as automatic fallback.

Pre-rendered ANSI lines (`setFooter`, `setWidget`, `custom_overlay_*`) stay intact as the automatic fallback for unported extensions and non-semantic RPC hosts. Alongside them, add a minimal, upstream-idiomatic intent surface:

- **Capability negotiation:** Frontend advertises `capabilities: { components: true, overlays: true, semantic: true }` on startup `viewport_resize`, exposed as `ctx.ui.uiCapabilities?.semantic`.
- **Single envelope:**
  - Outbound (`extension_ui_request`): `method: "setSemanticSurface"` carrying `{ surfaceKey, slot: "footer" | "header" | "aboveEditor" | "belowEditor" | "overlay", node?: SemanticNode, overlayOptions? }` (`node: undefined` clears). Blocking modal pickers/panels reuse `createDialogPromise` + `extension_ui_response`.
  - Inbound (`RpcFrontendEvent`): `{ type: "semantic_action", id, surfaceKey, actionId, targetId?, payload? }` for non-blocking clicks, row actions, or tree expand/collapse.
- **8 composable `SemanticNode` primitives:** `metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, and attachable `actions` (`{ id, label, shortcut?, destructive? }`).
- **Minimal core Pi fork diff (~130 LOC across 3–4 files):** Optional `setSemanticSurface?` / `onSemanticAction?` on `ExtensionUIContext` ([core/extensions/types.ts](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts)), RPC types ([rpc-types.ts](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts)), RPC dispatch ([rpc-mode.ts](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts)), and `noOpUIContext` stubs ([runner.ts](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts)), leaving `interactive-mode.ts` untouched.
- **v1 extension migrations:** [footer.ts](../../extensions/footer.ts) (`metricsBar`, aligned with the clean-room footer rewrite), [fleet-status.ts](../../forks/pi-subagents/src/tui/fleet-status.ts) (`tree` + `actions`), and [todo-widget.ts](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) (`list`).

---

## 5. Verification and Performance Gates

- **60 FPS isolation:** [native-tui-rpc.test.mjs](../../tests/perf/native-tui-rpc.test.mjs) must continue reporting `status === "60fps-pass"` (`<= 16.6 ms` p95, `<= 33.3 ms` p99, `0` jank, `0` stalls, zero `\x1b[3J`) with the new Markdown/diff/semantic renderers active.
- **Go compositor & offline build:** `cd yolo-packs/pi-native-tui/src && go test -race ./...` (including `<1 ms` `120×40` diff and SGR/OSC-8 round-trip tests) and `CGO_ENABLED=0 GOPROXY=off go build -mod=vendor -trimpath ./cmd/pi-native-tui` must pass offline.
- **Core Pi & extension compatibility:** `bash tools/gate/pi-fork-typecheck.sh`, `npm run test:extensions`, `npm run test:forks`, and `npm run test:perf` must pass with both semantic and fallback paths covered.

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-NT1 | Adopt Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` widgets + `lipgloss/v2` + `goldmark` + `chroma/v2` vendored with `-mod=vendor`), keeping `internal/viewport`, `internal/rpc`, and renderers decoupled from `tea.Program` so Proto 1 (`internal/grid`) remains a clean fallback. | 2026-12-17 | [§1](#1-hybrid-bubble-tea-v2-compositor-and-offline-vendoring) | No |
| OQ-NT2 | Ship the full calm 24-bit surface renderer (backtick-free shaded code blocks, Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, OSC-8 links, `/model`/`/settings`/`/resume` pickers, selection/copy-on-select) with Mermaid deferred post-v1. | 2026-12-17 | [§3](#3-calm-24-bit-typography-diffs-tool-cards-and-daily-driver-pickers) | No |
| OQ-NT3 | Add the ~130 LOC `setSemanticSurface` / `semantic_action` RPC hook (with ANSI-line fallback) in core Pi and migrate `extensions/footer.ts` (`metricsBar`), `pi-subagents` fleet status (`tree` + `actions`), and `pi-manage-todo-list` (`list`) in v1. | 2026-12-17 | [§4](#4-semantic-extension-protocol-over-pi-rpc) | No |
