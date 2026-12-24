package main

import (
	"image/color"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func newSizedApp(cols, rows int) *App {
	app := NewApp(AppConfig{})
	app.Update(tea.WindowSizeMsg{Width: cols, Height: rows})
	return app
}

func TestEditorRendersTopAndBottomBordersWithThinkingColor(t *testing.T) {
	app := newSizedApp(60, 20)
	app.mu.Lock()
	app.palette.ThinkingBorders = map[string]color.Color{
		"medium": lipgloss.Color("#81A2BE"),
	}
	app.sessionState.ThinkingLevel = "medium"
	app.mu.Unlock()

	view := app.View().Content
	ruleCount := 0
	sawNativeBadge := false
	for _, line := range strings.Split(view, "\n") {
		plain := strings.TrimSpace(ansi.Strip(line))
		stripped := strings.Trim(strings.ReplaceAll(plain, " native ", ""), "─")
		if len(plain) >= 30 && stripped == "" {
			ruleCount++
			if strings.Contains(plain, "── native ──") {
				sawNativeBadge = true
			}
			if !strings.Contains(line, "129;162;190") {
				t.Fatalf("editor border missing thinkingMedium RGB (#81A2BE): %q", line)
			}
		}
	}
	if ruleCount < 2 {
		t.Fatalf("expected both top and bottom editor border rules, got %d", ruleCount)
	}
	if !sawNativeBadge {
		t.Fatalf("expected bottom editor border to include '── native ──' badge")
	}
}

func TestTransientNotifyAutoClearsOnlyMatchingSeq(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	_ = app.setTransientNotifyLocked("Theme: dark-readable", 4*time.Second)
	seq1 := app.notifySeq
	_ = app.setTransientNotifyLocked("Theme: nord", 4*time.Second)
	seq2 := app.notifySeq
	app.mu.Unlock()

	// Stale clear for seq1 must not erase seq2.
	app.Update(notifyClearMsg{seq: seq1})
	app.mu.Lock()
	got := app.notifyText
	app.mu.Unlock()
	if got != "Theme: nord" {
		t.Fatalf("stale clear erased newer notice: got %q", got)
	}

	// Matching clear for seq2 removes it.
	app.Update(notifyClearMsg{seq: seq2})
	app.mu.Lock()
	got = app.notifyText
	app.mu.Unlock()
	if got != "" {
		t.Fatalf("matching clear did not clear notice: got %q", got)
	}
}

func TestWorkingRowSuppressedWhenStopwatchSurfaceActive(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	app.isStreaming = true
	app.workingVisible = true
	app.workingMessage = "Working..."
	if !app.showWorkingRowLocked() {
		app.mu.Unlock()
		t.Fatalf("expected fallback working row when no stopwatch surface exists")
	}
	app.semanticSurfaces["working-stopwatch"] = &semanticSurfaceEntry{
		Slot: "aboveEditor",
		Node: &rpc.SemanticNode{Kind: "text", Title: "Working · 5s"},
	}
	app.semanticOrder = append(app.semanticOrder, "working-stopwatch")
	suppressed := !app.showWorkingRowLocked()
	app.mu.Unlock()
	if !suppressed {
		t.Fatalf("expected fallback working row to be suppressed while working-stopwatch surface is active")
	}
}

func TestStatusesRowSuppressedWhenSemanticFooterActive(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	app.statuses["yolo"] = "yolo: bedrock-key"
	if !app.showStatusesRowLocked() {
		app.mu.Unlock()
		t.Fatalf("expected statuses row when no semantic footer exists")
	}
	app.semanticSurfaces["status-bar"] = &semanticSurfaceEntry{
		Slot: "footer",
		Node: &rpc.SemanticNode{Kind: "text", Title: "workspace main yolo: bedrock-key"},
	}
	app.semanticOrder = append(app.semanticOrder, "status-bar")
	suppressed := !app.showStatusesRowLocked()
	app.mu.Unlock()
	if !suppressed {
		t.Fatalf("expected duplicate statuses row to be suppressed when semantic footer is active")
	}
}

func TestEditorPromptHistoryUpDownPreservesDraft(t *testing.T) {
	ed := NewEditor(80)
	ed.AddToHistory("first prompt")
	ed.AddToHistory("second prompt")
	ed.SetText("unsent draft")

	if !ed.HistoryUp() || ed.Text() != "second prompt" {
		t.Fatalf("first Up = %q, want %q", ed.Text(), "second prompt")
	}
	if !ed.HistoryUp() || ed.Text() != "first prompt" {
		t.Fatalf("second Up = %q, want %q", ed.Text(), "first prompt")
	}
	if !ed.HistoryDown() || ed.Text() != "second prompt" {
		t.Fatalf("first Down = %q, want %q", ed.Text(), "second prompt")
	}
	if !ed.HistoryDown() || ed.Text() != "unsent draft" {
		t.Fatalf("second Down = %q, want %q", ed.Text(), "unsent draft")
	}
}

func TestResumeNoticeIsTransient(t *testing.T) {
	app := newSizedApp(80, 20)
	cmd := app.handleSessionHydrated(sessionHydratedMsg{
		notice: "Resumed: test (5 messages)",
		reset:  true,
	})
	if cmd == nil {
		t.Fatalf("expected handleSessionHydrated with notice to return auto-clear tea.Cmd")
	}
	app.mu.Lock()
	seq := app.notifySeq
	app.mu.Unlock()
	app.Update(notifyClearMsg{seq: seq})
	app.mu.Lock()
	got := app.notifyText
	app.mu.Unlock()
	if got != "" {
		t.Fatalf("expected Resumed notice to clear on notifyClearMsg, got %q", got)
	}
}
