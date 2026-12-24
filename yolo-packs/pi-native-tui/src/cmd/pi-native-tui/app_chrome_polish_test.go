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
	for _, line := range strings.Split(view, "\n") {
		plain := strings.TrimSpace(ansi.Strip(line))
		if len(plain) >= 30 && strings.Trim(plain, "─") == "" {
			ruleCount++
			if !strings.Contains(line, "129;162;190") {
				t.Fatalf("editor border missing thinkingMedium RGB (#81A2BE): %q", line)
			}
		}
	}
	if ruleCount < 2 {
		t.Fatalf("expected both top and bottom editor border rules, got %d", ruleCount)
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
