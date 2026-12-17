---
title: "Interactive frame-budget implementation plan"
date: 2026-12-17
status: accepted
stage: DECIDED
planning-actions: none
next: "Execute Task s6 (preserve live uiCapabilities getter in ExtensionRunner.wrapUIPromptContext), then Task s5 (verify 60 FPS stall isolation and mark design BUILT)."
depends-on:
  - ./interactive-frame-budget.md
  - ../reference/self-profiling-harness.md
---

# Interactive frame-budget implementation plan

**Status:** 2026-12-17. Completed against the tree, updated against `4651ba39d` (originally written against `ce1778432`). Layers 1–2 (`6693001e7`, `0555dd8da`) and Layer 4 Tasks `s1`–`s4` (RPC declarative/overlay bridge `bc8f30acc`, extension capability guards `34e0ce3e9`, Go cell-buffer/viewport/RPC client `5314df374`, and interactive shell/pack build `f75a823c7`) have landed; Task `s6` (`ExtensionRunner.wrapUIPromptContext` live `uiCapabilities` getter preservation) and Task `s5` (end-to-end 60 FPS stall-isolation verification and `BUILT` stamp) remain.

**Design:** [`interactive-frame-budget.md`](./interactive-frame-budget.md).

**Precedence:**
1. **The design doc wins on behavior.** If this plan implies different behavior, the plan is wrong.
2. **The tree wins on fact — cosmetic drift only.** Follow moved lines or renamed helpers with the same role and note it in the commit/report.
3. **This plan is advice, and is the first thing to be wrong.** Never twist code to match an overtaken line.

**Stop and report; do not commit** if: a predicted red test passes on unmodified base; a named file is dirty with unrelated work; a named symbol is gone; a fix requires files outside the task's fence; or an out-of-scope gate fails.

## Map

| Path | Change |
| :--- | :--- |
| `forks/pi/packages/coding-agent/src/core/extensions/types.ts` | Add optional `readonly uiCapabilities?: { readonly components: boolean; readonly overlays: boolean }` to `ExtensionUIContext` |
| `forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts` | Add declarative UI (`setFooter`, `setHeader`, `setWorkingState`, `custom_overlay_*`), `uiCapabilities` on `RpcSessionState`, and inbound frontend events (`viewport_resize`, `editor_state`, `overlay_input`, `terminal_input`) |
| `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts` | Wire headless virtual component host + `FooterDataProvider` for `setFooter`, `setHeader`, `setWidget(factory)`, `custom()`, `onTerminalInput()`, `setWorking*`, `getEditorText()`, and `uiCapabilities` handshake |
| `forks/pi/packages/coding-agent/src/core/extensions/runner.ts` | Preserve property descriptors in `wrapUIPromptContext(ui)` so `get uiCapabilities()` stays live after `viewport_resize` (Task `s6`) |
| `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` | new — `node:test` protocol tests for declarative footer/widget/overlay RPC bridge and `uiCapabilities` |
| `tools/run-fork-units.mjs` | Register `pi/packages/coding-agent-rpc` (`test/rpc-ui-bridge.test.ts`, Task `s1`) and add `test/unit/extension-context.test.ts` to `subagentsFastUnitTests` (Task `s2`) |
| `forks/pi-subagents/src/shared/extension-context.ts` | Allow `canRenderComponents(ctx)` when `ctx.ui?.uiCapabilities?.components` is `true` |
| `forks/pi-subagents/test/unit/extension-context.test.ts` | Add unit assertions for `ctx.ui.uiCapabilities.components` under `ctx.mode === "rpc"` |
| `forks/pi-automode/extensions/auto-mode/donor-ui.ts` | Allow `requestDonorApproval()` when `ctx.mode === "tui" || Boolean(ctx.ui?.uiCapabilities?.overlays)` |
| `forks/pi-automode/tests/donor-ui-rpc.test.ts` | new — standalone `node:test` verifying `donor-ui.ts` RPC overlay capability gating without `unbash` |
| `yolo-packs/pi-native-tui/src/go.mod` | new — Go 1.26 module `github.com/mschulkind-oss/pi-native-tui` |
| `yolo-packs/pi-native-tui/src/internal/grid/` | new — pure double-buffered cell grid, grapheme width, RLE ANSI diff with `\x1b[?2026h`/`\x1b[?2026l` |
| `yolo-packs/pi-native-tui/src/internal/viewport/` | new — pure scrollback viewport enforcing stationary `!followEnd` scroll anchor and zero `\x1b[3J` |
| `yolo-packs/pi-native-tui/src/internal/rpc/` | new — NDJSON subprocess client for Pi `--mode rpc` and declarative/overlay extension UI |
| `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/` | new — raw-mode TTY event loop, local line editor, footer/widget/overlay composition, `SIGWINCH` handling |
| `yolo-packs/pi-native-tui/pack.json` | new — pack manifest mirroring `yolo-packs/pi-profiler/pack.json` |
| `package.json` | Add `build:native-tui` (`-o ./pi-native-tui-go ./cmd/pi-native-tui`) and `test:native-tui` scripts |
| `tools/gate/checks/native-tui-go-tests.json` | new — scoped fast gate check for `npm run test:native-tui` |
| `tests/perf/native-tui-rpc.test.mjs` | new — end-to-end 60 FPS frame-budget and stall-isolation verification under `4×250 ms` Node freezes |
| `docs/design/interactive-frame-budget.md` | Update to `stage: BUILT` with `MEASURED:` clause after Task `s5` passes |

## Reuse

- `FooterDataProvider` in [`forks/pi/packages/coding-agent/src/core/footer-data-provider.ts`](../../forks/pi/packages/coding-agent/src/core/footer-data-provider.ts) — already standalone (no `TuiAltScreen` dependency); reuse directly inside `rpc-mode.ts` to feed `extensions/footer.ts` (`setFooter`).
- `attachJsonlLineReader` and `serializeJsonLine` in `forks/pi/packages/coding-agent/src/modes/rpc/jsonl.ts` and `writeRawStdout` / `waitForRawStdoutBackpressure` in `forks/pi/packages/coding-agent/src/core/output-guard.ts` — reuse for all new RPC frames; never write to `process.stdout` directly.
- `evaluateFrameBudget` and `FRAME_BUDGETS` in [`tests/perf/budgets.mjs`](../../tests/perf/budgets.mjs) and `EvaluateFrameBudget` in [`yolo-packs/pi-profiler/src/internal/perf/perf.go`](../../yolo-packs/pi-profiler/src/internal/perf/perf.go) — reuse as the single frame-budget verdict classifier.
- Go pack layout and build recipe: mirror [`yolo-packs/pi-profiler/pack.json`](../../yolo-packs/pi-profiler/pack.json) (`CGO_ENABLED=0 go build -trimpath ...`) and [`yolo-packs/pi-profiler/src/go.mod`](../../yolo-packs/pi-profiler/src/go.mod).
- `HeadlessTerminal` and `createFakeStreamingProvider` in [`tests/perf/headless-driver.mjs`](../../tests/perf/headless-driver.mjs) — reuse for deterministic offline RPC backend tests.

## Cross-task capability contract (binding across Tasks `s1`–`s4`)

- **Wire handshake (`s3`/`s4` → `s1`):** On startup (before the first prompt) and on `SIGWINCH`, the native TUI frontend sends `{ "type": "viewport_resize", "columns": <int>, "rows": <int>, "capabilities": { "components": true, "overlays": true } }` (`capabilities` is required on startup and optional on later resizes; omitted keys retain their previous boolean values).
- **In-process capability surface (`s1` → `s2`):** `ExtensionUIContext` exposes `readonly uiCapabilities?: { readonly components: boolean; readonly overlays: boolean }`. In `rpc-mode.ts`, `createExtensionUIContext()` implements this as a live getter initialized to `{ components: false, overlays: false }` (bare headless RPC) and updated when `viewport_resize.capabilities` arrives. `get_state` (`RpcSessionState`) also returns `uiCapabilities` for deterministic inspection.
- **Startup registration timing:** Extensions may call `setFooter(factory)` or `setWidget(key, factory)` during `session_start` before the first stdin frame is read. `rpc-mode.ts` stores those factories and performs an initial render + emit as soon as `viewport_resize` sets `components: true`. `custom(factory, options)` returns `undefined` when `overlays` is `false` and opens a remote overlay when `overlays` is `true`.

## Traps

- **No `rustc`/`cargo` in `yolo-jail` (Constraint):** `go1.27.4` (`CGO_ENABLED=0`) is installed; `rustc` and `cargo` are absent. Build the native TUI in Go (explicitly allowed by [Layer 4](interactive-frame-budget.md#layer-4--out-of-process-native-tui-frontend-over-pi-rpc) and validated at `0.27 ms` p95 in Spike 3 of [native TUI research](../research/native-tui-architecture.md#4-measured-parallel-spike-results-2026-12-16)). Do not attempt a Rust `napi-rs` or `Ratatui` build here.
- **Extensions hardcode `ctx.mode === "tui"` (Constraint):** `forks/pi-subagents/src/shared/extension-context.ts:21` (`canRenderComponents`) and `forks/pi-automode/extensions/auto-mode/donor-ui.ts:159` skip component/overlay UI when `ctx.mode === "rpc"`. Wiring `rpc-mode.ts` alone leaves both extensions silent unless Task `s2` updates those guards.
- **Fork test runners under Node 24 (Constraint):** `npm run test:fork-units` only runs suites explicitly listed in `tools/run-fork-units.mjs` (`pi-automode/unit` is skipped without `unbash`; `pi-subagents/unit` uses the hardcoded `subagentsFastUnitTests` allowlist without `oxlint`; existing `forks/pi/packages/coding-agent/test/rpc*.test.ts` use `vitest`, not `node:test`). New Node 24 fork unit tests must use `node:test`, run with `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test ...`, and be wired into `tools/run-fork-units.mjs` where noted.
- **Raw stdout owns the RPC stream (Constraint):** `runRpcMode()` calls `takeOverStdout()` (`rpc-mode.ts:57`). Any stray `console.log` or raw ANSI write corrupts NDJSON framing; all diagnostics go to stderr via `writeDiagnosticsToStderr`.
- **`rpc-mode.ts` currently ignores `setWidget` factories and stubs `setFooter`/`custom` (Constraint):** Lines `205–241` of `rpc-mode.ts` drop component factories and return `undefined` from `custom()`. Factory components expect a minimal `TUI`-shaped object (`requestRender()`, `terminal.columns`, `terminal.rows`); coalesce `requestRender()` into a single microtask/frame snapshot push per dirty key so extensions cannot flood stdout.
- **`getEditorText()` is synchronous (Constraint):** Extensions (`pi-subagents/src/tui/fleet-status.ts:1292`, `pi-background-tasks/index.ts:997`) call `ctx.ui.getEditorText()` synchronously to gate shortcuts. Cache the latest editor text pushed by the native frontend (`editor_state` event) inside `rpc-mode.ts` rather than blocking on a round-trip.
- **TUI responsiveness observer cap:** `subscribeTuiResponsiveness` in `forks/pi/packages/tui/src/responsiveness.ts:68` throws past 4 observers per scope; do not attach extra global observers in tests without calling the returned unsubscribe function.
- **`ExtensionRunner.wrapUIPromptContext` freezes getters if spread:** `forks/pi/packages/coding-agent/src/core/extensions/runner.ts:632-642` uses `{ ...ui, ... }`, which eagerly evaluates `get uiCapabilities()` from `rpc-mode.ts:424-426` during `setUIContext()` before `viewport_resize` arrives on stdin. Task `s6` fixes this in `forks/pi` by preserving property descriptors.

## Tasks

### Task s1: Extend Pi RPC protocol with declarative footer, widget-factory, and remote-overlay bridge

- **After:** none
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `rpc-mode.ts` hosts `setFooter`, `setHeader`, `setWidget(factory)`, `custom()`, `onTerminalInput()`, `setWorking*`, cached `getEditorText()`, and the `viewport_resize` `uiCapabilities` handshake over NDJSON RPC.
  - **c2:** `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`, `npm run test:fork-units -- --fork pi`, `npm run test:tools`, and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled:** Adopt a declarative widget + remote-overlay extension protocol over Pi's NDJSON RPC so `footer`, `pi-subagents`, `pi-background-tasks`, and `ctx.ui.custom()` work out-of-process without breaking TypeScript extensions (do not re-open; [OQ-FB3](interactive-frame-budget.md#decision-ledger)). Never throttle slow components automatically; `>4 ms` attribution stays record-only (do not re-open; [OQ-FB2](interactive-frame-budget.md#decision-ledger)).
- **Preconditions:** `git status --short` is clean; `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `rpc-types.ts`, `forks/pi/packages/coding-agent/src/core/extensions/types.ts`, and `tools/run-fork-units.mjs` exist unmodified at base. Stop and report if any precondition fails.
- **Tests first:** Create `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` (using `node:test` and `node:assert/strict`) testing:
  1. Initial `ctx.ui.uiCapabilities` is `{ components: false, overlays: false }`; sending `viewport_resize` with `capabilities: { components: true, overlays: true }` flips `ctx.ui.uiCapabilities` and `get_state` `uiCapabilities` to `{ components: true, overlays: true }` and triggers initial emit for factories registered before the handshake.
  2. `setFooter(factory)` emits `extension_ui_request` with `method: "setFooter"` and rendered `lines: string[]` at the active `viewport_resize` width, and re-emits when `tui.requestRender()` or `viewport_resize` fires.
  3. `setWidget(key, factory, { placement })` emits `method: "setWidget"` with rendered `widgetLines` and disposes the prior factory on overwrite or `undefined`.
  4. `custom(factory, { overlay })` returns `undefined` when `overlays: false`; when `overlays: true`, emits `method: "custom_overlay_open"` with initial `lines`, forwards `overlay_input` (`data`) into `component.handleInput(data)`, re-emits `custom_overlay_update` on `requestRender()`, and resolves the promise + emits `custom_overlay_close` when `done(result)` is called.
  5. `editor_state` stdin frame updates `ctx.ui.getEditorText()` synchronously; `viewport_resize` updates virtual width/height; malformed or unknown overlay IDs are ignored safely without crashing.
  - Red command: `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` — must fail on unmodified base because `setFooter`/`setWidget(factory)`/`custom()` are no-ops and `uiCapabilities` is absent.
- **Change:**
  - `forks/pi/packages/coding-agent/src/core/extensions/types.ts`: add `readonly uiCapabilities?: { readonly components: boolean; readonly overlays: boolean }` to `ExtensionUIContext`.
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-types.ts`: extend `RpcSessionState` with `uiCapabilities: { components: boolean; overlays: boolean }`; extend `RpcExtensionUIRequest` with `setFooter` (`lines: string[] | undefined`), `setHeader` (`lines: string[] | undefined`), `setWorkingState` (`visible: boolean`, `message?: string`), `custom_overlay_open` / `custom_overlay_update` / `custom_overlay_close` (`id`, `lines`, `overlayOptions?`, `blocked?`); add inbound frontend event union `RpcFrontendEvent` (`viewport_resize` with optional `capabilities?: { components?: boolean; overlays?: boolean }`, `editor_state`, `overlay_input`, `terminal_input`).
  - `forks/pi/packages/coding-agent/src/modes/rpc/rpc-mode.ts`: add a pure frame-diff/coalescing helper (only emit when rendered `lines` change) plus a lightweight virtual `TUI` shim (`terminal: { columns, rows }`, coalesced `requestRender()`) and `FooterDataProvider` instance owned by `runRpcMode()`; expose live `get uiCapabilities()` on `createExtensionUIContext()` and `uiCapabilities` on `get_state`; handle `RpcFrontendEvent` in `handleInputLine()` before command dispatch; dispose all factories and `FooterDataProvider` in `shutdown()` and `rebindSession()`.
  - `tools/run-fork-units.mjs`: register suite `pi/packages/coding-agent-rpc` (cwd `forks/pi/packages/coding-agent`, args `["--experimental-strip-types", "--test", "--test-reporter=dot", "test/rpc-ui-bridge.test.ts"]`).
- **Gates:**
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`
  - `npm run test:fork-units -- --fork pi`
  - `npm run test:tools`
- **Fences:** Only `forks/pi/packages/coding-agent/src/core/extensions/types.ts`, `forks/pi/packages/coding-agent/src/modes/rpc/`, `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`, and `tools/run-fork-units.mjs`. Do not edit `forks/pi/packages/tui/` or any `extensions/` file (tier-3 rule).
- **Commit message:** `feat(rpc): add declarative footer, widget-factory, and remote-overlay bridge`
- **Report:** Red test command output, green gate outputs, and any symbol drift in `rpc-mode.ts`.

### Task s2: Enable shipped extensions for RPC component and overlay hosts

- **After:** s1
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `pi-subagents` (`canRenderComponents`) and `pi-automode` (`requestDonorApproval`) honor `ctx.ui.uiCapabilities` under `ctx.mode === "rpc"` while remaining disabled on bare headless RPC.
  - **c2:** Both new/updated unit tests, `npm run test:extensions`, `npm run test:fork-units -- --fork pi-subagents`, and `npm run test:tools` pass.
- **Settled:** Existing TypeScript extensions must work over the RPC bridge without breaking in-process `InteractiveMode` fallback (do not re-open; [§1 Non-goals](interactive-frame-budget.md#1-goals-and-non-goals)).
- **Preconditions:** Task `s1` is landed; `forks/pi-subagents/src/shared/extension-context.ts:21`, `forks/pi-subagents/test/unit/extension-context.test.ts`, and `forks/pi-automode/extensions/auto-mode/donor-ui.ts:159` match expected guards.
- **Tests first:**
  - Extend `forks/pi-subagents/test/unit/extension-context.test.ts` with assertions that `canRenderComponents({ mode: "rpc", ui: { custom, uiCapabilities: { components: true, overlays: true } } })` returns `true` and `canRenderComponents({ mode: "rpc", ui: { custom, uiCapabilities: { components: false, overlays: false } } })` returns `false` (without `PI_SUBAGENTS_COMPONENT_UI`).
  - Create `forks/pi-automode/tests/donor-ui-rpc.test.ts` (using `node:test` + `node:assert/strict`, importing `requestDonorApproval` directly from `../extensions/auto-mode/donor-ui.ts` — do not import `tests/fixtures/donor-ui.mjs`, which requires local `node_modules`) verifying `requestDonorApproval` denies when `ctx.mode === "rpc"` has `uiCapabilities.overlays === false` (or absent) or `ctx.hasUI === false`, and proceeds past the mode guard to invoke `ctx.ui.custom` / donor loading when `ctx.mode === "rpc"`, `ctx.hasUI === true`, and `ctx.ui.uiCapabilities.overlays === true`.
  - Red commands (both must fail on unmodified base):
    - `(cd forks/pi-subagents && NODE_OPTIONS="--import ../../tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/extension-context.test.ts)`
    - `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi-automode/tests/donor-ui-rpc.test.ts`
- **Change:**
  - `forks/pi-subagents/src/shared/extension-context.ts`: extend `canRenderComponents(ctx)` to return `ctx.mode === "tui" || Boolean((ctx.ui as { uiCapabilities?: { components?: boolean } } | undefined)?.uiCapabilities?.components) || process.env.PI_SUBAGENTS_COMPONENT_UI === "1"`.
  - `forks/pi-automode/extensions/auto-mode/donor-ui.ts`: replace `ctx.mode !== "tui"` at line `159` with `!(ctx.mode === "tui" || Boolean((ctx.ui as { uiCapabilities?: { overlays?: boolean } } | undefined)?.uiCapabilities?.overlays))`.
  - `tools/run-fork-units.mjs`: add `"test/unit/extension-context.test.ts"` to `subagentsFastUnitTests` so `npm run test:fork-units` always executes it.
- **Gates:**
  - `(cd forks/pi-subagents && NODE_OPTIONS="--import ../../tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs --test test/unit/extension-context.test.ts)`
  - `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi-automode/tests/donor-ui-rpc.test.ts`
  - `npm run test:extensions`
  - `npm run test:fork-units -- --fork pi-subagents`
  - `npm run test:tools`
- **Fences:** Only `forks/pi-subagents/src/shared/extension-context.ts`, `forks/pi-subagents/test/unit/extension-context.test.ts`, `forks/pi-automode/extensions/auto-mode/donor-ui.ts`, `forks/pi-automode/tests/donor-ui-rpc.test.ts`, and `tools/run-fork-units.mjs`. Do not edit `forks/pi/` (tier-3 rule).
- **Commit message:** `feat(extensions): enable component and overlay UI on capable RPC hosts`
- **Report:** Both red test outputs and all green gate outputs.

### Task s3: Build Go native TUI cell-buffer engine, scrollback viewport, and NDJSON RPC client

- **After:** s1
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** Pure Go packages `internal/grid`, `internal/viewport`, and `internal/rpc` implement sub-millisecond RLE cell diffing (`\x1b[?2026h`/`\x1b[?2026l`), stationary `!followEnd` scrollback with zero `\x1b[3J`, and NDJSON RPC framing/backpressure with the `viewport_resize` `capabilities` handshake.
  - **c2:** `cd yolo-packs/pi-native-tui/src && go test -race ./...` and `cd yolo-packs/pi-native-tui/src && CGO_ENABLED=0 go build -trimpath ./...` pass.
- **Settled:** Out-of-process native TUI over Pi NDJSON RPC with double-buffered cell diffing, `\x1b[?2026h`/`\x1b[?2026l` synchronized output, and zero scroll drift while `!followEnd` (do not re-open; [Layer 4](interactive-frame-budget.md#layer-4--out-of-process-native-tui-frontend-over-pi-rpc), [scroll-stability.md](../reference/scroll-stability.md)).
- **Preconditions:** `go version` succeeds (`>= 1.26`); `yolo-packs/pi-native-tui/` does not yet exist.
- **Tests first:**
  - `yolo-packs/pi-native-tui/src/internal/grid/grid_test.go`: ANSI SGR parsing, wide/CJK/emoji grapheme widths, sparse-edit RLE diff wrapped in `\x1b[?2026h`…`\x1b[?2026l`, degenerate `0×0` and resize dimensions, benchmark proving `< 1 ms` per `120×40` diff.
  - `yolo-packs/pi-native-tui/src/internal/viewport/viewport_test.go`: `!followEnd` anchor invariance across transcript appends, streaming tail growth, footer/widget height changes, and width resize; explicit `ScrollToEnd()` re-arms `followEnd`; zero `\x1b[3J` bytes ever emitted.
  - `yolo-packs/pi-native-tui/src/internal/rpc/client_test.go`: startup `viewport_resize` with `capabilities: { components: true, overlays: true }`, round-trip `prompt`, `get_state` (verifying `uiCapabilities`), `extension_ui_request` (`setFooter`, `setWidget`, `setStatus`, `custom_overlay_*`, `select`/`confirm`/`input`), `extension_ui_response`, `editor_state`, torn/oversized line handling, and clean EOF shutdown.
  - Red command: `cd yolo-packs/pi-native-tui/src && go test -race ./...` (fails before packages are implemented).
- **Change:**
  - `yolo-packs/pi-native-tui/src/go.mod`: module `github.com/mschulkind-oss/pi-native-tui`, `go 1.26` (stdlib-only or minimal zero-CGO pure-Go deps — cheap choice: stdlib-only preferred to keep offline `yolo-jail` builds self-contained).
  - `internal/grid`: pure `Cell`, `Buffer`, `RenderANSI(prev, next *Buffer) []byte` (pure planning, no I/O).
  - `internal/viewport`: pure `State` tracking lines, `scrollTop`, `followEnd`, `ApplyMutation(...)`, `VisibleSlice(height)`.
  - `internal/rpc`: `Client` wrapping `exec.Command` (or injected `io.Reader`/`io.Writer` for unit tests) with buffered NDJSON scanner (`>= 16 MiB` line limit), request/response correlation map, `SendViewportResize(cols, rows int, caps *UICapabilities)` helper, and non-blocking event channel so backend stalls never block UI reads.
- **Gates:**
  - `cd yolo-packs/pi-native-tui/src && go test -race ./...`
  - `cd yolo-packs/pi-native-tui/src && CGO_ENABLED=0 go build -trimpath ./...`
- **Fences:** Only under `yolo-packs/pi-native-tui/src/`. Do not touch `yolo-packs/pi-profiler/` or `forks/` (tier-3 rule).
- **Commit message:** `feat(native-tui): add Go cell-buffer grid, scrollback viewport, and Pi RPC client`
- **Report:** Red test output, `go test -race ./...` output, and grid diff benchmark timing.

### Task s4: Build native TUI interactive shell, remote overlay host, and pack wiring

- **After:** s2, s3
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `yolo-packs/pi-native-tui/src/pi-native-tui-go` builds via `npm run build:native-tui`, renders transcript + local editor + declarative footer/widgets + remote overlays over a live Pi RPC subprocess (sending startup `viewport_resize` with `capabilities: { components: true, overlays: true }`), and is wired into `pack.json`, `package.json`, and `tools/gate/checks/native-tui-go-tests.json`.
  - **c2:** `npm run build:native-tui`, `npm run test:native-tui`, and `npm run test:profiler` pass.
- **Settled:** One-writer rule: the Go UI loop is the sole terminal writer; Node/Pi RPC is the sole session/extension state owner; pure-TS `InteractiveMode` remains intact as fallback (do not re-open; [One-writer rules](interactive-frame-budget.md#one-writer-rules--failure-paths)).
- **Preconditions:** Tasks `s2` and `s3` are landed and green.
- **Tests first:**
  - `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app_test.go`: drives the UI loop with a fake PTY (`io.Pipe`) and fake RPC peer; verifies startup emits `viewport_resize` with `capabilities: { components: true, overlays: true }`, verifies keystrokes update the local editor and paint within one frame even while the RPC peer is blocked for `250 ms`, verifies `custom_overlay_open` captures keystrokes and forwards `overlay_input`, verifies `setFooter`/`setWidget` update layout without shifting scrolled-up viewport, and verifies clean terminal restore (`\x1b[?1049l`, cursor show) on exit/SIGTERM.
  - Red command: `cd yolo-packs/pi-native-tui/src && go test -race ./cmd/...` (fails before `cmd/pi-native-tui` exists).
- **Change:**
  - `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/`: `main.go` + `app.go` implementing raw-mode TTY setup/teardown (alt-screen, bracketed paste, Kitty keyboard/mouse wheel), 60 Hz frame ticker coalescing dirty state, local multi-line editor pushing `editor_state` snapshots, remote overlay stack + dialog prompts (`select`/`confirm`/`input`), startup `viewport_resize` with `capabilities: { components: true, overlays: true }` + `SIGWINCH` resizes, and per-frame timing histogram export (when `PI_NATIVE_TUI_PERF_LOG=<path>` is set) for Task `s5`.
  - `yolo-packs/pi-native-tui/pack.json`: mirror `yolo-packs/pi-profiler/pack.json` (`bin: "pi-native-tui"`, `CGO_ENABLED=0 go build -trimpath`).
  - `package.json`: add `"build:native-tui": "cd yolo-packs/pi-native-tui/src && CGO_ENABLED=0 go build -trimpath -o ./pi-native-tui-go ./cmd/pi-native-tui"` and `"test:native-tui": "cd yolo-packs/pi-native-tui/src && go test -race ./..."`, and include `build:native-tui` in `build` and `test:native-tui` in `test`.
  - `tools/gate/checks/native-tui-go-tests.json`: fast-tier gate mirroring `tools/gate/checks/profiler-go-tests.json`.
- **Gates:**
  - `npm run build:native-tui`
  - `npm run test:native-tui`
  - `npm run test:profiler`
- **Fences:** Only `yolo-packs/pi-native-tui/`, `package.json`, and `tools/gate/checks/native-tui-go-tests.json`. Do not change default `pi` launch mode away from `InteractiveMode` yet (tier-3 rule).
- **Commit message:** `feat(native-tui): add interactive shell, remote overlay host, and pack build`
- **Report:** Red test output, `npm run build:native-tui` and `npm run test:native-tui` outputs.

### Task s5: Verify 60 FPS frame budget under injected Node stalls and mark design BUILT

- **After:** s4, s6
- **Seat:** verify
- **Waits on questions:** none
- **Criteria:**
  - **c1:** End-to-end `tests/perf/native-tui-rpc.test.mjs` passes `evaluateFrameBudget()` with `status: "60fps-pass"` (`p95 <= 16.6 ms`, `p99 <= 33.3 ms`, `0` jank `>= 50 ms`, `0` stalls `>= 150 ms`, `0` scroll drift) under `4×250 ms` injected Node freezes.
  - **c2:** `npm run test:extensions`, `npm run test:perf`, `npm run test:tools`, `npm run test:forks`, `npm run test:patch-series`, package-scoped Go tests (`cd yolo-packs/pi-native-tui/src && go test -race ./cmd/... ./internal/...` and `cd yolo-packs/pi-profiler/src && go test ./internal/...`, or `npm test` outside lane `go/whole-suite` shims), `npm run perf:profile` (non-strict, matching CI `.github/workflows/perf-profile.yml` with zero `incomplete` scenarios), and `bash tools/gate/pi-fork-typecheck.sh` pass, and `docs/design/interactive-frame-budget.md` is updated to `stage: BUILT` with the `MEASURED:` clause.
- **Settled:** Done requires meeting 60 FPS (`<= 16.6 ms` p95) and 30 FPS floor (`<= 33.3 ms` p99) with `0` jank (`>= 50 ms`) and `0` stalls (`>= 150 ms`) across heavy agent/extension work, with zero V8 GC pauses on the UI process (do not re-open; [§2](interactive-frame-budget.md#2-interactive-frame-budget-slos), [§4](interactive-frame-budget.md#4-what-done-looks-like)). Designer resolution on `perf:profile`: `tests/perf/perf-profile.mjs` exercises the pure-TS `InteractiveMode` (`createHeadlessTuiSession`) on the shared Node.js thread and is gated non-strict (zero `incomplete` scenarios, matching CI); strict `60fps-pass` is enforced on `pi-native-tui-go` via `tests/perf/native-tui-rpc.test.mjs`.
- **Preconditions:** Tasks `s4` and `s6` are landed and `npm run build:native-tui` produces `yolo-packs/pi-native-tui/src/pi-native-tui-go`.
- **Tests first:**
  - Create `tests/perf/native-tui-rpc.test.mjs`: spawns `yolo-packs/pi-native-tui/src/pi-native-tui-go` against a deterministic Node RPC backend (using `createFakeStreamingProvider` + shipped extensions) that injects `4×250 ms` synchronous `Atomics.wait` freezes on the Node thread while driving 60 Hz keystrokes, scroll-up (`!followEnd`), 20-subagent widget updates, and a remote overlay open/close cycle; reads per-frame `frameMs` values from `PI_NATIVE_TUI_PERF_LOG` (JSONL `{ ts, frameMs, bytes }` records written by `yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go:57-61`, stored under `$YOLO_DURABLE_DIR`, never `/tmp`) and asserts `evaluateFrameBudget(timings).status === "60fps-pass"` and zero scroll drift.
  - Red command: `node --test tests/perf/native-tui-rpc.test.mjs` (verify it fails if stall isolation or frame logging is broken).
- **Change:**
  - `tests/perf/native-tui-rpc.test.mjs`: permanent Tier 1/integration stall-isolation & 60 FPS test (included in `npm run test:perf`).
  - `docs/design/interactive-frame-budget.md`: update `stage: BUILT`, Decision Ledger `Built` column to `Yes` for [`OQ-FB1`](interactive-frame-budget.md#OQ-FB1)/[`OQ-FB2`](interactive-frame-budget.md#OQ-FB2)/[`OQ-FB3`](interactive-frame-budget.md#OQ-FB3), and add `MEASURED:` prose with observed p50/p95/p99 frame times, jank/stall counts, and commit SHA.
  - `docs/design/README.md` and `roadmap.md`: reflect `BUILT` status and graduation next step.
- **Gates:**
  - `npm run test:extensions && npm run test:perf && npm run test:tools && npm run test:forks && npm run test:patch-series`
  - `cd yolo-packs/pi-native-tui/src && go test -race ./cmd/... ./internal/...` and `cd yolo-packs/pi-profiler/src && go test ./internal/...` (or `npm test` outside lane `go/whole-suite` shims)
  - `npm run perf:profile` (non-strict, matching CI `.github/workflows/perf-profile.yml`; must exit `0` with zero `incomplete` scenarios)
  - `bash tools/gate/pi-fork-typecheck.sh`
- **Fences:** Only `tests/perf/native-tui-rpc.test.mjs`, `docs/design/interactive-frame-budget.md`, `docs/design/README.md`, and `roadmap.md` (tier-3 rule). Do not edit `forks/pi/` here (see Task `s6` for the `wrapUIPromptContext` fork fix).
- **Commit message:** `test(perf): verify 60 FPS native TUI under Node stalls and mark frame-budget BUILT`
- **Report:** Full `evaluateFrameBudget` verdict output (`p50`/`p95`/`p99`, `jankCount`, `stallCount`), test suite outputs, and `npm run perf:profile` summary (confirming zero `incomplete` scenarios).

### Task s6: Preserve live `uiCapabilities` getter through `ExtensionRunner.wrapUIPromptContext`

- **After:** s1
- **Seat:** build
- **Waits on questions:** none
- **Criteria:**
  - **c1:** `ExtensionRunner.wrapUIPromptContext(ui)` in `forks/pi/packages/coding-agent/src/core/extensions/runner.ts` preserves property descriptors (including `get uiCapabilities()`) from `ui` rather than eagerly copying them via `{ ...ui }`, so extensions observing `ctx.ui.uiCapabilities` see `{ components: true, overlays: true }` after `viewport_resize` arrives on stdin.
  - **c2:** `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`, `npm run test:fork-units -- --fork pi`, and `bash tools/gate/pi-fork-typecheck.sh` pass.
- **Settled:** `createExtensionUIContext()` in `rpc-mode.ts` exposes `uiCapabilities` as a live getter initialized to `{ components: false, overlays: false }` and updated on `viewport_resize` (Cross-task capability contract).
- **Preconditions:** `forks/pi/packages/coding-agent/src/core/extensions/runner.ts:632-642` (`wrapUIPromptContext`) uses `{ ...ui, ... }` and `rpc-mode.ts:424-426` exposes `get uiCapabilities()`.
- **Tests first:**
  - Extend `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` with a regression test that passes an `ExtensionUIContext` with a live `get uiCapabilities()` getter through `ExtensionRunner.setUIContext(ui, "rpc")` before flipping the backing capability flags, then asserts `ctx.ui.uiCapabilities` reflects the updated `{ components: true, overlays: true }` values.
  - Red command: `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` (must fail on unmodified base because `{ ...ui }` freezes `uiCapabilities` to `{ components: false, overlays: false }`).
- **Change:**
  - `forks/pi/packages/coding-agent/src/core/extensions/runner.ts`: in `wrapUIPromptContext(ui)`, preserve own property descriptors from `ui` (using `Object.defineProperties` / `Object.getOwnPropertyDescriptors`) while wrapping `select`, `confirm`, `input`, `editor`, and `custom` with `this.withUIPrompt(...)`, so `get uiCapabilities()` (and any other getter on `ExtensionUIContext`) remains live.
- **Gates:**
  - `bash tools/gate/pi-fork-typecheck.sh`
  - `NODE_OPTIONS="--import ./tests/helpers/pi-sdk-resolver.mjs" node --experimental-strip-types --test forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`
  - `npm run test:fork-units -- --fork pi`
- **Fences:** Only `forks/pi/packages/coding-agent/src/core/extensions/runner.ts` and `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts`.
- **Commit message:** `fix(rpc): preserve live uiCapabilities getter in ExtensionRunner.wrapUIPromptContext`
- **Report:** Red test output and green gate outputs.

## Ships with

- **Tests by level and case:**
  - Unit (TS, Task `s1`–`s2`): `forks/pi/packages/coding-agent/test/rpc-ui-bridge.test.ts` (footer, widget factory, remote overlay lifecycle, `uiCapabilities` handshake, `editor_state`, `viewport_resize`, malformed IDs); `forks/pi-subagents/test/unit/extension-context.test.ts` (`canRenderComponents` with `uiCapabilities.components`); `forks/pi-automode/tests/donor-ui-rpc.test.ts` (`requestDonorApproval` with `uiCapabilities.overlays`).
  - Unit (Go, Task `s3`–`s4`): `internal/grid/grid_test.go` (ANSI/grapheme widths, RLE diff, `0×0`/resize), `internal/viewport/viewport_test.go` (`!followEnd` anchor invariance, zero `\x1b[3J`), `internal/rpc/client_test.go` (framing, `viewport_resize` capabilities, correlation, EOF), `cmd/pi-native-tui/app_test.go` (input during backend freeze, overlay focus, clean TTY restore).
  - Integration (Task `s5`): `tests/perf/native-tui-rpc.test.mjs` (real Go binary + Node Pi RPC backend under `4×250 ms` Node freezes, evaluated by `evaluateFrameBudget`).
- **Observable surfaces:**
  - `PI_NATIVE_TUI_PERF_LOG=<path>` writes per-frame render timings (JSONL) compatible with `evaluateFrameBudget()` and `pi-profiler`; `PI_PERF_LOG_DIR` continues recording `component_render_overrun` (`>4 ms`) on the Node side.
- **Docs to update on completion:**
  - `docs/design/interactive-frame-budget.md` (`stage: BUILT` + `MEASURED:` clause), `docs/design/README.md`, `roadmap.md`; graduate to `docs/reference/interactive-frame-budget.md` (deleting design + plan) in a follow-up graduation commit.
  - Check `docs/reference/self-profiling-harness.md` for any claim that only `InteractiveMode`/`TuiAltScreen` is exercised once `native-tui-rpc.test.mjs` joins `tests/perf/`.
- **Judgement boundaries:**
  - **Cheap and implementer's:** Go internal package/struct layout, zero-dep vs. minimal pure-Go width table (`golang.org/x/text` not needed if vendored/stdlib table is simpler), exact JSON field names for internal debug histograms.
  - **Stop and ask:** Changing Pi's default CLI launch path (`pi` without a flag) to boot `pi-native-tui` instead of `InteractiveMode`, or modifying upstream `RpcCommand` wire shapes in a backwards-incompatible way.

## Don't

- **Don't build a Rust `napi-rs` or `Ratatui` crate in this workspace:** `rustc` and `cargo` are not installed in `yolo-jail`, and Spike 1 proved an N-API paint swap alone does not eliminate main-thread or V8 GC stalls.
- **Don't add automatic widget throttling for `>4 ms` renders:** explicitly ruled out by [OQ-FB2](interactive-frame-budget.md#decision-ledger) (record-only to `perf-flight-recorder`).
- **Don't write logs or ANSI bytes to `process.stdout` in `rpc-mode.ts`:** stdout is exclusively NDJSON RPC framing (`takeOverStdout()`).
- **Don't write test artifacts or perf logs to `/tmp`:** always use `$YOLO_DURABLE_DIR` or `t.TempDir()` inside Go tests (and never cite `/tmp` paths in tracked docs).
