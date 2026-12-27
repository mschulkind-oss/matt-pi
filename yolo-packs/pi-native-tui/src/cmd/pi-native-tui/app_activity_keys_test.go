package main

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// activityKeysApp builds an app with one two-card activity group, the second
// card carrying a diff so detail visibility is observable in the viewport.
func activityKeysApp(t *testing.T) *App {
	t.Helper()
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: t.TempDir()})
	app.prefs.RestingMode = restingHeadTail
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"a.go"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"t1","toolName":"read","isError":false,"result":{"content":[{"type":"text","text":"package main"}]}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t2","toolName":"edit","args":{"path":"b.go"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"t2","toolName":"edit","isError":false,"result":{"details":{"diff":"--- a/b.go\n+++ b/b.go\n@@ -1 +1 @@\n-old\n+new"}}}`),
	}})
	return app
}

func activityViewport(app *App) string {
	app.mu.Lock()
	defer app.mu.Unlock()
	return stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
}

func activityLineCount(app *App) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.vp.LineCount()
}

func activityMode(app *App) activityPresentation {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.activityMode
}

func TestActivityKeysCtrlIAndAltITogglesInspect(t *testing.T) {
	app := activityKeysApp(t)
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("default mode = %v, want head-tail", got)
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("resting head-tail must show each card row, got %d", n)
	}

	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl})
	if got := activityMode(app); got != activityInspect {
		t.Fatalf("Ctrl+I mode = %v, want inspect", got)
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("global inspect must show every activity row without a [collapse] count row, got %d lines", n)
	}
	if plain := activityViewport(app); strings.Contains(plain, "[collapse]") {
		t.Fatalf("global inspect must not draw a [collapse] header, got %q", plain)
	}
	if plain := activityViewport(app); strings.Contains(plain, "+new") {
		t.Fatalf("inspect must keep tool details closed, got %q", plain)
	}

	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl})
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("second Ctrl+I mode = %v, want summary", got)
	}

	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModAlt})
	if got := activityMode(app); got != activityInspect {
		t.Fatalf("Alt+I mode = %v, want inspect", got)
	}
	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModAlt})
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("second Alt+I mode = %v, want summary", got)
	}
}

func TestActivityKeysCtrlOTogglesFull(t *testing.T) {
	app := activityKeysApp(t)

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if got := activityMode(app); got != activityFull {
		t.Fatalf("Ctrl+O mode = %v, want full", got)
	}
	if plain := activityViewport(app); !strings.Contains(plain, "+new") {
		t.Fatalf("full must expand tool details, got %q", plain)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("second Ctrl+O mode = %v, want summary", got)
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("resting rows after Ctrl+O must be one row per card, got %d", n)
	}
}

func TestActivityKeysCtrlShiftIAndOExpandAndCollapseAll(t *testing.T) {
	app := activityKeysApp(t)

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl | tea.ModShift})
	if got := activityMode(app); got != activityFull {
		t.Fatalf("Ctrl+Shift+O mode = %v, want full", got)
	}
	if plain := activityViewport(app); !strings.Contains(plain, "+new") {
		t.Fatalf("Ctrl+Shift+O must expand details, got %q", plain)
	}

	// Ctrl+Shift+I clears per-group overrides and returns to the resting head-tail view.
	app.mu.Lock()
	next := false
	for _, g := range app.activityGroups {
		g.expanded = &next
	}
	app.mu.Unlock()
	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl | tea.ModShift})
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("Ctrl+Shift+I mode = %v, want summary", got)
	}
	app.mu.Lock()
	for _, g := range app.activityGroups {
		if g.expanded != nil {
			app.mu.Unlock()
			t.Fatalf("Ctrl+Shift+I must clear per-group overrides")
		}
	}
	app.mu.Unlock()
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("Ctrl+Shift+I must return to one resting row per card, got %d", n)
	}

	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModAlt | tea.ModShift})
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("Alt+Shift+I mode = %v, want summary", got)
	}
}

func TestActivityKeysCtrlLOpensModelPicker(t *testing.T) {
	app := activityKeysApp(t)
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'l', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatalf("Ctrl+L must return a model picker load command")
	}
	app.mu.Lock()
	notify := app.notifyText
	app.mu.Unlock()
	if notify != "Loading models..." {
		t.Fatalf("Ctrl+L notify = %q", notify)
	}
}
