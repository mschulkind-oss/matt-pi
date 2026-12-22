---
title: "Owner decisions — rollout & visual-parity rulings"
status: in-review
stage: DESIGN
tags: [pi, compaction, storybook, decisions]
summary: "Active owner-gated decisions for matt-pi: selecting initial live routes for cached compaction probes and reviewing the two component-chrome exceptions in tools/storybook/accepted-diffs.json."
vantage:
  status-chip: true
---

# Owner decisions — rollout & visual-parity rulings

All planned engineering milestones in `matt-pi` are shipped and verified on `main`. The two open questions below are the only remaining owner-gated decisions.

## Open questions

<!-- vantage: question id=OQ-CC1 leaning="Run offline backtest on local sessions, then live-probe one primary daily-driver route (e.g. github-copilot/gemini-4-neon or anthropic/claude-sonnet) before enabling cached compaction" -->
- **💬 OQ-CC1 — Which production route(s) should we live-probe and approve first for cached compaction?**
  Cached compaction is built, tested, and default-off ([`docs/reference/cached-compaction.md`](../reference/cached-compaction.md)). Before enabling it on real sessions, we need to run `node tools/cached-compaction-backtest.mjs` on real session logs, run a bounded live probe (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`) on one or more owner-selected routes, inspect the content-free evidence (`>= 90%` cache-read ratio after a tool-result turn, `stop` termination, zero tool calls), and record the approved route fingerprints in `cached-compaction-routes.json`.
  - **Option A:** Run the offline backtest now and live-probe your top 1–2 daily-driver routes, then approve passing routes in `cached-compaction-routes.json`.
  - **Option B:** Keep cached compaction parked (default-off) for now and defer live probes until compaction spend justifies enabling it.

  _Leaning:_ Option A — run the offline backtest on local sessions, then live-probe one primary daily-driver route before enabling cached compaction.

<!-- vantage: question id=OQ-SB1 leaning="Keep both component-chrome rules scoped to 120-col PTY picker frames since picker rows, selection markers, and footer hints are still compared cell-for-cell" -->
- **💬 OQ-SB1 — Keep or tighten the two `component-chrome` accepted-diff rules in `tools/storybook/accepted-diffs.json`?**
  In [`tools/storybook/accepted-diffs.json`](../../tools/storybook/accepted-diffs.json), two `component-chrome` rules (`picker-box-chrome-pty` on `03-model-picker-search` at 120 cols and `resume-picker-box-chrome-pty` on `04-resume-picker` at 120 cols) allow box-drawing border character differences (`─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, space) between Original Pi's Node TUI and `pi-native-tui`'s Bubble Tea/Lipgloss picker frames while still comparing every row, selection marker, and footer hint cell for cell.
  - **Option A:** Approve and keep both rules as permanent `component-chrome` exceptions in `tools/storybook/accepted-diffs.json`.
  - **Option B:** Unify the picker box-drawing chrome between Original Pi and `pi-native-tui` so both rules can be deleted and the 120-col picker frames become `palette-only` or `identical`.

  _Leaning:_ Option A — keep both `component-chrome` rules scoped to the 120-col PTY picker frames since picker rows, selection markers, and footer hints are still compared cell-for-cell.
