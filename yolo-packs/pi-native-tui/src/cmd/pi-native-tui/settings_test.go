package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func readSettingsMap(t *testing.T, agentDir string) map[string]json.RawMessage {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		t.Fatalf("read settings.json: %v", err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("settings.json not JSON: %v", err)
	}
	return m
}

func TestReadLocalSettingsDefaultsAndValues(t *testing.T) {
	if got := readLocalSettings(t.TempDir()); got != defaultLocalSettings() {
		t.Fatalf("absent settings.json = %+v, want defaults %+v", got, defaultLocalSettings())
	}
	dir := t.TempDir()
	writeSettings(t, dir, `{"hideThinkingBlock":true,"quietStartup":true,"doubleEscapeAction":"fork"}`)
	got := readLocalSettings(dir)
	if !got.HideThinking || !got.QuietStartup || got.DoubleEscapeAction != doubleEscapeFork {
		t.Fatalf("parsed settings = %+v", got)
	}
	writeSettings(t, dir, `{"doubleEscapeAction":"bogus"}`)
	if got := readLocalSettings(dir); got.DoubleEscapeAction != doubleEscapeTree {
		t.Fatalf("invalid doubleEscapeAction must fall back to tree, got %q", got.DoubleEscapeAction)
	}
}

func TestNextDoubleEscapeActionCycles(t *testing.T) {
	want := map[string]string{doubleEscapeTree: doubleEscapeFork, doubleEscapeFork: doubleEscapeNone, doubleEscapeNone: doubleEscapeTree}
	for cur, next := range want {
		if got := nextDoubleEscapeAction(cur); got != next {
			t.Fatalf("next(%q) = %q, want %q", cur, got, next)
		}
	}
}

func TestWriteSettingValuePreservesOtherKeys(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark","quietStartup":false}`)
	if err := writeSettingValue(dir, "quietStartup", true); err != nil {
		t.Fatalf("writeSettingValue: %v", err)
	}
	m := readSettingsMap(t, dir)
	if string(m["theme"]) != `"dark"` || string(m["quietStartup"]) != "true" {
		t.Fatalf("settings after write = %v", m)
	}
}

func TestWriteSettingValueRefusesInvalidJSON(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `not json`)
	if err := writeSettingValue(dir, "quietStartup", true); err == nil {
		t.Fatalf("invalid settings.json must not be rewritten")
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "settings.json"))
	if strings.TrimSpace(string(raw)) != "not json" {
		t.Fatalf("invalid settings.json was modified: %q", raw)
	}
}

func doubleEscApp(t *testing.T, action string) *App {
	t.Helper()
	dir := t.TempDir()
	if action != "" {
		writeSettings(t, dir, `{"doubleEscapeAction":"`+action+`"}`)
	}
	return NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
}

func TestDoubleEscapeTreeOpensTreePicker(t *testing.T) {
	app := doubleEscApp(t, "tree")
	_, first := app.Update(keySpecial(tea.KeyEscape))
	if first != nil {
		t.Fatalf("single Esc on empty editor must not open a picker")
	}
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd == nil {
		t.Fatalf("double Esc with tree action returned no command")
	}
	msg, ok := cmd().(pickerLoadedMsg)
	if !ok || msg.kind != pickerTree {
		t.Fatalf("double Esc command = %#v, want pickerTree load", msg)
	}
}

func TestDoubleEscapeForkOpensForkPicker(t *testing.T) {
	app := doubleEscApp(t, "fork")
	app.Update(keySpecial(tea.KeyEscape))
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd == nil {
		t.Fatalf("double Esc with fork action returned no command")
	}
	msg, ok := cmd().(pickerLoadedMsg)
	if !ok || msg.kind != pickerFork {
		t.Fatalf("double Esc command = %#v, want pickerFork load", msg)
	}
}

func TestDoubleEscapeNoneDoesNothing(t *testing.T) {
	app := doubleEscApp(t, "none")
	app.Update(keySpecial(tea.KeyEscape))
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd != nil {
		t.Fatalf("double Esc with none action must not dispatch, got a command")
	}
}

func TestDoubleEscapeDefaultIsTree(t *testing.T) {
	app := doubleEscApp(t, "")
	app.Update(keySpecial(tea.KeyEscape))
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd == nil {
		t.Fatalf("default doubleEscapeAction must be tree")
	}
}

func TestDoubleEscapeWindowExpires(t *testing.T) {
	app := doubleEscApp(t, "tree")
	app.Update(keySpecial(tea.KeyEscape))
	app.mu.Lock()
	app.lastEscAt = time.Now().Add(-2 * doubleEscapeWindow)
	app.mu.Unlock()
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd != nil {
		t.Fatalf("Esc outside the %v window must not count as double-escape", doubleEscapeWindow)
	}
}

func TestDoubleEscapeIgnoredWhenEditorHasText(t *testing.T) {
	app := doubleEscApp(t, "tree")
	app.mu.Lock()
	app.editor.SetText("draft")
	app.mu.Unlock()
	app.Update(keySpecial(tea.KeyEscape))
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd != nil {
		t.Fatalf("Esc Esc with text in the editor must not dispatch")
	}
}

func openSettingsPicker(app *App) {
	app.mu.Lock()
	defer app.mu.Unlock()
	app.picker = newPickerOverlay(pickerSettings, "Settings", buildSettingsPickerItems(rpc.SessionState{}, app.prefs), 100, 30, true)
}

func TestSettingsItemsIncludeNewToggles(t *testing.T) {
	items := buildSettingsPickerItems(rpc.SessionState{}, localSettings{DoubleEscapeAction: doubleEscapeFork})
	seen := map[string]string{}
	for _, it := range items {
		seen[it.setting] = it.desc
	}
	if seen["hideThinking"] != "false" {
		t.Fatalf("Hide Thinking item = %q, want false", seen["hideThinking"])
	}
	if seen["doubleEscapeAction"] != doubleEscapeFork {
		t.Fatalf("Double-Escape Action item = %q", seen["doubleEscapeAction"])
	}
	if seen["quietStartup"] != "false" {
		t.Fatalf("Quiet Startup item = %q, want false", seen["quietStartup"])
	}
}

func TestSettingsHideThinkingTogglePersistsAndHonorsRuntime(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark"}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	if !app.showThinking {
		t.Fatalf("thinking must be shown by default")
	}
	openSettingsPicker(app)

	app.mu.Lock()
	app.handleSettingSelectionLocked("hideThinking")
	hidden, shown := app.prefs.HideThinking, app.showThinking
	app.mu.Unlock()
	if !hidden || shown {
		t.Fatalf("after toggle prefs.HideThinking=%v showThinking=%v", hidden, shown)
	}
	m := readSettingsMap(t, dir)
	if string(m["hideThinkingBlock"]) != "true" || string(m["theme"]) != `"dark"` {
		t.Fatalf("settings.json after toggle = %v", m)
	}
	reopened := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	if reopened.showThinking {
		t.Fatalf("persisted hideThinkingBlock=true must hide thinking on startup")
	}
}

func TestSettingsDoubleEscapeActionCyclesAndPersists(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	openSettingsPicker(app)
	for _, w := range []string{doubleEscapeFork, doubleEscapeNone, doubleEscapeTree} {
		app.mu.Lock()
		app.handleSettingSelectionLocked("doubleEscapeAction")
		got := app.prefs.DoubleEscapeAction
		app.mu.Unlock()
		if got != w {
			t.Fatalf("doubleEscapeAction = %q, want %q", got, w)
		}
		m := readSettingsMap(t, dir)
		if string(m["doubleEscapeAction"]) != `"`+w+`"` {
			t.Fatalf("settings.json doubleEscapeAction = %s, want %q", m["doubleEscapeAction"], w)
		}
	}

	app.mu.Lock()
	app.picker = nil
	app.prefs.DoubleEscapeAction = doubleEscapeFork
	app.mu.Unlock()
	app.Update(keySpecial(tea.KeyEscape))
	_, cmd := app.Update(keySpecial(tea.KeyEscape))
	if cmd == nil {
		t.Fatalf("Esc Esc after switching to fork returned no command")
	}
	if msg, ok := cmd().(pickerLoadedMsg); !ok || msg.kind != pickerFork {
		t.Fatalf("Esc Esc after fork toggle = %#v", msg)
	}
}

func TestSettingsQuietStartupTogglePersistsAndShrinksHeader(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	app.mu.Lock()
	verbose := len(app.renderWelcomeHeaderLocked(100, app.palette))
	app.mu.Unlock()

	openSettingsPicker(app)
	app.mu.Lock()
	app.handleSettingSelectionLocked("quietStartup")
	quiet := app.prefs.QuietStartup
	quietLines := len(app.renderWelcomeHeaderLocked(100, app.palette))
	app.mu.Unlock()

	if !quiet {
		t.Fatalf("quietStartup toggle did not set prefs.QuietStartup")
	}
	if quietLines >= verbose || quietLines == 0 {
		t.Fatalf("quiet header has %d lines, verbose has %d", quietLines, verbose)
	}
	if string(readSettingsMap(t, dir)["quietStartup"]) != "true" {
		t.Fatalf("quietStartup not persisted")
	}
}
