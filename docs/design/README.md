# Design notes

- [`interactive-frame-budget.md`](./interactive-frame-budget.md) and [`interactive-frame-budget-plan.md`](./interactive-frame-budget-plan.md) — **accepted / DECIDED**. `>4ms` slow-render attribution and the 60 FPS / 30 FPS budget evaluator (`6693001e7`) + Tier 2 `perf:profile` (`0555dd8da`) are live; the implementation plan (`s1`–`s5`) is ready to build the Go out-of-process native TUI frontend over Pi RPC (see [`../research/native-tui-architecture.md`](../research/native-tui-architecture.md)).
- [`cached-compaction.md`](./cached-compaction.md) and [`cached-compaction-plan.md`](./cached-compaction-plan.md) — **accepted / DECIDED** (design only; unbuilt). Standard checkpoints only, conservative 5-minute freshness window when TTL is undeclared, and both manual `/compact` and automatic threshold triggers on approved routes; ready for plan completion.

## Graduated references

- [`self-profiling-harness.md`](../reference/self-profiling-harness.md) — Tier 1 deterministic perf regression guards, Tier 2 `npm run perf:profile` (+ CI), and `npm run test:fork-units`.
- [`scroll-stability.md`](../reference/scroll-stability.md) — viewport anchoring while scrolled up, single-writer scroll/window pinning, mid-stream diagnostic deferral, and the 12-mutation chaos-matrix regression suite.
