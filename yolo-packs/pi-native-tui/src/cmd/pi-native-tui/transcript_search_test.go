package main

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

func TestFindTranscriptMatchesCaseInsensitiveAndStripped(t *testing.T) {
	lines := []string{
		"Foo bar foo",
		"\x1b[31mFOO\x1b[0m tail",
		"nothing here",
		"fo",
	}
	got := findTranscriptMatches(lines, "foo")
	want := []transcriptMatch{
		{line: 0, start: 0, end: 3},
		{line: 0, start: 8, end: 11},
		{line: 1, start: 0, end: 3},
	}
	if len(got) != len(want) {
		t.Fatalf("matches = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("match %d = %v, want %v", i, got[i], want[i])
		}
	}
}

func TestFindTranscriptMatchesEmptyInputs(t *testing.T) {
	if m := findTranscriptMatches([]string{"abc"}, ""); m != nil {
		t.Fatalf("empty query matched %v", m)
	}
	if m := findTranscriptMatches(nil, "abc"); m != nil {
		t.Fatalf("empty transcript matched %v", m)
	}
}

func TestStepMatchWrapsBothWays(t *testing.T) {
	s := transcriptSearch{matches: make([]transcriptMatch, 3)}
	s.stepMatch(-1)
	if s.current != 2 {
		t.Fatalf("prev from 0 = %d, want wrap to 2", s.current)
	}
	s.stepMatch(1)
	if s.current != 0 {
		t.Fatalf("next from 2 = %d, want wrap to 0", s.current)
	}
	empty := transcriptSearch{}
	empty.stepMatch(1)
	if empty.current != 0 {
		t.Fatalf("step with no matches moved to %d", empty.current)
	}
}

func TestPromptJumpTargetBounds(t *testing.T) {
	starts := []int{5, 20, 40}
	cases := []struct {
		name string
		top  int
		dir  int
		want int
		ok   bool
	}{
		{"next from top", 0, 1, 5, true},
		{"next from first prompt", 5, 1, 20, true},
		{"next from inside block", 25, 1, 40, true},
		{"next clamps at last", 40, 1, 0, false},
		{"prev clamps at first", 5, -1, 0, false},
		{"prev from first top", 0, -1, 0, false},
		{"prev from prompt start", 20, -1, 5, true},
		{"prev from inside block", 25, -1, 20, true},
		{"prev from past last", 41, -1, 40, true},
	}
	for _, c := range cases {
		got, ok := promptJumpTarget(starts, c.top, c.dir)
		if got != c.want || ok != c.ok {
			t.Errorf("%s: got (%d,%v), want (%d,%v)", c.name, got, ok, c.want, c.ok)
		}
	}
	if _, ok := promptJumpTarget(nil, 0, 1); ok {
		t.Errorf("empty transcript should not jump forward")
	}
	if _, ok := promptJumpTarget(nil, 0, -1); ok {
		t.Errorf("empty transcript should not jump back")
	}
}

func TestParseSearchCommand(t *testing.T) {
	cases := map[string]struct {
		query string
		ok    bool
	}{
		"/search":            {"", true},
		"/search  needle  ":  {"needle", true},
		"/search needle two": {"needle two", true},
		"/searchy":           {"", false},
		"search":             {"", false},
	}
	for in, want := range cases {
		q, ok := parseSearchCommand(strings.TrimSpace(in))
		if q != want.query || ok != want.ok {
			t.Errorf("parseSearchCommand(%q) = (%q,%v), want (%q,%v)", in, q, ok, want.query, want.ok)
		}
	}
}

// searchTestApp returns an App whose transcript holds 60 filler lines with
// "needle" on lines 10, 30 and 50, and the viewport scrolled to the top.
func searchTestApp(t *testing.T) *App {
	t.Helper()
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.mu.Lock()
	defer app.mu.Unlock()
	for i := 0; i < 60; i++ {
		text := "filler line"
		if i == 10 || i == 30 || i == 50 {
			text = "a needle here"
		}
		app.vp.ApplyMutation(viewportAppend(text))
	}
	app.vp.ScrollTo(0, app.computeViewportHeightLocked(), true)
	return app
}

func searchState(app *App) (transcriptSearch, int) {
	app.mu.Lock()
	defer app.mu.Unlock()
	s := app.search
	s.matches = append([]transcriptMatch(nil), app.search.matches...)
	return s, app.vp.ScrollTop
}

func typeSearchQuery(app *App, s string) {
	for _, r := range s {
		app.handleEditorKey(tea.KeyPressMsg{Code: r, Text: string(r)})
	}
}

func TestSearchCtrlFNavigationAndEscCleanup(t *testing.T) {
	app := searchTestApp(t)
	app.handleEditorKey(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	typeSearchQuery(app, "NEEDLE")

	s, _ := searchState(app)
	if !s.active || s.query != "NEEDLE" || len(s.matches) != 3 || s.current != 0 {
		t.Fatalf("after typing: active=%v query=%q matches=%d current=%d", s.active, s.query, len(s.matches), s.current)
	}

	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if s, _ := searchState(app); s.current != 1 {
		t.Fatalf("enter: current=%d, want 1", s.current)
	}
	app.handleEditorKey(tea.KeyPressMsg{Code: 'n', Mod: tea.ModCtrl})
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if s, _ := searchState(app); s.current != 0 {
		t.Fatalf("next wrap: current=%d, want 0", s.current)
	}
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
	if s, _ := searchState(app); s.current != 2 {
		t.Fatalf("shift+enter wrap: current=%d, want 2", s.current)
	}
	app.handleEditorKey(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
	if s, _ := searchState(app); s.current != 1 {
		t.Fatalf("ctrl+p: current=%d, want 1", s.current)
	}

	_, topBeforeEsc := searchState(app)
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEscape})
	s, topAfterEsc := searchState(app)
	if s.active || len(s.matches) != 0 || s.query != "" {
		t.Fatalf("esc did not clear search: %+v", s)
	}
	if topAfterEsc != topBeforeEsc {
		t.Fatalf("esc moved scroll from %d to %d", topBeforeEsc, topAfterEsc)
	}
	if app.editor.Text() != "" {
		t.Fatalf("esc with search open should not write to the editor, got %q", app.editor.Text())
	}
}

func TestSearchCentersActiveMatchAndDisarmsFollow(t *testing.T) {
	app := searchTestApp(t)
	app.handleEditorKey(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	typeSearchQuery(app, "needle")

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.vp.FollowEnd {
		t.Fatalf("FollowEnd should be disarmed while searching")
	}
	vh := app.computeViewportHeightLocked()
	if want := maxInt(0, 10-vh/2); app.vp.ScrollTop != want {
		t.Fatalf("scroll = %d, want centered offset %d (vh=%d)", app.vp.ScrollTop, want, vh)
	}
}

func TestSearchEmptyTranscriptEdgeCases(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.handleEditorKey(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	typeSearchQuery(app, "zzz")
	s, _ := searchState(app)
	if len(s.matches) != 0 || s.query != "zzz" {
		t.Fatalf("empty transcript: matches=%d query=%q", len(s.matches), s.query)
	}
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
	app.mu.Lock()
	bar := ansi.Strip(app.renderSearchBarLocked(80))
	app.mu.Unlock()
	if !strings.Contains(bar, "0 matches") {
		t.Fatalf("bar %q should show 0 matches", bar)
	}
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEscape})
	if s, _ := searchState(app); s.active {
		t.Fatalf("esc did not close search on empty transcript")
	}
}

func TestSearchBarCountDisplay(t *testing.T) {
	app := searchTestApp(t)
	app.handleEditorKey(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	typeSearchQuery(app, "needle")
	app.mu.Lock()
	bar := ansi.Strip(app.renderSearchBarLocked(80))
	app.mu.Unlock()
	if !strings.Contains(bar, "1/3") {
		t.Fatalf("bar %q should show 1/3", bar)
	}
}

func TestSearchSlashCommandOpensWithQuery(t *testing.T) {
	app := searchTestApp(t)
	app.editor.SetText("/search needle")
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	s, _ := searchState(app)
	if !s.active || s.query != "needle" || len(s.matches) != 3 {
		t.Fatalf("/search: active=%v query=%q matches=%d", s.active, s.query, len(s.matches))
	}
	if app.editor.Text() != "" {
		t.Fatalf("/search should clear the editor, got %q", app.editor.Text())
	}
}

func TestHighlightSearchLineKeepsPlainText(t *testing.T) {
	p := DefaultPalette(true)
	out := highlightSearchLine("abc needle xyz", []searchSpan{{start: 4, end: 10, active: true}}, p)
	if ansi.Strip(out) != "abc needle xyz" {
		t.Fatalf("highlight changed text: %q", ansi.Strip(out))
	}
	if !strings.Contains(out, "\x1b[") {
		t.Fatalf("highlight produced no styling: %q", out)
	}
}

func TestPromptJumpKeysClampAtBounds(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.mu.Lock()
	for i := 0; i < 5; i++ {
		app.vp.ApplyMutation(viewportAppend("lead-in line"))
	}
	for i := 0; i < 3; i++ {
		app.appendUserPromptLocked("prompt " + string(rune('a'+i)))
		for j := 0; j < 30; j++ {
			app.vp.ApplyMutation(viewportAppend("reply line"))
		}
	}
	app.vp.ScrollTo(0, app.computeViewportHeightLocked(), true)
	starts := []int{}
	for _, u := range app.userMessages {
		starts = append(starts, u.startLine)
	}
	app.mu.Unlock()

	top := func() int {
		app.mu.Lock()
		defer app.mu.Unlock()
		return app.vp.ScrollTop
	}
	press := func(msg tea.KeyPressMsg, wantTop int, label string) {
		t.Helper()
		app.handleEditorKey(msg)
		if got := top(); got != wantTop {
			t.Fatalf("%s: ScrollTop=%d, want %d", label, got, wantTop)
		}
	}
	nextPrompt := tea.KeyPressMsg{Code: tea.KeyDown, Mod: tea.ModCtrl}
	prevPrompt := tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModCtrl}

	press(nextPrompt, starts[0], "ctrl+down to first prompt")
	press(nextPrompt, starts[1], "ctrl+down to second prompt")
	press(tea.KeyPressMsg{Code: tea.KeyPgDown, Mod: tea.ModAlt}, starts[2], "alt+pgdown to third prompt")
	press(nextPrompt, starts[2], "ctrl+down clamps at last prompt")
	press(prevPrompt, starts[1], "ctrl+up to second prompt")
	press(tea.KeyPressMsg{Code: tea.KeyPgUp, Mod: tea.ModAlt}, starts[0], "alt+pgup to first prompt")
	press(prevPrompt, starts[0], "ctrl+up clamps at first prompt")

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.vp.FollowEnd {
		t.Fatalf("prompt jump should disarm FollowEnd")
	}
}

func TestPromptJumpKeysNoOpOnEmptyTranscript(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyPgDown})
	app.handleEditorKey(tea.KeyPressMsg{Code: tea.KeyPgUp})
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.vp.ScrollTop != 0 {
		t.Fatalf("empty transcript scrolled to %d", app.vp.ScrollTop)
	}
}

func TestSearchViewRendersBarAndHighlight(t *testing.T) {
	app := searchTestApp(t)
	app.handleEditorKey(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	typeSearchQuery(app, "needle")

	raw := app.View().Content
	if content := ansi.Strip(raw); !strings.Contains(content, "1/3") {
		t.Fatalf("view should show the match count 1/3:\n%s", content)
	}
	if !strings.Contains(raw, "\x1b[") {
		t.Fatalf("view should carry highlight styling")
	}
}
