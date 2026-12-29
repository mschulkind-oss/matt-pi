package profile

import (
	"strings"
	"testing"
)

// tree builds a profile whose call tree is `root -> a -> b`, so self and inclusive
// time can be checked against a denominator that is known by hand.
const tree = `{
  "startTime": 0, "endTime": 5000,
  "nodes": [
    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1, "columnNumber": -1},
     "children": [2], "hitCount": 0},
    {"id": 2, "callFrame": {"functionName": "outer", "url": "file:///app/dist/main.js", "lineNumber": 10},
     "children": [3], "hitCount": 0},
    {"id": 3, "callFrame": {"functionName": "inner", "url": "file:///app/dist/main.js", "lineNumber": 42},
     "children": [], "hitCount": 0}
  ],
  "samples": [2, 3, 3, 3, 2],
  "timeDeltas": [1000, 1000, 1000, 1000, 1000]
}`

func TestParseUsesTheSummedSampleIntervalsAsTheDenominator(t *testing.T) {
	parsed, err := Parse([]byte(tree))
	if err != nil {
		t.Fatal(err)
	}
	if !parsed.UsedDeltas || parsed.TotalMicros != 5000 {
		t.Fatalf("denominator = (%v, %d), want the 5000 µs of timeDeltas", parsed.UsedDeltas, parsed.TotalMicros)
	}
	stats := parsed.FrameStats()
	byName := map[string]FrameStat{}
	for _, stat := range stats {
		byName[stat.Frame.Function] = stat
	}
	// inner is sampled 3 of 5 times and calls nothing: 60% self, 60% inclusive.
	if got := byName["inner"]; got.SelfMicros != 3000 || got.InclusiveMicros != 3000 ||
		got.SelfShare != 0.6 || got.InclusiveShare != 0.6 {
		t.Fatalf("inner = %+v, want 3000/3000 µs and 60%%", got)
	}
	// outer is sampled twice itself and includes inner's three: 40% self, 100% inclusive.
	if got := byName["outer"]; got.SelfMicros != 2000 || got.InclusiveMicros != 5000 ||
		got.SelfShare != 0.4 || got.InclusiveShare != 1.0 {
		t.Fatalf("outer = %+v, want 2000 self and 5000 inclusive", got)
	}
	if len(stats) != 3 || stats[0].Frame.Function != "inner" {
		t.Fatalf("ranking = %+v, want inner first", stats)
	}
}

func TestParseFallsBackToTheSampleCountDenominatorAndSaysSo(t *testing.T) {
	// A profile with no timeDeltas still has to produce a share; the report is told
	// which denominator produced it rather than being handed a silent switch.
	raw := strings.Replace(tree, `"timeDeltas": [1000, 1000, 1000, 1000, 1000]`, `"timeDeltas": []`, 1)
	parsed, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.UsedDeltas {
		t.Fatal("a profile without deltas must not claim the delta denominator")
	}
	if parsed.TotalMicros != 5 {
		t.Fatalf("denominator = %d, want the 5 samples", parsed.TotalMicros)
	}
	for _, stat := range parsed.FrameStats() {
		if stat.Frame.Function == "inner" && stat.SelfShare != 0.6 {
			t.Fatalf("inner share = %v, want 3/5", stat.SelfShare)
		}
	}
}

func TestFrameKeyingTreatsTheSameFunctionAsOneHotspot(t *testing.T) {
	// Two node ids naming the same function in the same place are one hotspot, and a
	// node at a different line is a different one.
	raw := `{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "f", "url": "file:///a.js", "lineNumber": 1}, "children": [2]},
	    {"id": 2, "callFrame": {"functionName": "f", "url": "file:///a.js", "lineNumber": 1}, "children": []},
	    {"id": 3, "callFrame": {"functionName": "f", "url": "file:///a.js", "lineNumber": 2}, "children": []},
	    {"id": 4, "callFrame": {"functionName": "g", "url": "file:///a.js", "lineNumber": 1}, "children": []}
	  ],
	  "samples": [2, 2, 1, 3, 4],
	  "timeDeltas": [1000, 1000, 1000, 1000, 1000]
	}`
	parsed, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	stats := parsed.FrameStats()
	if len(stats) != 3 {
		t.Fatalf("got %d hotspots, want 3 (the two nodes at a.js:1 merged)", len(stats))
	}
	byKey := map[string]FrameStat{}
	for _, stat := range stats {
		byKey[stat.Frame.Key()] = stat
	}
	if got := byKey["f@file:///a.js:1"]; got.SelfMicros != 3000 || got.InclusiveMicros != 3000 {
		t.Fatalf("merged hotspot = %+v, want 3000 self and 3000 inclusive", got)
	}
	if _, ok := byKey["f@file:///a.js:2"]; !ok {
		t.Fatal("a frame at a different line must stay its own hotspot")
	}
}

func TestUnresolvedFramesAreMarkedNotGuessed(t *testing.T) {
	raw := `{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "", "url": "", "lineNumber": -1}, "children": [2]},
	    {"id": 2, "callFrame": {"functionName": "hot", "url": "file:///app/dist/chunk-abc.js", "lineNumber": 900}, "children": []}
	  ],
	  "samples": [1, 2],
	  "timeDeltas": [1000, 1000]
	}`
	parsed, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.UnresolvedFrames() != 1 {
		t.Fatalf("unresolved = %d, want 1", parsed.UnresolvedFrames())
	}
	var bundle Frame
	for _, stat := range parsed.FrameStats() {
		if stat.Frame.Function == "hot" {
			bundle = stat.Frame
		}
	}
	if bundle.Unresolved() {
		t.Fatal("a named function in a chunk is unresolved only for source mapping, not for naming")
	}
	if !bundle.BundlePath() {
		t.Fatalf("%s must be recognized as a built chunk path, not source", bundle.URL)
	}
}

func TestTopStacksGroupByLeafToRootPath(t *testing.T) {
	parsed, err := Parse([]byte(tree))
	if err != nil {
		t.Fatal(err)
	}
	stacks := parsed.TopStacks(10)
	if len(stacks) == 0 {
		t.Fatal("no stacks")
	}
	// The hottest stack is the one that ends in inner: 3 of 5 samples, 60%.
	if len(stacks[0].Frames) != 3 || stacks[0].Frames[0].Function != "inner" ||
		stacks[0].Frames[2].Function != "(root)" {
		t.Fatalf("top stack = %+v, want inner <- outer <- (root)", stacks[0].Frames)
	}
	if stacks[0].Share != 0.6 || stacks[0].Samples != 3 {
		t.Fatalf("top stack share = %v over %d samples, want 3/5", stacks[0].Share, stacks[0].Samples)
	}
	limited := parsed.TopStacks(1)
	if len(limited) != 1 {
		t.Fatalf("TopStacks(1) returned %d stacks", len(limited))
	}
}

func TestParseRefusesAProfileItCannotAttribute(t *testing.T) {
	for name, raw := range map[string]string{
		"no nodes":   `{"nodes":[],"samples":[1],"timeDeltas":[1]}`,
		"no samples": `{"nodes":[{"id":1,"callFrame":{},"children":[]}],"samples":[]}`,
		"unknown id": `{"nodes":[{"id":1,"callFrame":{},"children":[]}],"samples":[9],"timeDeltas":[1]}`,
		"not json":   `{`,
	} {
		if _, err := Parse([]byte(raw)); err == nil {
			t.Errorf("%s: Parse must refuse", name)
		}
	}
}

func TestFrameStatsDeduplicatesRecursiveAndSumsDisjointCallSites(t *testing.T) {
	raw := `{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2, 3, 4]},
	    {"id": 2, "callFrame": {"functionName": "a", "url": "file:///a.js", "lineNumber": 1}, "children": [6]},
	    {"id": 3, "callFrame": {"functionName": "b", "url": "file:///a.js", "lineNumber": 2}, "children": [7]},
	    {"id": 4, "callFrame": {"functionName": "rec", "url": "file:///a.js", "lineNumber": 3}, "children": [5]},
	    {"id": 5, "callFrame": {"functionName": "rec", "url": "file:///a.js", "lineNumber": 3}, "children": []},
	    {"id": 6, "callFrame": {"functionName": "hot", "url": "file:///a.js", "lineNumber": 10}, "children": []},
	    {"id": 7, "callFrame": {"functionName": "hot", "url": "file:///a.js", "lineNumber": 10}, "children": []}
	  ],
	  "samples": [6, 7, 4, 5],
	  "timeDeltas": [1000, 2000, 500, 700]
	}`
	parsed, err := Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]FrameStat{}
	for _, stat := range parsed.FrameStats() {
		byName[stat.Frame.Function] = stat
	}
	if got := byName["hot"]; got.InclusiveMicros != 3000 || got.SelfMicros != 3000 {
		t.Fatalf("hot = %+v, want InclusiveMicros=3000 (sum of disjoint call sites)", got)
	}
	if got := byName["rec"]; got.InclusiveMicros != 1200 || got.SelfMicros != 1200 {
		t.Fatalf("rec = %+v, want InclusiveMicros=1200 (deduplicated recursion)", got)
	}
}

func TestFrameDisplayIncludesLineOne(t *testing.T) {
	got := Frame{Function: "top", URL: "file:///a.js", Line: 0}.Display()
	if got != "top (file:///a.js:1)" {
		t.Fatalf("Display() = %q, want %q", got, "top (file:///a.js:1)")
	}
	root := Frame{Function: "(root)", URL: "", Line: -1}.Display()
	if root != "(root) ((unresolved))" {
		t.Fatalf("root Display() = %q, want %q", root, "(root) ((unresolved))")
	}
}
