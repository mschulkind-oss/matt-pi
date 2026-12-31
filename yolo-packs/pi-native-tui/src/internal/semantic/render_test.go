package semantic

import (
	"strings"
	"testing"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

func TestRenderAllEightPrimitives(t *testing.T) {
	checked := true
	unchecked := false
	expanded := true

	cases := []struct {
		name         string
		node         rpc.SemanticNode
		opts         Options
		wantContains []string
		wantTargets  bool
	}{
		{
			name: "metricsBar",
			node: rpc.SemanticNode{
				Kind: "metricsBar",
				Metrics: []rpc.SemanticMetricItem{
					{Label: "dir", Value: "matt-pi", Tone: "accent"},
					{Label: "branch", Value: "main", Tone: "success"},
				},
				Right: []rpc.SemanticMetricItem{
					{Label: "ctx", Value: "35%", Tone: "warning"},
				},
			},
			opts:         Options{Width: 80, IsDark: true},
			wantContains: []string{"dir matt-pi", "branch main", "ctx 35%"},
		},
		{
			name: "tree",
			node: rpc.SemanticNode{
				Kind: "tree",
				Nodes: []rpc.SemanticTreeNode{
					{
						ID:       "owner-1",
						Label:    "main",
						Status:   "running",
						Expanded: &expanded,
						Children: []rpc.SemanticTreeNode{
							{ID: "child-1", Label: "worker-1", Detail: "2s", Status: "done"},
						},
						Actions: []rpc.SemanticAction{{ID: "inspect", Label: "Inspect", Shortcut: "i"}},
					},
				},
			},
			opts:         Options{Width: 80, IsDark: true},
			wantContains: []string{"▾ main running", "worker-1 2s done", "[i Inspect]"},
			wantTargets:  true,
		},
		{
			name: "list",
			node: rpc.SemanticNode{
				Kind:  "list",
				Title: "Todo List",
				ListItems: []rpc.SemanticListItem{
					{ID: "1", Label: "First", Checked: &checked, Badge: "done"},
					{ID: "2", Label: "Second", Checked: &unchecked, Detail: "next"},
				},
			},
			opts:         Options{Width: 80, IsDark: false, SelectedID: "2"},
			wantContains: []string{"Todo List", "  [x] First (done)", "  [ ] Second next"},
			wantTargets:  true,
		},
		{
			name: "table",
			node: rpc.SemanticNode{
				Kind:    "table",
				Columns: []string{"Lane", "Status"},
				Rows: []rpc.SemanticTableRow{
					{ID: "r1", Cells: []string{"n6", "building"}},
				},
			},
			opts:         Options{Width: 60, IsDark: true},
			wantContains: []string{"Lane", "Status", "n6", "building"},
			wantTargets:  true,
		},
		{
			name: "diff",
			node: rpc.SemanticNode{
				Kind:  "diff",
				Title: "app.go",
				Hunks: []string{"@@ -1,2 +1,2 @@\n-oldLine\n+newLine"},
			},
			opts:         Options{Width: 60, IsDark: true},
			wantContains: []string{"app.go", "@@ -1,2 +1,2 @@", "-oldLine", "+newLine"},
		},
		{
			name: "panel-split",
			node: rpc.SemanticNode{
				Kind:   "panel",
				Layout: "split",
				Title:  "Status",
				Children: []rpc.SemanticNode{
					{Kind: "metricsBar", Metrics: []rpc.SemanticMetricItem{{Label: "cpu", Value: "12%"}}},
					{Kind: "actions", ActionItems: []rpc.SemanticAction{{ID: "refresh", Label: "Refresh", Shortcut: "r"}}},
				},
			},
			opts:         Options{Width: 80, IsDark: true},
			wantContains: []string{"Status", "cpu 12%", "[r Refresh]"},
			wantTargets:  true,
		},
		{
			name: "picker",
			node: rpc.SemanticNode{
				Kind:        "picker",
				Title:       "Pick Model",
				Placeholder: "Search...",
				ListItems: []rpc.SemanticListItem{
					{ID: "m1", Label: "claude-sonnet"},
					{ID: "m2", Label: "gpt-5"},
				},
			},
			opts:         Options{Width: 60, IsDark: true, Filter: "claude"},
			wantContains: []string{"Pick Model", "> claude▏", "› claude-sonnet"},
			wantTargets:  true,
		},
		{
			name: "actions",
			node: rpc.SemanticNode{
				Kind: "actions",
				ActionItems: []rpc.SemanticAction{
					{ID: "ok", Label: "Approve", Shortcut: "y"},
					{ID: "kill", Label: "Kill", Shortcut: "k", Destructive: true},
				},
			},
			opts:         Options{Width: 60, IsDark: true},
			wantContains: []string{"[y Approve]", "[k Kill]"},
			wantTargets:  true,
		},
		{
			name: "list with status icons",
			node: rpc.SemanticNode{
				Kind:  "list",
				Title: "Todo List — 2 remaining",
				ListItems: []rpc.SemanticListItem{
					{ID: "1", Icon: "◉", Label: "1. Active task", Tone: "warning"},
					{ID: "2", Icon: "○", Label: "2. Queued task"},
				},
			},
			opts:         Options{Width: 60, IsDark: true},
			wantContains: []string{"Todo List — 2 remaining", "  ◉ 1. Active task", "  ○ 2. Queued task"},
			wantTargets:  true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			surf := Render(&tc.node, tc.opts)
			if len(surf.Lines) == 0 {
				t.Fatalf("expected non-empty rendered lines")
			}
			plain := ansi.Strip(strings.Join(surf.Lines, "\n"))
			for _, want := range tc.wantContains {
				if !strings.Contains(plain, want) {
					t.Fatalf("expected %q in rendered output:\n%s", want, plain)
				}
			}
			if tc.wantTargets && len(surf.Targets) == 0 {
				t.Fatalf("expected hit targets for %s", tc.name)
			}
		})
	}
}

func TestMetricsBarWideRowCollapsesWiderRightZoneByPriority(t *testing.T) {
	node := rpc.SemanticNode{
		Kind:              "metricsBar",
		WideThresholdCols: 30,
		Metrics: []rpc.SemanticMetricItem{
			{Label: "model", Value: "claude", Priority: 1},
		},
		Right: []rpc.SemanticMetricItem{
			{Label: "ctx", Value: "50%", Priority: 1},
			{Label: "extra", Value: "very-long-secondary-metric", Priority: 9},
		},
	}
	surf := Render(&node, Options{Width: 32, IsDark: true})
	if len(surf.Lines) != 1 {
		t.Fatalf("expected 1 wide row, got %d: %v", len(surf.Lines), surf.Lines)
	}
	plain := ansi.Strip(surf.Lines[0])
	if !strings.Contains(plain, "model claude") || !strings.Contains(plain, "ctx 50%") {
		t.Fatalf("expected high-priority left and right metrics to survive, got %q", plain)
	}
	if strings.Contains(plain, "extra") {
		t.Fatalf("expected low-priority overflowing right metric to collapse, got %q", plain)
	}
	if ansi.StringWidth(plain) > 32 {
		t.Fatalf("expected rendered width <= 32, got %d (%q)", ansi.StringWidth(plain), plain)
	}
}

func TestRenderDiffUsesDiffFgPaletteTokens(t *testing.T) {
	node := rpc.SemanticNode{
		Kind:  "diff",
		Hunks: []string{"+added\n-removed"},
	}
	tok := theme.Tokens{
		ToolDiffAdded:   lipgloss.Color("#112233"),
		ToolDiffRemoved: lipgloss.Color("#445566"),
		Success:         lipgloss.Color("#00FF00"),
		Error:           lipgloss.Color("#FF0000"),
	}
	surf := Render(&node, Options{Width: 40, IsDark: true, Tokens: tok})
	if len(surf.Lines) != 2 {
		t.Fatalf("expected 2 diff lines, got %d", len(surf.Lines))
	}
	if !strings.Contains(surf.Lines[0], "17;34;51") {
		t.Fatalf("expected + line to use ToolDiffAdded (#112233), got %q", surf.Lines[0])
	}
	if !strings.Contains(surf.Lines[1], "68;85;102") {
		t.Fatalf("expected - line to use ToolDiffRemoved (#445566), got %q", surf.Lines[1])
	}
}

func TestActionRowSkipsOffscreenHitTargets(t *testing.T) {
	actions := []rpc.SemanticAction{
		{ID: "first", Label: "First"},
		{ID: "second", Label: "Second"},
	}
	_, targets, ok := actionRow(actions, 8, getPalette(true), 0, "")
	if !ok {
		t.Fatal("expected ok=true")
	}
	for _, tgt := range targets {
		if tgt.XStart >= tgt.XEnd {
			t.Fatalf("unexpected inverted or empty HitTarget: %+v", tgt)
		}
	}
	if len(targets) != 1 || targets[0].ActionID != "first" {
		t.Fatalf("expected only on-screen 'first' target, got %+v", targets)
	}
}

func TestUnsetMetricPriorityDefaultsToFive(t *testing.T) {
	items := []rpc.SemanticMetricItem{
		{Label: "keep", Value: "high", Priority: 2},
		{Label: "drop", Value: "default-priority", Priority: 0},
	}
	kept := fitMetrics(items, 12)
	if len(kept) != 1 || kept[0].Label != "keep" {
		t.Fatalf("expected unset priority (default 5) to be dropped before priority 2, got %+v", kept)
	}
}
