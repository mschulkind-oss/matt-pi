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
	lines := Render(&node, Options{Width: 40}).Lines
	if len(lines) != 1 {
		t.Fatalf("collapse must keep one row, got %d", len(lines))
	}
	got := ansi.Strip(lines[0])
	if !strings.Contains(got, "ctx 62%") || !strings.Contains(got, "branch main") {
		t.Fatalf("priority-1 and right items must survive: %q", got)
	}
	if strings.Contains(got, "cost") {
		t.Fatalf("lowest-priority item should collapse first: %q", got)
	}
	if ansi.StringWidth(lines[0]) > 40 {
		t.Fatalf("row exceeds width: %d", ansi.StringWidth(lines[0]))
	}
}
