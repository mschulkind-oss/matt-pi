---
title: "Split-UI prior art: Neovim, Kakoune, Xi-editor, OpenCode, and Pi consolidation"
date: 2026-12-19
status: current
next: "Graduated to docs/reference/unified-semantic-ui-protocol.md."
tags: [pi, tui, native-tui, rpc, neovim, kakoune, xi-editor, opencode, research]
summary: "Comparative analysis of how Neovim, Kakoune, Xi-editor, and OpenCode split core state from UI rendering, and how Pi can combine Neovim's capability/flush discipline with a core SemanticNode -> pi-tui renderer to eliminate dual-target extension boilerplate while keeping ANSI fallbacks intact."
---

# Split-UI prior art: Neovim, Kakoune, Xi-editor, OpenCode, and Pi consolidation

**Status:** 2026-12-19. Grounded in vendor documentation and retrospectives (`read-in-docs, 2026-12-19`) and local codebase inspection of `matt-pi` (`verified-from-source, 2026-12-19`). Complements [native-tui-architecture.md](./native-tui-architecture.md) and [native-tui-ux-and-protocol.md](./native-tui-ux-and-protocol.md).

## 1. Verdict Summary

| Subject | Mechanism Evaluated | Verdict | Rationale for `matt-pi` |
| :--- | :--- | :--- | :--- |
| **Neovim (`--embed` / `0.10+`)** | `nvim_ui_attach(w, h, options)`, atomic `flush`, pre-attach diagnostic buffering, tolerant unknown-event parsing | **Adopt protocol habits** | Gives us clean capability negotiation, tear-free multi-widget updates, safe startup error capture, and forward compatibility without adopting Neovim's dumb-grid model. |
| **Kakoune (`-ui json`)** | Declarative semantic primitives (`draw`, `menu_show`, `info_show`) over JSON-RPC | **Adopt with ANSI fallback** | Semantic surfaces let Go reflow and theme natively, while preserving `setFooter`/`setWidget`/`custom` ANSI fallback avoids breaking unported Pi extensions. |
| **Xi-editor** | Async JSON-RPC for typing, line wrapping, and viewport scroll queries | **Reject / Avoid trap** | Putting keystroke echo, word wrap, or scroll math behind an async RPC round-trip causes tearing and resize races. Keep editor, transcript buffer, wrapping, and `!followEnd` scrolling synchronous in Go. |
| **OpenCode** | HTTP (OpenAPI 3.1) + SSE (`/global/event`) | **Defer transport; keep NDJSON** | Keep upstream `pi --mode rpc` NDJSON over stdio pipes for zero-setup local launches, while keeping framing transport-agnostic for an optional Unix-socket `--listen`/`--attach` mode later. |
| **Core Pi `SemanticNode` renderer** | Translate `setSemanticSurface` primitives back into `pi-tui` inside `forks/pi` | **Adopt** | Eliminates dual-target (semantic + hand-rolled ANSI) boilerplate in our own extensions while strengthening the upstreamability story for `earendil-works/pi`. |

---

## 2. Neovim: `--embed`, `0.10+` Multi-Process TUI, and `ext_*`

*(Read-in-docs, 2026-12-19: Neovim UI protocol docs, Neovim 0.10 TUI architecture notes, Neovide / `noice.nvim` issue history.)*

### How Neovim splits core from UI

- **Two processes by default (`0.10+`):** Launching `nvim` starts an outer TUI client process (owning `$TERM`, raw keyboard/mouse decoding, and terminal escape output) and an inner `nvim --embed` server process (owning buffers, Vimscript/Lua runtime, Tree-sitter, and LSP) communicating via **MessagePack-RPC over `stdin`/`stdout` pipes**.
- **Remote sockets for free:** Because the built-in TUI uses the exact same protocol as external GUIs (`Neovide`, `nvim-qt`), `nvim --headless --listen <socket>` + `nvim --remote-ui --server <socket>` enables detach/reattach and crash isolation without a second code path.
- **Progressive capability negotiation (`nvim_ui_attach(w, h, options)`):** Clients opt into higher-level abstractions at attach time:
  - `ext_linegrid`: line-level cell deltas and highlight IDs instead of raw terminal byte streams.
  - `ext_multigrid`: separate grid IDs per split and floating window so the frontend composites overlays natively.
  - `ext_cmdline`, `ext_popupmenu`, `ext_messages`, `ext_tabline`: externalize specific widgets as structured data events instead of grid cells.
- **Atomic frame commit (`flush`):** Core emits a sequence of `redraw` notifications (`grid_line`, `grid_cursor_goto`, `hl_attr_define`) and ends each atomic state transition with **`flush`**. The UI buffers mutations until `flush` arrives, preventing partial-frame tearing.

### Lessons learned from Neovide and `noice.nvim`

1. **Expect unrequested or unknown events:** Plugins (such as `noice.nvim`) can claim `ext_*` capabilities locally and alter emitted stream events. Clients must safely ignore unknown event names/shapes rather than crashing the render thread.
2. **Buffer pre-attach diagnostics:** Startup errors printed before `nvim_ui_attach` completes were dropped or corrupted early UIs until Neovim added startup message capture (`--startup-message-capture`).
3. **Dogfood the split protocol:** Before `0.10`, Neovim's built-in TUI cheated over an in-process C bridge (`ui_bridge.c`), leaving external GUIs to hit protocol edge cases alone. Putting the primary TUI on the real RPC protocol forced the protocol to be complete.

### Why Pi differs from Neovim

- **Plugins/extensions own raw rendering in Pi:** Neovim Lua plugins manipulate Neovim's own buffers, windows, and extmarks—never raw ANSI—so `ext_linegrid` covers ~100% of plugins automatically. Pi extensions frequently pass imperative JS `Component` objects (`setFooter`, `setWidget`, `custom`) returning ANSI `string[]`.
- **Neovim's UI is a dumb grid; Pi's UI should stay smart:** Neovim must round-trip keystrokes to core because modal editing (`ci"`, `dw`) depends on core buffer/motion state. A coding agent is an append-mostly transcript plus a prompt editor: keeping typing, wrapping, and scrolling synchronous inside Go means a 400ms Node GC pause or synchronous extension hook never stalls typing or scrolling.

---

## 3. Kakoune, Xi-editor, and OpenCode

*(Read-in-docs, 2026-12-19: Kakoune `json-ui` specification, Raph Levien's `xi-editor` retrospective, OpenCode architecture docs.)*

| Project | Transport & Protocol | Key Strength | Trade-off / Failure Mode |
| :--- | :--- | :--- | :--- |
| **Kakoune** | Binary over Unix domain socket internally; `kak -ui json` (newline-delimited **JSON-RPC 2.0** over stdio) | Clean semantic UI primitives: `draw` (lines of `{face, contents}` atoms), `menu_show(items, anchor, style)`, `info_show(title, content, anchor, style)`, `keys` | Every UI must implement the full semantic surface; no ANSI fallback for unported extensions. |
| **Xi-editor** | **Async JSON-RPC** between `xi-core` (Rust) and native platform frontends | Clean separation of persistent rope engine (`xi-rope`) from UI toolkits | **Async RPC in the tight editing loop sank the architecture:** live window resizing + word wrapping and scrolling queries across an async boundary caused tearing and months of race-condition bugs. |
| **OpenCode** | **HTTP (OpenAPI 3.1) + SSE** (`/global/event`) between Bun/Hono core and TUI/Web/Desktop clients | Multi-frontend support and background session survival across client disconnects | Heavier local lifecycle (port/socket management) than stdio pipes for single-shot CLI launches. |

**Takeaway for `matt-pi`:** We avoid Xi-editor's trap by keeping the prompt editor, Markdown/code layout, word wrapping, and `!followEnd` scrollback **in-process and synchronous in Go**. We keep `pi --mode rpc` **NDJSON over stdio pipes** now (no binary MessagePack needed because Go renders cells locally rather than streaming `grid_line` cells), while keeping message framing transport-agnostic so an optional Unix-socket `--listen`/`--attach` mode can be added later.

---

## 4. Pi's Two-Tier Extension Problem & Write-Once Consolidation

*(Verified-from-source, 2026-12-19: inspected `extensions/footer.ts`, `forks/pi-manage-todo-list/src/ui/todo-widget.ts`, `forks/pi-subagents`, and `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go`.)*

Today, `ctx.ui.setSemanticSurface(...)` is only implemented for `pi-native-tui` over `--mode rpc`. Because classic `pi-tui` in [`forks/pi`](../../forks/pi) does not render `SemanticNode` trees yet, our ported extensions are **dual-target emitters**:

- [`extensions/footer.ts`](../../extensions/footer.ts) checks `ctx.ui?.uiCapabilities?.semantic && typeof ctx.ui?.setSemanticSurface === "function"` to emit `SemanticNode`s for `pi-native-tui`, while maintaining a separate hand-rolled ANSI renderer for classic `pi`.
- [`forks/pi-manage-todo-list/src/ui/todo-widget.ts`](../../forks/pi-manage-todo-list/src/ui/todo-widget.ts) duplicates the same `hasSemanticSurface(ctx)` branch between `setSemanticSurface("aboveEditor", ...)` and `pi-tui` ANSI lines.
- `forks/pi-subagents` maintains parallel semantic and ANSI widget rendering paths.

### Consolidation opportunity

If classic Pi (`forks/pi`) gains a single shared **`SemanticNode` → `pi-tui` renderer** and sets `uiCapabilities.semantic = true`:

1. **Write-once extensions:** Our own extensions (`extensions/footer.ts`, `forks/pi-manage-todo-list`, `forks/pi-subagents`, `forks/pi-background-tasks`) call `ctx.ui.setSemanticSurface(...)` **once** and delete their duplicate ANSI layout/width/truncation code.
2. **Full ANSI fallbacks preserved:** Unported and third-party extensions using `setFooter`, `setHeader`, `setWidget`, or `custom` continue to work in both classic Pi and `pi-native-tui` (via ANSI line/overlay fallback over RPC).
3. **Stronger upstream case:** A declarative `setSemanticSurface` API that removes hand-rolled ANSI width math for extension authors in classic Pi *and* works automatically in RPC frontends is far more upstream-idiomatic than an RPC-only hook (aligning with [upstream-extension-points.md](../reference/upstream-extension-points.md)).
4. **Shared testing & storybook parity:** Both classic Pi (`pi-tui`) and `pi-native-tui` (Go) consume the exact same `SemanticNode` JSON, letting our existing `storybook`, `test:native-tui-compare`, and `test:native-tui-visual` harnesses verify both from a single fixture source.

---

## 5. Sources & See Also

- [native-tui-architecture.md](./native-tui-architecture.md) — Why Node/TS coding-agent TUIs stall (main-thread contention vs. string/ANSI math) and initial split-loop evaluation.
- [native-tui-ux-and-protocol.md](./native-tui-ux-and-protocol.md) — Stage 1 benchmarks (hybrid Go compositor, 24-bit surface renderer, initial semantic RPC spike).
- [upstream-extension-points.md](../reference/upstream-extension-points.md) — Strategy for keeping core Pi (`forks/pi`) hooks minimal and upstream-idiomatic.
- Neovim UI Protocol & `0.10` architecture (`neovim.io/doc/user/ui.html`, `neovim/neovim` `--embed` / `--remote-ui`) — `ui_attach`, `ext_linegrid`, `ext_multigrid`, `ext_cmdline`, `ext_popupmenu`, `ext_messages`, `flush`.
- Neovide & `noice.nvim` issue history (`neovide.dev`, `github.com/neovide/neovide`) — unexpected stream event tolerance and `--startup-message-capture`.
- Raph Levien, *Xi-editor retrospective* (`raphlinus.github.io`) — why async RPC in tight editing/wrapping/scroll loops creates tearing and resize races.
- Kakoune JSON-RPC UI (`kakoune.org`, `-ui json`) — `draw` atoms, `menu_show`, `info_show` semantic primitives.
- OpenCode architecture (`github.com/anomalyco/opencode`) — HTTP OpenAPI 3.1 + SSE client/server split across TUI, web, and IDE clients.
