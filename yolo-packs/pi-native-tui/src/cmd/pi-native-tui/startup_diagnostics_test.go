package main

import (
	"bytes"
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func transcriptText(app *App) string {
	app.mu.Lock()
	defer app.mu.Unlock()
	return ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
}

func startupDiagnosticsAttach(msg map[string]any, writeResp func(any)) {
	if msg["type"] != "ui_attach" {
		return
	}
	writeResp(map[string]any{
		"id": msg["id"], "type": "response", "command": "ui_attach", "success": true,
		"data": map[string]any{
			"protocolVersion": 1,
			"preAttachDiagnostics": []any{
				map[string]any{"level": "error", "source": "startup", "message": "Boom failed hard"},
				map[string]any{"level": "warning", "source": "startup", "message": "Could not restore model anthropic/claude-gone. Using anthropic/claude-opus-5-5"},
				map[string]any{"level": "info", "source": "startup", "message": "Loaded 2 extensions"},
			},
			"droppedDiagnostics": 3,
		},
	})
}

func TestStartupDiagnosticsReachTranscript(t *testing.T) {
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), startupDiagnosticsAttach)
	defer cleanup()
	inR, inW := io.Pipe()
	defer inW.Close()
	app.cfg.In, app.cfg.Out = inR, &bytes.Buffer{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.Run(ctx) }()
	defer func() { cancel(); <-done }()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		got := transcriptText(app)
		if strings.Contains(got, "Boom failed hard") &&
			strings.Contains(got, "Could not restore model") &&
			strings.Contains(got, "Loaded 2 extensions") &&
			strings.Contains(got, "3 earlier startup notices were dropped") {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("startup diagnostics never reached the transcript:\n%s", transcriptText(app))
}

func TestStartupDiagnosticsSurviveHydration(t *testing.T) {
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), startupDiagnosticsAttach)
	defer cleanup()
	inR, inW := io.Pipe()
	defer inW.Close()
	app.cfg.In, app.cfg.Out = inR, &bytes.Buffer{}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.Run(ctx) }()
	defer func() { cancel(); <-done }()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && !strings.Contains(transcriptText(app), "Loaded 2 extensions") {
		time.Sleep(20 * time.Millisecond)
	}
	_ = app.handleSessionHydrated(sessionHydratedMsg{
		messages: []rpc.TranscriptMessage{{Role: "user", Text: "prior session prompt"}},
	})
	got := transcriptText(app)
	for _, want := range []string{"Boom failed hard", "Could not restore model", "Loaded 2 extensions", "3 earlier startup notices were dropped", "prior session prompt"} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q after hydration, got:\n%s", want, got)
		}
	}
}

func TestStartupDiagnosticsHydrationFirstKeepsDiagnostics(t *testing.T) {
	app := newSizedApp(100, 24)
	_ = app.handleSessionHydrated(sessionHydratedMsg{
		messages: []rpc.TranscriptMessage{{Role: "user", Text: "prior session prompt"}},
	})
	app.mu.Lock()
	app.appendStartupDiagnosticsLocked(rpc.UIAttachResult{
		PreAttachDiagnostics: []rpc.RpcDiagnostic{{Level: "warning", Message: "late warning"}},
		DroppedDiagnostics:   1,
	})
	app.mu.Unlock()
	got := transcriptText(app)
	for _, want := range []string{"prior session prompt", "late warning", "1 earlier startup notice was dropped"} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q, got:\n%s", want, got)
		}
	}
}
