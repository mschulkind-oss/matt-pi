// Package markdown renders GitHub-Flavored Markdown (GFM), syntax-highlighted
// code blocks, unified diffs, and collapsible tool cards in a calm 24-bit
// terminal palette.
package markdown

import (
	"fmt"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// Calm 24-bit SGR color escape sequences.
const (
	sgrReset  = "\x1b[0m"
	sgrBold   = "\x1b[1m"
	sgrFaint  = "\x1b[2m"
	sgrItalic = "\x1b[3m"
	sgrUnder  = "\x1b[4m"
	sgrStrike = "\x1b[9m"

	// Code block & surface backgrounds.
	bgCodeSurface = "\x1b[48;2;22;27;34m" // #161B22
	bgCodeHeader  = "\x1b[48;2;30;37;48m" // #1E2530
	bgToolCard    = "\x1b[48;2;20;25;34m" // #141922
	bgInlineCode  = "\x1b[48;2;30;41;59m" // #1E293B
	bgDiffAdd     = "\x1b[48;2;18;38;30m" // #12261E
	bgDiffDel     = "\x1b[48;2;42;21;25m" // #2A1519

	// Foregrounds.
	fgH1            = "\x1b[38;2;147;197;253m" // #93C5FD
	fgH2            = "\x1b[38;2;203;213;225m" // #CBD5E1
	fgH3            = "\x1b[38;2;148;163;184m" // #94A3B8
	fgInlineCode    = "\x1b[38;2;191;219;254m" // #BFDBFE
	fgAccentSettled = "\x1b[38;2;71;85;105m"   // #475569
	fgAccentStream  = "\x1b[38;2;96;165;250m"  // #60A5FA
	fgBorder        = "\x1b[38;2;51;65;85m"    // #334155
	fgMuted         = "\x1b[38;2;148;163;184m" // #94A3B8
	fgText          = "\x1b[38;2;226;232;240m" // #E2E8F0
	fgLink          = "\x1b[38;2;147;197;253m" // #93C5FD
	fgDiffAdd       = "\x1b[38;2;167;243;208m" // #A7F3D0
	fgDiffDel       = "\x1b[38;2;252;165;165m" // #FCA5A5
	fgDiffHunk      = "\x1b[38;2;147;197;253m" // #93C5FD
	fgStatusOK      = "\x1b[38;2;134;239;172m" // #86EFAC
	fgStatusErr     = "\x1b[38;2;252;165;165m" // #FCA5A5
	fgStatusWarn    = "\x1b[38;2;253;224;71m"  // #FDE047
	fgStatusRun     = "\x1b[38;2;96;165;250m"  // #60A5FA
)

// padSurfaceLine pads or truncates s to width visible columns while keeping
// bgSGR active across the entire line and resetting SGR at the end.
func padSurfaceLine(s, bgSGR string, width int) string {
	if width <= 0 {
		return bgSGR + s + sgrReset
	}
	w := ansi.StringWidth(s)
	if w > width {
		s = ansi.Truncate(s, width, "…")
		w = ansi.StringWidth(s)
	}
	pad := width - w
	if pad < 0 {
		pad = 0
	}
	// Ensure any internal reset re-establishes the surface background.
	patched := strings.ReplaceAll(s, sgrReset, sgrReset+bgSGR)
	return bgSGR + patched + bgSGR + strings.Repeat(" ", pad) + sgrReset
}

// osc8Link wraps label in an OSC-8 hyperlink sequence.
func osc8Link(uri, label string) string {
	if uri == "" {
		return label
	}
	return fmt.Sprintf("\x1b]8;;%s\x07%s\x1b]8;;\x07", uri, label)
}

// normalizeLinkURI converts local absolute paths to file:// URIs when needed.
func normalizeLinkURI(dest string) string {
	if dest == "" {
		return ""
	}
	if strings.HasPrefix(dest, "/") {
		return "file://" + dest
	}
	return dest
}
