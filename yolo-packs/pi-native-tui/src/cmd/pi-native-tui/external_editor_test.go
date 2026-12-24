package main

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

// syncExecProcess stands in for tea.ExecProcess: it runs the editor to
// completion right away and hands back the callback message, so a test can
// feed it straight into Update the way the Bubble Tea program would.
func syncExecProcess(cmd *exec.Cmd, fn tea.ExecCallback) tea.Cmd {
	err := cmd.Run()
	return func() tea.Msg { return fn(err) }
}

// withSyncEditor swaps in the synchronous runner for the duration of a test.
func withSyncEditor(t *testing.T) {
	t.Helper()
	prev := execEditorProcess
	execEditorProcess = syncExecProcess
	t.Cleanup(func() { execEditorProcess = prev })
}

func ctrlKey(r rune) tea.KeyPressMsg {
	return tea.KeyPressMsg{Code: r, Mod: tea.ModCtrl}
}

// runEditorKey presses Ctrl+G, runs the returned command, and feeds the
// resulting message back into Update. It returns the temp file path the editor
// was given.
func runEditorKey(t *testing.T, app *App) string {
	t.Helper()
	_, cmd := app.Update(ctrlKey('g'))
	if cmd == nil {
		t.Fatal("Ctrl+G must return an editor command")
	}
	msg := cmd()
	done, ok := msg.(externalEditorDoneMsg)
	if !ok {
		t.Fatalf("editor command returned %T, want externalEditorDoneMsg", msg)
	}
	app.Update(done)
	return done.path
}

func TestResolveEditorArgvPrecedence(t *testing.T) {
	env := func(vals map[string]string) func(string) string {
		return func(k string) string { return vals[k] }
	}
	cases := []struct {
		name string
		env  map[string]string
		want []string
	}{
		{"visual wins", map[string]string{"VISUAL": "code --wait", "EDITOR": "nano"}, []string{"code", "--wait"}},
		{"editor fallback", map[string]string{"EDITOR": "nano"}, []string{"nano"}},
		{"vi default", map[string]string{}, []string{"vi"}},
		{"blank visual skipped", map[string]string{"VISUAL": "  ", "EDITOR": "nano"}, []string{"nano"}},
	}
	for _, c := range cases {
		got := resolveEditorArgv(env(c.env))
		if strings.Join(got, " ") != strings.Join(c.want, " ") {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestCtrlGRoundTripLoadsEditedText(t *testing.T) {
	withSyncEditor(t)
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	typeText(app, "draft")

	// The stub editor checks the temp file holds the draft, then rewrites it.
	app.editorArgv = func() []string {
		return []string{"sh", "-c", `test "$(cat "$1")" = draft && printf 'edited line one\nline two\n' > "$1"`, "sh"}
	}
	path := runEditorKey(t, app)

	if got := editorText(app); got != "edited line one\nline two" {
		t.Fatalf("editor text = %q, want the edited file contents", got)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("temp file %s must be removed, stat err=%v", path, err)
	}
}

func TestCtrlGNonZeroExitKeepsEditorText(t *testing.T) {
	withSyncEditor(t)
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	typeText(app, "keep me")

	app.editorArgv = func() []string {
		return []string{"sh", "-c", `printf 'clobbered' > "$1"; exit 3`, "sh"}
	}
	path := runEditorKey(t, app)

	if got := editorText(app); got != "keep me" {
		t.Fatalf("editor text = %q, want prior text kept after non-zero exit", got)
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "unchanged") {
		t.Fatalf("notice = %q, want an 'unchanged' failure notice", notice)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("temp file must be removed after failed edit, stat err=%v", err)
	}
}

func TestCtrlGMissingEditorFallsBack(t *testing.T) {
	withSyncEditor(t)
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	typeText(app, "still here")

	app.editorArgv = func() []string { return []string{"/nonexistent/pi-editor-xyz"} }
	path := runEditorKey(t, app)

	if got := editorText(app); got != "still here" {
		t.Fatalf("editor text = %q, want prior text kept when editor cannot start", got)
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "External editor failed") {
		t.Fatalf("notice = %q, want a failure notice", notice)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("temp file must be removed when editor cannot start, stat err=%v", err)
	}
}

func TestCtrlGSetupFailureNoticeWithoutEditor(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Update(externalEditorDoneMsg{err: errors.New("create temp file: boom")})
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "boom") {
		t.Fatalf("setup failure must surface a notice, got %q", notice)
	}
}
