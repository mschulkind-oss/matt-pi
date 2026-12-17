package main

import (
	"fmt"
	"image/color"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
)

// ThemePalette holds adaptive 24-bit colors for dark and light terminal backgrounds.
type ThemePalette struct {
	IsDark         bool
	SurfaceBg      color.Color
	BorderFg       color.Color
	MutedFg        color.Color
	AccentFg       color.Color
	SelectionBg    color.Color
	SelectionFg    color.Color
	ScrollbarTrack color.Color
	ScrollbarThumb color.Color
	SpinnerFg      color.Color
	NotifyFg       color.Color
}

// DefaultPalette returns the calm 24-bit palette adapted for dark or light terminals.
func DefaultPalette(isDark bool) ThemePalette {
	if isDark {
		return ThemePalette{
			IsDark:         true,
			SurfaceBg:      lipgloss.Color("#161B22"),
			BorderFg:       lipgloss.Color("#30363D"),
			MutedFg:        lipgloss.Color("#8B949E"),
			AccentFg:       lipgloss.Color("#58A6FF"),
			SelectionBg:    lipgloss.Color("#264F78"),
			SelectionFg:    lipgloss.Color("#F0F6FC"),
			ScrollbarTrack: lipgloss.Color("#21262D"),
			ScrollbarThumb: lipgloss.Color("#6E7681"),
			SpinnerFg:      lipgloss.Color("#8B949E"),
			NotifyFg:       lipgloss.Color("#E6EDF3"),
		}
	}
	return ThemePalette{
		IsDark:         false,
		SurfaceBg:      lipgloss.Color("#F6F8FA"),
		BorderFg:       lipgloss.Color("#D0D7DE"),
		MutedFg:        lipgloss.Color("#57606A"),
		AccentFg:       lipgloss.Color("#0969DA"),
		SelectionBg:    lipgloss.Color("#B6E3FF"),
		SelectionFg:    lipgloss.Color("#1F2328"),
		ScrollbarTrack: lipgloss.Color("#EAEEF2"),
		ScrollbarThumb: lipgloss.Color("#8C959F"),
		SpinnerFg:      lipgloss.Color("#57606A"),
		NotifyFg:       lipgloss.Color("#1F2328"),
	}
}

// renderScrollbar returns vh single-column scrollbar glyphs when total > vh.
// Returns nil when all content fits within the viewport.
func renderScrollbar(total, vh, scrollTop int, p ThemePalette) []string {
	if vh <= 0 || total <= vh {
		return nil
	}
	thumbSize := maxInt(1, (vh*vh)/total)
	if thumbSize > vh {
		thumbSize = vh
	}
	maxScroll := maxInt(1, total-vh)
	clampedTop := minInt(maxInt(0, scrollTop), maxScroll)
	thumbTop := (clampedTop * (vh - thumbSize)) / maxScroll

	trackStyle := lipgloss.NewStyle().Foreground(p.ScrollbarTrack)
	thumbStyle := lipgloss.NewStyle().Foreground(p.ScrollbarThumb)
	trackGlyph := trackStyle.Render("│")
	thumbGlyph := thumbStyle.Render("┃")

	out := make([]string, vh)
	for i := 0; i < vh; i++ {
		if i >= thumbTop && i < thumbTop+thumbSize {
			out[i] = thumbGlyph
		} else {
			out[i] = trackGlyph
		}
	}
	return out
}

type textPos struct {
	Line int
	Col  int
}

func normalizeSelection(a, b textPos) (textPos, textPos) {
	if a.Line > b.Line || (a.Line == b.Line && a.Col > b.Col) {
		return b, a
	}
	return a, b
}

// extractSelectedText returns plain text (ANSI stripped) across [start, end]
// inclusive-start / exclusive-end (or single-point inclusive) coordinates.
func extractSelectedText(lines []string, a, b textPos) string {
	if len(lines) == 0 {
		return ""
	}
	start, end := normalizeSelection(a, b)
	if start.Line < 0 {
		start.Line = 0
		start.Col = 0
	}
	if end.Line >= len(lines) {
		end.Line = len(lines) - 1
	}
	if start.Line > end.Line {
		return ""
	}

	var parts []string
	for ln := start.Line; ln <= end.Line; ln++ {
		plain := ansi.Strip(lines[ln])
		runes := []rune(plain)
		c0 := 0
		c1 := len(runes)
		if ln == start.Line {
			c0 = minInt(maxInt(0, start.Col), len(runes))
		}
		if ln == end.Line {
			c1 = minInt(maxInt(0, end.Col+1), len(runes))
		}
		if c0 > c1 {
			c0, c1 = c1, c0
		}
		parts = append(parts, string(runes[c0:c1]))
	}
	return strings.TrimRight(strings.Join(parts, "\n"), "\n")
}

// highlightLineSelection overlays selection colors on plain-text column range [c0, c1].
func highlightLineSelection(line string, c0, c1 int, p ThemePalette) string {
	plain := ansi.Strip(line)
	runes := []rune(plain)
	if len(runes) == 0 {
		return line
	}
	start := minInt(maxInt(0, c0), len(runes))
	end := minInt(maxInt(0, c1+1), len(runes))
	if start >= end {
		return line
	}
	selStyle := lipgloss.NewStyle().Background(p.SelectionBg).Foreground(p.SelectionFg)
	return string(runes[:start]) + selStyle.Render(string(runes[start:end])) + string(runes[end:])
}

const launchAnimMaxFrames = 14

var piBannerArt = []string{
	" ▄▄▄▄▄▄▄▄▄▄▄  ▄▄ ",
	" ▀▀▀██▀▀▀██▀  ▀▀ ",
	"    ██   ██   ██ ",
	"    ██   ██   ██ ",
	"   ▄██   ▀██▄ ██ ",
}

var piBannerGradient = [][3]int{
	{88, 166, 255},  // bright sky blue
	{121, 192, 255}, // electric cyan-blue
	{163, 113, 247}, // vivid violet
	{210, 168, 255}, // soft lavender
	{57, 197, 207},  // crisp teal
	{88, 166, 255},  // loop back to sky blue
}

func lerpGradientColor(t float64) color.Color {
	n := len(piBannerGradient) - 1
	if t < 0 {
		t = 0
	}
	scaled := t * float64(n)
	idx := int(scaled) % n
	frac := scaled - float64(int(scaled))
	a := piBannerGradient[idx]
	b := piBannerGradient[idx+1]
	r := a[0] + int(float64(b[0]-a[0])*frac)
	g := a[1] + int(float64(b[1]-a[1])*frac)
	bl := a[2] + int(float64(b[2]-a[2])*frac)
	return lipgloss.Color(fmt.Sprintf("#%02X%02X%02X", r, g, bl))
}

// renderLaunchBanner renders a crisp 24-bit gradient π/pi ASCII banner with a
// brief shimmer wave during the first launchAnimMaxFrames ticks.
func renderLaunchBanner(frame int, pal ThemePalette) []string {
	phase := float64(frame) * 0.08
	if frame >= launchAnimMaxFrames {
		phase = 0
	}
	lines := make([]string, 0, len(piBannerArt))
	for rowIdx, raw := range piBannerArt {
		runes := []rune(raw)
		var b strings.Builder
		b.WriteString("  ")
		for colIdx, r := range runes {
			if r == ' ' {
				b.WriteRune(' ')
				continue
			}
			// Reveal sweep on the first 5 frames, then smooth color shimmer.
			if frame < 5 && colIdx > (frame+1)*4 {
				b.WriteRune(' ')
				continue
			}
			t := (float64(colIdx)/float64(maxInt(1, len(runes))) + float64(rowIdx)*0.08 + phase)
			for t >= 1.0 {
				t -= 1.0
			}
			c := lerpGradientColor(t)
			b.WriteString(lipgloss.NewStyle().Foreground(c).Bold(true).Render(string(r)))
		}
		lines = append(lines, b.String())
	}
	return lines
}
