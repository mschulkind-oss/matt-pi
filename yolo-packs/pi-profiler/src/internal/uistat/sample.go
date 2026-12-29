package uistat

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// Proc and CgroupRoot are the two filesystem roots the sampler reads. They are
// constants rather than inline paths so a test can point the sampler at a fixture tree.
const (
	Proc       = "/proc"
	CgroupRoot = "/sys/fs/cgroup"
)

// Window is one measured interval of a live target, as the report states it.
type Window struct {
	PID       int
	Wall      time.Duration
	Start     time.Time
	End       time.Time
	Main      Sched    // the main thread's delta
	Process   ProcStat // the whole process's delta
	Cgroup    CgroupCPU
	Pressure  Pressure // the end-of-window averages
	Load      Load
	Machine   MachineCPU // the machine's aggregate /proc/stat delta
	IO        IO
	Cores     int
	Threads   int
	TaskCount int
	MainTID   int
	// Competitors is every other process's CPU over the window, ranked, unfiltered: the
	// report decides how many to print.
	Competitors []Competitor
	ReadErrors  []string
}

// CPUShare is the share of the window the main thread spent ON a CPU, as a fraction of
// one core. Above 1.0 is impossible for one thread; the report still divides by the
// window so the number reads as "0.42 of a core".
func (w Window) CPUShare() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.Main.CPUNs) / float64(w.Wall)
}

// WaitShare is the share of the window the main thread was RUNNABLE BUT NOT RUNNING.
// This is the machine refusing to schedule the interface, and it is invisible to a CPU
// profile: a thread waiting for a CPU samples as nothing at all.
func (w Window) WaitShare() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.Main.WaitNs) / float64(w.Wall)
}

// MachineCores is how many cores the machine was busy with over the window, and
// MachineIdle is the share of its capacity that sat idle. Both come from the aggregate
// /proc/stat line, so a jail whose own counters read a few cores while this reads every
// core busy is on a loaded host.
func (w Window) MachineCores() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.Machine.Busy()) / userHZ / w.Wall.Seconds()
}

func (w Window) MachineIdle() float64 {
	total := w.Machine.Total()
	if total == 0 {
		return 0
	}
	return float64(w.Machine.Idle+w.Machine.Iowait) / float64(total)
}

// JailCores is the CPU the whole jail consumed over the window, in cores.
func (w Window) JailCores() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.Cgroup.UsageUS) / (1e6 * w.Wall.Seconds())
}

// WakeupsPerSecond is how often the main thread went to sleep and was woken: the
// timeslice count. A tick that repaints on a timer shows up here even when the repaint
// itself is cheap.
func (w Window) WakeupsPerSecond() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.Main.Slices) / w.Wall.Seconds()
}

// WritesPerSecond is the write-syscall rate over every descriptor. It is a proxy for
// how much the process writes, not a frame count: session appends and the perf log are
// in it too.
func (w Window) WritesPerSecond() float64 {
	if w.Wall <= 0 {
		return 0
	}
	return float64(w.IO.Syscw) / w.Wall.Seconds()
}

// Dominant names which side of the question the numbers answer.
const (
	DominantMachineLoad  = "machine-load"
	DominantSessionCost  = "session-cost"
	DominantBoth         = "both"
	DominantNeither      = "neither"
	DominantUnmeasurable = "unmeasurable"
)

// Thresholds. They are stated in the report so a reader can disagree with the line and
// still use the numbers; none of them is tuned to make a case.
const (
	// StarvedWaitShare: the main thread was runnable but not running this much of the
	// window — the scheduler is denying it a CPU.
	StarvedWaitShare = 0.20
	// BusyCPUShare: the main thread spent this much of the window on a CPU — it is doing
	// work, and the work is what costs the frame.
	BusyCPUShare = 0.50
)

// Verdict is the sentence the numbers support, with the numbers that produced it.
type Verdict struct {
	Dominant string
	Reason   string
}

// Decide separates session cost from machine load. The rule is deliberately two-sided:
// a starved main thread is not "slow code", and a busy one is not "system load", and
// only when neither is true does the report say so instead of guessing.
func Decide(w Window) Verdict {
	if w.Wall <= 0 {
		return Verdict{Dominant: DominantUnmeasurable, Reason: "the window measured no wall time"}
	}
	cpu, wait := w.CPUShare(), w.WaitShare()
	starved := wait >= StarvedWaitShare
	busy := cpu >= BusyCPUShare
	switch {
	case starved && busy:
		return Verdict{Dominant: DominantBoth, Reason: fmt.Sprintf(
			"the main thread used %.0f%% of a core and was runnable but not running another %.0f%% of the window: "+
				"it is doing work AND being denied a CPU, so neither side alone explains the lag", cpu*100, wait*100)}
	case starved:
		return Verdict{Dominant: DominantMachineLoad, Reason: fmt.Sprintf(
			"the main thread was runnable but not running %.0f%% of the window while using only %.0f%% of a core: "+
				"the lag is the scheduler, not this session's own work", wait*100, cpu*100)}
	case busy:
		return Verdict{Dominant: DominantSessionCost, Reason: fmt.Sprintf(
			"the main thread was on a CPU %.0f%% of the window and waited for one only %.0f%%: "+
				"the cost is work this session does, not a starved scheduler", cpu*100, wait*100)}
	default:
		return Verdict{Dominant: DominantNeither, Reason: fmt.Sprintf(
			"the main thread used %.0f%% of a core and waited %.0f%%: it was mostly idle, so a stall seen in the UI "+
				"is a blocking wait (a child, a socket, a file) rather than render work or CPU contention", cpu*100, wait*100)}
	}
}

// Competitor is one other process's CPU use over the window.
type Competitor struct {
	PID   int
	Name  string
	Cmd   string
	CPU   time.Duration
	Share float64 // fraction of one core over the window
}

// Label is the shortest thing that names the competitor in a report line.
func (c Competitor) Label() string {
	if c.Cmd != "" {
		return c.Cmd
	}
	return c.Name
}

// Rank orders the other processes by the CPU they took over the window. `before` and
// `after` are the two scans; a process that exited between them is skipped, and the
// target itself is never listed.
func Rank(before, after map[int]ProcStat, wall time.Duration, self int, limit int) []Competitor {
	if wall <= 0 {
		return nil
	}
	out := make([]Competitor, 0, len(after))
	for pid, now := range after {
		if pid == self {
			continue
		}
		was, ok := before[pid]
		if !ok {
			continue
		}
		cpu := now.Since(was).CPU()
		if cpu <= 0 {
			continue
		}
		out = append(out, Competitor{PID: pid, Name: now.Name, CPU: cpu,
			Share: cpu.Seconds() / wall.Seconds()})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CPU != out[j].CPU {
			return out[i].CPU > out[j].CPU
		}
		return out[i].PID < out[j].PID
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

// Sample measures one window of pid. It reads only /proc and the cgroup files, never
// the target: no signal, no inspector, no pause, so the measurement does not perturb
// what it measures. Cancelling ctx ends the window early and returns what it has.
func Sample(ctx context.Context, pid int, window time.Duration, root string) (Window, error) {
	if root == "" {
		root = Proc
	}
	if window <= 0 {
		return Window{}, fmt.Errorf("the window must be positive, got %s", window)
	}
	out := Window{PID: pid, Cores: runtime.NumCPU(), MainTID: pid}
	start := time.Now()
	out.Start = start
	before, err := readEndpoint(root, pid)
	if err != nil {
		return Window{}, err
	}
	scanBefore := scanProcesses(root)

	timer := time.NewTimer(window)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		out.ReadErrors = append(out.ReadErrors, "the window was interrupted: "+ctx.Err().Error())
	case <-timer.C:
	}

	after, err := readEndpoint(root, pid)
	if err != nil {
		return Window{}, err
	}
	scanAfter := scanProcesses(root)
	out.End = time.Now()
	out.Wall = out.End.Sub(start)
	out.Main = after.sched.Since(before.sched)
	out.Process = after.proc.Since(before.proc)
	out.Cgroup = after.cgroup.Since(before.cgroup)
	out.IO = after.io.Since(before.io)
	out.Process.Threads = after.proc.Threads
	out.Threads = after.proc.Threads
	out.Pressure = after.pressure
	out.Load = after.load
	out.Machine = after.machine.Since(before.machine)
	out.TaskCount = after.tasks
	out.Competitors = Rank(scanBefore, scanAfter, out.Wall, pid, 0)
	out.ReadErrors = appendUnique(out.ReadErrors, before.errs...)
	out.ReadErrors = appendUnique(out.ReadErrors, after.errs...)
	return out, nil
}

// endpoint is one reading of every file the window needs.
type endpoint struct {
	sched    Sched
	proc     ProcStat
	cgroup   CgroupCPU
	pressure Pressure
	load     Load
	machine  MachineCPU
	io       IO
	tasks    int
	errs     []string
}

// readEndpoint is a variable, not a call, because a window is the difference between
// two readings and a file on disk cannot change between the two reads Sample makes. A
// test that wants to pin the delta scripts the two readings here instead of asserting
// what the scheduler did to the test binary, which is a property of the machine and not
// of this package.
var readEndpoint = readEndpointFrom

func readEndpointFrom(root string, pid int) (endpoint, error) {
	var out endpoint
	// The main thread's tid equals the pid for a Node process; a target whose main
	// thread has no such task is reported as unmeasurable rather than silently summed
	// over every thread, which would hide the starvation this package looks for.
	body, err := os.ReadFile(filepath.Join(root, fmt.Sprintf("%d/task/%d/schedstat", pid, pid)))
	if err != nil {
		return endpoint{}, fmt.Errorf("reading the main thread's schedstat: %w", err)
	}
	if out.sched, err = ParseSchedstat(string(body)); err != nil {
		return endpoint{}, fmt.Errorf("main thread schedstat: %w", err)
	}
	body, err = os.ReadFile(filepath.Join(root, fmt.Sprintf("%d/stat", pid)))
	if err != nil {
		return endpoint{}, fmt.Errorf("reading /proc/%d/stat: %w", pid, err)
	}
	if out.proc, err = ParseProcStat(string(body)); err != nil {
		return endpoint{}, fmt.Errorf("/proc/%d/stat: %w", pid, err)
	}
	out.cgroup, out.errs = readCgroup(root, pid, CgroupRoot, out.errs)
	out.pressure, out.errs = readPressure(root, out.errs)
	out.load, out.errs = readLoad(root, out.errs)
	out.machine, out.errs = readMachine(root, out.errs)
	out.io, out.errs = readIO(root, pid, out.errs)
	out.tasks = countTasks(root, pid)
	return out, nil
}

func readCgroup(procRoot string, pid int, cgroupRoot string, errs []string) (CgroupCPU, []string) {
	// A v1 host has no unified cpu.stat: say the jail total is unmeasured rather than
	// report zero cores as if the machine were idle.
	var rel string
	if layout, err := os.ReadFile(filepath.Join(procRoot, fmt.Sprintf("%d/cgroup", pid))); err == nil && len(layout) > 0 {
		foundV2 := false
		for _, line := range strings.Split(strings.TrimSpace(string(layout)), "\n") {
			if after, ok := strings.CutPrefix(line, "0::"); ok {
				foundV2 = true
				rel = strings.TrimSpace(after)
				break
			}
		}
		if !foundV2 {
			return CgroupCPU{}, append(errs, "the cgroup is not v2; the jail's total CPU use is unmeasured")
		}
	}
	statPath := filepath.Join(cgroupRoot, "cpu.stat")
	if rel != "" && rel != "/" {
		candidate := filepath.Join(cgroupRoot, strings.TrimPrefix(rel, "/"), "cpu.stat")
		if _, err := os.Stat(candidate); err == nil {
			statPath = candidate
		}
	}
	body, err := os.ReadFile(statPath)
	if err != nil {
		return CgroupCPU{}, append(errs, "cpu.stat is unreadable, so the jail's total CPU use is unmeasured")
	}
	parsed, err := ParseCPUStat(string(body))
	if err != nil {
		return CgroupCPU{}, append(errs, "cpu.stat: "+err.Error())
	}
	return parsed, errs
}

func readPressure(root string, errs []string) (Pressure, []string) {
	body, err := os.ReadFile(filepath.Join(root, "pressure/cpu"))
	if err != nil {
		return Pressure{}, append(errs, "pressure/cpu is unreadable, so CPU contention is unmeasured")
	}
	parsed, err := ParsePressure(string(body))
	if err != nil {
		return Pressure{}, append(errs, "pressure/cpu: "+err.Error())
	}
	return parsed, errs
}

func readLoad(root string, errs []string) (Load, []string) {
	body, err := os.ReadFile(filepath.Join(root, "loadavg"))
	if err != nil {
		return Load{}, append(errs, "loadavg is unreadable")
	}
	parsed, err := ParseLoadavg(string(body))
	if err != nil {
		return Load{}, append(errs, "loadavg: "+err.Error())
	}
	return parsed, errs
}

func readMachine(root string, errs []string) (MachineCPU, []string) {
	body, err := os.ReadFile(filepath.Join(root, "stat"))
	if err != nil {
		return MachineCPU{}, append(errs, "/proc/stat is unreadable, so the machine's own busy share is unmeasured")
	}
	parsed, err := ParseMachineCPU(string(body))
	if err != nil {
		return MachineCPU{}, append(errs, "/proc/stat: "+err.Error())
	}
	return parsed, errs
}

func readIO(root string, pid int, errs []string) (IO, []string) {
	body, err := os.ReadFile(filepath.Join(root, fmt.Sprintf("%d/io", pid)))
	if err != nil {
		return IO{}, append(errs, "the target's io counters are unreadable, so the write rate is unmeasured")
	}
	parsed, err := ParseIO(string(body))
	if err != nil {
		return IO{}, append(errs, "io: "+err.Error())
	}
	return parsed, errs
}

// appendUnique adds a reason once: both endpoints hit the same unreadable file, and the
// report must not say the same thing twice.
func appendUnique(into []string, reasons ...string) []string {
	for _, reason := range reasons {
		seen := false
		for _, existing := range into {
			if existing == reason {
				seen = true
				break
			}
		}
		if !seen {
			into = append(into, reason)
		}
	}
	return into
}

func countTasks(root string, pid int) int {
	entries, err := os.ReadDir(filepath.Join(root, fmt.Sprintf("%d/task", pid)))
	if err != nil {
		return 0
	}
	return len(entries)
}

// scanProcesses reads every numeric /proc entry's stat and command line. An unreadable
// process is skipped: it exited, or it is not ours to read.
func scanProcesses(root string) map[int]ProcStat {
	out := map[int]ProcStat{}
	entries, err := os.ReadDir(root)
	if err != nil {
		return out
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid := 0
		if _, err := fmt.Sscanf(entry.Name(), "%d", &pid); err != nil || pid <= 0 {
			continue
		}
		body, err := os.ReadFile(filepath.Join(root, entry.Name(), "stat"))
		if err != nil {
			continue
		}
		stat, err := ParseProcStat(string(body))
		if err != nil {
			continue
		}
		stat.Name = commandLabel(root, pid, stat.Name)
		out[pid] = stat
	}
	return out
}

// commandLabel is the shortest recognizable name for a process: the basename of its
// argv[0] plus the first argument that is not a flag, because a fleet of identical
// `node` runners is otherwise indistinguishable in the ranking.
func commandLabel(root string, pid int, fallback string) string {
	body, err := os.ReadFile(filepath.Join(root, fmt.Sprintf("%d/cmdline", pid)))
	if err != nil || len(body) == 0 {
		return fallback
	}
	args := strings.Split(strings.TrimRight(string(body), "\x00"), "\x00")
	label := filepath.Base(args[0])
	for _, arg := range args[1:] {
		if strings.HasPrefix(arg, "-") || arg == "" {
			continue
		}
		label += " " + filepath.Base(arg)
		break
	}
	if len(label) > 72 {
		label = label[:69] + "..."
	}
	return label
}
