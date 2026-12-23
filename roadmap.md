# Roadmap

**Reconciled:** 2026-12-23

Previous milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, and upstream extension-point extraction / fork isolation — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI main-session interaction & Pi themes](docs/design/native-tui-interaction-and-themes.md) —
   close the remaining main-session parity gaps in `pi-native-tui` without changing the main session display layout:
   - `item-native-tui-activity-keys`: Pi-core `Ctrl+I` / `Alt+I` (`summary` ↔ `inspect`), `Ctrl+O` (`summary` ↔ `full`), `Ctrl+Shift+I`, `Ctrl+Shift+O`, and `Ctrl+L`.
   - `item-native-tui-pi-themes-picker`: standard Pi theme JSON loading (`dark`, `light`, `~/.pi/agent/themes/*.json`, `"light/dark"` pairs from `settings.json`) and a `/theme` picker menu that applies live and persists to `settings.json`.
   - `item-native-tui-mouse-hover-click`: `MouseModeAllMotion` hover states (`selectedBg`) and click-to-toggle on activity groups & individual tool rows while keeping drag-to-select copy intact.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation, offline backtester, and probe harness are built and default-off; enabling real token savings waits only on owner route selection and live probe approval.

   - **What is parked:** running `node tools/cached-compaction-backtest.mjs` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `cached-compaction-routes.json`.
   - **What resumes it:** answering `OQ-CC1` with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or tighten the two picker `component-chrome` accepted-diff rules](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the visual parity gate's only non-palette exceptions (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) are explicitly ratified or scheduled for chrome unification.

   - **What is parked:** either ratifying both rules as permanent `component-chrome` exceptions or aligning picker box-drawing borders across Original Pi and `pi-native-tui` so the rules can be removed.
   - **What resumes it:** answering `OQ-SB1` with Option A (keep) or Option B (unify and delete rules).
