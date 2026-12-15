# Lower Fleet roster: verified source facts

This task19 slice starts from clean pi-subagents `e27d389b293f642450ae197026a1c2f95291f8d8` (13 existing patches). It does not depend on the separate proposed Pi activity API, cancellation repair, idle producer, workflow-source or supervisor-receipt classification.

## Baseline observations (not proposed behavior)

- `src/tui/render.ts` owns the async widget. Its adaptive session/cached coverage and `ui.getToolsExpanded()` already exist. Updating the mounted component avoids widget-key reordering; that alone does not prove stable height.
- `src/tui/fleet-status.ts` owns passive Fleet, input activation, prepaint and current-frame projection. It previously defaulted internally to compact, while `src/extension/index.ts` selected detailed. Compact means aggregate-only, not per-worker.
- The old constructor-only `maxAgentRows` defaulted to six, was not supplied by config, and combined with a half-terminal budget. Public config had no row ceiling.
- Supported existing runtime information is `tui.terminal.rows` and `ui.getEditorText()`. There is no exact extension-widget available-height grant. No new Pi API is used in this slice.
- Existing collection has separate own-child tool fields and linked workflow assignment/attention. Aggregate parallel tool activity is not evidence of a sibling's tool. Original artifacts and inspector routing remain authoritative.
- The reviewed screenshots `clip_1791407104.png`, `clip_1791407247.png`, and `clip_1791407670.png` show distracting automatic upper cards/trees. The newest image has a new upper cleanup wave alongside an older lower workflow: matching-looking labels are not proof of identity coverage. The precise historic flicker trigger is unverified; screenshots are not a runtime reproduction.

## Implemented seams

- `fleetStatusOptions()` is production config-to-constructor plumbing shared by index and paired tests. The public type/loader validate `fleetViewMaxRows` and the distinct roster mode.
- `fleet-roster.ts` owns width-only slot allocation and the explicitly estimated physical budget, using terminal-cell utilities and existing display sanitation.
- Fleet builds its current inventory from authoritative state plus new identities observed at async mount. The roster removes internal subtree display limits before final windowing, keeps newest owners first, and keys selection by recorded child/run identities.
- Workflow row projection carries recorded identity, role/assignment, own counters and nested children. Invalid host records receive a known-unrepresented disclosure; projection failures remain unknown/readable with raw inspection access.
- A same-UI mounted Fleet owns automatic presentation, not a claim of complete visual coverage. The async component renders no second surface. When unavailable, the existing adaptive renderer is mounted below, retaining its cache/controls/raw references.

No persistence, model/provider-facing content, execution authority, producer dialogue, raw-log content, deployment or patch-series files were changed.
