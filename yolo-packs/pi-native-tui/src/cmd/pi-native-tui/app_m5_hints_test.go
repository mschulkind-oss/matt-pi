package main

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

// A remapped app.interrupt must reach every chrome hint that names the cancel key.
func TestCustomInterruptBindingRelabelsCancelHints(t *testing.T) {
	app := newSizedApp(100, 24)
	app.mu.Lock()
	app.kb = loadKeybindingTable(writeKeybindingsFile(t, `{"app.interrupt": "ctrl+x"}`))
	app.isCompacting = true
	app.compactionReason = "manual"
	app.mu.Unlock()
	viewPlain := ansi.Strip(app.View().Content)
	// H1 status indicator decisions: the border names the remapped key in lowercase
	// (as Core does), and manual compaction reads "Compacting context...".
	if !strings.Contains(viewPlain, "Compacting context... (ctrl+x to cancel)") {
		t.Fatalf("compaction hint ignores the remapped interrupt key:\n%s", viewPlain)
	}
	app.mu.Lock()
	app.queuedSteer = []string{"steer"}
	strip := strings.Join(app.queuedStripLinesLocked(100), "\n")
	app.mu.Unlock()
	if !strings.Contains(strip, "Ctrl+X to cancel") || strings.Contains(strip, "Esc to cancel") {
		t.Fatalf("queued strip ignores the remapped interrupt key:\n%s", strip)
	}
}

// Remapped message keys must reach the queued strip's edit and send hints.
func TestCustomMessageBindingsRelabelQueuedStrip(t *testing.T) {
	app := newSizedApp(100, 24)
	app.mu.Lock()
	app.kb = loadKeybindingTable(writeKeybindingsFile(t, `{
		"app.message.dequeue": "ctrl+j",
		"app.message.sendNow": "alt+s"
	}`))
	app.queuedSteer = []string{"steer"}
	strip := strings.Join(app.queuedStripLinesLocked(100), "\n")
	app.mu.Unlock()
	if !strings.Contains(strip, "Alt+S to send now") || !strings.Contains(strip, "Ctrl+J to edit") {
		t.Fatalf("queued strip hints ignore remapped message keys:\n%s", strip)
	}
	if strings.Contains(strip, "Ctrl+Enter") || strings.Contains(strip, "Alt+↑") {
		t.Fatalf("queued strip still shows default message keys:\n%s", strip)
	}
}
