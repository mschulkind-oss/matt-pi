package semantic

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestFormMasksSecretFields(t *testing.T) {
	node := rpc.SemanticNode{
		Kind:  "form",
		Title: "Login",
		Fields: []rpc.SemanticFormField{
			{ID: "user", Label: "User", InputType: "text", Value: "matt"},
			{ID: "pw", Label: "Password", InputType: "secret", Value: "hunter2"},
		},
	}
	plain := ansi.Strip(strings.Join(Render(&node, Options{Width: 80}).Lines, "\n"))
	if strings.Contains(plain, "hunter2") {
		t.Fatalf("secret leaked in plain text:\n%s", plain)
	}
	if !strings.Contains(plain, "Password: •••••••") {
		t.Fatalf("expected masked secret, got:\n%s", plain)
	}
}

func TestRenderTranscriptItemCollapsedAndExpanded(t *testing.T) {
	detail := rpc.SemanticNode{Kind: "text", Lines: []rpc.SemanticTextLine{{Text: "line one"}}}
	item := &rpc.SemanticTranscriptItem{Summary: "bash\nran tests", Detail: &detail}
	opts := Options{Width: 40}

	collapsed := RenderTranscriptItem(item, false, opts)
	if len(collapsed.Lines) != 1 {
		t.Fatalf("collapsed must be one line, got %d", len(collapsed.Lines))
	}
	if got := ansi.Strip(collapsed.Lines[0]); strings.Contains(got, "\n") || !strings.Contains(got, "bash ran tests") {
		t.Fatalf("unexpected collapsed line %q", got)
	}

	expanded := RenderTranscriptItem(item, true, opts)
	if len(expanded.Lines) < 2 {
		t.Fatalf("expanded must append detail, got %d lines", len(expanded.Lines))
	}
	if !strings.Contains(ansi.Strip(expanded.Lines[1]), "line one") {
		t.Fatalf("detail missing from expanded view: %q", ansi.Strip(expanded.Lines[1]))
	}
}

func TestMetricsBarCollapsesByPriorityAtNarrowWidth(t *testing.T) {
	node := rpc.SemanticNode{
		Kind: "metricsBar",
		Metrics: []rpc.SemanticMetricItem{
			{Label: "model", Value: "claude-sonnet", Priority: 2},
			{Label: "ctx", Value: "62%", Priority: 1},
			{Label: "cost", Value: "$1.23", Priority: 3},
		},
		Right: []rpc.SemanticMetricItem{{Label: "branch", Value: "main"}},
	}
	lines := Render(&node, Options{Width: 30}).Lines
	if len(lines) != 2 {
		t.Fatalf("narrow with items and right must use 2 rows, got %d", len(lines))
	}
	row1, row2 := ansi.Strip(lines[0]), ansi.Strip(lines[1])
	if !strings.Contains(row1, "ctx 62%") || !strings.Contains(row2, "branch main") {
		t.Fatalf("priority-1 item and right item must survive: %q / %q", row1, row2)
	}
	if strings.Contains(row1, "cost") {
		t.Fatalf("lowest-priority item should collapse first: %q", row1)
	}
	for _, l := range lines {
		if ansi.StringWidth(l) > 30 {
			t.Fatalf("row exceeds width: %d", ansi.StringWidth(l))
		}
	}
}

func metricsFixture(narrow string) rpc.SemanticNode {
	return rpc.SemanticNode{
		Kind:       "metricsBar",
		NarrowMode: narrow,
		Metrics: []rpc.SemanticMetricItem{
			{Label: "dir", Value: "matt-pi", Priority: 1},
			{Label: "branch", Value: "main", Priority: 1},
			{Label: "model", Value: "claude-sonnet-4", Priority: 2},
			{Label: "ctx", Value: "62%", Priority: 1},
			{Label: "cost", Value: "$1.23", Priority: 3},
			{Label: "tokens", Value: "12k", Priority: 4},
		},
		Right: []rpc.SemanticMetricItem{{Label: "total", Value: "$4.56"}},
	}
}

func TestMetricsBarAdaptiveRowsAcrossWidths(t *testing.T) {
	for _, mode := range []string{"collapse", "wrap"} {
		for _, width := range []int{80, 120, 160} {
			node := metricsFixture(mode)
			lines := Render(&node, Options{Width: width}).Lines
			plain := make([]string, len(lines))
			for i, l := range lines {
				plain[i] = ansi.Strip(l)
				if ansi.StringWidth(l) > width {
					t.Fatalf("%s/%d: row exceeds width: %q", mode, width, plain[i])
				}
			}
			joined := strings.Join(plain, "\n")
			if width >= 140 {
				if len(lines) != 1 {
					t.Fatalf("%s/%d: wide must be one row, got %d", mode, width, len(lines))
				}
			} else if len(lines) < 2 {
				t.Fatalf("%s/%d: narrow with items and right must use 2+ rows, got %d", mode, width, len(lines))
			}
			if !strings.Contains(plain[len(plain)-1], "total $4.56") {
				t.Fatalf("%s/%d: right must be on the last row: %q", mode, width, joined)
			}
			if mode == "wrap" {
				for _, want := range []string{"dir matt-pi", "branch main", "model claude-sonnet-4", "ctx 62%", "cost $1.23", "tokens 12k"} {
					if n := strings.Count(joined, want); n != 1 {
						t.Fatalf("%s/%d: %q appears %d times, want 1:\n%s", mode, width, want, n, joined)
					}
				}
			}
		}
	}
}

func TestMetricsBarCollapseDropsLowestPriorityPerRow(t *testing.T) {
	node := metricsFixture("collapse")
	lines := Render(&node, Options{Width: 60}).Lines
	if len(lines) != 2 {
		t.Fatalf("60 cols narrow must use 2 rows, got %d", len(lines))
	}
	row1 := ansi.Strip(lines[0])
	if !strings.Contains(row1, "ctx 62%") || !strings.Contains(row1, "dir matt-pi") {
		t.Fatalf("priority-1 items must survive: %q", row1)
	}
	if strings.Contains(row1, "tokens") || strings.Contains(row1, "cost") {
		t.Fatalf("lowest-priority items should collapse first: %q", row1)
	}
}

func TestMetricsBarWrapKeepsEveryItemOnce(t *testing.T) {
	node := metricsFixture("wrap")
	lines := Render(&node, Options{Width: 30}).Lines
	joined := ""
	for _, l := range lines {
		joined += ansi.Strip(l) + "\n"
		if ansi.StringWidth(l) > 30 {
			t.Fatalf("wrapped row exceeds width: %q", ansi.Strip(l))
		}
	}
	for _, want := range []string{"dir matt-pi", "branch main", "model claude-sonnet-4", "ctx 62%", "cost $1.23", "tokens 12k", "total $4.56"} {
		if n := strings.Count(joined, want); n != 1 {
			t.Fatalf("%q appears %d times, want 1:\n%s", want, n, joined)
		}
	}
}
