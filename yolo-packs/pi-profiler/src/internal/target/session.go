package target

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DefaultLogReadCap bounds how much of one perf log is read while looking for a
// session id. The pi core caps its log by age, not size, so this is the reader's own
// bound; a log larger than this is still searched, just not to its end.
const DefaultLogReadCap int64 = 8 << 20

// SessionPIDs names the pids whose perf log records a session id.
//
// The perf log already carries both fields per line (`pid`, `session`), so the
// session-file question is answered by evidence the target wrote about itself rather
// than by scanning file descriptors. The newest logs are read first, and the search
// reads every log that could name the session, so a stale log cannot hide the live one.
func SessionPIDs(dir, sessionID string, readCap int64) ([]int, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if entry.Type().IsRegular() && strings.HasPrefix(name, "perf-") && strings.HasSuffix(name, ".jsonl") {
			names = append(names, name)
		}
	}
	// `perf-<ISO stamp>-<pid>.jsonl` sorts by time lexically, so the newest is last.
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	seen := map[int]bool{}
	for _, name := range names {
		data, err := readCapped(filepath.Join(dir, name), readCap)
		if err != nil {
			continue
		}
		for _, pid := range SessionPIDsInLog(sessionID, data) {
			seen[pid] = true
		}
	}
	return sortedKeys(seen), nil
}

// SessionPIDsInLog returns the distinct pids a perf-log body records for one session
// id. A line that is not a JSON object, or carries no matching session, is skipped:
// the log is append-only and a torn tail is normal.
func SessionPIDsInLog(sessionID string, data []byte) []int {
	if sessionID == "" {
		return nil
	}
	seen := map[int]bool{}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || !strings.Contains(line, `"session"`) {
			continue
		}
		var record struct {
			PID     int    `json:"pid"`
			Session string `json:"session"`
		}
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			continue
		}
		if record.Session == sessionID && record.PID > 0 {
			seen[record.PID] = true
		}
	}
	return sortedKeys(seen)
}

func readCapped(path string, limit int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	buf := make([]byte, 0, 64<<10)
	chunk := make([]byte, 64<<10)
	for int64(len(buf)) < limit {
		want := int64(len(chunk))
		if remaining := limit - int64(len(buf)); remaining < want {
			want = remaining
		}
		n, err := file.Read(chunk[:want])
		if n > 0 {
			buf = append(buf, chunk[:n]...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
		if n == 0 {
			break
		}
	}
	return buf, nil
}

func sortedKeys(set map[int]bool) []int {
	out := make([]int, 0, len(set))
	for value := range set {
		out = append(out, value)
	}
	sort.Ints(out)
	return out
}
