---
title: "Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol"
date: 2026-12-17
status: in-review
stage: DESIGN
next: "Complete deep comparative spike for OQ-NT1 (hybrid compositor vs Bubble Tea v2 with stock or custom O(1) viewport), update OQ-NT1 with findings, then author docs/design/native-tui-daily-driver-plan.md once settled."
tags: [pi, tui, native-tui, rpc, markdown, extensions, design]
summary: "Promote pi-native-tui from a 60 FPS proof-of-concept into a daily-driver terminal frontend using a hybrid Go compositor (grid + viewport + vendored goldmark/chroma), calm 24-bit streaming typography without raw backtick borders, daily-driver pickers, and an ~130 LOC semantic intent protocol over Pi RPC with automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol

**Status:** 2026-12-17. **Open** (`status: in-review`, `stage: DESIGN`) — **Needs your ruling:** 1 open question ([`OQ-NT1`](#OQ-NT1)). [`OQ-NT2`](#OQ-NT2) and [`OQ-NT3`](#OQ-NT3) are settled (unbuilt). Grounded in the Stage 1 parallel spikes in [native-tui-ux-and-protocol.md](../research/native-tui-ux-and-protocol.md) and the shipped 60 FPS out-of-process RPC shell in [interactive-frame-budget.md](../reference/interactive-frame-budget.md).

> **In short.** `pi-native-tui` already proves that an out-of-process Go frontend holds `0.22–1.47 ms` p95/p99 frame times with zero stalls even when Node freezes. To make it a true daily driver for humans without turning it into a flashy GUI or bloating core Pi, this design keeps our `<1 ms` double-buffered cell compositor, adds calm 24-bit streaming typography (shaded code blocks with no raw triple backticks, syntax highlighting, box-drawn tables, red/green diffs, collapsible tool cards, and built-in pickers), and introduces an ~130 LOC semantic intent protocol (`setSemanticSurface` / `semantic_action`) over `--mode rpc` with automatic ANSI-line fallback.

---

## 1. Hybrid Go Compositor and Offline Vendoring

Keep [internal/grid](../../yolo-packs/pi-native-tui/src/internal/grid/), [internal/viewport](../../yolo-packs/pi-native-tui/src/internal/viewport/), [internal/rpc](../../yolo-packs/pi-native-tui/src/internal/rpc/), and [app.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)'s 60 Hz dirty-flagged event loop as the single compositor, and add `github.com/yuin/goldmark` and `github.com/alecthomas/chroma/v2` as the Markdown/highlighting libraries:

- **O(1) streaming & stationary scrollback preserved:** `viewport.State` already maintains `FollowEnd` and shifts `ScrollTop` cleanly across `MutationAppendLines`, `MutationUpdateTail`, `MutationResize`, and `MutationSetChromeHeight` while stripping `\x1b[3J`.
- **Single-writer render loop:** All terminal output passes exclusively through `App.renderIfDirty()` -> `grid.Buffer` -> `grid.RenderANSI` wrapped in `\x1b[?2026h`…`\x1b[?2026l`. No widget or background goroutine writes directly to `os.Stdout`.
- **Offline `yolo-jail` vendoring:** `yolo-jail` builds packs offline with `CGO_ENABLED=0 GOPROXY=off`. External Go dependencies (`goldmark`, `chroma/v2`, `dlclark/regexp2`: ~4.1 MB across 3 modules) are committed under `yolo-packs/pi-native-tui/src/vendor/` and built with `-mod=vendor`.

---

## 2. `internal/grid` 24-bit SGR and OSC-8 Upgrade

Spike B verified that `internal/grid` already preserves semicolon-separated 24-bit FG/BG (`38;2;r;g;b` / `48;2;r;g;b`) and standard SGR attributes (`bold`, `dim`, `italic`, `underline`, `strike`). Before rendering rich typography and clickable file links, upgrade [buffer.go](../../yolo-packs/pi-native-tui/src/internal/grid/buffer.go), [diff.go](../../yolo-packs/pi-native-tui/src/internal/grid/diff.go), and [width.go](../../yolo-packs/pi-native-tui/src/internal/grid/width.go):

1. **Colon-delimited SGR subparameters:** Parse both `;` and `:` in a zero-alloc scanner (`38:2::r:g:b`, `48:2::r:g:b`, `4:0`–`4:5`, `58:2::r:g:b`).
2. **Styled & colored underlines:** Extend `grid.Style` with `UnderlineStyle uint8` (`0..5`) and `UL Color` (`58` / `59`) while preserving `Diff` efficiency.
3. **OSC-8 hyperlinks (`\x1b]8;;<uri>\x07`):** Intern link URIs in a per-`Buffer` table indexed by `LinkID uint32` on `Style` so `DrawText` preserves links and `RenderANSI` emits open/close OSC-8 transitions cleanly.
4. **Selective attribute resets:** Emit targeted `22`/`39`/`49` transitions in `appendStyleTransition` where appropriate rather than always resetting all attributes with `0`.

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

## 6. Open Questions

### Go UI library and compositor architecture
<!-- vantage: question id=OQ-NT1 leaning="A (Proto 1: Custom grid + internal/viewport + vendored goldmark/chroma/v2) — 1.88 ms / 59 KB at 50k lines, 4.1 MB / 3 vendored modules, zero framework lock-in, and we already own the 60 Hz compositor." -->

💬 You want proportionate evidence before locking in a structural TUI choice — specifically why O(1) vs O(N) happens, whether O(1) limits rich UI, who uses these Go libraries in production, and how both scale. Spike A2 built and benchmarked **3 prototypes** (`120×40`, `goldmark` + `chroma/v2` + soft-wrap editor + 50-item fuzzy picker) from `100` to `50,000` lines:
- **Why `bubbles/v2/viewport` was O(N) (and why O(1) doesn't limit rich UI):** `bubbles/v2/viewport.SetContentLines` scans every line with `ansi.StringWidth` on every delta (`22.07 ms/op`, `1.04 MB/op` at 50k lines, breaching 60 FPS) and resets `YOffset` on transient shrinks (`30 → 10`). **Proto 2 (stock `bubbles/viewport`) is ruled out.** Swapping in our own `internal/viewport` inside Bubble Tea v2 (**Proto 3**) restores flat O(1) scaling (`3.77 ms/op`, `150 KB/op` at 50k lines) and `!followEnd` stability while using `bubbles/v2` widgets (`textarea`, `list`, `lipgloss/v2`) — proving O(1) does not block rich UI.
- **Ecosystem & reversibility:** Charm (`bubbletea`/`lipgloss`/`bubbles`) powers `glow`, `gh-dash`, `soft-serve`, and `crush` (and `v2` includes Kitty keyboard, OSC-52, paste, and `textarea` soft-wrap), though `OpenCode` hit `bubbles/viewport` chat-transcript lag before leaving Go, and `tview` (`k9s`)/`gocui` (`lazygit`) aren't built for streaming Markdown. In **Proto 3**, `bubbletea/v2`'s `cursedRenderer` still re-parses the full `view.Content` string every frame (`~2.6×` more memory and `~4×` more allocs than **Proto 1**), pulls `19 MB` / `23` vendored modules (`11.87 MB` binary), and locks `app.go` into `tea.Program`. **Proto 1** holds `1.88 ms/op` (`59 KB`, `755 allocs`) at 50k lines (`4.1 MB` / `3` vendored modules, `9.50 MB` binary) with full reversibility, at the cost of ~200–400 LOC of self-owned editor wrap, picker, and Kitty/OSC-52/paste handling.

- **A — Proto 1 (Hybrid custom `grid` + `internal/viewport` + vendored `goldmark`/`chroma/v2`):** Fastest (`1.88 ms/op` at 50k lines), leanest offline vendor (`4.1 MB` / 3 modules), keeps `app.go` and `60fps-pass` untouched, and builds our own ~200–400 LOC soft-wrap editor, fuzzy picker, and Kitty/OSC-52/paste glue behind isolated interfaces.
- **B — Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` widgets + `lipgloss/v2`):** Keeps O(1) scrollback (`3.77 ms/op` at 50k lines) and gets `bubbles/v2` `textarea`, `list`, Kitty keyboard, OSC-52, and paste out of the box, trading `19 MB` / 23 vendored modules and rewriting `app.go` onto `tea.Program`.

_Leaning:_ **A (Proto 1: Custom `grid` + `internal/viewport` + vendored `goldmark`/`chroma/v2`) — 1.88 ms / 59 KB at 50k lines, 4.1 MB / 3 vendored modules, zero framework lock-in, and we already own the 60 Hz compositor.**

---

## Decision Ledger

| ID | Ruling / Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-NT2 | Ship the full calm 24-bit surface renderer (backtick-free shaded code blocks, Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, `grid` SGR/OSC-8 upgrades, `/model`/`/settings`/`/resume` pickers, selection/copy-on-select) with Mermaid deferred post-v1. | 2026-12-17 | [§3](#3-calm-24-bit-typography-diffs-tool-cards-and-daily-driver-pickers) | No |
| OQ-NT3 | Add the ~130 LOC `setSemanticSurface` / `semantic_action` RPC hook (with ANSI-line fallback) in core Pi and migrate `extensions/footer.ts` (`metricsBar`), `pi-subagents` fleet status (`tree` + `actions`), and `pi-manage-todo-list` (`list`) in v1. | 2026-12-17 | [§4](#4-semantic-extension-protocol-over-pi-rpc) | No |
