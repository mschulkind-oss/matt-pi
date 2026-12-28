package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// sendRPCEvent feeds one raw RPC event to the app, as the RPC reader does.
func sendRPCEvent(app *App, raw string) {
	var head struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal([]byte(raw), &head)
	app.handleRPCEvent(rpc.Event{Type: head.Type, Raw: json.RawMessage(raw)})
}

func TestWireNoticeEventsShowCoreText(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()

	sendRPCEvent(app, `{"type":"model_context_shrink_warning","warning":"Context shrank to fit the window","estimatedTokens":900,"windowTokens":1000}`)
	sendRPCEvent(app, `{"type":"hook_stall","extensionPath":"/ext/a.ts","event":"agent_end","durationMs":9000,"notice":"Extension a.ts is holding agent_end"}`)
	sendRPCEvent(app, `{"type":"tool_call_stall","toolCallId":"t1","toolName":"bash","durationMs":60000,"thresholdMs":30000,"notice":"bash has run 60s"}`)
	sendRPCEvent(app, `{"type":"loop_detected","shape":"identical","action":"ended","toolName":"read","args":{"path":"a"},"streak":3}`)
	sendRPCEvent(app, `{"type":"queue_update","steering":[],"followUp":[],"notice":"Queued message is held until the run finishes"}`)
	sendRPCEvent(app, `{"type":"model_fallback","fromModel":{"id":"gpt-a","name":"GPT A","provider":"openai"},"toModel":{"id":"claude-b","name":"Claude B","provider":"anthropic"},"reason":"rate-limit"}`)

	// Every rendered notice line must keep its exact 1-space left margin; unwrap
	// wrapped lines by removing only that verified margin rather than collapsing
	// whitespace with strings.Fields.
	lines := plainTranscript(app)
	unwrapped := make([]string, 0, len(lines))
	for _, raw := range lines {
		line := strings.TrimRight(raw, " ")
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, " ") || strings.HasPrefix(line, "  ") {
			t.Errorf("notice line must preserve exact 1-space left margin, got %q", line)
		}
		unwrapped = append(unwrapped, strings.TrimPrefix(line, " "))
	}
	joined := strings.Join(unwrapped, " ")
	for _, want := range []string{
		"Context shrank to fit the window",
		"Extension a.ts is holding agent_end",
		"bash has run 60s",
		"Stopped: the model made the same tool call 3 times in a row with an unchanged result (read {\"path\":\"a\"}). The session is still open; send a message to continue.",
		"Queued message is held until the run finishes",
		"Model fallback: openai/GPT A failed (rate-limit); switched to anthropic/Claude B for this session.",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("transcript missing %q\n%s", want, joined)
		}
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.sessionState.Model == nil || app.sessionState.Model.ID != "claude-b" {
		t.Fatalf("model_fallback must switch the session model, got %+v", app.sessionState.Model)
	}
}

func TestLoopRecoveredTextIncludesTokenDelta(t *testing.T) {
	before, after := 1200, 300
	got := formatLoopDetectedNotice(loopEvent{
		Shape: "rotation", Action: "recovered", ToolName: "read", Streak: 4,
		TokensBefore: &before, TokensAfter: &after,
	})
	want := "Recovered from loop: backed up before 4 repeated rotation calls, compacted context (1,200 -> 300 tokens), and resumed."
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestWorkingVisibleDefaultsOn(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	app.mu.Lock()
	defer app.mu.Unlock()
	if !app.workingVisible {
		t.Fatal("workingVisible must default to true, as Core does")
	}
}

func TestCtrlCFirstPressClearsSecondPressExits(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	ctrlC := tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl}

	_, cmd := app.Update(ctrlC)
	if cmd != nil {
		t.Fatal("a first Ctrl+C must not quit")
	}
	_, cmd = app.Update(ctrlC)
	if cmd == nil {
		t.Fatal("a second Ctrl+C within 500ms must quit")
	}
}

func TestCtrlCWhileStreamingDoesNotAbort(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	app.Update(tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl})
	drainSendCh(app)
	if findFrame(t, takeFrames(frames), "abort") != nil {
		t.Fatal("Ctrl+C must not abort a running turn; Esc does that")
	}
}

func TestEscAbortsCompactionAndRetry(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*App)
	}{
		{"compaction", func(a *App) { a.isCompacting = true }},
		{"retry", func(a *App) { a.isRetrying = true }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app, frames, cleanup := queueApp(t)
			defer cleanup()
			app.mu.Lock()
			tc.setup(app)
			app.mu.Unlock()

			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			// Not streaming, so the abort goes off the serial queue and may arrive after Esc returns.
			waitForFrame(t, frames, "abort")
		})
	}
}

func TestEscWhileStreamingRestoresQueueToEditor(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "first")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "second")
	pressAltEnter(app)
	drainSendCh(app)
	takeFrames(frames)

	app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	drainSendCh(app)

	if got := editorText(app); got != "first\n\nsecond" {
		t.Fatalf("Esc must restore queued messages to the editor, editor=%q", got)
	}
	got := takeFrames(frames)
	if findFrame(t, got, "clear_queue") == nil || findFrame(t, got, "abort") == nil {
		t.Fatalf("Esc while streaming must clear the queue and abort, frames=%v", got)
	}
}

func TestCtrlEnterFallsBackToAbortAndSendWhenNotBackgrounded(t *testing.T) {
	app, frames, cleanup := queueAppWithBackgroundReply(t, map[string]any{"backgrounded": false, "reason": "no backgroundable tool"})
	defer cleanup()
	setStreaming(app, true)
	startRunningBash(app)

	typeText(app, "check the log")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	drainSendCh(app)

	got := takeFrames(frames)
	if findFrame(t, got, "steer") != nil {
		t.Fatalf("a bash command that was not backgrounded must not get a steer, frames=%v", got)
	}
	if findFrame(t, got, "abort") == nil || findFrame(t, got, "prompt") == nil {
		t.Fatalf("Ctrl+Enter must fall back to abort and send, frames=%v", got)
	}
}

func TestRetryCountdownRoundsUpToWholeSeconds(t *testing.T) {
	app := &App{retryAttempt: 2, retryMax: 3, retryEndsAt: time.Now().Add(3200 * time.Millisecond)}
	if got := app.retryStatusTextLocked(time.Now()); got != "Retrying (2/3) in 4s..." {
		t.Fatalf("got %q", got)
	}
	if got := app.retryStatusTextLocked(app.retryEndsAt.Add(time.Second)); got != "Retrying (2/3) in 0s..." {
		t.Fatalf("expired countdown got %q", got)
	}
	unlimited := &App{retryAttempt: 4, retryMax: 0, retryEndsAt: time.Now().Add(31200 * time.Millisecond)}
	if got := unlimited.retryStatusTextLocked(time.Now()); got != "Retrying (#4) in 32s..." {
		t.Fatalf("unlimited got %q", got)
	}
}

func TestCompactionSpinnerShowsOnceInTopBorder(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.mu.Lock()
	app.workingVisible = true
	app.isStreaming = true
	app.isCompacting = true
	app.compactionReason = "manual"
	app.mu.Unlock()

	view := app.View().Content
	if n := strings.Count(view, "Compacting context..."); n != 1 {
		t.Fatalf("compaction must show one status, found %d in:\n%s", n, view)
	}
	if _, lines := statusScreen(app); len(lines) != 1 {
		t.Fatalf("compaction must not also render a working row, got %d spinner rows:\n%s", len(lines), view)
	}
}

func TestRetryCountdownShowsInTopBorder(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.mu.Lock()
	app.isStreaming = true
	app.isRetrying = true
	app.retryAttempt = 2
	app.retryMax = 3
	app.retryEndsAt = time.Now().Add(3 * time.Second)
	app.mu.Unlock()

	if view := app.View().Content; !strings.Contains(view, "Retrying (2/3) in") {
		t.Fatalf("retry countdown must show in the editor's top border, got:\n%s", view)
	}
}
