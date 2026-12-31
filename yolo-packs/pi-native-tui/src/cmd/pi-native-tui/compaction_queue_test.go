package main

import (
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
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
	if strings.Contains(renderedView(app), "Queued message for after compaction") {
		t.Fatalf("unexpected duplicate transient compaction queue notice:\n%s", renderedView(app))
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
		ok := true
		if msg["id"] != nil && msg["type"] == "prompt" && attempts.Add(1) == 1 {
			ok = false
		}
		frames <- msg
		if id := msg["id"]; id != nil {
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

func findLineIndex(lines []string, needle string) int {
	for i, l := range lines {
		if strings.Contains(l, needle) {
			return i
		}
	}
	return -1
}

func TestAutoCompactionLiveRowTransitionsInPlaceWithoutDuplicatesOrStuckSpinner(t *testing.T) {
	app := newSizedApp(120, 30)
	app.prefs.RestingMode = restingHeadTail

	// 1. auto_compaction_start renders a live compaction row with start clock, spinner, elapsed, and Auto-compacting...
	app.handleRPCEvent(rpc.Event{
		Type: "auto_compaction_start",
		Raw:  json.RawMessage(`{"type":"auto_compaction_start"}`),
	})
	view1 := ansi.Strip(app.View().Content)
	tx1 := transcriptText(app)
	if !strings.Contains(view1, "Auto-compacting... (escape to cancel)") {
		t.Fatalf("missing top-border compaction indicator:\n%s", view1)
	}
	if !strings.Contains(tx1, "compaction") || !strings.Contains(tx1, "Auto-compacting...") {
		t.Fatalf("missing live compaction activity row:\n%s", tx1)
	}
	if !containsBrailleSpinner(tx1) {
		t.Fatalf("live compaction row missing Braille spinner:\n%s", tx1)
	}
	if !activityClockRe.MatchString(tx1) || !activityDurRe.MatchString(tx1) {
		t.Fatalf("live compaction row missing start clock or elapsed timer:\n%s", tx1)
	}

	// Simulate 3.2s elapsed and an activity tick.
	app.mu.Lock()
	app.compactionStartedAt = time.Now().Add(-3200 * time.Millisecond).UnixMilli()
	if app.liveCompactionCard != nil {
		s := app.compactionStartedAt
		app.liveCompactionCard.card.StartedAt = &s
	}
	app.mu.Unlock()
	app.Update(activityTickMsg{})

	// 2. auto_compaction_end transitions the exact live row in-place to completed with no duplicate and no stuck spinner.
	app.handleRPCEvent(rpc.Event{
		Type: "auto_compaction_end",
		Raw:  json.RawMessage(`{"type":"auto_compaction_end","aborted":false,"result":{"summary":"Condensed context","tokensBefore":200000,"contextTokenFacts":{"before":{"tokens":200000,"estimated":true},"after":{"tokens":40000,"estimated":true}}}}`),
	})
	app.mu.Lock()
	cardCount := len(app.toolCards)
	running := app.hasRunningActivityLocked()
	app.mu.Unlock()
	if cardCount != 1 {
		t.Fatalf("compaction card count = %d, want 1 (no duplicate row)", cardCount)
	}
	if running {
		t.Fatalf("expected no running activity after auto_compaction_end")
	}
	tx2 := transcriptText(app)
	if strings.Contains(tx2, "Auto-compacting...") {
		t.Fatalf("stale running compaction text remained:\n%s", tx2)
	}
	if containsBrailleSpinner(tx2) {
		t.Fatalf("stuck Braille spinner on completed compaction row:\n%s", tx2)
	}
	if !strings.Contains(tx2, "✓") || !strings.Contains(tx2, "Compacted ~200k → ~40k tokens") {
		t.Fatalf("completed compaction row missing ✓ or token summary:\n%s", tx2)
	}
	if clocks := activityClockRe.FindAllString(tx2, -1); len(clocks) < 2 {
		t.Fatalf("completed compaction row must show start and end clocks, got %v in:\n%s", clocks, tx2)
	}
	if !activityDurRe.MatchString(tx2) {
		t.Fatalf("completed compaction row missing duration:\n%s", tx2)
	}

	// 3. Cancelled compaction transitions in-place to × with no stuck spinner.
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_start",
		Raw:  json.RawMessage(`{"type":"compaction_start","reason":"threshold"}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_end",
		Raw:  json.RawMessage(`{"type":"compaction_end","reason":"threshold","aborted":true}`),
	})
	tx3 := transcriptText(app)
	if containsBrailleSpinner(tx3) {
		t.Fatalf("stuck Braille spinner after cancelled compaction:\n%s", tx3)
	}
	if !strings.Contains(tx3, "×") || !strings.Contains(tx3, "Auto-compaction cancelled") {
		t.Fatalf("cancelled compaction row missing × or label:\n%s", tx3)
	}

	// 4. Failed compaction transitions in-place to ! with no stuck spinner.
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_start",
		Raw:  json.RawMessage(`{"type":"compaction_start","reason":"manual"}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_end",
		Raw:  json.RawMessage(`{"type":"compaction_end","reason":"manual","errorMessage":"Nothing to compact"}`),
	})
	tx4 := transcriptText(app)
	if containsBrailleSpinner(tx4) {
		t.Fatalf("stuck Braille spinner after failed compaction:\n%s", tx4)
	}
	if !strings.Contains(tx4, "!") || !strings.Contains(tx4, "Compaction failed: Nothing to compact") {
		t.Fatalf("failed compaction row missing ! or error summary:\n%s", tx4)
	}
}

// TestMidCompactionSteeringFrameByFrameSequence verifies the exact 4-frame
// rendered sequence for live compaction + mid-compaction steering queue:
//   - Frame 1: compaction started (live row with clock + spinner + elapsed, top border Auto-compacting...)
//   - Frame 2: user queues steering mid-compaction (persistent Steering strip ONLY, zero transient notice)
//   - Frame 3: 5 seconds later while still compacting (layout stable, elapsed advances, strip intact, nothing vanished)
//   - Frame 4: auto_compaction_end + queued user message dispatched + assistant reply (in-place completion,
//     queued strip gone, strict ordering: completed compaction row < user prompt < assistant reply)
func TestMidCompactionSteeringFrameByFrameSequence(t *testing.T) {
	for _, resting := range []string{restingHeadTail, restingSummary} {
		t.Run("resting_"+resting, func(t *testing.T) {
			frames := make(chan map[string]any, 64)
			app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
				frames <- msg
				if id := msg["id"]; id != nil {
					writeResp(map[string]any{"id": id, "type": "response", "command": msg["type"], "success": true, "data": map[string]any{}})
				}
			})
			defer cleanup()
			app.mu.Lock()
			app.prefs.RestingMode = resting
			app.mu.Unlock()
			app.handleResize(120, 36)

			// ---- FRAME 1: compaction started ----
			app.handleRPCEvent(rpc.Event{
				Type: "auto_compaction_start",
				Raw:  json.RawMessage(`{"type":"auto_compaction_start"}`),
			})
			frame1 := renderedView(app)
			tx1 := transcriptText(app)
			if !strings.Contains(frame1, "Auto-compacting... (escape to cancel)") {
				t.Fatalf("frame 1 missing top-border Auto-compacting indicator:\n%s", frame1)
			}
			if !strings.Contains(tx1, "compaction") || !strings.Contains(tx1, "Auto-compacting...") {
				t.Fatalf("frame 1 missing live compaction activity row:\n%s", tx1)
			}
			if !containsBrailleSpinner(tx1) || !activityClockRe.MatchString(tx1) || !activityDurRe.MatchString(tx1) {
				t.Fatalf("frame 1 live compaction row missing clock/spinner/elapsed:\n%s", tx1)
			}
			if strings.Contains(frame1, "Steering (waiting on compaction)") {
				t.Fatalf("frame 1 should not have queued strip yet:\n%s", frame1)
			}

			// ---- FRAME 2: user queues steering mid-compaction ----
			typeText(app, "steer me after compact")
			app.Update(keySpecial(tea.KeyEnter))
			frame2 := renderedView(app)
			if !strings.Contains(frame2, "Steering (waiting on compaction): steer me after compact") {
				t.Fatalf("frame 2 missing persistent Steering strip:\n%s", frame2)
			}
			if !strings.Contains(frame2, "Waiting for compaction") {
				t.Fatalf("frame 2 missing Waiting for compaction hint:\n%s", frame2)
			}
			if strings.Contains(frame2, "Queued message for after compaction") || strings.Contains(strings.ToLower(frame2), "queued while compacting") {
				t.Fatalf("frame 2 must NOT render duplicate transient compaction queue notice:\n%s", frame2)
			}
			if strings.Contains(transcriptText(app), "steer me after compact") {
				t.Fatalf("frame 2 queued steer leaked into transcript before compaction_end:\n%s", transcriptText(app))
			}
			if !strings.Contains(frame2, "Auto-compacting... (escape to cancel)") {
				t.Fatalf("frame 2 lost top-border indicator:\n%s", frame2)
			}

			// ---- FRAME 3: 5 seconds later while still compacting ----
			app.mu.Lock()
			fiveSecAgo := time.Now().Add(-5200 * time.Millisecond).UnixMilli()
			app.compactionStartedAt = fiveSecAgo
			if app.liveCompactionCard != nil {
				s := fiveSecAgo
				app.liveCompactionCard.card.StartedAt = &s
			}
			app.mu.Unlock()
			app.Update(activityTickMsg{})
			frame3 := renderedView(app)
			tx3 := transcriptText(app)

			// Layout stability: same non-empty line count between frame 2 and frame 3 (nothing popped in or vanished).
			nonEmpty := func(s string) int {
				n := 0
				for _, l := range strings.Split(s, "\n") {
					if strings.TrimSpace(l) != "" {
						n++
					}
				}
				return n
			}
			if nonEmpty(frame3) != nonEmpty(frame2) {
				t.Fatalf("frame 3 layout shifted (non-empty lines %d -> %d):\n--- frame 2 ---\n%s\n--- frame 3 ---\n%s", nonEmpty(frame2), nonEmpty(frame3), frame2, frame3)
			}
			if !strings.Contains(tx3, "5.") || !strings.Contains(tx3, "Auto-compacting...") {
				t.Fatalf("frame 3 elapsed counter did not advance past 5s:\n%s", tx3)
			}
			if !strings.Contains(frame3, "Steering (waiting on compaction): steer me after compact") || !strings.Contains(frame3, "Waiting for compaction") {
				t.Fatalf("frame 3 lost persistent queued strip:\n%s", frame3)
			}
			if strings.Contains(frame3, "Queued message for after compaction") {
				t.Fatalf("frame 3 unexpectedly showed transient notice:\n%s", frame3)
			}

			// ---- FRAME 4: auto_compaction_end + queued user message dispatched + assistant reply ----
			app.handleRPCEvent(rpc.Event{
				Type: "auto_compaction_end",
				Raw:  json.RawMessage(`{"type":"auto_compaction_end","aborted":false,"willRetry":false,"result":{"summary":"Condensed summary","tokensBefore":180000,"contextTokenFacts":{"before":{"tokens":180000,"estimated":true},"after":{"tokens":32000,"estimated":true}}}}`),
			})
			prompt := waitForFrameValue(t, frames, "prompt")
			if prompt["message"] != "steer me after compact" || prompt["streamingBehavior"] != "steer" {
				t.Fatalf("dispatched prompt = %+v, want steer message", prompt)
			}
			waitCompactionFlush(app)

			// Simulate live assistant reply arriving after the dispatched user prompt.
			app.handleRPCEvent(rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)})
			app.handleRPCEvent(rpc.Event{
				Type: "message_update",
				Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Steer acknowledged."}}`),
			})
			app.handleRPCEvent(rpc.Event{
				Type: "message_end",
				Raw:  json.RawMessage(`{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Steer acknowledged."}]}}`),
			})
			app.handleRPCEvent(rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end","willRetry":false}`)})

			frame4 := renderedView(app)
			tx4 := transcriptText(app)
			txLines := strings.Split(tx4, "\n")

			app.mu.Lock()
			compactionCards := 0
			for _, tc := range app.toolCards {
				if tc.card.Name == "compaction" {
					compactionCards++
				}
			}
			runningAfter := app.hasRunningActivityLocked()
			app.mu.Unlock()
			if compactionCards != 1 {
				t.Fatalf("frame 4 compaction card count = %d, want 1", compactionCards)
			}
			if runningAfter {
				t.Fatalf("frame 4 still has running activity after compaction_end")
			}
			if containsBrailleSpinner(tx4) {
				t.Fatalf("frame 4 has stuck Braille spinner in transcript:\n%s", tx4)
			}
			if strings.Contains(frame4, "Steering (waiting on compaction)") || strings.Contains(frame4, "Waiting for compaction") {
				t.Fatalf("frame 4 queued strip did not clear:\n%s", frame4)
			}
			if strings.Contains(frame4, "Auto-compacting... (escape to cancel)") {
				t.Fatalf("frame 4 editor border did not clear compaction indicator:\n%s", frame4)
			}

			compNeedle := "Compacted ~180k → ~32k tokens"
			if resting == restingSummary {
				compNeedle = "1 compaction"
			}
			compIdx := findLineIndex(txLines, compNeedle)
			userIdx := findLineIndex(txLines, "steer me after compact")
			asstIdx := findLineIndex(txLines, "Steer acknowledged.")
			if compIdx < 0 || userIdx < 0 || asstIdx < 0 {
				t.Fatalf("frame 4 missing expected transcript items (comp=%d user=%d asst=%d):\n%s", compIdx, userIdx, asstIdx, tx4)
			}
			if !(compIdx < userIdx && userIdx < asstIdx) {
				t.Fatalf("frame 4 violated strict ordering (comp=%d < user=%d < asst=%d):\n%s", compIdx, userIdx, asstIdx, tx4)
			}
			if resting == restingHeadTail {
				if !strings.Contains(txLines[compIdx], "✓") || !strings.Contains(txLines[compIdx], "5.") {
					t.Fatalf("frame 4 completed compaction row missing ✓ or 5s duration: %q", txLines[compIdx])
				}
				if clocks := activityClockRe.FindAllString(txLines[compIdx], -1); len(clocks) < 2 {
					t.Fatalf("frame 4 completed compaction row missing start/end clocks: %q", txLines[compIdx])
				}
			}
		})
	}
}
