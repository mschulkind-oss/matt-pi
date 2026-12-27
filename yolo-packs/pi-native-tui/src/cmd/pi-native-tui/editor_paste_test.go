package main

import (
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// extractEditorBorderRows returns the stripped lines strictly between the top
// and bottom "══" editor borders in an App view.
func extractEditorBorderRows(t *testing.T, view string) []string {
	t.Helper()
	lines := strings.Split(ansi.Strip(view), "\n")
	var borderIdx []int
	for i, l := range lines {
		if strings.Contains(l, "══") {
			borderIdx = append(borderIdx, i)
		}
	}
	if len(borderIdx) < 2 {
		t.Fatalf("expected at least 2 editor border rows containing ══, got %d in view:\n%s", len(borderIdx), strings.Join(lines, "\n"))
	}
	top := borderIdx[len(borderIdx)-2]
	bottom := borderIdx[len(borderIdx)-1]
	return lines[top+1 : bottom]
}

// A multi-line paste must keep every pasted line visible in the editor box,
// not only the last one (the viewport offset must follow the grown box).
func TestEditorMultilinePasteShowsAllLines(t *testing.T) {
	e := NewEditor(120)
	e.Update(tea.PasteMsg{Content: "line one\nline two\nline three\nline four\nline five"})
	view := ansi.Strip(e.View())
	for _, want := range []string{"line one", "line two", "line three", "line four", "line five"} {
		if !strings.Contains(view, want) {
			t.Fatalf("pasted %q not visible in editor view:\n%s", want, view)
		}
	}
}

// Pasting text delimited by \n, \r\n, or bare \r (tmux/Ghostty/macOS bracketed paste)
// must normalize cleanly to \n without collapsing onto 1 line or doubling blank lines.
func TestEditorPasteNormalizesLineEndings(t *testing.T) {
	cases := []struct {
		name  string
		input string
	}{
		{name: "lf", input: "alpha\nbeta\ngamma"},
		{name: "crlf", input: "alpha\r\nbeta\r\ngamma"},
		{name: "bare_cr", input: "alpha\rbeta\rgamma"},
		{name: "mixed", input: "alpha\r\nbeta\rgamma"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := NewEditor(120)
			e.Update(tea.PasteMsg{Content: tc.input})

			wantText := "alpha\nbeta\ngamma"
			if got := e.Text(); got != wantText {
				t.Fatalf("Text() = %q, want %q", got, wantText)
			}
			if got := e.Height(); got != 3 {
				t.Fatalf("Height() = %d, want 3", got)
			}
			view := ansi.Strip(e.View())
			for _, want := range []string{"alpha", "beta", "gamma"} {
				if !strings.Contains(view, want) {
					t.Fatalf("pasted %q not visible in editor view:\n%s", want, view)
				}
			}
		})
	}
}

// Pasting more than 5 lines must never drop lines 6+, and the rendered App editor
// box between the ══ borders must expand beyond 5 rows (up to the visible cap) and
// scroll cleanly without blank padding.
func TestEditorPasteMoreThanFiveLinesPreservesAllAndExpands(t *testing.T) {
	t.Run("eight_lines_bare_cr_all_visible_between_borders", func(t *testing.T) {
		app := NewApp(AppConfig{Columns: 120, Rows: 36, AgentDir: t.TempDir()})
		app.Update(tea.WindowSizeMsg{Width: 120, Height: 36})

		lines := make([]string, 8)
		for i := range lines {
			lines[i] = fmt.Sprintf("paste-row-%02d", i+1)
		}
		app.Update(tea.PasteMsg{Content: strings.Join(lines, "\r")})

		wantText := strings.Join(lines, "\n")
		if got := app.editor.Text(); got != wantText {
			t.Fatalf("Text() dropped or mangled lines:\ngot:  %q\nwant: %q", got, wantText)
		}
		if got := app.editor.Height(); got != 8 {
			t.Fatalf("Height() = %d, want 8", got)
		}

		editorRows := extractEditorBorderRows(t, app.View().Content)
		if len(editorRows) != 8 {
			t.Fatalf("rendered editor rows between ══ borders = %d, want 8:\n%s", len(editorRows), strings.Join(editorRows, "\n"))
		}
		joined := strings.Join(editorRows, "\n")
		for _, want := range lines {
			if !strings.Contains(joined, want) {
				t.Fatalf("missing %q between ══ borders:\n%s", want, joined)
			}
		}
	})

	t.Run("twelve_lines_preserves_all_and_caps_visible_box", func(t *testing.T) {
		app := NewApp(AppConfig{Columns: 120, Rows: 36, AgentDir: t.TempDir()})
		app.Update(tea.WindowSizeMsg{Width: 120, Height: 36})

		lines := make([]string, 12)
		for i := range lines {
			lines[i] = fmt.Sprintf("long-paste-%02d", i+1)
		}
		app.Update(tea.PasteMsg{Content: strings.Join(lines, "\r\n")})

		wantText := strings.Join(lines, "\n")
		if got := app.editor.Text(); got != wantText {
			t.Fatalf("Text() dropped lines:\ngot:  %q\nwant: %q", got, wantText)
		}
		if got := app.editor.Height(); got != 10 {
			t.Fatalf("Height() = %d, want 10 (visible cap on 36-row terminal)", got)
		}

		editorRows := extractEditorBorderRows(t, app.View().Content)
		if len(editorRows) != 10 {
			t.Fatalf("rendered editor rows between ══ borders = %d, want 10:\n%s", len(editorRows), strings.Join(editorRows, "\n"))
		}
		joined := strings.Join(editorRows, "\n")
		// Cursor is at the end, so the last 10 lines (03..12) must be visible with zero blank rows.
		for _, want := range lines[2:] {
			if !strings.Contains(joined, want) {
				t.Fatalf("missing %q in scrolled visible editor rows:\n%s", want, joined)
			}
		}
	})
}

// Pasting a word-wrapped paragraph with spaces must count the actual wrapped visual
// rows matching bubbles/v2/textarea's word-wrapping, never undercounting via naive
// ceil(width/cols).
func TestEditorPasteWordWrappedParagraphCountsVisualRows(t *testing.T) {
	// At width=20, this 35-char paragraph has naive ceil(35/20)=2,
	// but word-wrapping places each word on its own visual row (3 rows total).
	const paragraph = "aaaaaaa bbbbbbbbbbbbb ccccccccccccc"
	e := NewEditor(20)
	e.Update(tea.PasteMsg{Content: paragraph})

	if got := e.Text(); got != paragraph {
		t.Fatalf("Text() = %q, want %q", got, paragraph)
	}
	if got := e.Height(); got != 3 {
		t.Fatalf("Height() = %d, want 3 for word-wrapped paragraph at width 20", got)
	}
	view := ansi.Strip(e.View())
	for _, want := range []string{"aaaaaaa", "bbbbbbbbbbbbb", "ccccccccccccc"} {
		if !strings.Contains(view, want) {
			t.Fatalf("word %q not visible in word-wrapped editor view:\n%s", want, view)
		}
	}
}

// Extension editor dialog paste path in App.Update must also normalize \r\n and bare \r.
func TestAppDialogEditorPasteNormalizesLineEndings(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 36, AgentDir: t.TempDir()})
	app.Update(tea.WindowSizeMsg{Width: 120, Height: 36})

	app.handleUIRequest(rpc.UIRequest{ID: "dlg-paste", Method: "editor", Title: "Notes"})
	app.Update(tea.PasteMsg{Content: "first\r\nsecond\rthird"})

	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.dialogs) != 1 || app.dialogs[0].Editor == nil {
		t.Fatalf("expected active editor dialog, got %+v", app.dialogs)
	}
	if got := app.dialogs[0].Editor.Text(); got != "first\nsecond\nthird" {
		t.Fatalf("dialog Editor.Text() = %q, want %q", got, "first\nsecond\nthird")
	}
	if got := app.dialogs[0].Editor.Height(); got != 3 {
		t.Fatalf("dialog Editor.Height() = %d, want 3", got)
	}
}

// Typing newlines past line 5 (Ctrl+J / Shift+Enter) must never drop lines now
// that ta.MaxHeight = 0; only the visible box height is capped.
func TestEditorInsertNewlinePastFiveLinesPreservesAll(t *testing.T) {
	e := NewEditor(120)
	for i := 1; i <= 7; i++ {
		if i > 1 {
			e.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModCtrl})
		}
		for _, r := range fmt.Sprintf("typed-%d", i) {
			e.Update(tea.KeyPressMsg{Code: r, Text: string(r)})
		}
	}
	want := "typed-1\ntyped-2\ntyped-3\ntyped-4\ntyped-5\ntyped-6\ntyped-7"
	if got := e.Text(); got != want {
		t.Fatalf("Text() = %q, want %q", got, want)
	}
	if got := e.Height(); got != 7 {
		t.Fatalf("Height() = %d, want 7", got)
	}
}
