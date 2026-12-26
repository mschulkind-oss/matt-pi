package main

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// queueApp builds an RPC-backed app whose fake backend records every frame it
// receives and answers every correlated request with a success response.
func queueApp(t *testing.T) (*App, <-chan map[string]any, func()) {
	t.Helper()
	return queueAppWithBackgroundReply(t, map[string]any{"backgrounded": true, "taskId": "task-1", "command": "sleep 1"})
}

// queueAppWithBackgroundReply is queueApp with the data the backend returns for
// background_running_tool, so a test can pick the backgrounded true or false result.
func queueAppWithBackgroundReply(t *testing.T, backgroundReply map[string]any) (*App, <-chan map[string]any, func()) {
	t.Helper()
	frames := make(chan map[string]any, 64)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		frames <- msg
		if id := msg["id"]; id != nil {
			data := map[string]any{"steering": []string{}, "followUp": []string{}}
			if msg["type"] == "background_running_tool" {
				data = backgroundReply
			}
			writeResp(map[string]any{
				"id": id, "type": "response", "command": msg["type"], "success": true,
				"data": data,
			})
		}
	})
	return app, frames, cleanup
}

// takeFrames returns every frame recorded so far, without blocking.
func takeFrames(frames <-chan map[string]any) []map[string]any {
	var out []map[string]any
	for {
		select {
		case f := <-frames:
			out = append(out, f)
		default:
			return out
		}
	}
}

// findFrame returns the first recorded frame of the given type.
func findFrame(t *testing.T, frames []map[string]any, typ string) map[string]any {
	t.Helper()
	for _, f := range frames {
		if f["type"] == typ {
			return f
		}
	}
	return nil
}

func setStreaming(app *App, on bool) {
	app.mu.Lock()
	app.isStreaming = on
	app.mu.Unlock()
}

func typeText(app *App, text string) {
	for _, r := range text {
		app.Update(keyRune(r))
	}
}

func pressAltEnter(app *App) {
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModAlt})
}

func editorText(app *App) string {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.editor.Text()
}

func queuedCounts(app *App) (int, int) {
	app.mu.Lock()
	defer app.mu.Unlock()
	return len(app.queuedSteer), len(app.queuedFollowUp)
}

func renderedView(app *App) string {
	return stripTestANSI(app.View().Content)
}

func TestStreamingEnterDispatchesSteer(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "hi")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	got := takeFrames(frames)
	steer := findFrame(t, got, "steer")
	if steer == nil {
		t.Fatalf("Enter while streaming must send steer, frames=%v", got)
	}
	if steer["message"] != "hi" {
		t.Fatalf("steer message = %v, want hi", steer["message"])
	}
	if findFrame(t, got, "prompt") != nil {
		t.Fatalf("Enter while streaming must not send prompt")
	}
	if editorText(app) != "" {
		t.Fatalf("editor must clear after queueing, got %q", editorText(app))
	}
	if s, f := queuedCounts(app); s != 1 || f != 0 {
		t.Fatalf("queue counts = (%d steer, %d follow-up), want (1, 0)", s, f)
	}
}

func TestStreamingAltEnterDispatchesFollowUp(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "later")
	pressAltEnter(app)
	drainSendCh(app)

	got := takeFrames(frames)
	fu := findFrame(t, got, "follow_up")
	if fu == nil {
		t.Fatalf("Alt+Enter while streaming must send follow_up, frames=%v", got)
	}
	if fu["message"] != "later" {
		t.Fatalf("follow_up message = %v, want later", fu["message"])
	}
	if findFrame(t, got, "prompt") != nil || findFrame(t, got, "steer") != nil {
		t.Fatalf("Alt+Enter while streaming must only send follow_up")
	}
	if s, f := queuedCounts(app); s != 0 || f != 1 {
		t.Fatalf("queue counts = (%d steer, %d follow-up), want (0, 1)", s, f)
	}
}

func TestIdleEnterAndAltEnterSubmitPrompt(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	typeText(app, "one")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "two")
	pressAltEnter(app)
	drainSendCh(app)

	var prompts []any
	for _, f := range takeFrames(frames) {
		switch f["type"] {
		case "prompt":
			prompts = append(prompts, f["message"])
		case "steer", "follow_up":
			t.Fatalf("idle input must not queue, got %v frame", f["type"])
		}
	}
	if len(prompts) != 2 || prompts[0] != "one" || prompts[1] != "two" {
		t.Fatalf("idle prompts = %v, want [one two]", prompts)
	}
	if s, f := queuedCounts(app); s+f != 0 {
		t.Fatalf("idle submit must leave no queue, got (%d, %d)", s, f)
	}
}

func TestSlashCommandRunsLocallyWhileStreaming(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "/abort")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	got := takeFrames(frames)
	if findFrame(t, got, "abort") == nil {
		t.Fatalf("/abort while streaming must run locally, frames=%v", got)
	}
	if findFrame(t, got, "steer") != nil || findFrame(t, got, "follow_up") != nil || findFrame(t, got, "prompt") != nil {
		t.Fatalf("slash command must not be queued or sent as a prompt, frames=%v", got)
	}
	if s, f := queuedCounts(app); s+f != 0 {
		t.Fatalf("slash command must not enter the queue, got (%d, %d)", s, f)
	}
}

func TestAltUpDequeuesIntoEditorWithClearQueue(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "a")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "b")
	pressAltEnter(app)
	drainSendCh(app)
	takeFrames(frames)

	app.Update(tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModAlt})
	drainSendCh(app)

	if got := editorText(app); got != "a\n\nb" {
		t.Fatalf("Alt+Up must restore queued text joined by a blank line, editor=%q want %q", got, "a\n\nb")
	}
	if s, f := queuedCounts(app); s+f != 0 {
		t.Fatalf("Alt+Up must empty the queue, got (%d, %d)", s, f)
	}
	if findFrame(t, takeFrames(frames), "clear_queue") == nil {
		t.Fatalf("Alt+Up must call clear_queue")
	}
}

func TestAltUpWithDraftPutsQueueBeforeDraft(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "a")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "draft")
	app.Update(tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModAlt})
	drainSendCh(app)

	if got := editorText(app); got != "a\n\ndraft" {
		t.Fatalf("Alt+Up with draft text must join queue and draft by a blank line, editor=%q", got)
	}
	if s, f := queuedCounts(app); s+f != 0 {
		t.Fatalf("Alt+Up must empty the queue, got (%d, %d)", s, f)
	}
	if findFrame(t, takeFrames(frames), "clear_queue") == nil {
		t.Fatalf("Alt+Up with draft text must call clear_queue")
	}
}

func TestQueuedStripRendersAboveEditor(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "steer me")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "after")
	pressAltEnter(app)
	drainSendCh(app)

	view := renderedView(app)
	for _, want := range []string{"Steering (waiting on model): steer me", "Follow-up: after", "Alt+↑ to edit"} {
		if !strings.Contains(view, want) {
			t.Fatalf("queued strip missing %q in view:\n%s", want, view)
		}
	}
	if strings.Index(view, "Alt+↑ to edit") > strings.Index(view, "══") {
		t.Fatalf("queued strip must sit above the editor border:\n%s", view)
	}
}

func TestQueuedStripHidesWhenEmpty(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	if view := renderedView(app); strings.Contains(view, "Alt+↑ to edit") {
		t.Fatalf("idle view must not show queue hint:\n%s", view)
	}
}

func TestEscAbortsWhileStreamingAndAgentEndClearsQueue(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "queued")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
	takeFrames(frames)

	app.Update(keySpecial(tea.KeyEscape))
	drainSendCh(app)
	if findFrame(t, takeFrames(frames), "abort") == nil {
		t.Fatalf("Esc while streaming must send abort")
	}

	raw, _ := json.Marshal(map[string]any{"type": "agent_end"})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: raw}})
	if s, f := queuedCounts(app); s+f != 0 {
		t.Fatalf("agent_end must clear the queue, got (%d, %d)", s, f)
	}
	if view := renderedView(app); strings.Contains(view, "Steering: queued") {
		t.Fatalf("agent_end must clear the queue strip:\n%s", view)
	}
}

func TestRestoredUnsentQueuePopulatesEditorWithoutAutoSending(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	// Simulate RPC ui_attach / switch_session restoring an unsent steering
	// message persisted before a Ctrl+C exit.
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "extension_ui_request",
		UIRequest: &rpc.UIRequest{
			ID:     "restore-1",
			Method: "set_editor_text",
			Text:   "please also check edge case B",
		},
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "extension_ui_request",
		UIRequest: &rpc.UIRequest{
			ID:         "restore-2",
			Method:     "notify",
			Message:    "Restored 1 unsent queued message to editor",
			NotifyType: "info",
		},
	}})
	drainSendCh(app)

	if got := editorText(app); got != "please also check edge case B" {
		t.Fatalf("expected restored steering message in editor, got %q", got)
	}
	sent := takeFrames(frames)
	if findFrame(t, sent, "prompt") != nil || findFrame(t, sent, "steer") != nil {
		t.Fatalf("restoring an unsent queue on resume must never auto-send prompt/steer, got frames: %v", sent)
	}
	if view := renderedView(app); !strings.Contains(view, "Restored 1 unsent queued message to editor") {
		t.Fatalf("expected restore notice in transcript, got:\n%s", view)
	}
}
