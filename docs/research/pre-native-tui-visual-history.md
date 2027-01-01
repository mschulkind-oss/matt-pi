---
title: Pre-Native-TUI Visual History & Regression Archaeology
status: current
reconciled: 2026-12-27
baseline_commit: ef81832e28
related:
  - MATT-PI-22-subagent-footer-restore-settled-requirements
  - docs/design/native-tui-lockstep-parity-audit.md
---

# Pre-Native-TUI Visual History & Regression Archaeology

This document reconciles the exact git history of `matt-pi` from the pre-`pi-native-tui` baseline (`ef81832e28`, 2026-12-15 — two days before `yolo-packs/pi-native-tui/` was introduced in `5314df374b` on 2026-12-17) through today. It explains what worked well for weeks, the exact commits that regressed two high-visibility surfaces (the below-editor subagent footer and the `Resumed at ...` session lifecycle marker), and why existing golden tests failed to catch either regression.

## Chronological Eras

| Date | Commit | Milestone / Change | Visual Impact |
| :--- | :--- | :--- | :--- |
| 2026-12-15 | `ef81832e28` | Initial standalone `matt-pi` import from `dotfiles` (**golden pre-native baseline**) | Full 13-point `Background work` fixed-column roster (`DEFAULT_MAX_ROWS = 20`, 1 Hz shared pulse, `lower-panel-navigation.v1`, running-first ordering, combined overflow row); `Resumed at ...` rendered through `CompactTranscriptComponent` (dim/muted compact entry, never default assistant white). |
| 2026-12-17 | `5314df374b` | First `yolo-packs/pi-native-tui/` commit | Go TUI host introduced alongside Original Pi Core. |
| 2026-12-17 | `a87b0e644d`, `ed5add9400` | Semantic primitives introduced | Early semantic surface wiring; `fleet-status.ts` still retained its pre-native widget path. |
| 2026-12-20 | `7ee1752468` | `feat(pi-subagents): migrate fleet-status and fleet-roster to SemanticNode (s4c)` | Replaced the rich `fleetRosterLine` widget with a `SemanticNode` tree. |
| 2026-12-20 | `f84d9765ef` | `refactor(pi-subagents): clean-room rebuild on upstream v0.91.0 with isolated src/matt-pi modules` | **Major regression:** Reverted `forks/pi-subagents/src/tui/fleet-status.ts` to upstream v0.91.0 (`MAX_AGENT_ROWS = 6`, `REFRESH_MS = 500`, chronological sort, direct `onTerminalInput`, separate overflow rows) and wired it to `src/matt-pi/fleet/semantic-surface.ts` with mismatched field names (`assignment`/`activity`/`counters` vs. `task`/`description`/`displayLabel`/`modelThinking`/`tokens`), collapsing the live footer to barren `▾ workflow running / • worker running`. |
| 2026-12-20..24 | `CustomEntryComponent` communication bypass | Added `!this.isCommunication()` guard to `CompactTranscriptComponent` path in `forks/pi/packages/coding-agent/src/modes/interactive/components/custom-entry.ts` | **Major regression:** `extensions/session-lifecycle.ts` declared `disposition: "communication"` and returned raw unstyled `[text.slice(0, width)]`. Bypassing `CompactTranscriptComponent` exposed raw unstyled text in default assistant-response color! |
| 2026-12-24 | `85f25bbc42` | Enabled `session-lifecycle.ts` under RPC (`ctx.hasUI`) | Brought the now-unstyled `Resumed at ...` text into `pi-native-tui` too. |
| 2026-12-27 | `75589253a9` | Styled `Started`/`Resumed`/`Forked at ...` explicitly as dim `─── <label> ───` | Restored unmistakable dim system-divider appearance identically in both Pi Core and `pi-native-tui` (29/29 Lockstep PASS). |
| 2026-12-27 | `3a41950cc7`, `8fdd27c5fc`, `4ca915332d` | Restored `fleet-roster.ts` widget, filtered `[prompt redacted]`, added live 120×36 PTY test | Restored fixed-column `Background work` columns (#1–#6 of `MATT-PI-22`) and added real-RPC PTY verification. |
| 2026-12-27 | `MATT-PI-22` (in progress) | Full reconciliation with `dotfiles` dossier (`mschulkind/dotfiles@512395fadc`) | Restoring remaining #7–#13 gaps (`DEFAULT_MAX_ROWS = 20` / `null` uncapped, single combined overflow row, running-first ordering, reasoned attention explanations, cycle-safe recursive descendants, `pi.lower-panel-navigation.v1`, shared 1 Hz `fleet-clock.ts` pulse, and aligned `semantic-surface.ts`). |
| 2026-12-27 | `DOTFILES-57` reconciliation | Restored post-Oct-10 settled rules excavated from `mschulkind/dotfiles@28703c73be` | Zero-TTL immediate hiding of completed/terminal subagents (unless `needs_attention` or carrying live descendants), full suppression/flattening of redundant `workflow` / `Workflow` wrapper & phase rows in the passive roster, frozen clocks on restored unproven runs (`restoredAt`), immediate foreground child start/finish refresh, `renderVersion()` widget caching, and requested model display names on nested rows. |

---

## Deep Dive 1: Below-Editor Subagent Footer (`MATT-PI-22`)

### What worked at `ef81832e28` (2026-12-15)
At `ef81832e28`, `forks/pi-subagents/src/tui/fleet-status.ts` already implemented the complete 13-point October 6–12 owner contract documented in `mschulkind/dotfiles` (`docs/pi/subagent-footer-requirements-archaeology.md` at `main@512395fadc`) and filed in `MATT-PI-22-subagent-footer-restore-settled-requirements`:

- `DEFAULT_MAX_ROWS = 20` (configurable, `null` = uncapped, bounded by `fleetPhysicalRows` screen safety).
- `REFRESH_MS = FLEET_CLOCK_MS` via `subscribeFleetPulse` (shared 1 Hz display pulse, not 500 ms per-instance `setInterval`).
- `registerLowerPanel` / `hasNextLowerPanel` from `lower-panel-navigation.ts` (`pi.lower-panel-navigation.v1`: Down arrow from empty editor visits background tasks → subagents → `tillr` lanes).
- Fixed-width metadata-first columns (`fleetRosterLine`) separated by `│` from trailing assignment/activity, `C2a` liveness cell (`5c` right-aligned progress age + `9c` spelled activity name), left-elided requested model display name, `↓` output tokens + context window.
- Running-first ordering (`running/active` → `needs attention` → `finished/failed/stale`, terminal wrapper with live child counts as running).
- Single combined overflow row (`↑ N more · ↓ M more`) for stable vertical geometry.
- Reasoned attention explanations in severity order (`FLEET_ATTENTION_REASON_ORDER`).

### Post-Oct-10 Settled Rules Excavated in `DOTFILES-57` (`mschulkind/dotfiles@28703c73be`)

A second archaeology pass in `DOTFILES-57` (`mschulkind/dotfiles@28703c73be`) excavated five post-Oct-10 commits whose settled rules had also been dropped during the `f84d9765ef` clean-room rebuild:

| Date | `dotfiles` Commit | Settled Rule |
| :--- | :--- | :--- |
| 2026-10-15 | `43de30c7ff` | **Zero-TTL terminal hiding & passive workflow history pruning:** Hide completed/terminal jobs immediately unless `activityState === "needs_attention"` or carrying current descendants; prune completed steps inside active jobs, `workflow-phase` checklist lines, successful `kind: "workflow"` history (`done` + `pass` + not stale / non-graph `complete`/`completed` without attention), and completed nested rows. |
| 2026-10-16 | `939fc6279f` | **Workflow-wrapper suppression & restored unproven runs:** Suppress redundant `workflowWrapper` rows in the passive below-editor surface (promoting active children to top-level peer rows with zero leading `├`/`└` tree gutter and never emitting a placeholder row for a bare `mode: "workflow"` job); never tick live timers on disk-restored runs (`restoredAt`) until a newer `updatedAt` or `heartbeatAt` proves liveness. |
| 2026-10-17 | `43d32b594f` | **Requested model display names:** Always resolve nested and step model cells via `resolveModelDisplayName` preferring `requestedModel`, never displaying raw provider-prefixed or gateway-resolved IDs. |
| 2026-10-28 | `8477239ced` | **Immediate foreground child refresh:** Notify Fleet immediately on foreground child start/finish (`notifyForegroundChildChange`) rather than waiting for the 1 Hz display pulse. |
| 2026-11-25 | `040137b448` | **Widget `renderVersion()` caching:** Expose `renderVersion()` on `SubagentFleetStatus`'s registered widget and bump it only when `lastRenderKey` changes or `invalidate()` fires so editor typing does not re-render Fleet on every keystroke. |

**Exact passive-roster suppression & zero-TTL rules (permanent contract):**
1. `collectFleetStatusEntries(state, fullInventory = false)` builds `currentJobIds` excluding terminal statuses (`complete`, `completed`, `failed`, `stopped`, `rejected`, `partial`) immediately unless `job.activityState === "needs_attention"` or `jobHasCurrentDescendants(job)` (keeping unreadable records via `catch` and retaining ancestor `workflow` jobs of any current job / foreground control so active children stay linked). Inside retained jobs, `complete`, `completed`, and `stopped` steps are excluded unless flagged `needs_attention` (or single-step job `needs_attention`) or carrying current nested work (`nestedWorkIsCurrent`).
2. Passive below-editor surfaces (`renderFixedRoster` and `buildFleetSemanticTreeNode`) suppress all `workflowWrapper` rows, promoting active children directly to top-level peers with zero leading tree gutter, hide bare `mode: "workflow"` jobs with no materialized children, always hide `workflow-phase` rows (`├ Workflow ...`), hide `kind: "workflow"` rows matching `isSuccessfulWorkflowHistory`, and hide completed nested rows unless `attention` is set (showing `controllerContext` nested rows only when `currentContext === true`).

### Why our golden tests missed the regression
1. **`tools/storybook/semantic-goldens.json` tested synthetic mocks, not live producers:** Its fixture passed `{ assignment, activity, counters }` directly into `buildFleetSemanticTreeNode()`, so it never noticed that `collectFleetStatusEntries()` in `fleet-status.ts` actually produced `{ task, description, displayLabel, modelThinking, tokens }`.
2. **No live `pi-subagents` scenario existed in `npm run storybook:lockstep`:** Lockstep ran 29 scenarios without `forks/pi-subagents` loaded, so the barren `▾ workflow running / • worker running` output never failed CI.
3. **Permanent prevention:** `tests/tools/subagent-roster-pty.test.mjs` (`4ca915332d`) now drives real `pi-native-tui` ↔ real `pi --mode rpc` ↔ real `forks/pi-subagents/index.ts` in a 120×36 PTY and asserts exact cell-level column alignment while forbidding barren `▾ workflow running / • worker running` and `PI_SUBAGENT_ASYNC_JSON:`.

---

## Deep Dive 2: `Resumed at ...` System Marker Styling

### Why it was NOT default assistant color before `pi-native-tui`
At `ef81832e28`:
1. `extensions/session-lifecycle.ts` returned unstyled plain text (`[text.slice(0, width)]`), while also registering `registerEntryHints` (`{ label: describe(facts), status: "info" }`) and `registerEntryActivity` (`{ disposition: "communication", origin: "extension", reason: "infrastructure" }`).
2. `CustomEntryComponent.render()` (`forks/pi/packages/coding-agent/src/modes/interactive/components/custom-entry.ts:130`) checked:
   ```ts
   if (!this._expanded && policy.mode === "compact") {
     this.compact.setData({ identity: this.entry.customType, status: "info", hints: this.hints.hints }, policy.maxLines);
     return this.compact.render(width);
   }
   ```
   Because `compact` mode ran unconditionally for collapsed entries, `Resumed at ...` rendered through `CompactTranscriptComponent` (muted/dim info styling) rather than calling the raw unstyled renderer.
3. A later `CustomEntryComponent` refactor added `!communication` to that guard (`if (!this._expanded && !communication && policy.mode === "compact")`) so communication entries wouldn't collapse into `CompactTranscriptComponent`. That change accidentally bypassed `CompactTranscriptComponent` for `session-lifecycle-v1` and rendered `session-lifecycle.ts`'s raw unstyled string directly in default white assistant-response color!

### Why our golden tests missed it
- Lockstep compared Pi Core vs. `pi-native-tui` *at the same drifted HEAD*: because Pi Core had already broken `CustomEntryComponent`'s styling of `session-lifecycle-v1`, matching Pi Core cell-for-cell faithfully replicated the unstyled white text!
- **Permanent fix (`75589253a9`):** `extensions/session-lifecycle.ts` now styles `Started`/`Resumed`/`Forked at ...` explicitly using `theme.fg("dim", "─── <label> ───")` (matched identically in `transcript_blocks.go`), so it never depends on `CompactTranscriptComponent` fallback styling and stays unmistakably dim in both Core and Native.

---

## Reconciliation Rule Going Forward

1. **Always check `ef81832e28` (2026-12-15) before assuming a current Pi Core render is the intended design:** Core-vs-Native lockstep prevents *divergence* between Core and Native, but cannot detect a regression that was introduced into `forks/pi` or `forks/pi-subagents` after `ef81832e28`.
2. **Never accept mock-payload goldens as proof of extension UI health:** Every visual extension surface (`pi-subagents`, `session-lifecycle`, `pi-background-tasks`, `compaction` multi-frame lifecycle) must be verified end-to-end through real `rpc-mode` into `pi-native-tui` on real VT cells.
