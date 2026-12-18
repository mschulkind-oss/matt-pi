package main

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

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
