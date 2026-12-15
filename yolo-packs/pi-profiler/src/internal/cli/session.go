package cli

import (
	"fmt"
	"io"
	"os"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/session"
)

// runSessionLog is the transcript half of the UI question: it reads one session file and
// reports what a frame cost and what the file is made of. It names no process, so it
// cannot signal, attach to, or perturb a running session — which is the point: the
// interesting sessions are the ones the owner is using.
func runSessionLog(opts Options, stdout, stderr io.Writer) int {
	stats, err := session.Read(opts.SessionLog)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: reading %s: %v\n", opts.SessionLog, err)
		return ExitFailure
	}
	fmt.Fprintf(stdout, "transcript: %s\n\n", stats.Path)

	lines := session.Lines(stats, 8)
	dir, err := artifact.ResolveDir(opts.Output, os.Getenv(artifact.DurableEnv), time.Now(), 0)
	if err != nil {
		// The report is still worth printing: a refused artifact directory must not hide
		// the numbers that were already read.
		fmt.Fprintf(stderr, "pi-profiler: not writing artifacts: %v\n", err)
		for _, line := range lines {
			fmt.Fprintln(stdout, line)
		}
		return ExitUsage
	}
	store, err := artifact.New(dir, opts.MaxBytes)
	if err != nil {
		fmt.Fprintf(stderr, "pi-profiler: %v\n", err)
		return ExitFailure
	}
	if err := store.WriteLines("session-report.txt", lines); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing session-report.txt: %v\n", err)
		return ExitFailure
	}
	if err := store.WriteJSONL("session-report.jsonl", session.Records(stats)); err != nil {
		fmt.Fprintf(stderr, "pi-profiler: writing session-report.jsonl: %v\n", err)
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
