package target

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestClassifyNamesPiByArgvEvenWhenExeIsNode(t *testing.T) {
	// The shipped launcher execs with argv[0] of `pi`; the fork build runs the node
	// binary against a `pi` entrypoint. Both must read as Pi, and neither by luck of
	// the exe name alone.
	cases := []struct {
		args []string
		exe  string
		want Kind
	}{
		{[]string{"pi", "--resume"}, "", KindPi},
		{[]string{"node", "/opt/pi/dist/index.js"}, "/usr/bin/node", KindNode},
		{[]string{"node", "/home/a/.pi/agent/pi"}, "/usr/bin/node", KindPi},
		{[]string{"node", "--experimental-strip-types", "/x/pi-coding-agent/src/main.ts"}, "/usr/bin/node", KindPi},
		{[]string{"/bin/sh", "-c", "echo hi"}, "/usr/bin/sh", KindOther},
		{[]string{"custom-run", "--root", "/workspace", "pi", "--print", "--mode", "json"}, "/home/agent/.local/bin/custom-run", KindOther},
		{[]string{"custom-run", "--root", "/workspace", "pi", "--print", "--mode", "json"}, "", KindOther},
		{[]string{"chromium", "--headless"}, "", KindOther},
		{[]string{"node", "fixture.mjs"}, "/nix/store/x/bin/node", KindNode},
	}
	for _, one := range cases {
		if got := Classify(one.args, one.exe); got != one.want {
			t.Errorf("Classify(%q, %q) = %v, want %v", one.args, one.exe, got, one.want)
		}
	}
}

// fakeProc builds a /proc-shaped tree so resolution is exercised without a real target.
func fakeProc(t *testing.T, procs map[int]string) string {
	t.Helper()
	root := t.TempDir()
	for pid, cmdline := range procs {
		dir := filepath.Join(root, strconv.Itoa(pid))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		body := strings.ReplaceAll(cmdline, " ", "\x00") + "\x00"
		if err := os.WriteFile(filepath.Join(dir, "cmdline"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestResolveRefusesNonNodePid(t *testing.T) {
	root := fakeProc(t, map[int]string{300: "/bin/sh -c echo"})
	_, err := Resolve(Options{PID: 300, Proc: root})
	if err == nil || !strings.Contains(err.Error(), "not a node/pi process") {
		t.Fatalf("Resolve(--pid 300) error = %v, want a refusal naming the process", err)
	}
}

func TestResolveAutoRefusesAmbiguityAndPicksTheSingleton(t *testing.T) {
	root := fakeProc(t, map[int]string{100: "pi", 101: "pi", 200: "node fixture.mjs"})
	_, err := Resolve(Options{Auto: true, Proc: root})
	if err == nil {
		t.Fatal("Resolve(--auto) with two live pi processes must refuse")
	}
	for _, want := range []string{"ambiguous", "100", "101"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("ambiguity refusal %q does not name %q", err, want)
		}
	}

	root = fakeProc(t, map[int]string{100: "pi", 200: "node fixture.mjs"})
	one, err := Resolve(Options{Auto: true, Proc: root})
	if err != nil {
		t.Fatalf("Resolve(--auto) with one pi: %v", err)
	}
	if one.PID != 100 || one.Kind != KindPi {
		t.Fatalf("Resolve(--auto) = %+v, want pid 100 pi", one)
	}
}

func TestResolveAutoIgnoresHeadlessWorkersAndWrappers(t *testing.T) {
	root := fakeProc(t, map[int]string{
		125:    "pi",
		124119: "/home/agent/.local/bin/custom-run -- pi --print --mode json",
		125322: "pi --print --mode json",
		139608: "node /home/a/.pi/agent/pi -p --mode=rpc",
		200:    "node fixture.mjs",
	})
	one, err := Resolve(Options{Auto: true, Proc: root})
	if err != nil {
		t.Fatalf("Resolve(--auto) with one interactive pi + headless workers: %v", err)
	}
	if one.PID != 125 || one.Kind != KindPi {
		t.Fatalf("Resolve(--auto) = %+v, want pid 125 pi", one)
	}

	// Only headless workers running: must refuse clearly rather than guessing.
	onlyHeadless := fakeProc(t, map[int]string{
		125322: "pi --print --mode json",
		139608: "pi --mode rpc",
	})
	_, err = Resolve(Options{Auto: true, Proc: onlyHeadless})
	if err == nil || !strings.Contains(err.Error(), "2 headless pi workers skipped") {
		t.Fatalf("Resolve(--auto) with only headless workers error = %v, want headless skip refusal", err)
	}
}

func TestResolveAutoRefusesWhenThereIsNoPi(t *testing.T) {
	root := fakeProc(t, map[int]string{200: "node fixture.mjs"})
	_, err := Resolve(Options{Auto: true, Proc: root})
	if err == nil || !strings.Contains(err.Error(), "no live pi process") {
		t.Fatalf("Resolve(--auto) error = %v, want a no-candidate refusal", err)
	}
}

func TestResolveSessionReadsThePerfLogRatherThanGuessing(t *testing.T) {
	root := fakeProc(t, map[int]string{100: "pi", 200: "pi"})
	logs := t.TempDir()
	writeLog(t, logs, "perf-2026-10-17T10-00-00-000Z-100.jsonl",
		`{"event":"process_start","pid":100,"session":null}`+"\n"+
			`{"event":"wc_agent_end","pid":100,"session":"01a147d4-e9ba-7465-a5b9-9b44142ee4e6","durMs":12}`+"\n")

	one, err := Resolve(Options{Session: "01a147d4-e9ba-7465-a5b9-9b44142ee4e6", Proc: root, PerfDir: logs})
	if err != nil {
		t.Fatalf("Resolve(--session): %v", err)
	}
	if one.PID != 100 {
		t.Fatalf("Resolve(--session) pid = %d, want 100", one.PID)
	}
	if one.Session != "01a147d4-e9ba-7465-a5b9-9b44142ee4e6" {
		t.Fatalf("session not carried onto the resolved target: %+v", one)
	}

	_, err = Resolve(Options{Session: "0ba147d4-e9ba-7465-a5b9-9b44142ee4e6", Proc: root, PerfDir: logs})
	if err == nil || !strings.Contains(err.Error(), "no perf-log entry") {
		t.Fatalf("unknown session error = %v, want a refusal naming the search", err)
	}
}

func TestPerfLogDirIsReadFromTheTargetEnvironment(t *testing.T) {
	if dir, ok := PerfLogDir(map[string]string{"PI_PERF_LOG_DIR": " /logs "}); !ok || dir != "/logs" {
		t.Fatalf("PI_PERF_LOG_DIR = (%q, %v), want (/logs, true)", dir, ok)
	}
	if dir, ok := PerfLogDir(map[string]string{"PI_CODING_AGENT_DIR": " /agent "}); !ok || dir != "/agent/logs" {
		t.Fatalf("PI_CODING_AGENT_DIR = (%q, %v), want (/agent/logs, true)", dir, ok)
	}
	if _, ok := PerfLogDir(map[string]string{"PI_PERF_LOG": "0", "PI_PERF_LOG_DIR": "/logs"}); ok {
		t.Fatal("PI_PERF_LOG=0 must be an explicit opt-out")
	}
	if dir, ok := PerfLogDir(map[string]string{"HOME": "/home/a"}); !ok || dir != "/home/a/.pi/agent/logs" {
		t.Fatalf("HOME fallback = (%q, %v)", dir, ok)
	}
	if _, ok := PerfLogDir(map[string]string{}); ok {
		t.Fatal("no HOME and no override must not invent a directory")
	}
}

func TestResolveSessionFiltersDeadAndNonPiPIDs(t *testing.T) {
	root := fakeProc(t, map[int]string{100: "pi", 200: "/bin/sh -c echo"})
	logs := t.TempDir()
	const sid = "01a147d4-e9ba-7465-a5b9-9b44142ee4e6"
	writeLog(t, logs, "perf-2026-10-17T08-00-00-000Z-999.jsonl",
		`{"event":"wc_agent_end","pid":999,"session":"`+sid+`"}`+"\n")
	writeLog(t, logs, "perf-2026-10-17T09-00-00-000Z-200.jsonl",
		`{"event":"wc_agent_end","pid":200,"session":"`+sid+`"}`+"\n")
	writeLog(t, logs, "perf-2026-10-17T10-00-00-000Z-100.jsonl",
		`{"event":"wc_agent_end","pid":100,"session":"`+sid+`"}`+"\n")

	one, err := Resolve(Options{Session: sid, Proc: root, PerfDir: logs})
	if err != nil {
		t.Fatalf("Resolve(--session) with dead/non-pi historical logs failed: %v", err)
	}
	if one.PID != 100 {
		t.Fatalf("Resolve(--session) pid = %d, want 100", one.PID)
	}
}

func writeLog(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}
