# Lower Fleet roster: executed QA and remaining gates

Baseline: clean `e27d389b293f642450ae197026a1c2f95291f8d8`. Source-only task19; the parent owns fresh independent review and later serial patch-series integration. No live TTY, host deployment, Pi/Root export or paid/backend/platform-credential run was performed.

## Red → green

Before production edits:

```sh
node --experimental-strip-types --import ./test/support/register-loader.mjs --test test/integration/lower-roster.test.ts
```

One permanent paired-owner test ran and **failed**: supported default upper output was five physical lines at width1 instead of `[]`. After implementation the test remains in the expanded seven-case paired suite, all green. Two later permanent edge assertions also ran red (6/7 pass each): width1/2 attention was invisible, and malformed unavailable-Fleet data threw instead of exposing raw status. Both were repaired and the same seven-case suite ran green again. Additional earlier targeted runs exposed intentionally obsolete upper-revival/cap assertions; those were adapted to assert no upper plus positive lower/inspection evidence, not deleted.

## Historical passing evidence (superseded by semantic review)

Original complete offline run (preceded the final observer guard; not a landing gate):

```sh
env -i PATH="$PATH" HOME="$PWD/tmp/roster-checks/home" LANG=C.UTF-8 npm run test:all
```

- Unit: **3842 tests**,3826 pass,0 fail,16 skip.
- Integration: **1192 tests**,1184 pass,0 fail,8 skip.
- Combined runner counts:5034 tests,5010 pass,24 skip. The actual-TUI child is separately **34/34** (the previous32 retained/adapted plus two default-roster regular/fullscreen composition cases); do not double-count its nested process in the combined count.
- Seven actual paired-owner functional fixtures prove public config→production options→constructor→window; default20/high/null/cap1/MAX_SAFE_INTEGER and invalid values; latest+older plus async-only arrivals; full workflow/nested navigation and exact overflow; worker/overflow click/Enter routing; explicit mode/placement; physical multiline/narrow/zero budget; widths1/2/40/80/120, Unicode combining/CJK/ZWJ/flags and ANSI/OSC8; own-child activity/no sibling bleed; immediate foreground/nested attention; stable height/slots across9→10/99→100, tools/models/counters/timing, attention/replied-like idle transitions, repeated projection/prepaint, no-op and unchanged mount; genuine membership/resize/explicit view reflow; malformed/unrepresented disclosure and below-only adaptive fallback.
- Existing unit and integration coverage retains inspector/history, output/session/raw references, foreground/nested labels/provenance and global/local intent. Inspector **routing** is exercised with an inert callback; no live platform Inspect plugin is claimed.
- After the last complete gate, the known-foreign-session observer guard and an explicit context-refresh assertion were checked in the final focused affected run:213/213 pass across paired roster, actual-TUI wrapper, old inventory/widget/mouse regressions, Fleet unit/projection and config tests.
- `npm run typecheck` and `npm run build:pkg` passed.
- Bounded Oxlint on `src/tui/fleet-roster.ts` and `test/integration/lower-roster.test.ts` passed with no diagnostics. Whole touched-source Oxlint remains dirty (299 diagnostics across six existing files, including existing validation/type-assertion/conditional-spread conventions); no whole-file green claim or unrelated lint cleanup.
- `git diff --check` and local documentation link existence checks passed. No staged files remain after the coherent source commit.

## Failed environmental attempts (not passing evidence)

1. Initial `npm run test:all` inherited jail temp/worktree/package overrides: unit3841,3796 pass,28 fail,16 skip,1 cancelled; integration short-circuited. Two failures were changed-contract assertions, corrected; others were fixture/environment conflicts. No baseline feature repairs were made.
2. Scrubbed unit run with temp directories under the source repository:3842,3801 pass,25 fail,16 skip. The long socket paths exceeded Unix limits; non-repository fixtures were now inside Git; fake executable/host resolution also differed. Corrected the two touched projection expectations and moved ephemeral fixture roots back to ordinary short `/tmp` isolation. The subsequent scrubbed full unit and integration gates passed.

## Historical d8 four-repair production gate (superseded by follow-up review)

Four permanent real paired-owner tests were added before repair and executed against unchanged production:11 tests,7 pass,4 fail. Failures were recursive attached workflow/grandchild omission, completed-wrapper live descendant omission, global-expanded selected workflow rows not rendered/highlighted, and expanded fallback attention changing height4→5.

The repairs recursively visit/deduplicate entries and nested identities with cycle protection; retain truthful terminal ancestor context for live/attention descendants without changing owner state; use one complete tree for all view navigation/window/markers/inspection; and reserve the fallback's existing bounded full-detail budget while retaining progressive shrink behavior. The fixtures additionally check shared task aliases with distinct run IDs, disappearance only after every descendant finishes, passive late factual arrival/clear and ordinary invalidation.

After **all production repairs**, the same scrubbed short-temp `npm run test:all` command above passed:

- Unit3842:3826 pass,0 fail,16 skip,0 cancelled.
- Integration1196:1188 pass,0 fail,8 skip,0 cancelled.
- Runner total5038:5014 pass,24 skip. Actual-TUI child34/34, not double-counted.
- All eleven paired cases passed in this final gate. Affected eight-file suite217/217 also passed during repair; final typecheck/package build/new-helper-and-paired-test lint passed.

Old local nested-cap assertions now explicitly set `maxRows:6` and assert exact final-window remainder, preserving positive retained-history/own-child assertions. The missing-parent case stays top-level; completed-parent cases assert recorded terminal context alongside actual live children. The fresh fallback full-tier assertion now checks its existing10-row bound, rather than expecting a prior progressive session's two-row lock.

A six-file baseline Oxlint artifact copy from `git show e27d389b…` used the same config, plugin sources and installed binary, without checkout/restore/original source writes. Baseline295 vs original299 contains **four new** diagnostics (one config boundary `typeof`, three conditional spreads), not299 inherited. All four were repaired with a justified I/O-boundary suppression and optional-property statements. Necessary reuse renaming of a private helper also removes four inherited naming diagnostics. Final whole touched-source lint is **291 diagnostics**, all matched to baseline by file/rule/message/whitespace-normalized source span; no new own diagnostics and no whole-file-green claim.

The conventional metadata-only amendment retains the original tree exactly; functional repairs are a separate conventional fix commit. Current source fingerprint, whole review diff and exact command outputs are recorded in the parent handoff. Semantic re-review remains required before Root export.

## Two remaining visibility findings: fail-first evidence and final gate recipe

The later semantic review still blocked d8 on terminal non-workflow step descendants and full-view attention masking. This follow-up adds six permanent paired-owner families without changing/deleting the original eleven controls or the 34 real-TUI child cases:

- 32 nested-event alias/topology cases: all four modes × complete/stopped × actual production both-array projection, job-only, step-only, deep step descendants. Truthful terminal context, exact window remainder, navigation, owner inspection, immediate flag clearing and final historical removal are asserted.
- 96 metadata/view cases: three Fleet modes × passive/full × normal/tiny physical budget × all/windowed × single/workflow/foreground/nested owned `read` observation. Inventory-wide flags survive masking and scroll selection; sibling `write` does not acquire flags or `read`; height and role anchors remain stable.
- Four supplementary tests contain bounded recorded-ID alias/reference-cycle, terminal run-owned flag, narrow sanitation/cell-budget and multi-worker foreground owner/standalone inspector matrices. They are four runner tests, not separate runner counts for each internal loop.

Before production edits, the first two matrices on clean d8 ran141 tests:73 pass,68 fail (including two matrix-parent failures), zero skip/cancel. All six families also ran against a `git archive d8` artifact copy with unchanged production and the final permanent test file, real runtime peers and isolated temp preload:145 tests,73 pass,72 fail, zero skip/cancel. Every new family failed; the original eleven remained green. No checkout/restore or old-commit edit was used.

The repaired paired file subsequently passed145/145 using real peers without the integration loader. The affected suite passed350/350 before the last supplemental test/signal-cycle guard; that run is intermediate evidence, not the final gate. Final affected coverage is the same eight-file217-test control set plus134 new runner nodes, with the real-TUI child34/34 reported separately.

After all source, tests and these documents are finalized, run the isolated whole applicable suite once on the final tree:

```sh
env -i PATH="$PATH" HOME="$PWD/tmp/roster-checks/home" LANG=C.UTF-8 npm run test:all
```

Also rerun the eight affected files, typecheck, package build, bounded new-helper/paired-test lint and identical-rules baseline lint comparison. Raw final output, exact counts, production blob fingerprints, the conventional repair commit, whole e27→HEAD plus d8→HEAD review diff and the independent-review gate are recorded in the authoritative durable `lower-roster-visibility-source.md` handoff. Previous5038/217 gates are historical, not evidence for the new landing. Whole existing-file lint is not globally green; only a proved zero-new comparison is claimed.

Post-gate inspection found a terminal-owner-only refresh dependency and a missing assignment cache fact. The supervisor approved a bounded refinement and amendment only of this run's new unexported repair commit; e27/81/d8 remain immutable. Two more permanent families were first run on unchanged242 production:203 tests,145 pass,58 fail (56 child cases plus two matrix parents), zero skip/cancel. They reproduce missed late-task repaint and missed descendant-only tick without another running primary. The corrected shared-graph tick/cache and width-defined nested task reservation then passed203/203 with real peers. The tick matrix covers all four modes, all three views, passive/full, observed/missing start timestamps, one existing500ms interval, same-UI re-registration, terminal removal, no inactive repaint, disposal/clear and no restart. The late-task matrix covers all modes and both actually task-displaying passive views, stable role anchors/height and immediate arrival/clear. No historical/unknown elapsed is manufactured.

The5172-test whole gate and351-test affected gate preceding this refinement are **pre-refinement evidence**, not final landing evidence. Final affected coverage is409 runner tests; the final applicable whole gate follows all refined source/tests/docs. Its exact counts, fingerprint and raw logs belong to the durable handoff;34 real-TUI children remain separately counted.

The next acceptance steps are a fresh parent-owned read-only executable verifier, then the same semantic reviewer. Author green tests do not override either prior BLOCK or authorize Root export/deployment.

## Independent owner-attention blocker and follow-up

The fresh independent executable verifier passed409 affected runner tests, native34 separately and real-peer203, but its authorized external probe failed21 of264 checks in24 combinations:9 disclosure and12 graph-retention checks, **not21 distinct bugs**. Completed grouped controllers with own `needs_attention`/`ask` and completed `read`/`write` steps lost every flag carrier through passive history filtering. This blocked14e9 Source acceptance; prior author green gates did not cover the actual owner-only signal. The original external probe/results/logs are retained read-only and unchanged.

A permanent paired family was added **first on unchanged14e9**, before production/oracle changes:300 runner tests,203pass,97fail (96 cases plus parent),0skip/cancel. It covers parallel/chain/workflow × default/roster/compact/detailed × passive/full × normal/tiny × cap2/null; widths1/2/40/80/120, selected compact, exact current-row/remainder navigation, original `async:settled:0`, alias dedup, actual terminal state, independent `ask` and no sibling flag/tool/model/counter/elapsed smear. Fully terminal flag restoration is distinguished from fixed live-cohort flag changes.

The supervisor approved a distinct actual controller context before filtering and necessary count-only adaptations. Existing six grouped deep-step cases gain one true context row (complete3→4, parallel/chain stopped4→5, workflow stopped5→6); single deep-step stays unchanged. All original positive descendant/status/route/selection/geometry assertions remain. Two explicit maxRows6 unit fixtures retain that cap and their worker assertions via real navigation: two grouped controllers change initial hidden2→4, and one recursive grouped controller changes hidden2→3. Six rows plus navigation remains seven; scrolled positive worker assertions and exact above/below counts prove no inventory weakening.

An additional six-case family covers live grandchildren, aliased/reference cycles and flat recorded parent IDs with stable context before flag arrival. During repair it ran red (7 failed nodes including parent); the permanent assertions then passed. Final inspection extended that family with3 zero-step grouped/direct-child cases: on committed9a it failed310 nodes/306pass/4fail (3 cases plus parent); the old step-length branch restriction was then removed. Final paired coverage is310 runner nodes,107 more than14e9; affected coverage is516, with native34 children separately counted. An assertion-identical copy of the authorized24-combination probe, redirected **only** to author-owned output, passed264/264; it does not overwrite or replace independent evidence.

After all production/tests/docs are finalized, the same isolated applicable whole suite, affected/real-peer/native/type/package/new-file lint and same-rules inherited differential lint are rerun. Exact final counts, new conventional commits/final tree, unchanged-source/empty-index checks and paginatable e27→HEAD plus14e9→HEAD diffs are recorded in the authoritative durable `roster-owner-attention-source.md`. All older full/affected results are historical, not the new landing gate. Existing276 inherited lint diagnostics are not a globally green lint result.

Fresh independent executable/semantic acceptance remains required before any parent-owned Root integration/export/deployment. Inspector callbacks remain inert; physical budget remains an estimate; live TTY, platform credentials/IAM and other lanes are excluded.

## Limitations

Exact other-widget/editor allocation is not exposed by supported runtime APIs. Physical rows are an explicitly conservative estimate, not a prompt-safety guarantee with arbitrary extensions, custom editors, attachments or scrolled editor viewports. High/null stays windowed physically; zero estimated space leaves the slash inspector available. At widths1/2, even identity/remainder text truncates; no fake full visible coverage is claimed. Fresh human TTY verification remains required.

Fallback retains the existing adaptive renderer and its independent bounds below, rather than silently applying the canonical Fleet count cap. Generic activity producer12/API13/workflow source16/supervisor18 and Pi cancellation remain outside this source slice.

Independent review **blocked** the original tree on four concrete P1 findings. Author repairs and local gates below do not replace the parent-owned semantic re-review. The final handoff records the source commit fingerprint, exact changed paths and command ledger. A source commit alone deploys nothing.
