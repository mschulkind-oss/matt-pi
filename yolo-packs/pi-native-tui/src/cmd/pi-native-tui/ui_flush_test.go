package main

import (
	"bytes"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestUIFlushCommitsStagedBatchAtomically(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true

	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"staged"}}})
	if len(app.footerLines) != 0 {
		t.Fatalf("footer applied before ui_flush: %v", app.footerLines)
	}
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 1}})
	if len(app.footerLines) != 1 || app.footerLines[0] != "staged" {
		t.Fatalf("footer not committed by ui_flush: %v", app.footerLines)
	}
	if app.lastFlushSeq != 1 {
		t.Fatalf("lastFlushSeq = %d, want 1", app.lastFlushSeq)
	}
}

// Pi does not frame notify into a ui_flush batch, so a notice raised after attach must reach the
// transcript without waiting for a flush that may never come.
func TestNotifyWhileAttachedReachesTranscriptWithoutFlush(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "notify", Message: "post-startup notice", NotifyType: "warning"}})
	app.mu.Lock()
	transcript := strings.Join(app.vp.Lines(), "\n")
	pending := len(app.pendingUI)
	app.mu.Unlock()
	if pending != 0 {
		t.Fatalf("notify was staged until a ui_flush that Pi never sends for notify (pending=%d)", pending)
	}
	if !strings.Contains(transcript, "post-startup notice") {
		t.Fatalf("notify raised while attached did not reach the transcript: %q", transcript)
	}
}

func TestLegacyServerAppliesUIRequestImmediately(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.legacyUI = true
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"now"}}})
	if len(app.footerLines) != 1 {
		t.Fatalf("legacy footer not applied immediately: %v", app.footerLines)
	}
}

func TestResyncSnapshotClearsStaleLegacyUIState(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.footerLines = []string{"stale footer"}
	app.headerLines = []string{"stale header"}
	app.widgets = map[string]widgetEntry{"stale": {Key: "stale", Lines: []string{"x"}}}
	app.statuses = map[string]string{"stale": "x"}
	app.lastFlushSeq = 4
	app.resetOnCommit = true
	app.resyncing = true
	app.resyncAcked = true

	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 5}})
	if len(app.footerLines) != 0 || len(app.headerLines) != 0 || len(app.widgets) != 0 || len(app.statuses) != 0 {
		t.Fatalf("resync snapshot kept stale UI: footer=%v header=%v widgets=%v statuses=%v",
			app.footerLines, app.headerLines, app.widgets, app.statuses)
	}
	if app.resyncing || app.resetOnCommit {
		t.Fatalf("resync flags not cleared: resyncing=%v resetOnCommit=%v", app.resyncing, app.resetOnCommit)
	}
}

func TestSemanticOverlayRegistersHitTargetsAndBlocksBackgroundClicks(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.handleUIRequest(rpc.UIRequest{
		Method:     "setSemanticSurface",
		SurfaceKey: "pick",
		Slot:       "overlay",
		Node: &rpc.SemanticNode{
			Kind:  "tree",
			Title: "Pick item",
			Nodes: []rpc.SemanticTreeNode{{ID: "one", Label: "first", Status: "running"}},
		},
	})
	_ = app.View()
	app.mu.Lock()
	n := len(app.semanticHits)
	app.mu.Unlock()
	if n == 0 {
		t.Fatalf("semantic overlay registered no hit targets")
	}
	for _, h := range app.semanticHits {
		if h.SurfaceKey != "pick" {
			t.Fatalf("overlay hit has surface %q, want pick", h.SurfaceKey)
		}
	}
	// A click on the background header row must not fall through to the viewport.
	app.handleMouseClick(tea.Mouse{Button: tea.MouseLeft, X: 0, Y: 0})
	if app.selecting || app.hasSelection {
		t.Fatalf("background click leaked through an active semantic overlay")
	}
}

func TestAttachedServerKeepsReplayStagedUntilFlush(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.handshakePending = true
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"replay"}}})
	if batch := app.completeAttach(true); batch != nil {
		t.Fatalf("attached server drained %d staged mutations before ui_flush", len(batch))
	}
	if len(app.footerLines) != 0 {
		t.Fatalf("footer visible before ui_flush: %v", app.footerLines)
	}
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 1}})
	if len(app.footerLines) != 1 || app.footerLines[0] != "replay" {
		t.Fatalf("footer not committed by ui_flush: %v", app.footerLines)
	}
}

func TestLegacyAttachFallbackDrainsStagedBatch(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.handshakePending = true
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"legacy"}}})
	for _, fn := range app.completeAttach(false) {
		fn()
	}
	if !app.legacyUI || app.uiAttached {
		t.Fatalf("legacy fallback flags wrong: legacyUI=%v uiAttached=%v", app.legacyUI, app.uiAttached)
	}
	if len(app.footerLines) != 1 || app.footerLines[0] != "legacy" {
		t.Fatalf("legacy fallback did not drain staged batch: %v", app.footerLines)
	}
}

func TestResyncDiscardsIncrementalBatchesBeforeAck(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.lastFlushSeq = 4
	app.footerLines = []string{"stale"}
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 6}}) // gap: seq 5 lost
	if !app.resyncing || app.resyncAcked {
		t.Fatalf("gap did not start resync: resyncing=%v acked=%v", app.resyncing, app.resyncAcked)
	}
	// An already-queued incremental batch arrives before Pi's ui_resync ack.
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"queued"}}})
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 7}})
	if !app.resyncing || len(app.footerLines) != 1 || app.footerLines[0] != "stale" {
		t.Fatalf("pre-ack batch was treated as snapshot: resyncing=%v footer=%v", app.resyncing, app.footerLines)
	}
	// Pi's ui_resync success precedes the snapshot in-stream.
	app.handleRPCEvent(rpc.Event{Type: "response", Raw: []byte(`{"type":"response","command":"ui_resync","success":true}`)})
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"snapshot"}}})
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 8}})
	if app.resyncing || app.resetOnCommit {
		t.Fatalf("snapshot terminator did not clear resync: resyncing=%v reset=%v", app.resyncing, app.resetOnCommit)
	}
	if len(app.footerLines) != 1 || app.footerLines[0] != "snapshot" {
		t.Fatalf("snapshot not committed over stale state: %v", app.footerLines)
	}
}

func TestResyncClearsRemoteOverlaysAndLegacyWidgets(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.lastFlushSeq = 1
	app.overlays = []overlayEntry{{ID: "stale", Lines: []string{"x"}}}
	app.widgets = map[string]widgetEntry{"w": {Key: "w", Lines: []string{"x"}}}
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 3}}) // gap
	app.handleRPCEvent(rpc.Event{Type: "response", Raw: []byte(`{"type":"response","command":"ui_resync","success":true}`)})
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 4}})
	if len(app.overlays) != 0 || len(app.widgets) != 0 {
		t.Fatalf("stale remote overlay or widget survived resync: overlays=%v widgets=%v", app.overlays, app.widgets)
	}
}

func TestResyncFailedAckStopsSupersedingFlushes(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.lastFlushSeq = 1
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 3}}) // gap
	app.handleRPCEvent(rpc.Event{Type: "response", Raw: []byte(`{"type":"response","command":"ui_resync","success":false,"error":"not attached"}`)})
	app.handleRPCEvent(rpc.Event{Type: "extension_ui_request", UIRequest: &rpc.UIRequest{Method: "setFooter", Lines: []string{"live"}}})
	app.handleRPCEvent(rpc.Event{Type: "ui_flush", Flush: &rpc.UIFlush{Seq: 4}})
	if app.resyncing || len(app.footerLines) != 1 || app.footerLines[0] != "live" {
		t.Fatalf("failed resync froze UI: resyncing=%v footer=%v", app.resyncing, app.footerLines)
	}
}

func TestSemanticOverlayClickDispatchesToOverlayTarget(t *testing.T) {
	app := NewApp(AppConfig{In: strings.NewReader(""), Out: &bytes.Buffer{}, Columns: 80, Rows: 24})
	app.uiAttached = true
	app.handleUIRequest(rpc.UIRequest{
		Method:     "setSemanticSurface",
		SurfaceKey: "pick",
		Slot:       "overlay",
		Node: &rpc.SemanticNode{
			Kind:  "tree",
			Title: "Pick item",
			Nodes: []rpc.SemanticTreeNode{{ID: "one", Label: "first"}, {ID: "two", Label: "second"}},
		},
	})
	_ = app.View()
	app.mu.Lock()
	var target *semanticScreenHit
	for i := range app.semanticHits {
		h := app.semanticHits[i]
		if h.ActionID == "select" && h.TargetID == "two" {
			target = &h
			break
		}
	}
	app.mu.Unlock()
	if target == nil {
		t.Fatalf("overlay tree registered no select hit for node two")
	}
	app.handleMouseClick(tea.Mouse{Button: tea.MouseLeft, X: target.XStart, Y: target.ScreenY})
	app.mu.Lock()
	selected := app.semanticSurfaces["pick"].SelectedID
	app.mu.Unlock()
	if selected != "two" {
		t.Fatalf("click on overlay target did not select node two: SelectedID=%q", selected)
	}
}
