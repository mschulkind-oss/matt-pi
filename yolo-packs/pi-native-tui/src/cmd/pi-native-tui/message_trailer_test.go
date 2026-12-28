package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const rawOrQuotaProviderError = `429: {"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"{\"error\":\"overloaded\"}","provider_name":"Morph","provider_error_code":"service_overloaded","limit_source":"upstream_provider_shared_pool","retry_after_seconds":2}}}`

func TestFormatCompactProviderErrorMatchesCore(t *testing.T) {
	cases := []struct{ in, want string }{
		{rawOrQuotaProviderError, "429 Provider returned error (Morph, service_overloaded, upstream_provider_shared_pool, retry after 2s)"},
		{`{"error":{"message":"Overloaded","code":529}}`, "529 Overloaded"},
		{"Connection error.: fetch failed", "Connection error.: fetch failed"},
		{"429: {not json", "429: {not json"},
		{"", ""},
	}
	for _, c := range cases {
		if got := formatCompactProviderError(c.in); got != c.want {
			t.Fatalf("formatCompactProviderError(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestMessageTrailerTextPerStopReason(t *testing.T) {
	cases := []struct {
		name     string
		msg      rpc.TranscriptMessage
		retrying bool
		want     string
	}{
		{"length", rpc.TranscriptMessage{StopReason: "length"}, false, "Response was truncated before completion."},
		{"aborted empty", rpc.TranscriptMessage{StopReason: "aborted"}, false, "Operation aborted"},
		{"aborted generic", rpc.TranscriptMessage{StopReason: "aborted", ErrorMessage: "Request was aborted"}, false, "Operation aborted"},
		{"aborted detail", rpc.TranscriptMessage{StopReason: "aborted", ErrorMessage: "user cancelled"}, false, "user cancelled"},
		{"error empty", rpc.TranscriptMessage{StopReason: "error"}, false, "Error: Unknown error"},
		{"error compact", rpc.TranscriptMessage{StopReason: "error", ErrorMessage: `{"error":{"message":"Overloaded","code":529}}`}, false, "Error: 529 Overloaded"},
		{"error during retry draws nothing", rpc.TranscriptMessage{StopReason: "error", ErrorMessage: "boom"}, true, ""},
		{"stop draws nothing", rpc.TranscriptMessage{StopReason: "stop"}, false, ""},
		{"toolUse draws nothing", rpc.TranscriptMessage{StopReason: "toolUse"}, false, ""},
	}
	for _, c := range cases {
		if got := messageTrailerText(c.msg, c.retrying); got != c.want {
			t.Fatalf("%s: messageTrailerText = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestTranscriptMessageDecodesStopReasonAndRedaction(t *testing.T) {
	var msg rpc.TranscriptMessage
	raw := `{"role":"assistant","stopReason":"error","errorMessage":"boom","content":[{"type":"thinking","thinking":"","redacted":true,"thinkingSignature":"opaque"}]}`
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatal(err)
	}
	if msg.StopReason != "error" || msg.ErrorMessage != "boom" {
		t.Fatalf("decoded stopReason=%q errorMessage=%q", msg.StopReason, msg.ErrorMessage)
	}
	if len(msg.Blocks) != 1 || !msg.Blocks[0].Redacted {
		t.Fatalf("redacted block not decoded: %+v", msg.Blocks)
	}
}

func TestLiveMessageEndDrawsLengthTrailer(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_end",
		Raw:  json.RawMessage(`{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[]}}`),
	}})
	if got := activityViewport(app); !strings.Contains(got, "Response was truncated before completion.") {
		t.Fatalf("length trailer missing from transcript:\n%s", got)
	}
}

func TestLiveErrorTrailerIsSuppressedDuringRetry(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "auto_retry_start",
		Raw:  json.RawMessage(`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":0,"errorMessage":"x"}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_end",
		Raw:  json.RawMessage(`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"Overloaded-marker-xyz","content":[]}}`),
	}})
	if got := activityViewport(app); strings.Contains(got, "Overloaded-marker-xyz") {
		t.Fatalf("error trailer drawn during retry:\n%s", got)
	}
}

// auto_retry_start updates the editor border countdown and renders a single
// compact live retry activity row in the transcript without leaking raw JSON.
func TestAutoRetryStartAddsCompactRetryActivityRow(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 30, AgentDir: t.TempDir()})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "auto_retry_start",
		Raw:  json.RawMessage(`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"429 {\"type\":\"error\",\"error\":{\"message\":\"Rate limit reached\"}}"}`),
	}})
	got := activityViewport(app)
	if !strings.Contains(got, "retry") || !strings.Contains(got, "429 Rate limit reached · retry 1/3") {
		t.Fatalf("auto_retry_start missing compact retry activity row:\n%s", got)
	}
	if strings.Contains(got, `{"type":"error"`) {
		t.Fatalf("auto_retry_start leaked raw JSON into collapsed retry row:\n%s", got)
	}
	if view := stripTestANSI(app.View().Content); !strings.Contains(view, "Retrying (1/3) in") {
		t.Fatalf("retry countdown missing from the editor border:\n%s", view)
	}
}

func TestHydratedAssistantDrawsErrorTrailerCompact(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
	var msg rpc.TranscriptMessage
	raw := `{"role":"assistant","stopReason":"error","errorMessage":"{\"error\":{\"message\":\"Overloaded\",\"code\":529}}","content":[{"type":"text","text":"partial"}]}`
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	app.hydrateMessagesLocked([]rpc.TranscriptMessage{msg})
	app.mu.Unlock()
	if got := activityViewport(app); !strings.Contains(got, "Error: 529 Overloaded") {
		t.Fatalf("hydrated error trailer missing:\n%s", got)
	}
}

func TestTrailerWrapsAtNewWidth(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
	tb := &textBlock{text: "Error: " + strings.Repeat("word ", 12)}
	narrow := app.drawTrailerLocked(tb, 20)
	wide := app.drawTrailerLocked(tb, 120)
	if len(narrow) <= len(wide) {
		t.Fatalf("trailer did not rewrap: narrow=%d wide=%d", len(narrow), len(wide))
	}
}

func TestHiddenThinkingDrawsMarkerWithoutReasoning(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.showThinking = false
	app.mu.Unlock()
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"SECRETPLAN"}}`),
	}})
	got := activityViewport(app)
	if strings.Contains(got, "✦ Thinking...") {
		t.Fatalf("hidden thinking must not render a phantom Thinking... row:\n%s", got)
	}
	if strings.Contains(got, "SECRETPLAN") {
		t.Fatalf("hidden thinking leaked into viewport:\n%s", got)
	}
}

func TestRedactedReasoningDrawsRowEvenWhenHidden(t *testing.T) {
	for _, show := range []bool{true, false} {
		app := NewApp(AppConfig{Columns: 80, Rows: 30, AgentDir: t.TempDir()})
		app.mu.Lock()
		app.prefs.RestingMode = restingHeadTail
		app.showThinking = show
		var msg rpc.TranscriptMessage
		raw := `{"role":"assistant","content":[{"type":"thinking","thinking":"","redacted":true,"thinkingSignature":"a"},{"type":"thinking","thinking":"[Reasoning redacted]","redacted":true,"thinkingSignature":"b"}]}`
		if err := json.Unmarshal([]byte(raw), &msg); err != nil {
			t.Fatal(err)
		}
		app.hydrateMessagesLocked([]rpc.TranscriptMessage{msg})
		app.mu.Unlock()
		got := activityViewport(app)
		if n := strings.Count(got, "Reasoning redacted"); n != 1 {
			t.Fatalf("show=%v: want one redacted row for consecutive blocks, got %d:\n%s", show, n, got)
		}
		if strings.Contains(got, "[Reasoning redacted]") {
			t.Fatalf("provider placeholder printed as reasoning text:\n%s", got)
		}
	}
}
