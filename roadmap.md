# Roadmap

**Reconciled:** 2026-12-19

Prioritize the unified semantic UI protocol (backed by our visual parity storybook gates) alongside upstream extension-point extraction and real-session backtesting for cached compaction. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Unified semantic UI protocol and native TUI consolidation

1. [Unify classic Pi and `pi-native-tui` around one semantic UI protocol, core `pi-tui` renderer, and Neovim-style RPC contract](docs/design/unified-semantic-ui-protocol.md) —
   first, so extensions write UI once with `setSemanticSurface` / `requestSemanticDialog<T>` / `SemanticTranscriptItem`, duplicate ANSI rendering code (~3,100+ LOC) is deleted across our extensions while preserving full ANSI fallbacks for unported extensions, and `pi-native-tui` is adapted cleanly onto `ui_attach`/`ui_flush` with mandatory visual parity storybook verification at every slice.

   - **Action:** execute the 5 sequenced items in [`docs/design/unified-semantic-ui-protocol-plan.md`](docs/design/unified-semantic-ui-protocol-plan.md) (schema & classic Pi semantic renderer → RPC `ui_attach`/`ui_flush` hardening → `pi-native-tui` Go adaptation → Tier 1 extension consolidation → Tier 2 modal consolidation), gating every slice on `npm run storybook:build`, `npm run storybook:check`, `npm run test:native-tui-compare`, `npm run test:native-tui-visual`, and `git diff --exit-code` on [`docs/storybook/index.html`](./docs/storybook/index.html).
   - **First stop:** Slice 1 (`Add unified SemanticNode schema, SemanticTranscriptItem, and classic Pi semantic renderer`) in [`docs/design/unified-semantic-ui-protocol-plan.md`](docs/design/unified-semantic-ui-protocol-plan.md).
   - **Evidence:** dual-target ANSI boilerplate is deleted from ported extensions, classic `pi` and `pi-native-tui` render identical `SemanticNode` fixtures in [`docs/storybook/index.html`](./docs/storybook/index.html), unported ANSI fallbacks pass, and all `native-tui` and `storybook` checks exit 0.

## Visual parity storybook and live-reload dev hub

2. [Unify Original Pi and `pi-native-tui` into a dual storybook, side-by-side HTML diff report, and `just dev` live-reload server](docs/design/visual-parity-storybook.md) —
   landed (`d50382308`): all 4 items complete (accepted-diffs contract & cell-level diff engine, unified 3-tab static HTML hub at [`docs/storybook/index.html`](./docs/storybook/index.html), Original Pi PTY full-screen capture, and `just dev` SSE live-reload server on port `8919`). Now serves as the mandatory visual parity gate for milestone #1.

## Native TUI parity and full-screen visual QA

3. [Bring `pi-native-tui` session transcript formatting to structural parity with Pi and enforce full-screen visual & before/after comparison QA](docs/design/native-tui-parity-and-visual-qa.md) —
   landed (`075214ca2`): all 5 items complete (Pi-parity activity rows, grouped summaries & `Ctrl+O`, 48/48 comparison tests, 20-scenario full-screen PTY visual matrix, and CI workflow).

## Compaction economics

4. [Backtest real sessions and probe initial production routes for cached compaction](docs/reference/cached-compaction.md) —
   first, to measure historical eligibility/savings on real Pi session logs and validate live cache-read ratios on owner-selected routes before enabling cached compaction in production.

   - **Action:** build an offline session backtester ([`tools/cached-compaction-backtest.mjs`](./tools/cached-compaction-backtest.mjs)) that replays real `.pi/agent/sessions/**/*.jsonl` logs through `planCachedCompaction`, run bounded manual live probes (`--live --route <provider/selectorId>`) on owner-selected routes, review the emitted content-free evidence, and record approved route fingerprints in `cached-compaction-routes.json`.
   - **First stop:** run the offline backtester on real jail sessions (`node tools/cached-compaction-backtest.mjs`) and select the first live target route (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`).
   - **Evidence:** `npm run test:tools` passes for the backtester, and live `probe` telemetry records (`>= 90%` cache-read ratio after a tool-result turn, `stop` termination, zero tool calls) with owner-recorded route approvals.

## Upstreaming and extension-point extraction

5. [Extract fork customizations into extensions behind upstreamable Pi core hooks](docs/design/upstream-extension-points.md) —
   after the compaction milestone, because we want every capability proven working end-to-end first before refactoring it into minimal, upstream-idiomatic core extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** [`OQ-EP1`](docs/design/upstream-extension-points.md#OQ-EP1)–[`OQ-EP3`](docs/design/upstream-extension-points.md#OQ-EP3) are ruled (`A / A / A`); complete [`docs/design/upstream-extension-points-plan.md`](docs/design/upstream-extension-points-plan.md) against the tree and execute Stages 1, 2, and 4.
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.
