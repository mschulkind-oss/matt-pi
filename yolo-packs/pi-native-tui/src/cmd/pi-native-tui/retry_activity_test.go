package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const streamIdleTimeoutError = "Provider stream timed out: no data for 60000ms (streamIdleTimeoutMs)"

func sendEmptyAssistantError(app *App, errMsg string) {
	raw, _ := json.Marshal(map[string]any{
		"type": "message_end",
		"message": map[string]any{
			"role":         "assistant",
			"stopReason":   "error",
			"errorMessage": errMsg,
			"content":      []any{},
		},
	})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "message_end", Raw: raw}})
}

func sendAutoRetryStart(app *App, attempt, maxAttempts, delayMs int, errMsg string) {
	raw, _ := json.Marshal(map[string]any{
		"type":         "auto_retry_start",
		"attempt":      attempt,
		"maxAttempts":  maxAttempts,
		"delayMs":      delayMs,
		"errorMessage": errMsg,
	})
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "auto_retry_start", Raw: raw}})
}

func sendAutoRetryEnd(app *App, success bool, attempt int, finalError string) {
	payload := map[string]any{
		"type":    "auto_retry_end",
		"success": success,
		"attempt": attempt,
	}
	if finalError != "" {
		payload["finalError"] = finalError
	}
	raw, _ := json.Marshal(payload)
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "auto_retry_end", Raw: raw}})
}

func TestForegroundAutoRetryCondensesThreeAttemptsAndRecoversInPlace(t *testing.T) {
	app := newSizedApp(120, 30)
	app.prefs.RestingMode = restingHeadTail

	// 3 consecutive stream idle timeouts (attempt 1 arrives BEFORE auto_retry_start,
	// attempts 2 and 3 arrive after turn_start).
	for attempt := 1; attempt <= 3; attempt++ {
		if attempt > 1 {
			app.Update(rpcEventMsg{ev: rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)}})
		}
		sendEmptyAssistantError(app, streamIdleTimeoutError)
		app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end","willRetry":true}`)}})
		sendAutoRetryStart(app, attempt, 3, 2000, streamIdleTimeoutError)

		tx := transcriptText(app)
		wantSummary := fmt.Sprintf("Model stream timed out (60s idle) · retry %d/3", attempt)
		if !strings.Contains(tx, "retry") || !strings.Contains(tx, wantSummary) {
			t.Fatalf("attempt %d missing live retry row %q:\n%s", attempt, wantSummary, tx)
		}
		if strings.Contains(tx, "Error: Provider stream timed out") {
			t.Fatalf("attempt %d leaked standalone red Error: paragraph:\n%s", attempt, tx)
		}
		if !containsBrailleSpinner(tx) {
			t.Fatalf("attempt %d live retry row missing Braille spinner:\n%s", attempt, tx)
		}
		if !activityClockRe.MatchString(tx) || !activityDurRe.MatchString(tx) {
			t.Fatalf("attempt %d live retry row missing start clock or elapsed duration:\n%s", attempt, tx)
		}
	}

	app.mu.Lock()
	cardCount := len(app.toolCards)
	if app.liveRetryCard != nil {
		s := time.Now().Add(-4200 * time.Millisecond).UnixMilli()
		app.liveRetryCard.card.StartedAt = &s
	}
	app.mu.Unlock()
	if cardCount != 1 {
		t.Fatalf("expected exactly 1 in-place retry card across 3 attempts, got %d", cardCount)
	}
	app.Update(activityTickMsg{})

	// Attempt 4 succeeds -> assistant message + auto_retry_end(success: true).
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Recovered reply."}}`),
	}})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_end",
		Raw:  json.RawMessage(`{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"Recovered reply."}]}}`),
	}})
	sendAutoRetryEnd(app, true, 3, "")

	app.mu.Lock()
	finalCards := len(app.toolCards)
	running := app.hasRunningActivityLocked()
	app.mu.Unlock()
	if finalCards != 1 {
		t.Fatalf("expected 1 retry card after recovery, got %d", finalCards)
	}
	if running {
		t.Fatalf("expected no running activity after recovery")
	}

	tx := transcriptText(app)
	if containsBrailleSpinner(tx) {
		t.Fatalf("stuck Braille spinner on recovered retry row:\n%s", tx)
	}
	if strings.Contains(tx, "Error: Provider stream timed out") {
		t.Fatalf("standalone Error: wall present after recovery:\n%s", tx)
	}
	if !strings.Contains(tx, "✓") || !strings.Contains(tx, "retry") || !strings.Contains(tx, "Model stream timed out (60s idle) ×3 · recovered") {
		t.Fatalf("recovered retry row missing ✓ / ×3 · recovered:\n%s", tx)
	}
	if !strings.Contains(tx, "Recovered reply.") {
		t.Fatalf("missing assistant reply after recovery:\n%s", tx)
	}

	// Verify clean folding into the resting activity summary in summary mode.
	app.mu.Lock()
	app.prefs.RestingMode = restingSummary
	app.applyRestingViewLocked(restingSummary)
	app.mu.Unlock()
	summaryTx := transcriptText(app)
	if !strings.Contains(summaryTx, "· activity ·") || !strings.Contains(summaryTx, "1 retry") {
		t.Fatalf("recovered retry row did not fold into resting activity summary:\n%s", summaryTx)
	}
}

func TestForegroundAutoRetryExhaustedTransitionsInPlaceToFailedWithRawErrorOnExpand(t *testing.T) {
	app := newSizedApp(120, 30)
	app.prefs.RestingMode = restingSummary

	for attempt := 1; attempt <= 3; attempt++ {
		if attempt > 1 {
			app.Update(rpcEventMsg{ev: rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)}})
		}
		sendEmptyAssistantError(app, streamIdleTimeoutError)
		app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end","willRetry":true}`)}})
		sendAutoRetryStart(app, attempt, 3, 2000, streamIdleTimeoutError)
	}

	// Final attempt also fails -> message_end + agent_end + auto_retry_end(success: false).
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "turn_start", Raw: json.RawMessage(`{"type":"turn_start"}`)}})
	sendEmptyAssistantError(app, streamIdleTimeoutError)
	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end", Raw: json.RawMessage(`{"type":"agent_end","willRetry":false}`)}})
	sendAutoRetryEnd(app, false, 3, streamIdleTimeoutError)

	app.mu.Lock()
	finalCards := len(app.toolCards)
	running := app.hasRunningActivityLocked()
	app.mu.Unlock()
	if finalCards != 1 {
		t.Fatalf("expected 1 retry card after exhaustion, got %d", finalCards)
	}
	if running {
		t.Fatalf("expected no running activity after exhaustion")
	}

	tx := transcriptText(app)
	if containsBrailleSpinner(tx) {
		t.Fatalf("stuck Braille spinner on failed retry row:\n%s", tx)
	}
	if strings.Contains(tx, "Error: Provider stream timed out") || strings.Contains(tx, "Retry failed:") {
		t.Fatalf("exhausted retry leaked standalone red Error:/Retry failed: paragraph:\n%s", tx)
	}
	if !strings.Contains(tx, "✗") || !strings.Contains(tx, "retry") || !strings.Contains(tx, "Model stream timed out (60s idle) ×3 · failed") {
		t.Fatalf("exhausted retry row missing ✗ / ×3 · failed:\n%s", tx)
	}

	// Expanding the retry card exposes the full raw error text.
	app.mu.Lock()
	expanded := true
	app.toolCards[0].expanded = &expanded
	app.updateActivityGroupLocked(app.toolCards[0].group)
	app.mu.Unlock()

	expandedTx := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	if !strings.Contains(expandedTx, streamIdleTimeoutError) {
		t.Fatalf("expanded failed retry row missing full raw error %q:\n%s", streamIdleTimeoutError, expandedTx)
	}
}
