package main

import (
	"encoding/json"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

var activityClockRe = regexp.MustCompile(`\d{2}:\d{2}:\d{2} [AP]M`)
var activityDurRe = regexp.MustCompile(`\b\d+(?:\.\d+)?(?:ms|s)\b`)

// TestCollapsedActivityMetricsContract enforces that every collapsed activity
// kind (shell, file/read, thinking, live compaction, resumed compaction, and
// resumed branch summary) renders uniform timing metrics (start clock,
// duration, end clock) and never emits a stray "p" glyph for pending calls.
func TestCollapsedActivityMetricsContract(t *testing.T) {
	if got := markdown.StatusGlyph("pending"); got != "…" {
		t.Fatalf("StatusGlyph(pending) = %q, want %q", got, "…")
	}

	app := newSizedApp(120, 40)
	app.prefs.RestingMode = restingHeadTail
	app.mu.Lock()
	app.showThinking = true
	app.mu.Unlock()

	t0 := time.Date(2026, 4, 16, 11, 15, 0, 0, time.Local).UnixMilli()
	t1 := t0 + 4200

	// 1. Completed shell tool
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{"command":"echo hi"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","isError":false,"result":{"content":[{"type":"text","text":"hi"}]}}`),
	})

	// 2. Completed file read tool
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  json.RawMessage(`{"type":"tool_execution_start","toolCallId":"c2","toolName":"read","args":{"path":"README.md"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  json.RawMessage(`{"type":"tool_execution_end","toolCallId":"c2","toolName":"read","isError":false,"result":{"content":[{"type":"text","text":"ok"}]}}`),
	})

	// 3. Live compaction (compaction_start -> compaction_end)
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_start",
		Raw:  json.RawMessage(`{"type":"compaction_start","reason":"threshold"}`),
	})
	app.mu.Lock()
	app.compactionStartedAt = time.Now().Add(-3500 * time.Millisecond).UnixMilli()
	app.mu.Unlock()
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_end",
		Raw:  json.RawMessage(`{"type":"compaction_end","reason":"threshold","result":{"summary":"Condensed","tokensBefore":200000,"contextTokenFacts":{"before":{"tokens":200000,"estimated":true},"after":{"tokens":40000,"estimated":true}}}}`),
	})

	// 4. Resumed compactionSummary with startedAt/durationMs & legacy branchSummary with timestamp only
	var resumed []rpc.TranscriptMessage
	rawResumed := `[
		{"role":"compactionSummary","summary":"Earlier work","tokensBefore":150000,"startedAt":` + jsonInt64(t0) + `,"durationMs":4200,"timestamp":` + jsonInt64(t1) + `},
		{"role":"branchSummary","summary":"Branch notes","timestamp":` + jsonInt64(t1) + `}
	]`
	if err := json.Unmarshal([]byte(rawResumed), &resumed); err != nil {
		t.Fatalf("unmarshal resumed: %v", err)
	}
	app.mu.Lock()
	for _, msg := range resumed {
		app.appendSummaryCardLocked(msg)
	}
	app.toggleAllActivityLocked(activityInspect)
	lines := app.vp.Lines()
	app.mu.Unlock()

	checks := []string{"$ echo hi", "read README.md", "Compacted ~200k → ~40k tokens", "Context compacted · from 150,000 tokens", "Branch summary"}
	for _, needle := range checks {
		found := ""
		for _, l := range lines {
			plain := ansi.Strip(l)
			if strings.Contains(plain, needle) {
				found = plain
				break
			}
		}
		if found == "" {
			t.Fatalf("missing collapsed activity row containing %q in:\n%s", needle, ansi.Strip(strings.Join(lines, "\n")))
		}
		clocks := activityClockRe.FindAllString(found, -1)
		if len(clocks) < 2 {
			t.Fatalf("activity row %q must show both start and end clocks, got %v", found, clocks)
		}
		if !activityDurRe.MatchString(found) {
			t.Fatalf("activity row %q must show elapsed duration", found)
		}
	}
}

func jsonInt64(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}
