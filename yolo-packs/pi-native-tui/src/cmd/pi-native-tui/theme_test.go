package main

import (
	"encoding/json"
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

func hexOf(c color.Color) string {
	r, g, b, _ := c.RGBA()
	return fmt.Sprintf("#%02X%02X%02X", r>>8, g>>8, b>>8)
}

func writeUserTheme(t *testing.T, agentDir, name, body string) {
	t.Helper()
	dir := filepath.Join(agentDir, "themes")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name+".json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func writeSettings(t *testing.T, agentDir, body string) {
	t.Helper()
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestResolveThemeValueVarsAndIndex(t *testing.T) {
	vars := map[string]json.RawMessage{
		"base":   json.RawMessage(`"#abc"`),
		"alias":  json.RawMessage(`"base"`),
		"loop":   json.RawMessage(`"loop"`),
		"cube":   json.RawMessage(`196`),
		"gray":   json.RawMessage(`232`),
		"badHex": json.RawMessage(`"#12345G"`),
	}
	cases := []struct {
		raw  string
		want string
		ok   bool
	}{
		{`"#abc"`, "#AABBCC", true},
		{`"#1A2B3C"`, "#1A2B3C", true},
		{`"alias"`, "#AABBCC", true},
		{`"cube"`, "#FF0000", true},
		{`"gray"`, "#080808", true},
		{`9`, "#FF0000", true},
		{`300`, "", false},
		{`""`, "", false},
		{`"loop"`, "", false},
		{`"badHex"`, "", false},
		{`"missing"`, "", false},
	}
	for _, c := range cases {
		got, ok := resolveThemeValue(json.RawMessage(c.raw), vars, 0)
		if ok != c.ok || got != c.want {
			t.Errorf("resolveThemeValue(%s) = %q,%v; want %q,%v", c.raw, got, ok, c.want, c.ok)
		}
	}
}

func TestUserThemeVarsIndirectionAndFallback(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "custom", `{
		"name": "custom",
		"vars": {"accentBlue": "#0000FF", "panel": "#101010", "sel": "#202020"},
		"colors": {
			"accent": "accentBlue",
			"muted": 245,
			"selectedBg": "sel",
			"userMessageBg": "panel",
			"toolPendingBg": "panel",
			"toolSuccessBg": "#003300",
			"toolErrorBg": "#330000"
		}
	}`)
	p, ok := loadThemeByName("custom", dir, true)
	if !ok {
		t.Fatal("custom theme not loaded")
	}
	def := DefaultPalette(true)
	if got := hexOf(p.AccentFg); got != "#0000FF" {
		t.Errorf("AccentFg = %s", got)
	}
	if got := hexOf(p.MutedFg); got != "#8A8A8A" {
		t.Errorf("MutedFg = %s", got)
	}
	if got := hexOf(p.SelectionBg); got != "#202020" {
		t.Errorf("SelectionBg = %s", got)
	}
	if got := hexOf(p.HoverBg); got != "#202020" {
		t.Errorf("HoverBg = %s, want selectedBg", got)
	}
	if got := hexOf(p.UserMessageBg); got != "#101010" {
		t.Errorf("UserMessageBg = %s", got)
	}
	if got := hexOf(p.ToolPendingBg); got != "#101010" {
		t.Errorf("ToolPendingBg = %s", got)
	}
	if got := hexOf(p.ToolSuccessBg); got != "#003300" {
		t.Errorf("ToolSuccessBg = %s", got)
	}
	if got := hexOf(p.ToolErrorBg); got != "#330000" {
		t.Errorf("ToolErrorBg = %s", got)
	}
	// Tokens the file does not set keep the default palette value.
	if hexOf(p.BorderFg) != hexOf(def.BorderFg) {
		t.Errorf("BorderFg not defaulted: %s", hexOf(p.BorderFg))
	}
	if !p.IsDark {
		t.Error("IsDark should follow the requested appearance")
	}
}

func TestBuiltinThemesLoad(t *testing.T) {
	dark, ok := loadThemeByName("dark", "", true)
	if !ok {
		t.Fatal("built-in dark not loaded")
	}
	if got := hexOf(dark.AccentFg); got != "#A798D7" {
		t.Errorf("dark accent = %s", got)
	}
	light, ok := loadThemeByName("light", "", false)
	if !ok {
		t.Fatal("built-in light not loaded")
	}
	if light.IsDark {
		t.Error("light theme should not be dark")
	}
	if got := hexOf(light.AccentFg); got == hexOf(dark.AccentFg) {
		t.Errorf("light accent should differ from dark, got %s", got)
	}
}

// TestBuiltinThemesCarryToolBoxAndDiffTokens checks that the built-in themes
// reach the renderer with the tool box fills and Pi diff tokens, so expanded
// tool cards and line-numbered diffs are not drawn with the fallbacks.
func TestBuiltinThemesCarryToolBoxAndDiffTokens(t *testing.T) {
	for _, name := range []string{"dark", "light"} {
		p, ok := loadThemeByName(name, "", name == "dark")
		if !ok {
			t.Fatalf("built-in %s not loaded", name)
		}
		if p.Tokens.ToolPendingBg == nil || p.Tokens.ToolSuccessBg == nil || p.Tokens.ToolErrorBg == nil {
			t.Errorf("%s: tool box background tokens missing", name)
		}
		if p.Tokens.ToolDiffContext == nil {
			t.Errorf("%s: toolDiffContext token missing", name)
		}
		if got, want := hexOf(p.Tokens.ToolPendingBg), hexOf(p.ToolPendingBg); got != want {
			t.Errorf("%s: token toolPendingBg = %s, palette = %s", name, got, want)
		}
	}
}

func TestMissingThemeFallsBackToDefault(t *testing.T) {
	if _, ok := loadThemeByName("does-not-exist", t.TempDir(), true); ok {
		t.Fatal("missing theme should not load")
	}
	if _, ok := loadThemeByName("../escape", "", true); ok {
		t.Fatal("path-like theme name must be rejected")
	}
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.themeSetting = "does-not-exist"
	app.applyThemeLocked(true)
	if hexOf(app.palette.AccentFg) != hexOf(DefaultPalette(true).AccentFg) {
		t.Errorf("missing theme should fall back to DefaultPalette(true)")
	}
}

func TestThemePairSwitching(t *testing.T) {
	if got := themeNameForAppearance("light/dark-readable", true); got != "dark-readable" {
		t.Errorf("dark half = %q", got)
	}
	if got := themeNameForAppearance("light/dark-readable", false); got != "light" {
		t.Errorf("light half = %q", got)
	}
	if got := themeNameForAppearance("dark-readable", false); got != "dark-readable" {
		t.Errorf("single name = %q", got)
	}

	dir := t.TempDir()
	writeUserTheme(t, dir, "dark-readable", `{"name":"dark-readable","colors":{"accent":"#FF0000"}}`)
	writeUserTheme(t, dir, "light", `{"name":"light","colors":{"accent":"#0000FF"}}`)
	writeSettings(t, dir, `{"theme":"light/dark-readable"}`)

	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: dir})
	if app.themeSetting != "light/dark-readable" {
		t.Fatalf("themeSetting = %q", app.themeSetting)
	}
	if got := hexOf(app.palette.AccentFg); got != "#FF0000" {
		t.Errorf("startup should use dark half, accent = %s", got)
	}
	app.Update(tea.BackgroundColorMsg{Color: lipgloss.Color("#FFFFFF")})
	if app.palette.IsDark {
		t.Fatal("white background should be light")
	}
	if got := hexOf(app.palette.AccentFg); got != "#0000FF" {
		t.Errorf("light background should use light half, accent = %s", got)
	}
	app.Update(tea.BackgroundColorMsg{Color: lipgloss.Color("#000000")})
	if got := hexOf(app.palette.AccentFg); got != "#FF0000" {
		t.Errorf("dark background should switch back, accent = %s", got)
	}
}

func TestThemePickerSelectionPersists(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "custom", `{"name":"custom","colors":{"accent":"#00FF00"}}`)
	writeSettings(t, dir, `{
		"defaultProvider": "anthropic",
		"compaction": {"enabled": true, "reserveTokens": 16384},
		"theme": "dark"
	}`)

	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerTheme})
	if app.picker == nil || app.picker.kind != pickerTheme {
		t.Fatal("/theme picker not opened")
	}
	ids := map[string]bool{}
	for _, it := range app.picker.allItems {
		ids[it.id] = true
	}
	for _, want := range []string{"dark", "light", "custom"} {
		if !ids[want] {
			t.Errorf("picker missing %q", want)
		}
	}

	selectTheme := func(id string) {
		t.Helper()
		idx := -1
		for i, it := range app.picker.filtered {
			if it.id == id {
				idx = i
			}
		}
		if idx < 0 {
			t.Fatalf("picker has no item %q", id)
		}
		app.picker.cursor = idx
		app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	}

	selectTheme("custom")
	if app.picker != nil {
		t.Error("picker should close after selection")
	}
	if app.themeSetting != "custom" || hexOf(app.palette.AccentFg) != "#00FF00" {
		t.Errorf("custom theme not applied: setting=%q accent=%s", app.themeSetting, hexOf(app.palette.AccentFg))
	}
	if got := readThemeSetting(dir); got != "custom" {
		t.Errorf("persisted theme = %q", got)
	}
	assertOtherKeysKept(t, dir)

	// Pair entries from settings appear in the picker and persist as the pair string.
	writeSettings(t, dir, `{"theme":"light/dark"}`)
	app = NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerTheme})
	selectTheme("light/dark")
	if got := readThemeSetting(dir); got != "light/dark" {
		t.Errorf("pair persisted as %q", got)
	}
}

func assertOtherKeysKept(t *testing.T, dir string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if string(m["defaultProvider"]) != `"anthropic"` {
		t.Errorf("defaultProvider lost: %s", m["defaultProvider"])
	}
	var comp map[string]any
	if err := json.Unmarshal(m["compaction"], &comp); err != nil || comp["reserveTokens"] != float64(16384) || comp["enabled"] != true {
		t.Errorf("compaction lost or changed: %s", m["compaction"])
	}
}

func TestWriteThemeSettingNonDestructive(t *testing.T) {
	dir := t.TempDir()
	if err := writeThemeSetting(dir, "dark"); err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := readThemeSetting(dir); got != "dark" {
		t.Errorf("created theme = %q", got)
	}

	bad := filepath.Join(t.TempDir())
	writeSettings(t, bad, `not json`)
	if err := writeThemeSetting(bad, "dark"); err == nil {
		t.Error("invalid settings.json should not be rewritten")
	}
	raw, _ := os.ReadFile(filepath.Join(bad, "settings.json"))
	if string(raw) != "not json" {
		t.Errorf("invalid settings.json was modified: %q", raw)
	}
}

func TestThemeSlashCommandRegistered(t *testing.T) {
	found := false
	for _, c := range builtinSlashCommands() {
		if c.Name == "theme" {
			found = true
		}
	}
	if !found {
		t.Fatal("/theme missing from builtin slash commands")
	}
	ac := computeAutocomplete("/th", nil, t.TempDir())
	var names []string
	for _, it := range ac.Items {
		names = append(names, it.InsertText)
	}
	if !strings.Contains(strings.Join(names, " "), "/theme") {
		t.Errorf("autocomplete for /th = %v", names)
	}
}
