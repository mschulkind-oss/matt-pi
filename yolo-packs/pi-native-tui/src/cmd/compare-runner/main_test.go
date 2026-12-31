package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestCompareRunnerForwardsSpinnerAndEmptySlice(t *testing.T) {
	// Finding 25: empty fixtures must encode as [] rather than null.
	empty, err := runCompare(CompareInput{Widths: []int{80}, Fixtures: nil})
	if err != nil {
		t.Fatalf("runCompare empty: %v", err)
	}
	raw, err := json.Marshal(empty)
	if err != nil {
		t.Fatalf("marshal empty: %v", err)
	}
	if string(raw) != "[]" {
		t.Fatalf("empty fixtures encoded as %s, want []", raw)
	}

	// Finding 22: RowInput.Spinner must be forwarded to FormatActivityRow.
	withSpinner, err := runCompare(CompareInput{
		Widths: []int{80},
		Fixtures: []CompareFixture{
			{
				ID:   "spin",
				Kind: "activityRow",
				Data: &RowInput{
					Type:        "read",
					Description: "foo.go",
					Metadata:    "running",
					Spinner:     "⠋",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("runCompare spinner: %v", err)
	}
	if len(withSpinner) != 1 || !strings.Contains(withSpinner[0].Plain, "⠋") {
		t.Fatalf("expected spinner glyph in rendered output, got %+v", withSpinner)
	}
}
