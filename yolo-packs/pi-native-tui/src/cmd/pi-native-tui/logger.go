package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const (
	// defaultLogMaxBytes caps each log file at 2 MiB (with 1 rotated .1 backup = 4 MiB max).
	defaultLogMaxBytes = 2 * 1024 * 1024
	// defaultSlowFrameMs is the threshold for logging frames in non-verbose perf mode.
	defaultSlowFrameMs = 16.0
)

// rotatingLogFile appends lines to path and rotates path -> path+".1" once the
// file exceeds maxBytes, bounding disk usage to ~2 * maxBytes.
type rotatingLogFile struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	f        *os.File
	size     int64
}

func openRotatingLog(path string, maxBytes int64) (*rotatingLogFile, error) {
	if maxBytes <= 0 {
		maxBytes = defaultLogMaxBytes
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	var size int64
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	return &rotatingLogFile{
		path:     path,
		maxBytes: maxBytes,
		f:        f,
		size:     size,
	}, nil
}

func (r *rotatingLogFile) WriteLine(line []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.f == nil {
		return nil
	}
	if r.size+int64(len(line)) > r.maxBytes && r.size > 0 {
		if err := r.rotateLocked(); err != nil {
			return err
		}
	}
	n, err := r.f.Write(line)
	r.size += int64(n)
	return err
}

func (r *rotatingLogFile) rotateLocked() error {
	_ = r.f.Close()
	r.f = nil
	backup := r.path + ".1"
	_ = os.Remove(backup)
	_ = os.Rename(r.path, backup)
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	r.f = f
	r.size = 0
	return nil
}

func (r *rotatingLogFile) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.f == nil {
		return nil
	}
	err := r.f.Close()
	r.f = nil
	return err
}

func isLogDisabled(val string) bool {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "0", "off", "false", "none":
		return true
	default:
		return false
	}
}

func isTruthyEnv(val string) bool {
	switch strings.ToLower(strings.TrimSpace(val)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func defaultLogDir() string {
	if agentDir := os.Getenv("PI_CODING_AGENT_DIR"); agentDir != "" {
		return filepath.Join(agentDir, "logs")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".pi", "agent", "logs")
	}
	return ""
}

// resolveDefaultLogConfig returns (debugLogPath, perfLogPath, perfSlowOnly)
// from environment variables, enabling bounded default logging under
// ~/.pi/agent/logs/ unless explicitly disabled with 0/off/false/none.
func resolveDefaultLogConfig() (debugPath, perfPath string, perfSlowOnly bool) {
	logDir := defaultLogDir()

	if raw, ok := os.LookupEnv("PI_NATIVE_TUI_LOG"); ok {
		if !isLogDisabled(raw) {
			debugPath = strings.TrimSpace(raw)
		}
	} else if logDir != "" {
		debugPath = filepath.Join(logDir, "native-tui.jsonl")
	}

	if raw, ok := os.LookupEnv("PI_NATIVE_TUI_PERF_LOG"); ok {
		if !isLogDisabled(raw) {
			perfPath = strings.TrimSpace(raw)
			// Explicit perf log path logs every frame unless PI_NATIVE_TUI_PERF_VERBOSE=0.
			if v, hasV := os.LookupEnv("PI_NATIVE_TUI_PERF_VERBOSE"); hasV {
				perfSlowOnly = !isTruthyEnv(v)
			}
		}
	} else if logDir != "" {
		perfPath = filepath.Join(logDir, "native-tui-perf.jsonl")
		perfSlowOnly = !isTruthyEnv(os.Getenv("PI_NATIVE_TUI_PERF_VERBOSE"))
	}

	return debugPath, perfPath, perfSlowOnly
}
