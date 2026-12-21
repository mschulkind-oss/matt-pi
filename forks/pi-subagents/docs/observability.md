# Observability

Where running subagents show up, how to inspect them, and the files and events they leave behind.

Routine async idle observations and native supervisor receipts can join Pi's
transcript activity surface without changing Fleet or delivery authority. Genuine
dialogue and infrastructure notices remain separate; see
[producer transcript activity](transcript-activity.md) for the contract and checks.

## Foreground runs

Foreground runs stream progress in the conversation while they run. They have no automatic wall-clock cutoff. Explicit `timeoutMs`/`maxRuntimeMs`, selected-agent defaults, and an explicitly configured global [`timeoutMs`](configuration.md#timeoutms) still supply deadlines, in that order. Attention and scoped recovery remain separate from elapsed time.

A foreground child is a pi session created inside the parent Pi process, not a second `pi` process. A run timeout, tool timeout, interrupt, or stop aborts the child session and disposes it. Detach keeps the session running inside the parent and publishes the same receipt and completion notification as before.

A background child is a pi session created inside the detached runner process. The runner mirrors session events into `events.jsonl`, `output-<index>.log`, and the transcript. Interrupt and stop abort the child session; steer requests are delivered with the session's `steer` or `followUp`.

Pressing `Esc` in the parent stops the parent turn and its foreground children. Background children keep running. Until the next parent turn starts, usually your next prompt, their results and requests are added to the session but do not start a new parent turn, and the TUI shows how many background runs are still active. Use `/subagents-stop` to stop them.

Long-open `bash` attention notices identify the exact tool call and include status and child-specific transcript commands. Each distinct long-open call notifies once. Inspect the running command and recent output before intervening: development servers and watch commands may intentionally never return, while builds and tests may legitimately take time. A queued steer does not cancel the shell command. For local native Pi children explicitly granted `subagent_command`, `command.yield` returns control while the selected command remains managed; `command.cancel` stops that command without interrupting the child. Query `command.status` to confirm its terminal state. Unsupported children require the existing run-scoped interrupt/resume path, which may affect siblings. See [command controls](tool-reference.md#command-controls).

Live progress shows compact detail for single, chain, and parallel modes: a bounded one-line task, current tool, recent output, token counts, aggregate cost, duration, activity freshness, current-tool duration, and chain graph metadata when available. Workflow `label` metadata wins over raw task text in compact multi-child cards.

While a child runs, the first line of its latest successful `contact_supervisor` `progress_update` shows as a `progress:` row under its task, with the time since the report.

Press Pi's configured expand key (`Ctrl+O` by default) to expand the full streaming view with complete output per step.

Sequential chains show a flow line like `done scout → running worker`. Chains with parallel steps show per-step cards instead. Chain status uses `label` and `phase` metadata when present, while falling back to agent names for older chains.

## Background runs

Background runs keep working after control returns to you. Inspect them with:

```ts
subagent_status({})                 // all active runs
subagent_status({ id: "..." })      // one run
```

Or ask naturally: "Show me the current async runs."

In a terminal that supports [OSC 7501](https://www.superlogical.com/rex/docs/build/program-status), each background run is also reported to the terminal as working, waiting on you, finished, or failed. See [`programStatus`](configuration.md#programstatus).

### Usage and cost accounting

Run `/subagent-cost` for the parent session's combined parent and child token usage and cost. It includes completed async workflow children when their persisted receipts and metadata remain available. Missing child metadata is reported as unavailable when the receipt identifies that child. If the workflow receipt itself is missing, unreadable, invalid, or non-terminal, affected children can be omitted from the total without an unavailable count, so treat the result as a lower bound when run artifacts are unavailable.

Pi's built-in session totals do not automatically include child usage delivered only by an async completion notification. Those notifications are custom messages, and Pi's public custom-message API does not carry accounted usage. `/subagent-cost` is therefore the supported accounting view for async child usage; do not infer child totals from Pi's footer or `/session` alone. Other extensions can read the same report as data through the in-process RPC `cost` method (see [extension-api.md](extension-api.md#in-process-event-bus-rpc)) instead of scraping the slash output.

On Pi 1.10 and later, `/session` shows subagent spend by model. When a foreground run's result is delivered, and when `subagent_wait` collects an async run's result, pi-subagents records each child's usage in the parent session with Pi's `appendUsage`, under the `provider/model` that ran the child. A later wait on the same run records only what its result adds, such as a final result after a paused one; an unchanged result records nothing again. Only the usage of children with no known `provider/model` stays on the tool result's `usage`, so Pi counts each child once. A foreground run started by a slash command or a prompt-template delegation is recorded the same way. Those results are not tool results, so before this their child usage was missing from `/session`. `details.results`, `totalChildUsage`, progress, usage budgets and `/subagent-cost` still show each child's full usage.

Routine background awareness belongs to the canonical Fleet roster below the editor. There is **no automatic upper async summary or tree**. The roster includes the latest current work inventory, not just older rows with similar-looking labels. Long facts stay within fixed cell slots; counters, observed tools and attention update immediately without changing row height.

If Fleet is disabled/unavailable, the existing bounded adaptive async widget remains readable **below** the editor, including raw output references. It is a fallback, not a second automatic live surface. Its expand key follows Pi's keybinding; full Fleet/history inspection remains on `/subagents-fleet`.

Every run surface — a chat result row, a chain or parallel child row, a workflow lane, an async widget row, a fleet inspector row — states the same facts in the same order: name, context badge, model and thinking level, state, then `⟳ turns · N tool uses · tokens · duration`. Wording does not change between surfaces: `tool uses` and `token`, with a known context window stated as `18k window · 1.1k spent` and a known context limit as `ctx 84k/200k (42%)`. A surface may know fewer facts; it never reorders or renames the ones it knows, and an expanded view states at least what its compact form states. A turn count a surface presents as a total is a sum of what its lanes report, never the busiest lane's, and it is left out when a lane's count is unusable. On a widget row the model badge is dropped first when the row would not fit, so a long model name never hides the row's state. The compact FleetView roster is the exception: its `↓ 18k window · 1.1k spent` badges mirror Claude Code's own status line, so they keep its wording. The text `subagent_status` returns to the model is not a TUI surface and keeps its own `N turns | N tools | 18k tok` wording, as does FleetView's transcript pane, which shows that text.

An expanded workflow card starts its stats line with the workflow's own state, then lists one row per lane — key, agent, context, model and thinking level, state, turns, tool uses, duration, and what the lane is for — and puts any remaining tokens, task, error, current tool, recent output, nested subagents and output log under the same row. A lane is never listed twice: a child run that is live in the widget is that lane's detail, not a second card, and a row does not repeat a fact its line above already states. A finished lane keeps only its row, plus its error or an open gate or warning if it has one; `/subagents-fleet` keeps its full record.

To inspect one background child in text, use `subagent_status({ id: "...", view: "transcript" })`; add `index` for a specific child in a parallel or chain run.

In Pi fullscreen mode with mouse dispatch, left-click
anywhere on the fallback async widget's header row to fold it into a live one-line status
summary. Click again to restore the usual layout. No knowledge of extension commands
or keyboard shortcuts is needed. The summary reports what the unfolded header
reports: the running agents (a workflow contributes its active tasks, and a child run
stays part of its parent), then queued, failed, stopped, paused and done runs. Failed,
stopped, paused, partial and rejected runs are counted once each: a workflow with child
runs counts through its children, so a workflow that failed because its child failed is
one failure, and the workflow counts itself only when no child shares its state. These
counts stay visible while other runs are still active, so folding the card or a
workflow row above them cannot hide a failure.

Folding stays in effect across progress updates and does not change Pi's global
expand setting, run execution, or completion notifications. Set
`asyncWidgetCollapsed: true` in the extension configuration to start each newly
mounted widget folded. Task rows, drag and wheel events, and modifier clicks are left
unhandled. The state resets when the widget is removed or Pi reloads. Regular mode
keeps the existing keyboard controls.

### Reducing status display noise

Chat records tool-call history; FleetView (or its below-only fallback) shows live run/child updates. Separate `subagent_status({ id: "..." })` calls leave separate historical entries even when their `Status target: run …` labels match. A matching run ID identifies the queried run, not the tool call, and is not evidence of duplicate execution. Live Fleet/widget refreshes do not merge those entries.

FleetView is already the sole automatic live surface while mounted. For compact chat results and no disabled-Fleet fallback, merge these top-level keys into `~/.pi/agent/extensions/subagent/config.json` (not Pi's `settings.json` or a `subagents` object), then restart Pi:

```json
{
  "inlineToolDisplay": "summary",
  "fleetView": true,
  "asyncWidget": false
}
```

- `inlineToolDisplay: "summary"` keeps one static result row per call, alongside its call heading. A completed status query is not proof that the queried child has finished. Rich results (the default) also show each note the tool adds for the model, such as its guidance and warnings: one `↳` line per note, in full when expanded. Summary rows leave them out.
- `fleetView: true` retains live progress. Open `/subagents-fleet` for details instead of repeatedly requesting status just to watch progress. Pi's expand key does not expand summary results; keep `"rich"` if you want expandable inline output.
- `asyncWidget: false` hides only the below-editor fallback, leaving FleetView available. This configuration reduces visible surfaces; it does not guarantee ordering relative to other extensions.
- `asyncWidgetCollapsed: true` starts each newly mounted fallback async widget as a one-line live status summary; click its header to expand it.
- `asyncWidgetLayout: "rows"` shows each run in the async widget as one line under a header instead of a block of detail rows; Pi's expand key still shows the details.

Thanks to [DraconDev](https://github.com/DraconDev) for reporting the display noise and suggesting summary mode in [#1931](https://github.com/nicobailon/pi-subagents/issues/1931).

## FleetView

In the TUI, FleetView defaults to a passive, fixed-slot **per-worker roster** below the editor. It shows assignment/task, role, actual state/attention, recorded time, observed tool/model and available counters when they fit. Unknown facts stay blank, never invented as zero, elapsed time or readiness. The user may explicitly move this single surface with `fleetViewPlacement`.

`fleetViewDetailMode: "compact"` retains the aggregate-only inactive summary; `"detailed"` retains passive bounded hierarchy semantics. Neither brings back an automatic second async tree. The default `"roster"` maintains a full current inventory distinct from visible coverage: newest work comes first, successful old history lives in inspection, and known overflow/unrepresented data is disclosed. It does not claim that clipped rows fully cover a workflow.

The public [`fleetViewMaxRows`](configuration.md#fleetviewmaxrows) defaults to 20, accepts high positive safe integers, and uses `null` for no configured count ceiling. Main/header/work rows count; navigation is extra. An explicit conservative physical editor/terminal estimate can still window the rows. It cannot measure other extensions' space; this is not an unlimited-screen or exact prompt-safety guarantee.

When the focused editor is empty, press `↓` or `←` to select FleetView. `↑`/`↓` or `j`/`k` then move through every known roster row; the window reports exact known rows remaining above/below. `Enter` opens the selected authoritative run in the Fleet lobby, including when selecting a workflow/nested row. With mouse dispatch, an unmodified left click on a roster worker or navigation row opens the same inspection route; modifier clicks are not consumed. `Esc` releases selection without hiding passive rows. Printable navigation keys are not intercepted before activation. `/subagents-fleet` always opens full inspection, including when no estimated passive space remains.

Pi's global expand intent still shows detailed Fleet rows; local Fleet selection does not change it. In the full lobby, `Enter`/`H` use an available Inspect plugin. Existing child-specific raw logs, paths, complete task/output, provenance, steering and stop controls are unchanged. Counters represent only available producer facts; wrapper totals are not silently added to child usage. Attention updates are immediate, not debounced away. Successful completions remain quiet; failed/paused notices and native supervisor dialogue are unchanged.

See [the source design and evidence](lower-fleet-roster/design.md) for the supported boundary and live-TTY limitations.

## The fleet inspector

`/subagents-fleet` opens the live fleet inspector with current-session foreground work, recent async children, structured Markdown/tool transcripts, and completed output/session paths.

Default keys:

- `↑`/`↓` or `j`/`k` — select a child
- `K`/`J` (Shift+k / Shift+j) — scroll output one line
- `PgUp`/`PgDn` — scroll output one body viewport page (structured headers stay pinned)
- `x`/`Ctrl+O` — toggle tool details, including the full `bash` command (multiline commands show every line)
- `r` — refresh
- `Esc` — close
- `Enter` — open the selected inspectable async child through the available Inspect plugin
- `s` — compose an acknowledged message to a selected live async child; Tab cycles `steer`, `follow_up`, and `auto`
- `D` — stop a selected child's top-level async run after confirmation
- `H` — open the selected active async child through the available Inspect plugin

In fullscreen mode with Pi mouse reporting enabled, primary-click a visible roster row to select that child. Wheel or trackpad input over the output pane (including its pinned header) scrolls the same viewport as the keyboard. Owned wheel events stay inside the inspector, even at the top and bottom. New output follows the bottom until you scroll away; reaching the bottom resumes following. Steering/redo drafts and stop confirmation retain input ownership, and Prompt Audit blocks roster clicks. Footer shortcuts remain text hints, not buttons.

In regular (non-fullscreen) mode, the terminal retains mouse scrolling and scrollback ownership; internal-pane wheel scrolling and roster clicking are not promised. Use the keyboard controls above to navigate clipped inspector output in either mode. The extension does not enable terminal mouse tracking.

Set `fleetKeybindings` in the extension config to replace inspector-level keys when a terminal intercepts keys such as `PgUp`, `PgDn`, `Home`, or `End`. Prompt modes keep fixed keys such as `Esc`, `Enter`, `Tab`, and stop-confirmation `Y`/`N`.

Enter and `H` use the available Inspect plugin. Inside tmux, this includes the bundled tmux plugin: it splits the focused window, runs the inspector pane there, and records a binding, so `status` and `close` are available and ordinary tmux keys such as the prefix keep working in the pane. On macOS with Ghostty 1.3+ (TERM_PROGRAM=ghostty), this includes the other bundled open-only plugin using Ghostty's preview AppleScript API; status and close are unavailable because no binding is written. In a child-specific inspector, type ordinary guidance and press Enter to send it through the acknowledged steer channel; `steer <message>`, `status`, and `stop` remain available as explicit controls. The bundled Herdr plugin uses Herdr 0.7.5+.

Without a TUI, `/subagents-fleet` retains the textual `subagent_status({ view: "fleet" })` fallback, and mutations use explicit commands: run `/subagents-stop` and pick from the selector, or use `/subagents-stop <run-id>` / `subagent_stop({ ids: ["..."] })` when you already know the id.

Use `/subagents-detach [run-id]` only for an active foreground single-subagent run you want to leave running without terminating; the eventual result remains available through status/wait. A detached foreground child runs inside the current pi-subagents runtime. When `/reload`, a session resume, or a session switch replaces that runtime, the child is stopped, and `status` then shows it as stopped with the reason. `resume` continues it from its session.

Set `foregroundDetachShortcut` in `~/.pi/agent/extensions/subagent/config.json` to bind the same action to a shortcut. The running foreground card shows the configured shortcut beside its live-detail hint:

```json
{
  "foregroundDetachShortcut": "ctrl+b"
}
```

Pi binds `Ctrl+B` to editor cursor-left by default. The extension shortcut takes precedence, but Pi reports the conflict at startup. To reserve the key without that warning, override the editor action in `~/.pi/agent/keybindings.json`:

```json
{
  "tui.editor.cursorLeft": "left"
}
```

If something feels misconfigured, run `/subagents-doctor` or ask: "Check whether subagents and intercom are set up correctly."

## Host inspection protocol (RPC)

RPC hosts receive live async status through the bounded `subagent-async` widget
(`PI_SUBAGENT_ASYNC_JSON:` payload). Step nodes report the `agent` the child
runs as, and the `model` and `thinking` level it runs on once its status reports
them. For on-demand
detail — a child's delegated task, transcript window, or final output — hosts
can invoke the extension command:

```text
/subagents-inspect-rpc <requestId> <asyncId> [childId] [--lines N]
```

Extension commands execute inline over Pi RPC without a model turn. The reply
arrives as a single emit-then-retract update on the dedicated `subagent-inspect`
widget key: the first (and only) line is `PI_SUBAGENT_INSPECT_JSON:<JSON>` with a
versioned `pi-subagents.inspect-reply` payload correlated by `requestId`. Hosts
must not render this widget; they should buffer the payload by `requestId` and
drop unmatched replies.

Inspection properties:

- Read-only and on demand: nothing is persisted, broadcast, or added to
  notification details; every request re-reads canonical run artifacts after
  the same reconciliation the status action performs.
- Session-scoped: runs owned by another session fail with `foreign_session`;
  unknown ids fail with `not_found`; cleaned-up artifacts fail with `stale`.
- Bounded: per-field string caps, a message-count cap (`--lines`, max 200), and
  a hard 64 KB serialized budget with explicit `truncated` markers.
- No filesystem paths appear in the reply.
- `task` is the child session's first user message and is only populated when
  it is genuinely attributable (fresh-context child whose session file fits the
  read window); forked children omit it.
- `resolvedModel` (`{ provider, model }`) is the pair Pi recorded on the
  inspected child's latest own assistant reply, never the requested model. It is
  absent before the first reply, for run-level inspection of a multi-step or
  workflow run, and for runs recorded before pi-subagents reported it.
- `childId` is exactly the node id the host received in the status snapshot
  (step `workflowKey`/`runId`/`step:<index>`, or a nested run id).

In TUI mode the command only points at the interactive `/subagents` inspector.

## Async run artifacts

Async runs write machine-readable lifecycle artifacts for observability and workflow gates:

```text
<tmpdir>/pi-subagents-<scope>/async-subagent-runs/<id>/
  status.json
  events.jsonl
  output-<n>.log
  subagent-log-<id>.md
```

- `status.json` powers the widget and `subagent_status` output.
- `events.jsonl` contains wrapper events plus child Pi JSON events annotated with run and step metadata, including correlated `subagent.steer.requested`, `scheduled`, `routed`, `queued`, `delivered`, `failed`, and `recovered` events plus failure/partial/recovery notices.
- `output-<n>.log` is a live human-readable tail.

For a top-level async run, `details.asyncDir` points at that directory; the final summary is written to Pi's subagent results directory as `<runId>.json`. Nested async runs use the same shape under the nested async root and are discoverable through status projections that read the nested-run registry. These files are append/update artifacts only; interactive foreground behavior is unchanged.

The result file is consumed and deleted once its completion notice is delivered. Before deletion, the watcher writes a versioned replay record under `<resultsDir>/completion-replay/<runId>.json` and a bounded output archive under `<resultsDir>/output-archives/<runId>.json`. Replay records expire with the completion deduplication window and are best-effort temporary state, not a permanent run ledger.

`subagent_wait` surfaces a slim projection of each terminal payload it covered in its own tool-result `details.completions` — run identity, per-child agent/`runId`/success, artifact paths, and the bounded `archivePath`, without duplicating output text. It reads the replay when watcher delivery or a watcher restart has removed the one-shot result file and in-memory completion state is unavailable. Durable non-blocking wait subscriptions use the same replay in their delivered details. Workflow result files record each child's `runId` explicitly, since a workflow child's `artifactPaths` entry points at its saved output rather than the artifact files keyed by the id. Extensions observing `tool_result` events can read run and artifact identity from there instead of parsing the text summary.

Output archives reference an existing child output artifact or session file when one is available. For children without either file, the archive stores a per-child `result-tail` entry with `resultIndex`, bounded to 64 KiB per child, and records whether it was truncated. Replay and archive JSON use `version: 1`; consumers must ignore unknown fields.

Nested fanout status is stored as compact sidecar event/registry metadata and merged into parent status views and result/intercom payloads; full recursive status snapshots are not embedded in parent result files.

Consumers should read these JSON files instead of scraping terminal output. Unknown fields and event types should be ignored for forward compatibility.

Companion UIs and RPC hosts that need low-latency child lifecycle hints can
subscribe to the `subagent:child-status` event advertised by RPC `ping` as
`events.childStatus`. The payload uses `type: "subagent.child-status"`,
`version: 1`, `runId`, `childId`, `status` (`"started"`, `"stopping"`, or
`"stopped"`), `ts`, and optional child metadata such as `asyncDir`, `stepIndex`,
`agent`, `childRunId`, `workflowKey`, `phase`, and `label`. Async
Workflow script roots emit `"started"` once the keyed child has a concrete
launch identity; `childId` and `workflowKey` are the stable workflow key, while
`stepIndex` is only a convenience projection for the current status snapshot.
These events are observer hints only. They can duplicate across the live event
bus and async replay paths, and they are not replayed after a host restart.
Status snapshots remain authoritative for recovery and final state. Child stop
control still uses the normal `stop` request with `childId`; there is no separate
child stop API.

### Status and result fields

The status/result fields are: `lifecycleArtifactVersion`, `runId`/`id`, `sessionId`, `mode`, `state`, `startedAt`, `lastUpdate`, `endedAt`, `durationMs`, `cwd`, `asyncDir`, `sessionFile`, `outputFile`, `workflowGraph`, `steps`, `results`, `totalTokens`, `totalCost`, `model`/`requestedModel`, `toolCount`, `turnCount`, optional `launchResolvedExtensions`, optional `runtimeAcknowledgedExtensions`, and nested `children` when a child is allowed to launch subagents.

A workflow child's own status adds `parentWorkflowRunId` and `workflowKey`. Use that pair to bind the child to its workflow. The child's `toolCallId` is a launch id the workflow host generates for that child, not the id of the parent tool call that started the workflow. While an async child runs, its session path is in `steps[0].sessionFile`; the top-level `sessionFile` is written when it completes.

`requestedModel` records the launch's requested model (the explicit `--model` override, else the agent's configured model) before registry normalization.

`launchResolvedExtensions` is parent-resolved launch intent only: it reports opaque extension identifiers and whether ambient extensions were disabled, without exposing raw extension paths or claiming the child runtime acknowledged that those extensions loaded.

### Runtime extension acknowledgement

Cooperating child extensions can acknowledge child-runtime registration by emitting `subagent:acknowledge-extension` on the child session's `pi.events` bus with payload `{ id: string }`. The process that hosts the child session (the parent for foreground children, the runner for background children) captures the acknowledgement in memory.

Acknowledgement ids are self-declared opaque strings. They must be non-empty, at most 128 characters, contain only `A-Z`, `a-z`, `0-9`, `.`, `_`, `:`, `@`, `+`, or `-`, and must not contain `/`, `\`, or `..`.

The reported `runtimeAcknowledgedExtensions` projection is `{ version: 1, source: "child-runtime", ids, omitted }`. It deduplicates ids, keeps at most 32 ids, and counts additional valid unique ids in `omitted`. It is best-effort observability only: absence means no cooperating extension acknowledged, and presence means only that the extension registered in the child runtime, not that its tools, health checks, or features succeeded. Late acknowledgements after terminal serialization are ignored.

### Lifecycle events

`events.jsonl` records lifecycle transitions such as `subagent.run.started`, `subagent.step.started`, `subagent.step.completed`/`failed`/`paused`/`stopped`, control attention events, nested interrupt failures, and `subagent.run.completed`/`stopped`. Run boundary events include the lifecycle artifact version.

### Process-terminal proof

Lifecycle artifacts include `process-terminal-candidate.json` (private runner evidence) and `process-terminal.json` (the public proof projection).

A proof is `observed` only after the live parent observes the exact detached runner's `close` event and any tracked canonical-session lease is free. Children run inside the runner process, so the candidate records no separate writer processes. If the observer is unavailable, the proof is `unknown`; do not infer process exit from `endedAt`, result-file existence, PID disappearance, or lease-directory absence.

When a finished run's runner PID is confirmed dead and `process-terminal.json` is still `pending`, for example because the Pi that launched it has exited, a status read writes `process-terminal-unobserved.json` with an `unknown` proof (reason `observer-unavailable`). It never touches `process-terminal.json`; status readers report it only while `process-terminal.json` is still `pending` for the same runner, so a close that is observed later still wins.

The `subagent:process-terminal` event and RPC `ping.capabilities.processTerminalProof` expose this status. Process proof is point-in-time evidence and remains separate from execution success or stopped/non-resumable state.

### Finding child responses in session history

Pi writes assistant responses to the child's session file. For a fresh nested run with a file-backed parent, look under `<parent file directory>/<parent filename without .jsonl>/<run id>/run-<index>/session.jsonl`. Prefer the actual path in `status.json` (`steps[index].sessionFile`) when available; other launch modes can use a different directory or filename.

A reader that only scans the top level of the sessions directory will miss these files. A tool launch without a parent session file can also place its child sessions under a `pi-subagent-session-*` directory in the system temporary directory instead. Neither case means Pi dropped a response. The usage ledger lives outside this repository, so its scan depth and the cause of its historical missing responses were not verified.

The external-job follow-up derives a root from the parent file when there is one. Workflow launches forward an explicit session directory or the first trusted root derived from the parent. Host preflight cannot derive a child directory without a supplied root or directory. Without a file or directory, a launch that enables sharing can still use Pi's default session storage; a launch with persistence disabled keeps the session in memory. The reviewed paths do not drop an available session root.

An assistant `message_end` in `events.jsonl` mirrors the child's message, including `message.responseId` and any `message.billing` object Pi supplies. A reader of both sources can deduplicate on the provider's response ID when present. If the provider does not supply an ID, pi-subagents does not substitute one. The event file can reach its size limit, so use the session file for complete history when available.

### Launch facts on the child's session header

When pi-subagents creates a child's Pi session, it hands Pi seven launch facts for the session file's header line: `parentSessionId`, `parentRunId` (the pi-subagents run the child belongs to), `agentType`, `depth`, `requestedModel` (as asked, for example an alias), `requestedEffort` and `launchedAt` (UTC). A fact pi-subagents does not know is absent: `requestedModel` is absent when the model is inherited from the parent, and `requestedEffort` when the launch asked for none. A Pi that predates the `launch` session option ignores it for a session created in a directory or in memory. For a child given a named session file that does not exist yet, pi-subagents sets the fields on the header itself, as it does `parentSession`, so they are written by any Pi. A named file that already exists keeps its header.

Two kinds of child get none of the seven. A child run by an external runner such as Claude Code, Codex or Cursor is not a Pi session. A child placed on a machine is a Pi session started from a command line in a Herdr or Rex pane, and Pi's command line has no flag for these facts, so a placed child's header carries none of them.

### Child session files in async status

For async runner steps, once an in-process Pi child ends, `status.json` records
`steps[index].sessionFile` as the path reported by Pi, the named launch path if
Pi did not report one, or `null` if neither is available. An omitted field can
still mean the child has not launched or ended, or that an older runner wrote the
record. This does not change session storage or `mission.json`.

A launch keeps the child in memory when it has no named file, no session directory,
and persistence is not enabled. The ordinary `subagent` tool launch supplies a
session root even without a parent file (using a temporary directory). Other
entry paths differ:

| Launch path | How a child can run without a file | Reachable from `subagent` |
| --- | --- | --- |
| Direct foreground execution | No file or directory and sharing disabled. | Not through ordinary tool delegation, which supplies a root. |
| Direct async single, chain, or runner execution | No directory, no named step files, and sharing disabled. This also applies to dynamically added steps without a named file. | Not through ordinary tool delegation, which supplies a root. |
| Workflow launch without a parent file | The workflow itself may have no explicit directory or trusted parent root. A child launched with neither its own storage nor sharing would use memory. | The tool's workflow entry can have no root, but ordinary child delegation still derives its own root. |
| External-job follow-up | The tool forwards a session root only if the parent has a file. This launches an external runner, not an in-process Pi session. | Yes, as an external-job action. |
| Host preflight | Without a supplied root or directory, preflight cannot derive child storage. Preflight itself does not launch a child; a host that launches without supplying storage follows the foreground or async rules above. | The tool derives its own storage; a host preflight call is not a tool launch. |

Even with file storage enabled, Pi can end without reporting a file if it never
persists the session. Machine-placed and external-runner steps are unchanged.
For a machine-placed Pi step, status keeps the launch's named `sessionFile` if
one was supplied; otherwise the field is omitted. The placed session interface
does not report the machine's actual file path.

### Child session events

Both launch paths subscribe to the child session's event stream directly; there is no stdout protocol. The `events.jsonl` artifact mirrors those events with `message_update` dropped and each `tool_execution_update` kept without its streamed `partialResult`, and the transcript records them with `message_update` projected the same way pi's JSON mode prints it. `agent_end.willRetry` defers completion until the child settles, and `agent_settled` is the terminal watermark; a child whose run does not settle shortly after its terminal event is aborted and finished without it.

### Completion notification diagnostics

For an instrumented parent session, enable Node's opt-in debug sink **before starting Pi**:

```sh
NODE_DEBUG=pi-subagents-notify pi 2>notification-debug.log
```

This writes bounded JSON records prefixed `PI-SUBAGENTS-NOTIFY <pid>:` to stderr, not run artifacts or chat. The capture also contains other stderr output; review it before sharing. Records contain only `reason`, sanitized `id`/`runId` (up to 128 characters each), and `source`; task/output text, paths, credentials, and exception bodies are not included.

- `disposed`, `missing_session`, `foreground_session_mismatch`, `not_owned`: delivery rejected by an existing guard.
- `emit_foreground_session_mismatch`, `emit_not_owned`: ownership/session recheck rejected emission.
- `intercom_delivered`, `deduped_ttl`: already acknowledged; no new message needed.
- `deduped_pending`: shares an in-flight delivery promise.
- `batch_deferred`: held for batching, **not lost**; look for a later emission or disposal record for the same run.
- `send_accepted`, `send_failed`: `sendMessage` returned or threw, respectively. Acceptance is not proof the model read the message; failures remain retryable.
- `dispose_pending`: notifier shutdown left held results unacknowledged for later delivery.

Without `NODE_DEBUG`, tracing only checks the debug-enabled flag: no identity sanitization/serialization, diagnostic buffering, or log I/O. Existing delivery guards, TTL, timers and batching are unchanged. Traces cover notifier decisions only, not discovery gaps; absence of a trace does not diagnose the original missing-notification symptom.

## Workflow and debug artifacts

Each scripted workflow stores runtime artifacts under a workflow artifact directory. The on-disk directory is still named `chain-runs` for compatibility. With the default `artifactDir: "session"` or with `"temp"`, it is user-scoped temp storage. With `artifactDir: "project"`, the root is `<cwd>/.pi/subagents/chain-runs/`:

```text
<tmpdir>/pi-subagents-<scope>/chain-runs/{runId}/
```

A run directory may contain files such as `context.md`, `plan.md`, `progress.md`, and `parallel-{stepIndex}/.../output.md`. User-scoped temp workflow artifact directories older than 24 hours are cleaned up on extension startup; project-local and explicit persistent roots are not age-scanned.

Debug artifacts live under `{sessionDir}/subagent-artifacts/`, `.pi/subagents/artifacts/` for project-scoped runs, or a user-scoped temp artifact directory. Single-run relative `output` files are saved under `{artifactsDir}/outputs/{runId}/` unless `singleRunOutputBaseDir` is configured. For lane, review, council, and gate reports, prefer these managed artifacts or the aggregate workflow result instead of repo-root `reports/` files. Copy only final durable evidence to session memory, a mission artifact, a PR/comment, or an approved docs path. Per task you may see:

- `{runId}_{agent}_input.md`
- `{runId}_{agent}_output.md`
- `{runId}_{agent}.jsonl`
- `{runId}_{agent}_meta.json`

Metadata records the parent session id, timing, usage, exit code, the resolved model, and the resolved acceptance ledger with its parsed child report. A strictly guarded retained-session recovery after a verified compaction abort may continue once on that same model; it never selects another model.

For npm package projects, project-scoped artifacts need a `.npmignore` rule (or `.gitignore` when no `.npmignore` exists) or a `files` allowlist that does not include `.pi/subagents/`. pi-subagents warns at launch when these package settings can include the artifacts. Use `artifactDir: "session"` or `"temp"` to keep them outside the package worktree.

## Sessions

Session files are stored under a per-run session directory. With `context: "fork"`, each child starts from a branched session file produced from the parent's current leaf (foreground children open it in-process; background children receive it as `--session`). That is a real session fork, not an injected summary. An omitted launch `context` that resolves through `defaultContext: fork` uses the same branch when the parent session file and current leaf exist, and otherwise starts fresh.

A child session's header records the launching session's file as `parentSession`, the field Pi uses for its own forks, so a reader can find the parent session without parsing the directory layout. A nested child points at the session of the child that launched it. Run metadata (`{runId}_{agent}_meta.json`) also records `parentSessionId`, the launching session's id.

## Completion notifications

Async completions belong only to the originating session. The result watcher emits `subagent:async-complete` for detached runs. Awaited workflow children emit it when they settle, with `awaitedByWorkflow: true`, `parentWorkflowRunId`, and `triggerTurn: false`. They do not send a separate child notification or turn.

Successful sibling completions are held briefly and delivered as a quiet grouped completion when they finish within a short window (see `completionBatch` in [configuration.md](configuration.md)), avoiding unread markers on inactive tabs. Failed and paused completions remain visible and fire immediately.

## Events

Async events:

- `subagent:async-started`
- `subagent:async-complete`
- `subagent:jobs-changed` (see [extension-api.md](extension-api.md#refresh-a-host-view-without-polling))

For regular async starts, the `subagent:async-started` payload includes redacted `task` and `goal` prompt fields. Single, chain and parallel starts also include `description`: the first agent's description, or its name when it has none, never the task prompt. Async workflow script roots emit the same event with `mode: "workflow"` after their initial `status.json` is durable; workflow roots can omit `task`, and any included prompt fields are redacted. Their keyed children are then announced dynamically through `subagent:child-status`. Companion UI extensions can combine those hints with the authoritative live lifecycle artifacts under `asyncDir` without scraping terminal output.

Foreground lifecycle event:

- `task:subagent:lifecycle`

A foreground single run emits it with `status: "started"` when the child launches and `"completed"`, `"failed"` or `"aborted"` (stopped or paused) when it ends. Payload: `id` (the run id), `agent`, `description` (the agent's description, never the task prompt), `success` (terminal events only), `mode: "foreground"`, and `parentWorkflowRunId` / `workflowKey` when the run belongs to a workflow. A child detached to the background reports its terminal status when it exits. Hosts that only listen for `subagent:async-*` can use this event to show foreground runs. `subagent:foreground-complete` is unchanged.

Intercom delivery events:

- `subagent:control-intercom`
- `subagent:result-intercom`

`src/extension/index.ts` registers the notification handler that consumes `subagent:async-complete`. A background run's `needs_attention` events and its 30-minute check-in are posted as parent notices; other control events show only in status views (see [`control`](configuration.md#control)). Control events are persisted for async runs. Native supervisor requests are delivered only to the exact parent session that spawned the child.

`pi.events` is in-process only. It does not reach separate Pi processes or child subagents; use the file lifecycle artifacts or `pi-intercom` for cross-process coordination.
