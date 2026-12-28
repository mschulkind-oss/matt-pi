package markdown

import (
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
)

func int64Ptr(v int64) *int64 { return &v }
func intPtr(v int) *int       { return &v }

func TestStatusGlyphMapping(t *testing.T) {
	cases := []struct {
		status string
		want   string
	}{
		{"preparing", "…"},
		{"running", "~"},
		{"completed", "✓"},
		{"done", "✓"},
		{"ok", "✓"},
		{"unfinished", "?"},
		{"error", "!"},
		{"failed", "✗"},
		{"warning", "?"},
		{"cancelled", "×"},
		{"info", "·"},
		{"", "?"},
		{"custom", "c"},
	}
	for _, tc := range cases {
		if got := StatusGlyph(tc.status); got != tc.want {
			t.Errorf("StatusGlyph(%q) = %q, want %q", tc.status, got, tc.want)
		}
		row := ansi.Strip(FormatActivityRow(ActivityRowData{
			Type:        "read",
			Description: "file.go",
			Metadata:    tc.status,
		}, 120, false, false))
		// At width 120, glyph sits at column offset 12 (11-char clock + 1 space).
		if runes := []rune(row); len(runes) <= 12 || string(runes[12]) != tc.want {
			t.Errorf("row glyph for %q at offset 12: got row %q", tc.status, row)
		}
	}
}

func TestFormatActivityClockAndElapsed(t *testing.T) {
	pm := time.Date(2026, 10, 8, 13, 42, 7, 0, time.Local).UnixMilli()
	if got := FormatActivityClock(pm); got != "01:42:07 PM" || len(got) != ClockWidth {
		t.Fatalf("FormatActivityClock(PM) = %q (len=%d), want %q", got, len(got), "01:42:07 PM")
	}
	midnight := time.Date(2026, 10, 8, 0, 5, 9, 0, time.Local).UnixMilli()
	if got := FormatActivityClock(midnight); got != "12:05:09 AM" || len(got) != ClockWidth {
		t.Fatalf("FormatActivityClock(midnight) = %q (len=%d), want %q", got, len(got), "12:05:09 AM")
	}
	noon := time.Date(2026, 10, 8, 12, 0, 0, 0, time.Local).UnixMilli()
	if got := FormatActivityClock(noon); got != "12:00:00 PM" || len(got) != ClockWidth {
		t.Fatalf("FormatActivityClock(noon) = %q (len=%d), want %q", got, len(got), "12:00:00 PM")
	}

	elapsedCases := []struct {
		ms   int64
		want string
	}{
		{-1, ""},
		{0, "0ms"},
		{120, "120ms"},
		{999, "999ms"},
		{1000, "1.0s"},
		{1200, "1.2s"},
		{60000, "1m0s"},
		{65000, "1m5s"},
		{100000, "1m40s"},
	}
	for _, tc := range elapsedCases {
		if got := FormatActivityElapsed(tc.ms); got != tc.want {
			t.Errorf("FormatActivityElapsed(%d) = %q, want %q", tc.ms, got, tc.want)
		}
	}
}

func TestFormatActivityRowColumnsAcrossWidths(t *testing.T) {
	at := time.Date(2026, 10, 8, 13, 42, 7, 0, time.Local).UnixMilli()
	endAt := at + 24

	// At 80, 120, and 160 columns: start(11) + sp + glyph(1) + sp + elapsed(10) + sp + tokens(9) + sp = 35
	const typeAt = 12 + 1 + 1 + 10 + 1 + 9 + 1
	for _, width := range []int{80, 120, 160} {
		rows := []ActivityRowData{
			{Type: "session_search", Description: `{"query":"x"}`, Metadata: "ok", ElapsedMs: int64Ptr(24), StartedAt: int64Ptr(at), EndedAt: int64Ptr(endAt)},
			{Type: "session_search", Origin: "CM1", Description: `{"query":"x"}`, Metadata: "ok", ElapsedMs: int64Ptr(24), StartedAt: int64Ptr(at), EndedAt: int64Ptr(endAt)},
			{Type: "session_search", Origin: "CM1", Description: `{"query":"x"}`, Metadata: "ok", ElapsedMs: int64Ptr(24)},
			{Type: "session_search", Origin: "CM12>3", Description: `{"query":"x"}`, Metadata: "ok", ElapsedMs: int64Ptr(24)},
			{Type: "session_search", Description: `{"query":"x"}`, Metadata: "ok", ElapsedMs: int64Ptr(24)},
		}
		for i, d := range rows {
			rendered := FormatActivityRow(d, width, false, false)
			if strings.Contains(rendered, "48;2;20;25;34") {
				t.Fatalf("width=%d row=%d contains hardcoded navy fill", width, i)
			}
			plain := ansi.Strip(rendered)
			if ansi.StringWidth(plain) > width {
				t.Fatalf("width=%d row=%d exceeded width: %d > %d (%q)", width, i, ansi.StringWidth(plain), width, plain)
			}
			runes := []rune(plain)
			if string(runes[12]) != "✓" {
				t.Fatalf("width=%d row=%d glyph mismatch: %q", width, i, plain)
			}
			if gotType := string(runes[typeAt : typeAt+10]); gotType != "session_s…" {
				t.Fatalf("width=%d row=%d type column = %q, want %q", width, i, gotType, "session_s…")
			}
			if width >= 96 && d.EndedAt != nil {
				if !strings.HasSuffix(plain, "01:42:07 PM") {
					t.Fatalf("width=%d row=%d missing right-aligned end clock: %q", width, i, plain)
				}
			}
			if width < 96 && strings.Count(plain, "01:42:07 PM") > 1 {
				t.Fatalf("width=%d row=%d should not render right-aligned end clock: %q", width, i, plain)
			}
		}
	}
}

func TestFormatActivityRowNarrowSchemasAndTokens(t *testing.T) {
	at := time.Date(2026, 10, 8, 13, 42, 7, 0, time.Local).UnixMilli()
	for _, width := range []int{20, 24, 40, 48, 64, 80, 120, 160} {
		var offsets []int
		for _, typ := range []string{"read", "shell", "code", "receipt", "response"} {
			r1 := ansi.Strip(FormatActivityRow(ActivityRowData{
				Type:        typ,
				Description: "漢字 description",
				Metadata:    "running",
			}, width, false, false))
			r2 := ansi.Strip(FormatActivityRow(ActivityRowData{
				Type:         typ,
				Description:  "漢字 description",
				Metadata:     "completed",
				StartedAt:    int64Ptr(at),
				EndedAt:      int64Ptr(at + 100000),
				ElapsedMs:    int64Ptr(100000),
				OutputTokens: intPtr(42),
			}, width, false, false))
			for _, r := range []string{r1, r2} {
				if ansi.StringWidth(r) > width {
					t.Fatalf("width=%d row exceeded width: %q", width, r)
				}
				idx := strings.Index(r, "漢")
				if idx < 0 {
					t.Fatalf("width=%d missing description anchor in %q", width, r)
				}
				offsets = append(offsets, ansi.StringWidth(r[:idx]))
			}
			if width >= 40 {
				if strings.Contains(r1, "↓") {
					t.Fatalf("width=%d nil tokens should not render arrow: %q", width, r1)
				}
				if !strings.Contains(r2, "↓ 42") {
					t.Fatalf("width=%d expected token count in %q", width, r2)
				}
			}
		}
		for _, off := range offsets[1:] {
			if off != offsets[0] {
				t.Fatalf("width=%d inconsistent description offset %v", width, offsets)
			}
		}
	}

	// Token estimate and reasoning markers.
	est := ansi.Strip(FormatActivityRow(ActivityRowData{
		Type:            "read",
		Description:     "a.go",
		Metadata:        "ok",
		OutputTokens:    intPtr(7),
		OutputEstimated: true,
	}, 120, false, false))
	if !strings.Contains(est, "↓ ~7") {
		t.Fatalf("expected estimated token marker in %q", est)
	}

	reasoning := ansi.Strip(FormatActivityRow(ActivityRowData{
		Type:            "thinking",
		Description:     "plan",
		Metadata:        "info",
		OutputTokens:    intPtr(128),
		OutputReasoning: true,
	}, 120, false, false))
	if !strings.Contains(reasoning, "✻ 128") {
		t.Fatalf("expected reasoning token marker in %q", reasoning)
	}

	// Narrow tagged row (width 20).
	narrow := ansi.Strip(FormatActivityRow(ActivityRowData{
		Type:        "session_search",
		Origin:      "CM1",
		Description: `{"query":"x"}`,
		Metadata:    "ok",
	}, 20, false, false))
	if !strings.HasPrefix(narrow, "sessi… CM1") {
		t.Fatalf("narrow tagged row = %q, want prefix %q", narrow, "sessi… CM1")
	}
}

func TestFormatActivityRowSanitizesMultilineAndControlSequences(t *testing.T) {
	row := FormatActivityRow(ActivityRowData{
		Type:        "bash",
		Description: "echo \"line 1\"\n\x1b[31mrg -l foo bar\x1b[0m\r\n\techo \"line 3\"\u202e",
		Metadata:    "ok extra1   extra2",
	}, 80, false, false)

	if strings.ContainsAny(row, "\r\n") {
		t.Fatalf("activity row must be single-line, got %q", row)
	}
	plain := ansi.Strip(row)
	if ansi.StringWidth(plain) > 80 {
		t.Fatalf("activity row exceeded width 80: %d (%q)", ansi.StringWidth(plain), plain)
	}
	if !strings.Contains(plain, "echo \"line 1\" rg -l foo bar") {
		t.Fatalf("expected sanitized description in %q", plain)
	}
	widePlain := ansi.Strip(FormatActivityRow(ActivityRowData{
		Type:        "bash",
		Description: "echo \"line 1\"\n\x1b[31mrg -l foo bar\x1b[0m",
		Metadata:    "ok extra1   extra2",
	}, 120, false, false))
	if !strings.Contains(widePlain, "· extra1 extra2") {
		t.Fatalf("expected metadata tail in %q", widePlain)
	}
}
