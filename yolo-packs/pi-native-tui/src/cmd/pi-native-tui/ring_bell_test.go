package main

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestExtensionUIRequestRingBellUsesBellWriterWithoutCorruptingView(t *testing.T) {
	app := NewApp(AppConfig{
		Columns: 80,
		Rows:    24,
	})
	var bellBuf bytes.Buffer
	app.bellWriter = &bellBuf
	app.AppendTranscriptLines([]string{"assistant reply settled"})

	beforeView := app.View().Content

	// Even when uiAttached is true, ring_bell is immediate (not staged for ui_flush).
	app.mu.Lock()
	app.uiAttached = true
	app.mu.Unlock()

	_, cmd := app.Update(rpcEventMsg{
		ev: rpc.Event{
			Type: "extension_ui_request",
			UIRequest: &rpc.UIRequest{
				Type:   "extension_ui_request",
				ID:     "bell-1",
				Method: "ring_bell",
			},
		},
	})
	_ = cmd

	if got := bellBuf.String(); got != "\x07" {
		t.Fatalf("bellWriter = %q, want %q", got, "\x07")
	}

	afterView := app.View().Content
	if afterView != beforeView {
		t.Fatalf("ring_bell mutated View() output")
	}
	if strings.Contains(afterView, "\x07") {
		t.Fatalf("View() output unexpectedly contains BEL byte")
	}
}

func TestExtensionUIRequestRingBellNoOutputDoesNotPanic(t *testing.T) {
	app := NewApp(AppConfig{
		Columns: 80,
		Rows:    24,
	})
	app.handleRPCEvent(rpc.Event{
		Type: "extension_ui_request",
		UIRequest: &rpc.UIRequest{
			Type:   "extension_ui_request",
			ID:     "bell-nil",
			Method: "ring_bell",
		},
	})
	if view := app.View().Content; strings.Contains(view, "\x07") {
		t.Fatalf("View() unexpectedly contains BEL byte")
	}
}

func TestExtensionUIRequestRingBellEmitsBELThroughLiveBubbleTeaRun(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	appToRPCR, appToRPCW := io.Pipe()
	rpcToAppR, rpcToAppW := io.Pipe()
	ptyInR, ptyInW := io.Pipe()
	ptyOutR, ptyOutW := io.Pipe()
	defer appToRPCR.Close()
	defer appToRPCW.Close()
	defer rpcToAppR.Close()
	defer rpcToAppW.Close()
	defer ptyInR.Close()
	defer ptyInW.Close()
	defer ptyOutR.Close()
	defer ptyOutW.Close()

	belCount := make(chan int, 16)
	go func() {
		buf := make([]byte, 4096)
		inOSC := false
		prevESC := false
		for {
			n, err := ptyOutR.Read(buf)
			if n > 0 {
				standalone := 0
				for _, b := range buf[:n] {
					if inOSC {
						if b == '\x07' {
							inOSC = false
							prevESC = false
							continue
						}
						if prevESC && b == '\\' {
							inOSC = false
							prevESC = false
							continue
						}
						prevESC = b == '\x1b'
						continue
					}
					if prevESC && b == ']' {
						inOSC = true
						prevESC = false
						continue
					}
					if b == '\x07' {
						standalone++
					}
					prevESC = b == '\x1b'
				}
				if standalone > 0 {
					belCount <- standalone
				}
			}
			if err != nil {
				return
			}
		}
	}()

	client := rpc.NewClient(rpcToAppR, appToRPCW)
	defer client.Close()

	app := NewApp(AppConfig{
		Client:    client,
		In:        ptyInR,
		Out:       ptyOutW,
		Columns:   80,
		Rows:      24,
		FrameTick: 5 * time.Millisecond,
	})

	appDone := make(chan error, 1)
	go func() {
		appDone <- app.Run(ctx)
	}()

	rpcReader := bufio.NewReader(appToRPCR)
	_ = legacyUIHandshake(t, rpcReader, rpcToAppW)

	// Wait for initial render and confirm startup does not emit spurious BEL bytes.
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		app.mu.Lock()
		ready := app.welcomeLines > 0
		app.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("welcome header was never written at startup")
		}
	}
	time.Sleep(25 * time.Millisecond)
	select {
	case c := <-belCount:
		t.Fatalf("unexpected %d BEL byte(s) emitted before ring_bell", c)
	default:
	}

	_, err := io.WriteString(rpcToAppW, `{"type":"extension_ui_request","id":"bell-live","method":"ring_bell"}`+"\n")
	if err != nil {
		t.Fatalf("write ring_bell request: %v", err)
	}

	select {
	case c := <-belCount:
		if c < 1 {
			t.Fatalf("expected >= 1 BEL byte, got %d", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for BEL (\\x07) on terminal output")
	}

	cancel()
	_ = ptyInW.Close()
	select {
	case err := <-appDone:
		if err != nil {
			t.Fatalf("app.Run returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for app.Run to exit")
	}
}
