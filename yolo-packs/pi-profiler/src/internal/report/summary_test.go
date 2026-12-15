package report

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/profile"
)

// update rewrites the golden summary from the fixture: `go test ./internal/report
// -run Golden -update`. The golden is the assertion that the artifact's shape is
// stable, so it is regenerated deliberately and never to make a red go green.
var update = flag.Bool("update", false, "rewrite testdata/fixture.summary.json from the fixture")

// fixtureSummaryInput is the fixture profile with every nondeterministic field pinned,
// so the golden comparison is about the summary's shape and never about the clock.
func fixtureSummaryInput(t *testing.T) Input {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "fixture.cpuprofile"))
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := profile.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return Input{
		Target:    TargetInfo{PID: 4242, Cmdline: "pi", Kind: "pi", Session: "fixture-session"},
		Inspector: &InspectorInfo{Port: 9333, AlreadyOpen: true, IntervalUS: 10000, WindowSec: 15},
		Profile:   parsed,
		Now:       time.Date(2026, 11, 13, 6, 0, 0, 0, time.UTC),
	}
}

func TestSummaryNamesTheTopFifteenWithBothShares(t *testing.T) {
	summary := BuildSummary(fixtureSummaryInput(t))
	if !summary.Captured {
		t.Fatal("a captured profile must be marked captured")
	}
	if summary.Samples != 176 {
		t.Fatalf("samples = %d, want the fixture's 176", summary.Samples)
	}
	if summary.Denominator != "time_deltas" || summary.TotalMs != 176 {
		t.Fatalf("denominator/total = %q/%v, want time_deltas/176", summary.Denominator, summary.TotalMs)
	}
	// The fixture's call tree names twenty frames (the root included); the summary
	// names the top fifteen and says how many there were, so a reader can tell a
	// truncated list from a complete one.
	if summary.HotspotCount != 20 {
		t.Fatalf("hotspot_count = %d, want 20", summary.HotspotCount)
	}
	if len(summary.Hotspots) != SummaryTopFrames {
		t.Fatalf("hotspots = %d, want %d", len(summary.Hotspots), SummaryTopFrames)
	}
	for index, hotspot := range summary.Hotspots {
		if hotspot.Rank != index+1 {
			t.Fatalf("hotspot %d has rank %d", index, hotspot.Rank)
		}
		if hotspot.SelfPercent < 0 || hotspot.InclusivePercent < hotspot.SelfPercent {
			t.Fatalf("hotspot %+v: self and inclusive shares are not ordered", hotspot)
		}
	}
	// The first sample-heavy frame leads, and its inclusive share covers its child.
	top := summary.Hotspots[0]
	if top.Function != "frame02" {
		t.Fatalf("rank 1 = %q, want frame02", top.Function)
	}
	if top.SelfPercent <= 0 || top.InclusivePercent <= top.SelfPercent {
		t.Fatalf("frame02 = %+v, want inclusive above self because it calls serialize", top)
	}
	// A share is a two-decimal percentage, which is what makes two runs diff.
	if top.SelfPercent != 10.23 {
		t.Fatalf("frame02 self percent = %v, want 10.23", top.SelfPercent)
	}
}

func TestSummaryIsByteStableAcrossTwoRenders(t *testing.T) {
	// The whole point of the artifact: two renders of one capture are identical bytes,
	// so a diff between two captures names only what actually moved.
	first, err := json.MarshalIndent(BuildSummary(fixtureSummaryInput(t)), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	second, err := json.MarshalIndent(BuildSummary(fixtureSummaryInput(t)), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if string(first) != string(second) {
		t.Fatal("two renders of one capture differ; the summary is not diff-mechanical")
	}
}

func TestSummaryMatchesTheGolden(t *testing.T) {
	got, err := json.MarshalIndent(BuildSummary(fixtureSummaryInput(t)), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("testdata", "fixture.summary.json")
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (regenerate with -update)", err)
	}
	if string(got) != string(want) {
		t.Fatalf("summary shape changed.\ngot:\n%s\nwant:\n%s\nIf the change is intended, "+
			"regenerate with: go test ./internal/report -run Golden -update", got, want)
	}
}

func TestSummaryOfASpansOnlyRunIsPresentAndEmpty(t *testing.T) {
	in := Input{
		Target: TargetInfo{PID: 7, Cmdline: "pi", Kind: "pi"},
		Now:    time.Date(2026, 11, 13, 6, 0, 0, 0, time.UTC),
	}
	summary := BuildSummary(in)
	if summary.Captured {
		t.Fatal("a run with no profile must not claim a capture")
	}
	if summary.Samples != 0 || summary.HotspotCount != 0 || len(summary.Hotspots) != 0 {
		t.Fatalf("spans-only summary = %+v, want no samples and no hotspots", summary)
	}
	if summary.Denominator != "none" {
		t.Fatalf("denominator = %q, want none", summary.Denominator)
	}
	// The artifact must still marshal as one object with an empty list, not a null.
	body, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	if !json.Valid(body) || string(body) == "" {
		t.Fatalf("spans-only summary does not marshal: %s", body)
	}
	var decoded map[string]any
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatal(err)
	}
	if _, ok := decoded["hotspots"].([]any); !ok {
		t.Fatalf("hotspots is not a JSON list: %s", body)
	}
}
