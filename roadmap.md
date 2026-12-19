# Roadmap

**Reconciled:** 2026-12-18

Prioritize real-session backtesting and live route verification for cached compaction first, ahead of extension-point extraction/upstreaming. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Unified semantic UI protocol and native TUI consolidation

1. [Unify classic Pi and `pi-native-tui` around one semantic UI protocol, core `pi-tui` renderer, and Neovim-style RPC contract](docs/design/unified-semantic-ui-protocol.md) —
   first, so extensions write UI once with `setSemanticSurface`, duplicate ANSI rendering code is deleted across our extensions while preserving full ANSI fallbacks for unported extensions, and `pi-native-tui` is adapted cleanly onto `ui_attach`/`flush` while reusing all existing parity and storybook tests.

   - **Action:** complete the design in [`docs/design/unified-semantic-ui-protocol.md`](docs/design/unified-semantic-ui-protocol.md) (grounded in [`docs/research/split-ui-prior-art.md`](docs/research/split-ui-prior-art.md)), then implement the core `SemanticNode` → `pi-tui` renderer in `forks/pi`, consolidate extensions to delete duplicate ANSI paths, and adapt `pi-native-tui` while keeping `test:native-tui`, `test:native-tui-compare`, `test:native-tui-visual`, and `storybook:check` green.
   - **First stop:** finish [`docs/design/unified-semantic-ui-protocol.md`](docs/design/unified-semantic-ui-protocol.md) and route its open questions for owner ruling.
   - **Evidence:** dual-target ANSI boilerplate is deleted from ported extensions, classic `pi` and `pi-native-tui` render identical `SemanticNode` fixtures, unported ANSI fallbacks pass, and all existing `native-tui` and `storybook` checks exit 0.

## Visual parity storybook and live-reload dev hub

2. [Unify Original Pi and `pi-native-tui` into a dual storybook, side-by-side HTML diff report, and `just dev` live-reload server](docs/design/visual-parity-storybook.md) —
   next, so every component, transcript fixture, and full-screen PTY scenario is browsable side-by-side in one self-contained static HTML hub with explicit accepted-vs-unexpected diff classification (`accepted-diffs.json`) and instant browser live-reload via `just dev`.

   - **Action:** execute the 4 sequenced items in [`docs/design/visual-parity-storybook-plan.md`](docs/design/visual-parity-storybook-plan.md) (accepted-diffs contract & cell-level diff engine → unified static HTML hub with Compare / Original Pi / Our Pi tabs & terminal canvas switcher → Original Pi full-screen PTY capture → `justfile` + `just dev` SSE live-reload server on port `8919`).
   - **First stop:** `item-storybook-parity-engine` in [`docs/design/visual-parity-storybook-plan.md`](docs/design/visual-parity-storybook-plan.md).
   - **Evidence:** `npm run storybook:build`, `npm run storybook:check`, and `node --test tests/tools/storybook-*.test.mjs` exit 0, [`docs/storybook/index.html`](./docs/storybook/index.html) renders all three tabs cleanly, and `just dev` serves live-reloading HTML on port `8919`.

## Native TUI parity and full-screen visual QA

3. [Bring `pi-native-tui` session transcript formatting to structural parity with Pi and enforce full-screen visual & before/after comparison QA](docs/design/native-tui-parity-and-visual-qa.md) —
   landed (`075214ca2`): all 5 items complete (Pi-parity activity rows, grouped summaries & `Ctrl+O`, 48/48 comparison tests, 20-scenario full-screen PTY visual matrix, and CI workflow).

## Compaction economics

4. [Backtest real sessions and probe initial production routes for cached compaction](tools/cached-compaction-probe.mjs) —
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
