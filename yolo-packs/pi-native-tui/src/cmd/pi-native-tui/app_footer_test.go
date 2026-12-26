package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"image/color"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func footerTestFloat(v float64) *float64 { return &v }

// footerTestApp builds an App with a connected RPC client whose peer is
// served by serve (or nil when the test does not talk to Pi).
func footerTestApp(t *testing.T, serve func(io.Reader, io.Writer)) *App {
	t.Helper()
	rpcToAppR, rpcToAppW := io.Pipe()
	appToRPCR, appToRPCW := io.Pipe()
	t.Cleanup(func() {
		_ = rpcToAppW.Close()
		_ = appToRPCR.Close()
	})
	if serve != nil {
		go serve(appToRPCR, rpcToAppW)
	}
	in, _ := io.Pipe()
	return NewApp(AppConfig{
		Client:  rpc.NewClient(rpcToAppR, appToRPCW),
		In:      in,
		Out:     io.Discard,
		Columns: 120,
		Rows:    40,
	})
}

// footerTestState sets a reasoning model in a session with a name, a
// workspace under HOME, and an auto-compacting session.
func footerTestState(t *testing.T, app *App) {
	t.Helper()
	t.Setenv("HOME", "/home/u")
	app.mu.Lock()
	defer app.mu.Unlock()
	app.workspaceDir = "/home/u/proj"
	app.sessionState = rpc.SessionState{
		SessionID:             "s1",
		SessionName:           "demo",
		ThinkingLevel:         "high",
		AutoCompactionEnabled: true,
		Model: &rpc.ModelInfo{
			ID: "claude-x", Name: "Demo Model", Provider: "anthropic",
			Reasoning: true, ContextWindow: 200000,
		},
	}
}

func TestFooterTwoLineLayoutAtThreeWidths(t *testing.T) {
	app := footerTestApp(t, nil)
	footerTestState(t, app)
	app.mu.Lock()
	defer app.mu.Unlock()
	branch := "main"
	app.footerStats = &rpc.SessionStats{
		SessionID: "s1",
		Cost:      0.1234,
		ContextUsage: &rpc.ContextUsage{
			ContextWindow: 200000,
			Percent:       footerTestFloat(50),
		},
		Footer: &rpc.FooterStats{
			Cwd:                    "/home/u/proj",
			GitBranch:              &branch,
			LatestCacheHitRate:     footerTestFloat(50),
			CompactionCount:        2,
			AvailableProviderCount: 1,
		},
	}
	app.footerStats.Tokens.Input = 1250
	app.footerStats.Tokens.Output = 300

	pal := app.palette
	for _, cols := range []int{120, 100, 60} {
		lines := app.defaultFooterLinesLocked(cols, pal)
		if len(lines) != 2 {
			t.Fatalf("cols=%d: want 2 footer lines, got %d", cols, len(lines))
		}
		for i, l := range lines {
			if w := ansi.StringWidth(l); w > cols {
				t.Fatalf("cols=%d line %d is %d cells wide", cols, i+1, w)
			}
		}
		line1 := stripTestANSI(lines[0])
		if !strings.HasPrefix(line1, "~/proj (main) • demo") {
			t.Fatalf("cols=%d line 1 = %q, want ~/proj (main) • demo first", cols, line1)
		}
	}

	wide := stripTestANSI(app.defaultFooterLinesLocked(120, pal)[1])
	for _, want := range []string{"↑1.3k", "↓300", "$0.123", "CH50.0%", "50.0%/200k (auto)", "↻2", "Demo Model • high"} {
		if !strings.Contains(wide, want) {
			t.Fatalf("120 cols line 2 = %q, missing %q", wide, want)
		}
	}
	if !strings.HasSuffix(wide, "Demo Model • high") {
		t.Fatalf("120 cols line 2 should end with the model, got %q", wide)
	}

	mid := stripTestANSI(app.defaultFooterLinesLocked(100, pal)[1])
	if !strings.Contains(mid, "↑1.3k") || strings.Contains(mid, "CH50.0%") {
		t.Fatalf("100 cols line 2 = %q, want input but no cache slot", mid)
	}

	narrow := stripTestANSI(app.defaultFooterLinesLocked(60, pal)[1])
	if strings.Contains(narrow, "↑") || !strings.Contains(narrow, "50.0%/200k") {
		t.Fatalf("60 cols line 2 = %q, want context only", narrow)
	}
}

func TestFooterContextColorThresholds(t *testing.T) {
	pal := ThemePalette{MutedFg: lipgloss.Color("muted"), WarningFg: lipgloss.Color("warn"), ErrorFg: lipgloss.Color("err")}
	cases := []struct {
		name    string
		percent *float64
		want    color.Color
	}{
		{"unknown", nil, pal.MutedFg},
		{"exactly 70", footerTestFloat(70), pal.MutedFg},
		{"just over 70", footerTestFloat(70.1), pal.WarningFg},
		{"exactly 90", footerTestFloat(90), pal.WarningFg},
		{"just over 90", footerTestFloat(90.1), pal.ErrorFg},
	}
	for _, c := range cases {
		if got := footerContextColor(c.percent, pal); got != c.want {
			t.Fatalf("%s: color = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestFooterTokenRoundingHalfUp(t *testing.T) {
	cases := map[int]string{
		999:      "999",
		1250:     "1.3k",
		9999:     "10.0k",
		12500:    "13k",
		1500000:  "1.5M",
		10000000: "10M",
	}
	for n, want := range cases {
		if got := footerFormatTokens(n); got != want {
			t.Fatalf("footerFormatTokens(%d) = %q, want %q", n, got, want)
		}
	}
}

func TestFooterStatusesSitInRightHalfWithoutExtraRow(t *testing.T) {
	app := footerTestApp(t, nil)
	footerTestState(t, app)
	app.mu.Lock()
	defer app.mu.Unlock()
	app.statuses = map[string]string{"b": "three", "a": "one  \t two"}
	pal := app.palette

	if !app.defaultFooterShownLocked(120, pal) {
		t.Fatal("default two-line footer should be shown with no extension footer")
	}
	line1 := stripTestANSI(app.defaultFooterLinesLocked(120, pal)[0])
	idx := strings.Index(line1, "one two three")
	if idx < 0 {
		t.Fatalf("line 1 = %q, want statuses 'one two three' in the right half", line1)
	}
	// Right half is 60 cells (cols/2); its text starts at column 120-60 = 60.
	if col := ansi.StringWidth(line1[:idx]); col != 60 {
		t.Fatalf("statuses start at cell %d, want 60 (left edge of the right half)", col)
	}
	if ansi.StringWidth(line1) > 120 {
		t.Fatalf("line 1 is %d cells wide, want at most 120", ansi.StringWidth(line1))
	}

	app.footerLines = []string{"extension footer"}
	if app.defaultFooterShownLocked(120, pal) {
		t.Fatal("an extension footer should replace the two-line footer")
	}
}

// serveStatsReplies answers get_session_stats requests in order from replies.
// It counts how many it has answered in *served.
func serveStatsReplies(replies []string, served *int, mu *sync.Mutex) func(io.Reader, io.Writer) {
	return func(r io.Reader, w io.Writer) {
		br := bufio.NewReader(r)
		for {
			line, err := br.ReadBytes('\n')
			if err != nil {
				return
			}
			var m struct {
				ID   string `json:"id"`
				Type string `json:"type"`
			}
			if json.Unmarshal(line, &m) != nil || m.Type != "get_session_stats" {
				continue
			}
			mu.Lock()
			idx := *served
			*served++
			mu.Unlock()
			body := replies[len(replies)-1]
			if idx < len(replies) {
				body = replies[idx]
			}
			_, _ = fmt.Fprintf(w, `{"type":"response","id":%q,"command":"get_session_stats","success":true,"data":%s}`+"\n", m.ID, body)
		}
	}
}

// footerTestWaitFor polls cond until it holds. cond takes app.mu itself.
func footerTestWaitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if cond() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestFooterRefreshesAfterMessageEndAndCompaction(t *testing.T) {
	var served int
	var mu sync.Mutex
	replies := []string{
		// 1: message_end, first response.
		`{"sessionId":"s1","tokens":{"input":1250,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"cost":0,"contextUsage":{"contextWindow":200000,"percent":40},"footer":{"cwd":"/home/u/proj","gitBranch":null,"compactionCount":0,"usingSubscription":false,"availableProviderCount":1}}`,
		// 2: compaction_end; percent is null until the next response.
		`{"sessionId":"s1","tokens":{"input":1250,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"cost":0,"contextUsage":{"contextWindow":200000,"percent":null},"footer":{"cwd":"/home/u/proj","gitBranch":null,"compactionCount":1,"usingSubscription":false,"availableProviderCount":1}}`,
		// 3: message_end after compaction.
		`{"sessionId":"s1","tokens":{"input":2500,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"cost":0,"contextUsage":{"contextWindow":200000,"percent":42.5},"footer":{"cwd":"/home/u/proj","gitBranch":null,"compactionCount":1,"usingSubscription":false,"availableProviderCount":1}}`,
		// 4: a late answer for another session must be dropped.
		`{"sessionId":"other","tokens":{"input":9,"output":0,"cacheRead":0,"cacheWrite":0,"total":0},"cost":0,"contextUsage":{"contextWindow":200000,"percent":99},"footer":{"cwd":"/x","gitBranch":null,"compactionCount":9,"usingSubscription":false,"availableProviderCount":1}}`,
	}
	app := footerTestApp(t, serveStatsReplies(replies, &served, &mu))
	footerTestState(t, app)

	snapshot := func() *rpc.SessionStats {
		app.mu.Lock()
		defer app.mu.Unlock()
		return app.footerStats
	}
	countServed := func() int {
		mu.Lock()
		defer mu.Unlock()
		return served
	}
	percent := func() *float64 {
		st := snapshot()
		if st == nil || st.ContextUsage == nil {
			return nil
		}
		return st.ContextUsage.Percent
	}
	fetching := func() bool {
		app.mu.Lock()
		defer app.mu.Unlock()
		return app.footerFetching
	}
	line2 := func() string {
		app.mu.Lock()
		defer app.mu.Unlock()
		return stripTestANSI(app.defaultFooterLinesLocked(120, app.palette)[1])
	}

	app.handleRPCEvent(rpc.Event{Type: "message_end", Raw: json.RawMessage(`{"message":{"role":"assistant"}}`)})
	footerTestWaitFor(t, "first refresh", func() bool { return snapshot() != nil && percent() != nil })
	if got := line2(); !strings.Contains(got, "40.0%/200k") {
		t.Fatalf("after message_end line 2 = %q, want 40.0%%/200k", got)
	}

	app.handleRPCEvent(rpc.Event{Type: "compaction_end", Raw: json.RawMessage(`{"reason":"manual","aborted":false}`)})
	footerTestWaitFor(t, "post-compaction refresh", func() bool { return snapshot() != nil && percent() == nil })
	if got := line2(); !strings.Contains(got, "?/200k") || !strings.Contains(got, "↻1") {
		t.Fatalf("after compaction_end line 2 = %q, want ?/200k and ↻1", got)
	}

	app.handleRPCEvent(rpc.Event{Type: "message_end", Raw: json.RawMessage(`{"message":{"role":"assistant"}}`)})
	footerTestWaitFor(t, "post-compaction message_end refresh", func() bool { return percent() != nil && *percent() == 42.5 })
	if got := line2(); !strings.Contains(got, "↑2.5k") || !strings.Contains(got, "42.5%/200k") {
		t.Fatalf("after the next message_end line 2 = %q, want ↑2.5k and 42.5%%/200k", got)
	}

	app.handleRPCEvent(rpc.Event{Type: "message_end", Raw: json.RawMessage(`{"message":{"role":"assistant"}}`)})
	footerTestWaitFor(t, "fourth answer", func() bool {
		return countServed() == 4 && !fetching()
	})
	st := snapshot()
	if st.SessionID != "s1" || *st.ContextUsage.Percent != 42.5 {
		t.Fatalf("a response for another session replaced the footer: %+v", st)
	}
}

func TestFooterTriggersDuringInFlightCallSetOnePendingFlag(t *testing.T) {
	app := footerTestApp(t, nil)
	footerTestState(t, app)
	app.mu.Lock()
	defer app.mu.Unlock()
	app.footerFetching = true
	app.refreshFooterStatsLocked()
	app.refreshFooterStatsLocked()
	if !app.footerPending {
		t.Fatal("a trigger during an in-flight call should set the pending flag")
	}
	app.footerFetching = false
	app.footerPending = false
}

// Core draws the footer in the theme's "dim" token; MutedFg is only the
// fallback for a theme that does not set it.
func TestFooterUsesDimToken(t *testing.T) {
	app := footerTestApp(t, nil)
	footerTestState(t, app)
	app.mu.Lock()
	defer app.mu.Unlock()
	app.statuses = map[string]string{"a": "status"}
	pal := app.palette
	pal.MutedFg = lipgloss.Color("#111111")
	const mutedSGR, dimSGR = "38;2;17;17;17", "38;2;34;34;34"

	pal.Tokens.Dim = nil
	for i, line := range app.defaultFooterLinesLocked(120, pal) {
		if !strings.Contains(line, mutedSGR) {
			t.Errorf("line %d without a dim token = %q, want MutedFg", i+1, line)
		}
	}
	pal.Tokens.Dim = lipgloss.Color("#222222")
	for i, line := range app.defaultFooterLinesLocked(120, pal) {
		if !strings.Contains(line, dimSGR) || strings.Contains(line, mutedSGR) {
			t.Errorf("line %d = %q, want only the dim token", i+1, line)
		}
	}
	if got := footerContextColor(nil, pal); got != pal.Tokens.Dim {
		t.Errorf("unknown context color = %v, want the dim token", got)
	}
}
