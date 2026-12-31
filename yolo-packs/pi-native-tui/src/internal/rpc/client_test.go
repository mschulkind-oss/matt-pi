package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync/atomic"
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

type countingRWC struct {
	r      io.Reader
	closes atomic.Int32
}

func (c *countingRWC) Read(p []byte) (int, error) { return c.r.Read(p) }
func (c *countingRWC) Write(p []byte) (int, error) {
	return len(p), nil
}
func (c *countingRWC) Close() error {
	c.closes.Add(1)
	return nil
}

func TestNewClientSharedReadWriteCloserClosesOnce(t *testing.T) {
	pr, pw := io.Pipe()
	_ = pw.Close()
	rwc := &countingRWC{r: pr}
	c := NewClient(rwc, rwc)
	if err := c.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if got := rwc.closes.Load(); got != 1 {
		t.Fatalf("expected shared ReadWriteCloser to be closed once, got %d", got)
	}
}

func TestStartProcessCloseWaitsForStderr(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c, err := StartProcess(ctx, "sh", "-c", "i=0; while [ $i -lt 50 ]; do echo err-$i >&2; i=$((i+1)); done; sleep 0.02")
	if err != nil {
		t.Fatalf("StartProcess: %v", err)
	}
	var stderrLines atomic.Int32
	c.SetDebugLogger(func(event string, _ map[string]any) {
		if event == "rpc_stderr" {
			stderrLines.Add(1)
		}
	})
	// Close immediately without waiting for process exit; must not race stderr scanner vs cmd.Wait().
	_ = c.Close()
	_ = stderrLines.Load()
}

func TestMessageUnmarshalJSONResetsTextAndBlocks(t *testing.T) {
	var msg TranscriptMessage
	if err := json.Unmarshal([]byte(`{"role":"assistant","content":"hello"}`), &msg); err != nil {
		t.Fatalf("unmarshal text: %v", err)
	}
	if msg.Text != "hello" || len(msg.Blocks) != 0 {
		t.Fatalf("unexpected initial message: %+v", msg)
	}

	if err := json.Unmarshal([]byte(`{"role":"assistant","content":[{"type":"text","text":"block"}]}`), &msg); err != nil {
		t.Fatalf("unmarshal blocks: %v", err)
	}
	if msg.Text != "" || len(msg.Blocks) != 1 || msg.Blocks[0].Text != "block" {
		t.Fatalf("expected Text reset and Blocks populated, got %+v", msg)
	}

	if err := json.Unmarshal([]byte(`{"role":"assistant"}`), &msg); err != nil {
		t.Fatalf("unmarshal empty: %v", err)
	}
	if msg.Text != "" || msg.Blocks != nil {
		t.Fatalf("expected Text and Blocks reset on empty content, got %+v", msg)
	}
}
