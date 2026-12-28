---
title: "Owner decisions — rollout & visual-parity rulings"
status: draft
stage: DESIGN
next: "Owner ruling on OQ-SB2 (whether d5efa217dd's /history and /settings changes stand so Task s4 closes as resolved-elsewhere), then owner cached-compaction rollout steps"
tags: [pi, compaction, storybook, decisions]
summary: "Owner rulings for matt-pi: fix the probe, then test and turn on cached compaction; and draw pi-native-tui's nine pickers inline like Original Pi, with the centered rounded box behind an opt-in setting."
vantage:
  status-chip: true
design-audit:
  content-sha256: "43c82bb61189ee361b1b05e0f4b09db6d87ddeadfffe8511350c136d3d9f03cf"
  open-oqs:
    - OQ-SB2
---

# Owner decisions — rollout & visual-parity rulings

**Status:** 2026-12-28. Both questions are ruled and both builds have landed on `main` (probe fix at `71e2a9efb5`; inline pickers, `pickerStyle`, and retired picker exceptions at `edd0cc4d55`, `2502b798e5`, `6ea07d9ce7`, and `81806978cd`). Subsequent Lockstep Wave 3 parity (`d5efa217dd`) aligned `/history` with Original Pi so it prints a transcript notice instead of opening a picker. The owner's cached-compaction rollout steps remain open.

> **In short.** Cached compaction gets tested and turned on, one approved route at a time. `pi-native-tui` draws its pickers the way Original Pi does, and its centered box becomes an option.

**Why it matters.** Every compaction re-reads its prompt at full input price today, and picker framing keeps the native picker scenarios from matching Original Pi.

**The shape.** Two independent builds: a probe that tests the compiled Pi it approves, and a picker renderer with two styles, `inline` (default) and `modal`.

**Cost.** Each Pi update that changes the compiled output needs a new live probe. Native picker drawing and placement are rewritten.

**Start at [What gets built, and who does the rest](#what-gets-built-and-who-does-the-rest).**

**Needs your ruling:** [OQ-SB2](#OQ-SB2) — confirm whether Lockstep Wave 3's `/history` and `/settings` changes stand as final for Task s4.

**Reads with:** [cached-compaction.md](../reference/cached-compaction.md) (built default-off strategy, route approvals, and probe criteria), [ui-storybook.md](../reference/ui-storybook.md) (storybook gallery and parity gates), [accepted-diffs.json](../../tools/storybook/accepted-diffs.json) (the two `component-chrome` rules to delete), [native-tui-lockstep-parity-audit-plan.md](./native-tui-lockstep-parity-audit-plan.md) (how picker differences are classified), [native-tui-lockstep-baseline.md](../research/native-tui-lockstep-baseline.md) (measured picker differences today, under N5).

---

## What gets built, and who does the rest

The two builds share no code and can land in either order.

| Work | Who | Done when |
| :--- | :--- | :--- |
| Probe fix ([D1](#decision-ledger)) | Implementer | Shipped (`71e2a9efb5`); [Probe acceptance](#what-done-looks-like-for-the-probe-fix) holds |
| Inline pickers and the `pickerStyle` setting ([OQ-SB1](#decision-ledger)) | Implementer | Shipped (`edd0cc4d55`, `2502b798e5`, `6ea07d9ce7`, `81806978cd`; `/history` aligned to Core in `d5efa217dd`); [Picker acceptance](#what-done-looks-like-for-the-pickers) holds |
| Backtest, choice of routes, live probes, approvals, and enabling | Owner, after the probe fix lands | The [rollout steps](#cached-compaction-route-rollout) are complete |

**The build does not wait for the owner's steps.** An implementer never starts a live probe, writes an approval, or changes the shipped default. Only the owner starts live probes and writes approvals ([invariants](../reference/cached-compaction.md#invariants-and-one-writer-rules)).

## Cached compaction route rollout

The owner ruled on 2026-12-26:

> **Option A — Test and turn on** (owner ruling, 2026-12-26). Fix the probe's build-ID handling so it exercises the compiled Pi, run the free offline backtest, and proceed with live probing and enabling cached compaction.

Terms used here:

- **Cached compaction** builds the summary by continuing the last live request, so the provider can serve most of the prompt from its cache.
- **Route** is one exact provider and model selector, including its base URL and routing settings.
- **Build id** identifies one compiled Pi. It is a hash of the compiled output, so it changes when a rebuild changes that output.

The feature ships off (`compaction.cached.enabled: false` in [settings-defaults.ts](../../forks/pi/packages/coding-agent/src/core/settings-defaults.ts)), and that default stays. "Enabling" means the owner's own settings file ([D3](#decision-ledger)). The steps run in order:

1. **Fix the probe's build id** ([D1](#decision-ledger)). Without this, step 4 has no effect on an installed Pi.
2. **Backtest local sessions.** The owner runs `node tools/cached-compaction-backtest.mjs --assume-approved`. It reads `<agentDir>/sessions`, sends nothing, and reports eligibility, skip reasons, and estimated savings for every route it finds. If no route shows eligible compactions, stop here. Otherwise the owner names one or two routes from the report.
3. **Probe each chosen route.** The owner runs `node tools/cached-compaction-probe.mjs --live --route <provider/selectorId>`. A normal run sends about four small requests. It passes on an exact prefix match, a cache-read ratio of at least 90% after a tool result, a `stop` ending, no tool calls, and a nonempty summary that fits.
4. **Approve and enable.** The owner copies the printed record into `<agentDir>/cached-compaction-routes.json` and sets `compaction.cached.enabled: true`.

A failed probe approves nothing: that route stays on ordinary compaction. The rollout has worked when a warm compaction on an approved route records a cached `outcome` in the telemetry instead of a skip.

### Approvals are tied to one Pi build

> [!WARNING]
> **A record printed by today's probe does not work on an installed Pi.** [cached-compaction-probe.mjs](../../tools/cached-compaction-probe.mjs) loads Pi's TypeScript source, where [runtime-build.ts](../../forks/pi/packages/coding-agent/src/core/runtime-build.ts) has no digest or commit and `version` is `"unknown"`. The record therefore says `buildId: "unknown"`. A compiled Pi reports the digest written by [stamp-runtime-build.mjs](../../forks/pi/scripts/stamp-runtime-build.mjs), and `matchRouteApproval` in [cached-route.ts](../../forks/pi/packages/coding-agent/src/core/compaction/cached-route.ts) needs an exact match. The route is skipped as `stale_build_or_serializer`, and compaction quietly runs the ordinary way.

This was found by reading the code; no probe was run to confirm it.

**Required behavior ([D1](#decision-ledger)).** A live probe loads and exercises the compiled Pi it is approving, and prints that Pi's build id.

- **Which Pi.** `--pi-root <dir>` names the compiled `coding-agent` package to test, such as an installed one. Without it, the probe uses this checkout's `forks/pi/packages/coding-agent`.
- **Say it first.** Before the first request, the probe prints the package directory and its build id, so the owner can stop a run against the wrong Pi.
- **Refuse, never fall back.** If the compiled output is missing, will not load, or has no `buildDigest`, the probe exits non-zero before sending anything and says why. It never falls back to TypeScript source, a commit, or a version.
- **`--fake` keeps working from source**, needs no build, and sends nothing.

**Lasting cost.** After a Pi update that changes the compiled output, each approved route falls back to ordinary compaction until the owner probes and approves it again.

### What done looks like for the probe fix

- A test shows that a record printed for a stamped build matches that same build in `matchRouteApproval`, and does not match a build with a different digest.
- A test shows that a missing or unstamped build is refused before any request is sent.
- The existing `--fake` tests still pass without a compiled Pi.
- No test sends a live request.

## Picker box-drawing chrome parity

The owner ruled on 2026-12-26:

> **Option B (default inline parity with Pi Core) + opt-in centered box setting** (owner ruling, 2026-12-26). By default, `pi-native-tui` renders all nine pickers inline between horizontal `─` rules to match Original Pi verbatim (zero picker-chrome exceptions in Lockstep). Keep the centered rounded box (`pickerOverlay.View`) available behind an explicit opt-in setting (e.g., `pickerStyle: "modal"` in `settings.json` / `/settings`) that activates in `pi-native-tui` and gracefully falls back to inline in Original Pi / non-native mode without patching upstream Pi Core selectors.

**Picker chrome** *(coined here)* is everything a picker draws around its rows: position, rules, blank lines, title, search line, hint lines, how many rows show, and the selection and current-item markers. It does not include the words and columns inside a row.

The nine pickers at the time of the ruling were `/model`, `/scoped-models`, `/settings`, `/thinking`, `/resume`, `/theme`, `/tree`, `/fork`, and `/history`. All nine shipped inline with opt-in `modal` in `6ea07d9ce7`. Subsequent Lockstep Wave 3 parity (`d5efa217dd`) aligned `/history` with Original Pi so it prints `"All transcript history is already visible."` in the transcript and keeps the editor open rather than opening a picker, leaving eight active pickers (`/model`, `/scoped-models`, `/settings`, `/thinking`, `/resume`, `/theme`, `/tree`, and `/fork`). The autocomplete popup and the `/session` and `/hotkeys` panel draw their own boxes and do not change ([D2](#decision-ledger)).

### Inline style (the default)

Original Pi swaps its editor for the picker (`showSelector` in [interactive-mode.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/interactive-mode.ts)). Native does the same:

- **Opening** replaces the editor and its two borders with the picker, full width. Widgets, the notice line, and the footer stay where they are. The transcript shrinks to make room and stays readable above the picker.
- **Closing** puts the editor back with its draft and cursor unchanged, and the transcript regains its height.
- **Keys, mouse wheel, filtering, and precedence** over other panels do not change. Only drawing, placement, and the number of visible rows do.

Each picker copies the line order, rule color, and markers of its Original Pi component:

| Picker | Component to match | Rows shown at most |
| :--- | :--- | :--- |
| `/model` | [model-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/model-selector.ts) | 10 |
| `/scoped-models` | [scoped-models-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/scoped-models-selector.ts) | 8 |
| `/settings` | [settings-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/settings-selector.ts) | 10 |
| `/theme` | The Theme submenu inside `settings-selector.ts`, between the same two rules | 10 |
| `/thinking` | [thinking-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/thinking-selector.ts) | Every level |
| `/resume` | [session-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/session-selector.ts) | 10 |
| `/tree` | [tree-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/tree-selector.ts) | Half the terminal height, at least 5 |
| `/fork` | [user-message-selector.ts](../../forks/pi/packages/coding-agent/src/modes/interactive/components/user-message-selector.ts) | 10 messages |
| `/history` | None: Original Pi's `/history` opens no picker. Shipped inline using the `/thinking` order without its key-cycling hint ([D5](#decision-ledger)) in `6ea07d9ce7`; superseded in `d5efa217dd` to match Original Pi's transcript notice (`"All transcript history is already visible."`) with no picker | — (no picker after `d5efa217dd`) |

- **The layouts are not all alike.** `/fork` puts its title above the top rule, `/tree` has a third rule below its search line, and `/resume` uses the accent color for its rules. The component is the authority, not this list.
- **Rename in `/resume` and label editing in `/tree`** appear where the component puts them.
- **A native-only hint or function** stays available, as extra text on the component's hint line.
- **Short terminals ([D5](#decision-ledger)).** The transcript keeps at least one line. The row list shrinks first, down to one row, then blank lines go. The selected row stays visible. Resizing recomputes all of this and keeps the filter text and selection.

### Modal style (opt-in)

`pickerStyle: "modal"` draws today's centered rounded box, unchanged, over the transcript with the editor still visible behind it.

| | Behavior ([D4](#decision-ledger)) |
| :--- | :--- |
| Key | Top-level `pickerStyle` in `<agentDir>/settings.json`, the file native already reads its own toggles from ([settings.go](../../yolo-packs/pi-native-tui/src/cmd/pi-native-tui/settings.go)) |
| Values | `"inline"` (default) or `"modal"` |
| Absent | `inline` |
| Any other value | `inline`, plus one startup notice naming the key and the two accepted values. The file is not changed |
| Read | At startup. A hand edit takes effect at the next start |
| `/settings` | A "Picker style" row switches between the two. The open picker redraws at once, and the value is saved the way the other native toggles are. If saving fails, the existing "Setting applied but not saved" notice appears. After `d5efa217dd`, the row is `searchOnly` while `pickerStyle` is `"inline"` (shown when typing a filter or when `pickerStyle` is `"modal"`) |
| Scope | One setting for all active pickers |

**Original Pi needs no change.** Its settings schema allows unknown keys, and it keeps them when it rewrites the file ([settings-schema.ts](../../forks/pi/packages/coding-agent/src/core/settings-schema.ts), [settings-manager.ts](../../forks/pi/packages/coding-agent/src/core/settings-manager.ts)). It never reads `pickerStyle`, so its pickers stay inline.

### Parity rules and gates

- **Delete both `component-chrome` rules**, `picker-box-chrome-pty` and `resume-picker-box-chrome-pty`, from [accepted-diffs.json](../../tools/storybook/accepted-diffs.json). The rule class itself stays supported.
- **Add no picker-chrome rule** to the lockstep [allow-list](../../tools/storybook/lockstep/accepted-diffs.json). Until the inline style lands, picker framing is class 2, "Defect", in the lockstep audit.
- **Take the picker scenarios out of `overlay-editor-border-double-line`** in that allow-list: C01 to C05, C07, C09, and C10. It excuses native's `═` editor border showing behind the box, and an inline picker has no such border. C06 (`/hotkeys`) keeps the rule. Inline picker rules use `─` and carry no `native` badge.
- **Text differences inside rows** are still reported and never excused. They are separate defects, not part of this build.
- **[menu-parity.mjs](../../tools/storybook/menu-parity.mjs) looks for native's `▸` and `●` markers** in `/model`. It must accept the inline markers, or it will report that the picker did not open.
- **The storybook gallery** shows the inline style as native's default and labels the rounded box as the opt-in style.

> [!NOTE]
> **Lockstep reads a picker's rules as the editor's.** [normalize-diff.mjs](../../tools/storybook/lockstep/normalize-diff.mjs) treats the last two full-width `─` or `═` rows as the editor. With both sides inline, the picker is compared as the `editor` band. That is expected and needs no exception.

### What done looks like for the pickers

Shipped in `6ea07d9ce7` and `81806978cd`, with `/history` later aligned to Original Pi in `d5efa217dd`:

- With no `pickerStyle` set, each of the eight active pickers opens in place of the editor with its component's chrome, and `/history` prints Core's transcript notice with the editor open (`d5efa217dd`). Tests cover all eight active pickers at normal and short terminal sizes, plus `/history`.
- Closing a picker restores the draft text, the cursor, and the transcript height.
- With `pickerStyle: "modal"`, all eight active pickers draw today's centered box. An invalid value draws inline and shows the notice.
- Changing the row in `/settings` switches the open picker and survives a restart.
- `C01-resume-menu`, `C02-model-menu`, `C03-settings-menu`, `C04-tree-menu`, `C05-fork-menu`, `C07-scoped-models-menu`, and `C10-theme-menu` show no picker-chrome difference for the pickers they open, with both old rules gone and no new one. They may still fail on row text or on differences outside the picker.
- `/thinking` has no lockstep scenario and is covered by native tests; `/history` matches Original Pi's transcript notice after `d5efa217dd`.
- `npm run storybook:check` passes, and [ui-storybook.md](../reference/ui-storybook.md) and the [native reference](../reference/native-tui-daily-driver/README.md) describe the inline default and the setting.

## What this does not cover

- Cached compaction's checkpoint format, eligibility checks, standalone fallback, or telemetry schema ([cached-compaction.md](../reference/cached-compaction.md)).
- Relaxing the exact-build rule for approvals. That would be a new design question, raised only if repeated probing proves too costly.
- Any edit to Original Pi's selectors, or a modal style for Original Pi.
- Adding a `/history` picker or a `/theme` command to Original Pi.
- Stream-stall timeouts (removed: `provider-stream-stall-guard` retired in favor of `pi-ai`'s `httpIdleTimeoutMs` + unlimited capped backoff retries) and lockstep dialog scenarios ([native-tui-lockstep-parity-audit.md](./native-tui-lockstep-parity-audit.md)).

## Open Questions

1. 💬 **OQ-SB2: Do Lockstep Wave 3's `/history` and `/settings` changes stand as final for Task s4?**

   Commit `6ea07d9ce7` shipped Task s4 for all nine pickers. Commit `d5efa217dd` then changed `/history` to print Original Pi's status notice instead of opening a picker and made `Picker style` search-only in `/settings` while `pickerStyle` is `"inline"`. All five Task s4 criteria pass on `main`.

   - **A — Keep `d5efa217dd` and close Task s4.** Accept the eight active pickers and search-only row; close `item-owner-decisions-s4` as `resolved-elsewhere` (`6ea07d9ce7`, `d5efa217dd`).
   - **B — Reopen Task s4 for code changes.** Restore the `/history` picker, make `Picker style` always visible in `/settings`, or both.

   <!-- vantage: question id=OQ-SB2 leaning="A (Keep d5efa217dd and close Task s4) — all five criteria pass on main and /history matches Original Pi verbatim." -->

   _Leaning:_ A (Keep `d5efa217dd` and close Task s4) — all five criteria pass on `main` and `/history` matches Original Pi verbatim.

   **Answer:**
   > _(empty — fill in when decided)_

## Decision Ledger

The `OQ-` rows are owner rulings, quoted in full in the sections they link to. The `D` rows are designer decisions that the owner may overturn. These ids are local to this document: the [cached compaction reference](../reference/cached-compaction.md#why-its-this-way) and the [status bar reference](../reference/status-bar.md) reuse one each for unrelated decisions.

| ID | Decision | Date | Settled in | Built |
| :--- | :--- | :--- | :--- | :--- |
| OQ-CC1 | **Owner:** Option A, "Test and turn on". Fix the probe, backtest, then live-probe and enable. | 2026-12-26 | [Cached compaction route rollout](#cached-compaction-route-rollout) | Probe fixed (`71e2a9efb5`); owner rollout pending |
| OQ-SB1 | **Owner:** Option B by default, all nine pickers inline with no lockstep exceptions, plus an opt-in setting that keeps the centered box. | 2026-12-26 | [Picker box-drawing chrome parity](#picker-box-drawing-chrome-parity) | `6ea07d9ce7`, `81806978cd` (`/history` aligned to Core in `d5efa217dd`) |
| D1 | **Designer:** a live probe exercises the compiled Pi it approves, chosen with `--pi-root`, prints that build's id, and refuses to start without a stamped build. | 2026-12-26 | [Approvals are tied to one Pi build](#approvals-are-tied-to-one-pi-build) | `71e2a9efb5` |
| D2 | **Designer:** the ruling covers the pickers that share `pickerOverlay.View` (originally nine; eight active after `d5efa217dd` aligned `/history` with Core). Autocomplete, `/session`, and `/hotkeys` keep their boxes. | 2026-12-26 | [Picker box-drawing chrome parity](#picker-box-drawing-chrome-parity) | `6ea07d9ce7`, `d5efa217dd` |
| D3 | **Designer:** the ruling enables cached compaction in the owner's settings for approved routes. The shipped default stays off, and the owner names routes after the backtest. | 2026-12-26 | [Cached compaction route rollout](#cached-compaction-route-rollout) | Pending owner rollout |
| D4 | **Designer:** the setting is top-level `pickerStyle`, `"inline"` or `"modal"`. The owner gave this name as an example. An invalid value means inline, with a notice. | 2026-12-26 | [Modal style (opt-in)](#modal-style-opt-in) | `6ea07d9ce7` |
| D5 | **Designer:** `/history` borrows the `/thinking` layout, and short terminals shrink the row list first. (`/history` picker later superseded by Core's transcript notice in `d5efa217dd`.) | 2026-12-26 | [Inline style (the default)](#inline-style-the-default) | `2502b798e5`, `6ea07d9ce7` (`d5efa217dd` for `/history`) |
