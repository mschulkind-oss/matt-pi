package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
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

// TestPerfWriterKeepsTerminalFile checks that timing frame writes does not hide the terminal:
// Bubble Tea listens for resizes only when its output has a file descriptor.
func TestPerfWriterKeepsTerminalFile(t *testing.T) {
	f, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	app := NewApp(AppConfig{AgentDir: t.TempDir()})
	w := newPerfWriter(app, f)
	tty, ok := w.(terminalFile)
	if !ok || tty.Fd() != f.Fd() {
		t.Fatalf("%T does not expose the file it wraps", w)
	}
	app.lastViewDur = time.Second
	if _, err := w.Write([]byte("frame")); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(f.Name()); string(raw) != "frame" || app.lastViewDur != 0 {
		t.Fatalf("wrote %q, lastViewDur %v; want the frame written and timed", raw, app.lastViewDur)
	}
	if _, ok := newPerfWriter(app, io.Discard).(terminalFile); ok {
		t.Fatal("a plain writer must not claim to be a file")
	}
}
