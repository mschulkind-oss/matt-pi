// Package target resolves which live process the profiler will act on.
//
// Identification is by evidence, not by name: argv from /proc/<pid>/cmdline, the
// resolved /proc/<pid>/exe, the process working directory, and (for --session) the
// per-process perf log the pi core already writes. The resolver never signals or
// attaches; it only decides, and the CLI prints its decision and the evidence for it
// before anything acts on the target.
package target

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// Kind is what the evidence says a process is.
type Kind int

const (
	// KindOther is neither Pi nor another Node process: the resolver refuses it.
	KindOther Kind = iota
	// KindNode is a Node process that is not Pi itself.
	KindNode
	// KindPi is Pi: the shipped `pi` launcher or the fork's node entrypoint.
	KindPi
)

func (k Kind) String() string {
	switch k {
	case KindPi:
		return "pi"
	case KindNode:
		return "node"
	default:
		return "other"
	}
}

// Process is one resolved candidate.
type Process struct {
	PID     int
	Args    []string
	Exe     string
	Cwd     string
	Kind    Kind
	Session string
}

// Cmdline is argv joined for display and error messages.
func (p Process) Cmdline() string { return strings.Join(p.Args, " ") }

// Evidence is the block the CLI prints before acting, so a wrong target is visible
// before the consent gate rather than after an attach.
func (p Process) Evidence() string {
	var b strings.Builder
	fmt.Fprintf(&b, "target: pid %d\n", p.PID)
	fmt.Fprintf(&b, "  cmdline: %s\n", orUnknown(p.Cmdline()))
	fmt.Fprintf(&b, "  exe:     %s\n", orUnknown(p.Exe))
	fmt.Fprintf(&b, "  cwd:     %s\n", orUnknown(p.Cwd))
	fmt.Fprintf(&b, "  kind:    %s\n", p.Kind)
	if p.Session != "" {
		fmt.Fprintf(&b, "  session: %s\n", p.Session)
	}
	return b.String()
}

func orUnknown(value string) string {
	if value == "" {
		return "(unreadable)"
	}
	return value
}

// Classify decides from argv and the resolved executable whether a process is Pi
// itself, another Node process, or neither. `pi` is matched when the executable is
// `pi` or argv[0] is `pi`, or when a Node process runs a `pi` / `pi-coding-agent`
// entrypoint. Non-node wrappers (such as a wrapper invoking `pi --print`) are KindOther
// even though `pi` appears in their arguments.
func Classify(args []string, exe string) Kind {
	exeBase := filepath.Base(exe)
	if exe != "" {
		if exeBase == "pi" {
			return KindPi
		}
		if exeBase != "node" && exeBase != "nodejs" {
			return KindOther
		}
	}
	if len(args) == 0 {
		if exeBase == "node" || exeBase == "nodejs" {
			return KindNode
		}
		return KindOther
	}
	argv0Base := filepath.Base(args[0])
	if argv0Base == "pi" {
		return KindPi
	}
	nodeFamily := exeBase == "node" || exeBase == "nodejs" || argv0Base == "node" || argv0Base == "nodejs"
	if !nodeFamily {
		return KindOther
	}
	for _, arg := range args[1:] {
		if filepath.Base(arg) == "pi" ||
			strings.Contains(arg, "pi-coding-agent") ||
			strings.Contains(arg, "@earendil-works/pi") {
			return KindPi
		}
	}
	return KindNode
}

// IsHeadlessPi reports whether a Pi process is a non-interactive worker
// (e.g. `pi --print --mode json` or `pi --mode rpc`) rather than an interactive TUI.
func IsHeadlessPi(args []string) bool {
	for i, arg := range args {
		switch arg {
		case "--print", "-p", "--mode=json", "--mode=rpc":
			return true
		case "--mode":
			if i+1 < len(args) && (args[i+1] == "json" || args[i+1] == "rpc") {
				return true
			}
		}
	}
	return false
}

// ReadProcess reads one process's evidence from proc. Only /proc is read; nothing is
// signalled and no file descriptor is touched.
func ReadProcess(proc string, pid int) (Process, error) {
	if pid <= 0 {
		return Process{}, fmt.Errorf("pid must be positive, got %d", pid)
	}
	root := filepath.Join(proc, strconv.Itoa(pid))
	raw, err := os.ReadFile(filepath.Join(root, "cmdline"))
	if err != nil {
		return Process{}, fmt.Errorf("pid %d: %w", pid, err)
	}
	args := splitCmdline(raw)
	exe, _ := os.Readlink(filepath.Join(root, "exe"))
	cwd, _ := os.Readlink(filepath.Join(root, "cwd"))
	return Process{PID: pid, Args: args, Exe: exe, Cwd: cwd, Kind: Classify(args, exe)}, nil
}

// splitCmdline turns NUL-separated argv bytes into args. An empty cmdline (a kernel
// thread, or a zombie) yields an empty slice rather than one empty string.
func splitCmdline(raw []byte) []string {
	text := strings.TrimRight(string(raw), "\x00")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\x00")
}

// Candidates lists every process proc reports, newest scan order by pid. Unreadable
// entries are skipped: another user's process is not evidence about our target.
func Candidates(proc string) ([]Process, error) {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil, err
	}
	var out []Process
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		one, err := ReadProcess(proc, pid)
		if err != nil {
			continue
		}
		out = append(out, one)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	return out, nil
}

// Environ reads a process's environment from proc.
func Environ(proc string, pid int) map[string]string {
	out := map[string]string{}
	raw, err := os.ReadFile(filepath.Join(proc, strconv.Itoa(pid), "environ"))
	if err != nil {
		return out
	}
	for _, entry := range strings.Split(string(raw), "\x00") {
		key, value, ok := strings.Cut(entry, "=")
		if ok && key != "" {
			out[key] = value
		}
	}
	return out
}

// Options is what the user asked to profile.
type Options struct {
	PID     int
	Session string
	Auto    bool
	Proc    string // proc root; empty means /proc
	PerfDir string // perf log directory override; empty means read the target's own
}

func (o Options) proc() string {
	if o.Proc == "" {
		return "/proc"
	}
	return o.Proc
}

// Resolve picks exactly one target or explains why it cannot. Every refusal names
// the evidence it read, because requirement (1) makes ambiguity a refusal rather
// than a guess.
func Resolve(opts Options) (Process, error) {
	switch {
	case opts.PID > 0:
		one, err := ReadProcess(opts.proc(), opts.PID)
		if err != nil {
			return Process{}, fmt.Errorf("refusing --pid %d: %w", opts.PID, err)
		}
		if one.Kind == KindOther {
			return Process{}, fmt.Errorf("refusing --pid %d: not a node/pi process (cmdline: %s)",
				opts.PID, orUnknown(one.Cmdline()))
		}
		return one, nil
	case opts.Session != "":
		return resolveSession(opts)
	case opts.Auto:
		return resolveAuto(opts)
	default:
		return Process{}, fmt.Errorf("no target: pass --pid, --session <id>, or --auto")
	}
}

func resolveSession(opts Options) (Process, error) {
	dir := opts.PerfDir
	if dir == "" {
		env := Environ(opts.proc(), os.Getpid())
		// The session id belongs to the profiled process's log, so when no explicit
		// directory is named the search walks the local agent logs directory.
		dir = localPerfLogDir(env)
	}
	var pids []int
	if dir != "" {
		found, err := SessionPIDs(dir, opts.Session, DefaultLogReadCap)
		if err == nil {
			pids = found
		} else if !os.IsNotExist(err) {
			return Process{}, fmt.Errorf("refusing --session %s: reading %s: %w", opts.Session, dir, err)
		}
	}
	if len(pids) == 0 {
		return Process{}, fmt.Errorf("refusing --session %s: no perf-log entry names that session under %s",
			opts.Session, orUnknown(dir))
	}
	var live []Process
	for _, pid := range pids {
		one, err := ReadProcess(opts.proc(), pid)
		if err != nil || (one.Kind != KindPi && one.Kind != KindNode) {
			continue
		}
		live = append(live, one)
	}
	if len(live) == 0 {
		return Process{}, fmt.Errorf("refusing --session %s: no live node/pi process names that session under %s (historical pids: %s)",
			opts.Session, orUnknown(dir), joinInts(pids))
	}
	if len(live) > 1 {
		livePIDs := make([]int, len(live))
		for i, one := range live {
			livePIDs[i] = one.PID
		}
		return Process{}, fmt.Errorf("refusing --session %s: %s name it (pids %s); pass --pid to choose",
			opts.Session, plural(len(live), "live perf logs"), joinInts(livePIDs))
	}
	one := live[0]
	one.Session = opts.Session
	return one, nil
}

func resolveAuto(opts Options) (Process, error) {
	all, err := Candidates(opts.proc())
	if err != nil {
		return Process{}, fmt.Errorf("refusing --auto: scanning %s: %w", opts.proc(), err)
	}
	var pi []Process
	headlessSkipped := 0
	for _, one := range all {
		if one.Kind != KindPi {
			continue
		}
		if IsHeadlessPi(one.Args) {
			headlessSkipped++
			continue
		}
		pi = append(pi, one)
	}
	switch len(pi) {
	case 0:
		if headlessSkipped > 0 {
			noun := "headless pi worker"
			if headlessSkipped != 1 {
				noun = "headless pi workers"
			}
			return Process{}, fmt.Errorf("refusing --auto: no live interactive pi process found in %s (%d %s skipped); pass --pid to target a headless worker",
				opts.proc(), headlessSkipped, noun)
		}
		return Process{}, fmt.Errorf("refusing --auto: no live pi process found in %s", opts.proc())
	case 1:
		return pi[0], nil
	default:
		lines := make([]string, 0, len(pi))
		for _, one := range pi {
			lines = append(lines, fmt.Sprintf("pid %d (%s)", one.PID, orUnknown(one.Cmdline())))
		}
		return Process{}, fmt.Errorf("refusing --auto: %d live pi processes are ambiguous: %s; pass --pid to choose",
			len(pi), strings.Join(lines, ", "))
	}
}

// PerfLogDir is where the profiled process writes its perf log, read from its own
// environment: PI_PERF_LOG_DIR when set, else <agent dir>/logs. ok is false when the
// target opted out with PI_PERF_LOG=0, which is an answer, not a failure.
func PerfLogDir(env map[string]string) (string, bool) {
	if strings.TrimSpace(env["PI_PERF_LOG"]) == "0" {
		return "", false
	}
	if dir := strings.TrimSpace(env["PI_PERF_LOG_DIR"]); dir != "" {
		return dir, true
	}
	if dir := strings.TrimSpace(env["PI_CODING_AGENT_DIR"]); dir != "" {
		return filepath.Join(dir, "logs"), true
	}
	if dir := strings.TrimSpace(env["PI_AGENT_DIR"]); dir != "" {
		return filepath.Join(dir, "logs"), true
	}
	home := strings.TrimSpace(env["HOME"])
	if home == "" {
		return "", false
	}
	return filepath.Join(home, ".pi", "agent", "logs"), true
}

func localPerfLogDir(env map[string]string) string {
	dir, _ := PerfLogDir(env)
	return dir
}

func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return strconv.Itoa(n) + " " + noun
}

func joinInts(values []int) string {
	parts := make([]string, len(values))
	for i, value := range values {
		parts[i] = strconv.Itoa(value)
	}
	return strings.Join(parts, ", ")
}
