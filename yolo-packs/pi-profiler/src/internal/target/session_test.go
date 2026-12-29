package target

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSessionPIDsInLogIgnoresNonMatchingAndTornLines(t *testing.T) {
	const session = "01a147d4-e9ba-7465-a5b9-9b44142ee4e6"
	body := `{"event":"process_start","pid":100,"session":null}` + "\n" +
		`{"event":"mode_selected","pid":100,"session":null}` + "\n" +
		`{"event":"wc_agent_end","pid":100,"session":"` + session + `","durMs":12}` + "\n" +
		`{"event":"wc_agent_end","pid":100,"session":"` + session + `"` + "\n" +
		`{"event":"wc_agent_end","pid":101,"session":"` + session + `"}` + "\n" +
		`not json at all` + "\n"
	got := SessionPIDsInLog(session, []byte(body))
	if len(got) != 2 || got[0] != 100 || got[1] != 101 {
		t.Fatalf("SessionPIDsInLog = %v, want [100 101] (the torn line and the junk line are skipped)", got)
	}
	if pids := SessionPIDsInLog("", []byte(body)); pids != nil {
		t.Fatalf("an empty session id must match nothing, got %v", pids)
	}
}

func TestSessionPIDsReadsTheNewestLogsFirst(t *testing.T) {
	const session = "01a147d4-e9ba-7465-a5b9-9b44142ee4e6"
	dir := t.TempDir()
	// Two logs name the same session: a stale one and the live one. Both are evidence,
	// and the resolver's job is to refuse ambiguity rather than pick by mtime.
	if err := os.WriteFile(filepath.Join(dir, "perf-2026-10-17T08-00-00-000Z-100.jsonl"),
		[]byte(`{"event":"wc_agent_end","pid":100,"session":"`+session+`"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "perf-2026-10-17T09-00-00-000Z-200.jsonl"),
		[]byte(`{"event":"wc_agent_end","pid":200,"session":"`+session+`"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("ignored\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pids, err := SessionPIDs(dir, session, DefaultLogReadCap)
	if err != nil {
		t.Fatal(err)
	}
	if len(pids) != 2 || pids[0] != 100 || pids[1] != 200 {
		t.Fatalf("SessionPIDs = %v, want [100 200]", pids)
	}
}

func TestTargetReadCappedPropagatesNonEOFError(t *testing.T) {
	if _, err := readCapped(t.TempDir(), 1024); err == nil {
		t.Fatal("expected readCapped on a directory to return an error, got nil")
	}
}
