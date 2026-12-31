package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func typeIntoEditor(e *Editor, s string) {
	for _, r := range s {
		e.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
	}
}

func TestEditorWordNavigationAllBindingsAndBoundaries(t *testing.T) {
	t.Run("ctrl+left and ctrl+right", func(t *testing.T) {
		e := NewEditor(80)
		typeIntoEditor(e, "alpha beta gamma")
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Column() != 11 {
			t.Fatalf("after 1st ctrl+left col = %d, want 11", e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Column() != 6 {
			t.Fatalf("after 2nd ctrl+left col = %d, want 6", e.Column())
		}
		typeIntoEditor(e, "X ")
		if got := e.Text(); got != "alpha X beta gamma" {
			t.Fatalf("after insert text = %q, want %q", got, "alpha X beta gamma")
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
		if e.Column() != 12 {
			t.Fatalf("after ctrl+right col = %d, want 12", e.Column())
		}
	})

	t.Run("alt+left alt+right alt+b alt+f", func(t *testing.T) {
		e := NewEditor(80)
		typeIntoEditor(e, "one two three")
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt})
		if e.Column() != 8 {
			t.Fatalf("alt+left col = %d, want 8", e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: 'b', Mod: tea.ModAlt})
		if e.Column() != 4 {
			t.Fatalf("alt+b col = %d, want 4", e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModAlt})
		if e.Column() != 7 {
			t.Fatalf("alt+right col = %d, want 7", e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: 'f', Mod: tea.ModAlt})
		if e.Column() != 13 {
			t.Fatalf("alt+f col = %d, want 13", e.Column())
		}
	})

	t.Run("col 0 on empty and whitespace lines does not hang", func(t *testing.T) {
		e := NewEditor(80)
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 0 || e.Column() != 0 {
			t.Fatalf("empty editor ctrl+left pos = (%d,%d), want (0,0)", e.Line(), e.Column())
		}
		typeIntoEditor(e, "   ")
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 0 || e.Column() != 0 {
			t.Fatalf("spaces ctrl+left pos = (%d,%d), want (0,0)", e.Line(), e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 0 || e.Column() != 0 {
			t.Fatalf("repeated spaces ctrl+left pos = (%d,%d), want (0,0)", e.Line(), e.Column())
		}
	})

	t.Run("crosses lines and respects punctuation boundaries", func(t *testing.T) {
		e := NewEditor(80)
		e.SetText("first\nfoo/bar")
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 1 || e.Column() != 4 {
			t.Fatalf("after 1st ctrl+left pos = (%d,%d), want (1,4)", e.Line(), e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 1 || e.Column() != 3 {
			t.Fatalf("after 2nd ctrl+left pos = (%d,%d), want (1,3)", e.Line(), e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 1 || e.Column() != 0 {
			t.Fatalf("after 3rd ctrl+left pos = (%d,%d), want (1,0)", e.Line(), e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		if e.Line() != 0 || e.Column() != 5 {
			t.Fatalf("after 4th ctrl+left across line pos = (%d,%d), want (0,5)", e.Line(), e.Column())
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
		if e.Line() != 1 || e.Column() != 0 {
			t.Fatalf("after ctrl+right across line pos = (%d,%d), want (1,0)", e.Line(), e.Column())
		}
	})
}

func TestEditorLineStartEndAndCharDeleteBindings(t *testing.T) {
	e := NewEditor(80)
	typeIntoEditor(e, "abcdef")

	e.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
	if e.Column() != 0 {
		t.Fatalf("ctrl+a col = %d, want 0", e.Column())
	}
	e.Update(tea.KeyPressMsg{Code: 'e', Mod: tea.ModCtrl})
	if e.Column() != 6 {
		t.Fatalf("ctrl+e col = %d, want 6", e.Column())
	}
	e.Update(tea.KeyPressMsg{Code: tea.KeyHome})
	if e.Column() != 0 {
		t.Fatalf("home col = %d, want 0", e.Column())
	}
	e.Update(tea.KeyPressMsg{Code: tea.KeyEnd})
	if e.Column() != 6 {
		t.Fatalf("end col = %d, want 6", e.Column())
	}

	// Backward deletes: backspace, shift+backspace, ctrl+h
	e.Update(tea.KeyPressMsg{Code: tea.KeyBackspace})
	e.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModShift})
	e.Update(tea.KeyPressMsg{Code: 'h', Mod: tea.ModCtrl})
	if got := e.Text(); got != "abc" {
		t.Fatalf("after backspace/shift+backspace/ctrl+h text = %q, want %q", got, "abc")
	}

	// Forward deletes: delete, shift+delete, ctrl+d
	e.Update(tea.KeyPressMsg{Code: tea.KeyHome})
	e.Update(tea.KeyPressMsg{Code: tea.KeyDelete})
	e.Update(tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModShift})
	e.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
	if got := e.Text(); got != "" {
		t.Fatalf("after delete/shift+delete/ctrl+d text = %q, want empty", got)
	}

	// Deleting the last char of line 0 must NOT also merge line 1 in one keypress.
	e.SetText("ab\ncd")
	e.moveToLogicalPos(0, 1)
	e.Update(tea.KeyPressMsg{Code: tea.KeyDelete})
	if got := e.Text(); got != "a\ncd" {
		t.Fatalf("delete last char of line 0 = %q, want %q", got, "a\ncd")
	}
	e.Update(tea.KeyPressMsg{Code: tea.KeyDelete})
	if got := e.Text(); got != "acd" {
		t.Fatalf("delete at end of line 0 = %q, want %q", got, "acd")
	}
}

func TestAppCtrlBAndCtrlDFallthroughParity(t *testing.T) {
	t.Run("ctrl+b without active bash moves editor cursor left", func(t *testing.T) {
		app, frames, cleanup := queueApp(t)
		defer cleanup()

		typeText(app, "abc")
		app.Update(tea.KeyPressMsg{Code: 'b', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'X', Text: "X"})
		drainSendCh(app)

		if got := editorText(app); got != "abXc" {
			t.Fatalf("ctrl+b without bash should move cursor left; text = %q, want %q", got, "abXc")
		}
		if findFrame(t, takeFrames(frames), "background_running_tool") != nil {
			t.Fatalf("ctrl+b without running bash must not call background_running_tool")
		}
	})

	t.Run("ctrl+b with active bash backgrounds bash and does not move cursor", func(t *testing.T) {
		app, frames, cleanup := queueApp(t)
		defer cleanup()
		setStreaming(app, true)
		startRunningBash(app)

		typeText(app, "abc")
		app.Update(tea.KeyPressMsg{Code: 'b', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'X', Text: "X"})
		drainSendCh(app)

		if got := editorText(app); got != "abcX" {
			t.Fatalf("ctrl+b with active bash must not move cursor; text = %q, want %q", got, "abcX")
		}
		if findFrame(t, takeFrames(frames), "background_running_tool") == nil {
			t.Fatalf("ctrl+b with active bash must call background_running_tool")
		}
	})

	t.Run("ctrl+d deletes forward when non-empty and quits when empty", func(t *testing.T) {
		app, _, cleanup := queueApp(t)
		defer cleanup()

		typeText(app, "ab")
		app.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
		_, cmd := app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
		if cmd != nil {
			if _, ok := cmd().(tea.QuitMsg); ok {
				t.Fatalf("ctrl+d on non-empty editor must not quit")
			}
		}
		if got := editorText(app); got != "b" {
			t.Fatalf("ctrl+d on non-empty editor text = %q, want %q", got, "b")
		}

		// Delete remaining char, then ctrl+d on empty editor quits.
		app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
		if got := editorText(app); got != "" {
			t.Fatalf("second ctrl+d text = %q, want empty", got)
		}
		_, quitCmd := app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
		if quitCmd == nil {
			t.Fatalf("ctrl+d on empty editor must return tea.Quit cmd")
		}
		if _, ok := quitCmd().(tea.QuitMsg); !ok {
			t.Fatalf("ctrl+d on empty editor returned %T, want tea.QuitMsg", quitCmd())
		}
	})
}

func TestEditorWordDeleteLineKillAndKillRing(t *testing.T) {
	t.Run("deleteWordBackward all bindings", func(t *testing.T) {
		e := NewEditor(80)
		typeIntoEditor(e, "one two three four")
		e.Update(tea.KeyPressMsg{Code: 'w', Mod: tea.ModCtrl})
		if got := e.Text(); got != "one two three " {
			t.Fatalf("ctrl+w text = %q, want %q", got, "one two three ")
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModAlt})
		if got := e.Text(); got != "one two " {
			t.Fatalf("alt+backspace text = %q, want %q", got, "one two ")
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl})
		if got := e.Text(); got != "one " {
			t.Fatalf("ctrl+backspace text = %q, want %q", got, "one ")
		}
		// Consecutive backward kills coalesce (prepended in order) so ctrl+y restores all three!
		e.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
		if got := e.Text(); got != "one two three four" {
			t.Fatalf("ctrl+y after coalesced backward kills = %q, want %q", got, "one two three four")
		}
	})

	t.Run("deleteWordForward all bindings", func(t *testing.T) {
		e := NewEditor(80)
		typeIntoEditor(e, "one two three four")
		e.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})

		e.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModAlt})
		if got := e.Text(); got != " two three four" {
			t.Fatalf("alt+d text = %q, want %q", got, " two three four")
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModAlt})
		if got := e.Text(); got != " three four" {
			t.Fatalf("alt+delete text = %q, want %q", got, " three four")
		}
		e.Update(tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModCtrl})
		if got := e.Text(); got != " four" {
			t.Fatalf("ctrl+delete text = %q, want %q", got, " four")
		}
		// Consecutive forward kills coalesce (appended in order) so ctrl+y restores them!
		e.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
		if got := e.Text(); got != "one two three four" {
			t.Fatalf("ctrl+y after coalesced forward kills = %q, want %q", got, "one two three four")
		}
	})

	t.Run("ctrl+u ctrl+k yank and yankPop cycle", func(t *testing.T) {
		e := NewEditor(80)
		typeIntoEditor(e, "hello world")
		// Move to space before "world" and kill to end (" world")
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		e.Update(tea.KeyPressMsg{Code: tea.KeyLeft})
		e.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
		if got := e.Text(); got != "hello" {
			t.Fatalf("ctrl+k text = %q, want %q", got, "hello")
		}

		// Break kill accumulation with cursor movement, then kill to start ("hello")
		e.Update(tea.KeyPressMsg{Code: 'e', Mod: tea.ModCtrl})
		e.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModCtrl})
		if got := e.Text(); got != "" {
			t.Fatalf("ctrl+u text = %q, want empty", got)
		}

		// Yank inserts most recent kill ("hello"), alt+y pops to previous (" world"), alt+y wraps back to "hello"
		e.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
		if got := e.Text(); got != "hello" {
			t.Fatalf("ctrl+y text = %q, want %q", got, "hello")
		}
		e.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModAlt})
		if got := e.Text(); got != " world" {
			t.Fatalf("1st alt+y text = %q, want %q", got, " world")
		}
		e.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModAlt})
		if got := e.Text(); got != "hello" {
			t.Fatalf("2nd alt+y text = %q, want %q", got, "hello")
		}
	})
}

func TestEditorUndoCoalescingAndRestore(t *testing.T) {
	e := NewEditor(80)
	typeIntoEditor(e, "hello")
	typeIntoEditor(e, " world")

	// Undo restores before the space-started word (" world")
	e.Update(tea.KeyPressMsg{Code: '-', Mod: tea.ModCtrl})
	if got := e.Text(); got != "hello" || e.Column() != 5 {
		t.Fatalf("after 1st ctrl+- text=%q col=%d, want %q col=5", got, e.Column(), "hello")
	}

	// ctrl+_ also triggers undo (legacy terminal encoding of Ctrl+- is 0x1F)
	e.Update(tea.KeyPressMsg{Code: '_', Mod: tea.ModCtrl})
	if got := e.Text(); got != "" || e.Column() != 0 {
		t.Fatalf("after ctrl+_ text=%q col=%d, want empty col=0", got, e.Column())
	}

	// Undo across kill, paste, and newline restores exact text and cursor
	typeIntoEditor(e, "alpha beta")
	e.Update(tea.KeyPressMsg{Code: 'w', Mod: tea.ModCtrl})
	if got := e.Text(); got != "alpha " {
		t.Fatalf("after ctrl+w text = %q, want %q", got, "alpha ")
	}
	e.Update(tea.KeyPressMsg{Code: '-', Mod: tea.ModCtrl})
	if got := e.Text(); got != "alpha beta" || e.Column() != 10 {
		t.Fatalf("undo ctrl+w text=%q col=%d, want %q col=10", got, e.Column(), "alpha beta")
	}

	e.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
	e.Update(tea.PasteMsg{Content: "pasted"})
	if got := e.Text(); got != "alpha beta\npasted" {
		t.Fatalf("after newline+paste text = %q", got)
	}
	e.Update(tea.KeyPressMsg{Code: '-', Mod: tea.ModCtrl})
	if got := e.Text(); got != "alpha beta\n" {
		t.Fatalf("undo paste text = %q, want %q", got, "alpha beta\n")
	}
	e.Update(tea.KeyPressMsg{Code: '-', Mod: tea.ModCtrl})
	if got := e.Text(); got != "alpha beta" {
		t.Fatalf("undo newline text = %q, want %q", got, "alpha beta")
	}
}

func TestEditorJumpForwardBackwardAndCancel(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()

	typeText(app, "alpha beta gamma")
	app.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})

	// ctrl+] then 'b' jumps forward to 'b' (col 6)
	app.Update(tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl})
	app.Update(tea.KeyPressMsg{Code: 'b', Text: "b"})
	app.mu.Lock()
	col1 := app.editor.Column()
	app.mu.Unlock()
	if col1 != 6 {
		t.Fatalf("jumpForward to 'b' col = %d, want 6", col1)
	}

	// ctrl+] then 'g' jumps forward to 'g' (col 11)
	app.Update(tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl})
	app.Update(tea.KeyPressMsg{Code: 'g', Text: "g"})
	app.mu.Lock()
	col2 := app.editor.Column()
	app.mu.Unlock()
	if col2 != 11 {
		t.Fatalf("jumpForward to 'g' col = %d, want 11", col2)
	}

	// ctrl+alt+] then 'a' jumps backward to last 'a' before col 11 (col 9, end of "beta")
	app.Update(tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl | tea.ModAlt})
	app.Update(tea.KeyPressMsg{Code: 'a', Text: "a"})
	app.mu.Lock()
	col3 := app.editor.Column()
	app.mu.Unlock()
	if col3 != 9 {
		t.Fatalf("jumpBackward to 'a' col = %d, want 9", col3)
	}

	// Pressing ctrl+] twice cancels jump mode so next printable rune types normally
	app.Update(tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl})
	app.Update(tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl})
	app.Update(tea.KeyPressMsg{Code: 'Z', Text: "Z"})
	if got := editorText(app); got != "alpha betZa gamma" {
		t.Fatalf("after cancelled jump mode text = %q, want %q", got, "alpha betZa gamma")
	}
}

func TestEditorNewlineAndPageNavigation(t *testing.T) {
	e := NewEditor(80)
	typeIntoEditor(e, "line1")
	e.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
	typeIntoEditor(e, "line2")
	e.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModCtrl})
	typeIntoEditor(e, "line3")
	if got := e.Text(); got != "line1\nline2\nline3" {
		t.Fatalf("shift+enter and ctrl+j newline text = %q, want %q", got, "line1\nline2\nline3")
	}

	// Multi-line ctrl+pgup / ctrl+pgdown navigates editor pages
	var lines []string
	for i := 0; i < 15; i++ {
		lines = append(lines, "row")
	}
	e.SetMaxVisibleLines(5)
	e.SetText(strings.Join(lines, "\n"))
	endLine := e.Line()
	e.Update(tea.KeyPressMsg{Code: tea.KeyPgUp, Mod: tea.ModCtrl})
	if e.Line() >= endLine {
		t.Fatalf("ctrl+pgup did not move cursor up: line=%d endLine=%d", e.Line(), endLine)
	}
	upLine := e.Line()
	e.Update(tea.KeyPressMsg{Code: tea.KeyPgDown, Mod: tea.ModCtrl})
	if e.Line() <= upLine {
		t.Fatalf("ctrl+pgdown did not move cursor down: line=%d upLine=%d", e.Line(), upLine)
	}
}

func TestEditorKeybindingsJSONOverride(t *testing.T) {
	agentDir := t.TempDir()
	kbJSON := `{"tui.editor.cursorWordLeft": "alt+q"}`
	if err := os.WriteFile(filepath.Join(agentDir, "keybindings.json"), []byte(kbJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: agentDir})

	typeText(app, "alpha beta")
	// Default ctrl+left should no longer move word left when overridden to alt+q
	app.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
	app.mu.Lock()
	colAfterOld := app.editor.Column()
	app.mu.Unlock()
	if colAfterOld != 10 {
		t.Fatalf("overridden ctrl+left moved cursor to %d, want 10", colAfterOld)
	}

	// New binding alt+q moves word left
	app.Update(tea.KeyPressMsg{Code: 'q', Mod: tea.ModAlt})
	app.mu.Lock()
	colAfterNew := app.editor.Column()
	app.mu.Unlock()
	if colAfterNew != 6 {
		t.Fatalf("custom alt+q cursorWordLeft col = %d, want 6", colAfterNew)
	}
}

func TestSingleLineInputsWordNavAndKillKeys(t *testing.T) {
	t.Run("dialog input", func(t *testing.T) {
		app, _, cleanup := queueApp(t)
		defer cleanup()

		app.handleUIRequest(rpc.UIRequest{ID: "in-1", Method: "input", Title: "Prompt", Prefill: "alpha beta gamma"})
		app.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt})
		app.Update(tea.KeyPressMsg{Code: 'X', Text: "X"})
		app.Update(tea.KeyPressMsg{Code: ' ', Text: " "})
		app.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'w', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyHome})
		app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModAlt})
		app.Update(tea.KeyPressMsg{Code: 'e', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModShift})
		app.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModShift})

		app.mu.Lock()
		got := app.dialogs[0].Input
		line, curX := dialogInputLine(got, app.dialogs[0].InputCursorBack, 40)
		app.mu.Unlock()
		if got != "X  gamm" {
			t.Fatalf("dialog input after word/kill edits = %q, want %q", got, "X  gamm")
		}
		if curX != 2 || !strings.Contains(line, "\x1b[7mX\x1b[27m") {
			t.Fatalf("dialogInputLine at col 0 = (%q, %d), want reverse-video 'X' at col 2", line, curX)
		}

		// ctrl+k kills to line end, ctrl+u kills to line start
		app.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
		app.mu.Lock()
		gotAfterK := app.dialogs[0].Input
		app.mu.Unlock()
		if gotAfterK != "X" {
			t.Fatalf("dialog input after ctrl+k = %q, want %q", gotAfterK, "X")
		}
		app.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModCtrl})
		app.mu.Lock()
		gotAfterU := app.dialogs[0].Input
		app.mu.Unlock()
		if gotAfterU != "" {
			t.Fatalf("dialog input after ctrl+u = %q, want empty", gotAfterU)
		}
	})

	t.Run("transcript search bar", func(t *testing.T) {
		app, _, cleanup := queueApp(t)
		defer cleanup()

		app.Update(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
		for _, r := range "alpha beta gamma" {
			app.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
		}
		app.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'w', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
		app.mu.Lock()
		got := app.search.query
		app.mu.Unlock()
		if got != "alpha" {
			t.Fatalf("search query after word/kill edits = %q, want %q", got, "alpha")
		}
		app.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModShift})
		app.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModCtrl})
		app.mu.Lock()
		gotEmpty := app.search.query
		app.mu.Unlock()
		if gotEmpty != "" {
			t.Fatalf("search query after ctrl+u = %q, want empty", gotEmpty)
		}
	})

	t.Run("picker filter query", func(t *testing.T) {
		p := newPickerOverlay(pickerModel, "Models", []pickerItem{
			{id: "a", title: "alpha beta"},
			{id: "b", title: "gamma delta"},
		}, 80, 24, true)
		for _, r := range "alpha beta" {
			p.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
		}
		p.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
		p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl})
		if p.query != "beta" {
			t.Fatalf("picker query after ctrl+left + ctrl+backspace = %q, want %q", p.query, "beta")
		}
		p.Update(tea.KeyPressMsg{Code: 'a', Mod: tea.ModCtrl})
		p.Update(tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModShift})
		if p.query != "eta" {
			t.Fatalf("picker query after ctrl+a + shift+delete = %q, want %q", p.query, "eta")
		}
		p.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModCtrl})
		if p.query != "" {
			t.Fatalf("picker query after ctrl+k = %q, want empty", p.query)
		}
	})
}

func TestBubbleTeaV2KeyStringRepresentations(t *testing.T) {
	cases := []struct {
		msg  tea.KeyPressMsg
		want string
	}{
		{tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl}, "ctrl+left"},
		{tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl}, "ctrl+right"},
		{tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt}, "alt+left"},
		{tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModAlt}, "alt+right"},
		{tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModShift}, "shift+backspace"},
		{tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModShift}, "shift+delete"},
		{tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl}, "ctrl+backspace"},
		{tea.KeyPressMsg{Code: tea.KeyDelete, Mod: tea.ModCtrl}, "ctrl+delete"},
		{tea.KeyPressMsg{Code: '-', Mod: tea.ModCtrl}, "ctrl+-"},
		{tea.KeyPressMsg{Code: '_', Mod: tea.ModCtrl}, "ctrl+_"},
		{tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl}, "ctrl+]"},
		{tea.KeyPressMsg{Code: ']', Mod: tea.ModCtrl | tea.ModAlt}, "ctrl+alt+]"},
		{tea.KeyPressMsg{Code: tea.KeyPgUp, Mod: tea.ModCtrl}, "ctrl+pgup"},
		{tea.KeyPressMsg{Code: tea.KeyPgDown, Mod: tea.ModCtrl}, "ctrl+pgdown"},
	}
	for _, tc := range cases {
		if got := tc.msg.String(); got != tc.want {
			t.Errorf("KeyPressMsg%#v.String() = %q, want %q", tc.msg, got, tc.want)
		}
	}
}
