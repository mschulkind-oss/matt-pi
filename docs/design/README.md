# Design notes

- [`native-tui-daily-driver.md`](./native-tui-daily-driver.md) and [`native-tui-daily-driver-plan.md`](./native-tui-daily-driver-plan.md) — **accepted / DECIDED** (design & plan settled; unbuilt). Adopts Proto 3 (`bubbletea/v2` + custom O(1) `internal/viewport` + `bubbles/v2` + `lipgloss/v2` + vendored `goldmark`/`chroma/v2` with Proto 1 fallback intact), calm 24-bit streaming typography without raw backticks, daily-driver pickers, and the ~130 LOC semantic extension RPC protocol (`footer.ts`, `pi-subagents`, `pi-manage-todo-list`).
- [`cached-compaction.md`](./cached-compaction.md) and [`cached-compaction-plan.md`](./cached-compaction-plan.md) — **accepted / DECIDED** (design only; unbuilt). Standard checkpoints only, conservative 5-minute freshness window when TTL is undeclared, and both manual `/compact` and automatic threshold triggers on approved routes; ready for plan completion.
- [`ui-storybook.md`](./ui-storybook.md) and [`ui-storybook-plan.md`](./ui-storybook-plan.md) — **accepted / BUILT** (design & plan built). Deterministic Go (`pi-native-tui`) and TS (`extensions/footer.ts`, `working-stopwatch.ts`) story runners compiling into a self-contained SVG/HTML gallery (`docs/storybook/index.html`) with on-demand headless Chromium PNG export (`npm run storybook:screenshots`).

## Graduated references

- [`interactive-frame-budget.md`](../reference/interactive-frame-budget.md) — 60/30 FPS interactive frame-budget SLOs, record-only `>4 ms` slow-render attribution, RPC declarative/overlay bridge, extension capability guards, and the out-of-process Go `pi-native-tui` frontend.
- [`self-profiling-harness.md`](../reference/self-profiling-harness.md) — Tier 1 deterministic perf regression guards, Tier 2 `npm run perf:profile` (+ CI), and `npm run test:fork-units`.
- [`scroll-stability.md`](../reference/scroll-stability.md) — viewport anchoring while scrolled up, single-writer scroll/window pinning, mid-stream diagnostic deferral, and the 12-mutation chaos-matrix regression suite.
- [`status-bar.md`](../reference/status-bar.md) — purpose-built `matt-pi` status bar in [`extensions/footer.ts`](../../extensions/footer.ts): pure adaptive 1-to-2-row layout planner, debounced async `--no-optional-locks` git poller, `"statusBar"` settings namespace, O(1) session accounting, and dual `metricsBar` semantic / calm 24-bit ANSI emission.
