package markdown

import (
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/charmbracelet/x/ansi"
)

// ClockWidth is the fixed visible width of an HH:MM:SS AM/PM activity clock.
const ClockWidth = 11

// ActivityRowData describes a single activity row rendered in the transcript.
type ActivityRowData struct {
	Origin          string
	Type            string
	Description     string
	Metadata        string
	Spinner         string
	ElapsedMs       *int64
	StartedAt       *int64
	EndedAt         *int64
	OutputTokens    *int
	OutputEstimated bool
	OutputReasoning bool
	ReserveEnd      bool
}

var statusGlyph = map[string]string{
	"preparing":  "…",
	"pending":    "…",
	"running":    "~",
	"completed":  "✓",
	"done":       "✓",
	"ok":         "✓",
	"unfinished": "?",
	"error":      "!",
	"failed":     "✗",
	"warning":    "?",
	"cancelled":  "×",
	"info":       "·",
}

// StatusGlyph maps a status token to its Pi-parity single-column glyph.
func StatusGlyph(status string) string {
	if g, ok := statusGlyph[status]; ok {
		return g
	}
	if status == "" {
		return "?"
	}
	return ansi.Truncate(status, 1, "")
}

// FormatActivityClock formats a Unix millisecond timestamp as an 11-column
// local clock string ("HH:MM:SS AM/PM").
func FormatActivityClock(ms int64) string {
	return time.UnixMilli(ms).Local().Format("03:04:05 PM")
}

// FormatActivityElapsed formats a millisecond duration matching Pi's
// formatActivityElapsed (<1000ms -> "120ms", <60s -> "1.2s", >=60s -> "1m5s").
func FormatActivityElapsed(ms int64) string {
	if ms < 0 {
		return ""
	}
	if ms < 1000 {
		return fmt.Sprintf("%dms", ms)
	}
	if ms < 60000 {
		return fmt.Sprintf("%.1fs", float64(ms)/1000.0)
	}
	seconds := ms / 1000
	return fmt.Sprintf("%dm%ds", seconds/60, seconds%60)
}

// SanitizeTranscriptText strips terminal escape sequences, control characters,
// and bidirectional overrides, collapsing runs of whitespace to single spaces.
func SanitizeTranscriptText(value string) string {
	if value == "" {
		return ""
	}
	stripped := ansi.Strip(value)
	var b strings.Builder
	b.Grow(len(stripped))
	for _, r := range stripped {
		switch {
		case r <= 0x20 || (r >= 0x7f && r <= 0x9f) || r == '\u2028' || r == '\u2029':
			b.WriteByte(' ')
		case r == '\u061c' || r == '\u200e' || r == '\u200f' || (r >= '\u202a' && r <= '\u202e') || (r >= '\u2066' && r <= '\u2069'):
			// Drop bidirectional overrides.
		case unicode.IsControl(r):
			b.WriteByte(' ')
		default:
			b.WriteRune(r)
		}
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

func activityCell(value string, size int) string {
	if size <= 0 {
		return ""
	}
	clipped := ansi.Truncate(value, size, "…")
	w := ansi.StringWidth(clipped)
	if w < size {
		return clipped + strings.Repeat(" ", size-w)
	}
	return clipped
}

// FormatActivityRow formats an activity row with Pi-parity fixed-width columns,
// 11-char clocks, status glyphs, elapsed formatting, token/reasoning markers,
// and terminal-native background. A hovered row paints the hover background
// across its full width.
func FormatActivityRow(data ActivityRowData, width int, expanded bool, hovered bool) string {
	return FormatActivityRowWithLight(data, width, expanded, hovered, false)
}

// FormatActivityRowWithLight formats an activity row adapted for dark or light
// terminal backgrounds.
func FormatActivityRowWithLight(data ActivityRowData, width int, _ bool, hovered bool, light bool) string {
	return formatActivityRow(data, width, light, Tones{}, hovered)
}

func FormatActivityRowTones(data ActivityRowData, width int, light bool, tones Tones) string {
	return formatActivityRow(data, width, light, tones, false)
}

// formatActivityRow is FormatActivityRowTones with an optional hover background.
func formatActivityRow(data ActivityRowData, width int, light bool, tones Tones, hovered bool) string {
	if width < 1 {
		return ""
	}
	pal := tones.apply(themePalette(light))

	fields := strings.Fields(SanitizeTranscriptText(data.Metadata))
	status := ""
	var rest []string
	if len(fields) > 0 {
		status = fields[0]
		rest = fields[1:]
	}

	glyph := StatusGlyph(status)
	tone := pal.fgAccentStream
	switch status {
	case "running":
		tone = pal.fgStatusWarn
		if data.Spinner != "" && data.EndedAt == nil {
			glyph = data.Spinner
		}
	case "error", "failed":
		tone = pal.fgStatusErr
	case "warning":
		tone = pal.fgStatusWarn
	}

	var columns []string

	if width >= 48 {
		startClock := ""
		if data.StartedAt != nil {
			startClock = FormatActivityClock(*data.StartedAt)
		} else if width < 96 && data.EndedAt != nil {
			startClock = FormatActivityClock(*data.EndedAt)
		}
		columns = append(columns, pal.fgAccentSettled+activityCell(startClock, ClockWidth)+sgrReset)
	}

	if width >= 24 {
		columns = append(columns, tone+activityCell(glyph, 1)+sgrReset)
		elapsedSize := 7
		if (width >= 40 && width < 48) || width >= 64 {
			elapsedSize = 10
		}
		elapsedStr := ""
		if data.ElapsedMs != nil {
			elapsedStr = FormatActivityElapsed(*data.ElapsedMs)
		}
		columns = append(columns, pal.fgAccentSettled+activityCell(elapsedStr, elapsedSize)+sgrReset)
	}

	if width >= 40 {
		tokStr := ""
		if data.OutputTokens != nil && *data.OutputTokens >= 0 {
			if data.OutputReasoning {
				tokStr = fmt.Sprintf("✻ %d", *data.OutputTokens)
			} else {
				est := ""
				if data.OutputEstimated {
					est = "~"
				}
				tokStr = fmt.Sprintf("↓ %s%d", est, *data.OutputTokens)
			}
		}
		tokSize := 9
		if width >= 48 && width < 64 {
			tokSize = 6
		}
		columns = append(columns, pal.fgAccentSettled+activityCell(tokStr, tokSize)+sgrReset)
	}

	if width >= 10 {
		typeSize := 6
		if (width >= 40 && width < 48) || width >= 64 {
			typeSize = 10
		}
		columns = append(columns, pal.fgAccentStream+activityCell(SanitizeTranscriptText(data.Type), typeSize)+sgrReset)
	}

	prefix := ""
	if len(columns) > 0 {
		prefix = strings.Join(columns, " ") + " "
	}

	tag := ""
	if data.Origin != "" {
		tag = ansi.Truncate(SanitizeTranscriptText(data.Origin), 8, "…") + " "
	}

	description := SanitizeTranscriptText(data.Description)
	if len(rest) > 0 {
		description += " · " + strings.Join(rest, " ")
	}

	reserve := 0
	if width >= 96 {
		reserve = 12
	}
	room := width - ansi.StringWidth(prefix) - reserve
	if room < 0 {
		room = 0
	}

	bodyText := ansi.Truncate(tag+description, room, "…")
	body := pal.fgText + bodyText + sgrReset

	end := ""
	if reserve > 0 && data.EndedAt != nil {
		end = " " + pal.fgAccentSettled + FormatActivityClock(*data.EndedAt) + sgrReset
	}

	line := prefix + body + end
	if ansi.StringWidth(line) > width {
		line = ansi.Truncate(line, width, "…") + sgrReset
	}
	if hovered {
		line = PaintRowBackground(line, width, hoverBackground(light, tones))
	}
	return line
}

// Built-in hover backgrounds, used when the theme does not set selectedBg.
const (
	hoverBgDark  = "\x1b[48;2;28;36;48m"    // #1C2430
	hoverBgLight = "\x1b[48;2;221;244;255m" // #DDF4FF
)

// SGRBackground returns the 24-bit SGR background sequence for r, g, b channels.
func SGRBackground(r, g, b uint8) string {
	return fmt.Sprintf("\x1b[48;2;%d;%d;%dm", r, g, b)
}

func hoverBackground(light bool, tones Tones) string {
	if tones.Hover != "" {
		return tones.Hover
	}
	if light {
		return hoverBgLight
	}
	return hoverBgDark
}

// PaintRowBackground paints bg behind a row across its full width. It restores
// bg after both the "\x1b[0m" and "\x1b[m" resets, so padding after styled
// text keeps the background.
func PaintRowBackground(line string, width int, bg string) string {
	body := strings.ReplaceAll(line, "\x1b[0m", "\x1b[0m"+bg)
	body = strings.ReplaceAll(body, "\x1b[m", "\x1b[m"+bg)
	pad := width - ansi.StringWidth(ansi.Strip(line))
	if pad < 0 {
		pad = 0
	}
	return bg + body + strings.Repeat(" ", pad) + sgrReset
}
