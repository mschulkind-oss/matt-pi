package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRotatingLogFileBoundsDiskUsage(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "logs", "native-tui.jsonl")

	rl, err := openRotatingLog(logPath, 100)
	if err != nil {
		t.Fatalf("openRotatingLog: %v", err)
	}
	defer func() { _ = rl.Close() }()

	// Write 10 lines of 40 bytes each (400 bytes total) with 100-byte cap.
	line := []byte(strings.Repeat("x", 39) + "\n")
	for i := 0; i < 10; i++ {
		if err := rl.WriteLine(line); err != nil {
			t.Fatalf("WriteLine %d: %v", i, err)
		}
	}
	_ = rl.Close()

	stCur, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat current log: %v", err)
	}
	stBak, err := os.Stat(logPath + ".1")
	if err != nil {
		t.Fatalf("stat rotated backup log: %v", err)
	}
	if stCur.Size() > 100 || stBak.Size() > 100 {
		t.Fatalf("expected current (%d) and backup (%d) to each be <= 100 bytes", stCur.Size(), stBak.Size())
	}
}

func TestResolveDefaultLogConfig(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", dir)
	_ = os.Unsetenv("PI_NATIVE_TUI_LOG")
	_ = os.Unsetenv("PI_NATIVE_TUI_PERF_LOG")
	_ = os.Unsetenv("PI_NATIVE_TUI_PERF_VERBOSE")

	dbg, perf, slowOnly := resolveDefaultLogConfig()
	if dbg != filepath.Join(dir, "logs", "native-tui.jsonl") {
		t.Fatalf("unexpected default debug path: %q", dbg)
	}
	if perf != filepath.Join(dir, "logs", "native-tui-perf.jsonl") {
		t.Fatalf("unexpected default perf path: %q", perf)
	}
	if !slowOnly {
		t.Fatalf("expected default perfSlowOnly=true when PI_NATIVE_TUI_PERF_LOG is unset")
	}

	// Explicit disable via "off".
	t.Setenv("PI_NATIVE_TUI_LOG", "off")
	t.Setenv("PI_NATIVE_TUI_PERF_LOG", "0")
	dbg, perf, _ = resolveDefaultLogConfig()
	if dbg != "" || perf != "" {
		t.Fatalf("expected logs disabled, got dbg=%q perf=%q", dbg, perf)
	}
}
