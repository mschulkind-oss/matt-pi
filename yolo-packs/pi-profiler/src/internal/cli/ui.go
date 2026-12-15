package cli

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/perf"
	"github.com/mschulkind-oss/pi-profiler/internal/target"
	"github.com/mschulkind-oss/pi-profiler/internal/uistat"
)

// RecentStallWindow is the stretch the report calls "right now": five minutes is long
// enough to hold several stalls at the rate a contended machine produces them, and
// short enough that an hour-old calm cannot average a fresh problem away.
const RecentStallWindow = 5 * time.Minute

// runUI is the responsiveness measurement: a bounded window over /proc, then the perf
// log, then two artifacts. It never discovers, signals or attaches to the inspector, so
// it is the safe mode to run against a live interactive Pi while the owner is using it.
func runUI(ctx context.Context, opts Options, proc target.Process, dir string, stdout, stderr io.Writer) int {
	window := time.Duration(opts.Seconds) * time.Second
	fmt.Fprintf(stdout, "ui: measuring pid %d for %s from /proc only (no signal, no inspector, no pause)\n",
		proc.PID, window)

	measured, err := uistat.Sample(ctx, proc.PID, window, window/4, "")
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: the UI window failed: %v\n", err)
		return ExitFailure
	}

	// The log is read AFTER the window: a stall that ended during it is appended at the
	// end, so reading first would miss the very stall being measured.
	stalls := readStalls(proc.PID, measured, stderr)

	store, err := artifact.New(dir, opts.MaxBytes)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		return ExitFailure
	}
	lines := uistat.Lines(measured, stalls, 8)
	if err := store.WriteLines("ui-report.txt", lines); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing ui-report.txt: %v\n", err)
		return ExitFailure
	}
	if err := store.WriteJSONL("ui-report.jsonl", uistat.Records(measured, stalls)); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing ui-report.jsonl: %v\n", err)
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

// readStalls reduces the perf log to the three stall figures the report needs. A missing
// log is reported as missing, never as zero stalls: "no evidence" and "no stalls" are
// different answers and only one of them is good news.
func readStalls(pid int, measured uistat.Window, stderr io.Writer) uistat.Stalls {
	env := target.Environ("/proc", pid)
	perfDir, enabled := target.PerfLogDir(env)
	if perfDir == "" && !enabled {
		return uistat.Stalls{NotFound: true}
	}
	source, err := perf.Find(perfDir, pid)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: reading the perf log failed: %v\n", err)
		return uistat.Stalls{NotFound: true}
	}
	if source.NotFound {
		return uistat.Stalls{NotFound: true}
	}
	out := uistat.Stalls{LogPath: source.Path}
	summary := perf.Summarize(source.Events)
	out.LogCount = len(summary.Stalls)
	out.LogMsSum = summary.StallMsSum
	out.LogMsMax = summary.StallMsMax
	if span := logSpan(source.Events); span > 0 {
		out.LogSpan = span
	}
	offset, ok := perf.MonoOffset(source.Events)
	if !ok {
		// Without an anchor the log's clock cannot be placed on the wall clock, so no
		// stall can be attributed to this window. The session figures still stand.
		return out
	}
	inside := perf.StallsBetween(source.Events, measured.Start, measured.End, offset)
	out.WindowCount = len(inside)
	for _, event := range inside {
		gap := perf.StallMs(event)
		out.WindowMsSum += gap
		if gap > out.WindowMsMax {
			out.WindowMsMax = gap
		}
	}
	recent := perf.StallsSince(source.Events, measured.End, RecentStallWindow, offset)
	out.RecentCount = len(recent)
	for _, event := range recent {
		out.RecentMsSum += perf.StallMs(event)
	}
	out.RecentSpan = RecentStallWindow
	return out
}

// logSpan is the wall-clock stretch the log covers, from its first stamped event to its
// last.
func logSpan(events []perf.Event) time.Duration {
	var first, last time.Time
	for _, event := range events {
		if event.Time == "" {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, event.Time)
		if err != nil {
			continue
		}
		if first.IsZero() || at.Before(first) {
			first = at
		}
		if last.IsZero() || at.After(last) {
			last = at
		}
	}
	if first.IsZero() || !last.After(first) {
		return 0
	}
	return last.Sub(first)
}
