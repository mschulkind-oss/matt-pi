package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

func writeKeybindingsFile(t *testing.T, body string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "keybindings.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestKeybindingDefaultsMatchCoreAndCompatibility(t *testing.T) {
	tbl := loadKeybindingTable(t.TempDir())
	want := map[string][]string{
		kbModelCycleBackward:       {"ctrl+shift+p", "alt+p"},
		kbAltSearch:                {"ctrl+f", "ctrl+shift+f"},
		kbAltPreviousPrompt:        {"alt+pgup", "ctrl+shift+up", "ctrl+up"},
		kbAltNextPrompt:            {"alt+pgdown", "ctrl+shift+down", "ctrl+down"},
		kbAltPageUp:                {"pgup"},
		kbAltPageDown:              {"pgdown"},
		kbAltTop:                   {"ctrl+home"},
		kbAltBottom:                {"ctrl+end"},
		kbInterrupt:                {"esc"},
		kbEditorExternal:           {"ctrl+g"},
		"tui.altScreen.searchNext": {"enter", "ctrl+g"},
	}
	for action, keys := range want {
		got := tbl.specsFor(action)
		if strings.Join(got, ",") != strings.Join(keys, ",") {
			t.Errorf("%s: got %v want %v", action, got, keys)
		}
	}
}

func TestKeybindingDefaultsDisjointWithinScopes(t *testing.T) {
	tbl := loadKeybindingTable(t.TempDir())
	check := func(name string, actions []string) {
		seen := map[string]string{}
		for _, a := range actions {
			for _, k := range tbl.specsFor(a) {
				if other, ok := seen[k]; ok {
					t.Errorf("%s: key %q bound to both %s and %s", name, k, other, a)
				}
				seen[k] = a
			}
		}
	}
	check("dispatched", kbDispatchedActions)
	var alt []string
	for id := range kbDefaultSpecs() {
		if strings.HasPrefix(id, "tui.altScreen.") {
			alt = append(alt, id)
		}
	}
	check("tui.altScreen", alt)
}

func TestNormalizeKeySpec(t *testing.T) {
	cases := map[string]string{
		"shift+ctrl+p": "ctrl+shift+p",
		"Escape":       "esc",
		"pageUp":       "pgup",
		"pageDown":     "pgdown",
		"Ctrl+Alt+X":   "ctrl+alt+x",
		"alt+shift+i":  "alt+shift+i",
	}
	for in, want := range cases {
		got, ok := normalizeKeySpec(in)
		if !ok || got != want {
			t.Errorf("normalizeKeySpec(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	for _, bad := range []string{"", "hyper+x", "ctrl+", "ctrl+notakey"} {
		if _, ok := normalizeKeySpec(bad); ok {
			t.Errorf("normalizeKeySpec(%q) accepted, want rejected", bad)
		}
	}
}

func TestKeybindingOverrides(t *testing.T) {
	dir := writeKeybindingsFile(t, `{
		"$schema": "x",
		"app.tools.expandAll": "ctrl+y",
		"app.editor.external": ["ctrl+e", "alt+e"],
		"app.clear": [],
		"app.nope": "ctrl+z"
	}`)
	tbl := loadKeybindingTable(dir)
	if got := tbl.specsFor(kbToolsExpandAll); len(got) != 1 || got[0] != "ctrl+y" {
		t.Errorf("string override: got %v", got)
	}
	if got := tbl.specsFor(kbEditorExternal); strings.Join(got, ",") != "ctrl+e,alt+e" {
		t.Errorf("array override: got %v", got)
	}
	if got := tbl.specsFor(kbClear); len(got) != 0 {
		t.Errorf("empty array should unbind: got %v", got)
	}
	if len(tbl.warnings) != 1 || !strings.Contains(tbl.warnings[0], "app.nope") {
		t.Errorf("want one unknown-action warning, got %v", tbl.warnings)
	}
	if !tbl.hit("ctrl+e", kbEditorExternal) || tbl.hit("ctrl+g", kbEditorExternal) {
		t.Errorf("hit should follow the override")
	}
}

func TestKeybindingMalformedFallsBackToDefaults(t *testing.T) {
	dir := writeKeybindingsFile(t, `{"app.clear": `)
	tbl := loadKeybindingTable(dir)
	if got := tbl.specsFor(kbClear); len(got) != 1 || got[0] != "ctrl+c" {
		t.Errorf("malformed file should keep defaults, got %v", got)
	}
	if len(tbl.warnings) != 1 {
		t.Errorf("want malformed warning, got %v", tbl.warnings)
	}

	bad := writeKeybindingsFile(t, `{"app.clear": 5, "app.exit": "ctrl+"}`)
	tbl = loadKeybindingTable(bad)
	if got := tbl.specsFor(kbClear); got[0] != "ctrl+c" {
		t.Errorf("invalid type should fall back, got %v", got)
	}
	if got := tbl.specsFor(kbExit); got[0] != "ctrl+d" {
		t.Errorf("invalid key should fall back, got %v", got)
	}
	if len(tbl.warnings) != 2 {
		t.Errorf("want two warnings, got %v", tbl.warnings)
	}
}

func TestMissingKeybindingsFileIsSilent(t *testing.T) {
	tbl := loadKeybindingTable(t.TempDir())
	if len(tbl.warnings) != 0 {
		t.Errorf("missing file should not warn: %v", tbl.warnings)
	}
}

func TestHotkeysPanelReflectsLiveBindings(t *testing.T) {
	dir := writeKeybindingsFile(t, `{"tui.altScreen.search": "ctrl+s", "app.clear": []}`)
	panel := newHotkeysPanel(loadKeybindingTable(dir))
	text := strings.Join(panel.lines, "\n")
	if !strings.Contains(text, "Ctrl+S") {
		t.Errorf("search override missing from /hotkeys:\n%s", text)
	}
	if !strings.Contains(text, "(unbound)") {
		t.Errorf("unbound clear missing from /hotkeys:\n%s", text)
	}
	if strings.Contains(text, "Ctrl+F") {
		t.Errorf("default search key still shown after override:\n%s", text)
	}
}

func TestEditorKeyStringsAreCanonicalBubbleTea(t *testing.T) {
	// Keys from a Bubble Tea press must hit the table without extra normalization.
	press := tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl | tea.ModShift}
	tbl := loadKeybindingTable(t.TempDir())
	if !tbl.hit(press.String(), kbModelCycleBackward) {
		t.Errorf("%q should match model cycle backward", press.String())
	}
}
