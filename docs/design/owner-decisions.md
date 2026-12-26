---
title: "Owner decisions — rollout & visual-parity rulings"
status: in-review
stage: DESIGN
next: "Owner rules OQ-CC1 (test and turn on, or leave cached compaction off) and OQ-SB1 (keep or replace the native picker box)"
tags: [pi, compaction, storybook, decisions]
summary: "Active owner-gated decisions for matt-pi: whether to pay for live route tests that turn on cached compaction, and whether pi-native-tui keeps its centered rounded-box pickers or matches Original Pi's inline rules."
vantage:
  status-chip: true
design-audit:
  content-sha256: "39bba0c38d3ce4899fef14fe46ee6c7f8b6bdf6a6e3cfafc5b3f63709c99fbaa"
  open-oqs:
    - OQ-CC1
    - OQ-SB1
---

# Owner decisions — rollout & visual-parity rulings

**Status:** 2026-12-26. Verified by reading the code at `29b3c49011`. Cached compaction and the storybook parity gates are built; two owner rulings remain open.

> **In short.** Two calls in `matt-pi` belong to the owner, not to engineering: whether to spend live requests turning on cached compaction, and whether `pi-native-tui` keeps its own picker look.

**Why it matters.** Until the first is ruled, every compaction re-reads its prompt without cache reuse. Until the second is ruled, picker borders stay an unsettled difference in the lockstep audit, so its picker scenarios cannot pass.

**Start at [Open questions](#open-questions).** Each question stands on its own; the sections before it hold the evidence.

**Needs your ruling:** [OQ-CC1](#OQ-CC1), [OQ-SB1](#OQ-SB1).

**Reads with:** [cached-compaction.md](../reference/cached-compaction.md) (built default-off strategy, route approvals, and probe criteria), [ui-storybook.md](../reference/ui-storybook.md) (storybook gallery and parity gates), [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) (`component-chrome` rules), [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) (class-3 picker-border hold).

---

## Why these two wait for the owner

Existing project rules reserve both calls, so a designer cannot settle either one:

- **Cached compaction.** A route is eligible only through an approval record the owner writes, and only the owner starts a live probe ([invariants](../reference/cached-compaction.md#invariants-and-one-writer-rules)). Leaving it off needs no action.
- **Picker look.** The parity contract, tightened in commit `288197997a`, accepts no text or layout difference "without explicit owner-approved per-case entries in `accepted-diffs.json` backed by a storybook comparison". The two picker rules name `storybook-maintainers` as `owner` and record no owner approval.

These question ids are local to this document. The [cached compaction reference](../reference/cached-compaction.md#why-its-this-way) and the [status bar reference](../reference/status-bar.md) each have a settled ledger row that reuses one of the same ids for an unrelated decision.

### What waits for each answer

The questions are independent: answering one releases its own work and leaves the other open.

| Question | In force until answered | Waits for the answer |
| :--- | :--- | :--- |
| [OQ-CC1](#OQ-CC1) | `compaction.cached.enabled` stays `false`; every compaction runs the ordinary way | The probe fix ([D1](#decision-ledger)), the backtest, live probes, and approvals |
| [OQ-SB1](#OQ-SB1) | The centered rounded box stays, both `component-chrome` rules stay as they are, and the lockstep audit keeps picker borders in class 3 | Any change to the picker frame, those two rules, or that class |

- **What counts as an answer:** the owner choosing an option, in the **Answer** block or in a dated message. A note that only restarts a run chooses nothing, and a leaning is a recommendation, not a default.
- **While a question is open, nothing is built for it.** An implementer does not act on the leaning.
- **Choosing A for [OQ-CC1](#OQ-CC1) needs no model name** ([D3](#decision-ledger)). It releases the probe fix and the backtest, which covers every route found in local sessions. Live probes wait until the owner names a route.

## Cached compaction route rollout

Terms used here:

- **Cached compaction** builds the summary by continuing the last live request, so the provider can serve most of the prompt from its cache.
- **Route** is one exact provider and model selector, including its base URL and routing settings.
- **Build id** identifies one compiled Pi. It is a hash of the compiled output, so it changes when a rebuild changes that output.

The feature ships off (`compaction.cached.enabled: false` in [settings-defaults.ts](../../forks/pi/packages/coding-agent/src/core/settings-defaults.ts)). Turning it on for one route takes four steps, in order:

1. **Fix the probe's build id** ([D1](#decision-ledger)). Without this, step 4 has no effect on an installed Pi.
2. **Backtest local sessions.** The owner runs `node tools/cached-compaction-backtest.mjs --assume-approved`. It reads `<agentDir>/sessions`, sends nothing, and reports eligibility, skip reasons, and estimated savings per route. If no route shows eligible compactions, stop here. Otherwise the owner uses the report to name one or two routes, unless they already have.
3. **Probe each chosen route.** The owner runs `node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`. A normal run sends about four small requests. It passes on an exact prefix match, a cache-read ratio of at least 90% after a tool result, a `stop` ending, no tool calls, and a nonempty summary that fits.
4. **Approve and enable.** The owner copies the printed record into `<agentDir>/cached-compaction-routes.json` and sets `compaction.cached.enabled: true`.

A failed probe approves nothing: that route stays on ordinary compaction.

### Approvals are tied to one Pi build

> [!WARNING]
> **A record printed by today's probe does not work on an installed Pi.** [cached-compaction-probe.mjs](../../tools/cached-compaction-probe.mjs) loads Pi's TypeScript source, where [runtime-build.ts](../../forks/pi/packages/coding-agent/src/core/runtime-build.ts) has no digest or commit and `version` is `"unknown"`. The record therefore says `buildId: "unknown"`. A compiled Pi reports the digest written by [stamp-runtime-build.mjs](../../forks/pi/scripts/stamp-runtime-build.mjs), and `matchRouteApproval` in [cached-route.ts](../../forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts) needs an exact match. The route is skipped as `stale_build_or_serializer`, and compaction quietly runs the ordinary way.

This was found by reading the code; no probe was run to confirm it.

**Required behavior ([D1](#decision-ledger)).** A live probe exercises the compiled Pi it is approving and prints that Pi's build id. If it cannot find a stamped build, it exits non-zero before sending any request and says why. `--fake` keeps working from source. A test must show that a printed record matches the compiled Pi it came from, and that an unstamped build is refused.

**Lasting cost.** Fixing the probe does not remove the exact-build rule. After a Pi update that changes the compiled output, each approved route falls back to ordinary compaction until the owner probes and approves it again.

### What done looks like after [OQ-CC1](#OQ-CC1)

- **Option A:** the probe fix has landed, each named route has a passing live probe, and a warm compaction on an approved route records a cached `outcome` in the telemetry instead of a skip. If the backtest shows no eligible compactions, or the owner names no route after reading it, the work ends there and the setting stays `false`.
- **Option B:** the setting stays `false`, no live probe runs, no approvals file is created, and the probe fix is not scheduled.

## Picker box-drawing chrome parity

The two frontends differ in both frame and position:

| | Original Pi | `pi-native-tui` |
| :--- | :--- | :--- |
| Frame | One horizontal `─` rule above and one below ([model-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/model-selector.ts), [session-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/session-selector.ts)) | Rounded box with side walls (`pickerOverlay.View` in [picker.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/picker.go)) |
| Position | Inline | Centered over the transcript ([app.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/app.go)) |

**One frame draws nine native pickers:** `/model`, `/scoped-models`, `/settings`, `/thinking`, `/resume`, `/theme`, `/tree`, `/fork`, and `/history`. The ruling therefore covers all nine ([D2](#decision-ledger)). The autocomplete popup and the `/session` and `/hotkeys` panel draw their own rounded boxes. They are outside this ruling unless the owner's answer names them.

### What the two exception rules do today

| Rule ID | Frame, at 120 columns | Current gallery difference |
| :--- | :--- | :--- |
| `picker-box-chrome-pty` | `03-model-picker-search` | 1,403 cells: 268 chrome, 181 palette, 954 unexpected |
| `resume-picker-box-chrome-pty` | `04-resume-picker` | 1,309 cells: 266 chrome, 212 palette, 831 unexpected |

Counts were measured at `a58b31934d`. The frames, rules, and diff code have not changed since.

- **They do not affect `npm run storybook:check`.** Its cell diff covers only the formatter fixtures. [menu-parity.mjs](../../tools/storybook/menu-parity.mjs) checks live `/model` and `/resume` content and order separately.
- **They only color cards in the review gallery**, and both cards are red (`unexpected`) anyway.
- **The lockstep audit does not use them.** It has its own empty [allow-list](../../tools/storybook/lockstep/accepted-diffs.json) and holds picker borders in class 3, "Not settled".

> [!WARNING]
> **Allowing rounded corners does not turn the gallery cards green.** A box has four corner cells, while each card has more than 800 unexpected ones. A rule accepts a cell only when both sides are listed characters, so a box edge drawn over transcript text still fails. The `/model` frames also differ in input: the native capture types a search and the Original Pi capture does not.

### What done looks like after [OQ-SB1](#OQ-SB1)

- **Option A:** both rules stay, gain `╭`, `╮`, `╰`, and `╯`, and cite the owner's ruling in `reason`. The lockstep audit moves the picker frame and its centered position to class 1, "Settled", using narrow rules for each scenario. Row text is never excused, so a scenario can still fail on other differences. The gallery cards may stay red.
- **Option B:** both rules are deleted, and the lockstep audit moves picker framing to class 2, "Defect". All nine native pickers change to inline lists between horizontal rules. The change is done when `/model` and `/resume` show no frame or position difference in the lockstep run.

## What this does not cover

- Cached compaction's checkpoint format, eligibility checks, standalone fallback, or telemetry schema ([cached-compaction.md](../reference/cached-compaction.md)).
- Relaxing the exact-build rule for approvals. That would be a new design question, raised only if repeated probing proves too costly.
- Transcript formatter, menu content, and full-session parity, which `npm run storybook:check` already gates ([ui-storybook.md](../reference/ui-storybook.md)).
- Stream-stall timeouts and lockstep dialog scenarios ([provider-stream-stall-timeout.md](./provider-stream-stall-timeout.md), [native-tui-lockstep-parity-audit.md](./native-tui-lockstep-parity-audit.md)).

## Open questions

1. 💬 **OQ-CC1: Should we test one or two of your everyday models live so compaction can reuse the prompt cache, or leave that off?**

   You are deep in a long session and run `/compact`, or Pi compacts on its own. Today Pi sends the old conversation again as a fresh prompt, at full input price. A built but disabled mode can reuse the provider's cache instead. It works only for models you have tested and approved, so someone has to decide whether that is worth doing.

   - **A — Test and turn on.** We first fix the test tool, whose approvals an installed Pi currently rejects. You then run a free offline estimate, name one or two models as `provider/model` (now, or once you see the estimate), and run about four small paid requests per model. After a Pi update that changes the build, you repeat the test or compaction goes back to full price.
   - **B — Leave it off.** Nothing changes and nothing is spent. Compaction keeps paying full input price.

   <!-- vantage: question id=OQ-CC1 leaning="A (Test and turn on) — start with one model, and stop before spending anything if the free offline estimate shows little to save." -->

   _Leaning:_ A (Test and turn on) — start with one model, and stop before spending anything if the free offline estimate shows little to save.

   **Answer:**
   > **Option A — Test and turn on** (owner ruling, 2026-12-26). Fix the probe's build-ID handling so it exercises the compiled Pi, run the free offline backtest, and proceed with live probing and enabling cached compaction.

2. 💬 **OQ-SB1: Should menus like `/model` and `/resume` in `pi-native-tui` stay as centered rounded boxes, or look like Original Pi's?**

   You type `/model` in `pi-native-tui` and a rounded box opens in the middle of the screen, over the conversation. In Original Pi the same command shows a list between two horizontal lines, in the normal flow of the page. The side-by-side comparison keeps reporting this as a difference, and only you can approve a lasting visual difference.

   - **A — Keep the centered box.** Nothing changes on screen. The comparison stops reporting the box and its position, but still reports differences in the menu's text.
   - **B — Match Original Pi.** All nine native menus that share this box, including `/settings`, `/theme`, and `/tree`, become inline lists between two lines. This means rewriting how native draws and places them.

   <!-- vantage: question id=OQ-SB1 leaning="A (Keep the centered box) — a separate check already covers what the /model and /resume menus list, so B would spend a rewrite on looks alone." -->

   _Leaning:_ A (Keep the centered box) — a separate check already covers what the /model and /resume menus list, so B would spend a rewrite on looks alone.

   **Answer:**
   > **Option B (default inline parity with Pi Core) + opt-in centered box setting** (owner ruling, 2026-12-26). By default, `pi-native-tui` renders all nine pickers inline between horizontal `─` rules to match Original Pi verbatim (zero picker-chrome exceptions in Lockstep). Keep the centered rounded box (`pickerOverlay.View`) available behind an explicit opt-in setting (e.g., `pickerStyle: "modal"` in `settings.json` / `/settings`) that activates in `pi-native-tui` and gracefully falls back to inline in Original Pi / non-native mode without patching upstream Pi Core selectors.

## Decision Ledger

All rows are designer decisions, not owner rulings. The owner may overturn any of them.

| ID | Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| D1 | A live probe exercises the compiled Pi it approves, prints that build's id, and refuses to start without a stamped build. Scheduled only if [OQ-CC1](#OQ-CC1) is answered A. | 2026-12-26 | [Approvals are tied to one Pi build](#approvals-are-tied-to-one-pi-build) | — |
| D2 | The picker ruling covers the frame and position of all nine pickers that share `pickerOverlay.View`, not only `/model` and `/resume`. | 2026-12-26 | [Picker box-drawing chrome parity](#picker-box-drawing-chrome-parity) | — |
| D3 | Choosing A for [OQ-CC1](#OQ-CC1) does not require naming a route. The probe fix and backtest go ahead; no live probe runs until the owner names one. | 2026-12-26 | [What waits for each answer](#what-waits-for-each-answer) | — |
