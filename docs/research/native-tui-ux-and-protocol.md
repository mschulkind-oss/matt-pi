---
title: "Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol"
date: 2026-12-17
status: current
next: "Design promoted to docs/design/native-tui-daily-driver.md (awaiting OQ-NT1 through OQ-NT3 rulings)."
tags: [pi, tui, native-tui, rpc, markdown, extensions, research]
summary: "Stage 1 spike evaluation covering Go UI library composition (hybrid compositor vs Bubble Tea v2), calm 24-bit terminal typography and streaming Markdown/diffs, and an ~130 LOC semantic intent protocol for Pi extensions over RPC."
---

# Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol

**Status:** 2026-12-17. Stage 1 parallel spikes (Spikes A, B, and C) completed under `$YOLO_DURABLE_DIR/spikes/native-tui-ux/`. Builds on the shipped Go out-of-process RPC shell in [the interactive frame-budget reference](../reference/interactive-frame-budget.md) and the earlier [native TUI architecture research](./native-tui-architecture.md).

## 1. Verdict Summary

| Track | Evaluated Options | Verdict | Key Measured Evidence |
| :--- | :--- | :--- | :--- |
| **Spike A — UI Libraries** | Hybrid compositor (`grid` + `viewport` + `goldmark` + `chroma/v2`) vs. Full `bubbletea/v2` + `bubbles/v2` + `lipgloss/v2` | **Adopt Hybrid Compositor** | **0.43 ms/op** O(1) streaming vs. **1.12 ms/op** O(N); preserves `!followEnd` & zero `\x1b[3J`; **4.1 MB / 3 modules** vendored vs. **19 MB / 20 modules** |
| **Spike B — Typography & SGR** | Backtick-free shaded code blocks, calm 24-bit diffs/tables/tool cards, `internal/grid` SGR/OSC-8 audit | **Adopt Surface Renderer + Grid SGR/OSC-8 Upgrade** | **0.14–0.16 ms/frame** full `120×40` 24-bit render + RLE diff; exact grid gaps found (`:` subparams, `4:x`/`58`, OSC-8) |
| **Spike C — Semantic Protocol** | Pre-rendered ANSI lines vs. 8 semantic intent primitives over `--mode rpc` + ANSI fallback | **Adopt `setSemanticSurface` / `semantic_action`** | **~130 LOC across 3–4 core Pi files**; zero breaking changes; clean fallback for unported extensions |
| **Mermaid Diagrams** | Kitty Graphics Protocol (`U=1` placeholders) + Unicode box-drawing fallback | **Defer (Low Priority)** | Placed at bottom of backlog until core typography, diffs, pickers, and semantic extensions ship |

---

## 2. Spike A: Go UI Libraries & Compositor

*(Benchmarked 2026-12-17 on Intel i7-8700K @ 3.70 GHz at `120×40`, 1,000-line history with GFM table + Go fenced code block, Go `1.27.4`, `CGO_ENABLED=0 -trimpath`.)*

### Offline Vendoring in `yolo-jail`
- Today [go.mod](../../yolo-packs/pi-native-tui/src/go.mod) has **0 external dependencies** (`4.4 MB` static binary).
- `charm.land/bubbletea/v2`, `bubbles/v2`, `lipgloss/v2`, `yuin/goldmark`, and `alecthomas/chroma/v2` exist in `GOMODCACHE`, whereas `charmbracelet/glamour` is **not** cached.
- Running `GOPROXY=off go mod tidy` failed for both options (`chroma/v2` and `bubbletea/v2` each require additional transitive/test metadata), whereas `go mod vendor` + `-mod=vendor` built cleanly offline (`CGO_ENABLED=0 GOPROXY=off go build -mod=vendor -trimpath`). **Conclusion:** any external Go dependency added to `pi-native-tui` must be committed via `go mod vendor` under `yolo-packs/pi-native-tui/src/vendor/`.

### Option Comparison

| Dimension | Option 1: Hybrid Compositor (`grid` + `viewport` + `goldmark` + `chroma/v2`) | Option 2: Full Framework (`bubbletea/v2` + `bubbles/v2` + `lipgloss/v2` + `goldmark` + `chroma/v2`) |
| :--- | :--- | :--- |
| **Frame latency (`120×40`, 1k history)** | **0.43 ms/op** (`55.8 KB`, `698 allocs/op`) — O(1) via `MutationUpdateTail` | **1.12 ms/op** (`262.4 KB`, `5,300 allocs/op`) *before* renderer diffing |
| **Streaming & `60fps-pass`** | Keeps `<1 ms` RLE diff + `\x1b[?2026h`/`l` + `PI_NATIVE_TUI_PERF_LOG` | `bubbles/v2/viewport.SetContentLines` runs O(N) `maxLineWidth` scan per delta |
| **`!followEnd` & zero `\x1b[3J`** | Guaranteed by [viewport.go](../../yolo-packs/pi-native-tui/src/internal/viewport/viewport.go) | `bubbles/v2/viewport` lacks `FollowEnd` and clamps `YOffset` on transient shrinks |
| **Binary size** | **9.1 MB** (`chroma/v2` lexers ~4.7 MB) | **11 MB** (`5.2 MB` without `chroma/v2`) |
| **Offline `vendor/` footprint** | **4.1 MB**, **439 files**, **3 modules** (`goldmark`, `chroma/v2`, `dlclark/regexp2`) | **19 MB**, **1,120 files**, **20 modules** (`lipgloss/v2` pulls 17 transitive modules) |
| **Integration risk** | **Minimal:** keeps `app.go`, `sendCh`, `rpc.Client`, and all tests intact | **High:** rewrites `app.go` around `tea.Program` and re-implements anchor-shift viewport |

**Disposition — Adopt Proto 1 (Hybrid Compositor) or evaluate Proto 3 (`bubbletea/v2` + `internal/viewport`):** Keep `internal/viewport` in every option. Follow-up Spike A2 below tested 100–50,000 line scaling, real-world adoption, and Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport`).

### Spike A2 Deep Comparison: 100–50k Line Scaling, Proto 3, & Real-World Adoption

- **Why `bubbles/v2/viewport` is O(N) (and why O(1) does not block rich UI):** `bubbles/v2/viewport.SetContentLines` (`v2.0.0:233-262`) iterates all `N` lines and calls `maxLineWidth` (`ansi.StringWidth` over every line on every delta), and silently resets `YOffset` / `AtBottom=true` on transient shrinks (`30 → 10` in test). Swapping in our `internal/viewport` (**Proto 3**) restores flat O(1) allocations inside `bubbletea/v2` (`150–161 KB/op` across 100–50k lines) while keeping `!followEnd` stationary scrollback — proving O(1) scrollback does not prevent rich widgets.

| Metric (`120×40`, Go `1.27.4`, `-benchtime=2s`) | **Proto 1** (Custom `grid` + `viewport`) | **Proto 2** (`bubbletea/v2` + stock `bubbles/viewport`) | **Proto 3** (`bubbletea/v2` + `internal/viewport`) |
| :--- | :--- | :--- | :--- |
| **Stream 100 lines** | `2.31 ms/op` (`59.3 KB`, `755 allocs`) | `11.35 ms/op` (`235.4 KB`, `6,514 allocs`) | `7.04 ms/op` (`157.7 KB`, `3,059 allocs`) |
| **Stream 1,000 lines** | `2.82 ms/op` (`59.3 KB`, `755 allocs`) | `14.11 ms/op` (`251.4 KB`, `6,517 allocs`) | `7.61 ms/op` (`160.9 KB`, `3,075 allocs`) |
| **Stream 10,000 lines** | `2.81 ms/op` (`59.2 KB`, `755 allocs`) | `7.86 ms/op` (`394.0 KB`, `6,501 allocs`) | `4.11 ms/op` (`153.4 KB`, `3,041 allocs`) |
| **Stream 50,000 lines** | **`1.88 ms/op`** (`59.2 KB`, `755 allocs`) | **`22.07 ms/op`** (**`1.04 MB`**, `6,534 allocs`) | **`3.77 ms/op`** (`150.0 KB`, `3,037 allocs`) |
| **Picker Open (10k lines)** | `2.35 ms/op` (`59.7 KB`, `775 allocs`) | `8.30 ms/op` (`484.6 KB`, `7,073 allocs`) | `5.76 ms/op` (`247.0 KB`, `3,625 allocs`) |
| **Static binary / `vendor/`** | **9.50 MB** / **4.1 MB (3 modules)** | **11.81 MB** / **19 MB (23 modules)** | **11.87 MB** / **19 MB (23 modules)** |
| **`!followEnd` & zero `\x1b[3J`** | Verified | `!followEnd` broken on shrink (`30→10`) | Verified (`ultraviolet` avoids `\x1b[3J`) |

- **Real-world ecosystem & reversibility:** Charm (`bubbletea`/`lipgloss`/`bubbles`) powers `glow`, `gh-dash`, `soft-serve`, and `crush` (`bubbletea/v2` + `ultraviolet` provides Kitty keyboard protocol, OSC-52 clipboard, bracketed paste, and `textarea` soft-wrap out of the box), though `OpenCode` hit `bubbles/viewport` chat-transcript lag and vendored/patched it before moving to Zig/SolidJS (`OpenTUI`). `tview` (`k9s`) and `gocui` (`lazygit`) lock in imperative pane trees not suited to streaming Markdown. Between the two O(1)-safe options: **Proto 1** is ~2× faster (`1.88 ms` vs `3.77 ms` at 50k lines, `59 KB` vs `150 KB` allocs because `ultraviolet.cursedRenderer` re-parses `view.Content` every frame) and far smaller offline (`4.1 MB / 3 modules` vs `19 MB / 23 modules`) with highest reversibility; **Proto 3** buys off-the-shelf `textarea`/`list`/Kitty/OSC-52/paste at the cost of `app.go` rewrite and `tea.Program` lock-in.

---

## 3. Spike B: 24-bit Typography & Streaming Markdown/Diffs

### Why Normal Pi Shows Literal Triple Backticks
In [markdown.ts](../../forks/pi/packages/tui/src/components/markdown.ts#L915-L940), `renderToken` (`case "code"`) explicitly emits `\`\`\`${token.lang || ""}` on the top line and `\`\`\`` on the bottom line via `codeBlockBorder`. Even though `trimPartialClosingFences` and `findSettledSplitIndex` prevent streaming flicker, the raw backtick lines remain visible.

### Exact SGR & Escape Gaps in `internal/grid`
Verified by unit tests against [buffer.go](../../yolo-packs/pi-native-tui/src/internal/grid/buffer.go), [diff.go](../../yolo-packs/pi-native-tui/src/internal/grid/diff.go), and [width.go](../../yolo-packs/pi-native-tui/src/internal/grid/width.go):
- **Already preserved end-to-end:** 24-bit truecolor FG/BG (`38;2;r;g;b`, `48;2;r;g;b`), 256-color, 16-color, and `AttrBold` / `AttrDim` / `AttrItalic` / `AttrUnderline` / `AttrBlink` / `AttrInverse` / `AttrHidden` / `AttrStrike`.
- **Gaps to fix before daily-driver rendering:**
  1. **Colon-delimited SGR subparameters (`38:2::r:g:b`, `4:x`):** `applySGR` (`buffer.go:193`) splits strictly on `;`; any `:` parameter fails `strconv.Atoi` and is dropped.
  2. **Styled underlines (`4:0`–`4:5`) & underline color (`58;2;r;g;b` / `58:2::r:g:b` / `59`):** `Style` has only a boolean `AttrUnderline` bit.
  3. **OSC-8 hyperlinks (`\x1b]8;;<uri>\x07`):** `DrawText` (`buffer.go:174`) sends non-CSI escapes to `skipEscape` (`width.go:46-55`), stripping clickable links. `Buffer` needs an interned URI table + `LinkID uint32` on `Style`.
  4. **Minor allocation/reset cleanup:** Replace `strings.Split` in `applySGR` with a zero-alloc scanner and use selective `22`/`39`/`49` resets in `appendStyleTransition` (`diff.go:120-137`).

### Prototype & Measured Frame Cost
Prototype in `$YOLO_DURABLE_DIR/spikes/native-tui-ux/spike-b/` (`go test -bench . -benchmem` on i7-8700K, Go `1.27.4`):
- **Streaming-aware code blocks:** Full-width shaded surface (`#161B22`), thin left accent bar `▎` (`#475569` settled, `#60A5FA` streaming), muted header row (`#1E2530` with `▎ <lang>` / `· streaming…`), zero literal ```` ``` ```` borders, and partial closing backtick trimming.
- **Calm 24-bit hierarchy:** Headings (`#93C5FD` / `#CBD5E1` / `#94A3B8`), box-drawn tables (`┌─┬─┐` `#334155`), italic blockquotes, inline code spans (`#BFDBFE` on `#1E293B`), subtle green/red unified diff tints (`#12261E` / `#2A1519`), and `▸`/`▾` collapsible tool cards (`#141922`).
- **Measured timings:**
  - 40-line streaming code block: **69.3 µs/op** (`27.5 KB`, `574 allocs/op`)
  - 50-line unified diff: **36.8 µs/op** (`24.1 KB`, `477 allocs/op`)
  - Expanded tool card: **4.1 µs/op** (`2.9 KB`, `53 allocs/op`)
  - Full `120×40` document + `grid.Buffer` + `grid.RenderANSI` diff: **0.14–0.16 ms/frame** (well under a `16.6 ms` 60 FPS budget).

---

## 4. Spike C: Semantic Extension Protocol over Pi RPC

### Why Pre-Rendered ANSI Lines Are Not Enough
The existing RPC bridge (`rpc-mode.ts`, `rpc-types.ts`, `core/extensions/types.ts`) emits `setFooter`, `setHeader`, `setWidget`, and `custom_overlay_*` as pre-rendered `string[]` ANSI lines. Once flattened in Node, `pi-native-tui` cannot reflow columns on resize, apply native selection/focus/sorting, bind local keystrokes without VT round-trips, or theme consistently.

### Proposed Protocol (~8 Primitives + Capability Fallback)
1. **Capability handshake:** Extend `viewport_resize.capabilities` and `ExtensionUIContext.uiCapabilities` with `semantic?: boolean` (`{ components: true, overlays: true, semantic: true }`).
2. **Envelope:** Reuse `extension_ui_request` with `method: "setSemanticSurface"` (`surfaceKey`, `slot`: `"footer" | "header" | "aboveEditor" | "belowEditor" | "overlay"`, `node`, `overlayOptions?`; `node: undefined` clears) and add one `RpcFrontendEvent` on stdin: `{ type: "semantic_action", id, surfaceKey, actionId, targetId?, payload? }`. Blocking pickers/dialogs reuse `createDialogPromise` + `extension_ui_response`.
3. **8 composable `SemanticNode` primitives:** `metricsBar` (footer/status telemetry), `tree` (hierarchical subagent/workflow runs), `list` (todos/background tasks), `table` (multi-model usage/rosters), `diff` (hunks/files), `panel` (`stack` | `split` container), `picker` (filterable selector), and attachable `actions` (`{ id, label, shortcut?, destructive? }`).
4. **Automatic fallback:** Extensions pass or fall back to their existing `setFooter`/`setWidget`/`custom` ANSI-line factory whenever `ctx.ui.uiCapabilities?.semantic` is false/absent. Unported extensions continue working unchanged.

### Minimal Core Pi Fork Diff Estimate
| File | Change | Est. LOC |
| :--- | :--- | :--- |
| [core/extensions/types.ts](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts) | Add `semantic?: boolean`, `SemanticNode`/`SemanticAction` types, optional `setSemanticSurface?` / `onSemanticAction?` | ~40 |
| [modes/rpc/rpc-types.ts](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) | Add `semantic?: boolean`, `setSemanticSurface` request, `semantic_action` frontend event | ~30 |
| [modes/rpc/rpc-mode.ts](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) | Track `uiCapabilities.semantic`, emit `setSemanticSurface`, route `semantic_action`, dispose on cleanup | ~50 |
| [core/extensions/runner.ts](../../forks/pi/packages/coding-agent/src/core/extensions/runner.ts) | No-op stubs on `noOpUIContext` (optional methods leave `interactive-mode.ts` untouched) | ~10 |

**Total:** **~130 LOC across 3–4 files**, zero breaking changes. Concrete migration targets: [footer.ts](../../extensions/footer.ts) (`metricsBar`, aligned with the clean-room footer rewrite), [fleet-status.ts](../../forks/pi-subagents/src/tui/fleet-status.ts) (`tree` + `actions`), and [todo-widget.ts](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) (`list`).

---

## 5. Future / Low-Priority: Mermaid Diagrams

Deferred to the bottom of the backlog behind core typography, diffs, pickers, and semantic extensions:
- **Universal fallback:** Unicode box-drawing (`┌─┐`, `│`, `└─┘`, `─▶`) in the same calm 24-bit palette for SSH/`tmux`/any terminal.
- **Optional enhancement:** Kitty Graphics Protocol (`\x1b_G...` with `U=1` Unicode placeholders `\U+10EEEE`) rendered asynchronously in a background goroutine so scrollback and cell diffing stay aligned without frame drops.
