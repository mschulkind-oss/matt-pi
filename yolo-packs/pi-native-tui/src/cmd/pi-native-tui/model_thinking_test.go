package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestPreviousModelWrapsAround(t *testing.T) {
	models := []rpc.ModelInfo{{Provider: "p", ID: "a"}, {Provider: "p", ID: "b"}, {Provider: "q", ID: "c"}}
	prev, ok := previousModel(models, &rpc.ModelInfo{Provider: "p", ID: "a"})
	if !ok || prev.ID != "c" {
		t.Fatalf("previous of first = %+v ok=%v, want wrap to c", prev, ok)
	}
	prev, _ = previousModel(models, &rpc.ModelInfo{Provider: "p", ID: "b"})
	if prev.ID != "a" {
		t.Fatalf("previous of b = %q, want a", prev.ID)
	}
	if _, ok := previousModel(models[:1], nil); ok {
		t.Fatalf("single model must report no cycling")
	}
}

func TestParseThinkingCommand(t *testing.T) {
	if arg, ok := parseThinkingCommand("/thinking"); !ok || arg != "" {
		t.Fatalf("bare /thinking = (%q, %v)", arg, ok)
	}
	if arg, ok := parseThinkingCommand("/thinking high"); !ok || arg != "high" {
		t.Fatalf("/thinking high = (%q, %v)", arg, ok)
	}
	if _, ok := parseThinkingCommand("/thinkingx"); ok {
		t.Fatalf("/thinkingx must not match")
	}
}

func TestBuiltinSlashCommandsIncludeThinking(t *testing.T) {
	found := false
	for _, c := range builtinSlashCommands() {
		if c.Name == "thinking" {
			found = true
		}
	}
	if !found {
		t.Fatalf("/thinking missing from builtin slash commands")
	}
}

func TestShiftTabCyclesThinkingLevelAndUpdatesState(t *testing.T) {
	gotCycle := make(chan struct{}, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "cycle_thinking_level" {
			gotCycle <- struct{}{}
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "cycle_thinking_level", "success": true,
				"data": map[string]any{"level": "high"},
			})
		}
	})
	defer cleanup()

	_, cmd := app.Update(tea.KeyPressMsg{Code: tea.KeyTab, Mod: tea.ModShift})
	if cmd == nil {
		t.Fatalf("Shift+Tab returned no command")
	}
	app.Update(cmd())
	select {
	case <-gotCycle:
	case <-time.After(2 * time.Second):
		t.Fatalf("Shift+Tab did not call cycle_thinking_level")
	}
	app.mu.Lock()
	level, notice := app.sessionState.ThinkingLevel, app.notifyText
	app.mu.Unlock()
	if level != "high" || notice != "Thinking: high" {
		t.Fatalf("level=%q notice=%q, want high / Thinking: high", level, notice)
	}
}

func TestCtrlTTogglesThinkingVisibility(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: t.TempDir()})
	app.prefs.RestingMode = restingHeadTail
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","message":{"role":"assistant","content":[{"type":"thinking","thinking":"SECRETPLAN"}]}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"a.go"}}`),
	}})
	app.mu.Lock()
	hidden := app.showThinking
	app.mu.Unlock()
	if !hidden {
		t.Fatalf("thinking must be visible by default")
	}

	before := activityViewport(app)
	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	app.mu.Lock()
	on := app.showThinking
	app.mu.Unlock()
	if on {
		t.Fatalf("Ctrl+T must hide thinking")
	}
	if strings.Contains(activityViewport(app), "SECRETPLAN") {
		t.Fatalf("hidden thinking leaked into viewport")
	}
	if !strings.Contains(before, "read") {
		t.Fatalf("tool card must remain visible when thinking is hidden")
	}

	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	app.mu.Lock()
	on = app.showThinking
	app.mu.Unlock()
	if !on {
		t.Fatalf("second Ctrl+T must show thinking again")
	}
}

func TestThinkingPickerOpensFromSlashCommand(t *testing.T) {
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{"thinkingLevel": "low"},
			})
		case "get_available_thinking_levels":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_thinking_levels", "success": true,
				"data": map[string]any{"levels": []string{"off", "low", "high"}},
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("/thinking")
	app.mu.Unlock()
	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	app.Update(cmd())

	app.mu.Lock()
	ok := app.picker != nil && app.picker.kind == pickerThinking
	app.mu.Unlock()
	if !ok {
		t.Fatalf("bare /thinking must open the thinking picker")
	}
}

func TestCtrlPCyclesModelForwardWhenAutocompleteClosed(t *testing.T) {
	gotCycle := make(chan struct{}, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "cycle_model" {
			gotCycle <- struct{}{}
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "cycle_model", "success": true,
				"data": map[string]any{
					"model":         map[string]any{"id": "m2", "provider": "p", "name": "M2"},
					"thinkingLevel": "medium", "isScoped": false,
				},
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("hi")
	app.mu.Unlock()
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatalf("Ctrl+P must issue cycle_model when autocomplete is closed")
	}
	app.Update(cmd())
	select {
	case <-gotCycle:
	case <-time.After(2 * time.Second):
		t.Fatalf("Ctrl+P did not call cycle_model")
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.sessionState.Model == nil || app.sessionState.Model.ID != "m2" || app.sessionState.ThinkingLevel != "medium" {
		t.Fatalf("state not updated from cycle_model: model=%+v level=%q", app.sessionState.Model, app.sessionState.ThinkingLevel)
	}
	if app.editor.Text() != "hi" {
		t.Fatalf("Ctrl+P must not reach the editor, text=%q", app.editor.Text())
	}
}

func TestAltPCyclesModelBackwardClientSide(t *testing.T) {
	setModelCh := make(chan string, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "get_available_models":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_models", "success": true,
				"data": map[string]any{"models": []map[string]any{
					{"id": "a", "provider": "p"}, {"id": "b", "provider": "p"}, {"id": "c", "provider": "p"},
				}},
			})
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{"thinkingLevel": "off"},
			})
		case "set_model":
			setModelCh <- msg["modelId"].(string)
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "set_model", "success": true,
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.sessionState.Model = &rpc.ModelInfo{ID: "a", Provider: "p"}
	app.mu.Unlock()
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModAlt})
	if cmd == nil {
		t.Fatalf("Alt+P returned no command")
	}
	app.Update(cmd())
	select {
	case id := <-setModelCh:
		if id != "c" {
			t.Fatalf("backward from a must wrap to c, got %q", id)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("Alt+P did not call set_model")
	}
}

func TestCtrlTKeepsScrollAnchorWhenScrolledUp(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	app.vp.ScrollTo(0, 1, true)
	app.mu.Unlock()
	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.vp.FollowEnd {
		t.Fatalf("Ctrl+T must not re-arm follow-end while scrolled up")
	}
}

func TestClickToolRowAfterHiddenThinkingExpands(t *testing.T) {
	app := NewApp(AppConfig{})
	app.mu.Lock()
	app.cols, app.rows = 120, 30
	app.showThinking = false
	app.appendToolCardEntryLocked(&toolCardEntry{
		card: markdown.ToolCard{Name: "thinking", Summary: "secret thought 1", Output: "reasoning 1", OutputReasoning: true},
	})
	app.appendToolCardEntryLocked(&toolCardEntry{
		card: markdown.ToolCard{Name: "bash", Summary: "$ rg -n '27|B0' tests/", Output: "BASH_DETAIL_PAYLOAD_1"},
	})
	app.appendToolCardEntryLocked(&toolCardEntry{
		card: markdown.ToolCard{Name: "thinking", Summary: "secret thought 2", Output: "reasoning 2", OutputReasoning: true},
	})
	app.appendToolCardEntryLocked(&toolCardEntry{
		card: markdown.ToolCard{Name: "manage_todo_list", Summary: "3/3 completed", Output: "TODO_DETAIL_PAYLOAD_2"},
	})
	g := app.activityGroups[0]
	g.inspect = true
	app.updateActivityGroupLocked(g)

	// Invariant: hidden thinking cards must never claim a headerLine, and no
	// two cards in a group may share a headerLine.
	seen := make(map[int]string)
	for _, entry := range g.cards {
		if entry.card.Name == "thinking" && !entry.redacted {
			if entry.headerLine != -1 {
				t.Fatalf("hidden thinking card claimed headerLine %d, want -1", entry.headerLine)
			}
			continue
		}
		if entry.headerLine < 0 {
			t.Fatalf("visible tool card %q has invalid headerLine %d", entry.card.Name, entry.headerLine)
		}
		if prev, dup := seen[entry.headerLine]; dup {
			t.Fatalf("duplicate headerLine %d shared by %q and %q", entry.headerLine, prev, entry.card.Name)
		}
		seen[entry.headerLine] = entry.card.Name
	}

	// Clicking each visible tool card must expand its detail output.
	for _, tc := range []struct {
		cardIdx int
		want    string
	}{
		{1, "BASH_DETAIL_PAYLOAD_1"},
		{3, "TODO_DETAIL_PAYLOAD_2"},
	} {
		entry := g.cards[tc.cardIdx]
		docLine := g.startLine + entry.headerLine
		if !app.activateRowLocked(docLine) {
			t.Fatalf("clicking %q at docLine %d returned handled=false", entry.card.Name, docLine)
		}
		got := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
		if !strings.Contains(got, tc.want) {
			t.Fatalf("clicking %q did not expand detail %q; viewport:\n%s", entry.card.Name, tc.want, got)
		}
		// Second click collapses it back.
		docLine = g.startLine + entry.headerLine
		if !app.activateRowLocked(docLine) {
			t.Fatalf("second click on %q at docLine %d returned handled=false", entry.card.Name, docLine)
		}
		got = stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
		if strings.Contains(got, tc.want) {
			t.Fatalf("second click on %q did not collapse detail %q; viewport:\n%s", entry.card.Name, tc.want, got)
		}
	}
	app.mu.Unlock()
}

func TestLiveThinkingShowsSummaryRowOnThinkingDeltaAndEnd(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 30})
	app.mu.Lock()
	app.prefs.RestingMode = restingSummary
	app.mu.Unlock()

	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}`),
	}})
	app.mu.Lock()
	afterStart := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if strings.Contains(afterStart, "· activity ·") {
		t.Fatalf("empty thinking_start must stay deferred before thinking_delta, got:\n%s", afterStart)
	}

	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"Considering the request."}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_end","content":"Considering the request."}}`),
	}})

	app.mu.Lock()
	beforeText := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(beforeText, "· activity ·") || !strings.Contains(beforeText, "1 thought") {
		t.Fatalf("thought summary row must appear once thinking has content/ends, matching Pi Core, got:\n%s", beforeText)
	}

	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hello."}}`),
	}})

	app.mu.Lock()
	afterText := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(afterText, "· activity ·") || !strings.Contains(afterText, "1 thought") || !strings.Contains(afterText, "Hello.") {
		t.Fatalf("expected thought summary row and reply after text_delta, got:\n%s", afterText)
	}
}

func TestCtrlTKeepsSummaryCountAndAppendsNotice(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 30, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.prefs.RestingMode = restingSummary
	app.appendToolCardLocked(markdown.ToolCard{
		Name:            "thinking",
		Summary:         "Check the entry point first.",
		Output:          "Check the entry point first.",
		Status:          "info",
		OutputReasoning: true,
	})
	app.mu.Unlock()

	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	app.mu.Lock()
	collapsed := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(collapsed, "· activity ·") || !strings.Contains(collapsed, "1 thought") {
		t.Fatalf("Ctrl+T in summary mode must keep the 1 thought count row, got:\n%s", collapsed)
	}
	if !strings.Contains(collapsed, "Thinking in activity list: collapsed") {
		t.Fatalf("Ctrl+T must append collapsed notice, got:\n%s", collapsed)
	}

	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	app.mu.Lock()
	reopened := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(reopened, "Thinking in activity list: open") {
		t.Fatalf("second Ctrl+T must append open notice, got:\n%s", reopened)
	}
}
