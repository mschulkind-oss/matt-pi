package main

import (
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func scopedTestModels() []rpc.ModelInfo {
	return []rpc.ModelInfo{
		{Provider: "p", ID: "a", Name: "A"},
		{Provider: "p", ID: "b", Name: "B"},
		{Provider: "q", ID: "c", Name: "C"},
	}
}

func TestEnabledModelsPersistAndKeepOtherKeys(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark","defaultProvider":"anthropic"}`)

	if got := readEnabledModels(dir); len(got) != 0 {
		t.Fatalf("missing enabledModels should read empty, got %v", got)
	}
	if err := writeEnabledModels(dir, []string{"p/a", "q/c"}); err != nil {
		t.Fatalf("write: %v", err)
	}
	got := readEnabledModels(dir)
	if len(got) != 2 || got[0] != "p/a" || got[1] != "q/c" {
		t.Fatalf("round trip = %v", got)
	}
	m := readSettingsMap(t, dir)
	if string(m["theme"]) != `"dark"` || string(m["defaultProvider"]) != `"anthropic"` {
		t.Fatalf("other keys lost: %s", m)
	}
	if err := writeEnabledModels(dir, []string{}); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if string(readSettingsMap(t, dir)["enabledModels"]) != "[]" {
		t.Fatalf("clearing must persist an empty array")
	}
	if len(readEnabledModels(dir)) != 0 {
		t.Fatalf("empty array must read as unscoped")
	}

	bad := t.TempDir()
	writeSettings(t, bad, `not json`)
	if err := writeEnabledModels(bad, []string{"p/a"}); err == nil {
		t.Fatal("invalid settings.json must not be rewritten")
	}
}

func TestScopedModelsSlashCommandRegistered(t *testing.T) {
	found := false
	for _, c := range builtinSlashCommands() {
		if c.Name == "scoped-models" {
			found = true
		}
	}
	if !found {
		t.Fatal("/scoped-models missing from builtin slash commands")
	}
	ac := computeAutocomplete("/scoped", nil, t.TempDir())
	var names []string
	for _, it := range ac.Items {
		names = append(names, it.InsertText)
	}
	if !strings.Contains(strings.Join(names, " "), "/scoped-models") {
		t.Errorf("autocomplete for /scoped = %v", names)
	}
}

func TestScopedModelsSlashCommandOpensPicker(t *testing.T) {
	dir := t.TempDir()
	app, cleanup := newTestRPCApp(t, t.TempDir(), dir, func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "get_available_models" {
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_models", "success": true,
				"data": map[string]any{"models": scopedTestModels()},
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("/scoped-models")
	app.mu.Unlock()
	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	if cmd == nil {
		t.Fatal("/scoped-models returned no load command")
	}
	app.Update(cmd())
	deadline := time.After(2 * time.Second)
	for {
		app.mu.Lock()
		ok := app.picker != nil && app.picker.kind == pickerScopedModels
		app.mu.Unlock()
		if ok {
			break
		}
		select {
		case <-deadline:
			t.Fatal("/scoped-models did not open the scoped picker")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestScopedModelsPickerTogglePersists(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark"}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerScopedModels, models: scopedTestModels()})
	if app.picker == nil || app.picker.kind != pickerScopedModels {
		t.Fatal("scoped picker not opened")
	}

	toggle := func(id string) {
		t.Helper()
		app.picker.cursor = -1
		for i, it := range app.picker.filtered {
			if it.id == id {
				app.picker.cursor = i
			}
		}
		if app.picker.cursor < 0 {
			t.Fatalf("picker has no item %q", id)
		}
		app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	}

	// Unscoped means every model is enabled; disabling one scopes the rest in-session
	// without rewriting settings.json until Ctrl+S (app.models.save) is pressed.
	toggle("q/c")
	if app.picker == nil {
		t.Fatal("picker must stay open after toggling")
	}
	if !app.picker.scopedDirty {
		t.Fatal("toggling must mark scoped models dirty before Ctrl+S")
	}
	if got := readEnabledModels(dir); len(got) != 0 {
		t.Fatalf("session-only toggle must not write settings.json before Ctrl+S, got %v", got)
	}
	app.handlePickerKey(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if app.picker.scopedDirty {
		t.Fatal("Ctrl+S must clear scopedDirty")
	}
	if got := readEnabledModels(dir); strings.Join(got, ",") != "p/a,p/b" {
		t.Fatalf("after disabling q/c and Ctrl+S persisted %v", got)
	}
	toggle("p/a")
	app.handlePickerKey(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if got := readEnabledModels(dir); strings.Join(got, ",") != "p/b" {
		t.Fatalf("after disabling p/a and Ctrl+S persisted %v", got)
	}
	// Re-enabling everything returns to unscoped.
	toggle("p/a")
	toggle("q/c")
	app.handlePickerKey(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if got := readEnabledModels(dir); len(got) != 0 {
		t.Fatalf("all enabled should persist unscoped, got %v", got)
	}
	if !strings.Contains(strings.Join(pickerTitles(app), "\n"), "[x] p/a") {
		t.Fatalf("picker should show enabled state: %v", pickerTitles(app))
	}
}

func TestScopedModelsPickerCanClearLastAndFallsBackToUnscopedCycling(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"enabledModels":["p/a"]}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerScopedModels, models: scopedTestModels()})
	for i, it := range app.picker.filtered {
		if it.id == "p/a" {
			app.picker.cursor = i
		}
	}
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if len(app.picker.scopedEnabled) != 0 || !app.picker.scopedExplicit {
		t.Fatalf("disabling last model should leave 0 enabled in picker, got enabled=%v explicit=%v", app.picker.scopedEnabled, app.picker.scopedExplicit)
	}
	// Session cycling falls back to unscoped when 0 models are enabled (matching Pi Core).
	app.mu.Lock()
	active := app.activeEnabledModelsLocked()
	app.mu.Unlock()
	if len(active) != 0 {
		t.Fatalf("0 enabled models should fall back to unscoped for session cycling, got %v", active)
	}
	// settings.json stays unchanged until Ctrl+S.
	if got := readEnabledModels(dir); strings.Join(got, ",") != "p/a" {
		t.Fatalf("before Ctrl+S settings.json should stay [p/a], got %v", got)
	}
}

func pickerTitles(app *App) []string {
	var out []string
	for _, it := range app.picker.allItems {
		out = append(out, it.title)
	}
	return out
}

// scopedCycleHandler answers the RPCs cycling uses and records set_model calls.
func scopedCycleHandler(setModel chan<- string, cycled chan<- struct{}, cur string) func(msg map[string]any, writeResp func(any)) {
	return func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "cycle_model":
			cycled <- struct{}{}
			writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "cycle_model", "success": true, "data": nil})
		case "get_available_models":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_models", "success": true,
				"data": map[string]any{"models": scopedTestModels()},
			})
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{"thinkingLevel": "off", "model": map[string]any{"id": cur, "provider": "p"}},
			})
		case "set_model":
			provider, _ := msg["provider"].(string)
			modelID, _ := msg["modelId"].(string)
			setModel <- provider + "/" + modelID
			writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "set_model", "success": true})
		}
	}
}

func TestCtrlPCyclesWithinEnabledModels(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"enabledModels":["p/a","q/c"]}`)
	setModel := make(chan string, 1)
	cycled := make(chan struct{}, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), dir, scopedCycleHandler(setModel, cycled, "a"))
	defer cleanup()

	app.mu.Lock()
	app.sessionState.Model = &rpc.ModelInfo{Provider: "p", ID: "a"}
	app.mu.Unlock()
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("Ctrl+P returned no command")
	}
	app.Update(cmd())
	select {
	case got := <-setModel:
		if got != "q/c" {
			t.Fatalf("Ctrl+P from p/a must skip out-of-scope p/b and pick q/c, got %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Ctrl+P did not set a scoped model")
	}
	select {
	case <-cycled:
		t.Fatal("scoped Ctrl+P must not use the unscoped cycle_model RPC")
	default:
	}
}

func TestCtrlShiftPCyclesBackwardWithinEnabledModels(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"enabledModels":["p/a","q/c"]}`)
	setModel := make(chan string, 1)
	cycled := make(chan struct{}, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), dir, scopedCycleHandler(setModel, cycled, "c"))
	defer cleanup()

	app.mu.Lock()
	app.sessionState.Model = &rpc.ModelInfo{Provider: "q", ID: "c"}
	app.mu.Unlock()
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl | tea.ModShift})
	if cmd == nil {
		t.Fatal("Ctrl+Shift+P returned no command")
	}
	app.Update(cmd())
	select {
	case got := <-setModel:
		if got != "p/a" {
			t.Fatalf("Ctrl+Shift+P from q/c must pick p/a, got %q", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Ctrl+Shift+P did not set a scoped model")
	}
}
