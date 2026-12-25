---
title: "Owner decisions — rollout & visual-parity rulings"
status: in-review
stage: DESIGN
next: "Rule OQ-CC1 and OQ-SB1 — cached compaction rollout and picker chrome parity wait on them"
tags: [pi, compaction, storybook, decisions]
summary: "Active owner-gated decisions for matt-pi: selecting initial live routes for cached compaction probes and ruling on native rounded-box picker chrome versus Original Pi border parity."
vantage:
  status-chip: true
---

# Owner decisions — rollout & visual-parity rulings

**Status:** 2026-12-25. Verified against `a58b31934d`. Cached compaction and the storybook parity gates are built; two owner rulings remain open.

> **In short.** Two policy calls in `matt-pi` wait on the owner rather than engineering: which live LLM routes (if any) to probe and approve for cached compaction, and whether `pi-native-tui` should keep its rounded-box modal picker chrome or match Original Pi's inline picker borders.

**Why it matters.** Cached compaction stays default-off until the owner approves concrete route fingerprints, and the picker-border ruling governs both the two `component-chrome` rules in [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) and class-3 picker-border parity in the lockstep audit.

**Needs your ruling:** [OQ-CC1](#OQ-CC1), [OQ-SB1](#OQ-SB1).

**Reads with:** [cached-compaction.md](../reference/cached-compaction.md) (built default-off strategy, route approvals, and probe criteria), [ui-storybook.md](../reference/ui-storybook.md) (storybook gallery and parity gates), [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) (`component-chrome` rules), [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) (class-3 picker-border hold).

---

## Cached compaction route rollout

Cache-preserving compaction is built, verified by deterministic fake-provider suites, and ships default-off (`SETTINGS_DEFAULTS.compaction.cached.enabled: false` in [settings-defaults.ts](../../forks/pi/packages/coding-agent/src/core/settings-defaults.ts)). Pure eligibility planning (`planCachedCompaction`) and the offline session backtester ([cached-compaction-backtest.mjs](../../tools/cached-compaction-backtest.mjs)) perform no mutations or network I/O. Only an owner-invoked live probe sends external requests, and only the owner writes the route approvals file (`<agentDir>/cached-compaction-routes.json`, per [cached-compaction.md](../reference/cached-compaction.md)) — both Pi runtime and [cached-compaction-probe.mjs](../../tools/cached-compaction-probe.mjs) are strictly read-only on approvals.

Enabling cached compaction on real sessions requires three owner-gated steps:

1. **Backtest local sessions.** Run `node tools/cached-compaction-backtest.mjs --assume-approved` against local `.jsonl` sessions (defaulting to `<agentDir>/sessions`) to estimate eligibility rates, skip reasons, and diagnostic token/cost savings. Without `--assume-approved`, every compaction skips as `route_unapproved` until an approvals file exists.
2. **Run bounded manual live probes.** Run `node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>` on each owner-selected route and confirm its content-free pass criteria: exact serialized prefix match, reported usage with `>= 90%` cache-read ratio (`MIN_CACHE_READ_RATIO = 0.9`) after a tool-result turn, `stop` termination, zero tool calls, and nonempty fitting output.
3. **Approve passing fingerprints and enable.** Copy the probe's printed approval JSON snippet into `<agentDir>/cached-compaction-routes.json` and set `compaction.cached.enabled: true` in settings.

**What done looks like after [OQ-CC1](#OQ-CC1):**
- Under **Option A**, local backtest results inform 1–2 owner-chosen routes, each passes a manual `--live` probe, and the owner records those exact fingerprints in `<agentDir>/cached-compaction-routes.json` with `compaction.cached.enabled: true`.
- Under **Option B**, `compaction.cached.enabled` remains `false`, no live probes run, and no approval file is created.

## Picker box-drawing chrome parity

Two `component-chrome` rules in [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) are the only non-palette entries in that contract:

| Rule ID | Frame | Width | Allowed characters | Current gallery diff (`a58b31934d`) |
| :--- | :--- | :--- | :--- | :--- |
| `picker-box-chrome-pty` | `03-model-picker-search` | 120 cols | `─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, space | 1,403 diffs: 268 chrome, 181 palette, 954 unexpected |
| `resume-picker-box-chrome-pty` | `04-resume-picker` | 120 cols | `─`, `│`, `┌`, `┐`, `└`, `┘`, `├`, `┤`, space | 1,309 diffs: 266 chrome, 212 palette, 831 unexpected |

**What these rules actually govern today (verified at `a58b31934d`):**

- **Not exercised by `npm run storybook:check`.** [diff.mjs](../../tools/storybook/diff.mjs) (`--check`) diffs only Tier A formatter fixtures from [native-tui-compare-fixtures.json](../../tools/native-tui-compare-fixtures.json), which do not include `03-model-picker-search` or `04-resume-picker`. Live `/model` and `/resume` menu content and ordering are gated separately by [menu-parity.mjs](../../tools/storybook/menu-parity.mjs) (`--check`).
- **Applied only in the HTML review gallery.** [build.mjs](../../tools/storybook/build.mjs) applies both rules when comparing [pi-pty-frames.json](../../tools/storybook/pi-pty-frames.json) against [pty-frames.json](../../tools/storybook/pty-frames.json) for [index.html](../storybook/index.html). Both cards still classify as `unexpected` today because `pi-native-tui` draws rounded Lipgloss corners (`╭`, `╮`, `╰`, `╯`, absent from `match.chars`) as a modal overlay over the transcript rather than Original Pi's inline horizontal-rule layout, and [native-tui-qa.mjs](../../tools/native-tui-qa.mjs) types `"cop son"` into `03-model-picker-search` while [pi-pty-runner.mjs](../../tools/storybook/pi-pty-runner.mjs) sends only `/model`.
- **Holds open class 3 in the lockstep audit.** The lockstep parity harness ([lockstep-parity.mjs](../../tools/storybook/lockstep-parity.mjs)) carries its own empty allow-list ([lockstep/accepted-diffs.json](../../tools/storybook/lockstep/accepted-diffs.json)), and [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) keeps picker borders in class 3 ("Not settled") pending [OQ-SB1](#OQ-SB1).

**What done looks like after [OQ-SB1](#OQ-SB1):**
- Under **Option A**, `pi-native-tui`'s rounded-box modal picker chrome is ratified as an intentional native difference: both `component-chrome` rules remain in [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) (extended to cover rounded corners `╭`, `╮`, `╰`, `╯`), and the lockstep audit classifies picker borders as a settled class-1 difference.
- Under **Option B**, both `component-chrome` rules are deleted from [accepted-diffs.json](../../tools/storybook/accepted-diffs.json), and `pi-native-tui`'s picker framing is scheduled as a class-2 parity fix to match Original Pi's inline border style.

## What this does not cover

- Cached compaction's core checkpoint format, eligibility gauntlet, standalone fallback, or telemetry schema (already built and documented in [cached-compaction.md](../reference/cached-compaction.md)).
- Tier A transcript formatter parity, [menu-parity.mjs](../../tools/storybook/menu-parity.mjs) semantic menu checks, or [full-session-parity.mjs](../../tools/storybook/full-session-parity.mjs) (already gated in `npm run storybook:check` and documented in [ui-storybook.md](../reference/ui-storybook.md)).
- Active engineering work on stream-stall timeouts or lockstep dialog scenarios (tracked separately in [provider-stream-stall-timeout.md](./provider-stream-stall-timeout.md) and [native-tui-lockstep-parity-audit.md](./native-tui-lockstep-parity-audit.md)).

## Open questions

1. 💬 **OQ-CC1: Which production routes should we live-probe and approve first for cached compaction?**

   Cached compaction is built and tested offline, but remains default-off because enabling it requires owner-chosen routes and a manual live probe. Today every compaction runs standalone and re-reads the prompt without cache reuse. Approving a route spends one bounded live probe per model route and opts that exact fingerprint into cached summaries; parking it avoids live probes until compaction spend warrants enabling it.

   - **A — Backtest and live-probe top routes.** Run the offline backtester over local sessions, live-probe your top 1–2 daily-driver routes, and approve passing fingerprints in your route approvals file.
   - **B — Keep cached compaction parked.** Leave it default-off and defer live probes until compaction spend justifies enabling it.

   <!-- vantage: question id=OQ-CC1 leaning="A (Backtest and live-probe top routes) — run the offline backtest over local sessions, then live-probe one primary daily-driver route before enabling cached compaction." -->

   _Leaning:_ A (Backtest and live-probe top routes) — run the offline backtest over local sessions, then live-probe one primary daily-driver route before enabling cached compaction.

   **Answer:**
   > _(empty — fill in when decided)_

2. 💬 **OQ-SB1: Should `pi-native-tui` keep its native rounded-box picker chrome or match Original Pi's picker borders?**

   When a user opens `/model` or `/resume`, Original Pi draws an inline list between horizontal rules while `pi-native-tui` draws a rounded-box modal overlay over the transcript. Today two border-exception rules excuse straight box-drawing cells in the storybook gallery, and the lockstep parity audit holds picker borders unsettled pending this call. Keeping native chrome ratifies the rounded modal design; matching Original Pi requires rewriting native picker framing.

   - **A — Keep native overlay picker chrome.** Ratify the picker border exceptions (including rounded corners) and classify native picker borders as settled in the lockstep audit.
   - **B — Match Original Pi's picker chrome.** Delete both picker border exceptions and change `pi-native-tui`'s `/model` and `/resume` picker framing to match Original Pi.

   <!-- vantage: question id=OQ-SB1 leaning="A (Keep native overlay picker chrome) — picker rows and session lists are already verified by the menu parity gate, and the rounded modal overlay is an intentional native TUI design." -->

   _Leaning:_ A (Keep native overlay picker chrome) — picker rows and session lists are already verified by the menu parity gate, and the rounded modal overlay is an intentional native TUI design.

   **Answer:**
   > _(empty — fill in when decided)_
