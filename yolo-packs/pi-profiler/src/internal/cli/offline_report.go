package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/feedback"
)

const offlineUsage = `pi-profiler report — inspect saved evidence offline; never attach or signal

Usage:
  pi-profiler report PROFILE [--json] [--stalls LOG] [--pid N]
  pi-profiler report --latest [--pid N] [--json] [--output DIR]

  PROFILE           saved cpuprofile.json, .cpuprofile, or - for piped JSON
  --latest          newest saved profile under the configured durable profiler directory
  --pid N           select/correlate a recorded PID; NOT a live target
  --process-instance ID  require the saved capture's process-instance identifier
  --stalls LOG      optional existing perf-stalls.jsonl; filtered by PID and known UTC bounds
  --json            one versioned JSON document on stdout
  --top N           ranked frames/stacks to include, 1..50 (default 20)
  --max-bytes N     input/per-artifact limit (default 16777216)
  -o, --output DIR   additionally write a private evidence bundle in a NEW kept directory
  -h, --help        show this help without reading evidence or writing files

Examples:
  pi-profiler report ./cpuprofile.json --json
  pi-profiler report --latest --pid 71 --stalls ./perf-stalls.jsonl --json

Self counts rank sampled work. Inclusive counts count a function at most once per
sample, even during recursion. Neither is CPU utilization. Large timing gaps and
missing/legacy capture metadata are disclosed. No capture, upload or live inspection
is performed; output bundles contain private code paths and must be shared deliberately.
`

type offlineOptions struct {
	path, stalls, output, instance string
	latest, json                   bool
	pid, top                       int
	max                            int64
}

func parseOfflineArgs(args []string) (offlineOptions, error) {
	o := offlineOptions{top: 20, max: artifact.DefaultMaxBytes}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		value := func() (string, error) {
			if i+1 >= len(args) {
				return "", fmt.Errorf("%s requires a value", arg)
			}
			i++
			if args[i] == "" {
				return "", fmt.Errorf("%s requires a nonempty value", arg)
			}
			return args[i], nil
		}
		switch arg {
		case "--help", "-h":
			return o, errHelp
		case "--latest":
			o.latest = true
		case "--json":
			o.json = true
		case "--pid", "--top", "--max-bytes":
			v, e := value()
			if e != nil {
				return o, e
			}
			n, e := strconv.ParseInt(v, 10, 64)
			if e != nil || n < 1 {
				return o, fmt.Errorf("%s needs a positive integer", arg)
			}
			switch arg {
			case "--pid":
				if n > 2147483647 {
					return o, fmt.Errorf("--pid is too large")
				}
				o.pid = int(n)
			case "--top":
				if n > 50 {
					return o, fmt.Errorf("--top must be 1..50")
				}
				o.top = int(n)
			case "--max-bytes":
				if n > 64*1024*1024 {
					return o, fmt.Errorf("--max-bytes must not exceed 64 MiB")
				}
				o.max = n
			}
		case "--stalls", "--output", "-o", "--process-instance":
			v, e := value()
			if e != nil {
				return o, e
			}
			if arg == "--stalls" {
				o.stalls = v
			} else if arg == "--process-instance" {
				if strings.TrimSpace(v) == "" || len(v) > 128 {
					return o, fmt.Errorf("--process-instance requires a nonempty identifier of at most 128 bytes")
				}
				o.instance = v
			} else {
				o.output = v
			}
		default:
			if arg != "-" && strings.HasPrefix(arg, "-") {
				return o, fmt.Errorf("unknown report option %q; live-capture flags are not accepted", arg)
			}
			if o.path != "" {
				return o, fmt.Errorf("report accepts exactly one profile")
			}
			o.path = arg
		}
	}
	if (o.path != "") == o.latest {
		return o, fmt.Errorf("choose one saved PROFILE or --latest")
	}
	if o.path == "-" && o.stalls == "-" {
		return o, fmt.Errorf("profile and recorder cannot both read stdin")
	}
	return o, nil
}

func readEvidence(path string, cap int64) ([]byte, error) {
	var f *os.File
	if path == "-" {
		f = os.Stdin
		if st, e := f.Stat(); e == nil && st.Mode()&os.ModeCharDevice != 0 {
			return nil, fmt.Errorf("stdin is a terminal; pipe saved JSON or name a profile")
		}
	} else {
		st, e := os.Stat(path)
		if e != nil {
			return nil, e
		}
		if !st.Mode().IsRegular() {
			return nil, fmt.Errorf("%s is not a regular evidence file", path)
		}
		if st.Size() > cap {
			return nil, fmt.Errorf("%s exceeds %d bytes; use a shorter recording or an explicit bounded --max-bytes", path, cap)
		}
		f, e = os.Open(path)
		if e != nil {
			return nil, e
		}
		defer f.Close()
	}
	raw, e := io.ReadAll(io.LimitReader(f, cap+1))
	if e != nil {
		return nil, e
	}
	if int64(len(raw)) > cap {
		return nil, fmt.Errorf("evidence exceeds %d bytes", cap)
	}
	return raw, nil
}

var recordedPID = regexp.MustCompile(`^\d{8}T\d{6}(?:\d+)?Z-(\d+)(?:-[A-Za-z0-9]+)?$`)
var topLevelFilePID = regexp.MustCompile(`-(\d+)$`)

func pathPID(path string) int {
	if m := recordedPID.FindStringSubmatch(filepath.Base(filepath.Dir(path))); len(m) == 2 {
		n, _ := strconv.Atoi(m[1])
		return n
	}
	stem := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	if m := recordedPID.FindStringSubmatch(stem); len(m) == 2 {
		n, _ := strconv.Atoi(m[1])
		return n
	}
	if m := topLevelFilePID.FindStringSubmatch(stem); len(m) == 2 {
		n, _ := strconv.Atoi(m[1])
		return n
	}
	return 0
}
func profilerRoot() string {
	if d := strings.TrimSpace(os.Getenv(artifact.DurableEnv)); d != "" {
		return filepath.Join(d, "pi-profiler")
	}
	agent := os.Getenv("PI_CODING_AGENT_DIR")
	if agent == "" {
		home, _ := os.UserHomeDir()
		agent = filepath.Join(home, ".pi", "agent")
	}
	logs := os.Getenv("PI_PERF_LOG_DIR")
	if logs == "" {
		logs = filepath.Join(agent, "logs")
	}
	return filepath.Join(logs, "profiles")
}
func latestProfile(pid int, instance string) (string, error) {
	return latestProfileMatching(pid, 20000, instance)
}

func latestProfileWithin(pid, maxEntries int) (string, error) {
	return latestProfileMatching(pid, maxEntries, "")
}

func latestProfileMatching(pid, maxEntries int, instance string) (string, error) {
	root := profilerRoot()
	visited := 0
	readDir := func(path string) ([]os.DirEntry, error) {
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		entries, err := f.ReadDir(maxEntries - visited + 1)
		if err != nil && err != io.EOF {
			return nil, err
		}
		if len(entries) > maxEntries-visited {
			return nil, fmt.Errorf("profile discovery exceeds %d entries; name the profile explicitly", maxEntries)
		}
		visited += len(entries)
		return entries, nil
	}
	entries, e := readDir(root)
	if e != nil {
		return "", fmt.Errorf("cannot read saved profiles under %s: %w", root, e)
	}
	type candidate struct {
		path string
		at   time.Time
	}
	files := []candidate{}
	add := func(p string) error {
		if filepath.Base(p) != "cpuprofile.json" && !strings.HasSuffix(p, ".cpuprofile") {
			return nil
		}
		st, e := os.Stat(p)
		if e != nil {
			return e
		}
		if !st.Mode().IsRegular() {
			return nil
		}
		if pid > 0 && pathPID(p) != pid {
			return nil
		}
		files = append(files, candidate{p, st.ModTime()})
		return nil
	}
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		p := filepath.Join(root, entry.Name())
		if !entry.IsDir() {
			if e := add(p); e != nil {
				return "", e
			}
			continue
		}
		children, e := readDir(p)
		if e != nil {
			return "", e
		}
		for _, child := range children {
			if child.IsDir() || child.Type()&os.ModeSymlink != 0 {
				continue
			}
			if e := add(filepath.Join(p, child.Name())); e != nil {
				return "", e
			}
		}
	}
	if len(files) == 0 {
		return "", fmt.Errorf("no saved profile matches PID %d under %s; name an existing recording explicitly", pid, root)
	}
	sort.Slice(files, func(i, j int) bool { return files[i].at.After(files[j].at) })
	if instance != "" {
		matching := []candidate{}
		remaining := int64(artifact.DefaultMaxBytes)
		for _, file := range files {
			if len(matching) > 0 && file.at.Before(matching[0].at) {
				break
			}
			if remaining < 1 {
				return "", fmt.Errorf("capture metadata discovery exceeds its byte budget; name the profile explicitly")
			}
			cap := min(int64(1024*1024), remaining)
			header, err := readEvidence(filepath.Join(filepath.Dir(file.path), "capture.json"), cap)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return "", fmt.Errorf("capture identity for %s: %w", file.path, err)
			}
			remaining -= int64(len(header))
			var capture feedback.Capture
			if err := json.Unmarshal(header, &capture); err != nil {
				return "", fmt.Errorf("capture identity for %s: %w", file.path, err)
			}
			if capture.ProcessInstanceID == instance {
				matching = append(matching, file)
			}
		}
		files = matching
		if len(files) == 0 {
			return "", fmt.Errorf("no saved profile matches this process instance; use an explicit saved PROFILE without --process-instance to deliberately analyze an older or legacy recording")
		}
	}
	if len(files) > 1 && files[0].at.Equal(files[1].at) {
		return "", fmt.Errorf("latest profile is ambiguous (%s and %s); name one explicitly", files[0].path, files[1].path)
	}
	return files[0].path, nil
}

func runOfflineReport(args []string, stdout, stderr io.Writer) int {
	o, e := parseOfflineArgs(args)
	if e != nil {
		if e == errHelp {
			fmt.Fprint(stdout, offlineUsage)
			return ExitOK
		}
		fmt.Fprintf(stderr, "pi-profiler report: %v\n%s", e, offlineUsage)
		return ExitUsage
	}
	fail := func(err error) int { fmt.Fprintf(stderr, "pi-profiler report: %v\n", err); return ExitFailure }
	if o.latest {
		o.path, e = latestProfile(o.pid, o.instance)
		if e != nil {
			return fail(e)
		}
	}
	if o.path != "-" {
		o.path, e = filepath.Abs(o.path)
		if e != nil {
			return fail(e)
		}
	}
	raw, e := readEvidence(o.path, o.max)
	if e != nil {
		return fail(e)
	}
	r, e := feedback.Analyze(raw, o.path, o.top)
	if e != nil {
		return fail(e)
	}
	r.PID = o.pid
	var metadata []byte
	if o.path != "-" {
		metaPath := filepath.Join(filepath.Dir(o.path), "capture.json")
		metadata, e = readEvidence(metaPath, 1024*1024)
		if e != nil && !os.IsNotExist(e) {
			return fail(fmt.Errorf("capture metadata: %w", e))
		}
		if e == nil {
			var capture feedback.Capture
			if e = json.Unmarshal(metadata, &capture); e != nil {
				return fail(fmt.Errorf("invalid capture metadata: %w", e))
			}
			start, startErr := time.Parse(time.RFC3339Nano, capture.RequestedAt)
			end, endErr := time.Parse(time.RFC3339Nano, capture.StoppedAt)
			if capture.RecordVersion != 1 || capture.PID < 1 || capture.WallClockBasis != "request-bounds" || startErr != nil || endErr != nil || end.Before(start) {
				return fail(fmt.Errorf("invalid or unsupported capture metadata; retain the original and use a compatible reporter"))
			}
			if capture.ProcessStartedAt == "" && capture.ProcessStartBasis == "" {
				r.Warnings = append(r.Warnings, "Capture metadata has no process-start timestamp; a numeric PID alone does not establish process identity.")
			} else {
				processStart, startErr := time.Parse(time.RFC3339Nano, capture.ProcessStartedAt)
				if startErr != nil || capture.ProcessStartBasis != "wall-minus-uptime" || processStart.After(start) {
					return fail(fmt.Errorf("invalid or unsupported process-start identity; retain the original capture metadata"))
				}
			}
			if o.pid > 0 && capture.PID > 0 && o.pid != capture.PID {
				return fail(fmt.Errorf("--pid %d disagrees with capture PID %d", o.pid, capture.PID))
			}
			if capture.PID > 0 {
				r.PID = capture.PID
			}
			r.Capture = &capture
		}
		if r.PID == 0 {
			r.PID = pathPID(o.path)
			if r.PID > 0 {
				r.Warnings = append(r.Warnings, "PID is inferred from a legacy directory name, not verified process identity.")
			}
		}
	}
	if o.instance != "" && (r.Capture == nil || r.Capture.ProcessInstanceID != o.instance) {
		return fail(fmt.Errorf("saved capture does not match the requested process instance; choose an older or legacy recording deliberately without --process-instance"))
	}
	if r.Capture == nil {
		r.Warnings = append(r.Warnings, "No capture metadata: exact UTC endpoints and process-start identity are unavailable.")
	}
	var selected []byte
	if o.stalls != "" {
		log, e := readEvidence(o.stalls, o.max)
		if e != nil {
			return fail(e)
		}
		selected, e = r.AddRecorder(log, o.stalls)
		if e != nil {
			return fail(e)
		}
	}
	doc, e := json.MarshalIndent(r, "", "  ")
	if e != nil {
		return fail(e)
	}
	doc = append(doc, '\n')
	if int64(len(doc)) > o.max {
		return fail(fmt.Errorf("report exceeds %d bytes; reduce --top or use a larger bounded --max-bytes", o.max))
	}
	human := []byte(r.Human())
	if int64(len(human)) > o.max {
		return fail(fmt.Errorf("human report exceeds %d bytes; reduce --top", o.max))
	}
	if o.output != "" {
		if e = writeFeedbackBundle(o.output, o.max, map[string][]byte{"report.json": doc, "report.txt": human, "cpuprofile.json": raw, "capture.json": metadata, "perf-stalls.jsonl": selected}); e != nil {
			return fail(e)
		}
	}
	if o.json {
		_, e = stdout.Write(doc)
	} else {
		_, e = stdout.Write(human)
		if e == nil && o.output != "" {
			_, e = fmt.Fprintf(stdout, "Private bundle: %s\n", o.output)
		}
	}
	if e != nil {
		return fail(e)
	}
	return ExitOK
}

// Reserve a new directory exclusively; never chmod or replace someone else's output.
func writeFeedbackBundle(dir string, cap int64, files map[string][]byte) error {
	if !filepath.IsAbs(dir) {
		return fmt.Errorf("bundle output must be an absolute kept directory")
	}
	existing := dir
	for {
		_, e := os.Lstat(existing)
		if e == nil {
			break
		}
		if !os.IsNotExist(e) {
			return e
		}
		next := filepath.Dir(existing)
		if next == existing {
			return fmt.Errorf("cannot resolve output parent")
		}
		existing = next
	}
	real, e := filepath.EvalSymlinks(existing)
	if e != nil {
		return e
	}
	tail, e := filepath.Rel(existing, dir)
	if e != nil {
		return e
	}
	if artifact.UnderTmp(filepath.Join(real, tail)) {
		return fmt.Errorf("bundle output cannot be under /tmp or /var/tmp; choose durable storage")
	}
	for name, data := range files {
		if int64(len(data)) > cap {
			return fmt.Errorf("bundle artifact %s exceeds %d bytes; no bundle written", name, cap)
		}
	}
	if e = os.MkdirAll(filepath.Dir(dir), 0700); e != nil {
		return e
	}
	if e = os.Mkdir(dir, 0700); e != nil {
		return fmt.Errorf("bundle requires a new directory (will not overwrite): %w", e)
	}
	success := false
	defer func() {
		if !success {
			_ = os.RemoveAll(dir)
		}
	}()
	for name, data := range files {
		if data == nil {
			continue
		}
		if e = os.WriteFile(filepath.Join(dir, name), data, 0600); e != nil {
			return e
		}
	}
	success = true
	return nil
}
