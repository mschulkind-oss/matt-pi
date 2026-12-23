# Roadmap

**Reconciled:** 2026-12-23

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction & Pi themes ([native TUI daily driver reference](docs/reference/native-tui-daily-driver.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). The remaining queue consists strictly of owner-gated rulings; this page owns their priority order while linked documents own options, leaning, and verification.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation, offline backtester, and probe harness are built and default-off; enabling real token savings waits only on owner route selection and live probe approval.

   - **What is parked:** running `node tools/cached-compaction-backtest.mjs` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `cached-compaction-routes.json`.
   - **What resumes it:** answering `OQ-CC1` with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or tighten the two picker `component-chrome` accepted-diff rules](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the visual parity gate's only non-palette exceptions (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) are explicitly ratified or scheduled for chrome unification.

   - **What is parked:** either ratifying both rules as permanent `component-chrome` exceptions or aligning picker box-drawing borders across Original Pi and `pi-native-tui` so the rules can be removed.
   - **What resumes it:** answering `OQ-SB1` with Option A (keep) or Option B (unify and delete rules).
