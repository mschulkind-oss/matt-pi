package perf

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const logBody = `{"version":"1.3.0","yoloVersion":"0.14.0+338.g8906e739229b","forkBuilds":"{\"pi\":{\"key\":\"b87f9eaa3e50878d\"}}","v":1,"t":"2026-10-17T04:37:42.636Z","monoMs":17.485,"pid":108,"session":null,"mode":null,"event":"process_start"}
{"mode":"interactive","v":1,"t":"2026-10-17T04:37:42.642Z","monoMs":23.34,"pid":108,"session":null,"event":"mode_selected"}
{"gapMs":10100.5,"v":1,"t":"2026-10-17T12:00:00.000Z","monoMs":9000,"pid":108,"session":"s1","event":"event_loop_stall"}
{"gapMs":2400.25,"v":1,"t":"2026-10-17T12:01:00.000Z","monoMs":9100,"pid":108,"session":"s1","event":"event_loop_stall"}
{"explicit":false,"v":1,"t":"2026-10-17T12:12:33.358Z","monoMs":1,"pid":108,"session":"s1","event":"wc_judge_pile_items","durMs":0.066}
{"mode":"interactive","v":1,"t":"2026-10-17T12:12:33.362Z","monoMs":2,"pid":108,"session":"s1","event":"wc_agent_end","durMs":2824.618}
{"mode":"interactive","v":1,"t":"2026-10-17T12:12:34.362Z","monoMs":3,"pid":108,"session":"s1","event":"wc_agent_end","durMs":100}
{"event":"session_ready","pid":108,"session":"s1"}`

func TestParseKeepsUnknownFieldsAndSkipsTornLines(t *testing.T) {
	body := logBody + "\n" + `{"event":"trunc"`
	events, skipped := Parse([]byte(body))
	if len(events) != 8 {
		t.Fatalf("parsed %d events, want 8", len(events))
	}
	if skipped != 1 {
		t.Fatalf("skipped = %d, want 1 torn line", skipped)
	}
	first := events[0]
	if first.Event != "process_start" || first.PID != 108 {
		t.Fatalf("first event = %+v", first)
	}
	if first.Fields["forkBuilds"] != `{"pi":{"key":"b87f9eaa3e50878d"}}` {
		t.Fatalf("an unknown-to-the-struct field was dropped: %+v", first.Fields)
	}
	if first.Fields["yoloVersion"] != "0.14.0+338.g8906e739229b" {
		t.Fatalf("build identity missing: %+v", first.Fields)
	}
}

func TestSummarizeRanksStallsAndExtensionSpans(t *testing.T) {
	events, _ := Parse([]byte(logBody))
	summary := Summarize(events)
	if summary.Total != 8 {
		t.Fatalf("total = %d, want 8", summary.Total)
	}
	if len(summary.Stalls) != 2 || summary.Stalls[0].Fields["gapMs"].(float64) != 10100.5 {
		t.Fatalf("stalls = %+v, want the 10100.5 ms gap first", summary.Stalls)
	}
	if summary.StallMsMax != 10100.5 || summary.StallMsSum != 12500.75 {
		t.Fatalf("stall totals = (%.2f, %.2f)", summary.StallMsMax, summary.StallMsSum)
	}
	byName := map[string]Span{}
	for _, span := range summary.Spans {
		byName[span.Event] = span
	}
	if got := byName["wc_agent_end"]; got.Count != 2 || got.TotalMs != 2924.618 || got.MaxMs != 2824.618 {
		t.Fatalf("wc_agent_end = %+v", got)
	}
	if _, ok := byName["wc_judge_pile_items"]; !ok {
		t.Fatal("every wc_* span must reach the report, not just the largest")
	}
	if summary.Spans[0].Event != "wc_agent_end" {
		t.Fatalf("spans are not ranked by total: %+v", summary.Spans)
	}
	if summary.Identity["yoloVersion"] != "0.14.0+338.g8906e739229b" {
		t.Fatalf("identity = %+v", summary.Identity)
	}
}

func TestFindPicksTheNewestLogForThePid(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("perf-2026-10-17T08-00-00-000Z-108.jsonl", `{"event":"old","pid":108}`+"\n")
	write("perf-2026-10-17T09-00-00-000Z-108.jsonl", logBody)
	write("perf-2026-10-17T10-00-00-000Z-999.jsonl", `{"event":"other","pid":999}`+"\n")

	source, err := Find(dir, 108)
	if err != nil {
		t.Fatal(err)
	}
	if source.NotFound {
		t.Fatal("a log for this pid exists")
	}
	if !strings.HasSuffix(source.Path, "perf-2026-10-17T09-00-00-000Z-108.jsonl") {
		t.Fatalf("picked %s, want the newest log for pid 108", source.Path)
	}
	if len(source.Events) != 8 {
		t.Fatalf("events = %d", len(source.Events))
	}

	missing, err := Find(dir, 4321)
	if err != nil {
		t.Fatal(err)
	}
	if !missing.NotFound || missing.Path != "" {
		t.Fatalf("missing = %+v, want a named absence rather than an error", missing)
	}
	if gone, err := Find(filepath.Join(dir, "nope"), 108); err != nil || !gone.NotFound {
		t.Fatalf("a missing directory = (%+v, %v), want a named absence", gone, err)
	}
}

func TestSpanDescribe(t *testing.T) {
	got := Span{Event: "wc_agent_end", Count: 2, TotalMs: 2924.618, MaxMs: 2824.618}.Describe()
	if !strings.Contains(got, "wc_agent_end: 2 span(s)") || !strings.Contains(got, "2924.6 ms total") {
		t.Fatalf("Describe = %q", got)
	}
}

// A log whose wall clock and monotonic clock agree, so the offset is checkable: monoMs
// is the process's own clock, `t` the wall clock, and one event carrying both anchors
// the pair.
const alignedLog = `{"event":"event_loop_stall","t":"2026-10-18T05:42:43.373Z","monoMs":4357431.21,"gapMs":1773.95}
{"event":"event_loop_stall","t":"2026-10-18T05:42:53.942Z","monoMs":4368000.855,"gapMs":2159.558}
{"event":"wc_agent_end","t":"2026-10-18T05:43:00.000Z","monoMs":4374000,"durMs":0.006}`

func TestMonoOffsetAnchorsTheLogClockOnTheWallClock(t *testing.T) {
	events, _ := Parse([]byte(alignedLog))
	offset, ok := MonoOffset(events)
	if !ok {
		t.Fatal("an event carries both clocks, so the offset must be available")
	}
	at, err := time.Parse(time.RFC3339Nano, events[2].Time)
	if err != nil {
		t.Fatalf("parsing the log's own stamp: %v", err)
	}
	if got := float64(at.UnixMilli()) + offset; got != events[2].MonoMs {
		t.Fatalf("offset puts %s at monoMs %.1f, want %.1f", events[2].Time, got, events[2].MonoMs)
	}
	if _, ok := MonoOffset(nil); ok {
		t.Fatal("no events means no offset: a caller must not guess one")
	}
}

func TestStallsBetweenSelectsOnlyTheWindow(t *testing.T) {
	events, _ := Parse([]byte(alignedLog))
	offset, _ := MonoOffset(events)
	from := time.Date(2026, 10, 18, 5, 42, 40, 0, time.UTC)
	to := time.Date(2026, 10, 18, 5, 42, 50, 0, time.UTC)
	inside := StallsBetween(events, from, to, offset)
	if len(inside) != 1 || inside[0].MonoMs != 4357431.21 {
		t.Fatalf("inside the window = %+v, want only the 05:42:43 stall", inside)
	}
	if got := StallMs(inside[0]); got != 1773.95 {
		t.Fatalf("StallMs = %f, want the gapMs field", got)
	}
	recent := StallsSince(events, time.Date(2026, 10, 18, 5, 43, 0, 0, time.UTC), 20*time.Second, offset)
	if len(recent) != 2 {
		t.Fatalf("the last 20 s hold 2 stalls, got %d", len(recent))
	}
	if len(StallsBetween(events, to, to.Add(time.Minute), offset)) != 1 {
		t.Fatal("the second stall belongs to the following window, not this one")
	}
}

func appendLine(t *testing.T, path, line string) {
	t.Helper()
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.WriteString(line + "\n"); err != nil {
		t.Fatal(err)
	}
}

func TestWaitForStallFiltersByThresholdAndStartTime(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "perf-2026-11-25T12-00-00-000Z-404.jsonl")
	start := time.Date(2026, 11, 25, 12, 0, 10, 0, time.UTC)

	// Before start (large), at exact start (large), after start (below threshold),
	// non-stall event, after start (at exact threshold), after start (above threshold).
	lines := []string{
		`{"event":"event_loop_stall","pid":404,"t":"2026-11-25T12:00:05.000Z","monoMs":5000,"gapMs":5000}`,
		`{"event":"event_loop_stall","pid":404,"t":"2026-11-25T12:00:10.000Z","monoMs":10000,"gapMs":4000}`,
		`{"event":"event_loop_stall","pid":404,"t":"2026-11-25T12:00:11.000Z","monoMs":11000,"gapMs":999.9}`,
		`{"event":"wc_agent_end","pid":404,"t":"2026-11-25T12:00:12.000Z","monoMs":12000,"durMs":2500}`,
		`{"event":"event_loop_stall","pid":404,"t":"2026-11-25T12:00:13.000Z","monoMs":13000,"gapMs":1000}`,
		`{"event":"event_loop_stall","pid":404,"t":"2026-11-25T12:00:14.000Z","monoMs":14000,"gapMs":2500}`,
	}
	if err := os.WriteFile(logPath, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	got, found, err := WaitForStall(ctx, dir, 404, 1000, start)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !found {
		t.Fatal("expected to find the stall at the exact threshold")
	}
	if got.Time != "2026-11-25T12:00:13.000Z" || StallMs(got) != 1000 {
		t.Fatalf("got = %+v (StallMs=%.1f), want first qualifying stall at 12:00:13 (1000 ms)", got, StallMs(got))
	}

	// Higher threshold skips the 1000 ms stall and returns the 2500 ms stall.
	got2, found2, err := WaitForStall(ctx, dir, 404, 1500, start)
	if err != nil || !found2 {
		t.Fatalf("got (%+v, %v, %v), want 2500 ms stall", got2, found2, err)
	}
	if got2.Time != "2026-11-25T12:00:14.000Z" || StallMs(got2) != 2500 {
		t.Fatalf("got = %+v (StallMs=%.1f), want 2500 ms stall", got2, StallMs(got2))
	}
}

func TestWaitForStallSeesLineAppendedWhileWaiting(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "perf-2026-11-25T12-00-00-000Z-505.jsonl")
	start := time.Date(2026, 11, 25, 12, 0, 10, 0, time.UTC)

	appendLine(t, logPath, `{"event":"process_start","pid":505,"t":"2026-11-25T12:00:00.000Z","monoMs":10}`)
	appendLine(t, logPath, `{"event":"event_loop_stall","pid":505,"t":"2026-11-25T12:00:09.000Z","monoMs":9000,"gapMs":3000}`)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	type result struct {
		event Event
		found bool
		err   error
	}
	done := make(chan result, 1)
	go func() {
		event, found, err := WaitForStall(ctx, dir, 505, 1000, start)
		done <- result{event: event, found: found, err: err}
	}()

	// Let WaitForStall start polling, append a sub-threshold stall, then a qualifying stall.
	time.Sleep(40 * time.Millisecond)
	appendLine(t, logPath, `{"event":"event_loop_stall","pid":505,"t":"2026-11-25T12:00:11.000Z","monoMs":11000,"gapMs":500}`)
	time.Sleep(40 * time.Millisecond)
	appendLine(t, logPath, `{"event":"event_loop_stall","pid":505,"t":"2026-11-25T12:00:12.000Z","monoMs":12000,"gapMs":1800}`)

	res := <-done
	if res.err != nil {
		t.Fatalf("unexpected error: %v", res.err)
	}
	if !res.found {
		t.Fatal("expected appended stall to be seen")
	}
	if res.event.Time != "2026-11-25T12:00:12.000Z" || StallMs(res.event) != 1800 {
		t.Fatalf("got = %+v (StallMs=%.1f), want 1800 ms stall at 12:00:12", res.event, StallMs(res.event))
	}
}

func TestWaitForStallCancelReturnsContextError(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "perf-2026-11-25T12-00-00-000Z-606.jsonl")
	start := time.Date(2026, 11, 25, 12, 0, 10, 0, time.UTC)
	appendLine(t, logPath, `{"event":"process_start","pid":606,"t":"2026-11-25T12:00:00.000Z","monoMs":10}`)

	ctx, cancel := context.WithCancel(context.Background())
	type result struct {
		found bool
		err   error
	}
	done := make(chan result, 1)
	go func() {
		_, found, err := WaitForStall(ctx, dir, 606, 1000, start)
		done <- result{found: found, err: err}
	}()

	time.Sleep(40 * time.Millisecond)
	cancel()

	select {
	case res := <-done:
		if res.found {
			t.Fatal("cancelled wait must not report a found stall")
		}
		if !errors.Is(res.err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", res.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("WaitForStall did not return after context cancellation")
	}

	// An already-cancelled context also returns context.Canceled immediately.
	_, found, err := WaitForStall(ctx, dir, 606, 1000, start)
	if found || !errors.Is(err, context.Canceled) {
		t.Fatalf("already-cancelled wait = (found=%v, err=%v), want (false, context.Canceled)", found, err)
	}
}

func TestWaitForStallDeadlineReturnsNoStallSeen(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "perf-2026-11-25T12-00-00-000Z-707.jsonl")
	start := time.Date(2026, 11, 25, 12, 0, 10, 0, time.UTC)
	appendLine(t, logPath, `{"event":"event_loop_stall","pid":707,"t":"2026-11-25T12:00:11.000Z","monoMs":11000,"gapMs":250}`)

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()

	event, found, err := WaitForStall(ctx, dir, 707, 1000, start)
	if err != nil {
		t.Fatalf("deadline expiry returned error %v, want nil (no stall seen)", err)
	}
	if found || event.Event != "" {
		t.Fatalf("got (%+v, %v), want zero event and found=false", event, found)
	}

	// An already-expired deadline also returns the "no stall seen" result immediately.
	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancelExpired()
	event, found, err = WaitForStall(expired, dir, 707, 1000, start)
	if err != nil || found || event.Event != "" {
		t.Fatalf("already-expired deadline = (%+v, %v, %v), want (zero, false, nil)", event, found, err)
	}
}

func TestEvaluateFrameBudget(t *testing.T) {
	cases := []struct {
		name      string
		input     FrameBudgetInput
		wantState string
		wantFPS   int
		want60    bool
		want30    bool
	}{
		{
			name:      "passes 60 FPS at exact boundary",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 16.6, P99Ms: 33.3, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetPass60FPS,
			wantFPS:   60,
			want60:    true,
			want30:    true,
		},
		{
			name:      "passes 60 FPS comfortably",
			input:     FrameBudgetInput{SampleCount: 250, P95Ms: 8.4, P99Ms: 19.2, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetPass60FPS,
			wantFPS:   60,
			want60:    true,
			want30:    true,
		},
		{
			name:      "falls back to 30 FPS when p95 exceeds 16.6ms",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 16.7, P99Ms: 30.0, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetPass30FPS,
			wantFPS:   30,
			want60:    false,
			want30:    true,
		},
		{
			name:      "falls back to 30 FPS when p99 exceeds 33.3ms",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 14.0, P99Ms: 33.4, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetPass30FPS,
			wantFPS:   30,
			want60:    false,
			want30:    true,
		},
		{
			name:      "passes 30 FPS at exact floor boundary",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 33.3, P99Ms: 50.0, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetPass30FPS,
			wantFPS:   30,
			want60:    false,
			want30:    true,
		},
		{
			name:      "fails when p95 exceeds 33.3ms",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 33.4, P99Ms: 45.0, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetFail,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
		{
			name:      "fails when p99 exceeds 50.0ms",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 20.0, P99Ms: 50.1, JankWindows: 0, Stalls: 0},
			wantState: FrameBudgetFail,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
		{
			name:      "fails on any jank window even with fast p95/p99",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 9.0, P99Ms: 15.0, JankWindows: 1, Stalls: 0},
			wantState: FrameBudgetFail,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
		{
			name:      "fails on any event-loop stall even with fast p95/p99",
			input:     FrameBudgetInput{SampleCount: 100, P95Ms: 9.0, P99Ms: 15.0, JankWindows: 0, Stalls: 1},
			wantState: FrameBudgetFail,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
		{
			name:      "fails closed as incomplete when sample count is zero",
			input:     FrameBudgetInput{SampleCount: 0, P95Ms: 10.0, P99Ms: 20.0},
			wantState: FrameBudgetIncomplete,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
		{
			name:      "fails closed as incomplete when timings are missing or NaN",
			input:     FrameBudgetInput{SampleCount: 50, P95Ms: math.NaN(), P99Ms: 20.0},
			wantState: FrameBudgetIncomplete,
			wantFPS:   0,
			want60:    false,
			want30:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := EvaluateFrameBudget(tc.input)
			if got.Status != tc.wantState || got.TargetFPS != tc.wantFPS || got.Pass60FPS != tc.want60 || got.Pass30FPS != tc.want30 {
				t.Fatalf("EvaluateFrameBudget(%+v) = %+v, want status=%s fps=%d pass60=%v pass30=%v",
					tc.input, got, tc.wantState, tc.wantFPS, tc.want60, tc.want30)
			}
			if got.Status != FrameBudgetPass60FPS && len(got.Reasons) == 0 {
				t.Fatalf("expected non-empty Reasons for non-60fps verdict: %+v", got)
			}
		})
	}
}

func TestReadCappedReadsTailAndDropsPartialFirstLine(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "perf.jsonl")
	oldLine := `{"event":"old_event","pid":1,"monoMs":1}` + "\n"
	tailLine1 := `{"event":"tail_one","pid":1,"monoMs":2}` + "\n"
	tailLine2 := `{"event":"tail_two","pid":1,"monoMs":3}` + "\n"
	body := strings.Repeat(oldLine, 10) + tailLine1 + tailLine2
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}

	limit := int64(len(tailLine1) + len(tailLine2) + 10)
	data, truncated, err := readCapped(path, limit)
	if err != nil {
		t.Fatalf("readCapped error: %v", err)
	}
	if !truncated {
		t.Fatal("expected truncated = true")
	}
	events, skipped := Parse(data)
	if skipped != 0 {
		t.Fatalf("skipped = %d, want 0 (partial first line should be dropped)", skipped)
	}
	if len(events) != 2 || events[0].Event != "tail_one" || events[1].Event != "tail_two" {
		t.Fatalf("events = %+v, want [tail_one, tail_two]", events)
	}
}

func TestReadCappedPropagatesNonEOFReadError(t *testing.T) {
	dir := t.TempDir()
	if _, _, err := readCapped(dir, 1024); err == nil {
		t.Fatal("expected readCapped on a directory to return an error, got nil")
	}
}

func TestStallTailReadsIncrementally(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "perf-2026-11-25T12-00-00-000Z-101.jsonl")
	appendLine(t, path, `{"event":"process_start","pid":101,"monoMs":1}`)

	var tail stallTail
	events, err := tail.readNew(path)
	if err != nil {
		t.Fatalf("first readNew: %v", err)
	}
	if len(events) != 1 || events[0].Event != "process_start" {
		t.Fatalf("first readNew = %+v", events)
	}

	// Second call with no new bytes returns nothing.
	events, err = tail.readNew(path)
	if err != nil || len(events) != 0 {
		t.Fatalf("idle readNew = (%+v, %v), want empty", events, err)
	}

	// Appending a new line returns only the new line.
	appendLine(t, path, `{"event":"event_loop_stall","pid":101,"monoMs":50,"gapMs":250}`)
	events, err = tail.readNew(path)
	if err != nil || len(events) != 1 || events[0].Event != "event_loop_stall" {
		t.Fatalf("incremental readNew = (%+v, %v), want only event_loop_stall", events, err)
	}
}
