# Roadmap

**Reconciled:** 2026-12-24

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction, visual parity, live theme recoloring, daily-driver streaming/shortcuts/shell-mode/session-commands, power-user navigation/search/external-editor/image-paste/custom-keybindings, and full-screen PTY gate ([native TUI daily driver reference](docs/reference/native-tui-daily-driver/README.md), [UI Storybook reference](docs/reference/ui-storybook.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI real-RPC E2E testing, chaos verification, and CI parity gate hardening](docs/design/native-tui-e2e-and-ci-hardening.md) —
   lock in visual and protocol equivalence permanently once main-session parity lands:
   - `item-native-tui-real-rpc-e2e-pty`: add an offline PTY E2E smoke suite driving real `pi-native-tui` against real `pi --mode rpc` with real workspace extensions (`footer.ts`, `runtime-inspect.ts`).
   - `item-native-tui-interactive-chaos-test`: add a deterministic seeded Go `-race` chaos test exercising interleaved streaming, resizes, scrolling, mouse hover/click/drag, pickers, and theme flips.
   - `item-native-tui-ci-storybook-gate-consolidation`: regenerate Storybook PTY captures, wire `npm run storybook:check` into CI, and consolidate the duplicate `native-tui-qa.yml` and `native-tui-visual.yml` workflows.

2. [Core-vs-Native Parity Sweep (Wave 5)](docs/design/native-tui-parity-inventory.md) —
   close the remaining `Match`-disposition parity gaps and lock them in with a live PTY lifecycle gate:
   - `item-native-tui-resume-hotkeys`: add `/resume` `Ctrl+R` rename, `Ctrl+D` delete, `Ctrl+N` named-only filter, and `Tab` all-folders scope toggle.
   - `item-native-tui-tree-actions`: add `/tree` filter shortcuts (`Ctrl+D/T/U/L/A`), fold/unfold, branch navigation, and `Shift+L` label support.
   - `item-native-tui-scoped-models`: add `/scoped-models` picker persisted to `settings.json` (`enabledModels`) and honored by `Ctrl+P` cycling.
   - `item-native-tui-double-esc-and-settings`: wire `Esc Esc` double-escape action (`tree`/`fork`/`none`) and add `Hide Thinking`, `Double-Escape Action`, and `Quiet Startup` toggles in `/settings`.
   - `item-native-tui-lifecycle-parity-gate`: add `tools/storybook/lifecycle-parity.mjs` + `tests/tools/lifecycle-parity.test.mjs` wired into `npm run storybook:check`.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation, offline backtester, and probe harness are built and default-off; enabling real token savings waits only on owner route selection and live probe approval.

   - **What is parked:** running `node tools/cached-compaction-backtest.mjs` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `cached-compaction-routes.json`.
   - **What resumes it:** answering `OQ-CC1` with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or tighten the two picker `component-chrome` accepted-diff rules](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the visual parity gate's only non-palette exceptions (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) are explicitly ratified or scheduled for chrome unification.

   - **What is parked:** either ratifying both rules as permanent `component-chrome` exceptions or aligning picker box-drawing borders across Original Pi and `pi-native-tui` so the rules can be removed.
   - **What resumes it:** answering `OQ-SB1` with Option A (keep) or Option B (unify and delete rules).
