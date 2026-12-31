// Package markdown renders GitHub-Flavored Markdown (GFM), syntax-highlighted
// code blocks, unified diffs, and collapsible tool cards in a calm 24-bit
// terminal palette.
package markdown

import (
	"fmt"
	"image/color"
	"strings"

	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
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
	bgCodeSurface = ""                    // terminal-native background (no hardcoded navy fill; D1)
	bgCodeHeader  = ""                    // terminal-native background (D1)
	bgToolCard    = ""                    // terminal-native background (D1)
	bgInlineCode  = ""                    // terminal-native background (D1)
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

// Palette holds 24-bit SGR sequences for dark or light terminal backgrounds.
type Palette struct {
	light           bool
	fgH1            string
	fgH2            string
	fgH3            string
	fgInlineCode    string
	fgAccentSettled string
	fgAccentStream  string
	fgBorder        string
	fgMuted         string
	fgText          string
	fgLink          string
	fgDiffAdd       string
	bgDiffAdd       string
	fgDiffDel       string
	bgDiffDel       string
	fgDiffHunk      string
	fgDiffContext   string
	bgToolPending     string
	bgToolSuccess     string
	bgToolError       string
	fgToolTitle       string
	fgToolOutput      string
	fgSyntaxComment   string
	fgSyntaxKeyword   string
	fgSyntaxFunction  string
	fgSyntaxVariable  string
	fgSyntaxString    string
	fgSyntaxNumber    string
	fgSyntaxType      string
	fgSyntaxOperator  string
	fgSyntaxPunct     string
	fgStatusOK        string
	fgStatusErr     string
	fgStatusWarn    string
	fgStatusRun     string
	fgThinking      string
	fgCodeBlock     string
	fgBullet        string
}

// Tones carries the active Pi theme's foreground colors as SGR sequences.
// An empty field keeps the built-in palette color for that role, so callers
// without a theme still render the default look.
type Tones struct {
	// Tokens holds the Pi theme tokens that paint markdown, code, status, and
	// diff roles. A nil token keeps the built-in color.
	Tokens theme.Tokens
	// Accent colors activity row categories and the settled status glyph.
	Accent string
	// Muted colors summary lines, the [collapse] header and the omitted-count line.
	// Row clocks, elapsed times and token counts use the dim token instead.
	Muted string
	// Thinking colors the body of an expanded thinking block (Pi's thinkingText).
	Thinking string
	// Hover is the SGR background painted behind a hovered row. Empty uses the built-in hover color.
	Hover string
}

// SGRForeground returns the 24-bit SGR foreground sequence for r, g, b channels.
func SGRForeground(r, g, b uint8) string {
	return fmt.Sprintf("\x1b[38;2;%d;%d;%dm", r, g, b)
}

// apply returns p with the theme tokens and then every non-empty tone substituted.
func (t Tones) apply(p Palette) Palette {
	p = applyTokens(p, t.Tokens)
	if t.Accent != "" {
		p.fgAccentStream = t.Accent
	}
	if t.Muted != "" {
		p.fgMuted = t.Muted
	}
	if t.Thinking != "" {
		p.fgThinking = t.Thinking
	}
	return p
}

var darkPalette = Palette{
	light:           false,
	fgH1:            fgH1,
	fgH2:            fgH2,
	fgH3:            fgH3,
	fgInlineCode:    fgInlineCode,
	fgAccentSettled: fgAccentSettled,
	fgAccentStream:  fgAccentStream,
	fgBorder:        fgBorder,
	fgMuted:         fgMuted,
	fgText:          fgText,
	fgLink:          fgLink,
	fgDiffAdd:       fgDiffAdd,
	bgDiffAdd:       bgDiffAdd,
	fgDiffDel:       fgDiffDel,
	bgDiffDel:       bgDiffDel,
	fgDiffHunk:      fgDiffHunk,
	fgDiffContext:   fgMuted,
	fgStatusOK:      fgStatusOK,
	fgStatusErr:     fgStatusErr,
	fgStatusWarn:    fgStatusWarn,
	fgStatusRun:     fgStatusRun,
	fgThinking:      "\x1b[38;2;150;160;164m", // #96A0A4 (dark thinkingText)
	fgCodeBlock:     fgText,
	fgBullet:        fgMuted,
}

var lightPalette = Palette{
	light:           true,
	fgH1:            "\x1b[38;2;9;105;218m",   // #0969DA
	fgH2:            "\x1b[38;2;31;35;40m",    // #1F2328
	fgH3:            "\x1b[38;2;87;96;106m",   // #57606A
	fgInlineCode:    "\x1b[38;2;5;80;174m",    // #0550AE
	fgAccentSettled: "\x1b[38;2;110;119;129m", // #6E7781
	fgAccentStream:  "\x1b[38;2;9;105;218m",   // #0969DA
	fgBorder:        "\x1b[38;2;208;215;222m", // #D0D7DE
	fgMuted:         "\x1b[38;2;87;96;106m",   // #57606A
	fgText:          "\x1b[38;2;31;35;40m",    // #1F2328
	fgLink:          "\x1b[38;2;9;105;218m",   // #0969DA
	fgDiffAdd:       "\x1b[38;2;17;99;41m",    // #116329
	bgDiffAdd:       "\x1b[48;2;218;251;225m", // #DAFBE1
	fgDiffDel:       "\x1b[38;2;130;7;30m",    // #82071E
	bgDiffDel:       "\x1b[48;2;255;235;233m", // #FFEBE9
	fgDiffHunk:      "\x1b[38;2;9;105;218m",   // #0969DA
	fgDiffContext:   "\x1b[38;2;87;96;106m",   // #57606A
	fgStatusOK:      "\x1b[38;2;26;127;55m",   // #1A7F37
	fgStatusErr:     "\x1b[38;2;207;34;46m",   // #CF222E
	fgStatusWarn:    "\x1b[38;2;154;103;0m",   // #9A6700
	fgStatusRun:     "\x1b[38;2;9;105;218m",   // #0969DA
	fgThinking:      "\x1b[38;2;124;134;140m", // #7C868C (light thinkingText)
	fgCodeBlock:     "\x1b[38;2;31;35;40m",    // #1F2328
	fgBullet:        "\x1b[38;2;87;96;106m",   // #57606A
}

// applyTokens returns p with every Pi theme token that is set replacing the
// matching slot. A nil token keeps the built-in color.
func applyTokens(p Palette, tok theme.Tokens) Palette {
	set := func(dst *string, c color.Color) {
		if s, ok := theme.FgSGR(c); ok {
			*dst = s
		}
	}
	setBg := func(dst *string, c color.Color) {
		if s, ok := theme.BgSGR(c); ok {
			*dst = s
		}
	}
	set(&p.fgH1, tok.MdHeading)
	set(&p.fgH2, tok.MdHeading)
	set(&p.fgH3, tok.MdHeading)
	set(&p.fgLink, tok.MdLink)
	set(&p.fgInlineCode, tok.MdCode)
	set(&p.fgCodeBlock, tok.MdCodeBlock)
	set(&p.fgBullet, tok.MdListBullet)
	set(&p.fgThinking, tok.ThinkingText)
	set(&p.fgText, tok.Text)
	set(&p.fgMuted, tok.Muted)
	set(&p.fgAccentSettled, tok.Dim)
	set(&p.fgAccentStream, tok.Accent)
	set(&p.fgBorder, tok.BorderMuted)
	set(&p.fgDiffAdd, tok.ToolDiffAdded)
	set(&p.fgDiffDel, tok.ToolDiffRemoved)
	set(&p.fgDiffHunk, tok.MdLink)
	set(&p.fgDiffContext, tok.ToolDiffContext)
	setBg(&p.bgToolPending, tok.ToolPendingBg)
	setBg(&p.bgToolSuccess, tok.ToolSuccessBg)
	setBg(&p.bgToolError, tok.ToolErrorBg)
	set(&p.fgToolTitle, tok.ToolTitle)
	set(&p.fgToolOutput, tok.ToolOutput)
	set(&p.fgSyntaxComment, tok.SyntaxComment)
	set(&p.fgSyntaxKeyword, tok.SyntaxKeyword)
	set(&p.fgSyntaxFunction, tok.SyntaxFunction)
	set(&p.fgSyntaxVariable, tok.SyntaxVariable)
	set(&p.fgSyntaxString, tok.SyntaxString)
	set(&p.fgSyntaxNumber, tok.SyntaxNumber)
	set(&p.fgSyntaxType, tok.SyntaxType)
	set(&p.fgSyntaxOperator, tok.SyntaxOperator)
	set(&p.fgSyntaxPunct, tok.SyntaxPunctuation)
	set(&p.fgStatusOK, tok.Success)
	set(&p.fgStatusErr, tok.Error)
	set(&p.fgStatusWarn, tok.Warning)
	set(&p.fgStatusRun, tok.Accent)
	return p
}

func themePalette(light bool) Palette {
	if light {
		return lightPalette
	}
	return darkPalette
}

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
	patched := replaceResets(s, bgSGR)
	return bgSGR + patched + bgSGR + strings.Repeat(" ", pad) + sgrReset
}

func replaceResets(s, restore string) string {
	if restore == "" || !strings.Contains(s, "\x1b[") {
		return s
	}
	r := strings.NewReplacer(
		"\x1b[0m", "\x1b[0m"+restore,
		"\x1b[m", "\x1b[m"+restore,
		"\x1b[49m", "\x1b[49m"+restore,
	)
	return r.Replace(s)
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
