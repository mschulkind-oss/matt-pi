# Roadmap

**Reconciled:** 2026-12-24

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction, visual parity, live theme recoloring, daily-driver streaming/shortcuts/shell-mode/session-commands, power-user navigation/search/external-editor/image-paste/custom-keybindings, full-screen PTY gate, real-RPC smoke suite, seeded chaos test, and single CI workflow ([native TUI daily driver reference](docs/reference/native-tui-daily-driver/README.md), [UI Storybook reference](docs/reference/ui-storybook.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI Lockstep Parity & Stream-Stall Reliability](docs/design/native-tui-lockstep-parity-audit.md) —
   complete the remaining 4 dialog lockstep scenarios and prevent stalled provider streams from wedging interactive sessions in `Working`:
   - `item-pi-provider-stream-stall-timeout`: add configurable first-byte and stream-idle timeouts to LLM provider streams in `forks/pi` so a stalled/half-open provider request (such as immediately after a mid-stream `Ctrl+Enter` abort) automatically aborts and triggers Pi's retry/fallback loop instead of wedging in `Working` forever; include regression tests in `test/agent-session-immediate-prompt.test.ts`.
   - `item-lockstep-dialog-extension-scenarios`: wire the `dialog-extension` trigger in [`tools/storybook/lockstep/scenarios.mjs`](./tools/storybook/lockstep/scenarios.mjs) for `B04-dialog-select`, `B05-dialog-confirm`, `B06-dialog-input`, and `B07-dialog-editor` so all 28/28 lockstep parity scenarios run live with zero `not-driven` states.

2. [Probe the compiled Pi that a cached-compaction approval names](docs/design/owner-decisions-plan.md#task-s1-make-the-live-probe-test-the-compiled-pi-it-approves) ([design](docs/design/owner-decisions.md#approvals-are-tied-to-one-pi-build)) —
   an installed Pi rejects the approval record today's probe prints, so the owner's rollout below waits on this.

3. [Draw native pickers inline by default](docs/design/owner-decisions-plan.md#task-s2-teach-the-picker-gates-both-marker-styles) ([design](docs/design/owner-decisions.md#picker-box-drawing-chrome-parity)) —
   all nine `pi-native-tui` pickers match Original Pi's layout, the centered box moves behind an opt-in `pickerStyle` setting, and the two picker `component-chrome` rules are deleted. It shares no code with item 2, so either can land first.

## Owner steps

1. [Roll out cached compaction on chosen routes](docs/design/owner-decisions.md#cached-compaction-route-rollout) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   ruled on 2026-12-26: test it and turn it on. After item 2 above lands, the owner runs the offline backtest, names one or two routes, probes each one live, and enables the routes that pass. The shipped default stays off.
