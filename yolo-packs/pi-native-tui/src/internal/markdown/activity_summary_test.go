package markdown

import (
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
)

func TestFormatActivitySummaryCategoryOrderAndMore(t *testing.T) {
	// Deliberately pass categories in reverse frequency / reverse order to verify
	// deterministic categoryOrder: file, code, todo, shell, background, memory, agent, other.
	activities := []RoutineActivity{
		{Kind: "tool", Status: "completed"},
		{Kind: "agent", Status: "completed"},
		{Kind: "memory", Status: "completed"},
		{Kind: "shell", Status: "completed"},
		{Kind: "shell", Status: "completed"},
		{Kind: "shell", Status: "completed"},
		{Kind: "todo", Status: "completed"},
		{Kind: "code", Status: "completed"},
		{Kind: "read", Status: "completed"},
	}

	got := FormatActivitySummary(activities, 140, &ActivitySummaryGeometry{}, false, false, nil)
	if ansi.StringWidth(got) != 140 {
		t.Fatalf("expected exact width 140, got %d (%q)", ansi.StringWidth(got), got)
	}
	// First 3 categories in deterministic order: file (1), code (1), todo (1), then remaining 6 -> more.
	wantPrefix := "· activity ·   9 calls ·   1 file  ·   1 code ·   1 todo  ·   6 more"
	if !strings.HasPrefix(got, wantPrefix) {
		t.Fatalf("got %q, want prefix %q", got, wantPrefix)
	}
	if !strings.HasSuffix(strings.TrimRight(got, " "), "completed") {
		t.Fatalf("expected completed state in %q", got)
	}
}

func TestFormatActivitySummarySingularPluralTotals(t *testing.T) {
	singular := []RoutineActivity{
		{Kind: "thinking", Count: 1, Status: "completed"},
		{Kind: "taskResult", Count: 1, Status: "completed"},
		{Kind: "backgroundWake", Count: 1, Status: "completed"},
		{Kind: "observation", Count: 1, Status: "completed"},
		{Kind: "receipt", Count: 1, Status: "completed"},
		{Kind: "event", Count: 1, Status: "completed"},
		{Kind: "compaction", Count: 1, Status: "completed"},
		{Kind: "skill", Count: 1, Status: "completed"},
		{Kind: "source", Count: 1, Status: "completed"},
		{Kind: "read", Status: "completed"},
	}
	gotSing := FormatActivitySummary(singular, 260, &ActivitySummaryGeometry{}, false, false, nil)
	for _, want := range []string{
		"1 call ",
		"1 thought ",
		"1 task result ",
		"1 wake-up ",
		"1 observation ",
		"1 receipt ",
		"1 event ",
		"1 compaction ",
		"1 skill ",
		"1 source ",
		"1 file ",
	} {
		if !strings.Contains(gotSing, want) {
			t.Errorf("singular summary missing %q in %q", want, gotSing)
		}
	}

	plural := []RoutineActivity{
		{Kind: "thinking", Count: 2, Status: "completed"},
		{Kind: "taskResult", Count: 2, Status: "completed"},
		{Kind: "backgroundWake", Count: 2, Status: "completed"},
		{Kind: "observation", Count: 2, Status: "completed"},
		{Kind: "receipt", Count: 2, Status: "completed"},
		{Kind: "event", Count: 2, Status: "completed"},
		{Kind: "compaction", Count: 2, Status: "completed"},
		{Kind: "skill", Count: 2, Status: "completed"},
		{Kind: "source", Count: 2, Status: "completed"},
		{Kind: "read", Status: "completed"},
		{Kind: "edit", Status: "completed"},
		{Kind: "todo", Status: "completed"},
		{Kind: "todo", Status: "completed"},
	}
	gotPlur := FormatActivitySummary(plural, 260, &ActivitySummaryGeometry{}, false, false, nil)
	for _, want := range []string{
		"4 calls",
		"2 thoughts",
		"2 task results",
		"2 wake-ups",
		"2 observations",
		"2 receipts",
		"2 events",
		"2 compactions",
		"2 skills",
		"2 sources",
		"2 files",
		"2 todos",
	} {
		if !strings.Contains(gotPlur, want) {
			t.Errorf("plural summary missing %q in %q", want, gotPlur)
		}
	}
}

func TestFormatActivitySummaryTimingAndLiveElapsed(t *testing.T) {
	start := time.Date(2026, 12, 18, 9, 15, 30, 0, time.Local).UnixMilli()
	end := start + 2450

	// Live running block with elapsedMs and progress counter.
	running := []RoutineActivity{
		{Kind: "read", Status: "completed"},
		{Kind: "shell", Status: "running"},
		{Kind: "edit", Status: "preparing"},
	}
	liveLine := FormatActivitySummary(running, 120, &ActivitySummaryGeometry{}, false, false, &ActivityTiming{
		StartedAt: int64Ptr(start),
		ElapsedMs: int64Ptr(1250),
	})
	if ansi.StringWidth(liveLine) != 120-(ClockWidth+1) {
		t.Fatalf("liveLine width = %d, want %d (%q)", ansi.StringWidth(liveLine), 120-(ClockWidth+1), liveLine)
	}
	if !strings.HasPrefix(liveLine, "09:15:30 AM · activity · ") {
		t.Fatalf("expected start clock prefix, got %q", liveLine)
	}
	if !strings.Contains(liveLine, "running 1.2s") && !strings.Contains(liveLine, "running 1.3s") {
		t.Fatalf("expected live elapsed time in state, got %q", liveLine)
	}
	if !strings.Contains(liveLine, "  1/  3") {
		t.Fatalf("expected 1/3 progress counter, got %q", liveLine)
	}

	// Settled block with both start and right-aligned end clock.
	settled := []RoutineActivity{
		{Kind: "read", Status: "completed"},
		{Kind: "edit", Status: "completed"},
	}
	settledLine := FormatActivitySummary(settled, 120, &ActivitySummaryGeometry{}, false, false, &ActivityTiming{
		StartedAt: int64Ptr(start),
		EndedAt:   int64Ptr(end),
	})
	if ansi.StringWidth(settledLine) != 120 {
		t.Fatalf("settledLine width = %d, want 120 (%q)", ansi.StringWidth(settledLine), settledLine)
	}
	if !strings.HasPrefix(settledLine, "09:15:30 AM ") {
		t.Fatalf("expected start clock prefix, got %q", settledLine)
	}
	if !strings.HasSuffix(settledLine, " 09:15:32 AM") {
		t.Fatalf("expected right-aligned end clock suffix, got %q", settledLine)
	}
	if !strings.Contains(settledLine, "completed") {
		t.Fatalf("expected completed state, got %q", settledLine)
	}

	// Collapse anchor + incomplete flag.
	collapseLine := FormatActivitySummary(settled, 100, &ActivitySummaryGeometry{}, true, true, nil)
	if !strings.HasPrefix(collapseLine, "[collapse] · ") {
		t.Fatalf("expected [collapse] prefix, got %q", collapseLine)
	}
	if !strings.Contains(collapseLine, "nested record incomplete") {
		t.Fatalf("expected incomplete marker, got %q", collapseLine)
	}

	// Narrow widths: < 32 drops clocks and suffix, <= width.
	narrow := FormatActivitySummary(settled, 24, &ActivitySummaryGeometry{}, false, false, &ActivityTiming{
		StartedAt: int64Ptr(start),
		EndedAt:   int64Ptr(end),
	})
	if ansi.StringWidth(narrow) > 24 {
		t.Fatalf("narrow width exceeded 24: %d (%q)", ansi.StringWidth(narrow), narrow)
	}
	if strings.Contains(narrow, "AM") || strings.Contains(narrow, "completed") {
		t.Fatalf("narrow (<32) should drop clocks and status, got %q", narrow)
	}

	// Width 40 (>=32, <48) includes status suffix but omits clocks.
	mid := FormatActivitySummary(settled, 40, &ActivitySummaryGeometry{}, false, false, &ActivityTiming{
		StartedAt: int64Ptr(start),
		EndedAt:   int64Ptr(end),
	})
	if ansi.StringWidth(mid) != 40 {
		t.Fatalf("mid width = %d, want 40 (%q)", ansi.StringWidth(mid), mid)
	}
	if strings.Contains(mid, "09:15:30 AM") {
		t.Fatalf("width 40 (<48) should omit clocks, got %q", mid)
	}
	if !strings.Contains(mid, "completed") {
		t.Fatalf("width 40 should include completed state, got %q", mid)
	}
}
