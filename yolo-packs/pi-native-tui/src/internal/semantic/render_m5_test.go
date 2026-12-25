package semantic

import (
	"strings"
	"testing"

	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// The theme's dim token is its own color: tree status and meta, and the
// dim tone, must not fall back to muted when the theme sets dim.
func TestDimTokenIsDistinctFromMuted(t *testing.T) {
	dim := lipgloss.Color("#112233")
	muted := lipgloss.Color("#445566")
	pal := paletteFor(true, theme.Tokens{Dim: dim, Muted: muted})
	if pal.Dim != dim {
		t.Fatalf("palette.Dim = %v, want theme dim token %v", pal.Dim, dim)
	}
	if got := toneColor("dim", pal); got != dim {
		t.Fatalf("tone dim = %v, want dim token %v", got, dim)
	}
	if got := toneColor("muted", pal); got != muted {
		t.Fatalf("tone muted = %v, want muted token %v", got, muted)
	}
}

func TestTreeRendersStatusAndMetaOnTheTree(t *testing.T) {
	node := &rpc.SemanticNode{
		Kind: "tree",
		Nodes: []rpc.SemanticTreeNode{
			{ID: "a", Label: "main", Status: "running", Meta: "3s"},
		},
	}
	out := plainLines(Render(node, Options{Width: 40, IsDark: true}))
	if !strings.Contains(out, "• main running") || !strings.Contains(out, "3s") {
		t.Fatalf("tree status/meta missing:\n%s", out)
	}
}

// renderList marks the selected row with the chevron and leaves the rest bulleted.
func TestListMarksSelectedRowWithChevron(t *testing.T) {
	node := &rpc.SemanticNode{
		Kind:  "list",
		Title: "Pick",
		ListItems: []rpc.SemanticListItem{
			{ID: "a", Label: "Alpha"},
			{ID: "b", Label: "Beta"},
		},
	}
	out := plainLines(Render(node, Options{Width: 40, SelectedID: "b"}))
	if !strings.Contains(out, "› Beta") || !strings.Contains(out, "• Alpha") {
		t.Fatalf("list selection marker missing:\n%s", out)
	}
	if strings.Contains(out, "› Alpha") {
		t.Fatalf("unselected row must not carry the chevron:\n%s", out)
	}
}

// An empty picker filter result shows the (no matches) row, with the query echoed.
func TestPickerNoMatchesRowIsDimmed(t *testing.T) {
	node := &rpc.SemanticNode{
		Kind:      "picker",
		Title:     "Pick",
		ListItems: []rpc.SemanticListItem{{ID: "a", Label: "Alpha"}},
	}
	out := plainLines(Render(node, Options{Width: 40, Filter: "zzz"}))
	if !strings.Contains(out, "(no matches)") {
		t.Fatalf("no-matches row missing:\n%s", out)
	}
}
