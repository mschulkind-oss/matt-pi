---
title: "Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol"
date: 2026-12-17
status: in-review
stage: DESIGN
next: "Answer the 3 open questions in Vantage, then author docs/design/native-tui-daily-driver-plan.md and drain in tillr at 2/1 concurrency."
tags: [pi, tui, native-tui, rpc, markdown, extensions, design]
summary: "Promote pi-native-tui from a 60 FPS proof-of-concept into a daily-driver terminal frontend using a hybrid Go compositor (grid + viewport + vendored goldmark/chroma), calm 24-bit streaming typography without raw backtick borders, daily-driver pickers, and an ~130 LOC semantic intent protocol over Pi RPC with automatic ANSI-line fallback."
vantage:
  status-chip: true
---

# Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol

**Status:** 2026-12-17. **Open** (`status: in-review`, `stage: DESIGN`) — **Needs your ruling:** 3 open questions ([`OQ-NT1`](#OQ-NT1), [`OQ-NT2`](#OQ-NT2), [`OQ-NT3`](#OQ-NT3)). Grounded in the Stage 1 parallel spikes in [native-tui-ux-and-protocol.md](../research/native-tui-ux-and-protocol.md) and the shipped 60 FPS out-of-process RPC shell in [interactive-frame-budget.md](../reference/interactive-frame-budget.md).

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

- **Restraint-first 24-bit palette:** No animations or neon accents. Use subtle background surfaces for code blocks (`#161B22` / `#1E2530` header), tool cards (`#141922`), and unified diffs (`#12261E` add / `#2A1519` del), muted secondary foregrounds for metadata, and Chroma truecolor syntax highlighting inside code blocks.
- **Streaming-aware fenced code blocks (no raw triple backticks):** Render a full-width shaded surface with a thin left accent bar (`▎`) and a muted language header (`▎ ts` / `· streaming…`) from the very first streamed line, trimming partial trailing `` ` `` / `` `` `` lines so blocks never flicker as closing fences stream in.
- **Structured transcript elements:** Headings, nested lists, italic blockquotes, box-drawn GFM tables (`┌─┬─┐`), inline `` `code` `` spans, OSC-8 clickable `file://` links, and `▸`/`▾` collapsible tool cards with red/green diff hunks.
- **Daily-driver interactive UX:** Upgrade [editor.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/editor.go) with soft wrapping, word navigation, prompt history, and `/` / `@` autocomplete; add native filterable pickers (`/model`, `/settings`, `/resume`), mouse-wheel + drag text selection / copy-on-select, and scrollbar chrome.
- **Deferred (post-v1):** Mermaid diagram rendering (Kitty Graphics Protocol `U=1` placeholders + Unicode box-drawing fallback) stays explicitly out of v1 scope at the bottom of the backlog.

---

## 4. Semantic Extension Protocol over Pi RPC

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
<!-- vantage: question id=OQ-NT1 leaning="A (Hybrid compositor + vendored goldmark/chroma/v2) — keeps O(1) 0.43 ms streaming, !followEnd scrollback, and a compact 4.1 MB / 3-module vendor tree." -->

💬 You have the working `<1 ms` Go cell compositor (`internal/grid`, `internal/viewport`, `app.go`) and run builds inside an offline `yolo-jail`. When you add rich Markdown, syntax highlighting, tables, and pickers to `pi-native-tui`, adding external Go dependencies requires `go mod vendor` (`-mod=vendor`), and Bubble Tea's `bubbles/v2/viewport` runs an O(N) line-width scan on updates and lacks `!followEnd` anchor preservation. Choosing a framework now sets how every widget and picker is built.

- **A — Hybrid compositor + vendored `goldmark` and `chroma/v2`:** Keep `internal/grid`, `internal/viewport`, and `app.go`'s 60 Hz loop intact (`0.43 ms/op`, O(1) streaming, `!followEnd` guaranteed), vendor 3 Go modules (`4.1 MB`), and build focused native pickers + editor wrapping directly on `grid`.
- **B — Full `bubbletea/v2` + `bubbles/v2` + `lipgloss/v2` rewrite:** Rewrite `app.go` around `tea.Program` to reuse off-the-shelf `textarea`/`list`/`table` components, pulling 20 vendored modules (`19 MB`) and re-engineering `!followEnd` anchor stability on top of `bubbles/viewport`.

_Leaning:_ **A (Hybrid compositor + vendored `goldmark`/`chroma/v2`) — keeps O(1) `0.43 ms` streaming, `!followEnd` scrollback, and a compact 4.1 MB / 3-module vendor tree.**

---

### Daily-driver rendering scope and 24-bit typography
<!-- vantage: question id=OQ-NT2 leaning="A (Full calm 24-bit surface renderer + pickers, Mermaid deferred) — eliminates raw backticks and brings daily-driver readability in one cohesive milestone." -->

💬 You run `pi-native-tui` in a 24-bit truecolor terminal (Ghostty/Kitty) and want clean preformatted code blocks without literal ```` ``` ```` borders, calm hierarchy (no flashy animations), and real diffs/pickers — while keeping Mermaid low-priority because agents rarely emit diagrams. Spike B measured `0.14–0.16 ms/frame` for the full 24-bit surface renderer, while `internal/grid` currently drops `:` SGR subparameters, styled underlines, and OSC-8 links.

- **A — Calm 24-bit surface renderer + `grid` SGR/OSC-8 upgrade + daily-driver pickers (Mermaid deferred):** Ship backtick-free shaded code blocks (streaming-aware), Chroma highlighting, box-drawn tables, diff tints, collapsible tool cards, OSC-8 links, `/model`/`/settings`/`/resume` pickers, and selection/copy-on-select now; keep Mermaid at the bottom of the backlog.
- **B — Minimal plain-text parity first:** Ship pickers and basic Markdown without `internal/grid` SGR/OSC-8 upgrades or shaded surface/diff styling, deferring 24-bit typography polish to a follow-up milestone.

_Leaning:_ **A (Full calm 24-bit surface renderer + pickers, Mermaid deferred) — eliminates raw backticks and brings daily-driver readability in one cohesive milestone.**

---

### Semantic extension protocol scope and initial migrations
<!-- vantage: question id=OQ-NT3 leaning="A (8-primitive semantic RPC hook + migrate footer, pi-subagents, and pi-manage-todo-list) — proves the intent protocol end-to-end across telemetry, trees, and lists with ~130 LOC in core Pi." -->

💬 Today `extensions/footer.ts`, `pi-subagents`, and `pi-manage-todo-list` flatten their UI into fixed-width ANSI lines inside Node before sending them over RPC, preventing `pi-native-tui` from reflowing columns, applying native focus/actions, or theming consistently. Spike C showed an ~130 LOC optional `setSemanticSurface` / `semantic_action` hook on `ExtensionUIContext` (with automatic ANSI fallback for unported extensions), which also aligns nicely with the upcoming clean-room rewrite of `extensions/footer.ts`.

- **A — Add the ~130 LOC semantic RPC hook + migrate `footer.ts`, `pi-subagents` fleet status, and `pi-manage-todo-list`:** Ship the 8-primitive `SemanticNode` protocol cleanly in core Pi and prove it across all three surfaces (`metricsBar`, `tree` + `actions`, `list`) while keeping ANSI-line fallback intact.
- **B — Add the semantic RPC hook + migrate `footer.ts` (`metricsBar`) only in v1:** Validate the protocol on the footer first and leave `pi-subagents` and `pi-manage-todo-list` on ANSI-line widgets until a separate follow-up.

_Leaning:_ **A (8-primitive semantic RPC hook + migrate `footer`, `pi-subagents`, and `pi-manage-todo-list`) — proves the intent protocol end-to-end across telemetry, trees, and lists with ~130 LOC in core Pi.**
