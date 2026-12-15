# Owned runtime adaptation of @yofriadi/pi-session-recap 0.3.0

Pinned source: yofriadi/pi-extensions b04364675e4223b8cfb8899a1e0e647f0e2f8bd4.
The npm 0.3.0 entry matches this source byte-for-byte; npm publication rewrote
the subtree's older tmustier package manifest. MIT notice remains unchanged.
Root pi manifest deliberately loads **only** this package, not sibling extensions.

This adaptation supersedes upstream README/DESIGN behavior where it differs:

- Automatic generation is enabled, TUI only. 90 seconds continuous blur after
  foreground settlement; 120 seconds idle fallback if focus reporting is unproven.
  Minimum flag value: 5 seconds. Settlement resets the delay; no 3-second post-turn
  shortcut, startup/resume/fork request, active-work option or alternate model.
- `/recap` generates once for a changed projected transcript; `/recap off`, `on`,
  `dismiss`, `cost`. Off/on are runtime-local. `--recap-disable` disables automatic
  generation for the launch (manual remains available); `--recap-disable-focus`
  uses idle fallback. Threshold flags retain upstream names.
- Foreground work, queued messages, editor draft, progress, input, compaction,
  branch/session changes and shutdown invalidate timers/results. Only
  `agent_settled` arms after work, never `agent_end`/`turn_end`.
- Public `onTerminalInput` observes without consuming/remapping bytes. Refocus
  dismisses immediately, including cancelling generation. Ordinary terminal input
  (typing, fullscreen wheel) no longer dismisses: the widget stays above the editor
  while you type and is dismissed by a submitted message (`input`/`agent_start`)
  and by the other invalidating lifecycle events. Regular terminal scrollback need
  not emit bytes: scrolling there may leave the widget until those events. Ordinary
  interaction restarts an eligible settled idle-fallback delay after editor
  dispatch; expiry rechecks composition, foreground and queue. Public
  `ui_prompt_start`/`ui_prompt_end` nesting cancels timers/in-flight results and
  excludes generation until the last prompt ends. No private children or
  replacement footer.
- Header plus at most four body lines, width-fit with Pi TUI Unicode helpers;
  above-editor widget has no reserved height when cleared, no transcript history
  or model-context injection. Show/hide can move editor geometry once.
- Upstream two-tier task framing uses the last 30 projected messages: latest
  summary <=600 characters, four prior prompts <=300 each, recent user/assistant
  text <=1200 each, aggregate recent-tail cap 12000 characters. No raw tool
  arguments/results, thinking, images, custom producer content or system prompt.
  Projection honors compaction and context edits. Terminal/bidi controls removed.
  Character caps are not exact token budgets. Plain user/assistant text and saved
  compaction summaries can still contain secrets; this is not general DLP.
- Active session `modelRegistry.streamSimple`, same model object, ambient auth;
  no key-presence gate, credentials, cheap-model fallback, agent turn or tools.
  256 output-token cap, cache retention none, provider retries zero, 30-second
  timeout/abort. Custom providers must honor these controls. No generation retry.
- Once per exact capped projected revision, including failed/cancelled attempts;
  last 128 hashes retained in memory/reloaded from last 256 receipt rows. Returning
  to an evicted historical revision can call again. Summaries are never persisted.
  Idle does not establish detached-child completion; prompt/UI say last known state.

## Accounting

Every attempted dispatch first writes a private metadata-only started receipt to
`<original-session-file>.recap-usage.jsonl` (new file mode 0600; symlinks,
non-private/multi-link/non-owned files and replaced completion destinations refused). If that fails or
no persistent file is available, no call is made. The result then adds a settled
receipt to that captured original path, even after cancellation, branch, reload or
shutdown. No foreground session graph mutation or generic cloud journal write.
`/recap cost` counts unique attempt ids, not both rows. Started-only attempts are
unknown. Corrupt/unreadable receipts disable automatic generation and inspection
reports unavailable, not zero. Completion-write failures leave an unknown started
row and fixed diagnostic. Every read (startup, restoration, inspection and before
append) opens a descriptor with NOFOLLOW/NONBLOCK, validates regular/owner/private/
single-link state before reading, and enforces an 8 MiB cap including concurrent
file growth. The writer shares these checks and rejects oversized additions.
FIFO/special files cannot block unchecked reads/opens. A cap refusal means costs
unavailable, never silently truncated or zero. No fsync/crash transaction or
cross-process lock claim.

Receipts v2 include normalized input/cacheRead/cacheWrite/output (plus available
reasoning/total/cacheWrite1h), allowlisted numeric provider usage counters, adapter
USD estimate, repriced USD estimate and active-model rate snapshot (USD per million
tokens). Priced coverage is **complete, partial or unknown** for the four priced
counters only: positive normalized counters are mapped estimates, while zero
requires explicit provider counter evidence. Tagged mirrors/default normalized
zeros do not prove reported zero. Optional reasoning/total breakdowns never decide
priced completeness; available breakdowns are still retained. Provider-proven
all-zero usage can be a complete zero; absent/default-zero usage remains unknown.

Partial attempts count as incomplete/unknown in `/recap cost`. Their full-price
`estimatedUsd`/`repricedUsd` fields are null; available adapter estimates and known
counter contributions have separate partial fields/sums, clearly NOT full prices
or guaranteed invoice lower bounds. Unknown counters can change the request-wide
tier. Legacy v1 coverage is not silently promoted to complete pricing.

Repricing calls the SDK `calculateCost` on a copied usage object: the highest
request-wide tier with a strict `input + cacheRead + cacheWrite > threshold` applies
to the whole request; the cacheWrite1h subset costs 2x selected input, remaining
writes use the selected short-write rate. Reasoning is already in output, never
added twice. Rates/usage are not mutated. Missing rates, invalid long-write subset
or model mismatch produce null repricing. Provider/catalog metadata can be wrong.
Estimates are not invoices, discounts, subscriptions or service-tier guarantees.
Adapter USD is **estimated, not provider-reported dollars**.

Public ExtensionContext's session manager is read-only: it does not expose
appendUsage. Hence these receipts are separately inspectable auxiliary usage and
**are not added to `/session` or footer totals**. Runtime performance recording,
where supported, can also observe the dispatch; those rows are not an additional
billable call and must not be summed with receipts. No cloud-usage schema change.

Providers can omit usage on aborted/error responses; process exit can prevent a
late receipt. Such attempts remain unknown, not free. A custom provider violating
stream termination/cancellation can retain one pending slot indefinitely; it
cannot spawn a retry loop. API-native cost telemetry is not universal.

Transient context-hook redaction is not a public final-projection service and is
not reapplied to this auxiliary prompt. Persist redactions as context edits when
these must apply to recap. No other producer's raw details enter recap. Detached
children are not polled and custom progress invalidates but is not sent to the
model. Child completion and arbitrary external-overlay detection are not promised;
public blocking UI prompts are guarded, alongside queue/foreground/input/editor
state. Independent modals that do not emit public prompt events remain unsupported.

## Offline tests

`PI_RECAP_TEST_NODE_MODULES=/path/to/tested/pi/node_modules npm test`

Twenty-eight permanent model/UI/accounting fixtures plus real installed projection and
extension-loader checks; no inference. Older upstream direct-transport/model-
override fixtures were replaced because those routes were intentionally removed.
Host rendering/auth/paid usage validation remains human-only ordinary-use work.
