# Roadmap

**Reconciled:** 2026-12-23

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction & Pi themes ([native TUI daily driver reference](docs/reference/native-tui-daily-driver.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI main-session visual parity & full-screen gate](docs/design/native-tui-main-session-parity.md) —
   fix every main-session visual divergence exposed in side-by-side screenshots and close the storybook blind spot:
   - `item-native-tui-scrollable-welcome-header`: keep the startup logo and info screen as a real header at the top of the scrollable transcript so sending a message appends below it and scrolling up reveals it.
   - `item-native-tui-user-message-parity`: render user messages as full-width `userMessageBg` shaded blocks with regular `userMessageText` (no bold yellow `> ` prefix).
   - `item-native-tui-activity-and-thinking-parity`: match Original Pi's `[collapse]` group header, `shell`/`$ ` and `read `/`write `/`edit ` row formatting & theme colors, resting `head-tail` view, and italic markdown thinking blocks (no `│` gutter or raw `**`).
   - `item-native-tui-live-theme-preview-and-recolor`: wire full Pi theme tokens into transcript/markdown/toolcard/chrome rendering, re-render the full screen on theme change, and live-preview themes while scrolling in `/theme` (revert on `Esc`, save on `Enter`).
   - `item-native-tui-full-session-visual-parity-gate`: add a full-screen main-session transcript parity gate (verifying user-message background fill, welcome header, activity rows, and thinking blocks without `palette-only-colors` masking) to `storybook:check`.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation, offline backtester, and probe harness are built and default-off; enabling real token savings waits only on owner route selection and live probe approval.

   - **What is parked:** running `node tools/cached-compaction-backtest.mjs` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `cached-compaction-routes.json`.
   - **What resumes it:** answering `OQ-CC1` with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or tighten the two picker `component-chrome` accepted-diff rules](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the visual parity gate's only non-palette exceptions (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) are explicitly ratified or scheduled for chrome unification.

   - **What is parked:** either ratifying both rules as permanent `component-chrome` exceptions or aligning picker box-drawing borders across Original Pi and `pi-native-tui` so the rules can be removed.
   - **What resumes it:** answering `OQ-SB1` with Option A (keep) or Option B (unify and delete rules).
