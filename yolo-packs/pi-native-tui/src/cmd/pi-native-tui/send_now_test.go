package main

import (
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
)

const (
	cancellingLine = "↳ Cancelling current turn to send queued messages…"
	settlingLine   = "↳ Waiting for session to settle before sending queued messages…"
)

// withheldPromptApp is an RPC-backed app whose backend records each request and
// answers it only when the test calls the returned release function.
func withheldPromptApp(t *testing.T) (*App, <-chan struct{}, func(), func()) {
	t.Helper()
	var mu sync.Mutex
	var pending []func()
	received := make(chan struct{}, 8)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] != "prompt" && msg["type"] != "steer" {
			if id := msg["id"]; id != nil {
				writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
			}
			return
		}
		mu.Lock()
		pending = append(pending, func() {
			writeResp(map[string]any{"id": msg["id"], "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
		})
		mu.Unlock()
		if msg["type"] == "prompt" {
			received <- struct{}{}
		}
	})
	release := func() {
		mu.Lock()
		fns := pending
		pending = nil
		mu.Unlock()
		for _, fn := range fns {
			fn()
		}
	}
	return app, received, release, cleanup
}

// waitForView polls the rendered view until it contains want or the deadline passes.
func waitForView(t *testing.T, app *App, want string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		view := renderedView(app)
		if strings.Contains(view, want) || time.Now().After(deadline) {
			return view
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// waitForGone polls the rendered view until want is gone or the deadline passes.
func waitForGone(t *testing.T, app *App, want string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		view := renderedView(app)
		if !strings.Contains(view, want) || time.Now().After(deadline) {
			return view
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSendNowShowsCancellingLineWhileStreamingUntilPromptResponse(t *testing.T) {
	app, received, release, cleanup := withheldPromptApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "stop and go")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	go drainSendCh(app)

	view := waitForView(t, app, cancellingLine)
	if !strings.Contains(view, cancellingLine) {
		t.Fatalf("pending send-now while streaming must show %q, view:\n%s", cancellingLine, view)
	}
	if strings.Contains(view, "to send now") {
		t.Fatalf("pending send-now must replace the key hints, view:\n%s", view)
	}

	<-received
	release()
	view = waitForGone(t, app, cancellingLine)
	if strings.Contains(view, cancellingLine) {
		t.Fatalf("pending line must clear when prompt responds, view:\n%s", view)
	}
}

func TestSendNowShowsSettlingLineWhenIdleUntilPromptResponse(t *testing.T) {
	app, received, release, cleanup := withheldPromptApp(t)
	defer cleanup()

	typeText(app, "send this")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	go drainSendCh(app)

	view := waitForView(t, app, settlingLine)
	if !strings.Contains(view, settlingLine) {
		t.Fatalf("idle send-now must show %q, view:\n%s", settlingLine, view)
	}
	<-received
	release()
	view = waitForGone(t, app, settlingLine)
	if strings.Contains(view, settlingLine) {
		t.Fatalf("pending line must clear when prompt responds, view:\n%s", view)
	}
}
