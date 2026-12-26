package main

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// TestSubagentAsyncWidgetAndFooterStatusRenderAndClear guards MATT-PI-10 and
// MATT-PI-17 in pi-native-tui: async subagent widget rows (setWidget) and the
// footer status pill (setStatus) must appear live and clear cleanly when runs end.
func TestSubagentAsyncWidgetAndFooterStatusRenderAndClear(t *testing.T) {
	app := newSizedApp(120, 28)

	// 1. Subagent status pill via setStatus + per-subagent rows via setWidget (belowEditor).
	pill := "subagents: 2 active"
	app.handleUIRequest(rpc.UIRequest{
		ID:         "sa-status-1",
		Method:     "setStatus",
		StatusKey:  "subagents",
		StatusText: &pill,
	})
	app.handleUIRequest(rpc.UIRequest{
		ID:        "sa-widget-1",
		Method:    "setWidget",
		WidgetKey: "subagent-async",
		WidgetLines: []string{
			"Subagents (2 running):",
			"  ⠋ scout · audit-lockstep (12s)",
			"  ⠋ worker · fix-compaction (8s)",
		},
		WidgetPlacement: "belowEditor",
	})

	view := ansi.Strip(app.View().Content)
	for _, want := range []string{
		"subagents: 2 active",
		"Subagents (2 running):",
		"scout · audit-lockstep (12s)",
		"worker · fix-compaction (8s)",
	} {
		if !strings.Contains(view, want) {
			t.Fatalf("expected active subagent footer/widget text %q in view:\n%s", want, view)
		}
	}

	// 2. Clearing both status and widget removes them cleanly once runs finish.
	app.handleUIRequest(rpc.UIRequest{
		ID:        "sa-status-2",
		Method:    "setStatus",
		StatusKey: "subagents",
	})
	app.handleUIRequest(rpc.UIRequest{
		ID:        "sa-widget-2",
		Method:    "setWidget",
		WidgetKey: "subagent-async",
	})

	cleared := ansi.Strip(app.View().Content)
	for _, gone := range []string{"subagents: 2 active", "scout · audit-lockstep", "worker · fix-compaction"} {
		if strings.Contains(cleared, gone) {
			t.Fatalf("expected cleared subagent text %q to disappear from view:\n%s", gone, cleared)
		}
	}
}
