// Command pi-profiler profiles a running Pi agent from inside a jail.
//
// The MVP this binary carries is the capture core the requirement names: target
// resolution, a consent gate, a bounded CDP CPU sample, the repo's existing perf
// spans, and a ranked report with a JSONL sidecar. What it deliberately does not
// carry is named in yolo-packs/pi-profiler/src/README.md, with the OQ it belongs to.
package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"github.com/mschulkind-oss/pi-profiler/internal/cli"
)

func run() int {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return cli.Run(ctx, os.Args[1:], os.Stdout, os.Stderr)
}

func main() { os.Exit(run()) }
