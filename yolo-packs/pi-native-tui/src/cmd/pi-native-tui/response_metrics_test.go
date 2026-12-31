package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestFormatResponseMetricsLabelMatchesPiCore(t *testing.T) {
	tok := func(n int) *int { return &n }
	cases := []struct {
		name string
		m    rpc.ResponseMetrics
		want string
	}{
		{
			name: "reported tokens with rate",
			m:    rpc.ResponseMetrics{ElapsedMs: 2000, OutputTokens: tok(120), Basis: "sdk-reported"},
			want: "2.0s ↓ 120 60.0 tok/s",
		},
		{
			name: "sub-second suppresses rate",
			m:    rpc.ResponseMetrics{ElapsedMs: 750, OutputTokens: tok(17), Basis: "sdk-reported"},
			want: "0.8s ↓ 17 ? tok/s",
		},
		{
			name: "sdk-estimate carries tilde prefix",
			m:    rpc.ResponseMetrics{ElapsedMs: 2500, OutputTokens: tok(1500), Basis: "sdk-estimate"},
			want: "2.5s ↓ ~1.5k ~600.0 tok/s",
		},
		{
			name: "minute span and opaque output",
			m:    rpc.ResponseMetrics{ElapsedMs: 65000, Basis: "unknown"},
			want: "1m5s ↓ ? ? tok/s",
		},
	}
	for _, tc := range cases {
		if got := formatResponseMetricsLabel(tc.m); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestRequestStartShowsWaitingModelRowAndClearsOnVisibleStream(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 24})
	startMs := time.Now().UnixMilli() - 1200

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})
	rawReq, _ := json.Marshal(map[string]any{"type": "request_start", "timestamp": startMs})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "request_start", Raw: rawReq}})

	viewWaiting := stripTestANSI(app.View().Content)
	if !strings.Contains(viewWaiting, "model") || !strings.Contains(viewWaiting, "waiting on model") {
		t.Fatalf("expected live 'model | waiting on model' row after request_start, got:\n%s", viewWaiting)
	}

	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Hi!"}}`),
	}})
	viewText := stripTestANSI(app.View().Content)
	if strings.Contains(viewText, "waiting on model") {
		t.Fatalf("waiting on model row must clear once text_delta arrives, got:\n%s", viewText)
	}
}

func TestLiveResponseMetricsRendersPerAnswerLineAndRowTokens(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 30, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.mu.Unlock()

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_start", Raw: json.RawMessage(`{"type":"agent_start"}`)}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw: json.RawMessage(`{
			"type":"message_update",
			"responseMetrics":{"version":1,"startedAt":1000,"elapsedMs":500,"outputTokens":40,"reasoningTokens":18,"basis":"sdk-reported","phase":"streaming"},
			"assistantMessageEvent":{"type":"thinking_delta","delta":"Reasoning step."}
		}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_end"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Final answer."}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_end",
		Raw: json.RawMessage(`{
			"type":"message_end",
			"responseMetrics":{"version":1,"startedAt":1000,"endedAt":3000,"elapsedMs":2000,"outputTokens":120,"reasoningTokens":45,"basis":"sdk-reported","phase":"finished"},
			"message":{"role":"assistant","stopReason":"stop","content":[{"type":"thinking","thinking":"Reasoning step."},{"type":"text","text":"Final answer."}]}
		}`),
	}})

	app.mu.Lock()
	transcript := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(transcript, "✻ 45") {
		t.Fatalf("expected thinking row to display reported reasoning tokens '✻ 45', got:\n%s", transcript)
	}
	if !strings.Contains(transcript, "Final answer.") {
		t.Fatalf("expected assistant reply in transcript, got:\n%s", transcript)
	}
	if !strings.Contains(transcript, "2.0s ↓ 120 60.0 tok/s") {
		t.Fatalf("expected per-answer dim metrics line below reply, got:\n%s", transcript)
	}
}

func TestHydrateRestoresPersistedMetricsRowTokensAndThinkingTimings(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 30, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.mu.Unlock()

	startedAt := time.Date(2026, 10, 16, 10, 0, 0, 0, time.Local).UnixMilli()
	thinkingEndedAt := startedAt + 1500
	endedAt := float64(startedAt + 2000)

	raw := json.RawMessage(`{
		"messages": [
			{
				"role": "assistant",
				"timestamp": ` + jsonInt(startedAt+2000) + `,
				"requestStartedAt": ` + jsonInt(startedAt) + `,
				"stopReason": "toolUse",
				"content": [
					{"type": "thinking", "thinking": "Inspecting file."},
					{"type": "toolCall", "id": "call-1", "name": "read", "arguments": {"path": "notes.txt"}}
				],
				"responseMetrics": {
					"version": 1,
					"startedAt": ` + jsonInt(startedAt) + `,
					"endedAt": ` + jsonFloat(endedAt) + `,
					"elapsedMs": 2000,
					"outputTokens": 84,
					"basis": "sdk-estimate",
					"phase": "finished"
				},
				"thinkingTimings": {
					"v": 1,
					"parts": [{"index": 0, "startedAt": ` + jsonInt(startedAt) + `, "endedAt": ` + jsonInt(thinkingEndedAt) + `}]
				}
			},
			{
				"role": "assistant",
				"timestamp": ` + jsonInt(startedAt+5000) + `,
				"stopReason": "stop",
				"content": [
					{"type": "text", "text": "Resumed final answer."}
				],
				"responseMetrics": {
					"version": 1,
					"startedAt": ` + jsonInt(startedAt+3000) + `,
					"endedAt": ` + jsonInt(startedAt+5000) + `,
					"elapsedMs": 2000,
					"outputTokens": 120,
					"basis": "sdk-reported",
					"phase": "finished"
				}
			}
		]
	}`)
	var res struct {
		Messages []rpc.TranscriptMessage `json:"messages"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		t.Fatalf("unmarshal get_messages: %v", err)
	}

	app.mu.Lock()
	app.hydrateMessagesLocked(res.Messages)
	transcript := stripTestANSI(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()

	if !strings.Contains(transcript, "1.5s") {
		t.Fatalf("expected resumed thinking row duration '1.5s' from thinkingTimings, got:\n%s", transcript)
	}
	if !strings.Contains(transcript, "↓ ~84") {
		t.Fatalf("expected resumed thinking/tool rows to display estimated owner tokens '↓ ~84', got:\n%s", transcript)
	}
	if strings.Contains(transcript, "2.0s ↓ ~84") {
		t.Fatalf("tool-call assistant step must not render a per-answer metrics line, got:\n%s", transcript)
	}
	if !strings.Contains(transcript, "2.0s ↓ 120 60.0 tok/s") {
		t.Fatalf("expected resumed terminal answer to render per-answer metrics line, got:\n%s", transcript)
	}
}

func jsonInt(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func jsonFloat(v float64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
