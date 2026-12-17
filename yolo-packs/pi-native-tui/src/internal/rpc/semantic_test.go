package rpc

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

func TestSemanticNodeJSONRoundTrip(t *testing.T) {
	checked := true
	expanded := false
	nodes := []SemanticNode{
		{
			Kind:    "metricsBar",
			Metrics: []SemanticMetricItem{{ID: "dir", Label: "dir", Value: "matt-pi", Tone: "accent"}},
			Right:   []SemanticMetricItem{{ID: "ctx", Label: "ctx", Value: "42%", Tone: "warning"}},
		},
		{
			Kind: "tree",
			Nodes: []SemanticTreeNode{{
				ID:       "root",
				Label:    "Fleet",
				Status:   "running",
				Expanded: &expanded,
				Children: []SemanticTreeNode{{ID: "c1", Label: "worker-1"}},
				Actions:  []SemanticAction{{ID: "inspect", Label: "Inspect", Shortcut: "enter"}},
			}},
		},
		{
			Kind:  "list",
			Title: "Todos",
			ListItems: []SemanticListItem{{
				ID:      "t1",
				Label:   "Ship n6",
				Checked: &checked,
				Badge:   "in-progress",
			}},
		},
		{
			Kind:    "table",
			Columns: []string{"Name", "State"},
			Rows:    []SemanticTableRow{{ID: "r1", Cells: []string{"slot-0", "ok"}}},
		},
		{
			Kind:  "diff",
			Title: "app.go",
			Hunks: []string{"@@ -1,2 +1,2 @@\n-old\n+new"},
		},
		{
			Kind:   "panel",
			Layout: "split",
			Title:  "Overview",
			Children: []SemanticNode{
				{Kind: "metricsBar", Metrics: []SemanticMetricItem{{Label: "a", Value: "1"}}},
				{Kind: "actions", ActionItems: []SemanticAction{{ID: "go", Label: "Go"}}},
			},
		},
		{
			Kind:        "picker",
			Title:       "Select",
			Placeholder: "Filter...",
			ListItems:   []SemanticListItem{{ID: "p1", Label: "Option A"}},
		},
		{
			Kind:        "actions",
			ActionItems: []SemanticAction{{ID: "del", Label: "Delete", Shortcut: "d", Destructive: true}},
		},
	}

	for _, n := range nodes {
		raw, err := json.Marshal(n)
		if err != nil {
			t.Fatalf("marshal %s: %v", n.Kind, err)
		}
		var got SemanticNode
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatalf("unmarshal %s: %v", n.Kind, err)
		}
		if got.Kind != n.Kind {
			t.Fatalf("kind mismatch: got %q want %q", got.Kind, n.Kind)
		}
	}
}

func TestClientSendSemanticActionAndCapabilities(t *testing.T) {
	var out bytes.Buffer
	pr, pw := io.Pipe()
	c := NewClient(pr, &out)
	defer func() {
		_ = c.Close()
		_ = pw.Close()
		_ = pr.Close()
	}()

	if err := c.SendViewportResize(120, 40, &UICapabilities{Components: true, Overlays: true, Semantic: true}); err != nil {
		t.Fatalf("SendViewportResize: %v", err)
	}
	if err := c.SendSemanticAction("act-1", "subagent-fleet-status", "inspect", "child-1", map[string]string{"source": "click"}); err != nil {
		t.Fatalf("SendSemanticAction: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 NDJSON lines, got %d: %q", len(lines), out.String())
	}
	if !strings.Contains(lines[0], `"semantic":true`) {
		t.Fatalf("expected semantic:true in viewport_resize, got %s", lines[0])
	}
	if !strings.Contains(lines[1], `"type":"semantic_action"`) || !strings.Contains(lines[1], `"actionId":"inspect"`) || !strings.Contains(lines[1], `"targetId":"child-1"`) {
		t.Fatalf("unexpected semantic_action frame: %s", lines[1])
	}
}
