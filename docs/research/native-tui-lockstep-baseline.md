---
title: "Native TUI lockstep parity: first full baseline"
date: 2026-12-26
status: accepted
tags: [pi, tui, native-tui, storybook, parity, research]
summary: "First full run of the 29-scenario lockstep gate: 0 of 29 scenarios pass, no scenario failed to run, and two runs gave the same counts. Lists the accepted differences, the three defects fixed, and eleven differences nobody has ruled on."
---

# Native TUI lockstep parity: first full baseline

**Result: 0 of 29 scenarios pass. This is not parity.** All 29 scenarios ran to the end on both sides, and two runs in a row gave the same count for every captured screen. Three native defects found by the run are fixed. The differences that remain need a ruling before anyone changes either side; they are listed under [Not settled](#not-settled-class-3).

The [lockstep gate](../../tools/storybook/lockstep-parity.mjs) sends the same keys and scripted model replies to two programs and compares their screens cell by cell. **Core** is Pi's own interactive terminal interface. **Native** is the Go front end in [`yolo-packs/pi-native-tui`](../../yolo-packs/pi-native-tui/). The [plan](../design/native-tui-lockstep-parity-audit-plan.md#task-s9-run-the-full-gate-and-classify-every-difference) sorts each difference into one of three classes:

1. **Settled:** a design document chose native's look. A narrow rule in [`accepted-diffs.json`](../../tools/storybook/lockstep/accepted-diffs.json) accepts it.
2. **Defect:** the design asks for Core's look and native differs.
3. **Not settled:** no document decides it. No rule accepts it, and the scenario keeps failing.

## The run

| Fact | Value |
| :--- | :--- |
| Commit measured | The commit that adds this file, on top of `f6e85cb22e` (contains `29b3c49011`) |
| Core | Built from `forks/pi` in the same tree |
| Screen | 120 columns by 36 rows |
| Wall time | 32.2 s and 28.5 s |
| Scenarios that could not run | 0 in both runs |
| Screens whose count differed between the runs | 0 of 37 |
| Scenarios passed | 0 of 29 in both runs |

To repeat it, run `npm run storybook:lockstep` twice. It exits 1 while any scenario fails. Use the same `--out` directory both times: `/session` prints the session file's path, so a longer path changes the count in `C08-session-menu`.

## Results by scenario

"403 of 643" means 643 cells differ and 403 of them are not accepted by a rule. The last column names the entries in [Not settled](#not-settled-class-3) seen on that scenario's screens.

> [!NOTE]
> The counts overstate the number of separate causes. The welcome header and the `[Extensions]` list have different heights on the two sides, so every row below them is compared with the wrong row. Settling [N1](#n1-welcome-header) and [N2](#n2-extensions-list) should shrink most counts and may expose smaller differences that the shift hides now.

| Scenario | Result | Cells not accepted, by captured screen | Unsettled differences seen |
| :--- | :--- | :--- | :--- |
| `A01-welcome` | Fail | final: 403 of 643 | N1, N2, N3, N10 |
| `A02-autocomplete` | Fail | slash-list: 1243 of 1243<br>final: 912 of 912 | N1–N3, N5, N10 |
| `A03-live-thinking` | Fail | thinking-held: 643 of 873<br>text-held: 645 of 875<br>final: 689 of 929 | N1–N4, N10 |
| `A04-markdown-read-tool` | Fail | final: 737 of 977 | N1–N4, N10 |
| `A05-bash-steer` | Fail | command-running: 735 of 956<br>final: 954 of 1194 | N1–N4, N9, N10 |
| `A06-ctrl-b-background` | Fail | final: 838 of 1078 | N1–N4, N10 |
| `A07-mid-compaction-steer` | Fail | compaction-held: 1314 of 1510<br>final: 1361 of 1601 | N1–N4, N10 |
| `A08-post-compaction-footer` | Fail | final: 1340 of 1580 | N1–N4, N10 |
| `A09-retry-429` | Fail | countdown: 693 of 887<br>final: 733 of 973 | N1–N4, N10 |
| `A10-fatal-400` | Fail | final: 705 of 1003 | N1–N3, N10 |
| `B01-resume-warnings` | Fail | final: 1482 of 1722 | N1–N4, N10 |
| `B02-ctrl-o-expanded` | Fail | final: 2044 of 2343 | N1, N3, N4, N8, N10 |
| `B03-scrolled-up` | Fail | scrolled-up: 1314 of 1554<br>final: 1314 of 1554 | N1–N4, N10 |
| `B08-hide-thinking-collapsed` | Fail | final: 1214 of 1454 | N1–N4, N7, N10 |
| `B09-product-extensions-working` | Fail | working: 1562 of 1802<br>final: 1638 of 1878 | N1–N4, N10 |
| `B04-dialog-select` | Fail | final: 1770 of 1890 | N1–N4, N6 |
| `B05-dialog-confirm` | Fail | final: 1094 of 1246 | N1–N4, N6 |
| `B06-dialog-input` | Fail | final: 1447 of 1567 | N1–N4, N6 |
| `B07-dialog-editor` | Fail | final: 1507 of 1627 | N1–N4, N6 |
| `C01-resume-menu` | Fail | final: 1741 of 1745 | N1–N5 |
| `C02-model-menu` | Fail | final: 1594 of 1598 | N1–N5 |
| `C03-settings-menu` | Fail | final: 1489 of 1493 | N1–N5 |
| `C04-tree-menu` | Fail | final: 1677 of 1681 | N1–N5 |
| `C05-fork-menu` | Fail | final: 1441 of 1445 | N1–N5 |
| `C06-hotkeys-menu` | Fail | final: 2772 of 2812 | N1, N11 |
| `C07-scoped-models-menu` | Fail | final: 2037 of 2041 | N1–N5 |
| `C08-session-menu` | Fail | final: 1377 of 1617 | N1, N3, N4, N10, N11 |
| `C09-history-menu` | Fail | final: 1440 of 1450 | N1–N5 |
| `C10-theme-menu` | Fail | final: 1509 of 1513 | N1–N5 |

## Settled (class 1)

Each rule names its scenarios and the exact cells or row text it covers.

| Difference | Where | Decided in |
| :--- | :--- | :--- |
| The editor border is `═` in native and `─` in Core | All scenarios except A02 | [H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) |
| Native's bottom border carries the word `native` at each end | Scenarios where that part of the border is visible | [H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) |
| `Working...` in native, `Working` in Core | A03 | [H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) |
| Native hides the working status while an extension's stopwatch shows | B09 | [H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) |
| Core briefly replaces the footer's path line with a key hint; native does not | B02 | [H2](../design/native-tui-lockstep-parity-audit.md#h2-footer-decisions) |
| `confirm` asks for `y` or `n` in native and shows a numbered list in Core. Only the prompt text is accepted, not its box | B05 | [H8](../design/native-tui-lockstep-parity-audit.md#h8-extension-dialog-decisions) |
| Core suggests `/bug` after a fatal error; native has no `/bug` | A10 | [Parity inventory](../design/native-tui-parity-inventory.md#1-built-in-slash-commands-26-in-pi-core) |

Two more differences are settled but have no rule, because the matching rows sit at different heights and a rule would also accept unrelated text: the `esc cancel` wording in dialog hint lines ([H8](../design/native-tui-lockstep-parity-audit.md#h8-extension-dialog-decisions)), and the `[collapse]` header that native draws above an opened activity group ([activity reference](../reference/native-tui-daily-driver/activity-and-mouse.md)).

## Defects (class 2)

All three found so far are fixed in this commit, each with a Go test that failed first. None is left open.

| Defect | Seen in | Design | Fix |
| :--- | :--- | :--- | :--- |
| An automatic retry added a transcript line with the provider's raw JSON error | A09 | [H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) puts the countdown in the border | The line is gone; the border countdown stays |
| The footer used the theme's `muted` color | Every scenario | [H2](../design/native-tui-lockstep-parity-audit.md#h2-footer-decisions) asks for `dim` | It uses `dim`, and `muted` only when a theme sets no `dim` |
| A summary row for a group with only thoughts or compactions showed clock times | A07, A08 and the resumed-session scenarios | [M1](../design/native-tui-lockstep-parity-audit.md#m1-activity-rows-and-the-resting-view-setting) follows Core's summary row | Clocks come from tool calls only, as in Core |

## Not settled (class 3)

Each entry shows both screens. Long runs of spaces and border characters are shortened.

### N1: Welcome header

Core starts with a blank row, indents by one column, and shows its version. Native starts at the top edge, shows `pi`, writes `/commands` and `!bash` without a space, and adds a `session:` line when the session has a name. Colors differ too: Core draws the hints in `dim` and the logo's second row in blue and yellow; native uses `muted` and one bold accent color.

```text
Core                                                Native
(blank row)                                         ▀▀█ pi
 ▀▀█  v1.12.0                                       █▀█ escape interrupt · … · /commands · !bash · …
 █▀ █ escape interrupt · … · / commands · ! bash …  Press ctrl+shift+o to show full startup help …
 Press ctrl+shift+o to show full startup help …     (blank row)
(blank row)                                         Pi can explain its own features and look up …
 Pi can explain its own features and look up …      session: Active Main Session
```

The [compositor reference](../reference/native-tui-daily-driver/compositor-and-transcript.md#scrollable-welcome-header) does not settle this. It describes an older native header of 13 or 14 rows, with `model:` and `cwd:` lines, that the program no longer draws.

### N2: Extensions list

Core lists the loaded extensions under the header. Native shows no list.

```text
Core                                                           Native
[Extensions]                                                   (nothing)
  harness-ext.mjs, session-lifecycle.ts, task-owner-ext.mjs
```

### N3: Left edge and spacing of transcript text

Core indents assistant text, errors and notices by one column; native starts them at column 0. Core also puts a blank row before and after the `Resumed at` line, where native puts none.

```text
Core                                          Native
 All checks pass. Next step: …                All checks pass. Next step: …
(blank row)                                   Resumed at Dec 26, 2026, …
Resumed at Dec 26, 2026, …                    Warning: Could not restore model …
(blank row)
 Warning: Could not restore model …
```

### N4: Transcript text colors

These were found by matching rows with the same text, because the row shift hides them from the counts.

| Text | Core | Native |
| :--- | :--- | :--- |
| Assistant replies | The terminal's default text color | `#d4d4d4` |
| `Resumed at …` | The terminal's default text color | `#a0a0a0` (`muted`) |
| `Moved bash command to background task …` (A06) | `#8a8a8a` (`dim`) | `#a0a0a0` (`muted`) |

### N5: Pickers and autocomplete

Core lists choices in place, between horizontal lines, near the editor. Native draws a centered box with rounded corners over the transcript. Autocomplete has the same split: Core lists matches below the editor, and native puts them in a box above it. No rule covers any part of the picker box. It was an open question when this was measured; the owner has since ruled that native draws pickers inline by default ([OQ-SB1](../design/owner-decisions.md#decision-ledger)), so it is now a defect to fix. **Picker part fixed:** commit `6ea07d9ce7` draws pickers inline by default, with the centered box as the opt-in `pickerStyle: "modal"`. The follow-up commit titled `docs(native-tui): retire the picker exceptions and document pickerStyle` fixed the remaining cursor and color differences and removed the two picker-box `component-chrome` rules. The description above is the measured state. Autocomplete is still open.

```text
Core, /fork                                          Native, /fork
──────…                                              ╭──────…╮
 Fork from Message                                   │ Fork from Message  2/2           │
 Select a user message to copy the active path …     │ > Type to search...              │
──────…                                              │ ──────…                          │
  Summarize src/index.ts for the parity gate         │ ▸ Summarize src/index.ts for …   │
  Message 1 of 2                                     │   thanks, one more check         │
› thanks, one more check                             │ ↑↓ scroll · type to filter · …   │
  Message 2 of 2                                     ╰──────…╯
```

```text
Core, @ autocomplete                 Native, @ autocomplete
──────…                              ╭────────────╮
@                                    │ @notes.txt │
──────…                              ╰────────────╯
→ notes.txt      notes.txt           ══════…
                                     @
                                     ══ native ══════… native ══
```

The contents differ as well, and would still differ if the box were settled:

| Scenario | Core | Native |
| :--- | :--- | :--- |
| A02, `/` list | Starts at `settings`, 30 entries with a counter | Alphabetical from `/abort`, 6 entries visible |
| C01 `/resume` | Lists an unreadable session file; selection starts on another row | Leaves the unreadable file out |
| C02 `/model` | `Claude Sonnet 4.6 claude-sonnet-4-6 [anthropic]` | Provider and id at the left; name, context size and `reasoning` at the right |
| C03 `/settings` | 35 settings, first `Transcript presentation` | 10 settings, first `Thinking Level` |
| C04 `/tree` | Selects the newest message; rows start `• user:` | Selects the oldest message; rows start `you:` |
| C05 `/fork` | Selects the newest message; adds `Message 1 of 2` | Selects the oldest message |
| C07 `/scoped-models` | `✓ claude-fable-5 [anthropic]`, with a detail line | `[x] anthropic/claude-fable-5`, with the name at the right |
| C09 `/history` | Prints `All transcript history is already visible.` | Opens a picker of earlier prompts |
| C10 theme picker | Offers `system` and `automatic` as well as the themes | Themes only |

### N6: Extension dialogs

Core draws `select`, `confirm`, `input` and `editor` in place above the editor's position. Native draws a centered box with square corners, and leaves the command that opened the dialog in the transcript. [H8](../design/native-tui-lockstep-parity-audit.md#h8-extension-dialog-decisions) settles what the dialogs say and which keys they take, not where they sit or how they are framed.

```text
Core                                         Native
──────…                                      ┌──────…┐
 Lockstep select                             │ Lockstep select       │
 → 1) Alpha option                           │ →  1) Alpha option    │
   2) Beta option                            │    2) Beta option     │
 ↑↓ navigate  1-9 select  enter select  …    │ ↑↓ navigate  1-9 …    │
──────…                                      └──────…┘
```

### N7: Hidden thinking in the summary view

With thinking hidden, Core still draws a count row for a group that holds only thoughts, and confirms the change in a notice. Native draws neither.

```text
Core                                         Native
· activity ·   1 thought                     (nothing)
 Thinking in activity list: collapsed        (nothing)
```

The design contradicts itself about the row. [M1](../design/native-tui-lockstep-parity-audit.md#m1-activity-rows-and-the-resting-view-setting) says a group with no visible cards draws nothing. Test 5 under [M2](../design/native-tui-lockstep-parity-audit.md#m2-message-endings-hidden-thinking-and-redacted-reasoning) says the group keeps its count row even when it holds only hidden thinking.

### N8: Expanded activity view

After `Ctrl+O`, Core repeats each tool's title above its output and leaves space around it. Native puts a `│` bar beside the output, shades the row, and adds a duration and end time to thoughts.

```text
Core                                             Native
05:00:02 AM ·      thinking   Check the …        05:00:02 AM · 0ms  thinking   Check the …  05:00:02 AM
05:00:02 AM ✓ 1.0s  shell  $ wc -l …             05:00:02 AM ✓ 1.0s  shell  $ wc -l …
(blank rows)                                     │ 3 src/index.ts
 $ wc -l src/index.ts
 3 src/index.ts
```

### N9: Status label while a command runs

```text
Core      ── ⠼ Working ──────…
Native    ══ ⠙ Running bash... ══════…
```

[H1](../design/native-tui-lockstep-parity-audit.md#h1-status-indicator-decisions) allows an extension's message or `Working...`. Commit `912adbf8a4` later added the command's name on purpose, and the design was not updated.

### N10: Editor cursor

Core paints the cursor as an inverted cell in the editor. Native paints no such cell. This is one cell on each screen.

### N11: `/session` and `/hotkeys`

Core prints both in the transcript. Native opens a centered panel for each. The [daily-driver reference](../reference/native-tui-daily-driver/README.md) records the panel as native's choice (decision D12) but does not settle its contents. The two differ there: Core's `/session` includes a cache warming section that native lacks, and the shortcut lists use different groups and wording.

```text
Core, /session                               Native, /session
 Session Info                                ╭──────…╮
 Name: Active Main Session                   │ Session                              │
 Messages                                    │ Name: Active Main Session            │
 Total: 7                                    │ Messages: 7 (user 2, assistant 3)    │
 Cache Warming                               │ Tokens: 4140 total (input 3600, …)   │
 Mode: idle                                  ╰──────…╯
```

## Changes to the gate itself

These faults would have made the baseline wrong, so they were fixed before the final runs:

- **Final screens** now wait for both programs to stop working. A07 was sometimes captured while native was still finishing its turn.
- **Running times** now take a fixed width. `78ms` and `104ms` moved the word `running` by one column and changed A05's count.
- **The text color of a plain space** is ignored, because it cannot be seen.
- **Escape sequences** split across two reads are now joined, so they no longer appear as text.
- **Borders with a label** now count as borders, so A07 and A09 are compared band by band.
- **Resumed sessions** load the `session-lifecycle.ts` extension in Core, which draws the `Resumed at` line that native draws itself.

## What needs a decision

- **Owner:** nothing open. The picker box was ruled on 2026-12-26 ([OQ-SB1](../design/owner-decisions.md#decision-ledger)).
- **Design:** N1 to N4 first, because they affect the most scenarios. Then N7 and N9, where the design contradicts itself or the code. Also in [M1](../design/native-tui-lockstep-parity-audit.md#m1-activity-rows-and-the-resting-view-setting): it says an unset `restingMode` means `head-tail`, but commit `9dc168b6a6` made native use `summary`, as Core does.
