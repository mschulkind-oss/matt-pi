# Design notes

- [`native-tui-daily-driver.md`](./native-tui-daily-driver.md) — **in-review / DESIGN**. Promotes the Stage 1 spikes in [`../research/native-tui-ux-and-protocol.md`](../research/native-tui-ux-and-protocol.md) into the daily-driver `pi-native-tui` design (hybrid Go compositor + vendored `goldmark`/`chroma/v2`, `internal/grid` 24-bit SGR/OSC-8 upgrade, streaming backtick-free code surfaces, daily-driver pickers, and ~130 LOC semantic extension RPC protocol with ANSI-line fallback).
- [`cached-compaction.md`](./cached-compaction.md) and [`cached-compaction-plan.md`](./cached-compaction-plan.md) — **accepted / DECIDED** (design only; unbuilt). Standard checkpoints only, conservative 5-minute freshness window when TTL is undeclared, and both manual `/compact` and automatic threshold triggers on approved routes; ready for plan completion.

## Graduated references

- [`interactive-frame-budget.md`](../reference/interactive-frame-budget.md) — 60/30 FPS interactive frame-budget SLOs, record-only `>4 ms` slow-render attribution, RPC declarative/overlay bridge, extension capability guards, and the out-of-process Go `pi-native-tui` frontend.
- [`self-profiling-harness.md`](../reference/self-profiling-harness.md) — Tier 1 deterministic perf regression guards, Tier 2 `npm run perf:profile` (+ CI), and `npm run test:fork-units`.
- [`scroll-stability.md`](../reference/scroll-stability.md) — viewport anchoring while scrolled up, single-writer scroll/window pinning, mid-stream diagnostic deferral, and the 12-mutation chaos-matrix regression suite.
