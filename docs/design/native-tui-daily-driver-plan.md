---
title: "Native TUI daily-driver UX, 24-bit typography, and semantic extension protocol — Implementation Plan"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute Tasks n1-n6 in tillr at 2/1 concurrency."
depends-on:
  - ./native-tui-daily-driver.md
tags: [pi, tui, native-tui, rpc, markdown, extensions, plan]
summary: "Build hand-off for docs/design/native-tui-daily-driver.md: vendor Bubble Tea v2 + goldmark/chroma, port pi-native-tui to Proto 3 (tea.Program + O(1) internal/viewport), add calm 24-bit streaming typography & pickers, land the ~130 LOC semantic RPC hook in forks/pi, and migrate footer, pi-subagents, and pi-manage-todo-list."
---

# Implementation Plan: Native TUI Daily Driver & Semantic Extension Protocol

**Settled design:** [native-tui-daily-driver.md](native-tui-daily-driver.md) (`status: accepted`, `stage: DECIDED`).
**Written against commit:** `d2511be61`.

## Precedence (what wins when things disagree)

1. **The design doc wins on behavior.** If this plan implies different behavior, the plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** Follow moved paths or renamed helpers and record the adjustment in your commit/report.
3. **The plan is advice, and is the first thing to be wrong.** Stop and report if a test fails differently than predicted or a file is dirty with unrelated work.

---

## Tasks

### Task n1: Vendor Proto 3 Go dependencies and wire offline `-mod=vendor` builds

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `yolo-packs/pi-native-tui/src/go.mod`, `go.sum`, and `vendor/` include `charm.land/bubbletea/v2`, `charm.land/bubbles/v2`, `charm.land/lipgloss/v2`, `github.com/yuin/goldmark`, and `github.com/alecthomas/chroma/v2`.
  - **c2:** `yolo-packs/pi-native-tui/pack.json` and `package.json` (`build:native-tui`, `test:native-tui`) build and test with `-mod=vendor`; `cd yolo-packs/pi-native-tui/src && CGO_ENABLED=0 GOPROXY=off go build -mod=vendor -trimpath ./cmd/pi-native-tui` and `go test -mod=vendor -race ./cmd/... ./internal/...` exit 0 offline.
- **Changes:**
  - Run `go get` from `GOMODCACHE` + `go mod vendor` under `yolo-packs/pi-native-tui/src/`.
  - Update `yolo-packs/pi-native-tui/pack.json` and root `package.json` `build:native-tui` / `test:native-tui` scripts to pass `-mod=vendor`.
- **Fences:** Only `yolo-packs/pi-native-tui/src/{go.mod,go.sum,vendor/}`, `yolo-packs/pi-native-tui/pack.json`, and `package.json`. Do not alter `app.go` behavior yet.

---

### Task n2: Port `cmd/pi-native-tui` to `bubbletea/v2` + O(1) `internal/viewport` (Proto 3)

- **After:** n1
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `cmd/pi-native-tui` runs inside `tea.Program` (`bubbletea/v2`) paired with our O(1) `internal/viewport` (never `bubbles/v2/viewport`), `bubbles/v2/textarea` soft-wrapping local editor, and `lipgloss/v2` layout, preserving startup `viewport_resize` (`capabilities: { components: true, overlays: true }`), `!followEnd` stationary scroll-up, zero `\x1b[3J`, `sendCh` non-blocking RPC sends, and `PI_NATIVE_TUI_PERF_LOG`.
  - **c2:** `cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./cmd/... ./internal/...` and `node --test tests/perf/native-tui-rpc.test.mjs` (`evaluateFrameBudget().status === "60fps-pass"`, `0` jank, `0` stalls, zero `\x1b[3J`) pass.
- **Changes:**
  - Refactor `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` (`main.go`, `app.go`, `editor.go`, `app_test.go`) onto `tea.Program` + `internal/viewport`, keeping `internal/viewport` and `internal/rpc` cleanly decoupled from `tea.Program` so `internal/grid` stays intact as Proto 1 fallback.
  - Add unit/benchmark tests verifying O(1) memory/time scaling across 100–50k lines and `!followEnd` stability on transient shrink.
- **Fences:** Only `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`. Do not modify `internal/grid/` or `internal/viewport/` breaking invariants.

---

### Task n3: Add calm 24-bit streaming Markdown, backtick-free code blocks, diffs, and tool cards

- **After:** n2
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `yolo-packs/pi-native-tui/src/internal/markdown/` renders GFM via `goldmark` + `chroma/v2` in a calm 24-bit palette: backtick-free shaded code blocks (`#161B22` surface, `#1E2530` header with `▎ <lang>` / `· streaming…`, partial trailing `` ` `` / `` `` `` trimming), box-drawn tables, italic blockquotes, OSC-8 `file://` links, red/green tinted unified diffs (`#12261E` / `#2A1519`), and `▸`/`▾` collapsible tool cards. Mermaid blocks render cleanly as fallback text (deferred post-v1).
  - **c2:** Unit and benchmark tests under `internal/markdown/` pass (`go test -mod=vendor -race ./internal/markdown/...`), and `node --test tests/perf/native-tui-rpc.test.mjs` remains `60fps-pass`.
- **Changes:**
  - Create `yolo-packs/pi-native-tui/src/internal/markdown/` and wire it into `cmd/pi-native-tui` streaming `message_update` and `tool_execution_*` transcript rendering (preserving `viewport.MutationUpdateTail` O(1) updates).
- **Fences:** Only `yolo-packs/pi-native-tui/src/internal/markdown/` and `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`.

---

### Task n4: Add daily-driver pickers (`/model`, `/settings`, `/resume`), autocomplete, and copy-on-select

- **After:** n2
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `pi-native-tui` provides `bubbles/v2/list` fuzzy pickers for `/model`, `/settings`, and `/resume`, `/` and `@` editor autocomplete, scrollbar chrome, OSC-52 copy-on-select, and dark/light palette adaptation via `tea.BackgroundColorMsg`.
  - **c2:** `cd yolo-packs/pi-native-tui/src && go test -mod=vendor -race ./cmd/... ./internal/...` and `node --test tests/perf/native-tui-rpc.test.mjs` (`60fps-pass`) pass.
- **Changes:**
  - Add picker models, `/` + `@` completion, OSC-52 selection copy, and scrollbar chrome in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`.
- **Fences:** Only `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` and `internal/rpc/` (for `get_available_models` / session list helpers if needed).

---

### Task n5: Land minimal ~130 LOC semantic extension RPC hook in `forks/pi`

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `forks/pi` adds `semantic?: boolean` to `uiCapabilities`, `SemanticNode` / `SemanticAction` / `SemanticSurfaceSlot` types and optional `setSemanticSurface?` / `onSemanticAction?` on `ExtensionUIContext` (`core/extensions/types.ts`), `setSemanticSurface` / `semantic_action` in `rpc-types.ts` & `rpc-mode.ts`, and `noOpUIContext` stubs in `runner.ts` — leaving `interactive-mode.ts` untouched and keeping `setFooter`/`setWidget`/`custom_overlay_*` ANSI fallback intact.
  - **c2:** `bash tools/gate/pi-fork-typecheck.sh`, `npm run test:forks`, and `npm run test:extensions` pass with new RPC semantic capability/dispatch tests.
- **Changes:**
  - Update `forks/pi/packages/coding-agent/src/core/extensions/types.ts`, `runner.ts`, `modes/rpc/rpc-types.ts`, `modes/rpc/rpc-mode.ts`, and add RPC unit tests.
- **Fences:** Only `forks/pi/packages/coding-agent/` RPC & extension-UI context files + tests. Keep core diff minimal and upstream-idiomatic (~130 LOC).

---

### Task n6: Render semantic primitives in `pi-native-tui`, migrate 3 extensions, and verify end-to-end

- **After:** n3, n4, n5
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `pi-native-tui` advertises `capabilities: { components: true, overlays: true, semantic: true }`, renders all 8 `SemanticNode` primitives (`metricsBar`, `tree`, `list`, `table`, `diff`, `panel`, `picker`, `actions`) cleanly with `lipgloss/v2` / `bubbles/v2`, and emits `semantic_action` events on user interaction.
  - **c2:** `extensions/footer.ts` (`metricsBar`), `forks/pi-subagents/src/tui/fleet-status.ts` (`tree` + `actions`), and `forks/pi-manage-todo-list/src/ui/todo-widget.ts` (`list`) emit semantic primitives when `ctx.ui.uiCapabilities?.semantic` is true and fall back cleanly to their existing ANSI-line renderers otherwise. All gates (`npm test`, `test:native-tui`, `test:profiler`, `perf:profile`, `tools/gate/pi-fork-typecheck.sh`, `tests/perf/native-tui-rpc.test.mjs` `60fps-pass`) pass, and `docs/design/native-tui-daily-driver.md` is updated to `stage: BUILT`.
- **Changes:**
  - Add `internal/semantic/` + `internal/rpc` semantic types in `yolo-packs/pi-native-tui/src/`.
  - Migrate the 3 extensions with dual semantic/ANSI-fallback tests and update `docs/design/native-tui-daily-driver.md` (`stage: BUILT`).
- **Fences:** Stop and ask before changing default `pi` CLI launch mode away from `InteractiveMode`.
