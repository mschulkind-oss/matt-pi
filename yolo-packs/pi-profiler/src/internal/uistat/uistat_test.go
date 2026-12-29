package uistat

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseSchedstatReadsTheThreeFields(t *testing.T) {
	sched, err := ParseSchedstat("2416493386529 243752847392 2227270\n")
	if err != nil {
		t.Fatalf("ParseSchedstat: %v", err)
	}
	if sched.CPUNs != 2416493386529 || sched.WaitNs != 243752847392 || sched.Slices != 2227270 {
		t.Fatalf("schedstat = %+v", sched)
	}
	for _, bad := range []string{"", "1 2", "1 x 3"} {
		if _, err := ParseSchedstat(bad); err == nil {
			t.Errorf("%q must be refused: two fields cannot answer the question", bad)
		}
	}
}

func TestSchedSinceNeverGoesNegative(t *testing.T) {
	after := Sched{CPUNs: 200, WaitNs: 50, Slices: 9}
	before := Sched{CPUNs: 100, WaitNs: 500, Slices: 4}
	got := after.Since(before)
	if got.CPUNs != 100 || got.WaitNs != 0 || got.Slices != 5 {
		t.Fatalf("Since = %+v, want a recycled tid to read as zero wait", got)
	}
}

func TestParseProcStatHandlesACommWithSpacesAndParens(t *testing.T) {
	// The comm is parenthesized and may contain both, so the fields must count from the
	// LAST ')' — the one split that cannot be fooled by a process's own name.
	body := "96 (pi (main) runner) S 1 96 96 0 -1 4194560 100 0 0 0 285449 13352 0 0 20 0 12 0 1234 100000 500 18446744073709551615"
	stat, err := ParseProcStat(body)
	if err != nil {
		t.Fatalf("ParseProcStat: %v", err)
	}
	if stat.Name != "pi (main) runner" {
		t.Fatalf("name = %q", stat.Name)
	}
	if stat.UtimeTicks != 285449 || stat.StimeTicks != 13352 {
		t.Fatalf("cpu ticks = %d/%d", stat.UtimeTicks, stat.StimeTicks)
	}
	if stat.Threads != 12 {
		t.Fatalf("threads = %d, want 12", stat.Threads)
	}
	want := time.Duration(285449+13352) * time.Second / 100
	if stat.CPU() != want {
		t.Fatalf("CPU = %s, want %s", stat.CPU(), want)
	}
}

func TestParseMachineCPUExcludesGuestTime(t *testing.T) {
	body := "cpu  256374067 3758553 82389775 766116001 28059377 15664623 3575692 0 4277644 0\ncpu0 1 2 3 4 5 6 7 8 9 10\n"
	machine, err := ParseMachineCPU(body)
	if err != nil {
		t.Fatalf("ParseMachineCPU: %v", err)
	}
	// Busy is every field but idle and iowait; guest time is already inside user.
	if machine.Busy() != 256374067+3758553+82389775+15664623+3575692 {
		t.Fatalf("busy = %d: guest time must not be added twice", machine.Busy())
	}
	if machine.Total() != machine.Busy()+766116001+28059377 {
		t.Fatalf("total = %d, want busy + idle + iowait", machine.Total())
	}
	// A window where every CPU is busy and the idle counter did not move.
	busyOnly := MachineCPU{User: 1000, System: 1000}
	if idle := busyOnly.Since(MachineCPU{}); idle.Idle != 0 {
		t.Fatalf("idle delta = %d", idle.Idle)
	}
}

func TestParseCPUStatIgnoresUnknownKeys(t *testing.T) {
	body := "usage_usec 10195674161\nuser_usec 8134590851\nsystem_usec 2061083309\nnr_periods 0\nnr_throttled 0\nthrottled_usec 0\ncore_sched.force_idle_usec 0\n"
	stat, err := ParseCPUStat(body)
	if err != nil {
		t.Fatalf("ParseCPUStat: %v", err)
	}
	if stat.UsageUS != 10195674161 || stat.Throttled != 0 {
		t.Fatalf("cpu.stat = %+v", stat)
	}
	if _, err := ParseCPUStat("user_usec 1\n"); err == nil {
		t.Fatal("a cpu.stat without usage_usec must be refused")
	}
}

func TestParsePressureIOAndLoad(t *testing.T) {
	pressure, err := ParsePressure("some avg10=66.33 avg60=57.72 avg300=43.05 total=77397614096\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")
	if err != nil || pressure.Some10 != 66.33 || pressure.Some300 != 43.05 {
		t.Fatalf("pressure = %+v, %v", pressure, err)
	}
	io, err := ParseIO("rchar: 418342370318\nwchar: 5912479715\nsyscw: 2540901\n")
	if err != nil || io.Syscw != 2540901 || io.Wchar != 5912479715 {
		t.Fatalf("io = %+v, %v", io, err)
	}
	load, err := ParseLoadavg("26.25 29.78 22.63 15/6295 342459\n")
	if err != nil || load.One != 26.25 || load.Running != 15 || load.Total != 6295 {
		t.Fatalf("load = %+v, %v", load, err)
	}
}

// A window built by hand, so the verdict rule is pinned without a live process.
func window(cpuMs, waitMs float64) Window {
	return Window{Wall: time.Second,
		Main: Sched{CPUNs: uint64(cpuMs * 1e6), WaitNs: uint64(waitMs * 1e6)}}
}

func TestDecideSeparatesTheTwoCauses(t *testing.T) {
	cases := []struct {
		name     string
		cpuMs    float64
		waitMs   float64
		dominant string
	}{
		{"a starved thread is not slow code", 150, 4100, DominantMachineLoad},
		{"a busy thread is not system load", 700, 50, DominantSessionCost},
		{"both at once is named as both", 700, 400, DominantBoth},
		{"idle and waiting on something else", 40, 20, DominantNeither},
	}
	for _, test := range cases {
		verdict := Decide(window(test.cpuMs, test.waitMs))
		if verdict.Dominant != test.dominant {
			t.Errorf("%s: dominant = %q, want %q (%s)", test.name, verdict.Dominant, test.dominant, verdict.Reason)
		}
		if verdict.Reason == "" {
			t.Errorf("%s: the verdict must carry the numbers that produced it", test.name)
		}
	}
	if got := Decide(Window{}).Dominant; got != DominantUnmeasurable {
		t.Fatalf("a zero window = %q, want unmeasurable", got)
	}
}

func TestRankOrdersByCPUAndNeverNamesTheTarget(t *testing.T) {
	before := map[int]ProcStat{
		7:  {Name: "pi", UtimeTicks: 100},
		11: {Name: "node", UtimeTicks: 100},
		12: {Name: "node", UtimeTicks: 100},
		13: {Name: "gone", UtimeTicks: 5},
	}
	after := map[int]ProcStat{
		7:  {Name: "pi", UtimeTicks: 300},   // the target: 2 s
		11: {Name: "node", UtimeTicks: 150}, // 0.5 s
		12: {Name: "node", UtimeTicks: 400}, // 3 s
	}
	ranked := Rank(before, after, time.Second, 7, 2)
	if len(ranked) != 2 {
		t.Fatalf("ranked %d competitors, want the 2 asked for", len(ranked))
	}
	if ranked[0].PID != 12 || ranked[1].PID != 11 {
		t.Fatalf("ranking = %v: the biggest consumer must come first", ranked)
	}
	if ranked[0].Share < 2.9 || ranked[0].Share > 3.1 {
		t.Fatalf("share = %f, want ~3.0 of a core", ranked[0].Share)
	}
	for _, competitor := range ranked {
		if competitor.PID == 7 {
			t.Fatal("the target must never be listed as its own competitor")
		}
	}
}

func TestShareAndRates(t *testing.T) {
	w := Window{Wall: 2 * time.Second,
		Main:   Sched{CPUNs: 500_000_000, WaitNs: 1_000_000_000, Slices: 100},
		Cgroup: CgroupCPU{UsageUS: 4_000_000}, // 4 s of CPU in a 2 s window = 2 cores
		IO:     IO{Syscw: 40}}
	if w.CPUShare() != 0.25 || w.WaitShare() != 0.5 {
		t.Fatalf("shares = %f/%f", w.CPUShare(), w.WaitShare())
	}
	if w.JailCores() != 2 {
		t.Fatalf("jail cores = %f, want 2", w.JailCores())
	}
	if w.WakeupsPerSecond() != 50 || w.WritesPerSecond() != 20 {
		t.Fatalf("rates = %f/%f", w.WakeupsPerSecond(), w.WritesPerSecond())
	}
}

func TestLinesStateTheVerdictAndWhatIsUnmeasured(t *testing.T) {
	w := window(150, 4100)
	w.Cores = 12
	w.Threads = 12
	w.TaskCount = 12
	w.MainTID = 96
	w.PID = 96
	w.Start = time.Unix(0, 0)
	w.End = w.Start.Add(time.Second)
	w.Machine = MachineCPU{User: 1000, System: 1000}
	w.Cgroup = CgroupCPU{UsageUS: 1_000_000}
	w.Competitors = []Competitor{{PID: 11, Name: "node", CPU: 500 * time.Millisecond, Share: 0.5}}
	w.ReadErrors = []string{"pressure/cpu is unreadable"}
	lines := strings.Join(Lines(w, Stalls{NotFound: true}, 8), "\n")
	for _, want := range []string{"VERDICT: machine-load", "runnable, waiting", "no perf log names this pid", "pressure/cpu is unreadable", "WHAT THIS CANNOT MEASURE"} {
		if !strings.Contains(lines, want) {
			t.Errorf("the report is missing %q:\n%s", want, lines)
		}
	}
	if strings.Contains(lines, "in this window") {
		t.Error("a missing log must not be reported as zero stalls in the window")
	}
	records := Records(w, Stalls{})
	kinds := map[string]bool{}
	for _, record := range records {
		if mapped, ok := record.(map[string]any); ok {
			kinds[mapped["kind"].(string)] = true
		}
	}
	for _, want := range []string{"window", "main-thread", "machine", "verdict", "stalls", "competitor", "unmeasured"} {
		if !kinds[want] {
			t.Errorf("the sidecar has no %q record", want)
		}
	}
}

// TestSampleMeasuresThisProcess is the end-to-end check that needs no fixture: the
// sampler reads the test binary's own /proc entry, so a broken path or an unreadable
// target fails here rather than on a live Pi. It deliberately asserts nothing about the
// main thread's schedstat delta: this window only sleeps between its two readings, so a
// nonzero delta is the machine having preempted the test rather than evidence about the
// code, and that is the delta TestSampleSubtractsTheTwoReadings pins.
func TestSampleMeasuresThisProcess(t *testing.T) {
	if _, err := os.Stat("/proc/self/task"); err != nil {
		t.Skip("no /proc on this host")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	measured, err := Sample(ctx, os.Getpid(), 300*time.Millisecond, "")
	if err != nil {
		t.Fatalf("Sample: %v", err)
	}
	if measured.Wall <= 0 || !measured.End.After(measured.Start) {
		t.Fatalf("window = %s..%s (%s)", measured.Start, measured.End, measured.Wall)
	}
	if measured.MainTID != os.Getpid() {
		t.Fatalf("main tid = %d, want %d", measured.MainTID, os.Getpid())
	}
	if measured.Threads < 1 || measured.TaskCount < 1 {
		t.Fatalf("threads = %d, tasks = %d", measured.Threads, measured.TaskCount)
	}
	if measured.Cores < 1 {
		t.Fatalf("cores = %d", measured.Cores)
	}
	if measured.Machine.Total() == 0 {
		t.Fatal("the machine's /proc/stat delta is empty")
	}
	if measured.Load.Total == 0 && measured.Load.One == 0 {
		t.Fatal("loadavg was not read")
	}
}

// TestSampleSubtractsTheTwoReadings pins the window's arithmetic: Sample reports the
// change between two readings of the same process, so the two readings are scripted and
// the expected deltas are exact. Nothing here is timed and nothing depends on what the
// scheduler does to this test binary.
func TestSampleSubtractsTheTwoReadings(t *testing.T) {
	readings := []endpoint{
		{sched: Sched{CPUNs: 1_000, WaitNs: 500, Slices: 3}, proc: ProcStat{Name: "node", UtimeTicks: 10, StimeTicks: 2}},
		{sched: Sched{CPUNs: 4_000_001_000, WaitNs: 1_500_000_500, Slices: 9}, proc: ProcStat{Name: "node", UtimeTicks: 30, StimeTicks: 4}},
	}
	original := readEndpoint
	readEndpoint = func(string, int) (endpoint, error) {
		if len(readings) == 0 {
			t.Fatal("the window read the target more than twice: a delta needs exactly two readings")
		}
		next := readings[0]
		readings = readings[1:]
		return next, nil
	}
	defer func() { readEndpoint = original }()

	measured, err := Sample(context.Background(), os.Getpid(), 20*time.Millisecond, "")
	if err != nil {
		t.Fatalf("Sample: %v", err)
	}
	if want := (Sched{CPUNs: 4_000_000_000, WaitNs: 1_500_000_000, Slices: 6}); measured.Main != want {
		t.Fatalf("main thread delta = %+v, want %+v", measured.Main, want)
	}
	if measured.Process.UtimeTicks != 20 || measured.Process.StimeTicks != 2 {
		t.Fatalf("process delta = %+v, want 20/2 ticks", measured.Process)
	}
	if len(readings) != 0 {
		t.Fatalf("%d reading(s) were never used: the window must read the target exactly twice", len(readings))
	}
}

func TestSampleRefusesANonPositiveWindow(t *testing.T) {
	if _, err := Sample(context.Background(), os.Getpid(), 0, ""); err == nil {
		t.Fatal("a zero window must be refused")
	}
}

func TestSampleReportsAMissingTarget(t *testing.T) {
	// A pid that cannot exist: the read must fail loudly rather than report a calm window.
	if _, err := Sample(context.Background(), 1<<30, 100*time.Millisecond, ""); err == nil {
		t.Fatal("an unreadable target must be an error, not an empty window")
	}
}

func TestReadCgroupUsesProcRootAndTargetSlice(t *testing.T) {
	procRoot := t.TempDir()
	cgroupRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(procRoot, "123"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(procRoot, "123", "cgroup"), []byte("0::/user.slice/sub\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(cgroupRoot, "user.slice/sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cgroupRoot, "user.slice/sub", "cpu.stat"), []byte("usage_usec 4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, errs := readCgroup(procRoot, 123, cgroupRoot, nil)
	if len(errs) != 0 || got.UsageUS != 4242 {
		t.Fatalf("readCgroup = (%+v, %v), want UsageUS=4242 and no errs", got, errs)
	}
}
