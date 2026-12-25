package main

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func waitForFrameValue(t *testing.T, frames <-chan map[string]any, typ string) map[string]any {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case msg := <-frames:
			if msg["type"] == typ {
				return msg
			}
		case <-deadline:
			t.Fatalf("no %q frame was sent", typ)
		}
	}
}

func TestEnterDuringHeldCompactIsQueuedThenPrompted(t *testing.T) {
	frames := make(chan map[string]any, 64)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		frames <- msg
		if id := msg["id"]; id != nil && msg["type"] != "compact" {
			writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
		}
	})
	defer cleanup()

	typeText(app, "/compact")
	app.Update(keySpecial(tea.KeyEnter))
	waitForFrame(t, frames, "compact")
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start","reason":"manual"}`)})
	typeText(app, "steer me")
	app.Update(keySpecial(tea.KeyEnter))
	if strings.Contains(transcriptText(app), "steer me") {
		t.Fatal("a held compaction message entered the transcript before send")
	}
	if !strings.Contains(renderedView(app), "Steering (waiting on compaction): steer me") || !strings.Contains(renderedView(app), "Waiting for compaction") {
		t.Fatalf("held compaction message missing from queue strip:\n%s", renderedView(app))
	}
	if editorText(app) != "" {
		t.Fatalf("editor not cleared, got %q", editorText(app))
	}
	if !strings.Contains(renderedView(app), "Queued message for after compaction") {
		t.Fatal("missing queued-for-compaction notice")
	}

	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"willRetry":false,"result":{"summary":"S","tokensBefore":10}}`)})
	prompt := waitForFrameValue(t, frames, "prompt")
	if prompt["streamingBehavior"] != "steer" {
		t.Fatalf("streamingBehavior = %v, want steer", prompt["streamingBehavior"])
	}
}

func TestRemappedFollowUpKeyQueuesFollowUpDuringCompaction(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.kb = defaultKeybindingTable()
	app.kb.keys[kbMessageFollowUp] = []string{"ctrl+y"}
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "later")
	app.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","willRetry":true}`)})
	waitForFrame(t, frames, "follow_up")
}

func TestCompactionQueuePreservesImagesAndAltUp(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	app.pendingImages = []pendingImage{{MimeType: "image/png", Data: "cG5n", Bytes: 3}}
	typeText(app, "with image")
	app.Update(keySpecial(tea.KeyEnter))
	app.Update(tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModAlt})
	if editorText(app) != "with image" {
		t.Fatalf("Alt+Up editor = %q", editorText(app))
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.pendingImages) != 1 || app.pendingImages[0].Data != "cG5n" {
		t.Fatalf("Alt+Up lost images: %+v", app.pendingImages)
	}
}

func TestCompactionQueueFlushesInOrderForRetry(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "one")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "two")
	pressAltEnter(app)
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","willRetry":true}`)})

	waitForFrame(t, frames, "steer")
	waitForFrame(t, frames, "follow_up")
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.compactionQueue) != 0 {
		t.Fatalf("flushed queue remains: %+v", app.compactionQueue)
	}
}

func TestCompactionQueueFailureRetriesAtAgentSettled(t *testing.T) {
	frames := make(chan map[string]any, 64)
	var attempts atomic.Int32
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		frames <- msg
		if id := msg["id"]; id != nil {
			ok := true
			if msg["type"] == "prompt" && attempts.Add(1) == 1 {
				ok = false
			}
			writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": ok, "error": map[bool]string{true: "", false: "backend busy"}[ok], "data": map[string]any{}})
		}
	})
	defer cleanup()
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "retry me")
	app.Update(keySpecial(tea.KeyEnter))
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","willRetry":false,"aborted":true}`)})
	waitForFrame(t, frames, "prompt")

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		app.mu.Lock()
		n, pending := len(app.compactionQueue), app.compactionQueueRetryPending
		app.mu.Unlock()
		if n == 1 && pending {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !strings.Contains(transcriptText(app), "Failed to send queued message: backend busy") {
		t.Fatal("failed compaction send did not show its error")
	}
	app.handleRPCEvent(rpc.Event{Type: "agent_settled"})
	waitForFrame(t, frames, "prompt")
	if attempts.Load() != 2 {
		t.Fatalf("prompt attempts = %d, want 2", attempts.Load())
	}
}

func TestExtensionSlashCommandRunsDuringCompaction(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.remoteCommands = []rpc.SlashCommandInfo{{Name: "my-command", Source: "extension"}}
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "/my-command now")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
	prompt := waitForFrameValue(t, frames, "prompt")
	if prompt["message"] != "/my-command now" {
		t.Fatalf("extension command message = %v", prompt["message"])
	}
	if len(app.compactionQueue) != 0 {
		t.Fatal("extension command was incorrectly held")
	}
}

func TestCompactionQueueInvalidatedWhenResumeSwitchesBeforeTranscriptHydration(t *testing.T) {
	queueFrames := make(chan map[string]any, 8)
	firstPrompt := make(chan struct{})
	releasePrompt := make(chan struct{})
	transcriptFetchStarted := make(chan struct{})
	releaseTranscript := make(chan struct{})
	resumeResult := make(chan tea.Msg, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "prompt" || msg["type"] == "steer" || msg["type"] == "follow_up" {
			queueFrames <- msg
		}
		switch msg["type"] {
		case "prompt":
			if msg["message"] == "one" {
				close(firstPrompt)
				go func() {
					<-releasePrompt
					writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "prompt", "success": true, "data": map[string]any{}})
				}()
				return
			}
		case "switch_session":
			writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "switch_session", "success": true})
			return
		case "get_state":
			writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "get_state", "success": true, "data": map[string]any{"sessionId": "session-two"}})
			return
		case "get_messages":
			close(transcriptFetchStarted)
			go func() {
				<-releaseTranscript
				writeResp(map[string]any{"id": msg["id"], "type": "response", "command": "get_messages", "success": false, "error": "transcript unavailable"})
			}()
			return
		}
		if id := msg["id"]; id != nil {
			writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
		}
	})
	defer cleanup()
	defer func() {
		select {
		case <-releasePrompt:
		default:
			close(releasePrompt)
		}
		select {
		case <-releaseTranscript:
		default:
			close(releaseTranscript)
		}
	}()

	app.mu.Lock()
	app.sessionState.SessionID = "session-one"
	app.mu.Unlock()
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "one")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "two")
	app.Update(keySpecial(tea.KeyEnter))
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","willRetry":false}`)})

	select {
	case <-firstPrompt:
	case <-time.After(2 * time.Second):
		t.Fatal("first queued message was not sent")
	}
	select {
	case frame := <-queueFrames:
		if frame["message"] != "one" {
			t.Fatalf("first queued frame = %v, want one", frame)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing first queued prompt frame")
	}

	session := &rpc.SessionInfo{Path: "/sessions/two.jsonl", ID: "session-two", Name: "Two"}
	app.mu.Lock()
	app.picker = newPickerOverlay(pickerResume, "Resume Session", []pickerItem{{id: session.ID, title: session.Name, session: session}}, app.cols, app.rows, true)
	app.mu.Unlock()
	resumeCmd := app.handlePickerKey(keySpecial(tea.KeyEnter))
	if resumeCmd == nil {
		t.Fatal("resume selection returned no command")
	}
	go func() { resumeResult <- resumeCmd() }()

	select {
	case <-transcriptFetchStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("resume did not fetch the replacement transcript")
	}
	app.mu.Lock()
	queued := len(app.compactionQueue)
	app.mu.Unlock()
	if queued != 0 {
		t.Fatalf("old session queue survived the backend switch: %d messages", queued)
	}
	close(releasePrompt)

	select {
	case frame := <-queueFrames:
		t.Fatalf("old flush sent another message before transcript hydration: %v", frame)
	case <-time.After(200 * time.Millisecond):
	}
	close(releaseTranscript)
	select {
	case <-resumeResult:
	case <-time.After(2 * time.Second):
		t.Fatal("resume command did not finish")
	}
}

func TestCompactionQueueDoesNotCrossSessionBoundary(t *testing.T) {
	queueFrames := make(chan map[string]any, 8)
	firstPrompt := make(chan struct{})
	releasePrompt := make(chan struct{})
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "prompt" || msg["type"] == "steer" || msg["type"] == "follow_up" {
			queueFrames <- msg
		}
		if id := msg["id"]; id != nil {
			if msg["type"] == "prompt" && msg["message"] == "one" {
				close(firstPrompt)
				<-releasePrompt
			}
			writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.sessionState.SessionID = "session-one"
	app.mu.Unlock()
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	typeText(app, "one")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "two")
	app.Update(keySpecial(tea.KeyEnter))
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","willRetry":false}`)})

	select {
	case <-firstPrompt:
	case <-time.After(2 * time.Second):
		t.Fatal("first queued message was not sent")
	}
	app.handleSessionHydrated(sessionHydratedMsg{
		state: rpc.SessionState{SessionID: "session-two"},
		reset: true,
	})
	close(releasePrompt)

	select {
	case msg := <-queueFrames:
		if msg["type"] != "prompt" {
			t.Fatalf("unexpected frame after session switch: %v", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing first queued prompt frame")
	}
	select {
	case msg := <-queueFrames:
		t.Fatalf("old session flush sent another message to the new session: %v", msg)
	case <-time.After(200 * time.Millisecond):
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.compactionQueue) != 0 {
		t.Fatalf("old session messages returned to the new queue: %+v", app.compactionQueue)
	}
}

func TestEscOvertakesHeldCompactRPC(t *testing.T) {
	frames := make(chan map[string]any, 64)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		frames <- msg
		if id := msg["id"]; id != nil && msg["type"] != "compact" {
			writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
		}
	})
	defer cleanup()
	typeText(app, "/compact")
	app.Update(keySpecial(tea.KeyEnter))
	waitForFrame(t, frames, "compact")
	app.handleRPCEvent(rpc.Event{Type: "compaction_start", Raw: []byte(`{"type":"compaction_start"}`)})
	app.Update(keySpecial(tea.KeyEscape))
	waitForFrame(t, frames, "abort")
}
