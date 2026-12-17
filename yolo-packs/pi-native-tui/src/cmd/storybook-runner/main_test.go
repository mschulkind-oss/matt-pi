package main

import "testing"

func TestBuildStoriesCoversWidthsAndStates(t *testing.T) {
	stories := buildStories()
	if len(stories) == 0 {
		t.Fatal("expected non-empty stories")
	}

	seenWidths := map[int]bool{}
	seenStates := map[string]bool{}
	seenIDs := map[string]bool{}

	for _, s := range stories {
		if s.ID == "" {
			t.Fatal("story missing ID")
		}
		if seenIDs[s.ID] {
			t.Fatalf("duplicate story ID: %s", s.ID)
		}
		seenIDs[s.ID] = true
		seenWidths[s.Width] = true
		seenStates[s.State] = true
		if s.Runtime != "go" {
			t.Fatalf("story %s expected runtime=go, got %q", s.ID, s.Runtime)
		}
		if s.State != "empty" && len(s.Rows) == 0 {
			t.Fatalf("non-empty story %s produced 0 rows", s.ID)
		}
		if s.State == "empty" && len(s.Rows) != 0 {
			t.Fatalf("empty story %s expected 0 rows, got %d", s.ID, len(s.Rows))
		}
	}

	for _, w := range []int{80, 120, 160} {
		if !seenWidths[w] {
			t.Fatalf("missing stories for width %d", w)
		}
	}
	for _, st := range []string{"idle", "streaming", "warning", "empty"} {
		if !seenStates[st] {
			t.Fatalf("missing stories for state %q", st)
		}
	}
}
