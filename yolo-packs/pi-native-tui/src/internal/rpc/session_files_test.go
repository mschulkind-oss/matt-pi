package rpc

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testSessionHeader = `{"type":"session","id":"sess-1","timestamp":"2026-12-20T10:00:00Z","cwd":"/work/one"}`
const testSessionMessage = `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-20T10:00:01Z","message":{"role":"user","content":"hello"}}`

func writeTestSession(t *testing.T, path string, lines ...string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	body := strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestRenameSessionAppendsSessionInfoChainedToLastEntry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	writeTestSession(t, path, testSessionHeader, testSessionMessage)

	if err := RenameSession(path, "  Fresh\nname  "); err != nil {
		t.Fatalf("RenameSession: %v", err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 3 {
		t.Fatalf("want 3 lines after rename, got %d: %q", len(lines), data)
	}
	var entry struct {
		Type     string  `json:"type"`
		ID       string  `json:"id"`
		ParentID *string `json:"parentId"`
		Name     string  `json:"name"`
	}
	if err := json.Unmarshal([]byte(lines[2]), &entry); err != nil {
		t.Fatalf("appended line is not JSON: %v", err)
	}
	if entry.Type != "session_info" || entry.Name != "Fresh name" {
		t.Fatalf("appended entry = %+v, want session_info named %q", entry, "Fresh name")
	}
	if entry.ParentID == nil || *entry.ParentID != "m1" {
		t.Fatalf("parentId = %v, want m1 (last non-header entry)", entry.ParentID)
	}
	if len(entry.ID) != 8 {
		t.Fatalf("id = %q, want 8 hex chars", entry.ID)
	}

	info, ok := parseSessionFileSummary(path)
	if !ok || info.Name != "Fresh name" {
		t.Fatalf("parse after rename: ok=%v name=%q", ok, info.Name)
	}
}

func TestRenameSessionRejectsEmptyNameAndLeavesFileAlone(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	writeTestSession(t, path, testSessionHeader, testSessionMessage)
	before, _ := os.ReadFile(path)

	if err := RenameSession(path, " \r\n "); err == nil {
		t.Fatal("blank name must be rejected")
	}
	after, _ := os.ReadFile(path)
	if string(before) != string(after) {
		t.Fatal("rejected rename must not touch the file")
	}
}

func TestRenameSessionSeparatesFromMissingTrailingNewline(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(path, []byte(testSessionHeader+"\n"+testSessionMessage), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := RenameSession(path, "Named"); err != nil {
		t.Fatalf("RenameSession: %v", err)
	}
	info, ok := parseSessionFileSummary(path)
	if !ok || info.Name != "Named" {
		t.Fatalf("name after rename = %q (ok=%v), want Named", info.Name, ok)
	}
}

func TestDeleteSessionRemovesOnlySessionFiles(t *testing.T) {
	dir := t.TempDir()
	sess := filepath.Join(dir, "keep-me-not.jsonl")
	writeTestSession(t, sess, testSessionHeader, testSessionMessage)
	sidecar := filepath.Join(dir, "s.jsonl.recap-usage.jsonl")
	if err := os.WriteFile(sidecar, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := DeleteSession(sidecar); err == nil {
		t.Fatal("sidecar must be refused")
	}
	if err := DeleteSession(dir); err == nil {
		t.Fatal("directory must be refused")
	}
	if _, err := os.Stat(sidecar); err != nil {
		t.Fatalf("refused sidecar was removed: %v", err)
	}
	if err := DeleteSession(sess); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if _, err := os.Stat(sess); !os.IsNotExist(err) {
		t.Fatalf("session still exists after delete: %v", err)
	}
}

func TestListAllSessionsSpansFoldersWithCwd(t *testing.T) {
	agentDir := t.TempDir()
	if sessions, err := ListAllSessions(agentDir); err != nil || sessions != nil {
		t.Fatalf("missing sessions root = %v, %v; want nil, nil", sessions, err)
	}

	root := filepath.Join(agentDir, "sessions")
	writeTestSession(t, filepath.Join(root, "--one--", "a.jsonl"), testSessionHeader, testSessionMessage)
	otherHeader := `{"type":"session","id":"sess-2","timestamp":"2026-12-21T10:00:00Z","cwd":"/work/two"}`
	writeTestSession(t, filepath.Join(root, "--two--", "b.jsonl"), otherHeader, testSessionMessage)
	writeTestSession(t, filepath.Join(root, "--one--", "a.jsonl.side.jsonl"), testSessionHeader, testSessionMessage)

	// A symlinked folder must be discovered like a real one.
	real := filepath.Join(agentDir, "elsewhere")
	writeTestSession(t, filepath.Join(real, "c.jsonl"), `{"type":"session","id":"sess-3","timestamp":"2026-12-22T10:00:00Z","cwd":"/work/three"}`, testSessionMessage)
	if err := os.Symlink(real, filepath.Join(root, "--linked--")); err != nil {
		t.Fatal(err)
	}

	sessions, err := ListAllSessions(agentDir)
	if err != nil {
		t.Fatalf("ListAllSessions: %v", err)
	}
	if len(sessions) != 3 {
		t.Fatalf("got %d sessions, want 3 (sidecar excluded): %+v", len(sessions), sessions)
	}
	wantCwd := map[string]bool{"/work/one": true, "/work/two": true, "/work/three": true}
	for _, s := range sessions {
		if !wantCwd[s.Cwd] {
			t.Fatalf("session %s has cwd %q", s.ID, s.Cwd)
		}
	}
}

func TestParseSessionFileSummaryTailStartsAtPrefixEnd(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sess.jsonl")

	header := `{"type":"session","id":"sess-tail","timestamp":"2026-12-21T10:00:00Z","cwd":"/work/one"}` + "\n"
	userMsg := `{"type":"message","message":{"role":"user","content":"initial prompt"}}` + "\n"
	// Pad to > 256 KiB so prefix ends at the newline before the final tail line,
	// and total file size is < 512 KiB so tailStart == len(prefix).
	padText := strings.Repeat("a", 1024)
	padLine := `{"type":"message","message":{"role":"assistant","content":"` + padText + `"}}` + "\n"

	var b strings.Builder
	b.WriteString(header)
	b.WriteString(userMsg)
	for b.Len() <= sessionPrefixScanBytes {
		b.WriteString(padLine)
	}
	// First line of tail (starts right at len(prefix)).
	b.WriteString(`{"type":"session_info","name":"Tail Renamed Session"}` + "\n")

	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		t.Fatalf("write session: %v", err)
	}

	info, ok := parseSessionFileSummary(path)
	if !ok {
		t.Fatal("expected parseSessionFileSummary to return ok=true")
	}
	if info.Name != "Tail Renamed Session" {
		t.Fatalf("expected first line of tail to be parsed (Name=%q), got %q", "Tail Renamed Session", info.Name)
	}
}
