# Design notes

- [`scroll-stability.md`](./scroll-stability.md) and [`scroll-stability-plan.md`](./scroll-stability-plan.md) — **accepted / BUILT**. Stationary scroll position while scrolled up under every concurrent mutation (`TuiAltScreen` full guarantee + `TuiMainScreen` no-`\x1b[3J`/deferred-diagnostics guard, uncapped pin), verified by the permanent 12-mutation chaos-matrix test (`tests/perf/scroll-stability-chaos.test.mjs`) in `npm test`.
- [`interactive-frame-budget.md`](./interactive-frame-budget.md) and [`interactive-frame-budget-plan.md`](./interactive-frame-budget-plan.md) — **accepted / DECIDED**. `>4ms` slow-render attribution and the 60 FPS / 30 FPS budget evaluator (`6693001e7`) + Tier 2 `perf:profile` (`0555dd8da`) are live; the out-of-process native TUI frontend over Pi RPC remains to be built (see [`../research/native-tui-architecture.md`](../research/native-tui-architecture.md)).
- [`cached-compaction.md`](./cached-compaction.md) and [`cached-compaction-plan.md`](./cached-compaction-plan.md) — **accepted / DECIDED** (design only; unbuilt). Standard checkpoints only, conservative 5-minute freshness window when TTL is undeclared, and both manual `/compact` and automatic threshold triggers on approved routes; ready for plan completion.

## Graduated references

- [`self-profiling-harness.md`](../reference/self-profiling-harness.md) — Tier 1 deterministic perf regression guards, Tier 2 `npm run perf:profile` (+ CI), and `npm run test:fork-units`.
