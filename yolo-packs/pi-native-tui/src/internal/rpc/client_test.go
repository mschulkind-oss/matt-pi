package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

func TestStartupHandshakeAndRoundTrip(t *testing.T) {
	clientToPeerR, clientToPeerW := io.Pipe()
	peerToClientR, peerToClientW := io.Pipe()
	defer clientToPeerR.Close()
	defer peerToClientW.Close()

	client := NewClient(peerToClientR, clientToPeerW)
	defer client.Close()

	peerDone := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(clientToPeerR)
		for scanner.Scan() {
			var msg map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
				peerDone <- err
				return
			}
			switch msg["type"] {
			case "viewport_resize":
				// Verify capabilities handshake fields.
				caps, _ := msg["capabilities"].(map[string]any)
				if caps["components"] != true || caps["overlays"] != true {
					peerDone <- errors.New("missing capabilities in viewport_resize")
					return
				}
			case "get_state":
				resp := map[string]any{
					"id":      msg["id"],
					"type":    "response",
					"command": "get_state",
					"success": true,
					"data": map[string]any{
						"isStreaming": false,
						"uiCapabilities": map[string]any{
							"components": true,
							"overlays":   true,
						},
					},
				}
				b, _ := json.Marshal(resp)
				_, _ = peerToClientW.Write(append(b, '\n'))
			case "prompt":
				resp := map[string]any{
					"id":      msg["id"],
					"type":    "response",
					"command": "prompt",
					"success": true,
					"data":    map[string]any{"disposition": "started"},
				}
				b, _ := json.Marshal(resp)
				_, _ = peerToClientW.Write(append(b, '\n'))
			case "editor_state":
				// fire-and-forget; emit a footer & overlay request back.
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ui-1","method":"setFooter","lines":["footer line"]}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ui-2","method":"setWidget","widgetKey":"fleet","widgetLines":["w1"],"widgetPlacement":"aboveEditor"}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ui-3","method":"setStatus","statusKey":"s","statusText":"ok"}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_open","lines":["overlay"]}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_update","lines":["overlay2"]}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"ov-1","method":"custom_overlay_close"}` + "\n"))
				_, _ = peerToClientW.Write([]byte(`{"type":"extension_ui_request","id":"dlg-1","method":"select","title":"Pick","options":["a","b"]}` + "\n"))
			case "extension_ui_response":
				if msg["id"] == "dlg-1" && msg["value"] == "a" {
					peerDone <- nil
					return
				}
			}
		}
		peerDone <- scanner.Err()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	if err := client.SendViewportResize(120, 40, &UICapabilities{Components: true, Overlays: true}); err != nil {
		t.Fatalf("SendViewportResize: %v", err)
	}

	stateResp, err := client.Call(ctx, "get_state", nil)
	if err != nil {
		t.Fatalf("get_state: %v", err)
	}
	var state struct {
		UICapabilities UICapabilities `json:"uiCapabilities"`
	}
	if err := json.Unmarshal(stateResp.Data, &state); err != nil {
		t.Fatalf("unmarshal state: %v", err)
	}
	if !state.UICapabilities.Components || !state.UICapabilities.Overlays {
		t.Fatalf("unexpected uiCapabilities: %+v", state.UICapabilities)
	}

	promptResp, err := client.Call(ctx, "prompt", map[string]any{"message": "hi"})
	if err != nil || !promptResp.Success {
		t.Fatalf("prompt failed: resp=%+v err=%v", promptResp, err)
	}

	if err := client.SendEditorState("draft text"); err != nil {
		t.Fatalf("SendEditorState: %v", err)
	}

	var methods []string
	for len(methods) < 7 {
		select {
		case ev, ok := <-client.Events():
			if !ok {
				t.Fatalf("events closed early after %v", methods)
			}
			if ev.UIRequest != nil {
				methods = append(methods, ev.UIRequest.Method)
			}
		case <-ctx.Done():
			t.Fatalf("timed out waiting for UI events, got %v", methods)
		}
	}

	if err := client.SendUIResponseValue("dlg-1", "a"); err != nil {
		t.Fatalf("SendUIResponseValue: %v", err)
	}

	if err := <-peerDone; err != nil {
		t.Fatalf("peer error: %v", err)
	}
}

func TestTornAndOversizedLinesAndCleanEOF(t *testing.T) {
	pr, pw := io.Pipe()
	client := NewClient(pr, io.Discard)
	defer client.Close()

	go func() {
		// Malformed line followed by oversized-but-valid line (<16MiB) and torn last line at EOF.
		_, _ = pw.Write([]byte("{not-json}\n"))
		big := strings.Repeat("x", 256*1024)
		_, _ = pw.Write([]byte(`{"type":"extension_ui_request","id":"big","method":"setTitle","title":"` + big + `"}` + "\n"))
		_, _ = pw.Write([]byte(`{"type":"truncated-at-eof"`))
		_ = pw.Close()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	var gotTitle bool
	for !gotTitle {
		select {
		case ev, ok := <-client.Events():
			if !ok {
				t.Fatal("events closed before receiving valid large line")
			}
			if ev.UIRequest != nil && ev.UIRequest.Method == "setTitle" && len(ev.UIRequest.Title) == 256*1024 {
				gotTitle = true
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for large line")
		}
	}

	// Wait for clean EOF close on Events().
	for {
		select {
		case _, ok := <-client.Events():
			if !ok {
				return
			}
		case <-ctx.Done():
			t.Fatal("timed out waiting for EOF close")
		}
	}
}
