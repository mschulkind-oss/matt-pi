# Roadmap

**Reconciled:** 2026-12-18

Prioritize real-session backtesting and live route verification for cached compaction first, ahead of extension-point extraction/upstreaming. Throughout every milestone, prefer minimal core changes and upstream-idiomatic Pi extension points so customizations can move out of the fork into extensions once proven working. This page owns ordering and the reasons for it; linked files own state, open questions, and verification.

## Native TUI parity and full-screen visual QA

1. [Bring `pi-native-tui` session transcript formatting to structural parity with Pi and enforce full-screen visual & before/after comparison QA](docs/design/native-tui-parity-and-visual-qa.md) —
   first, so `pi-native-tui` nails Pi's carefully engineered session formatting (11-column clocks, fixed-width elapsed/token/origin/type columns, status glyphs, grouped activity summaries, and `Ctrl+O` expand/collapse) while guaranteeing every displayable surface, viewport, and theme is visually and mechanically tested.

   - **Action:** execute the 5 sequenced items in [`docs/design/native-tui-parity-and-visual-qa-plan.md`](docs/design/native-tui-parity-and-visual-qa-plan.md) (fixed-width activity rows → grouped activity summaries & `Ctrl+O` expand/collapse → side-by-side Pi vs `pi-native-tui` comparison tests & before/after PNGs → full-screen real-PTY visual matrix across dialogs, overlays, semantic tables/diffs, multiline paste, light theme, and `80×24`/`120×36`/`160×42` → GitHub Actions CI wiring).
   - **First stop:** `item-native-tui-activity-rows` in [`docs/design/native-tui-parity-and-visual-qa-plan.md`](docs/design/native-tui-parity-and-visual-qa-plan.md).
   - **Evidence:** `npm run test:native-tui`, `npm run test:native-tui-compare`, and `npm run test:native-tui-visual` all exit 0 with side-by-side Pi vs `pi-native-tui` before/after PNGs verified.

## Compaction economics

2. [Backtest real sessions and probe initial production routes for cached compaction](tools/cached-compaction-probe.mjs) —
   first, to measure historical eligibility/savings on real Pi session logs and validate live cache-read ratios on owner-selected routes before enabling cached compaction in production.

   - **Action:** build an offline session backtester (`tools/cached-compaction-backtest.mjs`) that replays real `.pi/agent/sessions/**/*.jsonl` logs through `planCachedCompaction`, run bounded manual live probes (`--live --route <provider/selectorId>`) on owner-selected routes, review the emitted content-free evidence, and record approved route fingerprints in `cached-compaction-routes.json`.
   - **First stop:** run the offline backtester on real jail sessions (`node tools/cached-compaction-backtest.mjs`) and select the first live target route (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`).
   - **Evidence:** `npm run test:tools` passes for the backtester, and live `probe` telemetry records (`>= 90%` cache-read ratio after a tool-result turn, `stop` termination, zero tool calls) with owner-recorded route approvals.

## Upstreaming and extension-point extraction

3. [Extract fork customizations into extensions behind upstreamable Pi core hooks](docs/design/upstream-extension-points.md) —
   after the compaction milestone, because we want every capability proven working end-to-end first before refactoring it into minimal, upstream-idiomatic core extension points.

   - **Action:** extend Pi's extension API in a way consistent with upstream's architecture, move custom behavior out of [`forks/pi`](forks/pi) into [`extensions/`](extensions/), and keep only minimal, clean extension-hook patches in the core fork for upstreaming.
   - **First stop:** [`OQ-EP1`](docs/design/upstream-extension-points.md#OQ-EP1)–[`OQ-EP3`](docs/design/upstream-extension-points.md#OQ-EP3) are ruled (`A / A / A`); complete [`docs/design/upstream-extension-points-plan.md`](docs/design/upstream-extension-points-plan.md) against the tree and execute Stages 1, 2, and 4.
   - **Evidence:** custom behaviors run identically from [`extensions/`](extensions/), the core diff shrinks to minimal upstream-idiomatic extension points, and product/fork suites pass.
