# Producer transcript activity

Pi runtimes with the public `registerMessageActivity`, `registerEntryActivity`
and `registerToolActivity` capabilities can group existing pi-subagents producers into their transcript
activity surface. This does not create another live Fleet surface or change any
execution, attention, delivery, cancellation or wake authority.

## Async watchdog observations

Publication of an actual async `needs_attention` / `idle` event records
`details.activity` with version 1, origin `async` and reason `observation`.
The registered message provider requires that marker and validates the event.
Its label is the recorded agent plus “no observed activity”; elapsed time comes
only from recorded `elapsedMs`, never from the timestamp or a terminal frame.
Open tools/paths, recent failures, supervisor requests, goal/foreground origins,
malformed events and untyped historical messages are not observations.

The original notice, event and wake behavior remain intact. Idle publication
still marks attention; grouping does not resolve it. Original full detail is
available through the existing renderer and inspection.

## Native supervisor receipts and internal coordination

Completed native `list`, `pending`, `status` and successfully journaled `reply`
results carry version-1 operational receipt metadata. The registered provider
requires complete arguments and a nonpartial actual result. These are **receipts**,
not native call/task/progress counts. Ordinary typed errors retain error status.
Validation and pending-request resolution errors still throw; no synthetic error
result is added to make them group.

A reply file remains authoritative and is written before journaling. Successful
acknowledgment text is unchanged; the actual answer remains in the existing reply
journal. If journaling fails or is unavailable, the result is infrastructure
communication, not a routine receipt. It preserves the acknowledgment and includes
the actual delivered answer plus an honest diagnostic. No resend/retry is implied.

Typed native supervisor requests and persisted reply entries are internal
coordination, including decisions, interviews and progress updates. Their validated
identity, reason and body establish routing; names and direction arrows do not.
Message/entry activity providers fold them with the activity block while full
inspection retains the existing complete request, interview and reply renderers.
Missing or malformed typed routing data remains readable: the message/entry activity
provider returns `{ disposition: "communication", origin: "supervisor", reason: "dialogue" }`,
opting out of Pi core's default activity folding without any core type allowlist. Canonical original
messages, reply journals, agent context and attention are unchanged. Human-directed
assistant communication and actionable infrastructure diagnostics remain separate.

Public optional message/entry hints retain bounded inspection labels.
Native tool hints expose
only recorded failed/unavailable-journal diagnostics and delivered-answer excerpts.
The actual answer excerpt appears early in the bounded delivery label, once rather
than again in a summary. Default two-row compact rendering at widths 80 and 120
therefore retains the answer alongside warning and journal-failure kind even when
a long diagnostic clips. Physically narrower displays may still truncate detail.
They are bounded and sanitized **display data**, separate from activity registration:
hints cannot classify an observation/receipt or fabricate entry activity. Long
utterances may be truncated with an explicit marker; original full bodies remain
recoverable. Every compact hint `label`, `summary` and `error` is bounded to
160 UTF-16 units, including composed prefixes. Truncation preserves complete
Unicode code points and safe display text; original full-renderer limits are
unchanged. Canonical records, model context, signatures/images and copy selection
are not rewritten by presentation.

## Workflow-source folding

`pi-subagents` registers `splitWorkflowSource` (from `src/extension/workflow-source-folder.ts`)
as `H1` assistant block folder id `pi-subagents:workflow-source` through an optional
`pi.registerAssistantBlockFolder?.(...)` call. Only exact ```` ```js workflow ```` /
```` ```javascript workflow ```` fenced blocks fold; an unclosed fence folds with
`closed: false` while streaming. Pi core owns the fold/expand rendering, and a runtime
without `registerAssistantBlockFolder` displays the workflow script as ordinary Markdown.
`test/unit/workflow-source-folder.test.ts` is the regression test for this splitter.

## Roster presentation

The compact roster keeps its existing role, state, elapsed, model, counters and
assignment slots. Running uses `~` rather than redundant “running” text; queued,
completed, cancelled, warning and error states use the corresponding activity
glyph/color conventions. Identity color stays on the role, metadata is dim, and
`│` separates metadata from the remaining assignment/activity column. The visible
heading is “Background work”; `main` remains only the internal navigation key.
Inventory rows are not advertised as independent jobs. Attention and actual row
overflow/navigation remain available, including compact terminal views.

Long models elide from the left, preserving meaningful suffixes. Known thinking
levels occupy an independent subslot; arbitrary text is never guessed as thinking.
Sanitation and terminal-cell widths apply before formatting, including Unicode.
Elapsed durations use human minutes/hours without changing their observed anchor.

Counters are complete optional units: `use` is cumulative recorded input plus
output, excluding cache; the existing context glyph marks last input plus cache
read; `tools` counts starts; `turns` counts assistant message ends. They are compact
rounded display values, not billable/workflow totals. Unknown values are absent,
known zero remains zero, and a narrow slot omits whole units rather than clipping
labels or digits. Worker compaction counts are not inferred or added.

## Compatibility and verification

Registration is capability-based, not a version-floor check. Missing activity or
hint methods leave the existing ordinary paths available. Registered-but-invalid
metadata remains outside producer activity; an absent registration retains Pi's
native fallback (including generic native-tool classification where applicable).
The old installed peer declaration typecheck is **not** proof of old runtime
execution. The capability-absent runtime fixture uses the public SDK with methods masked.

Permanent disk-loader tests are in `test/peer/producer-activity.test.mjs` and
`test/peer/producer-hint-budget.test.mjs`. The latter verifies real SDK acceptance
and compact rendering at 160/161 units and beyond 512, long native dialogue and
journal-failure diagnostics, Unicode boundaries and file-backed reopening.
`test/peer/producer-default-width.test.mjs` additionally verifies default 80/120
compact disclosure and wide single-excerpt rendering. Its real read-only session-file
append requires the Core persistence-before-publication repair: failed writable open
publishes no journal, and an explicit later result after permission correction keeps
its committed parent and full reopened branch/model/serialization. Historical SDK49
defect-positive observations remain preserved evidence, not the current contract.
This does not accept unknown write/close outcomes or crash durability. These
are explicit SDK-dependent gates, separate from `test:all` and its installed/shim
peers. With an already compiled accepted public coding-agent package:

```sh
PI_SUBAGENTS_ACTIVITY_SDK=/path/to/pi/packages/coding-agent \
  node --experimental-strip-types --import ./test/support/isolated-temp-root.mjs \
  --test test/peer/producer-activity.test.mjs test/peer/producer-hint-budget.test.mjs \
    test/peer/producer-default-width.test.mjs
```

Permission-sensitive acceptance uses a fresh offline environment and dropped DAC
capabilities; see the stage evidence for its exact retained wrapper invocation.
Do not rebuild the accepted SDK to make a producer test pass. The tests exercise
bundled/unbundled public loading, real component updates and provider lifetimes,
actual file-backed native delivery/journal and async watcher publication, real
historical rebuild/local/global inspection, copy selection and persistence/reopen.
Offline sinks record actual publisher/wake intentions; they do not prove model
turn dispatch, authenticated providers or detached-child survival. Clipboard/TTY
interaction and host/installed-runtime equivalence require separate validation.
