# pi-profiler

A single static Go binary that analyzes saved Pi performance evidence offline or
profiles a running Pi from inside a jail. Saved reports include caller stacks,
sample counts, timing-gap warnings and optional flight-recorder correlation.
Live modes sample JavaScript stacks, read existing performance logs and write artifacts.

It exists because picking a hot loop apart was ad hoc. The 2026-10-16 profile of a
live Pi needed a hand-written CDP sampler, and the freeze that matters — the
ten-second one — is over before anyone attaches. This is that sampler, with the
consent and identity checks a subagent lane needs to run it unattended.

The system reference, safety invariants, and settled decision ledger live in
[`docs/reference/pi-profiler.md`](../../../docs/reference/pi-profiler.md).

**This is the supported command for external live attachment.** Inside Pi, `/profile`
uses a quiet in-process collector; `/perf-report` reports its existing recordings.
For external attachment, `./pi-profiler --pid N
--seconds S` is the whole invocation: it finds the target's own loopback inspector, so
no endpoint is hand-discovered and no signal is sent. The Node collector
[`tools/pi-profile-live.mjs`](../../../tools/pi-profile-live.mjs) is no longer a second way to do
this — it delegates the pid-only run here and remains only as the portable single-file
artifact for a machine without the repo. The supported command, its refusals and its
comparison artifact are stated in
the profiler command reference.

## Saved profiles and easy feedback

In the affected Pi, run `/perf-report`. It creates a private offline evidence bundle
and sends bounded report pointers to the agent for analysis. It never starts a new
capture or attaches. The bundle stays local; its pointer message enters the normal
session context. Use the on-demand `pi-performance-report` skill for the workflow.

From a shell, the executable teaches the reporting interface:

```sh
pi-profiler report --help
pi-profiler report ./cpuprofile.json --json
pi-profiler report --latest --pid 71 --json
```

Report mode writes nothing unless `--output DIR` requests a new private bundle.
It refuses overwrites, malformed profiles and oversized evidence. Self and unique
inclusive sample counts are separate from CPU utilization; recursive callers count
once per sample. Initial sampling gaps are warnings, not hot-function CPU claims.
New in-process captures include UTC request bounds and a random per-process
identifier in `capture.json`. The shortcut requires matching capture identity,
not just a numeric PID that another process could reuse. After relaunch, or for older
recordings without that identifier, choose a saved profile deliberately through the
standalone command. Legacy files remain usable there; unavailable clock/process
identity and recorder window limitations stay explicit. Recorded cause labels are
hints, not verified causes.

## Usage

```console
$ just profiler-build                                   # once, from the repo root
$ cd yolo-packs/pi-profiler/src
$ ./pi-profiler --pid 1234 --seconds 15
$ ./pi-profiler --auto
$ ./pi-profiler --session 01a147d4-e9ba-7465-a5b9-9b44142ee4e6
$ ./pi-profiler --promote "$YOLO_DURABLE_DIR/pi-profiler/<run>/summary.json"
```

`just profiler-build` runs `CGO_ENABLED=0 go build -trimpath -o ./pi-profiler-go ./cmd/pi-profiler`
in this directory, so the binary lands where the launcher expects it; this directory's own
`.gitignore` names `/pi-profiler-go`, so a build never shows up as a diff.

The launcher script `./pi-profiler` execs `./pi-profiler-go` and refuses with the
build command when the binary is missing; it never compiles on first use, which is the
same shape as [`tools/bedrock-spend`](../../../tools/bedrock-spend/).

| Flag | Meaning |
| :--- | :--- |
| `--pid N` | profile this pid; refused when it is not a node/pi process |
| `--session ID` | profile the process whose perf log names this session id |
| `--auto` | the one live pi process; **refused when there are zero or several** |
| `--seconds N` | bounded sampling window, 1..60 (default 15) |
| `--interval-us N` | CPU sampling interval in microseconds (default 10000) |
| `--port N` | inspector port to discover; default is the target's own loopback listener, found by pid |
| `--on-stall MS` | arm and wait (no timeout) for the first `event_loop_stall` ≥ `MS` (positive integer, optional `ms` suffix), then capture one `--seconds` window after it and close the inspector |
| `--spans-only` | read the perf spans only; the inspector is never touched |
| `--ui` | measure UI responsiveness instead: the main thread's on-CPU versus runnable-wait split, the jail's CPU, the machine's busy share, pressure, the competing processes, and the event-loop stalls. `/proc` only — no signal, no inspector, no pause |
| `--session-log PATH` | read one session transcript instead of a process: what a frame cost, how it moved as the session grew, what the transcript is made of, and the tool calls' wall time. Names no target |
| `--consent` | allow one `SIGUSR1` to open the inspector for the window only |
| `-o, --output DIR` | kept artifact directory (default `$YOLO_DURABLE_DIR/pi-profiler/<stamp>-<pid>`) |
| `--max-bytes N` | per-artifact cap (default 16 MiB) |
| `--promote PATH` | copy one artifact file into `docs/pi/evidence/<same file name>` under the repository root (walking up from the working directory to `.git`), creating the directory if absent and printing the destination path. A mode of its own: captures nothing, refuses to combine with capture flags, and refuses (writing nothing) if the source is missing or not a regular file, if the destination already exists, or if no repository root is found |

The live-process and transcript modes write a kept directory and nothing under `/tmp`. The default is
`$YOLO_DURABLE_DIR/pi-profiler/<stamp>-<pid>` (`-0` for `--session-log`, which names no
pid); `-o DIR` overrides it and must be an absolute path.

| Mode | Command | Artifacts in that directory |
| :--- | :--- | :--- |
| capture | `./pi-profiler --pid 1234 --seconds 15` | `cpuprofile.json` (the raw profile), `report.txt` (the ranked report), `report.jsonl` (one record per hotspot, stack, stall and span, so another agent can analyze the capture without re-running it), `summary.json` (the comparison artifact: the sample count and the top fifteen frames' self and inclusive percentages, in rank order, so two captures diff mechanically) |
| armed (`--on-stall`) | `./pi-profiler --pid 1234 --on-stall 500 --seconds 15` | same as capture once a stall triggers (plus a `STALL ARM` section and `arm` record naming the trigger gap and stating that the stall had already ended when the window began); if interrupted before a stall, writes `report.txt`, `report.jsonl`, and `summary.json` (`captured: false`) with no `cpuprofile.json` |
| spans only | `./pi-profiler --pid 1234 --spans-only` | `report.txt`, `report.jsonl`, `summary.json` (with `captured: false`) — no `cpuprofile.json`, because the inspector is never discovered |
| UI | `./pi-profiler --ui --pid 1234 --seconds 20` | `ui-report.txt`, `ui-report.jsonl` |
| transcript | `./pi-profiler --session-log ~/.pi/agent/sessions/<dir>/<session>.jsonl` | `session-report.txt`, `session-report.jsonl` |

**Measured:** a JS CPU profile sampled over the inspector; the perf spans pi core
already wrote (`event_loop_stall` and the `wc_*` spans); the main thread's on-CPU
versus runnable-wait split; the jail's cgroup CPU; the machine's busy share and
`/proc/pressure/cpu`; the competing processes; and a transcript's render windows,
composition and tool-call wall time.

**Not measured:** heap (`--heap` is recognized and refused by name); source-mapped
frames (a frame in a bundled chunk is reported raw and marked `raw-bundle`/
`unresolved`); why a stall began (the perf log records the gap, not the cause); a child
process's own cost (a subagent runner is one competitor row, not a breakdown); and the
terminal write and host diff outside a render.

## The UI question: `--ui`, `--session-log`, and the board harness

Three instruments answer "why is the interface slow", and each one is honest about the
part it cannot see. The measurements they produced on live sessions are in
the UI frame-cost notes.

```console
$ ./pi-profiler-go --ui --pid $(pgrep -x pi) --seconds 20     # ui-report.txt/.jsonl
$ ./pi-profiler-go --session-log ~/.pi/agent/sessions/--workspace--/<session>.jsonl
$ node tools/pi-ui-frame.mjs --iterations 300                 # frame-cost.json
```

- **`--ui`** samples the process from outside for a bounded window: the main thread's
  `schedstat` split (on a CPU versus runnable-but-not-running), the jail's cgroup CPU, the
  machine's aggregate `/proc/stat`, `/proc/pressure/cpu`, and every competitor's CPU. It
  then reads the perf log *after* the window, so a stall that ended inside it is counted.
  `VERDICT` names machine-load or session-cost by a stated two-sided rule (wait ≥ 20% of
  the window, or on-CPU ≥ 50%), so a reader can disagree with the line and still use the
  numbers.
- **`--session-log`** reads the frames pi core already recorded (`pi.core-responsiveness`:
  requests, coalescing, render count and time, full redraws), the transcript's composition
  by bucket with the model-visible share separated from log-only records, and each tool
  call's wall time. It streams the file, so a 33 MiB session costs one pass.
- **`tools/pi-ui-frame.mjs`** times the board's own `render(width)` through the published
  widget factory — production code, not a copy — and reports wall p50/p95 *and* CPU per
  render, because on a loaded machine the p95 is a scheduling number rather than a render
  number. It is not a TUI frame: the host's diff and terminal write are outside it.

```console
$ node --test tests/pi-ui-frame.test.mjs
```

## What it refuses to do

- **Never `/tmp`.** Artifacts go to `-o`, or under `$YOLO_DURABLE_DIR`. A `/tmp` path
  is refused outright.
- **Never signals without `--consent`.** A pi process in a jail opens an inspector on
  an ephemeral loopback port at startup (the `pi-inspector` extension; `PI_INSPECTOR=0`
  disables it, and outside a jail it stays closed unless `PI_INSPECTOR=1`), and the
  tool finds that port by pid, so the normal attach needs no signal. If no inspector is open, the tool refuses and prints the remedy. With
  `--consent` it announces the `SIGUSR1`, captures, and closes the listener it opened
  with `process._debugEnd()` in a finally path.
- **Never pauses.** `Debugger.pause` and stepping are absent by construction.
- **Never contends for the inspector port.** If the port is held by another process,
  the tool names the holder's pid and refuses.
- **Never guesses between several inspectors.** Discovery probes the target's own
  loopback listeners and exactly one may answer as a Node inspector. Zero is the consent
  gate's refusal, which names the remedy; several is a refusal that names every port that
  answered, because attaching to the wrong one profiles another process. `--port` is the
  way to choose deliberately.
- **Never leaves an over-cap artifact unmarked.** A JSON artifact too large to write
  is omitted with a named reason rather than cut into invalid JSON; a capped JSONL
  sidecar ends in a `truncation` record; the text report names its own cut.
- **Never guesses at attribution.** Source maps are not resolved in this cut, so a
  frame in a built chunk is reported as that raw location and marked
  `raw-bundle`/`unresolved` — not as a plausible-looking source file.

## Built, run, tested

```console
$ just profiler-build                    # from the repo root: the binary the launcher execs
$ cd yolo-packs/pi-profiler/src
$ CGO_ENABLED=0 go build ./... && go test ./...
$ cd ../../.. && python3 tests/pi-profiler.test.py
```

`tools/fork-check.py` runs the build and `go test ./...` whenever a path under
`yolo-packs/pi-profiler/src/` changes. It leaves the shared Go build cache alone
(`~/.cache/go-build`).

## Not in this cut, and the settled decisions

This cut delivers the capture core, `--on-stall`, `--ui`, `--session-log`, `--promote`,
and pack delivery (`yolo-packs/pi-profiler/`). Every decision named below is recorded in
[`OQ-PP1` through `OQ-PP5` in the system reference](../../../docs/reference/pi-profiler.md#decision-ledger).

| Deferred | Whose decision |
| :--- | :--- |
| Heap snapshots (`--heap` is recognized and refused by name) | [`OQ-PP2`](../../../docs/reference/pi-profiler.md#OQ-PP2) option C |
| Source-map resolution | [`OQ-PP2`](../../../docs/reference/pi-profiler.md#OQ-PP2) option D |

### Settled implementation choices

- **CDP is the standard library plus a hand-written minimal WebSocket client**
  (`internal/cdp`). Four domains are used, the frame codec is ~100 lines and unit
  tested, and this adds no dependency
  ([`OQ-PP4`](../../../docs/reference/pi-profiler.md#OQ-PP4) option B).
- **Perf-span collection is always on and always reads the whole log** (surfacing
  `event_loop_stall` and the `wc_*` spans;
  [`OQ-PP5`](../../../docs/reference/pi-profiler.md#OQ-PP5) option C).
- **`--auto` refuses unless exactly one live pi process exists**
  ([`OQ-PP5`](../../../docs/reference/pi-profiler.md#OQ-PP5) option A).
- **Artifacts default to a stamped directory under `$YOLO_DURABLE_DIR`**, with
  explicit single-file promotion into `docs/pi/evidence/` via
  `--promote <artifact-path>` — [`OQ-PP3`](../../../docs/reference/pi-profiler.md#OQ-PP3)
  option B (owner ruling 2026-11-25).
- **Discovery sends `GET /json/list`.** The original 2026-10-17 requirement said `POST`;
  Node's inspector serves that path over GET only and answers a POST with
  `400 WebSockets request was expected` (measured against Node 24.21.0), and the
  shipped collector uses GET too.

## Credit

No third-party code is included: the WebSocket client and the profile analysis are
written here against the standard library. Nothing to notice yet — the moment
a third-party library is added ([`OQ-PP4`](../../../docs/reference/pi-profiler.md#OQ-PP4)), its license
notice lands here and in the pack that ships the binary.
