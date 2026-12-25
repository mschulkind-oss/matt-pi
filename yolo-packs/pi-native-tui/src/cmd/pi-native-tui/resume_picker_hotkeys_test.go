package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func resumeTestSessions() []rpc.SessionInfo {
	now := time.Now()
	return []rpc.SessionInfo{
		{Path: "/s/a.jsonl", ID: "a", Name: "Alpha work", FirstMessage: "hello alpha", Timestamp: "2026-12-20T10:00:00Z", Modified: now},
		{Path: "/s/b.jsonl", ID: "b", FirstMessage: "beta question", Timestamp: "2026-12-20T09:00:00Z", Modified: now.Add(-time.Minute)},
		{Path: "/s/c.jsonl", ID: "c", Name: "Gamma", FirstMessage: "gamma", Timestamp: "2026-12-20T08:00:00Z", Modified: now.Add(-2 * time.Minute)},
	}
}

func newResumeTestPicker(activePath string) *pickerOverlay {
	items := buildResumePickerItems(resumeTestSessions(), resumeScopeCurrent)
	p := newPickerOverlay(pickerResume, "Resume Session", items, 120, 40, true)
	p.activePath = activePath
	return p
}

func resumeKey(code rune) tea.KeyPressMsg { return tea.KeyPressMsg{Code: code, Text: string(code)} }

func resumeHighlightedPath(p *pickerOverlay) string {
	if p.cursor < 0 || p.cursor >= len(p.filtered) || p.filtered[p.cursor].session == nil {
		return ""
	}
	return p.filtered[p.cursor].session.Path
}

func TestResumeCtrlNTogglesNamedOnlyWithoutMovingCursor(t *testing.T) {
	p := newResumeTestPicker("")
	p.Update(ctrlKey('n'))
	if !p.namedOnly {
		t.Fatal("ctrl+n must turn on the named-only filter")
	}
	if got := pickerRowCount(p); got != 2 {
		t.Fatalf("named-only rows = %d, want 2 (Alpha work, Gamma)", got)
	}
	if got := resumeHighlightedPath(p); got != "/s/a.jsonl" {
		t.Fatalf("ctrl+n moved the highlight to %q, want /s/a.jsonl", got)
	}

	p.Update(ctrlKey('n'))
	if p.namedOnly || pickerRowCount(p) != 3 {
		t.Fatalf("second ctrl+n must restore all rows, namedOnly=%v rows=%d", p.namedOnly, pickerRowCount(p))
	}

	// Plain down still moves the cursor on /resume.
	p.Update(tea.KeyPressMsg{Code: tea.KeyDown})
	if got := resumeHighlightedPath(p); got != "/s/b.jsonl" {
		t.Fatalf("down moved highlight to %q, want /s/b.jsonl", got)
	}
}

func TestResumeCtrlRRenamesThroughRequest(t *testing.T) {
	p := newResumeTestPicker("")

	p.Update(ctrlKey('r'))
	if !p.renaming || p.renameInput != "Alpha work" {
		t.Fatalf("ctrl+r must open rename prefilled with the name, renaming=%v input=%q", p.renaming, p.renameInput)
	}
	if _, closed, _ := p.Update(tea.KeyPressMsg{Code: tea.KeyEscape}); closed || p.renaming || p.request != nil {
		t.Fatalf("esc in rename must cancel back to the list: closed=%v renaming=%v request=%+v", closed, p.renaming, p.request)
	}

	p.Update(ctrlKey('r'))
	for range len("Alpha work") {
		p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace})
	}
	if p.query != "" {
		t.Fatalf("typing in rename must not change the search query, query=%q", p.query)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if p.request != nil || p.renaming {
		t.Fatalf("empty rename must be a no-op: request=%+v renaming=%v", p.request, p.renaming)
	}

	p.Update(ctrlKey('r'))
	for range len("Alpha work") { // the prompt is prefilled with the current name
		p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace})
	}
	for _, r := range "New name" {
		p.Update(resumeKey(r))
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if p.request == nil || p.request.kind != resumeReqRename || p.request.path != "/s/a.jsonl" || p.request.name != "New name" {
		t.Fatalf("enter must request a rename of /s/a.jsonl to %q, got %+v", "New name", p.request)
	}
}

func TestResumeCtrlDConfirmsDeleteAndGuardsActiveSession(t *testing.T) {
	p := newResumeTestPicker("/s/a.jsonl")

	p.Update(ctrlKey('d'))
	if p.confirmDelete != "" || !strings.Contains(p.notice, "Cannot delete the currently active session") {
		t.Fatalf("active session must be refused inline: confirm=%q notice=%q", p.confirmDelete, p.notice)
	}

	p.Update(tea.KeyPressMsg{Code: tea.KeyDown})
	p.Update(ctrlKey('d'))
	if p.confirmDelete != "/s/b.jsonl" {
		t.Fatalf("ctrl+d must arm confirmation for /s/b.jsonl, got %q", p.confirmDelete)
	}
	p.Update(resumeKey('x'))
	if p.query != "" || p.confirmDelete != "/s/b.jsonl" {
		t.Fatalf("other keys must be ignored while confirming: query=%q confirm=%q", p.query, p.confirmDelete)
	}
	if _, closed, _ := p.Update(tea.KeyPressMsg{Code: tea.KeyEscape}); closed || p.confirmDelete != "" || p.request != nil {
		t.Fatalf("esc must cancel confirmation without closing: closed=%v confirm=%q", closed, p.confirmDelete)
	}

	p.Update(ctrlKey('d'))
	p.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if p.request == nil || p.request.kind != resumeReqDelete || p.request.path != "/s/b.jsonl" {
		t.Fatalf("enter must request deletion of /s/b.jsonl, got %+v", p.request)
	}
}

func TestResumeTabRequestsScopeToggleKeepingFilters(t *testing.T) {
	p := newResumeTestPicker("")
	for _, r := range "alpha" {
		p.Update(resumeKey(r))
	}
	p.Update(ctrlKey('n'))

	p.Update(tea.KeyPressMsg{Code: tea.KeyTab})
	if p.request == nil || p.request.kind != resumeReqScope || p.request.scope != resumeScopeAll {
		t.Fatalf("tab from current folder must request all folders, got %+v", p.request)
	}
	if p.query != "alpha" || !p.namedOnly {
		t.Fatalf("scope toggle must keep query and named filter: query=%q namedOnly=%v", p.query, p.namedOnly)
	}
}

func writeResumeFixture(t *testing.T, path, header string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	msg := `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-20T10:00:01Z","message":{"role":"user","content":"hi there"}}`
	if err := os.WriteFile(path, []byte(header+"\n"+msg+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// runPickerCmd runs cmd and feeds each resulting message back into the app
// until no follow-up command remains (for example: action, then reload).
func runPickerCmd(t *testing.T, app *App, cmd tea.Cmd) {
	t.Helper()
	if cmd == nil {
		t.Fatal("expected a command from the picker")
	}
	for steps := 0; cmd != nil; steps++ {
		if steps > 5 {
			t.Fatal("picker command chain did not settle")
		}
		_, cmd = app.Update(cmd())
	}
}

func TestResumeHotkeysThroughAppRenameDeleteAndScope(t *testing.T) {
	agentDir := t.TempDir()
	ws := filepath.Join(agentDir, "ws")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatal(err)
	}
	sessDir, err := rpc.DefaultSessionDir(ws, agentDir)
	if err != nil {
		t.Fatal(err)
	}
	header := func(id, cwd string) string {
		return `{"type":"session","id":"` + id + `","timestamp":"2026-12-20T10:00:00Z","cwd":"` + cwd + `"}`
	}
	keep := filepath.Join(sessDir, "keep.jsonl")
	doomed := filepath.Join(sessDir, "doomed.jsonl")
	writeResumeFixture(t, keep, header("keep", ws))
	writeResumeFixture(t, doomed, header("doomed", ws))
	other := filepath.Join(agentDir, "sessions", "--elsewhere--", "other.jsonl")
	writeResumeFixture(t, other, header("other", "/elsewhere"))

	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: agentDir, WorkspaceDir: ws})
	sessions, err := rpc.ListSessions(ws, agentDir)
	if err != nil {
		t.Fatal(err)
	}
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerResume, sessions: sessions, resumeScope: resumeScopeCurrent})
	if app.picker == nil || len(app.picker.allItems) != 2 {
		t.Fatalf("current-folder picker must list 2 sessions, picker=%v", app.picker)
	}

	// Rename the highlighted session (the first row) and expect the file to
	// carry a session_info entry and the list to show the new name.
	app.picker.cursor = 0
	renamePath := app.picker.filtered[0].session.Path
	app.handlePickerKey(ctrlKey('r'))
	for _, r := range "Renamed" {
		app.handlePickerKey(resumeKey(r))
	}
	runPickerCmd(t, app, app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter}))
	data, err := os.ReadFile(renamePath)
	if err != nil || !strings.Contains(string(data), `"type":"session_info"`) || !strings.Contains(string(data), `"name":"Renamed"`) {
		t.Fatalf("rename did not append session_info to %s: err=%v data=%q", renamePath, err, data)
	}
	if app.picker == nil || app.picker.highlightedID() != renamePath || app.picker.filtered[app.picker.cursor].title != "Renamed" {
		t.Fatalf("after rename the picker must keep the renamed session highlighted")
	}

	// Delete the other session: confirm then Enter removes it and reloads.
	app.picker.selectID(doomed)
	app.handlePickerKey(ctrlKey('d'))
	runPickerCmd(t, app, app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter}))
	if _, err := os.Stat(doomed); !os.IsNotExist(err) {
		t.Fatalf("delete did not remove %s: %v", doomed, err)
	}
	if app.picker == nil || len(app.picker.allItems) != 1 {
		t.Fatalf("picker must reload without the deleted session")
	}

	// Tab widens to all folders and picks up the other folder's session.
	runPickerCmd(t, app, app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyTab}))
	if app.picker == nil || app.picker.resumeScope != resumeScopeAll || len(app.picker.allItems) != 2 {
		t.Fatalf("tab must switch to all folders with both sessions, scope=%v items=%d", app.picker.resumeScope, len(app.picker.allItems))
	}
	if !strings.Contains(app.picker.allItems[0].desc+app.picker.allItems[1].desc, "elsewhere") &&
		!strings.Contains(app.picker.allItems[0].filterVal+app.picker.allItems[1].filterVal, "/elsewhere") {
		t.Fatalf("all-folder rows must show the session cwd")
	}
}
