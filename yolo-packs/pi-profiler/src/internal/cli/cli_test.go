package cli

import (
	"errors"
	"strings"
	"testing"
)

func TestParseArgsRequiresExactlyOneTarget(t *testing.T) {
	if _, err := ParseArgs([]string{"--seconds", "5"}); err == nil {
		t.Fatal("no target must be refused")
	}
	if _, err := ParseArgs([]string{"--pid", "7", "--auto"}); err == nil {
		t.Fatal("two target selectors must be refused")
	}
	opts, err := ParseArgs([]string{"--pid", "7", "--seconds", "3"})
	if err != nil || opts.PID != 7 || opts.Seconds != 3 {
		t.Fatalf("ParseArgs = (%+v, %v)", opts, err)
	}
	if _, err := ParseArgs([]string{"--auto"}); err != nil {
		t.Fatalf("--auto alone is a valid target: %v", err)
	}
}

func TestParseArgsBoundsTheSamplingWindow(t *testing.T) {
	for _, bad := range []string{"0", "61", "-1", "abc", ""} {
		if _, err := ParseArgs([]string{"--auto", "--seconds", bad}); err == nil {
			t.Errorf("--seconds %q must be refused", bad)
		}
	}
	if _, err := ParseArgs([]string{"--auto", "--interval-us", "1"}); err == nil {
		t.Error("--interval-us 1 must be refused")
	}
	if _, err := ParseArgs([]string{"--auto", "--port", "0"}); err == nil {
		t.Error("--port 0 must be refused")
	}
	for _, argv := range [][]string{{"--auto", "--seconds"}, {"--pid"}} {
		if _, err := ParseArgs(argv); err == nil {
			t.Errorf("%v: a missing value must be refused", argv)
		}
	}
}

func TestParseArgsRefusesDeferredModesByName(t *testing.T) {
	cases := map[string]string{
		"--heap": "OQ-PP2 option C",
	}
	for flag, want := range cases {
		_, err := ParseArgs([]string{"--auto", flag, "1000"})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: error = %v, want %q", flag, err, want)
		}
	}
}

func TestParseArgsAcceptsOnStallThreshold(t *testing.T) {
	for raw, want := range map[string]int{
		"500":    500,
		"1000ms": 1000,
		"1":      1,
		"250ms":  250,
	} {
		opts, err := ParseArgs([]string{"--pid", "96", "--on-stall", raw, "--seconds", "5"})
		if err != nil {
			t.Fatalf("--on-stall %q: unexpected error: %v", raw, err)
		}
		if opts.OnStallMs != want || opts.Seconds != 5 {
			t.Fatalf("--on-stall %q: opts = %+v, want OnStallMs=%d Seconds=5", raw, opts, want)
		}
	}
	for _, bad := range []string{"0", "-1", "0ms", "-5ms", "abc", "ms", "", "500s", "500.5"} {
		if _, err := ParseArgs([]string{"--pid", "96", "--on-stall", bad}); err == nil {
			t.Errorf("--on-stall %q must be refused", bad)
		}
	}
	if _, err := ParseArgs([]string{"--pid", "96", "--on-stall"}); err == nil {
		t.Error("--on-stall without a value must be refused")
	}
	for _, argv := range [][]string{
		{"--pid", "96", "--on-stall", "500", "--spans-only"},
		{"--pid", "96", "--on-stall", "500", "--ui"},
		{"--session-log", "/kept/s.jsonl", "--on-stall", "500"},
	} {
		if _, err := ParseArgs(argv); err == nil {
			t.Errorf("%v must be refused", argv)
		}
	}
}

func TestDecideConsentNeverSignalsWithoutTheFlag(t *testing.T) {
	// An open inspector is enough on its own: no signal, no consent needed.
	if got := DecideConsent(true, false, 9229, 108); got.Action != ConsentAttach {
		t.Fatalf("open inspector = %v, want attach", got.Action)
	}
	// A closed inspector refuses by default and prints the remedy naming --inspect.
	refusal := DecideConsent(false, false, 9229, 108)
	if refusal.Action != ConsentRefuse {
		t.Fatalf("closed inspector without consent = %v, want refuse", refusal.Action)
	}
	for _, want := range []string{"--inspect", "--consent", "108", "9229"} {
		if !strings.Contains(refusal.Reason, want) {
			t.Errorf("remedy %q does not mention %q", refusal.Reason, want)
		}
	}
	// Only the explicit flag allows the signal, and the reason says it will be closed.
	signalled := DecideConsent(false, true, 9229, 108)
	if signalled.Action != ConsentSignal {
		t.Fatalf("closed inspector with --consent = %v, want signal", signalled.Action)
	}
	if !strings.Contains(signalled.Reason, "_debugEnd") {
		t.Errorf("the announcement must name the close: %q", signalled.Reason)
	}
}

func TestDecideConsentHasNoPausePath(t *testing.T) {
	// Requirement (3) forbids a debugger pause outright: the only actions the gate can
	// return are attach, signal and refuse.
	seen := map[ConsentAction]bool{}
	for _, open := range []bool{true, false} {
		for _, consent := range []bool{true, false} {
			seen[DecideConsent(open, consent, 9229, 1).Action] = true
		}
	}
	for action := range seen {
		switch action {
		case ConsentAttach, ConsentSignal, ConsentRefuse:
		default:
			t.Fatalf("the consent gate produced an action outside attach/signal/refuse: %q", action)
		}
	}
	if !seen[ConsentAttach] || !seen[ConsentSignal] || !seen[ConsentRefuse] {
		t.Fatalf("not every consent action is reachable: %v", seen)
	}
}

func TestParseArgsAcceptsTheUIWindow(t *testing.T) {
	opts, err := ParseArgs([]string{"--pid", "96", "--ui", "--seconds", "10"})
	if err != nil {
		t.Fatalf("--ui is a valid mode: %v", err)
	}
	if !opts.UI || opts.Seconds != 10 {
		t.Fatalf("opts = %+v, want the UI window at 10 s", opts)
	}
	plain, err := ParseArgs([]string{"--pid", "96"})
	if err != nil || plain.UI {
		t.Fatalf("the capture mode must stay the default: (%+v, %v)", plain, err)
	}
}

func TestParseArgsReadsTheTranscriptPathWithoutATarget(t *testing.T) {
	opts, err := ParseArgs([]string{"--session-log", "/kept/session.jsonl"})
	if err != nil {
		t.Fatalf("a transcript read names no process: %v", err)
	}
	if opts.SessionLog != "/kept/session.jsonl" {
		t.Fatalf("opts = %+v, want the transcript path", opts)
	}
	// A target and a transcript are two different measurements: refusing the pair is
	// clearer than silently ignoring one of them.
	if _, err := ParseArgs([]string{"--pid", "96", "--session-log", "/kept/s.jsonl"}); err == nil {
		t.Fatal("--pid with --session-log must be refused")
	}
	if _, err := ParseArgs([]string{"--session-log"}); err == nil {
		t.Fatal("--session-log without a value must be refused")
	}
}

func TestSelectInspectorRefusesZeroAndSeveralListeners(t *testing.T) {
	// No listener at all: the answer the consent gate turns into its remedy, not a
	// failure and not an attach.
	if _, _, err := SelectInspector(nil); !errors.Is(err, ErrNoInspector) {
		t.Fatalf("no listeners = %v, want ErrNoInspector", err)
	}
	// A listener that is not an inspector is also "no inspector": a dev server on
	// loopback must not be mistaken for one, and must not make the run ambiguous.
	quiet := []ListenerProbe{{Port: 5000}, {Port: 8080}}
	if _, _, err := SelectInspector(quiet); !errors.Is(err, ErrNoInspector) {
		t.Fatalf("non-inspector listeners = %v, want ErrNoInspector", err)
	}
	// Exactly one answer attaches, and it is that port's WebSocket address.
	one := append(quiet, ListenerProbe{Port: 9333, WebSocket: "ws://127.0.0.1:9333/abc"})
	port, ws, err := SelectInspector(one)
	if err != nil || port != 9333 || ws != "ws://127.0.0.1:9333/abc" {
		t.Fatalf("SelectInspector(one) = (%d, %q, %v)", port, ws, err)
	}
	// Several answers are a refusal that names every port: with two inspectors open
	// there is no evidence which one is the resolved target's.
	two := append(one, ListenerProbe{Port: 9444, WebSocket: "ws://127.0.0.1:9444/def"})
	_, _, err = SelectInspector(two)
	if err == nil || errors.Is(err, ErrNoInspector) {
		t.Fatalf("two inspectors = %v, want a refusal", err)
	}
	for _, want := range []string{"refusing to guess", "9333", "9444"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("ambiguity refusal %q does not name %q", err, want)
		}
	}
}

func TestParseArgsRejectsMutuallyExclusiveModes(t *testing.T) {
	cases := [][]string{
		{"--auto", "--ui", "--spans-only"},
		{"--ui", "--session-log", "/tmp/s.jsonl"},
		{"--spans-only", "--session-log", "/tmp/s.jsonl"},
	}
	for _, argv := range cases {
		if _, err := ParseArgs(argv); err == nil {
			t.Errorf("ParseArgs(%v) succeeded, want mutual-exclusion error", argv)
		}
	}
}

func TestSelectInspectorEndpointPreservesIPv6Host(t *testing.T) {
	chosen, err := SelectInspectorEndpoint([]ListenerProbe{
		{Host: "::1", Port: 9229, WebSocket: "ws://[::1]:9229/abc"},
	})
	if err != nil {
		t.Fatalf("SelectInspectorEndpoint error: %v", err)
	}
	if chosen.Host != "::1" || chosen.Port != 9229 {
		t.Fatalf("chosen = %+v, want Host=::1 Port=9229", chosen)
	}
}
