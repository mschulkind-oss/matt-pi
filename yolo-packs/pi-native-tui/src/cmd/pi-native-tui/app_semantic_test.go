package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// semanticCustomEvent builds a live message_end carrying a custom message with details.semantic.
func semanticCustomEvent(summary, display string) rpc.Event {
	raw := fmt.Sprintf(`{"type":"message_end","message":{"role":"custom","customType":"pi-status","content":"ignored","display":%s,"details":{"semantic":{"summary":%q,"tone":"success","disposition":"activity","detail":{"kind":"text","lines":[{"text":"detail-line-for-%s"}]}}},"timestamp":7}}`, display, summary, strings.ReplaceAll(summary, " ", "-"))
	return rpc.Event{Type: "message_end", Raw: json.RawMessage(raw)}
}

func TestAppSemanticCustomMessageLiveCollapsesAndCtrlOToggles(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24})
	app.handleRPCEvent(semanticCustomEvent("build ok", "true"))

	app.mu.Lock()
	lines := app.vp.Lines()
	app.mu.Unlock()
	if len(lines) != 1 {
		t.Fatalf("collapsed semantic message must be one line, got %d: %q", len(lines), lines)
	}
	if got := stripTestANSI(lines[0]); !strings.Contains(got, "build ok") {
		t.Fatalf("summary missing: %q", got)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	expanded := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(expanded, "detail-line-for-build-ok") {
		t.Fatalf("Ctrl+O must expand semantic detail, got %q", expanded)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if n := len(app.vp.Lines()); n != 1 {
		t.Fatalf("second Ctrl+O must collapse to one line, got %d", n)
	}
}

func TestAppSemanticCustomMessageDisplayFalseIsHidden(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24})
	app.handleRPCEvent(semanticCustomEvent("visible one", "true"))
	app.handleRPCEvent(semanticCustomEvent("hidden one", "false"))
	joined := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(joined, "visible one") || strings.Contains(joined, "hidden one") {
		t.Fatalf("display:false must be skipped live: %q", joined)
	}
}

func TestAppHydrateSemanticCustomMessages(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24})
	msgs := []rpc.TranscriptMessage{
		{Role: "user", Text: "hello"},
		{Role: "custom", CustomType: "pi-status", Display: boolPtr(true), Semantic: &rpc.SemanticTranscriptItem{Summary: "hydrated ok", Detail: &rpc.SemanticNode{Kind: "text", Lines: []rpc.SemanticTextLine{{Text: "hydrated-detail"}}}}},
		{Role: "custom", CustomType: "pi-status", Display: boolPtr(false), Semantic: &rpc.SemanticTranscriptItem{Summary: "hydrated hidden"}},
	}
	app.mu.Lock()
	app.hydrateMessagesLocked(msgs)
	app.mu.Unlock()

	joined := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(joined, "hydrated ok") || strings.Contains(joined, "hydrated hidden") {
		t.Fatalf("hydrate must render semantic and skip display:false: %q", joined)
	}
	if strings.Contains(joined, "hydrated-detail") {
		t.Fatalf("collapsed hydrate must not show detail: %q", joined)
	}
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if !strings.Contains(stripTestANSI(strings.Join(app.vp.Lines(), "\n")), "hydrated-detail") {
		t.Fatalf("Ctrl+O must expand hydrated semantic detail")
	}
}

func TestAppSemanticCustomMessageTogglesWithActivityGroups(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 24})
	var before []string
	for i := 0; i < 10; i++ {
		before = append(before, fmt.Sprintf("before-%02d", i))
	}
	app.AppendTranscriptLines(before)

	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"g1","toolName":"edit","args":{"path":"x.go"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"g1","toolName":"edit","isError":false,"result":{"details":{"diff":"--- a/x.go\n+++ b/x.go\n@@ -1 +1 @@\n-a\n+b"}}}`),
	})
	app.handleRPCEvent(semanticCustomEvent("after group", "true"))

	var after []string
	for i := 0; i < 30; i++ {
		after = append(after, fmt.Sprintf("after-%02d", i))
	}
	app.AppendTranscriptLines(after)

	app.mu.Lock()
	vh := app.computeViewportHeightLocked()
	target := -1
	for i, l := range app.vp.Lines() {
		if stripTestANSI(l) == "after-02" {
			target = i
			break
		}
	}
	if target < 0 {
		app.mu.Unlock()
		t.Fatalf("could not find after-02")
	}
	app.vp.ScrollTo(target, vh, true)
	app.mu.Unlock()

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	app.mu.Lock()
	expandedJoined := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(expandedJoined, "detail-line-for-after-group") {
		app.mu.Unlock()
		t.Fatalf("Ctrl+O must expand semantic detail alongside activity groups: %q", expandedJoined)
	}
	if app.vp.FollowEnd {
		app.mu.Unlock()
		t.Fatalf("FollowEnd must stay false after expand")
	}
	if top := stripTestANSI(app.vp.Lines()[app.vp.ScrollTop]); top != "after-02" {
		app.mu.Unlock()
		t.Fatalf("after expand top line = %q, want after-02", top)
	}
	app.mu.Unlock()

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	app.mu.Lock()
	collapsed := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	if strings.Contains(collapsed, "detail-line-for-after-group") || !strings.Contains(collapsed, "after group") {
		app.mu.Unlock()
		t.Fatalf("second Ctrl+O must collapse semantic detail, got %q", collapsed)
	}
	if top := stripTestANSI(app.vp.Lines()[app.vp.ScrollTop]); top != "after-02" {
		app.mu.Unlock()
		t.Fatalf("after collapse top line = %q, want after-02", top)
	}
	app.mu.Unlock()
}

func boolPtr(b bool) *bool { return &b }
