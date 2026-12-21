package semantic

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func plainLines(s RenderedSurface) string {
	plain := make([]string, len(s.Lines))
	for i, l := range s.Lines {
		plain[i] = ansi.Strip(l)
	}
	return strings.Join(plain, "\n")
}

func TestPickerPlaceholderAndNoMatches(t *testing.T) {
	node := &rpc.SemanticNode{
		Kind:        "picker",
		Title:       "Pick",
		Placeholder: "Type to filter",
		ListItems:   []rpc.SemanticListItem{{ID: "a", Label: "Alpha"}, {ID: "b", Label: "Beta"}},
	}
	out := plainLines(Render(node, Options{Width: 40}))
	if !strings.Contains(out, "Type to filter") || !strings.Contains(out, "› Alpha") {
		t.Fatalf("placeholder/default marker missing:\n%s", out)
	}
	out = plainLines(Render(node, Options{Width: 40, Filter: "zzz"}))
	if !strings.Contains(out, "(no matches)") || !strings.Contains(out, "> zzz▏") {
		t.Fatalf("no-matches row missing:\n%s", out)
	}
}

func TestPickerFuzzyMatchesDetailAndID(t *testing.T) {
	items := []rpc.SemanticListItem{{ID: "gpt5", Label: "Alpha", Detail: "fast model"}, {ID: "b", Label: "Beta"}}
	got := pickerFilter(items, "FSTM")
	if len(got) != 1 || got[0].ID != "gpt5" {
		t.Fatalf("fuzzy filter = %+v", got)
	}
	if n := len(pickerFilter(items, "g5")); n != 1 {
		t.Fatalf("id subsequence matches = %d", n)
	}
}

func TestLogOffsetClamped(t *testing.T) {
	lines := []rpc.SemanticTextLine{{Text: "l0"}, {Text: "l1"}, {Text: "l2"}, {Text: "l3"}}
	node := &rpc.SemanticNode{Kind: "log", Lines: lines, MaxHeight: 2}
	off := 1
	out := Render(node, Options{Width: 20, LogOffset: &off})
	if len(out.Lines) != 2 || !strings.Contains(out.Lines[0], "l1") {
		t.Fatalf("offset 1 lines = %v", out.Lines)
	}
	big := 99
	out = Render(node, Options{Width: 20, LogOffset: &big})
	if !strings.Contains(out.Lines[0], "l2") {
		t.Fatalf("clamped offset lines = %v", out.Lines)
	}
}

func TestInputValuesOverrideFieldValue(t *testing.T) {
	node := &rpc.SemanticNode{Kind: "input", ID: "name", Label: "Name", InputType: "text", Value: "old"}
	out := plainLines(Render(node, Options{Width: 40, InputValues: map[string]string{"name": "new"}}))
	if !strings.Contains(out, "new") || strings.Contains(out, "old") {
		t.Fatalf("input override failed: %s", out)
	}
}

func TestPanelSplitLayoutWideAndStacked(t *testing.T) {
	left := rpc.SemanticNode{Kind: "text", Lines: []rpc.SemanticTextLine{{Text: "left"}}}
	right := rpc.SemanticNode{Kind: "text", Lines: []rpc.SemanticTextLine{{Text: "right"}}}
	node := &rpc.SemanticNode{Kind: "panel", Layout: "split", Children: []rpc.SemanticNode{left, right}}

	wide := Render(node, Options{Width: 100}).Lines
	if len(wide) != 1 {
		t.Fatalf("split should be one row, got %v", wide)
	}
	row := ansi.Strip(wide[0])
	leftW := 100 * 38 / 100
	if ansi.StringWidth(row[:strings.Index(row, "│")]) != leftW || !strings.Contains(row, "right") {
		t.Fatalf("split row = %q", row)
	}
	narrow := Render(node, Options{Width: 60}).Lines
	if len(narrow) != 2 {
		t.Fatalf("narrow should stack, got %v", narrow)
	}
}
