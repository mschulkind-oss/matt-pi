---
title: "Interactive frame budget — 60/30 FPS SLOs, render attribution, and out-of-process native TUI"
status: accepted
stage: CURRENT
verified: 2026-12-17
verified_commit: 7eb1121bb
covers:
  - extensions/perf-flight-recorder.ts
  - forks/pi/packages/tui/src/tui.ts
  - forks/pi/packages/coding-agent/src/core/extensions/types.ts
  - forks/pi/packages/coding-agent/src/core/extensions/runner.ts
  - forks/pi/packages/coding-agent/src/modes/rpc/
  - forks/pi-subagents/src/shared/extension-context.ts
  - forks/pi-automode/extensions/auto-mode/donor-ui.ts
  - tests/perf/budgets.mjs
  - tests/perf/native-tui-rpc.test.mjs
  - yolo-packs/pi-profiler/src/internal/perf/perf.go
  - yolo-packs/pi-native-tui/
tags: [pi, tui, performance, fps, native-tui, rpc, reference]
summary: "As-built reference for the 60/30 FPS interactive frame-budget SLOs, record-only >4 ms component render attribution, RPC declarative/overlay extension bridge, capability guards, and out-of-process Go pi-native-tui frontend."
vantage:
  status-chip: true
---

# Interactive frame budget — 60/30 FPS SLOs, render attribution, and out-of-process native TUI

**Status:** Verified 2026-12-17 against `7eb1121bb`.

The interactive frame-budget system establishes explicit 60 FPS target and 30 FPS floor latency budgets for Pi's terminal UI, records slow component renders to `perf-flight-recorder` for attribution without throttling widgets, and isolates typing, scrolling, and overlay interaction from Node.js event-loop and V8 GC stalls by running an out-of-process Go frontend (`pi-native-tui`) over Pi's NDJSON RPC. Pure-TypeScript `InteractiveMode` remains intact as the in-process fallback.

| Component | Lives in | Key symbols |
| :--- | :--- | :--- |
| Frame-budget SLOs & JS classifier | [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) | `FRAME_BUDGETS`, `evaluateFrameBudget` |
| Go frame-budget classifier | [`yolo-packs/pi-profiler/src/internal/perf/perf.go`](../../yolo-packs/pi-profiler/src/internal/perf/perf.go) | `EvaluateFrameBudget`, `FrameBudgetInput`, `FrameBudgetVerdict` |
| Slow-render overrun emission | [`forks/pi/packages/tui/src/tui.ts`](../../forks/pi/packages/tui/src/tui.ts) | `Container.recordChildRenderOverrun`, `SLOW_COMPONENT_RENDER_MS` |
| Slow-render aggregation | [`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) | `SLOW_COMPONENT_RENDER_MS`, `MAX_SLOW_COMPONENTS` |
| RPC UI bridge & capabilities | [`forks/pi/packages/coding-agent/src/modes/rpc/`](../../forks/pi/packages/coding-agent/src/modes/rpc/) | `RpcFrontendEvent`, `RpcExtensionUIRequest`, `RpcSessionState` |
| Extension UI capability contract | [`forks/pi/packages/coding-agent/src/core/extensions/`](../../forks/pi/packages/coding-agent/src/core/extensions/) | `ExtensionUIContext.uiCapabilities`, `ExtensionRunner.wrapUIPromptContext` |
| Extension capability guards | [`forks/pi-subagents/src/shared/extension-context.ts`](../../forks/pi-subagents/src/shared/extension-context.ts), [`forks/pi-automode/extensions/auto-mode/donor-ui.ts`](../../forks/pi-automode/extensions/auto-mode/donor-ui.ts) | `canRenderComponents`, `requestDonorApproval` |
| Go cell grid & RLE ANSI diff | [`yolo-packs/pi-native-tui/src/internal/grid/`](../../yolo-packs/pi-native-tui/src/internal/grid/) | `Buffer`, `Cell`, `RenderANSI`, `VisibleWidth` |
| Go scrollback viewport | [`yolo-packs/pi-native-tui/src/internal/viewport/`](../../yolo-packs/pi-native-tui/src/internal/viewport/) | `State`, `Mutation` |
| Go NDJSON RPC client | [`yolo-packs/pi-native-tui/src/internal/rpc/`](../../yolo-packs/pi-native-tui/src/internal/rpc/) | `Client`, `UICapabilities`, `UIRequest`, `Event` |
| Go interactive TUI shell | [`yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/) | `App`, `AppConfig`, `Editor` |
| Stall-isolation verification suite | [`tests/perf/native-tui-rpc.test.mjs`](../../tests/perf/native-tui-rpc.test.mjs) | `evaluateFrameBudget` over `PI_NATIVE_TUI_PERF_LOG` |

**Reads with:** [the native TUI daily-driver reference](native-tui-daily-driver/README.md), [the self-profiling harness reference](self-profiling-harness.md), [the scroll-stability reference](scroll-stability.md), and [native TUI architecture research](../research/native-tui-architecture.md).

---

## Terms

- **Frame budget** — the maximum end-to-end render latency allowed at p95 and p99 percentiles for interactive typing, scrolling, and overlay updates, paired with zero tolerance for jank windows or event-loop stalls.
- **Jank window** — a single frame or main-thread pause long enough to produce visible stutter during typing or scrolling (roughly three 60 Hz frame periods). Not an intermittent GC minor collection below that threshold.
- **Event-loop stall** — a main-thread freeze long enough to make the UI feel wedged (roughly a tenth of a second or longer).
- **Slow-render attribution** — recording which top-level component exceeded the single-render budget so `/stalls` and `pi-profiler` name the offending widget instead of reporting an unknown cause. Purely observational; never throttles or hides the component.
- **UI capability handshake** — the startup `viewport_resize` message sent by an RPC frontend declaring whether it hosts declarative components (`setFooter`, `setHeader`, `setWidget`) and remote overlays (`ctx.ui.custom`), distinguishing capable interactive frontends from bare headless RPC consumers.
- **Remote overlay** *(coined here)* — a modal UI component whose logic runs inside a Node.js extension via `ctx.ui.custom()` while its rendered lines, focus capture, and keyboard input are proxied over NDJSON RPC to an out-of-process frontend.

## Invariants and one-writer rules

1. **Structural UI isolation.** The Go `pi-native-tui` process owns the terminal event loop, local line editor, scrollback viewport, and cell-grid ANSI diffing independently of Node.js agent work and V8 garbage collection.
2. **Fail-closed budget classification.** Both `evaluateFrameBudget` and `EvaluateFrameBudget` return `incomplete` (never a pass) when frame timings are empty, missing, or non-finite.
3. **Record-only slow-render attribution.** Exceeding the single-component render budget records an overrun event for diagnostics only; `TUI` and `perf-flight-recorder` never automatically throttle, skip, or alter widget rendering.
4. **Live capability descriptors.** `ExtensionRunner.wrapUIPromptContext` preserves property descriptors (including `get uiCapabilities()`) rather than eagerly copying properties, so extensions see updated capabilities as soon as `viewport_resize` arrives.
5. **Pure-TS fallback preserved.** In-process `InteractiveMode` remains intact for callers that do not launch `pi-native-tui`.

| State | Single writer | Invariant |
| :--- | :--- | :--- |
| Terminal output (`stdout` ANSI bytes) | Go `App` render loop (`pi-native-tui`) | Only the Go frontend writes ANSI cell diffs to the TTY; Node.js RPC writes exclusively NDJSON lines to its pipe via `takeOverStdout()` / `writeRawStdout`. |
| Session & extension state | Node.js Pi RPC process (`rpc-mode.ts`) | All LLM turns, tool execution, `FooterDataProvider`, and extension `custom()` state live in Node.js; the Go frontend caches display state and editor text snapshots. |
| Frame-budget verdict | `evaluateFrameBudget` / `EvaluateFrameBudget` | Shared threshold contract across `tests/perf/budgets.mjs` and `yolo-packs/pi-profiler/src/internal/perf/perf.go`. |
| Per-component overrun telemetry | `Container.recordChildRenderOverrun` -> `perf-flight-recorder.ts` | Emits `component_render_overrun` only when elapsed render time exceeds the slow-component threshold; bounded per-minute map; zero writes on fast frames. |

## How it works

### Frame-budget SLOs and verdict classification

Interactive responsiveness is evaluated against two tiers: a **60 FPS class target** (sub-frame p95, two-frame p99) and a **30 FPS hard floor** (two-frame p95, three-frame p99), both requiring zero jank windows and zero event-loop stalls. Exact threshold values are quarantined in [Current values](#current-values).

`evaluateFrameBudget` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) and `EvaluateFrameBudget` in [`yolo-packs/pi-profiler/src/internal/perf/perf.go`](../../yolo-packs/pi-profiler/src/internal/perf/perf.go) compute p95/p99 percentiles and combine frame-level jank/stall counts with any recorder-reported jank or stall counts. They classify a run as:

- `60fps-pass` (`pass_60fps` in Go) when p95, p99, optional max component render time, jank count, and stall count all satisfy the 60 FPS target.
- `30fps-floor` (`pass_30fps` in Go) when the 60 FPS target is missed but all metrics remain within the 30 FPS hard floor with zero jank and zero stalls.
- `fail` when any 30 FPS floor limit, jank limit, or stall limit is exceeded.
- `incomplete` when no timings are present or any sample is invalid.

### Record-only slow-render attribution

During `TUI` container updates in [`forks/pi/packages/tui/src/tui.ts`](../../forks/pi/packages/tui/src/tui.ts), `Container.recordChildRenderOverrun()` measures each top-level child render with `performance.now()`. When a child's render exceeds `SLOW_COMPONENT_RENDER_MS`, it emits a `component_render_overrun` event with the component label to the active `TuiResponsivenessObservation`.

[`extensions/perf-flight-recorder.ts`](../../extensions/perf-flight-recorder.ts) subscribes to these events and aggregates per-component counts, max duration, and total duration per minute (capped at `MAX_SLOW_COMPONENTS` distinct entries) for `/stalls` and `pi-profiler` reporting.

> [!WARNING]
> Do not add automatic widget throttling or frame-skipping when a component exceeds `SLOW_COMPONENT_RENDER_MS`. Slow-render attribution is strictly record-only ([OQ-FB2](#why-its-this-way)).

### RPC declarative widget and remote-overlay bridge

[`forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts) bridges Pi's extension UI API over NDJSON RPC using [`rpc-types.ts`](../../forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts) and [`ExtensionUIContext.uiCapabilities`](../../forks/pi/packages/coding-agent/src/core/extensions/types.ts):

1. **Capability handshake:** On startup (and on `SIGWINCH`), the native frontend sends a `viewport_resize` `RpcFrontendEvent` carrying `columns`, `rows`, and `capabilities: { components, overlays, semantic }` (see [the native TUI semantic protocol reference](native-tui-daily-driver/semantic-protocol.md) for the semantic surface protocol). `createExtensionUIContext()` initializes `uiCapabilities` to `{ components: false, overlays: false }` via a live getter and updates it when `viewport_resize` arrives. `get_state` (`RpcSessionState`) also exposes `uiCapabilities`.
2. **Deferred startup registration:** Extensions may register `setFooter(factory)` or `setWidget(key, factory)` during `session_start` before the first `viewport_resize` arrives. `rpc-mode.ts` retains those factories against a lightweight virtual `TUI` shim and `FooterDataProvider`, then renders and emits initial `setFooter`, `setHeader`, `setWidget`, and `setWorkingState` `extension_ui_request` frames once `components: true` is active.
3. **Coalesced frame diffs:** Calls to `tui.requestRender()` coalesce into a microtask flush that diffs rendered line arrays and emits `extension_ui_request` frames only when lines change.
4. **Remote overlays:** When `overlays` is `true`, `ctx.ui.custom(factory, options)` mounts the component in Node.js, emits `custom_overlay_open` with initial lines and `overlayOptions`, forwards inbound `overlay_input` events to `component.handleInput(data)`, emits `custom_overlay_update` on `requestRender()`, and resolves the promise while emitting `custom_overlay_close` when `done(result)` runs. When `overlays` is `false`, `custom()` returns `undefined`.
5. **Synchronous editor text:** Extensions read `ctx.ui.getEditorText()` synchronously; the frontend pushes `editor_state` frames so `rpc-mode.ts` serves the cached text without a blocking RPC round-trip.

> [!WARNING]
> `runRpcMode()` calls `takeOverStdout()` to own NDJSON framing. Never write logs or raw ANSI sequences to `process.stdout` in RPC mode; route diagnostics to `stderr`.

### Extension capability guards

Extensions that previously gated UI on `ctx.mode === "tui"` now also check `ctx.ui.uiCapabilities`:

- `canRenderComponents(ctx)` in [`forks/pi-subagents/src/shared/extension-context.ts`](../../forks/pi-subagents/src/shared/extension-context.ts) returns `true` when `ctx.mode === "tui"`, `ctx.ui.uiCapabilities.components` is `true`, or `PI_SUBAGENTS_COMPONENT_UI === "1"`.
- `requestDonorApproval()` in [`forks/pi-automode/extensions/auto-mode/donor-ui.ts`](../../forks/pi-automode/extensions/auto-mode/donor-ui.ts) permits remote donor approval overlays when `ctx.mode === "tui"` or `ctx.ui.uiCapabilities.overlays` is `true` (and denies when `ctx.hasUI` is `false` or both guards are `false`).

### Go `pi-native-tui` architecture

[`yolo-packs/pi-native-tui/`](../../yolo-packs/pi-native-tui/) builds a zero-CGO Go binary (`pi-native-tui-go`, configured in `yolo-packs/pi-native-tui/pack.json` and `package.json` via `npm run build:native-tui`) organized across six packages (detailed further in [the native TUI daily-driver reference](native-tui-daily-driver/README.md)):

- **`internal/grid`** — pure double-buffered `Buffer` of `Cell` values, ANSI SGR parsing, `VisibleWidth` / `GraphemeWidth` calculation, and `RenderANSI(prev, next)` run-length-encoded cell diffing wrapped in synchronized output (`\x1b[?2026h`…`\x1b[?2026l`), kept intact as the Proto 1 fallback.
- **`internal/viewport`** — pure scrollback `State` applying `Mutation` values (`MutationAppendLines`, `MutationUpdateTail`, `MutationSetLines`, `MutationSetChromeHeight`, `MutationResize`). Preserves the scrolled-up anchor while `!followEnd`, never re-arms `followEnd` on transient content shrinks, and never emits `\x1b[3J`.
- **`internal/markdown`** — streaming 24-bit GFM, syntax-highlighted code blocks, unified diffs, and collapsible tool cards.
- **`internal/semantic`** — renders the 8 composable `SemanticNode` primitives and tracks interactive hit targets.
- **`internal/rpc`** — `Client` managing the Pi `--mode rpc` subprocess over NDJSON with a large line buffer, request/response correlation, `SendViewportResize`, and a non-blocking event channel so backend pauses never stall UI reads.
- **`cmd/pi-native-tui`** — `App` running inside `tea.Program` (`bubbletea/v2`), local multi-line `Editor`, declarative header/footer/widget composition, remote overlay and dialog stack, `SIGWINCH` resize handling, clean terminal restore on exit/SIGTERM, and optional JSONL per-frame timing export when `PI_NATIVE_TUI_PERF_LOG` is set.

## Edge cases and failure modes

- **Bare headless RPC (no `uiCapabilities`):** `uiCapabilities` stays `{ components: false, overlays: false }`; `ctx.ui.custom()` returns `undefined` and capability-guarded extensions remain disabled without errors.
- **Malformed or unknown overlay IDs:** `rpc-mode.ts` ignores `overlay_input` frames targeting closed or unknown overlay IDs without crashing.
- **Outbound RPC queue saturation:** `App` drops non-critical outbound updates if `sendCh` is saturated so a stalled backend cannot block the 60 Hz UI render loop.
- **Degenerate `0×0` or resize dimensions:** `internal/grid` and `internal/viewport` handle zero-sized terminals and mid-session resizes cleanly without panics or `\x1b[3J` emission.
- **Missing or invalid frame timings:** `evaluateFrameBudget` and `EvaluateFrameBudget` fail closed with `incomplete`.

## What this does not cover

- Rewriting Pi's agent loop, tool execution, or LLM providers in Go or Rust.
- Replacing `InteractiveMode` as the default `pi` CLI launch path (pure-TS `InteractiveMode` remains the default in-process fallback).
- Chasing 120+ FPS on terminal emulators capped at 60 Hz.
- An interim Rust `napi-rs` paint backend inside `pi-tui` (superseded by `pi-native-tui` because `rustc`/`cargo` are absent in `yolo-jail` and N-API paint acceleration alone does not isolate main-thread extension or V8 GC stalls).

## Verification and measured results

The implementation is verified at `7eb1121bb` by:

- **End-to-end stall-isolation test ([`tests/perf/native-tui-rpc.test.mjs`](../../tests/perf/native-tui-rpc.test.mjs)):** Spawns `pi-native-tui-go` against a deterministic Node Pi RPC backend with shipped extensions while injecting `4 × 250 ms` synchronous `Atomics.wait` freezes on the Node thread during 60 Hz keystrokes, scrolled-up `!followEnd` reading, 20-subagent widget updates, and a remote overlay open/close cycle. Across 3/3 consecutive runs, `evaluateFrameBudget()` on `PI_NATIVE_TUI_PERF_LOG` returned `status: "60fps-pass"` (`15–16` frames rendered, `p95Ms` and `p99Ms` of `0.22–1.47 ms`, `jankCount = 0`, `stallCount = 0`), zero `\x1b[3J` sequences, zero scroll drift, and zero V8 GC pauses on the UI process.
- **RPC bridge & descriptor preservation tests ([`forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`](../../forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts)):** Covers the `viewport_resize` `uiCapabilities` handshake, `ExtensionRunner.wrapUIPromptContext` live getter preservation, `setFooter`, `setWidget(factory)`, `custom()` remote overlay lifecycle, and `editor_state`.
- **Extension capability guard tests:** [`forks/pi-subagents/test/unit/extension-context.test.ts`](../../forks/pi-subagents/test/unit/extension-context.test.ts) and [`forks/pi-automode/tests/donor-ui-rpc.test.ts`](../../forks/pi-automode/tests/donor-ui-rpc.test.ts).
- **Go unit & timing suites:** `npm run test:native-tui` (`go test -race ./...` across `internal/grid`, `internal/viewport`, `internal/rpc`, and `cmd/pi-native-tui`, including `TestRenderANSI120x40Under1ms`).

## Why it's this way

| ID | Ruling |
| :--- | :--- |
| OQ-FB1 | Target 60 FPS (`<= 16.6 ms` p95) with a 30 FPS hard floor (`<= 33.3 ms` p99) and `0` jank `>= 50 ms`. |
| OQ-FB2 | Record `> 4 ms` component render overruns to `perf-flight-recorder` only for `/stalls` and `pi-profiler` attribution; never automatically throttle slow widgets. |
| OQ-FB3 | Isolate the interactive UI in an out-of-process native TUI frontend (`pi-native-tui`) over Pi's NDJSON RPC + declarative/overlay extension protocol rather than micro-optimizing JS on the shared Node.js/V8 thread alone. |

## Current values

Verified at `7eb1121bb`. The prose above explains what each of these is for; this table is the only place the numbers themselves are stated.

| Value | Setting | Defined in |
| :--- | :--- | :--- |
| 60 FPS frame target (p95 / p99) | `<= 16.6 ms` / `<= 33.3 ms` | `FRAME_BUDGETS` in `tests/perf/budgets.mjs`, `FrameBudget60FPS*` in `yolo-packs/pi-profiler/src/internal/perf/perf.go` |
| 30 FPS floor (p95 / p99) | `<= 33.3 ms` / `<= 50.0 ms` | `FRAME_BUDGETS` in `tests/perf/budgets.mjs`, `FrameBudget30FPS*` in `yolo-packs/pi-profiler/src/internal/perf/perf.go` |
| Single-component render budget (60 / 30 FPS) | `<= 4.0 ms` / `<= 8.0 ms` | `FRAME_BUDGETS` in `tests/perf/budgets.mjs` |
| Slow-render attribution threshold | `4 ms` (`> 4`) | `SLOW_COMPONENT_RENDER_MS` in `forks/pi/packages/tui/src/tui.ts` and `extensions/perf-flight-recorder.ts` |
| Distinct slow components tracked per minute | `32` | `MAX_SLOW_COMPONENTS` in `extensions/perf-flight-recorder.ts` |
| Jank window threshold | `>= 50.0 ms` (max `0`) | `FRAME_BUDGETS.jankThresholdMs` in `tests/perf/budgets.mjs`, `FrameBudgetJankMs` in `perf.go` |
| Event-loop stall threshold | `>= 150.0 ms` (max `0`) | `FRAME_BUDGETS.stallThresholdMs` in `tests/perf/budgets.mjs`, `FrameBudgetStallMs` in `perf.go` |
| Native TUI per-frame perf log env var | `PI_NATIVE_TUI_PERF_LOG` | `AppConfig.PerfLogPath` in `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go` |
