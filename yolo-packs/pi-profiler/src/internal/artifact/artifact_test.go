package artifact

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestResolveDirRefusesTmpAndRelativePaths(t *testing.T) {
	now := time.Date(2026, 10, 17, 12, 0, 0, 0, time.UTC)
	for _, bad := range []string{"/tmp/pi-profiler", "/tmp", "/var/tmp/x", "relative/dir"} {
		if _, err := ResolveDir(bad, "/kept", now, 1); err == nil {
			t.Errorf("ResolveDir(%q) must be refused", bad)
		}
	}
	got, err := ResolveDir("/kept/runs", "/ignored", now, 42)
	if err != nil || got != "/kept/runs" {
		t.Fatalf("explicit kept dir = (%q, %v)", got, err)
	}
	got, err = ResolveDir("", "/durable", now, 42)
	if err != nil {
		t.Fatal(err)
	}
	if want := "/durable/pi-profiler/20261017T120000Z-42"; got != want {
		t.Fatalf("default dir = %q, want %q", got, want)
	}
	if _, err := ResolveDir("", "", now, 42); err == nil {
		t.Fatal("an unset durable store with no -o must be refused, not defaulted into cwd")
	}
}

func TestWriteJSONOmitsRatherThanCutAnUnparseableDocument(t *testing.T) {
	store, err := New(t.TempDir(), 256)
	if err != nil {
		t.Fatal(err)
	}
	value := map[string]any{"nodes": strings.Repeat("x", 1024)}
	if err := store.WriteJSON("big.json", value); err != nil {
		t.Fatal(err)
	}
	if len(store.Files()) != 0 {
		t.Fatalf("an over-cap JSON artifact must not be written, got %v", store.Files())
	}
	notes := store.Truncations()
	if len(notes) != 1 || notes[0].Written != 0 || !strings.Contains(notes[0].String(), "omitted") {
		t.Fatalf("truncation = %+v, want a named omission", notes)
	}
	if !strings.Contains(notes[0].String(), "big.json") {
		t.Fatalf("the note must name the artifact: %s", notes[0])
	}

	if err := store.WriteJSON("small.json", map[string]any{"ok": true}); err != nil {
		t.Fatal(err)
	}
	if len(store.Files()) != 1 {
		t.Fatalf("a within-cap artifact must be written, got %v", store.Files())
	}
}

// A comparison artifact is diffed, so it must be one field per line: a compact
// document puts the whole file on line 2 and a diff between two runs replaces all of
// it. The profile keeps the compact form because nothing line-diffs it.
func TestWriteIndentedJSONIsOneFieldPerLineAndStillParses(t *testing.T) {
	dir := t.TempDir()
	store, err := New(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	value := map[string]any{"samples": 176, "hotspots": []any{"a", "b"}}
	if err := store.WriteIndentedJSON("summary.json", value); err != nil {
		t.Fatal(err)
	}
	if err := store.WriteJSON("cpuprofile.json", value); err != nil {
		t.Fatal(err)
	}
	indented, err := os.ReadFile(filepath.Join(dir, "summary.json"))
	if err != nil {
		t.Fatal(err)
	}
	compact, err := os.ReadFile(filepath.Join(dir, "cpuprofile.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(indented), "\n  \"samples\": 176") {
		t.Fatalf("the comparison artifact is not indented: %s", indented)
	}
	// The store ends every artifact with a newline; compact means exactly that one.
	if strings.Count(string(compact), "\n") != 1 {
		t.Fatalf("the profile artifact must stay on one line: %s", compact)
	}
	for name, body := range map[string][]byte{"summary.json": indented, "cpuprofile.json": compact} {
		var decoded map[string]any
		if err := json.Unmarshal(body, &decoded); err != nil {
			t.Fatalf("%s does not parse: %v", name, err)
		}
		if decoded["samples"] != float64(176) {
			t.Fatalf("%s lost the sample count: %s", name, body)
		}
	}
}

func TestWriteJSONLStaysParseableAndNamesWhatItDropped(t *testing.T) {
	store, err := New(t.TempDir(), 220)
	if err != nil {
		t.Fatal(err)
	}
	records := make([]any, 0, 20)
	for i := 0; i < 20; i++ {
		records = append(records, map[string]any{"kind": "hotspot", "rank": i, "function": "f"})
	}
	if err := store.WriteJSONL("report.jsonl", records); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(store.Dir, "report.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var last map[string]any
	lines := 0
	for _, line := range strings.Split(strings.TrimRight(string(data), "\n"), "\n") {
		var record map[string]any
		if err := json.Unmarshal([]byte(line), &record); err != nil {
			t.Fatalf("line %d is not JSON: %v (%q)", lines, err, line)
		}
		last = record
		lines++
	}
	if lines >= len(records) {
		t.Fatalf("expected the sidecar to be capped below %d records, got %d", len(records), lines)
	}
	if last["kind"] != "truncation" {
		t.Fatalf("the final line must be the truncation record, got %v", last)
	}
	if notes := store.Truncations(); len(notes) != 1 || !strings.Contains(notes[0].String(), "of 20 records") {
		t.Fatalf("truncation = %+v, want the written/total counts", notes)
	}
}

func TestWriteLinesCutsAtALineBoundaryAndSaysWhere(t *testing.T) {
	store, err := New(t.TempDir(), 64)
	if err != nil {
		t.Fatal(err)
	}
	lines := []string{}
	for i := 0; i < 30; i++ {
		lines = append(lines, "a report line that is comfortably long")
	}
	if err := store.WriteLines("report.txt", lines); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(store.Dir, "report.txt"))
	if err != nil {
		t.Fatal(err)
	}
	body := string(data)
	if !strings.Contains(body, "truncation: report.txt") {
		t.Fatalf("the text artifact must name its own truncation:\n%s", body)
	}
	for _, line := range strings.Split(strings.TrimRight(body, "\n"), "\n") {
		if !strings.Contains(line, "a report line") && !strings.HasPrefix(line, "truncation:") {
			t.Fatalf("the cut left a partial line: %q", line)
		}
	}
}

func TestHumanBytes(t *testing.T) {
	cases := map[int64]string{12: "12 B", 2048: "2.0 KiB", 16 << 20: "16.0 MiB"}
	for value, want := range cases {
		if got := HumanBytes(value); got != want {
			t.Errorf("HumanBytes(%d) = %q, want %q", value, got, want)
		}
	}
}
