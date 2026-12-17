package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestAppAdvertisesSemanticCapability(t *testing.T) {
	backendOutR, backendOutW := io.Pipe()
	backendInR, backendInW := io.Pipe()
	defer func() { _ = backendOutR.Close() }()
	defer func() { _ = backendInW.Close() }()

	client := rpc.NewClient(backendOutR, backendInW)
	defer func() { _ = client.Close() }()

	app := NewApp(AppConfig{
		Client:  client,
		In:      strings.NewReader(""),
		Out:     &bytes.Buffer{},
		Columns: 80,
		Rows:    24,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	done := make(chan error, 1)
	go func() {
		done <- app.Run(ctx)
	}()

	buf := make([]byte, 4096)
	n, err := backendInR.Read(buf)
	if err != nil {
		t.Fatalf("read startup frame: %v", err)
	}
	line := strings.TrimSpace(string(buf[:n]))
	if !strings.Contains(line, `"semantic":true`) {
		t.Fatalf("expected semantic:true in startup viewport_resize, got: %s", line)
	}
	_ = backendOutW.Close()
	_ = backendInR.Close()
	cancel()
	<-done
}

func TestAppRendersSemanticSurfaceAndEmitsAction(t *testing.T) {
	backendOutR, backendOutW := io.Pipe()
	backendInR, backendInW := io.Pipe()
	defer func() { _ = backendOutW.Close() }()
	defer func() { _ = backendInR.Close() }()

	client := rpc.NewClient(backendOutR, backendInW)
	defer func() { _ = client.Close() }()

	app := NewApp(AppConfig{
		Client:  client,
		In:      strings.NewReader(""),
		Out:     &bytes.Buffer{},
		Columns: 80,
		Rows:    24,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	app.mu.Lock()
	app.runCtx = ctx
	app.mu.Unlock()

	sendDone := make(chan struct{})
	go func() {
		defer close(sendDone)
		for {
			select {
			case <-ctx.Done():
				return
			case fn := <-app.sendCh:
				if fn != nil {
					fn()
				}
			}
		}
	}()
	defer func() {
		cancel()
		<-sendDone
	}()

	// Send setSemanticSurface for footer (metricsBar) and aboveEditor (tree).
	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-1",
		Method:     "setSemanticSurface",
		SurfaceKey: "custom-footer",
		Slot:       "footer",
		Node: &rpc.SemanticNode{
			Kind:    "metricsBar",
			Metrics: []rpc.SemanticMetricItem{{Label: "dir", Value: "matt-pi", Tone: "accent"}},
			Right:   []rpc.SemanticMetricItem{{Label: "ctx", Value: "25%", Tone: "success"}},
		},
	})
	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-2",
		Method:     "setSemanticSurface",
		SurfaceKey: "subagent-fleet-status",
		Slot:       "aboveEditor",
		Node: &rpc.SemanticNode{
			Kind: "tree",
			Nodes: []rpc.SemanticTreeNode{{
				ID:     "worker-1",
				Label:  "researcher",
				Status: "running",
			}},
		},
	})

	view := app.View()
	plain := ansi.Strip(view.Content)
	if !strings.Contains(plain, "dir matt-pi") || !strings.Contains(plain, "ctx 25%") {
		t.Fatalf("expected semantic footer metricsBar in view, got:\n%s", plain)
	}
	if !strings.Contains(plain, "researcher") || !strings.Contains(plain, "[running]") {
		t.Fatalf("expected semantic tree in view, got:\n%s", plain)
	}

	// Click on the recorded tree hit target to emit semantic_action.
	app.mu.Lock()
	var hitY, hitX int
	found := false
	for _, h := range app.semanticHits {
		if h.SurfaceKey == "subagent-fleet-status" && h.TargetID == "worker-1" {
			hitY = h.ScreenY
			hitX = h.XStart
			found = true
			break
		}
	}
	app.mu.Unlock()
	if !found {
		t.Fatalf("expected hit target for subagent-fleet-status/worker-1")
	}

	app.handleMouseClick(tea.Mouse{X: hitX, Y: hitY, Button: tea.MouseLeft})

	buf := make([]byte, 4096)
	n, err := backendInR.Read(buf)
	if err != nil {
		t.Fatalf("read semantic_action: %v", err)
	}
	var ev map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(buf[:n]), &ev); err != nil {
		t.Fatalf("unmarshal semantic_action: %v", err)
	}
	if ev["type"] != "semantic_action" || ev["surfaceKey"] != "subagent-fleet-status" || ev["targetId"] != "worker-1" {
		t.Fatalf("unexpected semantic_action event: %#v", ev)
	}

	// Clear the surface and verify it disappears.
	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-3",
		Method:     "setSemanticSurface",
		SurfaceKey: "subagent-fleet-status",
		Slot:       "aboveEditor",
		Node:       nil,
	})
	plainAfter := ansi.Strip(app.View().Content)
	if strings.Contains(plainAfter, "researcher") {
		t.Fatalf("expected cleared semantic surface to disappear, got:\n%s", plainAfter)
	}
}

func TestSemanticPickerFilterAcceptsJK(t *testing.T) {
	backendOutR, backendOutW := io.Pipe()
	backendInR, backendInW := io.Pipe()
	defer func() { _ = backendOutR.Close(); _ = backendOutW.Close() }()
	defer func() { _ = backendInR.Close(); _ = backendInW.Close() }()

	client := rpc.NewClient(backendOutR, backendInW)
	defer func() { _ = client.Close() }()

	app := NewApp(AppConfig{
		Client:  client,
		In:      strings.NewReader(""),
		Out:     &bytes.Buffer{},
		Columns: 80,
		Rows:    24,
	})

	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-picker",
		Method:     "setSemanticSurface",
		SurfaceKey: "test-picker",
		Slot:       "overlay",
		Node: &rpc.SemanticNode{
			Kind:  "picker",
			Title: "Pick item",
			ListItems: []rpc.SemanticListItem{
				{ID: "alpha", Label: "alpha"},
				{ID: "joker", Label: "joker"},
				{ID: "kayak", Label: "kayak"},
			},
		},
	})

	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'j', Text: "j"})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'k', Text: "k"})

	app.mu.Lock()
	entry := app.activeSemanticOverlayLocked()
	var filter string
	if entry != nil {
		filter = entry.Filter
	}
	app.mu.Unlock()

	if filter != "jk" {
		t.Fatalf("expected picker filter to be %q, got %q", "jk", filter)
	}
}

func TestSemanticOverlayBlocksBackgroundClick(t *testing.T) {
	backendOutR, backendOutW := io.Pipe()
	backendInR, backendInW := io.Pipe()
	defer func() { _ = backendOutR.Close(); _ = backendOutW.Close() }()
	defer func() { _ = backendInR.Close(); _ = backendInW.Close() }()

	client := rpc.NewClient(backendOutR, backendInW)
	defer func() { _ = client.Close() }()

	app := NewApp(AppConfig{
		Client:  client,
		In:      strings.NewReader(""),
		Out:     &bytes.Buffer{},
		Columns: 80,
		Rows:    24,
	})

	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-bg",
		Method:     "setSemanticSurface",
		SurfaceKey: "bg-tree",
		Slot:       "aboveEditor",
		Node: &rpc.SemanticNode{
			Kind: "tree",
			Nodes: []rpc.SemanticTreeNode{
				{ID: "worker-1", Label: "researcher"},
			},
		},
	})
	_ = app.View()

	app.mu.Lock()
	var hitX, hitY int
	found := false
	for _, h := range app.semanticHits {
		if h.SurfaceKey == "bg-tree" && h.TargetID == "worker-1" {
			hitY = h.ScreenY
			hitX = h.XStart
			found = true
			break
		}
	}
	app.mu.Unlock()
	if !found {
		t.Fatalf("expected hit target for bg-tree/worker-1")
	}

	// Open a semantic overlay; background clicks must be blocked.
	app.handleUIRequest(rpc.UIRequest{
		Type:       "extension_ui_request",
		ID:         "sem-ov",
		Method:     "setSemanticSurface",
		SurfaceKey: "fg-panel",
		Slot:       "overlay",
		Node: &rpc.SemanticNode{
			Kind:  "panel",
			Title: "Modal",
		},
	})

	app.handleMouseClick(tea.Mouse{X: hitX, Y: hitY, Button: tea.MouseLeft})

	done := make(chan int, 1)
	go func() {
		buf := make([]byte, 256)
		n, _ := backendInR.Read(buf)
		done <- n
	}()
	select {
	case n := <-done:
		t.Fatalf("expected no semantic_action emitted while overlay is open, got %d bytes", n)
	case <-time.After(50 * time.Millisecond):
	}
}
