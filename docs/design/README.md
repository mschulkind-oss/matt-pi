# Design notes

- `self-profiling-harness.md` and `self-profiling-harness-plan.md` — **in review** (`OQ-SP1`, `OQ-SP2`). Build first to give local, deterministic perf regression guards and automated CPU self-profiling across every TUI and extension path.
- `scroll-stability.md` and `scroll-stability-plan.md` — **in review** (`OQ-SS1`, `OQ-SS2`). Guarantee stationary scroll position while scrolled up under every concurrent mutation, backed by an exhaustive 12-mutation chaos-matrix test.
- `interactive-frame-budget.md` and `interactive-frame-budget-plan.md` — **in review** (`OQ-FB1`, `OQ-FB2`, `OQ-FB3`). Establish 60 FPS / 30 FPS interactive budgets and decide on profile-gated Rust `napi-rs` paint acceleration and/or UI/agent event-loop isolation (see `../research/native-tui-architecture.md`).
- `cached-compaction.md` and `cached-compaction-plan.md` — **documentation only** (`OQ-CC1`, `OQ-CC2`, `OQ-CC3`). Do not implement until all three open questions are ruled and the plan is completed against this tree.
