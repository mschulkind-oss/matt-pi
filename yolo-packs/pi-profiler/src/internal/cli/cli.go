// Package cli is the profiler's flag surface, its consent gate, and the order it acts
// in.
//
// The order matters more than the code: the target is resolved and printed before
// anything is signalled, the consent gate decides before the inspector is touched, and
// the close runs in a finally path because a leaked listener on a jail's single
// inspector port blocks every later probe (downside (c)).
package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/cdp"
	"github.com/mschulkind-oss/pi-profiler/internal/perf"
	"github.com/mschulkind-oss/pi-profiler/internal/profile"
	"github.com/mschulkind-oss/pi-profiler/internal/report"
	"github.com/mschulkind-oss/pi-profiler/internal/target"
)

// Exit codes. A refusal is not a failure of the tool: it is the answer the safety
// rules require, and it gets its own code so a caller can tell them apart.
const (
	ExitOK      = 0
	ExitFailure = 1
	ExitUsage   = 2
	ExitRefusal = 3
)

// Defaults. The sampling interval matches the recovered 299 s profile; the window cap
// matches the shipped Node collector's `--seconds 1..60`.
const (
	DefaultSeconds    = 15
	MaxSeconds        = 60
	DefaultIntervalUS = 10000
	MinIntervalUS     = 100
	MaxIntervalUS     = 1000000
	AttachTimeout     = 10 * time.Second
)

// Options is the parsed command line.
type Options struct {
	PID        int
	Session    string
	Auto       bool
	Seconds    int
	IntervalUS int
	Port       int
	Consent    bool
	Output     string
	MaxBytes   int64
	SpansOnly  bool
	UI         bool
	SessionLog string
	OnStallMs  int
	Promote    string
}

// Usage is the help text, and the one-line remedy the consent gate repeats.
const Usage = `pi-profiler — inspect saved performance evidence or profile a running Pi

Usage:
  pi-profiler [--pid N | --session ID | --auto] [options]
  pi-profiler --promote PATH
  pi-profiler report PROFILE [--json] [--stalls LOG]
  pi-profiler report --latest --pid N --json

Saved evidence: report --help teaches offline analysis and private bundles; it never
attaches to a process. Pass a profile path or --latest, not a new live capture.

Target (exactly one; --auto refuses when the answer is ambiguous):
  --pid N            profile the process with this pid
  --session ID       profile the process whose perf log names this session id
  --auto             the one live pi process, if there is exactly one

Capture:
  --seconds N        bounded sampling window, 1..60 (default 15)
  --interval-us N    CPU sampling interval in microseconds (default 10000)
  --port N           inspector port to discover (default: the target's own loopback
                     listener, so an ephemeral inspector is found by pid alone)
  --on-stall MS      arm and wait (no timeout) for the first event_loop_stall >= MS
                     (positive integer, optional ms suffix), then capture one
                     --seconds window after it and close the inspector
  --spans-only       read the perf spans only; never touches the inspector
  --ui               measure UI responsiveness instead: the main thread's scheduler
                     split, the jail's CPU pressure, the competing processes and the
                     event-loop stalls. Reads /proc only: no signal, no inspector, no
                     pause. Uses --seconds as the window.
  --session-log PATH read one session transcript instead of a process: what a frame
                     cost (the render windows pi core records), what the transcript is
                     made of, and how much wall time the tool calls took. No target, no
                     signal, no inspector. Safe on a session that is still running.

Consent and artifacts:
  --consent          allow SIGUSR1 to open the inspector for the window only
  -o, --output DIR   kept artifact directory (default $YOLO_DURABLE_DIR/pi-profiler/...)
  --max-bytes N      per-artifact cap in bytes (default 16 MiB)
  --promote PATH     copy one artifact file into docs/pi/evidence/ under the
                     repository root, keeping its file name; refuses to overwrite
                     and cannot be combined with capture flags

Examples:
  pi-profiler report ./cpuprofile.json --json
  pi-profiler --auto --ui --seconds 5

Every capture run writes report.txt, report.jsonl and summary.json (the comparison artifact:
indented, so two runs line-diff); a capture also writes cpuprofile.json.

Never: /tmp, a debugger pause, or a signal sent without --consent.

Deferred (not in this cut): --heap, source-map resolution.
See yolo-packs/pi-profiler/src/README.md for the OQ each one belongs to.
`

// ParseArgs reads the command line. A deferred mode is recognized and refused by name
// rather than ignored, so a caller never thinks it ran.
func ParseArgs(argv []string) (Options, error) {
	// Port 0 means "discover it from the target": the pi-inspector extension opens an
	// ephemeral port, so a fixed default would miss it. An explicit --port still wins.
	opts := Options{Seconds: DefaultSeconds, IntervalUS: DefaultIntervalUS,
		MaxBytes: artifact.DefaultMaxBytes}
	var otherFlags []string
	value := func(index *int, name string) (string, error) {
		if *index+1 >= len(argv) {
			return "", fmt.Errorf("%s needs a value", name)
		}
		*index = *index + 1
		return argv[*index], nil
	}
	for index := 0; index < len(argv); index++ {
		arg := argv[index]
		switch {
		case arg == "--pid":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed <= 0 {
				return Options{}, fmt.Errorf("--pid must be a positive integer, got %q", raw)
			}
			opts.PID = parsed
		case arg == "--session":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			opts.Session = strings.TrimSpace(raw)
			if opts.Session == "" {
				return Options{}, fmt.Errorf("--session needs a non-empty id")
			}
		case arg == "--auto":
			otherFlags = append(otherFlags, arg)
			opts.Auto = true
		case arg == "--seconds":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed < 1 || parsed > MaxSeconds {
				return Options{}, fmt.Errorf("--seconds must be 1..%d, got %q", MaxSeconds, raw)
			}
			opts.Seconds = parsed
		case arg == "--interval-us":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed < MinIntervalUS || parsed > MaxIntervalUS {
				return Options{}, fmt.Errorf("--interval-us must be %d..%d, got %q", MinIntervalUS, MaxIntervalUS, raw)
			}
			opts.IntervalUS = parsed
		case arg == "--port":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed < 1 || parsed > 65535 {
				return Options{}, fmt.Errorf("--port must be 1..65535, got %q", raw)
			}
			opts.Port = parsed
		case arg == "--consent":
			otherFlags = append(otherFlags, arg)
			opts.Consent = true
		case arg == "--spans-only":
			otherFlags = append(otherFlags, arg)
			opts.SpansOnly = true
		case arg == "--ui":
			otherFlags = append(otherFlags, arg)
			opts.UI = true
		case arg == "--session-log":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			if raw == "" {
				return Options{}, fmt.Errorf("--session-log needs a path")
			}
			opts.SessionLog = raw
		case arg == "-o" || arg == "--output":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			opts.Output = raw
		case arg == "--max-bytes":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := strconv.ParseInt(raw, 10, 64)
			if err != nil || parsed <= 0 {
				return Options{}, fmt.Errorf("--max-bytes must be a positive integer, got %q", raw)
			}
			opts.MaxBytes = parsed
		case arg == "--promote":
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			if raw == "" {
				return Options{}, fmt.Errorf("--promote needs an artifact path")
			}
			opts.Promote = raw
		case arg == "--heap":
			return Options{}, fmt.Errorf("--heap is deferred: heap snapshots are not in this cut (OQ-PP2 option C)")
		case arg == "--on-stall":
			otherFlags = append(otherFlags, arg)
			raw, err := value(&index, arg)
			if err != nil {
				return Options{}, err
			}
			parsed, err := parseOnStallMs(raw)
			if err != nil {
				return Options{}, err
			}
			opts.OnStallMs = parsed
		case arg == "-h" || arg == "--help":
			return Options{}, errHelp
		default:
			return Options{}, fmt.Errorf("unknown option %q", arg)
		}
	}
	if opts.Promote != "" {
		if len(otherFlags) > 0 {
			return Options{}, fmt.Errorf("--promote is a mode of its own and cannot be combined with %s", strings.Join(otherFlags, ", "))
		}
		return opts, nil
	}
	named := 0
	for _, set := range []bool{opts.PID > 0, opts.Session != "", opts.Auto} {
		if set {
			named++
		}
	}
	if named == 0 && opts.SessionLog == "" {
		return Options{}, fmt.Errorf("no target: pass --pid, --session <id>, --auto, --session-log <path>, or --promote <artifact-path>")
	}
	if named > 0 && opts.SessionLog != "" {
		return Options{}, fmt.Errorf("--session-log reads a file and names no target: drop the target flag")
	}
	if named > 1 {
		return Options{}, fmt.Errorf("exactly one of --pid, --session or --auto is allowed")
	}
	if opts.OnStallMs > 0 {
		if opts.SessionLog != "" {
			return Options{}, fmt.Errorf("--on-stall cannot be combined with --session-log")
		}
	}
	var modes []string
	if opts.UI {
		modes = append(modes, "--ui")
	}
	if opts.SpansOnly {
		modes = append(modes, "--spans-only")
	}
	if opts.OnStallMs > 0 {
		modes = append(modes, "--on-stall")
	}
	if opts.SessionLog != "" {
		modes = append(modes, "--session-log")
	}
	if len(modes) > 1 {
		return Options{}, fmt.Errorf("cannot combine mutually exclusive modes: %s", strings.Join(modes, ", "))
	}
	return opts, nil
}

func parseOnStallMs(raw string) (int, error) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimSuffix(trimmed, "ms")
	parsed, err := strconv.Atoi(trimmed)
	if err != nil || parsed <= 0 {
		return 0, fmt.Errorf("--on-stall must be a positive integer (optional ms suffix), got %q", raw)
	}
	return parsed, nil
}

// errHelp is the sentinel ParseArgs returns for -h/--help.
var errHelp = errors.New("help requested")

// refusal is an error the safety rules require rather than a failure: the tool did
// what it was supposed to do. Run maps it to ExitRefusal so a caller can tell it from
// a failure.
type refusal struct{ err error }

func (r refusal) Error() string { return r.err.Error() }
func (r refusal) Unwrap() error { return r.err }

func refuse(format string, args ...any) error { return refusal{fmt.Errorf(format, args...)} }

func isRefusal(err error) bool {
	var one refusal
	return errors.As(err, &one)
}

// ConsentAction is what the gate decided.
type ConsentAction string

const (
	// ConsentAttach attaches without signalling: the inspector is already open.
	ConsentAttach ConsentAction = "attach"
	// ConsentSignal sends SIGUSR1 for the sampling window only.
	ConsentSignal ConsentAction = "signal"
	// ConsentRefuse refuses and prints the remedy.
	ConsentRefuse ConsentAction = "refuse"
)

// Consent is the gate's decision, with the reason printed verbatim.
type Consent struct {
	Action ConsentAction
	Reason string
}

// Remedy is the one-line fix the gate prints when it refuses.
func Remedy(port int, pid int) string {
	return fmt.Sprintf("remedy: the pi-inspector extension opens one at pi startup (PI_INSPECTOR=0 disables it);\n"+
		"        or relaunch the target as `pi --inspect` (or `node --inspect=%s`) so the inspector is already open, then re-run;\n"+
		"        or re-run with --consent to let this tool send one SIGUSR1 to pid %d for the sampling window only.", endpointOrigin(port), pid)
}

func endpointOrigin(port int) string {
	return fmt.Sprintf("127.0.0.1:%d", port)
}

// DecideConsent is the whole safety rule, kept free of I/O so it can be tested
// directly: an already-open inspector needs no consent, a closed one refuses unless
// --consent was given, and nothing else exists. There is no path here that pauses the
// target.
func DecideConsent(inspectorOpen, consent bool, port int, pid int) Consent {
	if inspectorOpen {
		return Consent{Action: ConsentAttach,
			Reason: fmt.Sprintf("The inspector is already open on port %d; attaching without signalling.", port)}
	}
	if !consent {
		return Consent{Action: ConsentRefuse,
			Reason: fmt.Sprintf("The inspector is not open on port %d, and signalling a live interactive pi needs consent.\n%s",
				port, Remedy(port, pid))}
	}
	return Consent{Action: ConsentSignal,
		Reason: fmt.Sprintf("The inspector is not open on port %d. With --consent, sending one SIGUSR1 to pid %d to open it, "+
			"capturing for the window, then closing it with process._debugEnd().", port, pid)}
}

// Run is the whole program.
func Run(ctx context.Context, argv []string, stdout, stderr io.Writer) int {
	if len(argv) > 0 && argv[0] == "report" {
		return runOfflineReport(argv[1:], stdout, stderr)
	}
	opts, err := ParseArgs(argv)
	if err != nil {
		if errors.Is(err, errHelp) {
			fmt.Fprint(stdout, Usage)
			return ExitOK
		}
		fmt.Fprintf(stderr, "pi-profiler: %v\n\n%s", err, Usage)
		return ExitUsage
	}

	if opts.Promote != "" {
		return runPromote(opts.Promote, stdout, stderr)
	}

	// The transcript mode names a file, not a process, so it runs before any target is
	// resolved: there is nothing to signal, attach to, or refuse consent for.
	if opts.SessionLog != "" {
		return runSessionLog(opts, stdout, stderr)
	}

	// The target is resolved and printed BEFORE anything is signalled or attached
	// (requirement (1)): a wrong target must be visible before the gate, not after.
	proc, err := target.Resolve(target.Options{
		PID: opts.PID, Session: opts.Session, Auto: opts.Auto,
	})
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		return ExitRefusal
	}
	fmt.Fprint(stdout, proc.Evidence())
	fmt.Fprintln(stdout)

	now := time.Now()
	dir, err := artifact.ResolveDir(opts.Output, os.Getenv(artifact.DurableEnv), now, proc.PID)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		return ExitUsage
	}

	if opts.UI {
		return runUI(ctx, opts, proc, dir, stdout, stderr)
	}

	env := target.Environ("/proc", proc.PID)
	perfDir, perfEnabled := target.PerfLogDir(env)
	if perfDir == "" && !perfEnabled {
		fmt.Fprintln(stdout, "note: the target sets PI_PERF_LOG=0, so no perf spans exist for it")
	}

	in := report.Input{
		Target:    report.TargetInfo{PID: proc.PID, Cmdline: proc.Cmdline(), Kind: proc.Kind.String(), Session: proc.Session},
		TopStacks: report.DefaultTopStacks,
		MaxFrames: report.DefaultMaxFrames,
		Now:       now,
	}

	var profileRaw []byte
	runCapture := func() int {
		raw, inspector, err := capture(ctx, opts, proc, stdout, stderr)
		if err != nil {
			fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
			if isRefusal(err) {
				return ExitRefusal
			}
			return ExitFailure
		}
		profileRaw = raw
		in.Inspector = inspector
		if len(raw) > 0 {
			parsed, err := profile.Parse(raw)
			if err != nil {
				fmt.Fprintf(stderr, "pi-profiler: the captured profile is unusable: %v\n", err)
				return ExitFailure
			}
			in.Profile = parsed
		}
		return ExitOK
	}

	if opts.OnStallMs > 0 {
		// Apply the consent gate before waiting so a closed inspector without --consent
		// refuses immediately and never sends a signal when a stall arrives.
		_, port, existing, err := inspectorTarget(ctx, opts, proc, stdout)
		if err != nil {
			fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
			if isRefusal(err) {
				return ExitRefusal
			}
			return ExitFailure
		}
		decision := DecideConsent(existing != "", opts.Consent, port, proc.PID)
		if decision.Action == ConsentRefuse {
			fmt.Fprintf(stdout, "consent: %s\n", decision.Reason)
			fmt.Fprintf(stderr, "pi-profiler: refused to attach: the consent gate declined (see above)\n")
			return ExitRefusal
		}

		armedAt := time.Now()
		fmt.Fprintf(stdout, "armed: waiting for event_loop_stall >= %d ms (no timeout; interrupt to exit without capturing)\n", opts.OnStallMs)
		trigger, matched, err := perf.WaitForStall(ctx, perfDir, proc.PID, float64(opts.OnStallMs), armedAt)
		if err != nil && !errors.Is(err, context.Canceled) {
			fmt.Fprintf(stderr, "pi-profiler: waiting for stall failed: %v\n", err)
			return ExitFailure
		}
		if !matched {
			in.Arm = &report.ArmInfo{
				ThresholdMs: opts.OnStallMs,
				ArmedAt:     armedAt,
				Triggered:   false,
			}
			fmt.Fprintln(stdout, "armed run ended before any qualifying stall was seen; no signal was sent and no capture ran")
		} else {
			gapMs := perf.StallMs(trigger)
			in.Arm = &report.ArmInfo{
				ThresholdMs:   opts.OnStallMs,
				ArmedAt:       armedAt,
				Triggered:     true,
				TriggerGapMs:  gapMs,
				TriggerAt:     trigger.Time,
				TriggerMonoMs: trigger.MonoMs,
			}
			fmt.Fprintf(stdout, "stall detected: %.1f ms event_loop_stall (threshold %d ms); attaching now to capture the post-stall window\n",
				gapMs, opts.OnStallMs)
			if code := runCapture(); code != ExitOK {
				return code
			}
		}
	} else if !opts.SpansOnly {
		if code := runCapture(); code != ExitOK {
			return code
		}
	} else {
		fmt.Fprintln(stdout, "spans-only: the inspector was not discovered, opened, or touched")
	}

	source, err := perf.Find(perfDir, proc.PID)
	if err != nil {
		source = perf.Source{NotFound: true}
		fmt.Fprintf(stderr, "pi-profiler: reading the perf log failed: %v\n", err)
	}
	in.Perf = report.PerfInfo{Dir: perfDir, Path: source.Path, NotFound: source.NotFound, Truncated: source.Truncated, Skipped: source.Skipped}
	in.PerfSummary = perf.Summarize(source.Events)

	store, err := artifact.New(dir, opts.MaxBytes)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		return ExitFailure
	}
	if len(profileRaw) > 0 {
		if err := store.WriteJSON("cpuprofile.json", json.RawMessage(profileRaw)); err != nil {
			fmt.Fprintf(stderr, "pi-profiler: writing cpuprofile.json: %v\n", err)
			return ExitFailure
		}
	}
	// The comparison artifact is written even when no profile was collected, so a
	// consumer reads one file name and never infers absence from a missing file. It is
	// indented because the comparison is a line diff between two runs.
	if err := store.WriteIndentedJSON("summary.json", report.BuildSummary(in)); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing summary.json: %v\n", err)
		return ExitFailure
	}
	in.Truncations = store.Truncations()
	if err := store.WriteJSONL("report.jsonl", report.Records(in)); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing report.jsonl: %v\n", err)
		return ExitFailure
	}
	in.Truncations = store.Truncations()
	lines := report.Render(in)
	if err := store.WriteLines("report.txt", lines); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing report.txt: %v\n", err)
		return ExitFailure
	}

	for _, line := range lines {
		fmt.Fprintln(stdout, line)
	}
	fmt.Fprintln(stdout, "ARTIFACTS")
	for _, file := range store.Files() {
		fmt.Fprintf(stdout, "  %s\n", file)
	}
	fmt.Fprintf(stdout, "  (kept directory; nothing was written under /tmp)\n")
	return ExitOK
}

// ListenerProbe is one of a target's loopback listeners and whether it answered as a
// Node inspector. WebSocket is empty when the listener did not answer as one.
type ListenerProbe struct {
	Host      string
	Port      int
	WebSocket string
}

// ErrNoInspector is the answer "no listener of this target is a Node inspector". It is
// not a failure: it is what the consent gate needs to know to offer the SIGUSR1 path.
var ErrNoInspector = errors.New("no loopback listener answers as a Node inspector")

// SelectInspector picks the one listener that answered as a Node inspector.
//
// Zero and several are both answers, never a guess: with two inspectors open there is
// no evidence which one belongs to the resolved target, and attaching to the wrong one
// profiles another process. Zero is ErrNoInspector so the caller can offer the signal
// path; several is a refusal that names every port it saw answer.
func SelectInspector(probes []ListenerProbe) (int, string, error) {
	chosen, err := SelectInspectorEndpoint(probes)
	if err != nil {
		return 0, "", err
	}
	return chosen.Port, chosen.WebSocket, nil
}

// SelectInspectorEndpoint picks the one listener probe that answered as a Node
// inspector, preserving its loopback host (e.g. "127.0.0.1" or "::1").
func SelectInspectorEndpoint(probes []ListenerProbe) (ListenerProbe, error) {
	var answered []ListenerProbe
	for _, probe := range probes {
		if probe.WebSocket != "" {
			answered = append(answered, probe)
		}
	}
	switch len(answered) {
	case 0:
		return ListenerProbe{}, ErrNoInspector
	case 1:
		chosen := answered[0]
		if chosen.Host == "" {
			chosen.Host = "127.0.0.1"
		}
		return chosen, nil
	default:
		ports := make([]int, len(answered))
		for index, probe := range answered {
			ports[index] = probe.Port
		}
		return ListenerProbe{}, fmt.Errorf("refusing to guess: %d of the target's loopback listeners answer as Node inspectors (%s); "+
			"close all but the target's own inspector, or pass --port to choose",
			len(answered), joinPorts(ports))
	}
}

// inspectorTarget finds the inspector the target already has open, and returns its
// host, port and WebSocket address (empty when none answers).
//
// An explicit --port is probed as given. Otherwise the target's own loopback
// listeners are probed, which is how an ephemeral inspector is found by pid alone:
// the pi-inspector extension opens one with `inspector.open(0, "127.0.0.1")`, so no
// fixed port and no environment variable names it. When nothing answers, the default
// port is returned so the consent gate can still offer the SIGUSR1 path. Several
// answers are a named refusal, never a choice.
func inspectorTarget(ctx context.Context, opts Options, proc target.Process, stdout io.Writer) (string, int, string, error) {
	if opts.Port > 0 {
		endpoint := cdp.Endpoint{Host: "127.0.0.1", Port: opts.Port}
		ws, _ := cdp.Discover(ctx, endpoint, 2*time.Second)
		return "127.0.0.1", opts.Port, ws, nil
	}
	eps, err := target.ListenEndpoints("/proc", proc.PID)
	if err != nil {
		fmt.Fprintf(stdout, "inspector: reading pid %d's listening sockets failed: %v\n", proc.PID, err)
		return "127.0.0.1", cdp.DefaultPort, "", nil
	}
	probes := make([]ListenerProbe, 0, len(eps))
	ports := make([]int, 0, len(eps))
	for _, ep := range eps {
		endpoint := cdp.Endpoint{Host: ep.Host, Port: ep.Port}
		ws, _ := cdp.Discover(ctx, endpoint, 2*time.Second)
		probes = append(probes, ListenerProbe{Host: ep.Host, Port: ep.Port, WebSocket: ws})
		ports = append(ports, ep.Port)
	}
	chosen, err := SelectInspectorEndpoint(probes)
	if err == nil {
		addr := chosen.Host + ":" + strconv.Itoa(chosen.Port)
		if strings.Contains(chosen.Host, ":") {
			addr = "[" + chosen.Host + "]:" + strconv.Itoa(chosen.Port)
		}
		fmt.Fprintf(stdout, "inspector: pid %d listens on %s and answers as a Node inspector; attaching without a signal\n", proc.PID, addr)
		return chosen.Host, chosen.Port, chosen.WebSocket, nil
	}
	if errors.Is(err, ErrNoInspector) {
		if len(eps) == 0 {
			fmt.Fprintf(stdout, "inspector: pid %d has no loopback listener, so no inspector is open\n", proc.PID)
		} else {
			fmt.Fprintf(stdout, "inspector: none of pid %d's loopback listeners (%s) answers as a Node inspector\n",
				proc.PID, joinPorts(ports))
		}
		return "127.0.0.1", cdp.DefaultPort, "", nil
	}
	return "", 0, "", refuse("pid %d: %v", proc.PID, err)
}

func joinPorts(ports []int) string {
	parts := make([]string, len(ports))
	for index, port := range ports {
		parts[index] = strconv.Itoa(port)
	}
	return strings.Join(parts, ", ")
}

// capture runs the bounded JS sampling window. It returns the raw profile, the
// perturbation conditions it must report, or an error naming what it refused.
func capture(ctx context.Context, opts Options, proc target.Process, stdout, stderr io.Writer) ([]byte, *report.InspectorInfo, error) {
	host, port, existing, err := inspectorTarget(ctx, opts, proc, stdout)
	if err != nil {
		return nil, nil, err
	}
	if host == "" {
		host = "127.0.0.1"
	}
	endpoint := cdp.Endpoint{Host: host, Port: port}
	decision := DecideConsent(existing != "", opts.Consent, port, proc.PID)
	fmt.Fprintf(stdout, "consent: %s\n", decision.Reason)
	if decision.Action == ConsentRefuse {
		return nil, nil, refuse("refused to attach: the consent gate declined (see above)")
	}

	inspector := &report.InspectorInfo{Port: port, AlreadyOpen: decision.Action == ConsentAttach,
		IntervalUS: opts.IntervalUS, WindowSec: opts.Seconds, AttachedAt: time.Now()}

	wsURL := existing
	if decision.Action == ConsentSignal {
		if proc.Kind != target.KindPi && proc.Kind != target.KindNode {
			return nil, nil, refuse("refusing to signal pid %d: it is not a node/pi process", proc.PID)
		}
		fmt.Fprintf(stdout, "announcing: sending SIGUSR1 to pid %d now; the target briefly synchronizes its main thread\n", proc.PID)
		if err := syscall.Kill(proc.PID, syscall.SIGUSR1); err != nil {
			return nil, nil, fmt.Errorf("signalling pid %d: %w", proc.PID, err)
		}
		inspector.SignalSent = true
		deadline := time.Now().Add(AttachTimeout)
		for wsURL == "" && time.Now().Before(deadline) {
			select {
			case <-ctx.Done():
				return nil, nil, ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
			wsURL, _ = cdp.Discover(ctx, endpoint, time.Second)
		}
		if wsURL == "" {
			return nil, nil, refuse("the inspector never opened on port %d after SIGUSR1; the listener may remain enabled", port)
		}
	}

	conn, err := cdp.Dial(ctx, wsURL, AttachTimeout)
	if err != nil {
		return nil, nil, err
	}
	pidVerified := false
	defer func() {
		// The close runs in a finally path: a leaked listener on a jail's single
		// inspector port blocks every later probe (downside (c)). Only shut down the
		// inspector when we actually verified it belongs to the target PID.
		if inspector.SignalSent && pidVerified {
			closeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_, err := conn.Call(closeCtx, "Runtime.evaluate",
				map[string]any{"expression": "process._debugEnd()", "returnByValue": true})
			conn.Close()
			if err == nil {
				inspector.ClosedByTool = true
			} else if ws, _ := cdp.Discover(closeCtx, endpoint, 500*time.Millisecond); ws == "" {
				// process._debugEnd() can tear down the WebSocket before sending its CDP
				// reply; confirming the endpoint no longer answers proves the close took.
				inspector.ClosedByTool = true
			} else {
				fmt.Fprintf(stderr, "pi-profiler: could not confirm the inspector closed: %v\n", err)
			}
			return
		}
		conn.Close()
	}()

	holder, err := evaluatePid(ctx, conn)
	if err != nil {
		return nil, nil, fmt.Errorf("inspector on port %d: %w", port, err)
	}
	if holder != proc.PID {
		// Downside (c): one inspector port per jail. Name the holder; never contend.
		return nil, nil, refuse("refusing to profile: port %d is held by pid %d, not the resolved target pid %d; "+
			"stop it or profile it instead", port, holder, proc.PID)
	}
	pidVerified = true

	fmt.Fprintf(stdout, "attaching to pid %d on port %d for %ds at %d µs sampling; this briefly perturbs the target\n",
		proc.PID, port, opts.Seconds, opts.IntervalUS)
	if _, err := conn.Call(ctx, "Profiler.enable", nil); err != nil {
		return nil, nil, err
	}
	if _, err := conn.Call(ctx, "Profiler.setSamplingInterval", map[string]any{"interval": opts.IntervalUS}); err != nil {
		return nil, nil, err
	}
	if _, err := conn.Call(ctx, "Profiler.start", nil); err != nil {
		return nil, nil, err
	}

	timer := time.NewTimer(time.Duration(opts.Seconds) * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		inspector.WindowSec = 0
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, err := conn.Call(stopCtx, "Profiler.stop", nil)
		stopCancel()
		if err != nil {
			fmt.Fprintf(stderr, "pi-profiler: interrupted; Profiler.stop was not acknowledged: %v\n", err)
		}
		return nil, nil, ctx.Err()
	case <-timer.C:
	}

	result, err := conn.Call(ctx, "Profiler.stop", nil)
	if err != nil {
		return nil, nil, err
	}
	var stopped struct {
		Profile json.RawMessage `json:"profile"`
	}
	if err := json.Unmarshal(result, &stopped); err != nil || len(stopped.Profile) == 0 {
		return nil, nil, fmt.Errorf("the inspector returned no CPU profile")
	}
	return stopped.Profile, inspector, nil
}

// evaluatePid asks the attached target what pid it is. A mismatch is the port-holder
// detection: the tool refuses rather than profiling the wrong process.
func evaluatePid(ctx context.Context, conn *cdp.Conn) (int, error) {
	result, err := conn.Call(ctx, "Runtime.evaluate",
		map[string]any{"expression": "process.pid", "returnByValue": true})
	if err != nil {
		return 0, err
	}
	var evaluated struct {
		Result struct {
			Value float64 `json:"value"`
		} `json:"result"`
		ExceptionDetails *struct {
			Text string `json:"text"`
		} `json:"exceptionDetails"`
	}
	if err := json.Unmarshal(result, &evaluated); err != nil {
		return 0, fmt.Errorf("identity evaluation returned unusable JSON: %w", err)
	}
	if evaluated.ExceptionDetails != nil {
		return 0, fmt.Errorf("identity evaluation failed: %s", evaluated.ExceptionDetails.Text)
	}
	return int(evaluated.Result.Value), nil
}
