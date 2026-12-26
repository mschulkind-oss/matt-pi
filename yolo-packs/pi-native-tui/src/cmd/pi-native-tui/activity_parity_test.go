package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestToolCardDescriptionUsesPiLabels(t *testing.T) {
	cases := []struct {
		name string
		args map[string]any
		want string
	}{
		{"bash", map[string]any{"command": "go test ./..."}, "$ go test ./..."},
		{"bash", map[string]any{}, "$"},
		{"read", map[string]any{"path": "roadmap.md", "offset": 1.0, "limit": 60.0}, "read roadmap.md:1-60"},
		{"read", map[string]any{"path": "roadmap.md", "offset": 5.0}, "read roadmap.md:5"},
		{"read", map[string]any{"path": "roadmap.md"}, "read roadmap.md"},
		{"write", map[string]any{"path": "out.md", "content": "x"}, "write out.md"},
		{"edit", map[string]any{"file_path": "app.go"}, "edit app.go"},
	}
	for _, c := range cases {
		if got := toolCardDescription(c.name, c.args); got != c.want {
			t.Errorf("toolCardDescription(%q, %v) = %q, want %q", c.name, c.args, got, c.want)
		}
	}
}

// startReadCards starts and finishes n read tool calls, one per file f0.go..f(n-1).go.
func startReadCards(t *testing.T, app *App, n int) {
	t.Helper()
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("r%d", i)
		start, err := json.Marshal(map[string]any{
			"type": "tool_execution_start", "toolCallId": id, "toolName": "read",
			"args": map[string]any{"path": fmt.Sprintf("f%d.go", i)},
		})
		if err != nil {
			t.Fatal(err)
		}
		end, err := json.Marshal(map[string]any{
			"type": "tool_execution_end", "toolCallId": id, "toolName": "read", "isError": false,
			"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "ok"}}},
		})
		if err != nil {
			t.Fatal(err)
		}
		app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: start})
		app.handleRPCEvent(rpc.Event{Type: "tool_execution_end", Raw: end})
	}
}

func TestRestingHeadTailShowsEdgeRowsAndOmittedCount(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 40})
	app.prefs.RestingMode = restingHeadTail
	startReadCards(t, app, 6)

	lines := app.vp.Lines()
	if len(lines) != 5 {
		t.Fatalf("resting head-tail of 6 cards must be 2 head rows, 1 omitted line, 2 tail rows; got %d lines", len(lines))
	}
	plain := make([]string, len(lines))
	for i, l := range lines {
		plain[i] = stripTestANSI(l)
	}
	for i, want := range []string{"read f0.go", "read f1.go", "more", "read f4.go", "read f5.go"} {
		if !strings.Contains(plain[i], want) {
			t.Errorf("resting line %d = %q, want it to contain %q", i, plain[i], want)
		}
	}
	if !strings.Contains(plain[2], "… 2 more · 2 reads") {
		t.Errorf("omitted line = %q, want %q", plain[2], "… 2 more · 2 reads")
	}
	if strings.Contains(strings.Join(plain, "\n"), "[collapse]") {
		t.Errorf("resting head-tail must not show the [collapse] header")
	}
}

func TestOmittedLineClickOpensListWithCollapseHeader(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 40})
	app.prefs.RestingMode = restingHeadTail
	startReadCards(t, app, 6)

	// The omitted-count line is the third row of the resting view.
	clickRow(app, activityRowY(app, 2))
	lines := app.vp.Lines()
	if len(lines) != 7 {
		t.Fatalf("clicking the omitted line must list the [collapse] header and all 6 cards; got %d lines", len(lines))
	}
	if header := stripTestANSI(lines[0]); !strings.Contains(header, "[collapse]") || !strings.Contains(header, "6 calls") {
		t.Fatalf("list view must start with the [collapse] header, got %q", header)
	}

	// Clicking the [collapse] header returns the group to the resting view.
	clickRow(app, activityRowY(app, 0))
	if n := activityLineCount(app); n != 5 {
		t.Fatalf("clicking [collapse] must return to the 5-line resting view, got %d", n)
	}
}
