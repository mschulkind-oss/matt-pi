---
title: "Owner decisions — rollout & visual-parity rulings"
status: in-review
stage: DESIGN
next: "Rule OQ-CC1 and OQ-SB1 — cached compaction rollout and picker chrome parity wait on them"
tags: [pi, compaction, storybook, decisions]
summary: "Active owner-gated decisions for matt-pi: selecting initial live routes for cached compaction probes and reviewing the two component-chrome exceptions in tools/storybook/accepted-diffs.json."
vantage:
  status-chip: true
---

# Owner decisions — rollout & visual-parity rulings

**Status:** 2026-12-25. Verified against `6a72be1037`. Cached compaction and the visual parity storybook gate are built; two owner rulings remain open.

> **In short.** Two policy calls in `matt-pi` remain gated on the owner rather than engineering: which live LLM routes (if any) to probe and approve for cached compaction, and whether to ratify or remove the two picker-chrome exceptions in the storybook parity gate.

**Why it matters.** Cached compaction stays default-off until the owner approves concrete route fingerprints, and the storybook parity gate carries two unratified 120-column picker border exceptions that also hold open class-3 picker-border parity in the lockstep audit.

**Needs your ruling:** [OQ-CC1](#OQ-CC1), [OQ-SB1](#OQ-SB1).

**Reads with:** [cached-compaction.md](../reference/cached-compaction.md) (built default-off strategy and probe criteria), [ui-storybook.md](../reference/ui-storybook.md) (visual parity gate), [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) (live `component-chrome` rules), [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) (class-3 picker-border note).

---

## Cached compaction route rollout

Cache-preserving compaction is built, tested via deterministic fake-provider suites, and ships default-off (`compaction.cached.enabled: false`; see [cached-compaction.md](../reference/cached-compaction.md)). Eligibility planning (`planCachedCompaction`) and the offline session backtester (`tools/cached-compaction-backtest.mjs`) are pure/read-only. Only an owner-invoked live probe sends external requests, and only the owner writes `cached-compaction-routes.json` (runtime and probe are strictly read-only on approvals).

Enabling cached compaction on real sessions requires three owner-gated steps:

1. Run the offline backtester (`node tools/cached-compaction-backtest.mjs`) on local session logs to confirm expected eligibility and savings.
2. Run a bounded manual live probe (`node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`) on each owner-selected route and verify its content-free evidence (`>= 90%` cache-read ratio after a tool-result turn, `stop` termination, zero tool calls).
3. Record the passing route fingerprint(s) in `cached-compaction-routes.json` and enable `compaction.cached.enabled`.

## Picker box-drawing chrome parity

In [accepted-diffs.json](../../tools/storybook/accepted-diffs.json), two `component-chrome` rules are the only non-palette exceptions in the visual parity gate:

| Rule ID | Frame | Width | Allowed characters | Still compared cell for cell |
| :--- | :--- | :--- | :--- | :--- |
| `picker-box-chrome-pty` | `03-model-picker-search` | 120 cols | `─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, space | Picker rows, selection marker, footer hints |
| `resume-picker-box-chrome-pty` | `04-resume-picker` | 120 cols | `─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, space | Session rows, selection marker, footer hints |

They cover border-drawing and padding differences between Original Pi's Node TUI and `pi-native-tui`'s Bubble Tea/Lipgloss picker frames. [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) keeps picker borders in class 3 pending this ruling.

## Open questions

1. 💬 **OQ-CC1: Which production routes should we live-probe and approve first for cached compaction?**

   Cached compaction is built and verified offline, but remains default-off because enabling it requires owner-selected production routes and a live provider probe. Today every compaction runs standalone and re-reads the prompt without cache reuse. Approving a route spends one bounded live probe per selector and opts that fingerprint into cached summaries; parking it avoids live probe setup until compaction spend warrants it.

   - **A — Backtest and live-probe top routes.** Run the offline backtest on local sessions, live-probe your top 1–2 daily-driver routes, and approve passing fingerprints in `cached-compaction-routes.json`.
   - **B — Keep cached compaction parked.** Leave it default-off and defer live probes until compaction spend justifies enabling it.

   <!-- vantage: question id=OQ-CC1 leaning="A (Backtest and live-probe top routes) — run the offline backtest on local sessions, then live-probe one primary daily-driver route before enabling cached compaction." -->

   _Leaning:_ A (Backtest and live-probe top routes) — run the offline backtest on local sessions, then live-probe one primary daily-driver route before enabling cached compaction.

   **Answer:**
   > _(empty — fill in when decided)_

2. 💬 **OQ-SB1: Should we keep or delete the two picker `component-chrome` accepted-diff rules?**

   The visual parity gate compares Original Pi and `pi-native-tui` cell for cell, except for two `component-chrome` rules covering 120-column `/model` and `/resume` picker borders. Today those two rules allow box-drawing and padding differences while still checking every row, selection marker, and footer hint cell for cell. Keeping them ratifies two narrow border exceptions permanently; deleting them requires aligning picker border drawing across both TUIs.

   - **A — Keep both rules.** Ratify `picker-box-chrome-pty` and `resume-picker-box-chrome-pty` as permanent 120-column `component-chrome` exceptions in [accepted-diffs.json](../../tools/storybook/accepted-diffs.json).
   - **B — Unify borders and delete both rules.** Align picker box-drawing chrome between Original Pi and `pi-native-tui` so both 120-column frames pass as `palette-only` or `identical`.

   <!-- vantage: question id=OQ-SB1 leaning="A (Keep both rules) — both rules are scoped to 120-col PTY picker borders while picker rows, selection markers, and footer hints are still compared cell for cell." -->

   _Leaning:_ A (Keep both rules) — both rules are scoped to 120-col PTY picker borders while picker rows, selection markers, and footer hints are still compared cell for cell.

   **Answer:**
   > _(empty — fill in when decided)_
