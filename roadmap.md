# Roadmap

**Reconciled:** 2026-12-24

All planned engineering milestones — unified semantic UI protocol (Tier 1 & Tier 2), visual parity storybook & `just dev`, native TUI parity & visual QA, upstream extension-point extraction / fork isolation, and native TUI main-session interaction, visual parity, live theme recoloring, and full-screen PTY gate ([native TUI daily driver reference](docs/reference/native-tui-daily-driver.md), [UI Storybook reference](docs/reference/ui-storybook.md)) — are shipped and verified on `main` (see git history and `docs/reference/`). Active engineering work and owner-gated rulings follow below in priority order.

## Active engineering

1. [Native TUI real-RPC E2E testing, chaos verification, and CI parity gate hardening](docs/design/native-tui-e2e-and-ci-hardening.md) —
   lock in visual and protocol equivalence permanently once main-session parity lands:
   - `item-native-tui-real-rpc-e2e-pty`: add an offline PTY E2E smoke suite driving real `pi-native-tui` against real `pi --mode rpc` with real workspace extensions (`footer.ts`, `runtime-inspect.ts`).
   - `item-native-tui-interactive-chaos-test`: add a deterministic seeded Go `-race` chaos test exercising interleaved streaming, resizes, scrolling, mouse hover/click/drag, pickers, and theme flips.
   - `item-native-tui-ci-storybook-gate-consolidation`: regenerate Storybook PTY captures, wire `npm run storybook:check` into CI, and consolidate the duplicate `native-tui-qa.yml` and `native-tui-visual.yml` workflows.

2. [Native TUI daily-driver streaming, shortcuts, shell mode, and quick session commands](docs/design/native-tui-daily-driver-parity.md) —
   wire up high-frequency Pi core features whose RPC commands already exist in `forks/pi`:
   - `item-native-tui-streaming-steer-and-followup`: add `Enter` steer, `Alt+Enter` follow-up, queued-message strip, and `Alt+Up` dequeue while streaming.
   - `item-native-tui-model-and-thinking-shortcuts`: add `Shift+Tab` thinking cycle, `Ctrl+T` thinking toggle, `Ctrl+P`/`Shift+Ctrl+P` model cycle, and `/thinking`.
   - `item-native-tui-direct-bash-mode`: add `!` (in-context) and `!!` (silent) direct shell execution with `bashExecution` transcript rendering and `Esc` abort.
   - `item-native-tui-quick-session-commands`: add `/copy`, `/name`, `/session`, `/export`, `/quit`, and `/hotkeys`.

3. [Native TUI power-user navigation, search, external editor, image paste, and custom keybindings](docs/design/native-tui-power-user-navigation.md) —
   close the remaining Pi core power-user parity gaps:
   - `item-native-tui-tree-and-fork-overlays`: add `/tree`, `/fork`, and `/clone` session branching overlays backed by existing RPC commands.
   - `item-native-tui-transcript-search-and-jump`: add `Ctrl+F` / `/search` in-transcript search and prompt-to-prompt jumping.
   - `item-native-tui-external-editor-and-image-paste`: add `Ctrl+G` external editor handoff (`tea.ExecProcess`) and `Ctrl+V` clipboard image paste.
   - `item-native-tui-custom-keybindings`: load `<agentDir>/keybindings.json` matching Pi core action IDs and reflect active bindings in `/hotkeys`.

## Owner rulings

1. [Select and live-probe initial production routes for cached compaction](docs/design/owner-decisions.md#OQ-CC1) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   first, because the core implementation, offline backtester, and probe harness are built and default-off; enabling real token savings waits only on owner route selection and live probe approval.

   - **What is parked:** running `node tools/cached-compaction-backtest.mjs` on local sessions, running bounded manual live probes (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`), and recording passing route fingerprints in `cached-compaction-routes.json`.
   - **What resumes it:** answering `OQ-CC1` with target route(s) or electing to keep cached compaction parked default-off.

2. [Approve or tighten the two picker `component-chrome` accepted-diff rules](docs/design/owner-decisions.md#OQ-SB1) ([accepted-diffs contract](tools/storybook/accepted-diffs.json)) —
   second, so the visual parity gate's only non-palette exceptions (`picker-box-chrome-pty` on `03-model-picker-search` and `resume-picker-box-chrome-pty` on `04-resume-picker`, both at 120 cols) are explicitly ratified or scheduled for chrome unification.

   - **What is parked:** either ratifying both rules as permanent `component-chrome` exceptions or aligning picker box-drawing borders across Original Pi and `pi-native-tui` so the rules can be removed.
   - **What resumes it:** answering `OQ-SB1` with Option A (keep) or Option B (unify and delete rules).
