package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// TestResumedSummariesKeepContentAndExpand covers H7: a resumed transcript's
// compactionSummary and branchSummary must keep their summary text and token
// metadata in expandable activity rows, not collapse to raw role markers.
func TestResumedSummariesKeepContentAndExpand(t *testing.T) {
	app := NewApp(AppConfig{Columns: 90, Rows: 30})
	app.prefs.RestingMode = restingHeadTail
	var msgs []rpc.TranscriptMessage
	raw := `[
	{"role":"compactionSummary","summary":"Earlier work summary text","tokensBefore":50000,"timestamp":1},
	{"role":"branchSummary","summary":"Branch notes kept on resume","timestamp":2}
	]`
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		t.Fatalf("unmarshal transcript: %v", err)
	}
	app.mu.Lock()
	app.hydrateMessagesLocked(msgs)
	app.mu.Unlock()

	collapsed := bashViewport(app)
	for _, bad := range []string{"── compactionSummary", "── branchSummary", "compactionSummary ──", "branchSummary ──"} {
		if strings.Contains(collapsed, bad) {
			t.Fatalf("resumed summary collapsed to raw marker %q:\n%s", bad, collapsed)
		}
	}
	// The cwd in the welcome header contains "compaction", so match the full row text.
	for _, want := range []string{"Context compacted · from 50,000 tokens", "Branch summary"} {
		if !strings.Contains(collapsed, want) {
			t.Fatalf("collapsed resumed summary lacks %q:\n%s", want, collapsed)
		}
	}
	if strings.Contains(collapsed, "Earlier work summary text") {
		t.Fatalf("inspect view should keep summary details closed:\n%s", collapsed)
	}

	app.mu.Lock()
	app.toggleAllActivityLocked(activityFull)
	app.mu.Unlock()
	expanded := bashViewport(app)
	for _, want := range []string{"Earlier work summary text", "Branch notes kept on resume"} {
		if !strings.Contains(expanded, want) {
			t.Fatalf("expanded resumed summary lacks %q:\n%s", want, expanded)
		}
	}

	app.mu.Lock()
	app.toggleAllActivityLocked(activityInspect)
	app.mu.Unlock()
	again := bashViewport(app)
	if strings.Contains(again, "Earlier work summary text") {
		t.Fatalf("collapse did not hide summary text:\n%s", again)
	}
}

// TestLiveCompactionEndSummaryExpands covers the live half of H7: a compaction_end
// row keeps its summary text behind an expandable activity row.
func TestLiveCompactionEndSummaryExpands(t *testing.T) {
	app := NewApp(AppConfig{Columns: 90, Rows: 30})
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_end",
		Raw:  []byte(`{"type":"compaction_end","reason":"threshold","result":{"summary":"Live condensed summary","tokensBefore":236412,"contextTokenFacts":{"before":{"tokens":236412,"estimated":true},"after":{"tokens":12400,"estimated":true}}}}`),
	})

	app.mu.Lock()
	app.toggleAllActivityLocked(activityInspect)
	app.mu.Unlock()
	collapsed := bashViewport(app)
	if !strings.Contains(collapsed, "Compacted ~236k → ~12k tokens") {
		t.Fatalf("live compaction row lacks token summary:\n%s", collapsed)
	}
	if strings.Contains(collapsed, "Live condensed summary") {
		t.Fatalf("inspect view should keep live summary closed:\n%s", collapsed)
	}

	app.mu.Lock()
	app.toggleAllActivityLocked(activityFull)
	app.mu.Unlock()
	if out := bashViewport(app); !strings.Contains(out, "Live condensed summary") {
		t.Fatalf("expanded live compaction row lacks summary text:\n%s", out)
	}
}

// TestHydratePreCompactionScrollbackOrder verifies that hydrateMessagesLocked
// renders pre-compaction turns in scrollback above the compactionSummary block
// and post-compaction turns below it, matching Pi Core's renderSessionEntries.
func TestHydratePreCompactionScrollbackOrder(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 30})
	app.prefs.RestingMode = restingHeadTail
	var msgs []rpc.TranscriptMessage
	raw := `[
	{"role":"user","content":"pre-compaction question one","timestamp":1000},
	{"role":"assistant","content":[{"type":"text","text":"pre-compaction answer one"},{"type":"toolCall","id":"tc1","name":"read","arguments":{"path":"notes.txt"}}],"timestamp":2000},
	{"role":"toolResult","toolCallId":"tc1","toolName":"read","content":[{"type":"text","text":"hello"}],"timestamp":2500},
	{"role":"compactionSummary","summary":"Condensed earlier conversation","tokensBefore":48000,"contextTokenFacts":{"version":1,"before":{"tokens":48000,"estimated":false},"after":{"tokens":6000,"estimated":true}},"startedAt":3000,"durationMs":1500,"timestamp":4500},
	{"role":"user","content":"post-compaction question two","timestamp":5000},
	{"role":"assistant","content":[{"type":"text","text":"post-compaction answer two"}],"timestamp":6000}
	]`
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		t.Fatalf("unmarshal transcript: %v", err)
	}

	app.mu.Lock()
	app.hydrateMessagesLocked(msgs)
	app.mu.Unlock()

	full := bashViewport(app)
	needles := []string{
		"pre-compaction question one",
		"pre-compaction answer one",
		"read notes.txt",
		"Compacted 48k → ~6k tokens",
		"post-compaction question two",
		"post-compaction answer two",
	}
	prev := -1
	for _, needle := range needles {
		idx := strings.Index(full, needle)
		if idx < 0 {
			t.Fatalf("hydrated scrollback missing %q:\n%s", needle, full)
		}
		if idx <= prev {
			t.Fatalf("hydrated scrollback out of chronological order at %q (idx=%d <= prev=%d):\n%s", needle, idx, prev, full)
		}
		prev = idx
	}
}
