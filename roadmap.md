# Roadmap

**Reconciled:** 2026-12-24

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction, visual parity, live theme recoloring, daily-driver streaming/shortcuts/shell-mode/session-commands, power-user navigation/search/external-editor/image-paste/custom-keybindings, full-screen PTY gate, real-RPC smoke suite, seeded chaos test, and single CI workflow ([native TUI daily driver reference](docs/reference/native-tui-daily-driver/README.md), [UI Storybook reference](docs/reference/ui-storybook.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI Lockstep Parity & Stream-Stall Reliability](docs/design/native-tui-lockstep-parity-audit.md) —
   complete the remaining 4 dialog lockstep scenarios and prevent stalled provider streams from wedging interactive sessions in `Working`:
   - `item-pi-provider-stream-stall-timeout`: add configurable first-byte and stream-idle timeouts to LLM provider streams in `forks/pi` so a stalled/half-open provider request (such as immediately after a mid-stream `Ctrl+Enter` abort) automatically aborts and triggers Pi's retry/fallback loop instead of wedging in `Working` forever; include regression tests in `test/agent-session-immediate-prompt.test.ts`.
   - `item-lockstep-dialog-extension-scenarios`: wire the `dialog-extension` trigger in [`tools/storybook/lockstep/scenarios.mjs`](./tools/storybook/lockstep/scenarios.mjs) for `B04-dialog-select`, `B05-dialog-confirm`, `B06-dialog-input`, and `B07-dialog-editor` so all 28/28 lockstep parity scenarios run live with zero `not-driven` states.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation and offline backtester are built and default-off; real token savings wait on owner route selection, then on a probe fix and live probe approval.

   - **What is parked:** [fixing the probe's build id](docs/design/owner-decisions.md#approvals-are-tied-to-one-pi-build), because an installed Pi rejects the approval record it prints today; running `node tools/cached-compaction-backtest.mjs --assume-approved` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `<agentDir>/cached-compaction-routes.json`.
   - **What resumes it:** answering [`OQ-CC1`](docs/design/owner-decisions.md#OQ-CC1) with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or unify native picker box-drawing chrome](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the storybook gallery's two picker `component-chrome` rules (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) and the lockstep audit's class-3 picker-border hold are explicitly settled.

   - **What is parked:** either ratifying the centered rounded box shared by all nine `pi-native-tui` pickers (and settling its frame and position in the lockstep audit) or changing those pickers to Original Pi's inline rules and deleting both exceptions.
   - **What resumes it:** answering [`OQ-SB1`](docs/design/owner-decisions.md#OQ-SB1) with Option A (keep native overlay chrome) or Option B (match Original Pi and delete rules).
