package feedback

import (
	"strings"
	"testing"
)

func TestSummarizeStackTieBreakIsDeterministicAcrossNodeIDs(t *testing.T) {
	raw1 := []byte(`{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2, 3]},
	    {"id": 2, "callFrame": {"functionName": "zebra", "url": "file:///a.js", "lineNumber": 1}, "children": []},
	    {"id": 3, "callFrame": {"functionName": "alpha", "url": "file:///a.js", "lineNumber": 2}, "children": []}
	  ],
	  "samples": [2, 3],
	  "timeDeltas": [1000, 1000]
	}`)
	raw2 := []byte(`{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2, 3]},
	    {"id": 2, "callFrame": {"functionName": "alpha", "url": "file:///a.js", "lineNumber": 2}, "children": []},
	    {"id": 3, "callFrame": {"functionName": "zebra", "url": "file:///a.js", "lineNumber": 1}, "children": []}
	  ],
	  "samples": [2, 3],
	  "timeDeltas": [1000, 1000]
	}`)
	r1, err := Analyze(raw1, "p1.cpuprofile", 10)
	if err != nil {
		t.Fatal(err)
	}
	r2, err := Analyze(raw2, "p2.cpuprofile", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(r1.Stacks) != 2 || len(r2.Stacks) != 2 {
		t.Fatalf("unexpected stack counts: %d, %d", len(r1.Stacks), len(r2.Stacks))
	}
	if !strings.HasPrefix(r1.Stacks[0].Frames[0], "alpha ") || !strings.HasPrefix(r2.Stacks[0].Frames[0], "alpha ") {
		t.Fatalf("top tied stack = (%q, %q), want alpha...",
			r1.Stacks[0].Frames[0], r2.Stacks[0].Frames[0])
	}
}
