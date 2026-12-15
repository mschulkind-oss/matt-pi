# Compact roster native forward-progress clocks

The existing below-editor Background work roster uses canonical **per-worker** native lifecycle metadata. No extra widget or transcript message is added.

## The roster row's one liveness cell

A Background work row shows one liveness fact: the age since that worker's last real progress, then
the **name** of what is happening, each in a fixed slot — the age right-aligned in five columns, the
name in nine. `3s streaming`, `1m01s reading`, `15m bash`. The name is the model phase or the running
tool through a small alias table (`read`→`reading`, `write`→`writing`, `edit`→`editing`,
`grep`/`find`→`searching`, `bash`→`bash`), and only a tool with no alias is cut to eight columns plus
`…`. With no progress evidence the name stands alone: no age is invented from the row's own age, a
refresh or a heartbeat. A row with neither activity nor age is blank rather than a placeholder.

A row that cannot spare its columns drops them whole — counters first, then the model, then the total
elapsed — instead of truncating them, and the liveness cell outlives all three.

Staleness is one verdict: no real progress for 60 s tones the cell **and** is the row's attention
reason. The heartbeat keeps proving a runner alive to a restored, unproven row and no longer defines
stale, so a healthy-but-stalled runner reads stale exactly as a stopped one does.

The labels below are the compact and expanded rows' text; the roster row itself uses the cell above.

## Labels

- `model waiting 10s · request 10s ago · progress 10s ago`: exact native `request_start.timestamp`, with no observed assistant delta yet.
- `model streaming 10s · request 10s ago · progress 2s ago`: an assistant text/thinking/tool-call delta or tool-call start was observed. Streaming can be quiet for a long time; the progress age remains visible rather than implying healthy output.
- `tool bash waiting 3s · request 10s ago · progress 2s ago`: current native tool elapsed since its recorded start. Tool output advances progress without restarting the tool or request clock. A long command is not labeled idle.
- `quiet · request 10s ago · progress 2s ago`: an assistant result or native settlement explicitly cleared the active logical request, and no canonical tool is active. Quiet describes the observed request/tool lifecycle, not CPU activity, sleep, stuck work or health.
- `observed 10s ago`: honest general observation fallback for older/historical/external producers without specific native progress metadata. No request timestamp or lifecycle phase is guessed.
- `tool read waiting ?`: native tool exists but a trustworthy tool start is unavailable.

Terminal rows retain their recorded tool name for attention/inspection, but never claim it is still waiting or streaming. With a recorded end, ages freeze as `request 10s before end · progress 2s before end`; without an end, ages are omitted rather than using a refresh/heartbeat as the end.

Ages have whole-second resolution. Existing sanitization and width fitting retain identity, state, context, attention and assignment priority. Narrow rows may clip trailing clocks. The native clock is bounded to four timestamp/phase fields; no raw output or command arguments are added to it.

## Timing and availability

The request clock is the latest native **logical provider invocation**: Pi emits `request_start` immediately before invoking its provider stream after preflight. It is not network-connect time, first-byte time, an individual HTTP/WebSocket attempt, or transport retry telemetry. Waiting becomes streaming only after actual native generation events; `message_start` alone does not establish streaming. Assistant result (including error), `agent_end`, `agent_settled`, and producer terminal finalization clear active request timing, retaining the last recorded request start. Resume starts a new clock only when another native `request_start` arrives. Invalid/missing request timestamps never fall back to `Date.now()` or row age.

`lastProgressAt` advances only for a valid native request start, assistant generation delta/result, or native tool start/update/result/end. Watchdog status/heartbeat and unrelated receipt events do not advance it. Once this specific clock exists, the roster prefers it over general `lastActivityAt`, even if a watchdog receipt made that general observation newer. Older producers with no specific evidence keep the explicitly general `observed` label.

Existing native active-tool maps continue to select the canonical current tool during overlap; these clocks do not replace those maps, combine independent command claims, or copy controller activity to siblings. Multiple owned workers retain independent request/progress clocks. A top-level async request clock is exposed only for an unambiguous single child. Nested/public snapshots, status readers/tracker, workflow child activity and foreground controls/history preserve owned clocks. Live async reload retains recorded current-request evidence; terminal history retains last-request evidence without recreating missing starts.

The paired Pi SDK supplies the event. Old SDKs and external producers lacking it have no model elapsed/last-request/stream phase claim. A new malformed request-start event invalidates prior request timing rather than presenting an older request as the current/latest request. Missing historical timing remains unknown.

## Bounded refresh and QA

The existing bounded render interval is reused, without session reparses, recursive watchers or model calls. It stops when no live owner/descendant needs updates, during widget suspension/inspection, and after disposal; event-driven refresh restarts it. Foreground streamed progress publication is bounded to 750 ms except request/phase transitions; background status updates retain their existing 100 ms coalescing.

The workflow IPC activity parser constructs an explicit fixed-field result and assigns the normalized native clock, never the unchecked nested input. Permanent parser tests strip a one-megabyte nested extra property, remove inconsistent current-request/phase fields, keep returned snapshots detached from input mutation, and continue rejecting unknown outer activity keys.

Test-first regressions cover native logical request timestamps, phase changes, specific progress versus heartbeat, settlement/error/resume and unknown timestamps. A no-network fake provider drives the paired native `agentLoop` and both actual child observer seams, then validates owned status-summary/public projection. Existing native fake-child/tracker and lower-roster geometry/column/legibility gates retain selection, context, attention and inspection semantics. Mock-clock roster tests reject aggregate-to-sibling request copying; tracker reload tests preserve request metadata on the indexed reporting worker only. No paid provider probe is needed.
