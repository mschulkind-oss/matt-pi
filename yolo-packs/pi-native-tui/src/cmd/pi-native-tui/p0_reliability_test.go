package main

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestHydrationPreservesLiveStreamingState(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	// agent_start arrives before startup hydration completes.
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})

	// Late startup hydration reports stale IsStreaming=false from before agent_start.
	app.handleSessionHydrated(sessionHydratedMsg{
		state: rpc.SessionState{SessionID: "sess-1", IsStreaming: false},
		messages: []rpc.TranscriptMessage{
			{Role: "user", Text: "prior question"},
			{Role: "assistant", Text: "prior answer"},
		},
	})

	app.mu.Lock()
	stillStreaming := app.isStreaming
	app.mu.Unlock()
	if !stillStreaming {
		t.Fatalf("startup hydration must preserve live isStreaming=true")
	}

	// Submitting mid-turn must now dispatch steer rather than bare prompt.
	typeText(app, "mid-turn msg")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
	got := takeFrames(frames)
	if findFrame(t, got, "steer") == nil {
		t.Fatalf("expected steer after hydration preserved streaming, frames=%v", got)
	}

	// Hydrating with state.IsStreaming=true on an idle app adopts streaming=true.
	setStreaming(app, false)
	app.handleSessionHydrated(sessionHydratedMsg{
		state: rpc.SessionState{SessionID: "sess-1", IsStreaming: true},
	})
	app.mu.Lock()
	adopted := app.isStreaming
	app.mu.Unlock()
	if !adopted {
		t.Fatalf("hydration must adopt m.state.IsStreaming=true")
	}

	// Explicit session switch (reset=true to a different session ID) adopts target session's IsStreaming.
	app.handleSessionHydrated(sessionHydratedMsg{
		state: rpc.SessionState{SessionID: "sess-2", IsStreaming: false},
		reset: true,
	})
	app.mu.Lock()
	afterSwitch := app.isStreaming
	app.mu.Unlock()
	if afterSwitch {
		t.Fatalf("switching to a different idle session with reset=true must clear isStreaming")
	}
}

func TestLiveEventsHealStreamingState(t *testing.T) {
	cases := []struct {
		name string
		ev   rpc.Event
		want bool
	}{
		{"turn_start", rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)}, true},
		{"message_start_assistant", rpc.Event{Type: "message_start", Raw: json.RawMessage(`{"type":"message_start","message":{"role":"assistant","content":[]}}`)}, true},
		{"message_start_user", rpc.Event{Type: "message_start", Raw: json.RawMessage(`{"type":"message_start","message":{"role":"user","content":"hi"}}`)}, true},
		{"message_start_custom_does_not_stream", rpc.Event{Type: "message_start", Raw: json.RawMessage(`{"type":"message_start","message":{"role":"custom","content":"note"}}`)}, false},
		{"message_update", rpc.Event{Type: "message_update", Raw: json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}`)}, true},
		{"tool_execution_start", rpc.Event{Type: "tool_execution_start", Raw: json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"read","args":{"path":"a.go"}}`)}, true},
		{"tool_execution_update", rpc.Event{Type: "tool_execution_update", Raw: json.RawMessage(`{"type":"tool_execution_update","toolCallId":"c1","toolName":"read","partialResult":{"content":[{"type":"text","text":"x"}]}}`)}, true},
		{"tool_execution_end", rpc.Event{Type: "tool_execution_end", Raw: json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c1","toolName":"read"}`)}, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := newSizedApp(100, 30)
			setStreaming(app, false)
			app.Update(rpcEventMsg{ev: tc.ev})
			app.mu.Lock()
			got := app.isStreaming
			app.mu.Unlock()
			if got != tc.want {
				t.Fatalf("%s: isStreaming = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestPromptAlwaysPassesStreamingBehavior(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()

	typeText(app, "enter msg")
	app.Update(keySpecial(tea.KeyEnter))
	typeText(app, "alt enter msg")
	pressAltEnter(app)
	typeText(app, "ctrl enter msg")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	drainSendCh(app)

	var prompts []map[string]any
	for _, f := range takeFrames(frames) {
		if f["type"] == "prompt" {
			prompts = append(prompts, f)
		}
	}
	if len(prompts) != 3 {
		t.Fatalf("expected 3 prompt frames, got %d: %v", len(prompts), prompts)
	}
	want := []string{"steer", "followUp", "steer"}
	for i, w := range want {
		if prompts[i]["streamingBehavior"] != w {
			t.Fatalf("prompt[%d] streamingBehavior = %v, want %q", i, prompts[i]["streamingBehavior"], w)
		}
	}
}

func TestPromptRPCAlreadyProcessingRetriesViaSteer(t *testing.T) {
	var mu sync.Mutex
	var calls []map[string]any
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if msg["type"] == "editor_state" {
			return
		}
		mu.Lock()
		calls = append(calls, msg)
		mu.Unlock()
		id := msg["id"]
		if id == nil {
			return
		}
		if msg["type"] == "prompt" {
			writeResp(map[string]any{
				"id": id, "type": "response", "command": "prompt", "success": false,
				"error": "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			})
			return
		}
		writeResp(map[string]any{
			"id": id, "type": "response", "command": msg["type"], "success": true,
			"data": map[string]any{"disposition": "queued"},
		})
	})
	defer cleanup()

	typeText(app, "dont drop me")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	mu.Lock()
	gotCalls := append([]map[string]any(nil), calls...)
	mu.Unlock()

	sawPrompt, sawSteer := false, false
	for _, c := range gotCalls {
		if c["type"] == "prompt" && c["message"] == "dont drop me" {
			sawPrompt = true
		}
		if c["type"] == "steer" && c["message"] == "dont drop me" {
			sawSteer = true
		}
	}
	if !sawPrompt || !sawSteer {
		t.Fatalf("expected prompt failure to retry via steer, calls=%v", gotCalls)
	}
	app.mu.Lock()
	healed := app.isStreaming
	ed := app.editor.Text()
	app.mu.Unlock()
	if !healed {
		t.Fatalf("expected already-processing rejection to heal isStreaming=true")
	}
	if ed != "" {
		t.Fatalf("successful steer retry should leave editor empty, got %q", ed)
	}
}

func TestPromptAndSteerRPCFailureRestoresEditorAndShowsNotice(t *testing.T) {
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		if id := msg["id"]; id != nil {
			writeResp(map[string]any{
				"id": id, "type": "response", "command": msg["type"], "success": false,
				"error": "backend rejected",
			})
		}
	})
	defer cleanup()

	// Case 1: idle prompt fails -> error notice + editor restored.
	typeText(app, "important message")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	if got := editorText(app); got != "important message" {
		t.Fatalf("failed prompt must restore text into editor, got %q", got)
	}
	if view := renderedView(app); !strings.Contains(view, "backend rejected") {
		t.Fatalf("failed prompt must show error notice, got:\n%s", view)
	}

	// Case 2: mid-turn steer fails -> removed from queue + error notice + editor restored.
	app.mu.Lock()
	app.editor.Clear()
	app.isStreaming = true
	app.mu.Unlock()

	typeText(app, "queued steer")
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	if got := editorText(app); got != "queued steer" {
		t.Fatalf("failed steer must restore text into editor, got %q", got)
	}
	if s, f := queuedCounts(app); s != 0 || f != 0 {
		t.Fatalf("failed steer must remove optimistic queue entry, got (%d, %d)", s, f)
	}
}

func TestWaitingOnModelActivityRowAppearsAfterToolEndAndClearsCleanly(t *testing.T) {
	app := newSizedApp(120, 36)
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.mu.Unlock()

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})
	for i := 1; i <= 5; i++ {
		id := json.RawMessage(`{"type":"tool_execution_start","toolCallId":"r` + string(rune('0'+i)) + `","toolName":"read","args":{"path":"f.go"}}`)
		app.Update(rpcEventMsg{ev: rpc.Event{Type: "tool_execution_start", Raw: id}})
		end := json.RawMessage(`{"type":"tool_execution_end","toolCallId":"r` + string(rune('0'+i)) + `","toolName":"read","durationMs":2}`)
		app.Update(rpcEventMsg{ev: rpc.Event{Type: "tool_execution_end", Raw: end}})
	}
	// toolResult message_start/message_end must NOT clear the waiting row.
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "message_start", Raw: json.RawMessage(`{"type":"message_start","message":{"role":"toolResult","content":[]}}`)}})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "message_end", Raw: json.RawMessage(`{"type":"message_end","message":{"role":"toolResult","content":[]}}`)}})

	app.mu.Lock()
	showingWait := app.showWaitingModelRowLocked()
	app.mu.Unlock()
	if !showingWait {
		t.Fatalf("expected active waiting-on-model row after tool_execution_end while streaming")
	}
	view := renderedView(app)
	if !strings.Contains(view, "waiting on model") {
		t.Fatalf("expected visible 'waiting on model' live activity row in view, got:\n%s", view)
	}

	// Next model text_delta removes the transient waiting row cleanly.
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"All done."}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end"}`)}})

	afterView := renderedView(app)
	app.mu.Lock()
	cardCount := len(app.toolCards)
	app.mu.Unlock()
	if strings.Contains(afterView, "waiting on model") {
		t.Fatalf("transient waiting row must disappear once model outputs text, got:\n%s", afterView)
	}
	if cardCount != 5 {
		t.Fatalf("expected exactly 5 real tool cards remaining, got %d", cardCount)
	}
}

func TestLiveThinkingVisibleWhenHideThinkingEnabledWithoutLeakingText(t *testing.T) {
	app := newSizedApp(120, 30)
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.prefs.HideThinking = true
	app.showThinking = false
	app.mu.Unlock()

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"secret chain of thought"}}`),
	}})

	app.mu.Lock()
	during := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(during, "thinking") {
		t.Fatalf("expected live thinking activity row even when hideThinking=true, got:\n%s", during)
	}
	if strings.Contains(during, "secret chain of thought") {
		t.Fatalf("hidden live thinking must not leak reasoning text, got:\n%s", during)
	}

	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_end"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end"}`)}})

	app.mu.Lock()
	after := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if strings.Contains(after, "thinking") {
		t.Fatalf("completed thinking row must hide again when hideThinking=true, got:\n%s", after)
	}
}

func TestPendingToolCallTicksAndAgentEndFinalizesOrphanedCards(t *testing.T) {
	app := newSizedApp(120, 30)
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.mu.Unlock()

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","id":"tc-1","toolName":"edit"}}`),
	}})

	app.mu.Lock()
	pendingActive := app.hasRunningActivityLocked()
	app.refreshRunningActivityLocked(time.Now().UnixMilli() + 2500)
	elapsed := app.toolCards[0].card.ElapsedMs
	app.mu.Unlock()
	if !pendingActive {
		t.Fatalf("pending tool call must count as active for live timer ticking")
	}
	if elapsed == nil || *elapsed < 2000 {
		t.Fatalf("pending tool call elapsed timer did not tick, got %v", elapsed)
	}

	// Start a running tool too, then end agent without tool_execution_end.
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"tc-2","toolName":"bash","args":{"command":"sleep 1"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end"}`)}})

	app.mu.Lock()
	stillRunning := app.hasRunningActivityLocked()
	plain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if stillRunning {
		t.Fatalf("agent_end must finalize all orphaned running/pending cards")
	}
	for _, r := range plain {
		if r >= 0x2800 && r <= 0x28ff {
			t.Fatalf("stuck braille spinner %q remained in transcript after agent_end:\n%s", r, plain)
		}
	}
}
