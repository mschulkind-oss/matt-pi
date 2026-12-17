# Design notes

- [`cached-compaction.md`](./cached-compaction.md) and [`cached-compaction-plan.md`](./cached-compaction-plan.md) — **accepted / DECIDED** (design only; unbuilt). Standard checkpoints only, conservative 5-minute freshness window when TTL is undeclared, and both manual `/compact` and automatic threshold triggers on approved routes; ready for plan completion.
- [`upstream-extension-points.md`](./upstream-extension-points.md) and [`upstream-extension-points-plan.md`](./upstream-extension-points-plan.md) — **in-review / DESIGN** (audit complete, plan seeded; extraction unbuilt). Audits all `forks/pi` customizations against upstream `v1.10.0`, classifies minimal upstream-idiomatic core hooks vs movable extension logic, and proposes a five-stage extraction order with open owner rulings.

## Graduated references

- [`interactive-frame-budget.md`](../reference/interactive-frame-budget.md) — 60/30 FPS interactive frame-budget SLOs, record-only `>4 ms` slow-render attribution, RPC declarative/overlay bridge, extension capability guards, and the out-of-process Go `pi-native-tui` frontend.
- [`native-tui-daily-driver.md`](../reference/native-tui-daily-driver.md) — Proto 3 `bubbletea/v2` compositor + O(1) `internal/viewport`, calm 24-bit streaming typography without raw backticks, daily-driver pickers (`/model`, `/settings`, `/resume`), and the semantic extension RPC protocol (`footer.ts`, `pi-subagents`, `pi-manage-todo-list`) with ANSI-line fallback.
- [`self-profiling-harness.md`](../reference/self-profiling-harness.md) — Tier 1 deterministic perf regression guards, Tier 2 `npm run perf:profile` (+ CI), and `npm run test:fork-units`.
- [`scroll-stability.md`](../reference/scroll-stability.md) — viewport anchoring while scrolled up, single-writer scroll/window pinning, mid-stream diagnostic deferral, and the 12-mutation chaos-matrix regression suite.
- [`status-bar.md`](../reference/status-bar.md) — purpose-built `matt-pi` status bar in [`extensions/footer.ts`](../../extensions/footer.ts): pure adaptive 1-to-2-row layout planner, debounced async `--no-optional-locks` git poller, `"statusBar"` settings namespace, O(1) session accounting, and dual `metricsBar` semantic / calm 24-bit ANSI emission.
- [`ui-storybook.md`](../reference/ui-storybook.md) — deterministic Go (`pi-native-tui`) and TypeScript (`extensions/footer.ts`, `working-stopwatch.ts`) story runners emitting normalized `FrameJson`, pure SVG/HTML gallery compiler (`docs/storybook/index.html`), and on-demand headless Chromium PNG export (`npm run storybook:screenshots`).
