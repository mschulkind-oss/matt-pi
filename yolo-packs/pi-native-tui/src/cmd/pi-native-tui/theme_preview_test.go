package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

// Themes used by the preview tests. Each sets distinct accent, heading, and
// user-message colors so a change shows up in the rendered ANSI.
const (
	previewRedTheme  = `{"name":"red","colors":{"accent":"#FF0000","mdHeading":"#FF0000","userMessageText":"#FF0000","text":"#FF0000"}}`
	previewBlueTheme = `{"name":"blue","colors":{"accent":"#0000FF","mdHeading":"#0000FF","userMessageText":"#0000FF","text":"#0000FF"}}`
)

// seedTranscriptLocked adds a user prompt and a markdown reply, as a session would.
func seedTranscriptLocked(app *App) {
	app.appendUserPromptLocked("hello there")
	app.appendTextBlockLocked(true, &textBlock{text: "# Title\n\nSome body text", draw: app.drawMarkdownLocked})
}

func TestThemeSwitchRecolorsTranscriptANSI(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "red", previewRedTheme)
	writeSettings(t, dir, `{"theme":"dark"}`)

	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.mu.Lock()
	seedTranscriptLocked(app)
	before := strings.Join(app.vp.Lines(), "\n")

	app.themeSetting = "red"
	app.applyThemeLocked(true)
	after := strings.Join(app.vp.Lines(), "\n")
	app.mu.Unlock()

	if before == after {
		t.Fatal("switching theme left the transcript ANSI unchanged")
	}
	for _, want := range []string{"\x1b[38;2;255;0;0m"} {
		if !strings.Contains(after, want) {
			t.Errorf("recolored transcript lacks %q", want)
		}
		if strings.Contains(before, want) {
			t.Errorf("transcript before the switch already had %q", want)
		}
	}
}

func TestThemeSwitchKeepsScrollAndLineCount(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "red", previewRedTheme)
	app := NewApp(AppConfig{Columns: 100, Rows: 12, AgentDir: dir})
	app.mu.Lock()
	for i := 0; i < 20; i++ {
		seedTranscriptLocked(app)
	}
	app.vp.ScrollTo(5, app.computeViewportHeightLocked(), true)
	lineCount := app.vp.LineCount()
	top := app.vp.ScrollTop

	app.themeSetting = "red"
	app.applyThemeLocked(true)
	app.mu.Unlock()

	if app.vp.LineCount() != lineCount {
		t.Errorf("line count changed on theme switch: %d -> %d", lineCount, app.vp.LineCount())
	}
	if app.vp.ScrollTop != top {
		t.Errorf("scroll moved on theme switch: %d -> %d", top, app.vp.ScrollTop)
	}
}

// TestThemePickerPreviewsEachHighlightedTheme scrolls the /theme picker and
// checks that every highlighted theme is previewed, then that Esc restores the
// starting theme and leaves settings.json byte-for-byte unchanged.
func TestThemePickerPreviewsEachHighlightedTheme(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "red", previewRedTheme)
	writeUserTheme(t, dir, "blue", previewBlueTheme)
	writeSettings(t, dir, `{"theme":"dark"}`)
	settingsBefore, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}

	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerTheme})
	if app.picker == nil {
		t.Fatal("/theme picker not opened")
	}
	startAccent := hexOf(app.palette.AccentFg)

	wantAccent := map[string]string{"red": "#FF0000", "blue": "#0000FF"}
	seen := map[string]bool{}
	for i := 0; i < len(app.picker.filtered)+2; i++ {
		id := app.picker.highlightedID()
		if want, ok := wantAccent[id]; ok {
			seen[id] = true
			if got := hexOf(app.palette.AccentFg); got != want {
				t.Errorf("highlighting %q previewed accent %s, want %s", id, got, want)
			}
		}
		app.handlePickerKey(keySpecial(tea.KeyDown))
	}
	for id := range wantAccent {
		if !seen[id] {
			t.Errorf("picker never highlighted %q", id)
		}
	}
	if app.themeSetting != "dark" {
		t.Errorf("preview changed themeSetting to %q", app.themeSetting)
	}

	app.handlePickerKey(keySpecial(tea.KeyEscape))
	if app.picker != nil {
		t.Error("Esc should close the picker when no filter is set")
	}
	if app.previewTheme != "" {
		t.Errorf("preview still active after Esc: %q", app.previewTheme)
	}
	if got := hexOf(app.palette.AccentFg); got != startAccent {
		t.Errorf("Esc did not restore the starting theme: accent %s, want %s", got, startAccent)
	}
	settingsAfter, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(settingsAfter) != string(settingsBefore) {
		t.Errorf("Esc modified settings.json:\nbefore: %s\nafter:  %s", settingsBefore, settingsAfter)
	}
}

// TestThemePickerEnterCommitsPreviewedTheme checks that Enter on a previewed
// theme keeps it, clears the preview, and persists it.
func TestThemePickerEnterCommitsPreviewedTheme(t *testing.T) {
	dir := t.TempDir()
	writeUserTheme(t, dir, "red", previewRedTheme)
	writeSettings(t, dir, `{"theme":"dark"}`)

	app := NewApp(AppConfig{Columns: 100, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerTheme})
	for app.picker.highlightedID() != "red" {
		app.handlePickerKey(keySpecial(tea.KeyDown))
	}
	if hexOf(app.palette.AccentFg) != "#FF0000" {
		t.Fatal("red was not previewed before Enter")
	}
	app.handlePickerKey(keySpecial(tea.KeyEnter))
	if app.previewTheme != "" || app.themeSetting != "red" {
		t.Errorf("after Enter: preview=%q setting=%q", app.previewTheme, app.themeSetting)
	}
	if got := readThemeSetting(dir); got != "red" {
		t.Errorf("persisted theme = %q, want red", got)
	}
}
