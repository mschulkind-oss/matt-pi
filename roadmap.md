# Roadmap

**Reconciled:** 2026-12-29

All planned engineering milestones are shipped and verified on `main` (see git history and `docs/reference/`), including:

- **Hard blocking Lockstep Core-vs-Native parity gate:** `npm run storybook:lockstep` is **29 / 29 PASS** with **zero `continue-on-error: true`** in [`.github/workflows/native-tui-visual.yml`](.github/workflows/native-tui-visual.yml).
- **Mechanical parity-gate integrity lint:** [`tests/tools/parity-gate-integrity.test.mjs`](./tests/tools/parity-gate-integrity.test.mjs) prevents re-introducing `continue-on-error: true`, whitespace-stripping parity assertions, narrow workflow `paths:` filters, or unaudited `mode === "tui"` extension guards.
- **Native TUI P0+P1 visual & interaction parity:** 1-column left margin (`outputPad = 1`), Pi Core welcome header and `[Extensions]` section, auto scrollbar, inline pickers (`pickerStyle` default `inline` with opt-in `modal`), inline extension dialogs (`select`, `confirm`, `input`, `editor`), expanded-card click/hover, clickable scroll-to-end pill, `PgUp`/`PgDn` paging, click/drag guards, and unsent queued steering/follow-up persistence across exit and resume (`unsent_queue`).
- **Platform & reliability:** unified semantic UI protocol (Tier 1 & Tier 2), UI Storybook & `just dev`, live theme recoloring, full-screen PTY gate, real-RPC smoke suite, seeded chaos test, provider stream stall timeouts (`streamFirstByteTimeoutMs` / `streamIdleTimeoutMs`), compiled-Pi cached-compaction probe verification, and single CI workflow ([native TUI daily driver reference](docs/reference/native-tui-daily-driver/README.md), [UI Storybook reference](docs/reference/ui-storybook.md), [lockstep parity audit](docs/design/native-tui-lockstep-parity-audit.md)).
- **Evergreen forks (all 6):** `pi` v1.12.0, `pi-subagents` v0.91.0, `pi-background-tasks`, `pi-manage-todo-list` v0.4.0, `pi-session-search` v1.6.1, and `pi-automode`.

## Active engineering

1. [Full-repository static audit remediation](docs/design/static-audit-remediation.md) ([plan](docs/design/static-audit-remediation-plan.md)) — 12 file-disjoint build slices (`s1`–`s12`) fixing all 237 findings (3 Critical, 65 High, 108 Medium, 61 Low) across `pi-profiler`, `pi-native-tui`, `extensions/`, `tools/` & Storybook, `hooks/`/`bin/`/CI, and custom fork code (`forks/pi`, `pi-subagents`, `pi-background-tasks`, `pi-automode`, `pi-session-search`).

## Owner steps

1. [Roll out cached compaction on chosen routes](docs/design/owner-decisions.md#cached-compaction-route-rollout) ([cached compaction reference](docs/reference/cached-compaction.md)) —
   ruled on 2026-12-26: test it and turn it on. The compiled-Pi probe fix is shipped and this step is unblocked: the owner runs the offline backtest, names one or two routes, probes each one live, and enables the routes that pass. The shipped default stays off.
