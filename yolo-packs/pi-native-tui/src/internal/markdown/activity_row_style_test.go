package markdown

import (
	"image/color"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// TestActivityRowDimCellsUseDimToken checks that the start clock, elapsed time
// and token count use the theme's dim token, not muted, and that the category
// keeps the accent tone.
func TestActivityRowDimCellsUseDimToken(t *testing.T) {
	dim := color.RGBA{R: 1, G: 2, B: 3, A: 255}
	muted := color.RGBA{R: 9, G: 9, B: 9, A: 255}
	dimSGR, ok := theme.FgSGR(dim)
	if !ok {
		t.Fatalf("dim SGR not produced")
	}
	tones := Tones{Tokens: theme.Tokens{Dim: dim, Muted: muted}}
	started, elapsed, tokens := int64(1_700_000_000_000), int64(1250), 42
	data := ActivityRowData{
		Type:         "read",
		Description:  "a.go",
		Metadata:     "completed",
		StartedAt:    &started,
		ElapsedMs:    &elapsed,
		OutputTokens: &tokens,
	}
	line := FormatActivityRowTones(data, 120, false, tones)

	clock := FormatActivityClock(started)
	idx := strings.Index(line, clock)
	if idx < 0 {
		t.Fatalf("clock %q not found in %q", clock, line)
	}
	if !strings.HasSuffix(line[:idx], dimSGR) {
		t.Fatalf("start clock must use the dim token, prefix ends %q", line[max(0, idx-30):idx])
	}
	for _, cell := range []string{"1.2s", "↓ 42"} {
		at := strings.Index(line, cell)
		if at < 0 {
			t.Fatalf("cell %q not found in %q", cell, line)
		}
		if !strings.HasSuffix(line[:at], dimSGR) {
			t.Fatalf("cell %q must use the dim token", cell)
		}
	}
	mutedSGR, _ := theme.FgSGR(muted)
	if strings.Contains(line, mutedSGR) {
		t.Fatalf("muted token must not paint the activity row cells")
	}
}

// TestActivityRowDimFallsBackToBuiltInWithoutTheme checks that a theme without a
// dim token keeps the built-in color for the dim cells.
func TestActivityRowDimFallsBackToBuiltInWithoutTheme(t *testing.T) {
	started := int64(1_700_000_000_000)
	line := FormatActivityRowTones(ActivityRowData{Type: "read", Metadata: "completed", StartedAt: &started}, 120, false, Tones{})
	idx := strings.Index(line, FormatActivityClock(started))
	if idx < 0 || !strings.HasSuffix(line[:idx], fgAccentSettled) {
		t.Fatalf("built-in dim fallback must be fgAccentSettled, got %q", line)
	}
}

// TestActivityRowHoverPaintsFullWidth checks that a hovered row keeps its text,
// keeps its width, and carries the hover background, while an unhovered row does not.
func TestActivityRowHoverPaintsFullWidth(t *testing.T) {
	started := int64(1_700_000_000_000)
	data := ActivityRowData{Type: "read", Description: "a.go", Metadata: "completed", StartedAt: &started}
	const width = 80
	plain := ansi.Strip(FormatActivityRowWithLight(data, width, false, false, false))
	hovered := FormatActivityRowWithLight(data, width, false, true, false)
	if got := ansi.StringWidth(ansi.Strip(hovered)); got != width {
		t.Fatalf("hovered row width = %d, want %d", got, width)
	}
	if strings.TrimRight(ansi.Strip(hovered), " ") != strings.TrimRight(plain, " ") {
		t.Fatalf("hover must not change text: %q vs %q", ansi.Strip(hovered), plain)
	}
	if !strings.HasPrefix(hovered, hoverBgDark) {
		t.Fatalf("hovered row must start with the built-in dark hover background")
	}
	if strings.Contains(FormatActivityRowWithLight(data, width, false, false, false), hoverBgDark) {
		t.Fatalf("unhovered row must not carry the hover background")
	}
}

// TestActivityRowHoverUsesThemeBackground checks that a theme's selectedBg wins.
func TestActivityRowHoverUsesThemeBackground(t *testing.T) {
	bg := SGRBackground(1, 2, 3)
	data := ActivityRowData{Type: "read", Metadata: "completed"}
	out := formatActivityRow(data, 30, false, Tones{Hover: bg}, true)
	if !strings.HasPrefix(out, bg) {
		t.Fatalf("hover must use the theme background, got %q", out)
	}
}

// TestPaintRowBackgroundRestoresAfterBothResets checks both reset forms.
func TestPaintRowBackgroundRestoresAfterBothResets(t *testing.T) {
	bg := SGRBackground(4, 5, 6)
	out := PaintRowBackground("a\x1b[0mb\x1b[mc", 6, bg)
	if got := ansi.StringWidth(ansi.Strip(out)); got != 6 {
		t.Fatalf("width = %d, want 6", got)
	}
	for _, reset := range []string{"\x1b[0m" + bg, "\x1b[m" + bg} {
		if !strings.Contains(out, reset) {
			t.Fatalf("background not restored after %q in %q", reset, out)
		}
	}
}

func TestActivityRowRunningToneAndEndedSpinner(t *testing.T) {
	// 1. Running status without Spinner still uses fgStatusWarn (Pi Core parity).
	running := FormatActivityRowWithLight(ActivityRowData{
		Type:     "shell",
		Metadata: "running",
	}, 60, false, false, false)
	if !strings.Contains(running, darkPalette.fgStatusWarn+"~"+sgrReset) {
		t.Fatalf("expected running status without spinner to use fgStatusWarn, got %q", running)
	}

	// 2. Ended activity with Spinner must not render the live spinner glyph.
	endedAt := int64(1_700_000_005_000)
	ended := FormatActivityRowWithLight(ActivityRowData{
		Type:     "shell",
		Metadata: "running",
		Spinner:  "⠋",
		EndedAt:  &endedAt,
	}, 60, false, false, false)
	if strings.Contains(ended, "⠋") {
		t.Fatalf("expected ended activity row not to render spinner, got %q", ended)
	}
}
