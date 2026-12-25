package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// toolCallMessageUpdate is the wire shape Pi sends for a streaming tool call:
// the call's id and name sit in message.content[contentIndex].
func toolCallMessageUpdate(kind string, contentIndex int, id, name string) rpc.Event {
	raw := fmt.Sprintf(`{"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":"hi"},{"type":"toolCall","id":%q,"name":%q,"arguments":{"path":"notes.txt"}}]},"assistantMessageEvent":{"type":%q,"contentIndex":%d}}`, id, name, kind, contentIndex)
	return rpc.Event{Type: "message_update", Raw: json.RawMessage(raw)}
}

func rowCount(app *App) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return len(app.toolCards)
}

func TestNestedToolCallsStayInsideParent(t *testing.T) {
	app := newSizedApp(100, 24)
	for _, raw := range []string{
		`{"type":"tool_execution_start","toolCallId":"p","toolName":"codemode","args":{}}`,
		`{"type":"tool_execution_start","toolCallId":"n","toolName":"read","args":{"path":"x"},"parentToolCallId":"p"}`,
		`{"type":"tool_execution_end","toolCallId":"n","toolName":"read","isError":false,"result":{},"parentToolCallId":"p"}`,
		`{"type":"tool_execution_end","toolCallId":"p","toolName":"codemode","isError":false,"durationMs":4200,"result":{}}`,
	} {
		typ := strings.Split(raw, `"`)[3]
		app.handleRPCEvent(rpc.Event{Type: typ, Raw: []byte(raw)})
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 {
		t.Fatalf("tool rows = %d, want only the parent row", len(app.toolCards))
	}
	if got := app.toolCards[0].card.ElapsedMs; got == nil || *got != 4200 {
		t.Fatalf("elapsed = %v, want Pi's durationMs 4200", got)
	}
}

func TestToolEndWithoutDurationUsesNativeClock(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"t","toolName":"read","args":{}}`)})
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_end", Raw: []byte(`{"type":"tool_execution_end","toolCallId":"t","toolName":"read","isError":false,"result":{}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || app.toolCards[0].card.ElapsedMs == nil {
		t.Fatalf("row without durationMs must still get a native elapsed time")
	}
}

// A nested end must not fall back to the newest running row with the same name.
func TestNestedEndDoesNotFinishUnrelatedRunningRow(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"top","toolName":"read","args":{}}`)})
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_end", Raw: []byte(`{"type":"tool_execution_end","toolCallId":"nested","toolName":"read","isError":false,"result":{},"parentToolCallId":"other"}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || !app.toolCards[0].card.Running {
		t.Fatalf("top-level row changed by a nested end: rows=%d running=%v", len(app.toolCards), len(app.toolCards) > 0 && app.toolCards[0].card.Running)
	}
}

// A nested tool_execution_update must not touch the newest running row with the same name.
func TestNestedUpdateLeavesUnrelatedRowAlone(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"top","toolName":"read","args":{}}`)})
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_update", Raw: []byte(`{"type":"tool_execution_update","toolCallId":"nested","toolName":"read","partialResult":{"content":[{"type":"text","text":"nested-out"}]},"parentToolCallId":"other"}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || strings.Contains(app.toolCards[0].card.Output, "nested-out") {
		t.Fatalf("nested update changed the top-level row")
	}
}

// The plan's fixture: toolcall_start carries contentIndex, and the id and name live in message.content.
func TestToolCallRowAppearsWhileArgumentsStream(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(toolCallMessageUpdate("toolcall_start", 1, "c1", "read"))
	if n := rowCount(app); n != 1 {
		t.Fatalf("no row while arguments stream: rows = %d", n)
	}
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"read","args":{"path":"notes.txt"}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 {
		t.Fatalf("rows after start = %d, want the same single row", len(app.toolCards))
	}
	if c := app.toolCards[0].card; c.ID != "c1" || c.Status != "running" || !c.Running {
		t.Fatalf("start did not promote the streamed row: id=%q status=%q running=%v", c.ID, c.Status, c.Running)
	}
}

func TestToolCallDeltaAndEndKeepOneRow(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(toolCallMessageUpdate("toolcall_start", 1, "c3", "read"))
	app.handleRPCEvent(toolCallMessageUpdate("toolcall_delta", 1, "c3", "read"))
	app.handleRPCEvent(toolCallMessageUpdate("toolcall_end", 1, "c3", "read"))
	if n := rowCount(app); n != 1 {
		t.Fatalf("rows = %d, want 1 for one streamed call", n)
	}
}

func TestAbortedOrErroredMessageEndsUnstartedRowAsFailed(t *testing.T) {
	for _, reason := range []string{"aborted", "error"} {
		app := newSizedApp(100, 24)
		app.handleRPCEvent(toolCallMessageUpdate("toolcall_end", 1, "c2", "read"))
		app.handleRPCEvent(rpc.Event{Type: "message_end", Raw: []byte(fmt.Sprintf(`{"type":"message_end","message":{"role":"assistant","stopReason":%q,"content":[]}}`, reason))})
		app.mu.Lock()
		if len(app.toolCards) != 1 {
			app.mu.Unlock()
			t.Fatalf("%s: rows = %d, want 1", reason, len(app.toolCards))
		}
		card := app.toolCards[0].card
		app.mu.Unlock()
		if card.Running || card.Status != "error" || !card.IsError {
			t.Fatalf("%s: row running=%v status=%q isError=%v, want failed and not running", reason, card.Running, card.Status, card.IsError)
		}
	}
}

func TestRequestStartTimestampBecomesNextToolRowStart(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "request_start", Raw: []byte(`{"type":"request_start","timestamp":1700000000000}`)})
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"x"}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || app.toolCards[0].card.StartedAt == nil || *app.toolCards[0].card.StartedAt != 1700000000000 {
		t.Fatalf("tool row start = %v, want request_start timestamp", app.toolCards)
	}
}

// The timestamp is taken when the streaming row is created, and kept when it starts executing;
// a later request_start must not overwrite it.
func TestRequestStartTimestampSurvivesStreamingToExecution(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "request_start", Raw: []byte(`{"type":"request_start","timestamp":1700000000000}`)})
	app.handleRPCEvent(toolCallMessageUpdate("toolcall_start", 1, "c4", "read"))
	app.handleRPCEvent(rpc.Event{Type: "request_start", Raw: []byte(`{"type":"request_start","timestamp":1700000009000}`)})
	app.handleRPCEvent(rpc.Event{Type: "tool_execution_start", Raw: []byte(`{"type":"tool_execution_start","toolCallId":"c4","toolName":"read","args":{"path":"notes.txt"}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || app.toolCards[0].card.StartedAt == nil || *app.toolCards[0].card.StartedAt != 1700000000000 {
		t.Fatalf("streamed row start lost or overwritten")
	}
}

func TestRequestStartTimestampBecomesNextThinkingRowStart(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "request_start", Raw: []byte(`{"type":"request_start","timestamp":1700000000000}`)})
	app.handleRPCEvent(rpc.Event{Type: "message_update", Raw: []byte(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start"}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 || app.toolCards[0].card.StartedAt == nil || *app.toolCards[0].card.StartedAt != 1700000000000 {
		t.Fatalf("thinking row start not taken from request_start")
	}
}

func TestManualCompactionFailureTextIsNotDoubled(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"errorMessage":"Compaction failed: Nothing to compact (session too small)"}`)})
	if got := strings.Count(transcriptText(app), "Compaction failed:"); got != 1 {
		t.Fatalf("prefix appears %d times, want 1", got)
	}
}

func TestCompactionErrorWithoutPrefixGetsOne(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"errorMessage":"Nothing to compact"}`)})
	if got := strings.Count(transcriptText(app), "Compaction failed: Nothing to compact"); got != 1 {
		t.Fatalf("error line count = %d, want 1", got)
	}
}

func TestCompactionEndWithoutResultDrawsNoCard(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"threshold","aborted":false}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 0 {
		t.Fatalf("a compaction_end without a result must draw no card")
	}
}

func TestCompactionEndAndEntryAppendedDrawOneCard(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: []byte(`{"type":"compaction_end","reason":"manual","aborted":false,"result":{"summary":"S","tokensBefore":10}}`)})
	app.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(`{"type":"entry_appended","entry":{"type":"compaction"}}`)})
	app.mu.Lock()
	defer app.mu.Unlock()
	if len(app.toolCards) != 1 {
		t.Fatalf("compaction cards = %d, want 1", len(app.toolCards))
	}
}

// A custom message delivered as message_end and as entry_appended renders once, in either order.
func TestCustomMessageDeliveredThroughBothEventsDrawsOnce(t *testing.T) {
	entry := `{"type":"entry_appended","entry":{"type":"custom_message","id":"e1","timestamp":"1970-01-01T00:00:00.007Z","customType":"pi-status","content":"ignored","display":true,"details":{"semantic":{"summary":"entry once","tone":"success","disposition":"activity","detail":{"kind":"text","lines":[{"text":"detail-line-for-entry-once"}]}}}}}`

	app := newSizedApp(100, 24)
	app.handleRPCEvent(semanticCustomEvent("entry once", "true"))
	app.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(entry)})
	if got := strings.Count(transcriptText(app), "entry once"); got != 1 {
		t.Fatalf("message_end then entry: drawn %d times, want 1", got)
	}

	app2 := newSizedApp(100, 24)
	app2.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(entry)})
	app2.handleRPCEvent(semanticCustomEvent("entry once", "true"))
	if got := strings.Count(transcriptText(app2), "entry once"); got != 1 {
		t.Fatalf("entry then message_end: drawn %d times, want 1", got)
	}
}

// An entry_appended custom message with no message_end still draws, once.
func TestCustomMessageEntryAloneDraws(t *testing.T) {
	app := newSizedApp(100, 24)
	entry := `{"type":"entry_appended","entry":{"type":"custom_message","id":"e5","timestamp":"1970-01-01T00:00:00.009Z","customType":"pi-status","content":"ignored","display":true,"details":{"semantic":{"summary":"entry only","tone":"success","disposition":"activity","detail":{"kind":"text","lines":[{"text":"detail-entry-only"}]}}}}}`
	app.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(entry)})
	if got := strings.Count(transcriptText(app), "entry only"); got != 1 {
		t.Fatalf("entry-only custom message drawn %d times, want 1", got)
	}
}

func TestHiddenCustomMessageEntryDrawsNothing(t *testing.T) {
	app := newSizedApp(100, 24)
	entry := `{"type":"entry_appended","entry":{"type":"custom_message","id":"e2","timestamp":"1970-01-01T00:00:00.011Z","customType":"pi-status","content":"ignored","display":false,"details":{"semantic":{"summary":"hidden entry","tone":"success","disposition":"activity","detail":{"kind":"text","lines":[{"text":"hidden-detail"}]}}}}}`
	app.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(entry)})
	if got := strings.Count(transcriptText(app), "hidden entry"); got != 0 {
		t.Fatalf("hidden custom message drawn %d times, want 0", got)
	}
}

// statsServer counts get_session_stats requests and answers with a fixed footer.
func statsCounter(t *testing.T) (*App, func() int) {
	t.Helper()
	var served int
	var mu sync.Mutex
	replies := []string{
		`{"sessionId":"s1","tokens":{"input":1,"output":0,"cacheRead":0,"cacheWrite":0,"total":1},"cost":0,"contextUsage":{"contextWindow":200000,"percent":1},"footer":{"cwd":"/x","gitBranch":null,"compactionCount":0,"usingSubscription":false,"availableProviderCount":1}}`,
	}
	app := footerTestApp(t, serveStatsReplies(replies, &served, &mu))
	footerTestState(t, app)
	return app, func() int {
		mu.Lock()
		defer mu.Unlock()
		return served
	}
}

// context_limit_changed asks Pi for session stats so the footer shows the new limit.
func TestContextLimitChangeRefreshesFooter(t *testing.T) {
	app, countServed := statsCounter(t)
	app.handleRPCEvent(rpc.Event{Type: "context_limit_changed", Raw: []byte(`{"type":"context_limit_changed","contextLimit":100000}`)})
	footerTestWaitFor(t, "context_limit_changed refresh", func() bool { return countServed() == 1 })
}

// A usage entry changes the footer totals, so it refreshes them too.
func TestUsageEntryRefreshesFooter(t *testing.T) {
	app, countServed := statsCounter(t)
	app.handleRPCEvent(rpc.Event{Type: "entry_appended", Raw: []byte(`{"type":"entry_appended","entry":{"type":"usage","id":"u1","kind":"turn"}}`)})
	footerTestWaitFor(t, "usage entry refresh", func() bool { return countServed() == 1 })
}
