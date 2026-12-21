package main

import (
	"bytes"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// newDialogTestApp opens a semantic dialog overlay with the given frame and
// returns the app. Sends are queued on sendCh and counted by queuedSends.
func newDialogTestApp(t *testing.T, opts *rpc.SemanticDialogOptions, node *rpc.SemanticNode) *App {
	t.Helper()
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 120, Rows: 40})
	app.handleSemanticDialogFrame("semantic_dialog_open", rpc.SemanticDialogFrame{ID: "d1", Key: "k", Node: node, Options: opts})
	return app
}

func queuedSends(app *App) int { return len(app.sendCh) }

func drainSends(app *App) {
	for {
		select {
		case <-app.sendCh:
		default:
			return
		}
	}
}

func activeEntry(t *testing.T, app *App) *semanticSurfaceEntry {
	t.Helper()
	app.mu.Lock()
	defer app.mu.Unlock()
	entry := app.activeSemanticOverlayLocked()
	if entry == nil {
		t.Fatal("no active overlay")
	}
	return entry
}

func TestPickerEnterDefaultsToFirstItem(t *testing.T) {
	app := newDialogTestApp(t, &rpc.SemanticDialogOptions{Title: "Pick"}, &rpc.SemanticNode{
		Kind:      "picker",
		ListItems: []rpc.SemanticListItem{{ID: "alpha", Label: "alpha"}, {ID: "beta", Label: "beta"}},
	})
	drainSends(app)
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app) != 1 {
		t.Fatalf("enter should settle the one-shot picker once, queued=%d", queuedSends(app))
	}
}

func TestStayOpenEnterDoesNotSettle(t *testing.T) {
	app := newDialogTestApp(t, &rpc.SemanticDialogOptions{StayOpen: true}, &rpc.SemanticNode{
		Kind:      "picker",
		ListItems: []rpc.SemanticListItem{{ID: "alpha", Label: "alpha"}},
	})
	drainSends(app)
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app) != 1 {
		t.Fatalf("stayOpen enter should dispatch one semantic_action, queued=%d", queuedSends(app))
	}
	if _, ok := app.semanticDialogs["dialog:d1"]; !ok {
		t.Fatal("stayOpen dialog should stay registered")
	}
}

func TestFormInputStartsFromDisplayedValue(t *testing.T) {
	app := newDialogTestApp(t, nil, &rpc.SemanticNode{
		Kind: "form",
		Fields: []rpc.SemanticFormField{
			{ID: "name", Label: "Name", Value: "bob"},
		},
	})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyTab})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: '!', Text: "!"})
	entry := activeEntry(t, app)
	if got := entry.InputValues["name"]; got != "bob!" {
		t.Fatalf("typing should append to prefilled value, got %q", got)
	}
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyBackspace})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyBackspace})
	entry = activeEntry(t, app)
	if got := entry.InputValues["name"]; got != "bo" {
		t.Fatalf("backspace should remove characters from prefilled value, got %q", got)
	}
}

func TestSelectCyclesOptions(t *testing.T) {
	app := newDialogTestApp(t, nil, &rpc.SemanticNode{
		Kind: "form",
		Fields: []rpc.SemanticFormField{
			{ID: "mode", Label: "Mode", InputType: "select", Value: "a", Options: []rpc.SemanticOption{{ID: "a", Label: "A"}, {ID: "b", Label: "B"}}},
		},
	})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyTab})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyRight})
	if got := activeEntry(t, app).InputValues["mode"]; got != "b" {
		t.Fatalf("right should cycle to b, got %q", got)
	}
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyLeft})
	if got := activeEntry(t, app).InputValues["mode"]; got != "a" {
		t.Fatalf("left should cycle back to a, got %q", got)
	}
}

func TestRequiredFieldBlocksSubmit(t *testing.T) {
	app := newDialogTestApp(t, nil, &rpc.SemanticNode{
		Kind: "form",
		Fields: []rpc.SemanticFormField{
			{ID: "name", Label: "Name", Required: true},
		},
	})
	drainSends(app)
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app) != 0 {
		t.Fatalf("required-empty submit must not settle, queued=%d", queuedSends(app))
	}
	if got := activeEntry(t, app).FocusedInputID; got != "name" {
		t.Fatalf("first empty required field should be focused, got %q", got)
	}
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'x', Text: "x"})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app) != 1 {
		t.Fatalf("filled submit should settle once, queued=%d", queuedSends(app))
	}
}

func TestEscapeSettlesEvenWhenStayOpen(t *testing.T) {
	app := newDialogTestApp(t, &rpc.SemanticDialogOptions{StayOpen: true}, &rpc.SemanticNode{Kind: "log", Lines: []rpc.SemanticTextLine{{Text: "x"}}})
	drainSends(app)
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEscape})
	if queuedSends(app) != 1 {
		t.Fatalf("escape should cancel dialog, queued=%d", queuedSends(app))
	}
}

func TestLogPageScrollAndUpdatePreservesOffset(t *testing.T) {
	var lines []rpc.SemanticTextLine
	for i := 0; i < 30; i++ {
		lines = append(lines, rpc.SemanticTextLine{Text: "l"})
	}
	node := &rpc.SemanticNode{Kind: "log", MaxHeight: 5, Lines: lines}
	app := newDialogTestApp(t, nil, node)
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyPgUp})
	entry := activeEntry(t, app)
	if entry.LogOffset == nil || *entry.LogOffset != 20 {
		t.Fatalf("pgup from end should set offset 20, got %v", entry.LogOffset)
	}
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyUp})
	if got := *activeEntry(t, app).LogOffset; got != 19 {
		t.Fatalf("up on root log should scroll to 19, got %d", got)
	}
	app.handleSemanticDialogFrame("semantic_dialog_update", rpc.SemanticDialogFrame{ID: "d1", Key: "k", Node: node})
	if got := *activeEntry(t, app).LogOffset; got != 19 {
		t.Fatalf("update should preserve manual log offset, got %d", got)
	}
}

func TestDialogUpdateReplacesStoredNodeAndKeepsOptions(t *testing.T) {
	app := newDialogTestApp(t, &rpc.SemanticDialogOptions{Title: "Keep", StayOpen: true}, &rpc.SemanticNode{Kind: "log"})
	next := &rpc.SemanticNode{Kind: "text", Title: "next"}
	app.handleSemanticDialogFrame("semantic_dialog_update", rpc.SemanticDialogFrame{ID: "d1", Key: "k", Node: next})
	app.mu.Lock()
	defer app.mu.Unlock()
	d := app.semanticDialogs["dialog:d1"]
	if d.Node != next {
		t.Fatal("update should replace stored dialog node")
	}
	if d.Options == nil || d.Options.Title != "Keep" || !d.Options.StayOpen {
		t.Fatalf("update should keep options, got %+v", d.Options)
	}
}
