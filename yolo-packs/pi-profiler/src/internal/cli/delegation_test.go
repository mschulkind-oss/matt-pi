package cli

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The portable collector (tools/pi-profile-live.mjs) must not be a second
// implementation of the command this package owns. Its --pid/--seconds invocation has
// to reach this binary instead of opening its own attach, and the two flags that keep
// it on its own path are --endpoint and --enable-inspector.
//
// The assertion lives in this package rather than in the collector's own suite because
// this package is the one claiming to be the single supported command: a change that
// made the collector attach again would falsify that claim with nothing failing.
func TestThePortableCollectorDelegatesAndOnlyOnItsOwnPath(t *testing.T) {
	collector, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "..", "tools", "pi-profile-live.mjs"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(collector); err != nil {
		t.Skipf("the portable collector is not beside this module: %v", err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed, so the collector cannot be run")
	}
	// This test's own pid is a Go binary: not a node/pi process, so a run that really
	// reaches the supported command ends in its named refusal, and a run that does not
	// delegate ends in the collector's own error. Neither touches a live target.
	self := strconv.Itoa(os.Getpid())
	run := func(args ...string) (string, int) {
		t.Helper()
		cmd := exec.Command(node, append([]string{collector}, args...)...)
		var stderr strings.Builder
		cmd.Stdout = io.Discard
		cmd.Stderr = &stderr
		err := cmd.Run()
		code := 0
		if exit, ok := err.(*exec.ExitError); ok {
			code = exit.ExitCode()
		} else if err != nil {
			t.Fatalf("running the collector: %v", err)
		}
		return stderr.String(), code
	}

	delegated, code := run("--pid", self, "--seconds", "1")
	if !strings.Contains(delegated, "delegating this run to it") {
		t.Fatalf("a pid-only run did not delegate: exit %d, stderr %q", code, delegated)
	}
	if strings.Contains(delegated, "Capture failed") {
		t.Fatalf("the collector opened its own attach instead of delegating: %q", delegated)
	}
	// The status is the supported command's (a refusal, 3) or its launcher's when the
	// binary has not been built (127). Either way it is not the collector's own 1.
	if code == 0 || code == 1 {
		t.Fatalf("delegated run exited %d, want the supported command's status", code)
	}

	portable, code := run("--pid", self, "--seconds", "1", "--endpoint", "http://127.0.0.1:1")
	if strings.Contains(portable, "delegating this run to it") {
		t.Fatalf("a named endpoint must stay on the collector's own path: %q", portable)
	}
	if code != 1 || !strings.Contains(portable, "Capture failed") {
		t.Fatalf("portable run = exit %d, stderr %q; want its own failure", code, portable)
	}
}
