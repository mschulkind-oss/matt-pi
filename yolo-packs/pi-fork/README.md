# pi-fork

The yolo pack that replaces the `pi` program with **upstream pi plus our patches**. It
replaces only the executable: the built-in `pi` pack still owns pi's settings, profiles,
briefing and launch behavior.

## What it contributes

One `program` contribution, `via: "source"`, with `fork_of: "pi"`:

| Field | Value |
|---|---|
| `source` | upstream `git+https://github.com/earendil-works/pi?ref=main` |
| `patch_branch` | `patch/pi` on `mschulkind-oss/matt-pi`: our changes as commits whose ancestry is upstream's, on a patch branch in this repository. A launch fetches the branch, merges the upstream release it follows into it, and builds that tree; `bin/pi-forks export` writes the same commits out as a series and moves this branch to the export. There is no committed `patches/` directory — the branch is the delivery |
| `build` | `npm ci --ignore-scripts --no-audit --no-fund && node scripts/fork-build.mjs`. The script is the series' own patch `0015`: it takes the model catalog published with this version of `@earendil-works/pi-ai` from npm (falling back to upstream's live hydrate when that version is not on npm yet), runs upstream's `build:offline`, and installs the CLI under `~/.local/share/pi-fork` with upstream's consumer-install helpers, linked at `~/.local/bin/pi` |

Its **key**, yolo's name for this patched program, is `pi-fork/pi`.

## How it follows upstream

The contribution has no `follow` key, so it follows upstream **releases**: at most hourly, at a
launch, yolo looks for the newest version tag on `main`, merges `patch/pi` into it, and builds
the result in a sealed jail. That build is what jails and Linux hosts run.

When a release does not take the series, nothing breaks. yolo keeps running the last build that
worked, and the launch line says the key is **held**, naming the patch that conflicts. There is no
`yolo pack rebase` verb any more: a series that stops applying is rebased with plain git, and the
refusal, `yolo pack status` and `yolo pack series check` print those git commands with the commits
filled in. To move it forward, rebase either:

- **in a scratch clone, from anywhere:** fetch this repository's `patch/pi`, merge the new
  upstream tag into it (or rebase the branch's own commits onto it), resolve, and land the
  result on `patch/pi`; the step-by-step procedure is the
  [fork-series-evergreen skill](../../.agents/skills/fork-series-evergreen/SKILL.md); or
- **in a lane's own checkout** `.forks/lanes/<lane>/pi` (`.forks/pi` is the shared cache: read it,
  do not edit it): merge the new upstream tag into `main`, then
  `bin/pi-forks export --lane <lane> --fork pi` and `bin/pi-forks check --lane <lane> --fork pi`.
  A converted fork has no series to write, so there the export is the ref move that makes the
  lane's `main` the delivered `patch/pi`: in the lane (what `check` reads), in the shared cache
  (what the gate's candidate is built from), and in this repository (what the locator names).

`yolo pack status` shows the good build, the newest version and what holds it.

## Where it runs

In every jail, and on a Linux host through `yolo host -- pi` and `yolo host apply --assert`.
The selection is in [`config/yolo-jail/config.toml`](../../config/yolo-jail/config.toml).

## Bedrock image tools and transcript display

GPT models on Bedrock accept ordinary user images but reject images nested in a
tool result. The adapter places tool images into labeled user-message content,
while leaving Claude and Nova's supported nested representation intact. Image
capabilities remain enabled; no image or tool result is removed from history.

Encrypted reasoning stays in the session for replay but produces no empty
placeholder in the terminal. Readable reasoning still follows the thinking
visibility setting. Consecutive compact tool calls—including shell commands,
file operations, codemode runs, todo updates, memory operations, background-task
controls/waits, and other tools—collapse into rolling counts. Ordinary background
completion and command-failure messages join that same group, with task results
counted separately from calls. Summaries lead with totals, merge file operations,
and show at most three category counts plus a count for the remaining calls.
Original components
stay in place for live updates and full expanded detail. A visible message or
nonroutine operation ends the group, with a blank line separating readable
content from activity on both sides. Useful thinking and assistant, user,
background, and subagent messages retain that separation. **Ctrl+O toggles plugin
details** without opening summarized tools; in inspection it toggles list/full
and plugins together. **Distinct Ctrl+I or Alt+I toggles summary/list**, returning
full to summary while leaving plugins unchanged. Ambiguous Ctrl+I remains
Tab/autocomplete. **Ctrl+Shift+O opens all details**; bindings are configurable.
Closed list rows have no gaps
between them; blank lines remain around the whole block. New activity inherits
the view.

In fullscreen mode, click a summary to inspect only that block's list; other
blocks keep their view. Click an item header to open only that item's details.
List rows align type labels, descriptions, and
operation status metadata. Producer progress sits beside the description (for
example, `Todos · 3/4`), not at the far-right status. Accent-colored labels and controls plus normal-brightness
descriptions distinguish inspection from subdued summaries. Built-in inspection
descriptions use the available terminal width rather than stopping at the compact
label's 160-code-unit limit. Producers retain up to 4096 UTF-16 code units of
sanitized inspection text; safety and width clipping both show an ellipsis.
Resize reveals more cached text without another producer call. Compact labels
and their data budget stay unchanged; unknown tools and redacting overrides
retain their disclosure boundaries. A plain body click
closes an expanded item; drag selection, links, and modified clicks keep their
existing behavior. There are no per-item open labels or close footers. Locally
inspected blocks keep a whole-block collapse control. Global keyboard-expanded
views omit count/collapse headers, and keyboard changes clear local choices.
Incomplete nested-call records remain labeled on the first item row. Live rows
show observed elapsed time and
freeze at completion; older rows without recorded duration show no invented
zero. A readable thinking row follows the same rule: its start is the request
start (so redacted thinking that never emitted a start still has one), it runs
while it streams, and it freezes at its own thinking_end. Recorded nested calls
retain their real arguments, outputs, and timing;
missing historical records are explicit rather than reconstructed.

Fenced code bypasses the assistant's outer prose padding as well as the fence's
extra indentation; list/quote/source indentation stays intact in multiline copies.
Compaction and branch maintenance use quiet expandable rows, not filled boxes.
The Boolean extension expansion API still selects full/summary. User messages
have one transcript-owned neutral boundary row, with OSC133 terminal prompt
markers preserved; only prompt content uses the prompt background.

Routine calls are counted regardless of exit status, including single calls.
Failures and warnings remain in the agent's original results and expanded detail;
they do not break out as separate alerts. No command text or exit code is parsed
to decide whether an outcome is harmless. The agent explains consequences in
readable messages. Subagent list, guide, model, status, resume, stop, and interrupt
receipts also join the
activity group instead of opening large administrative panels. Successful asynchronous subagent launches join activity as expandable launch
acknowledgments, not large plan cards. Synchronous worker output, actual exchanges,
explicit readable tool exceptions, and background/subagent
notification messages with actual output stay separate from activity. Trigger-only
watch wakeups count as activity, including older records with exact matched-byte
ranges; output-bearing updates remain readable. Spawn, timeout, recording,
and unknown lifecycle failures retain their readable notices rather than joining
ordinary exit counts. Extension-generated scheduling prompts carry explicit
visibility metadata: their raw/model-facing content and prompt hooks remain,
but no fake user-message card appears in the live or replayed terminal. Identical
human-authored text is not hidden. Old records without that metadata stay intact.
Unknown tool calls get generic counts without exposing their names, arguments,
or results. Transport failures and substantive notices retain their own
presentation.

The local API-performance recorder persists uninstrumented-route gaps and exposes
them in its health counters. Those routine limitations do not write directly into
the terminal; actual dropped records and disk failures still warn. Hiding a notice
does not claim that Bedrock request-attempt instrumentation exists.

## Native transcript history after compaction

Patches 0033–0034 render the complete selected session branch rather than the compacted entry slice used for model requests and preserve activity-detail hover across renderer-owned ANSI backgrounds. Earlier human-visible messages therefore remain scrollable through compaction without restoring old reasoning or tool payloads to model context. See native transcript history for scope, tests, and live checks before rollout.

Patch 0034 fixes hover for generic/default-shell detail renderers that contain their own ANSI backgrounds and resets. It pads detail lines to the visible width and re-applies the selected background after each SGR sequence, while preserving foreground styling, printable text, and OSC 8 hyperlinks. Pointer leave restores the original rendering and does not change mouse routing. This does not implement the proposed sampled head/tail view. See native transcript history for scope, tests, and live checks before rollout.

## Immediate prompt steering

Patch 0035 adds configurable `app.message.sendNow`, defaulting to `ctrl+enter`. A nonempty draft interrupts the current parent turn/tool after cleanup, then takes priority over older queued prompts. With an empty editor it promotes one queued user prompt, preferring steering over follow-up. It preserves queued message objects, attachments, and display metadata, leaves other user/internal messages queued, and does not cancel detached background work. Normal auth, `before_agent_start`, compaction, and context-fit checks still apply.

Patch 0036 repairs cancellation and startup races: clearing/dequeuing invalidates detached queue snapshots, so canceled input cannot be restored later. Escape recognizes a pending preflight, returns draft/queued text to the editor, and aborts the immediate parent operation. Ordinary prompt starts are serialized across immediate preflight; only a run acquired by Agent owns lifecycle cleanup and `agent_settled`. See immediate prompt steering for the cancellation behavior and acceptance caveats.

Patch 0037 tracks each immediate operation's disposition on its actual user message: it is undelivered until `message_end` is persisted, then delivered. It restores a public-aborted promoted object at its original queue position only while the queue epoch remains valid, and defers settled-handler prompts and `triggerTurn: true` custom wakes until after all settled handlers finish.

Patch 0038 fixes canceled compaction-selected inputs: an undelivered item canceled by Escape returns to the editable draft exactly once, before any newer draft contents, rather than to the compaction dispatch queue. It cannot be sent by a later queue flush. Already-delivered prompts are not restored beside newer editor text.

Patch 0039 stages a canceled promoted queue snapshot on its immediate transition until custom-wake and deferred-prompt handoff actions finish. The retained messages stay out of those handoff turns; the queue is restored in original order only if the queue epoch remains valid. A clear or dequeue during a held handoff therefore cannot resurrect canceled input.

Patch 0040 applies the same handoff isolation when public abort cancels immediate steering during the initial cleanup wait, before promotion selection. It stages still-undelivered queued objects on the transition, so the settlement wake cannot consume them; after handoffs, the originals return in order only if the queue epoch is still valid. Ordinary successful cleanup still restores the queue before selection.

Patches 0041–0047 complete the cumulative cancellation/restoration repair. They preserve late-selected queue ownership, close the final-restoration notification window, unify owned-queue restoration handoffs, re-isolate undelivered input when cancellation happens during an accepted handoff, preserve accepted intentions across safe post-quarantine notification faults without swallowing unsafe staging failures, and retire projections as later same-object duplicates actually deliver. The ordinary successful queue-consumption policy remains unchanged; see the immediate prompt steering QA and compact display QA for bounded evidence and remaining acceptance limits.

Patch 0125 sends **every** queued prompt from the empty-editor key: `Ctrl+Enter` with an empty editor calls the new `AgentSession.sendAllQueuedNow()`, which promotes all queued user prompts as one batch, steering FIFO then follow-up FIFO. Queued message objects are forwarded unchanged; a message queued more than once is delivered once. An undelivered batch returns to its original positions in original order, and a clear or dequeue invalidates it through the same queue epoch as a single promotion. The hint beside the queued items reads `Ctrl+Enter to send all N queued now · Alt+Up to edit all queued messages`. `AgentSession.sendImmediately()` keeps its single-prompt promotion for every other caller, but the key no longer reaches it.

To restore Ctrl+Enter as a newline, disable `app.message.sendNow` and bind `ctrl+enter` to `tui.input.newLine`; see the keybinding example in the QA document.

## One-shot sessions wait for work they were promised

`pi -p` (and `--mode json`) exits when the model's turn ends. A background task started with
`completionPolicy=wake` is where that became data loss: a lane started a long test suite,
ended its turn saying it would commit when the suite reported, and the process exited two
seconds later — the suite kept running, its output went to a log nobody read, and the wake
never arrived.

`pi.holdSessionOpen(reason)` is the extension API that closes it. An extension that still owes
the session a turn takes a hold, and print mode waits for every hold to be released — and for
the turns those releases start, re-checking after each — before it prints the result and
exits. A pending hold also keeps Node's event loop alive, because a pending promise alone does
not. Interactive modes ignore holds, the release is idempotent, and the runtime releases them
when it is invalidated.

`pi.sendMessage` now returns the delivery promise: it resolves once a steered message is
queued into a running turn, or after the turn it starts when the session is idle. The
background-task fork uses both — it holds a wake-policy task's session and releases the hold
when the delivered completion's turn settles — and on a pi build without the hold API a
one-shot session refuses the wake registration outright, naming the reason, so no agent is
told it will be woken when it cannot be. `pi.holdSessionOpen` is also the general contract for
any extension with work that outlives the turn.

Specs: `packages/coding-agent/test/print-mode.test.ts` pins the wait and the release, and
`packages/coding-agent/test/print-mode-extension-work.test.ts` drives a real print-mode session
whose tool starts a real child process, ends its turn, and is woken by the completion — the
report reaches the model and the printed result is the continuation's.

## Core transcript activity API

Patches 0048–0049 add the fork's typed, display-only message and tool activity
registrations, validated classification/cache behavior, stable summary accounting,
native compaction activity and recorded codemode parent-origin display. Patch 0049
rechecks that held callbacks still belong to the original unique registration after
late name collisions. Original message/tool/session/model records and expanded
renderers remain authoritative; generic event labels do not invent calls, tasks,
durations or progress. Patch 0050 stages and persists a session append before
publishing its selected graph, preventing ordinary failed writable-open from adding
an uncommitted parent. Unknown invoked write/close outcomes may leave bytes and block
unsafe continuation; this is not rollback, reconciliation, or restart recovery.

The complete public contract, compatibility rule and usage example are in the
transcript activity API docs. The current accepted
Core identity is Source `1660b0424f96018a40c815c365145847f091c173` with SDK digest
`c0ef2d6de0d9aacf67768b7dd1521035df89de3ec45b636ef6ffc4fa43296faa`; the old SDK49
identity is retained only for historical red evidence. Runtime capability must be
checked; the inherited version string is not sufficient. Producer scopes 12/18 are
accepted separately at Source and exported in pi-subagents patches 0019–0022. The
matching Core31/producer Root integration is Parent-accepted at
`d5e360ed47d3f9ec67815113475c0b55939d60db` after independent recheck. Scope 30 is the
visible todo numbering/header behavior, accepted at todo Source
`215c1c04c18b6045b3d0a884861b9bb8e4d8ddfb`; its separate todo Root audit remains pending.
Scopes 15/16/22/23/25–29 remain unfinished, including user-configurable default head/tail
sampling and folding actual readable thinking. Task 19's per-worker roster is a separate
pi-subagents change. Root patch
inventory and verification are in Pi forks and
activity UI QA.

Patch 0048 includes Source `CHANGELOG.md` additions under `Unreleased`; patch 0049
adds its ownership-fix entry there. The 49 patch mails present before Core31 export
were preserved byte-for-byte and mode-for-mode after verifying regenerated payload
parity; no embedded patch body was normalized. Patch 0050 adds the Core31 repair.

## A per-session context ceiling

A session can choose its own working-context ceiling with `/context-limit 200000`, or start
with `--context-limit 200000`; `/context-limit model` clears it. The value drives automatic
compaction and the footer's context percentage, while provider requests still fit against
the model's physical `contextWindow`. It is history policy, not a model fact: it changes no
global setting and no model row, so a 200k budget needs no second catalog entry. The latest
choice is a `context_limit_change` entry on the session branch, so a resume restores it;
two concurrent sessions may carry different ceilings on the same model. The tests pin the
entry, the restored ceiling, the launch option, and two live sessions whose identical
context crosses one ceiling's compaction threshold and not the other's.

## A bounded telemetry history

A session writes at most `CORE_TELEMETRY_LIMITS.maxHistoryRecords` (256)
`pi.core-responsiveness` and `pi.activity-facts.v1` rows to its history, counted
across both writers. Past the bound a core window completes as `dropped` and is
counted in `losses.droppedRecords`, and an activity draft completes as `dropped`,
which the activity service reports as unavailable coverage; ordinary conversation
rows are never dropped. The bound is a cap, not a ring: the rows kept are the
session's first ones, so a session that runs past it loses later diagnostics rather
than its conversation. The test drives both writers past the bound and pins that the
transcript stops at 256 rows while the drops are counted. The measurement and the
reasoning are in the session budget.

## Independent compaction limits

The default GPT Bedrock selection keeps a 272k **working window**, the history
budget used by the agent. The physical input-plus-output ceiling remains the
catalog's 1.05m capacity. Explicit `[1m]` uses the larger working budget too.
Older Pi versions retain their previous 272k limit instead of silently expanding
history. Long-input pricing remains unchanged.

Session summaries have independent output and reasoning settings, defaulting to
32768 tokens and `off`. Failed, partial, empty, aborted, or tool-calling summaries
never become checkpoints (complete summaries plus retained recent messages).
Bounded recovery retries concisely, then groups chronological observations and
explicitly fragments oversized observations without discarding textual tails.
One 16-call budget includes transient retries and refinement stages. Raw records
remain available; images are explicitly identified as not visually serialized.

Before appending a checkpoint or proceeding with normal work, the agent checks
that the selected history projection fits. Reserve remains an early trigger,
not a second hard budget. Physical output preflight fails visibly instead of
fabricating a one-token recovery request. See the
[design](../../docs/reference/compaction-limits.md) and
verification for limits and live checks.

## Activity presentation follow-up

The resting head/tail view shows the configured first and last items with an
honest omitted-middle count plus category counts, such as
`… 6 more · 2 reads · 1 write · 2 commands · 1 other item`. These counts describe
only hidden rows, including recorded nested calls, never the visible head/tail or
the enclosing script again. Categories keep a stable order and the summary stays
one truncated line at narrow widths. When no middle is omitted, the first plain click
opens that block's inspection and the clicked item's details together. When a
middle is omitted, the first click reveals the complete list without opening an
item. The block's collapse control returns to the resting view.

Workflow fences use the same folding renderer in the actual transcript as in the
standalone assistant component. Subagent steering receipts join administrative
activity; actual supervisor replies still follow their readable presentation.
Inspection rows reserve one cell for status before duration, keeping additional
metadata beside the description. Nested codemode calls persist actual start/end
wall clocks; older duration-only records do not acquire fabricated clocks.
Truncated file-operation argument previews show a recovered path, not raw JSON.
Expanded detail preserves the original argument preview.

The agent now emits a live `request_start` observation after context/authentication
preflight and immediately before invoking the provider stream. A waiting row is
visible before the provider's first assistant event; it is replaced, not duplicated,
when that event arrives. Empty/redacted streaming responses keep their elapsed
row until readable content or a tool call arrives. Abort/error settlement removes
live-only placeholders. `requestStartedAt` persists the actual observation on the
assistant message, so rebuilt tool intervals include the original wait without
reconstructing clocks for old messages. This is provider-stream invocation time,
not a claim to observe a network packet or hidden retry attempt.

The paired subagent series places fixed role, state, duration, model and counter
columns before the freeform assignment/activity. Refreshes do not change their
column widths. Workflow rows no longer substitute serialized `emit` payloads
for a task description; emitted reports remain available in full inspection.
`[prompt redacted]` placeholders are omitted from inline labels without changing
privacy settings or recorded task data. A readable title is used when present;
otherwise the row retains its known role, state and current activity. The
background-task series contributes one below-editor row with
active counts and watches; Down from an empty focused editor selects that row
before Fleet, Down again enters Fleet, and Up from Fleet's main row returns to
background tasks. Enter or a plain click opens the existing dashboard for logs
and controls; Escape or typing returns to the editor. Disappearing panels and
extension shutdown release keyboard ownership. Both extensions share a single
process-local input listener, independent of their load order. Widget
`priority` keeps background before Fleet visually as well; other widgets retain
the default priority and registration order.

Initial first-click follow-up verification: five no-omission click regressions
failed before the repair;
238 targeted tests across 16 files now pass, including actual transcript workflow
clicks, steering classification, clock persistence and historical unknowns.
`npm run check` passes. The full `./test.sh` run also exercised the broader
packages, but was not green: two unchanged model-pricing expectations failed,
fourteen permission assertions failed under container root, and five environment
suites could not load their unbuilt daemon. Re-running the four affected
permission-test files with root's permission-bypass capabilities dropped passed
all 120 tests. No pricing files or daemon code were changed for this UI repair.

Latest broad offline run: 3,522 coding-agent tests pass, including the repaired
request-event ordering and the mixed-category omission regression. The final 153
focused activity tests also cover notification/memory category labels. Eight
head/tail expectations failed before the middle-row repair. The focused agent
tests and `npm run check` pass.
The subagent unit suite passes with the inherited worktree-location override
unset, and its integration suite passes with concurrency limited to two workers
(1,490 passed, eight skipped). The initial concurrent run caught an existing
mock-record reader racing a partial JSON write; that case also passed in
isolation. Background-task gates pass 145 unit tests, 11 integration tests and
packed-package verification, including actual mounted-widget Enter/click routing
and independently loaded navigation modules. All three exported series replay to
their working-copy trees; both affected packs lint, and rcm inventories 241
intended entries using a temporary rcm installation. The broader Pi run remains
non-green for the two unchanged pricing assertions and five unbuilt-daemon suite
loads; its capability-dropped permission checks no longer fail.

Host rendering, mouse selection, clipboard behavior and keyboard navigation still
need acceptance in a live terminal. The waiting, roster and background-panel
changes are now implemented and covered by offline adapter/navigation tests.
Deploy with `yolo host apply --assert`, then relaunch Pi and any
running jail; `rcup` does not deploy this series.

## Transcript render cost

Patch 0164 stops a frame from re-deriving the whole transcript. The transcript
container reports a render revision, caches each readable child's rendered lines
and blankness, and gives the presentation container a stable wrapper per child;
an unchanged transcript is skipped entirely, and a streaming message re-renders
only itself and its group. Blankness is memoized by line identity. The TUI
applies its segment reset when a line is written rather than rewriting every line
in the frame, and scans kitty image headers only in the window that can still be
on screen. Measured with the detached inspector profiler from the 2026-10-22
profile against a synthetic 4,783-entry session: 285.2 ms average / 394.1 ms
worst lag before, and 5.4–61.5 ms average / 11.6–251.9 ms worst after in five
runs; the real 10.8 MB session measured 16.8 ms average / 25.6 ms worst after.
The tests are `routine-tool-transcript-render-cache.test.ts` and
`output-line-reset.test.ts`.

The render cost is flat in transcript size, and the render-request rate is bounded.
`TuiBase` counts at most 20 render requests per second; a request inside the 50 ms
window is folded into the frame already scheduled and counted as `render_coalesced`,
so the render still happens after the last change, and input-driven renders bypass the
window. The render cadence itself is unchanged (16 ms).
`packages/tui/test/main-screen-transcript-cost-bench.ts` measures the main-screen path
at 1,000–7,500 entries: 1.5–3.5 ms per frame with a live streaming message, and no step
between 5,000 (2.06 ms) and 6,000 (2.84 ms). The real 7,438-entry session the board
item measured renders at 1.27 ms static and 24.11 ms with a live message on this build.
`container-render-cache.test.ts` pins the structural form — a frame that changes one
child re-renders exactly that child at 5,000, 5,500, 6,000 and 7,500 entries — and
`responsiveness.test.ts` pins the 20-per-second request bound. The bounds and the
measurement are recorded in
the TUI render-cost notes.

## Stray output while the TUI owns the terminal

A background component that writes to `process.stdout`/`process.stderr` or a `console` method while the interactive TUI is mounted would land raw text on top of the rendered frame. Interactive mode now captures those writes for exactly the window in which it owns the terminal. Captured text is buffered (bounded, with the dropped count kept honest), never forwarded to the real stream, and surfaced as **one** bounded, dismissible transcript notice — `N messages written while rendering · <key> to inspect`. The TUI's own frames write through the capture's bypass (`writeOwn`), so normal rendering is unaffected. Any other write that must reach the terminal rather than the frame uses the same bypass: the OSC 52 clipboard escape in `copyToClipboard` did not, so a copy reported "Copied!" while the bytes were captured and never reached the clipboard; it now writes through `strayOutputCapture.writeOwn` too. The full text is appended to the session log as a `pi.core-stray-output` custom entry that does not advance the session leaf or enter model context, so nothing is lost. The configured expand key (`app.tools.expand`, Ctrl+O by default) reveals the captured text; a second press dismisses the notice. The capture runs from a microtask and is one-way re-entrant: a listener's own writes are buffered for a later delivery rather than scheduling the listener again.

## Image and text budgets

`read` refuses to inline an oversized image instead of shipping raw base64 into history. Image resizing downscales to a 1568px longest edge (the frontier vision tile edge) and keeps a hard inline ceiling of 384KB of base64. An image whose dimensions already fit but whose base64 exceeds ~150KB is re-encoded (PNG → lossless WebP or JPEG) before inlining, so a 1920x1080 PNG screenshot lands under the ceiling instead of adding ~880k base64 characters to every later turn. An image that still exceeds the ceiling after resizing and re-compression is omitted with a message naming the next action (delegate visual review to a subagent with vision); no data is inlined.

Text pagination matches Claude Code's default page: `DEFAULT_MAX_LINES` is **250** and `DEFAULT_MAX_BYTES` is **30KB** (was 2000 / 50KB). A truncated `read` states the range shown, the total, and the exact `offset`/`limit` to page through the remainder. The same defaults bound `bash` output truncation and the `ls`/`find` byte notices.

**Open question for the owner.** These are global defaults, so they tighten every session, not only a coordinator one. The coordinator-guard handoff does not say whether non-coordinator sessions should keep the old 2000-line / 50KB behavior; this series applies the tighter budget everywhere and leaves that scoping decision open rather than guessing.

## A bounded Bedrock transport

A Bedrock request had no transport bound: `@smithy`'s handlers were created with no
`requestTimeout` and no `socketTimeout`, so a connection that stopped moving bytes held the
request open forever. That is the ceiling the fetch providers always had (`bodyTimeout` and
`headersTimeout` on the undici dispatcher) and Bedrock never did, which matters most on a
`platform: "aws-bedrock"` session, where it is the transport every request actually uses —
including a goal judge's, once the evaluator's fixed deadline was removed.

The adapter now configures one idle bound on the handler it installs: `NodeHttp2Handler`'s
`requestTimeout`, a stream idle timer, on the default HTTP/2 transport, and `NodeHttpHandler`'s
`socketTimeout` on the HTTP/1.1 path (a proxy, or `AWS_BEDROCK_FORCE_HTTP1=1`). The value is the
request's `timeoutMs`: pi's coding agent passes the session's `httpIdleTimeoutMs` (300000 ms by
default, `0` disables it), and `ModelRuntime` fills that same value in for a request that bypasses
the agent loop — a judge or a namer — so both paths are bounded by one setting. It is an idle
bound and never a request deadline: a response that keeps delivering is left alone however long
the whole exchange takes, and only silence is terminated, with a `TimeoutError` naming the bound.
`packages/ai/test/bedrock-transport-idle-timeout.test.ts` drives a real server on each transport
that never answers and one that dribbles bytes past the bound;
`packages/coding-agent/test/model-runtime-request-timeout.test.ts` pins the setting's arrival on
the registry path.

## A transient Meta 403 is retried

The Meta (Muse Code) provider answers a fraction of requests with HTTP 403
`{"code":"client_attestation_denied"}`, naming a Muse Code subscription, while the same key
succeeds on the next request. The retry classifier knew only the transient status codes
(429, 500, 502, 503, 504, 520, 524) and known transient wording, so that refusal was permanent:
a multi-turn agent retried on its next turn, but a single-call child (scout, researcher,
evidence-auditor) ended with no output. The body's "billed to a Muse Code subscription" text
also reads like billing exhaustion, which the non-retryable pattern catches by wording alone.

The code itself is now a retryable pattern, and the status is not: a 403 that carries
`client_attestation_denied` is retried within the caller's existing bounded budget, any other
403 stays permanent, and a genuinely permanent refusal still terminates once the budget is
spent. `packages/ai/test/retry.test.ts` pins both directions, and
`packages/coding-agent/test/agent-session-retry.test.ts` drives a one-prompt session — the shape
a single-call subagent runs — through one such refusal and asserts the retry produces the answer.

## A gateway relay of an upstream stream failure is retried

OpenRouter's Morph route reported a foreground turn's death as `Upstream error from Morph:
regional pod proxy response stream failed: error decoding response body`, and the turn ended on
its first attempt with no retry indicator. The classifier is a positive substring test, so a
message that matches nothing is terminal by construction: `upstream.?connect` needs the word
connect, `http/?2 stream failed` needs HTTP/2, and no entry covered a body-decode failure. The
bounded retry policy (three attempts, a 2 s base delay, exponential to a 60 s cap) never ran, and
the turn had to be kicked by hand.

Three specific phrases now cover the class — an upstream error prefix, a proxied response-stream
failure, and a body-decode failure — rather than a widened status-code alternation, so a
permanent refusal still ends the turn inside the caller's budget. The non-retryable pattern is
still tested first, so a gateway prefix cannot promote a quota or billing exhaustion into a
retry. `packages/ai/test/retry.test.ts` pins the Morph wording, each phrase on its own, and that
precedence; the classifier's existing terminal cases are unchanged.

## A run that repeats one identical tool call is ended

Two gemini-4-hydrogen drain runs on 2026-11-18 answered a valid `read` result with the very same
call, about every 3 seconds: one `read {path, offset, limit}` call 613 and 470 times in a row. The
fork now answers such a model, then stops it. A *repeating call* (a term this series coined) is a
run of consecutive tool calls with the same tool, the same arguments and the same result (content
and error flag), with no other tool call or user message between them; time, tokens and turns
play no part. Calls are counted one by one, because the looping runs made one call per message.

At the 6th identical call the call is not run again: the model gets a tool result saying the call
was made that many times with an unchanged result and that repeating it adds nothing, with the
read tool's `Use offset=… to continue` hint from the last real result. Each further identical call
gets the same answer, and the 9th ends the run. `--mode json` (and RPC) then emits
`{"type":"loop_detected","toolName":…,"args":{…},"streak":9}` before `agent_end` and exits as
for any ended run, text print mode writes the reason to stderr, and the interactive UI shows it
as an error and leaves the session open. The session also records a `loop_detected` entry. It is
built into the agent session's tool hooks, which every mode and every subagent child goes
through; calls a tool makes itself (a `codemode` script's) are not counted.

The numbers are `repeatedToolCalls.noticeAt` and `repeatedToolCalls.endAt` in pi's settings, and
`repeatedToolCalls.enabled: false` turns it off. They were measured on 2026-11-19 over the 1,213
drain `--mode json` logs and 3,157 pi session files: outside the
two loops, no run had more than 2 identical calls in a row. A live run the same day, with
github-copilot/gemini-3.8-flash told to read one range 20 times, ran the call 5 times, got the
notice on calls 6 to 8, and ended on call 9 with the `loop_detected` line.
`packages/coding-agent/test/repeated-tool-calls.test.ts` pins the notice, the end, the json event,
the stderr line, the setting and the cases that must not count.

## Checks

```console
$ yolo pack lint yolo-packs/pi-fork
$ bin/pi-forks check --fork pi
```

Lint validates the manifest, file tree, and patch-series structure and prints the
patch count. `check` separately replays the series the way yolo does and compares
the result with the working copy.

An export is live on the host's next launch, because the host delivers this repository directly
the patch branch is a ref in it. The authoring loop, the commands and the patch inventory are in
Pi forks; publishing the branch to `origin` happens automatically on the
next host `git push` via the pre-push hook (`bin/patch-branches-publish`; see
published patch branches).

A built install can still be missing a package the consumer does not name: background subagents
do not start without `@earendil-works/chord`. The repair, its verification and its revert are in
Pi forks § Repairing a built install.
