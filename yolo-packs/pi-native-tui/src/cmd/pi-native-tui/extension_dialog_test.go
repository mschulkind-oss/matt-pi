package main

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// recvFrames collects the frames the peer receives over a short window. The
// responses are written to a pipe asynchronously, so an immediate read can
// miss them.
func recvFrames(frames <-chan map[string]any) []map[string]any {
	var out []map[string]any
	timer := time.NewTimer(200 * time.Millisecond)
	defer timer.Stop()
	for {
		select {
		case f := <-frames:
			out = append(out, f)
		case <-timer.C:
			return out
		}
	}
}

// dialogResponses returns the extension_ui_response frames recorded for id.
func dialogResponses(frames []map[string]any, id string) []map[string]any {
	var out []map[string]any
	for _, f := range frames {
		if f["type"] == "extension_ui_response" && f["id"] == id {
			out = append(out, f)
		}
	}
	return out
}

// dialogBox renders the top dialog at a fixed size and strips ANSI codes.
func dialogBox(t *testing.T, app *App, cols, rows int) string {
	t.Helper()
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.dialogs) == 0 {
		t.Fatal("expected an open dialog")
	}
	box, _ := app.layoutDialog(app.dialogs[len(app.dialogs)-1], cols, rows)
	return stripTestANSI(box)
}

func TestSelectDigitAnswersOptionImmediately(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "s1", Method: "select", Title: "Pick", Options: []string{"alpha", "beta", "gamma"}})
	app.Update(tea.KeyPressMsg{Code: '2', Text: "2"})
	drainSendCh(app)

	got := dialogResponses(recvFrames(frames), "s1")
	if len(got) != 1 || got[0]["value"] != "beta" {
		t.Fatalf("digit 2 must answer with the second option immediately, got %+v", got)
	}
	app.mu.Lock()
	open := len(app.dialogs)
	app.mu.Unlock()
	if open != 0 {
		t.Fatalf("answered dialog must close, %d still open", open)
	}
}

func TestSelectOutOfRangeDigitDoesNothing(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "s2", Method: "select", Title: "Pick", Options: []string{"alpha", "beta"}})
	app.Update(tea.KeyPressMsg{Code: '9', Text: "9"})
	drainSendCh(app)

	if got := dialogResponses(recvFrames(frames), "s2"); len(got) != 0 {
		t.Fatalf("digit 9 with two options must not answer, got %+v", got)
	}
	app.mu.Lock()
	open := len(app.dialogs)
	app.mu.Unlock()
	if open != 1 {
		t.Fatalf("dialog must stay open after an out-of-range digit, %d open", open)
	}
}

func TestSelectOptionDescriptionLinesRenderAndAnswerWholeString(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	opt := "Alpha\nFirst detail line\nSecond detail"
	app.handleUIRequest(rpc.UIRequest{
		ID:      "s3",
		Method:  "select",
		Title:   "Choose\nSecond title line",
		Options: []string{opt, "beta"},
	})

	box := dialogBox(t, app, 80, 24)
	for _, want := range []string{"Choose", "Second title line", "Alpha", "First detail line", "Second detail", "1-9 select"} {
		if !strings.Contains(box, want) {
			t.Fatalf("dialog must show %q, got:\n%s", want, box)
		}
	}

	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	drainSendCh(app)
	got := dialogResponses(recvFrames(frames), "s3")
	if len(got) != 1 || got[0]["value"] != opt {
		t.Fatalf("answer must be the whole option string including its extra lines, got %+v", got)
	}
}

func TestSelectListKeepsSelectedOptionVisibleInShortTerminal(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()

	var opts []string
	for i := 1; i <= 12; i++ {
		opts = append(opts, "Option "+string(rune('A'+i-1))+"\nDescription line for option "+string(rune('A'+i-1)))
	}
	app.handleUIRequest(rpc.UIRequest{ID: "s4", Method: "select", Title: "Long", Options: opts})
	for i := 0; i < 11; i++ {
		app.Update(tea.KeyPressMsg{Code: tea.KeyDown})
	}

	const rows = 14
	box := dialogBox(t, app, 80, rows)
	if !strings.Contains(box, "Option L") {
		t.Fatalf("the selected option must stay visible in a short terminal, got:\n%s", box)
	}
	if !strings.Contains(box, "(12/12)") {
		t.Fatalf("a shortened list must show its position, got:\n%s", box)
	}
	if n := strings.Count(strings.TrimRight(box, "\n"), "\n") + 1; n > rows {
		t.Fatalf("dialog is %d rows, taller than the %d-row terminal", n, rows)
	}
}

func TestCountdownTimeoutOpensDialogWithDeadlineAndShowsSeconds(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()

	before := time.Now()
	app.handleUIRequest(rpc.UIRequest{ID: "c1", Method: "confirm", Title: "Sure?", Message: "Proceed?", Timeout: 5000})
	app.mu.Lock()
	deadline := app.dialogs[0].Deadline
	app.dialogs[0].Deadline = time.Now().Add(1500 * time.Millisecond)
	app.mu.Unlock()
	if d := deadline.Sub(before); d < 4900*time.Millisecond || d > 5100*time.Millisecond {
		t.Fatalf("timeout 5000 must set a deadline about 5s out, got %v", d)
	}
	if box := dialogBox(t, app, 80, 24); !strings.Contains(box, "Sure? (2s)") {
		t.Fatalf("title must show the rounded-up seconds left, got:\n%s", box)
	}
}

func TestCountdownExpiryRemovesDialogAndSendsCancelOnce(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "t1", Method: "select", Title: "Pick", Options: []string{"a", "b"}, Timeout: 1000})
	app.mu.Lock()
	app.dialogs[0].Deadline = time.Now().Add(-time.Millisecond)
	app.mu.Unlock()
	app.Update(dialogCountdownTickMsg{})
	drainSendCh(app)

	got := dialogResponses(recvFrames(frames), "t1")
	if len(got) != 1 || got[0]["cancelled"] != true {
		t.Fatalf("expiry must send exactly one cancelled response, got %+v", got)
	}
	app.mu.Lock()
	open := len(app.dialogs)
	app.mu.Unlock()
	if open != 0 {
		t.Fatalf("expired dialog must be removed, %d open", open)
	}

	// An answered dialog must not send a second response when its time runs out.
	app.handleUIRequest(rpc.UIRequest{ID: "t2", Method: "select", Title: "Pick", Options: []string{"a", "b"}, Timeout: 1000})
	app.Update(tea.KeyPressMsg{Code: '1', Text: "1"})
	app.Update(dialogCountdownTickMsg{})
	drainSendCh(app)
	if got := dialogResponses(recvFrames(frames), "t2"); len(got) != 1 || got[0]["value"] != "a" {
		t.Fatalf("answered dialog must send one answer and nothing more, got %+v", got)
	}
}

func TestCountdownExpiryOfCoveredDialogKeepsDialogAbove(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "low", Method: "confirm", Title: "Low", Message: "m", Timeout: 1000})
	app.handleUIRequest(rpc.UIRequest{ID: "top", Method: "input", Title: "Top", Placeholder: "x"})
	app.Update(tea.KeyPressMsg{Code: 'a', Text: "a"})
	app.Update(tea.KeyPressMsg{Code: 'b', Text: "b"})
	app.mu.Lock()
	app.dialogs[0].Deadline = time.Now().Add(-time.Millisecond)
	app.mu.Unlock()
	app.Update(dialogCountdownTickMsg{})
	drainSendCh(app)

	if got := dialogResponses(recvFrames(frames), "low"); len(got) != 1 || got[0]["cancelled"] != true {
		t.Fatalf("covered dialog must be cancelled on expiry, got %+v", got)
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.dialogs) != 1 || app.dialogs[0].Request.ID != "top" || app.dialogs[0].Input != "ab" {
		t.Fatalf("dialog above must keep its id and typed text, got %+v", app.dialogs)
	}
}

func TestEditorDialogAcceptsNewLinesPastFiveAndSendsFullText(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "e1", Method: "editor", Title: "Notes", Prefill: "one\ntwo\nthree\nfour\nfive\nsix"})
	app.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModCtrl})
	for _, r := range "seven" {
		app.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
	}
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	drainSendCh(app)

	got := dialogResponses(recvFrames(frames), "e1")
	want := "one\ntwo\nthree\nfour\nfive\nsix\nseven"
	if len(got) != 1 || got[0]["value"] != want {
		t.Fatalf("Enter must send the full multi-line text, want %q got %+v", want, got)
	}
}

func TestEditorDialogPasteKeepsLineBreaks(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	app.handleUIRequest(rpc.UIRequest{ID: "e2", Method: "editor", Title: "Notes"})
	app.Update(tea.PasteMsg{Content: "a\nb"})
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	drainSendCh(app)

	if got := dialogResponses(recvFrames(frames), "e2"); len(got) != 1 || got[0]["value"] != "a\nb" {
		t.Fatalf("paste into the editor dialog must keep line breaks, got %+v", got)
	}
}

// stubExternalEditor replaces the editor process with a function that writes
// text into the temp file and reports err. It returns the path it was given.
func stubExternalEditor(t *testing.T, text string, err error) *string {
	t.Helper()
	t.Setenv("VISUAL", "")
	t.Setenv("EDITOR", "stub-editor --wait")
	var path string
	prev := execEditorProcess
	execEditorProcess = func(cmd *exec.Cmd, fn tea.ExecCallback) tea.Cmd {
		path = cmd.Args[len(cmd.Args)-1]
		return func() tea.Msg {
			if err == nil {
				_ = os.WriteFile(path, []byte(text), 0o600)
			}
			return fn(err)
		}
	}
	t.Cleanup(func() { execEditorProcess = prev })
	return &path
}

func TestEditorDialogExternalEditUpdatesOnlyTheDialog(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	stubExternalEditor(t, "edited line\n", nil)

	app.editor.SetText("main prompt")
	app.handleUIRequest(rpc.UIRequest{ID: "e3", Method: "editor", Title: "Notes", Prefill: "original"})
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'g', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("ctrl+g in an editor dialog must start the external editor")
	}
	app.Update(cmd())

	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.dialogs) != 1 || app.dialogs[0].Editor.Text() != "edited line" {
		t.Fatalf("external edit must replace the dialog text and keep the dialog open, got %+v", app.dialogs)
	}
	if app.editor.Text() != "main prompt" {
		t.Fatalf("external edit must not change the main prompt, got %q", app.editor.Text())
	}
}

func TestEditorDialogExternalEditFailureKeepsTextAndShowsReason(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	stubExternalEditor(t, "", errors.New("boom"))

	app.handleUIRequest(rpc.UIRequest{ID: "e4", Method: "editor", Title: "Notes", Prefill: "original"})
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'g', Mod: tea.ModCtrl})
	app.Update(cmd())

	app.mu.Lock()
	text := app.dialogs[0].Editor.Text()
	app.mu.Unlock()
	if text != "original" {
		t.Fatalf("failed external edit must keep the text, got %q", text)
	}
	if box := dialogBox(t, app, 80, 24); !strings.Contains(box, "boom") {
		t.Fatalf("failed external edit must show its reason inside the dialog, got:\n%s", box)
	}
}

func TestEditorDialogExternalEditResultForClosedDialogIsDiscarded(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	path := stubExternalEditor(t, "late text\n", nil)

	app.editor.SetText("main prompt")
	app.handleUIRequest(rpc.UIRequest{ID: "e5", Method: "editor", Title: "Notes", Prefill: "original"})
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'g', Mod: tea.ModCtrl})
	msg := cmd()
	app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	app.Update(msg)

	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.dialogs) != 0 {
		t.Fatalf("dialog must be closed, got %+v", app.dialogs)
	}
	if app.editor.Text() != "main prompt" {
		t.Fatalf("late result must not reach the main prompt, got %q", app.editor.Text())
	}
	if _, err := os.Stat(*path); !os.IsNotExist(err) {
		t.Fatalf("late result must delete its temp file, stat err=%v", err)
	}
}
