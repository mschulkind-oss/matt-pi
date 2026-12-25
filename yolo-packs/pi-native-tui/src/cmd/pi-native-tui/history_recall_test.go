package main

import (
	"testing"

	tea "charm.land/bubbletea/v2"
)

// Plain Up/Down must reach prompt-history recall on an idle editor. Earlier
// cases in App.Update's key switch matched "up"/"down" first and returned, so
// the history branches were unreachable.
func TestPlainUpDownRecallPromptHistory(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()

	typeText(app, "first prompt")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
	if got := editorText(app); got != "" {
		t.Fatalf("editor after submit = %q, want empty", got)
	}

	app.Update(keySpecial(tea.KeyUp))
	if got := editorText(app); got != "first prompt" {
		t.Fatalf("Up editor = %q, want %q", got, "first prompt")
	}

	app.Update(keySpecial(tea.KeyDown))
	if got := editorText(app); got != "" {
		t.Fatalf("Down editor = %q, want empty draft", got)
	}
}
