package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// ThemePalette holds adaptive 24-bit colors for dark and light terminal backgrounds.
type ThemePalette struct {
	IsDark          bool
	SurfaceBg       color.Color
	BorderFg        color.Color
	MutedFg         color.Color
	WarningFg       color.Color
	ErrorFg         color.Color
	AccentFg        color.Color
	SelectionBg     color.Color
	SelectionFg     color.Color
	ScrollbarTrack  color.Color
	ScrollbarThumb  color.Color
	SpinnerFg       color.Color
	NotifyFg        color.Color
	HoverBg         color.Color
	UserMessageBg   color.Color
	UserMessageText color.Color
	ToolPendingBg   color.Color
	ToolSuccessBg   color.Color
	ToolErrorBg     color.Color
	ThinkingFg      color.Color
	// BashModeFg is the editor border and bashExecution accent in shell mode (Pi's bashMode token).
	BashModeFg color.Color
	// EditorBorderFg is the default editor border color (Pi's border token).
	EditorBorderFg color.Color
	// ThinkingBorders maps Pi thinking levels ("off".."max") to their border colors.
	ThinkingBorders map[string]color.Color
	// Tokens holds the active Pi theme tokens; a nil token means the theme does not set it.
	Tokens theme.Tokens
}

// DefaultPalette returns the calm 24-bit palette adapted for dark or light terminals.
func DefaultPalette(isDark bool) ThemePalette {
	if isDark {
		return ThemePalette{
			IsDark:          true,
			SurfaceBg:       lipgloss.Color("#161B22"),
			BorderFg:        lipgloss.Color("#30363D"),
			MutedFg:         lipgloss.Color("#8B949E"),
			WarningFg:       lipgloss.Color("#E6B450"),
			ErrorFg:         lipgloss.Color("#F85149"),
			AccentFg:        lipgloss.Color("#58A6FF"),
			SelectionBg:     lipgloss.Color("#264F78"),
			SelectionFg:     lipgloss.Color("#F0F6FC"),
			ScrollbarTrack:  lipgloss.Color("#21262D"),
			ScrollbarThumb:  lipgloss.Color("#6E7681"),
			SpinnerFg:       lipgloss.Color("#8B949E"),
			NotifyFg:        lipgloss.Color("#E6EDF3"),
			HoverBg:         lipgloss.Color("#1C2430"),
			UserMessageBg:   lipgloss.Color("#1C2430"),
			UserMessageText: lipgloss.Color("#E6EDF3"),
			ToolPendingBg:   lipgloss.Color("#262C33"),
			ToolSuccessBg:   lipgloss.Color("#1B3A2D"),
			ToolErrorBg:     lipgloss.Color("#3D241E"),
			ThinkingFg:      lipgloss.Color("#96A0A4"),
			BashModeFg:      lipgloss.Color("#5EB286"),
		}
	}
	return ThemePalette{
		IsDark:          false,
		SurfaceBg:       lipgloss.Color("#F6F8FA"),
		BorderFg:        lipgloss.Color("#D0D7DE"),
		MutedFg:         lipgloss.Color("#57606A"),
		WarningFg:       lipgloss.Color("#9A6700"),
		ErrorFg:         lipgloss.Color("#CF222E"),
		AccentFg:        lipgloss.Color("#0969DA"),
		SelectionBg:     lipgloss.Color("#B6E3FF"),
		SelectionFg:     lipgloss.Color("#1F2328"),
		ScrollbarTrack:  lipgloss.Color("#EAEEF2"),
		ScrollbarThumb:  lipgloss.Color("#8C959F"),
		SpinnerFg:       lipgloss.Color("#57606A"),
		NotifyFg:        lipgloss.Color("#1F2328"),
		HoverBg:         lipgloss.Color("#DDF4FF"),
		UserMessageBg:   lipgloss.Color("#EEF3F8"),
		UserMessageText: lipgloss.Color("#1F2328"),
		ToolPendingBg:   lipgloss.Color("#EEF0F2"),
		ToolSuccessBg:   lipgloss.Color("#DAF2E3"),
		ToolErrorBg:     lipgloss.Color("#FBE4DD"),
		ThinkingFg:      lipgloss.Color("#7C868C"),
		BashModeFg:      lipgloss.Color("#40976C"),
	}
}

// scrollbarThumbGeometry computes the thumb top offset, thumb height, and
// maximum scroll offset for a viewport of height vh over total lines.
func scrollbarThumbGeometry(total, vh, scrollTop int) (thumbTop, thumbSize, maxScroll int, ok bool) {
	if vh <= 0 || total <= vh {
		return 0, 0, 0, false
	}
	thumbSize = maxInt(1, (vh*vh)/total)
	if thumbSize > vh {
		thumbSize = vh
	}
	maxScroll = maxInt(1, total-vh)
	clampedTop := minInt(maxInt(0, scrollTop), maxScroll)
	thumbTop = (clampedTop * (vh - thumbSize)) / maxScroll
	return thumbTop, thumbSize, maxScroll, true
}

// renderScrollbar returns vh single-column scrollbar glyphs when total > vh.
// Returns nil when all content fits within the viewport.
func renderScrollbar(total, vh, scrollTop int, p ThemePalette) []string {
	thumbTop, thumbSize, _, ok := scrollbarThumbGeometry(total, vh, scrollTop)
	if !ok {
		return nil
	}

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
		// Trailing spaces are dropped so a user message's background fill is never copied.
		parts = append(parts, strings.TrimRight(string(runes[c0:c1]), " "))
	}
	return strings.TrimRight(strings.Join(parts, "\n"), "\n")
}

// nextAnsiSequence reports the byte length of an ANSI escape sequence starting
// at s[0], and whether it is a CSI SGR sequence ending in 'm'.
func nextAnsiSequence(s string) (length int, isSGR bool) {
	if len(s) < 2 || s[0] != 0x1b {
		return 0, false
	}
	switch s[1] {
	case '[':
		for i := 2; i < len(s); i++ {
			b := s[i]
			if b >= 0x40 && b <= 0x7e {
				return i + 1, b == 'm'
			}
		}
		return len(s), false
	case ']':
		for i := 2; i < len(s); i++ {
			if s[i] == 0x07 {
				return i + 1, false
			}
			if s[i] == 0x1b && i+1 < len(s) && s[i+1] == '\\' {
				return i + 2, false
			}
		}
		return len(s), false
	default:
		return 2, false
	}
}

// highlightLineSelection overlays Pi Core's reverse-video selection highlight
// (\x1b[7m ... \x1b[27m) on display column range [c0, c1], preserving all ANSI
// styling before, inside, and after the selected range.
func highlightLineSelection(line string, c0, c1 int, _ ThemePalette) string {
	lineW := ansi.StringWidth(line)
	if lineW == 0 {
		return line
	}
	start := minInt(maxInt(0, c0), lineW)
	end := minInt(maxInt(0, c1+1), lineW)
	if start >= end {
		return line
	}
	var b strings.Builder
	b.Grow(len(line) + 16)
	col := 0
	inSel := false
	for i := 0; i < len(line); {
		if seqLen, isSGR := nextAnsiSequence(line[i:]); seqLen > 0 {
			b.WriteString(line[i : i+seqLen])
			if inSel && isSGR {
				b.WriteString("\x1b[7m")
			}
			i += seqLen
			continue
		}
		cluster, w := ansi.FirstGraphemeCluster(line[i:], ansi.GraphemeWidth)
		if cluster == "" {
			b.WriteByte(line[i])
			i++
			continue
		}
		selected := col < end && col+w > start
		if selected && !inSel {
			b.WriteString("\x1b[7m")
			inSel = true
		} else if !selected && inSel {
			b.WriteString("\x1b[27m")
			inSel = false
		}
		b.WriteString(cluster)
		col += w
		i += len(cluster)
	}
	if inSel {
		b.WriteString("\x1b[27m")
	}
	return b.String()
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

// builtinThemeFiles holds Pi core's dark and light themes. The okhsl colors of
// Pi core's dark.json / light.json are pre-resolved to hex; token names and
// vars indirection are kept identical.
//
//go:embed themes/dark.json themes/light.json
var builtinThemeFiles embed.FS

// themeFile is the subset of Pi's theme JSON format that pi-native-tui reads.
type themeFile struct {
	Name   string                     `json:"name"`
	Vars   map[string]json.RawMessage `json:"vars"`
	Colors map[string]json.RawMessage `json:"colors"`
}

var xterm16Hex = [16]string{
	"#000000", "#800000", "#008000", "#808000", "#000080", "#800080", "#008080", "#C0C0C0",
	"#808080", "#FF0000", "#00FF00", "#FFFF00", "#0000FF", "#FF00FF", "#00FFFF", "#FFFFFF",
}

// xterm256Hex converts a 256-color palette index to #RRGGBB.
func xterm256Hex(n int) (string, bool) {
	switch {
	case n < 0 || n > 255:
		return "", false
	case n < 16:
		return xterm16Hex[n], true
	case n < 232:
		levels := [6]int{0, 95, 135, 175, 215, 255}
		i := n - 16
		return fmt.Sprintf("#%02X%02X%02X", levels[i/36], levels[(i/6)%6], levels[i%6]), true
	default:
		v := 8 + 10*(n-232)
		return fmt.Sprintf("#%02X%02X%02X", v, v, v), true
	}
}

// normalizeHexColor accepts #RGB or #RRGGBB and returns #RRGGBB.
func normalizeHexColor(s string) (string, bool) {
	h := strings.TrimPrefix(s, "#")
	if len(h) == 3 {
		h = string([]byte{h[0], h[0], h[1], h[1], h[2], h[2]})
	}
	if len(h) != 6 {
		return "", false
	}
	if _, err := strconv.ParseUint(h, 16, 32); err != nil {
		return "", false
	}
	return "#" + strings.ToUpper(h), true
}

// resolveThemeValue turns a theme color value into #RRGGBB. The value may be a
// hex string, a 256-color index, or a name that refers to an entry in vars.
// ok is false when the value is empty or cannot be resolved.
func resolveThemeValue(raw json.RawMessage, vars map[string]json.RawMessage, depth int) (string, bool) {
	if depth > 8 || len(raw) == 0 {
		return "", false
	}
	var n int
	if err := json.Unmarshal(raw, &n); err == nil {
		return xterm256Hex(n)
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	s = strings.TrimSpace(s)
	if s == "" {
		return "", false
	}
	if strings.HasPrefix(s, "#") {
		return normalizeHexColor(s)
	}
	if ref, ok := vars[s]; ok {
		return resolveThemeValue(ref, vars, depth+1)
	}
	return "", false
}

// themeColor resolves the named entry of a theme's colors table.
func (tf themeFile) themeColor(key string) (string, bool) {
	raw, ok := tf.Colors[key]
	if !ok {
		return "", false
	}
	return resolveThemeValue(raw, tf.Vars, 0)
}

// paletteFromTheme builds a palette from a theme file. Any token that is
// missing or unresolvable keeps its DefaultPalette(isDark) value.
func paletteFromTheme(tf themeFile, isDark bool) ThemePalette {
	p := DefaultPalette(isDark)
	p.IsDark = isDark
	set := func(dst *color.Color, token string) {
		if hex, ok := tf.themeColor(token); ok {
			*dst = lipgloss.Color(hex)
		}
	}
	set(&p.AccentFg, "accent")
	set(&p.BorderFg, "borderMuted")
	set(&p.MutedFg, "muted")
	set(&p.WarningFg, "warning")
	set(&p.ErrorFg, "error")
	set(&p.SpinnerFg, "muted")
	set(&p.NotifyFg, "text")
	set(&p.SelectionBg, "selectedBg")
	set(&p.HoverBg, "selectedBg")
	set(&p.SelectionFg, "text")
	set(&p.ScrollbarTrack, "scrollbarTrack")
	set(&p.ScrollbarThumb, "scrollbarThumb")
	set(&p.UserMessageBg, "userMessageBg")
	set(&p.UserMessageText, "userMessageText")
	set(&p.ToolPendingBg, "toolPendingBg")
	set(&p.ToolSuccessBg, "toolSuccessBg")
	set(&p.ToolErrorBg, "toolErrorBg")
	set(&p.ThinkingFg, "thinkingText")
	set(&p.BashModeFg, "bashMode")
	set(&p.EditorBorderFg, "border")
	thinkingTokenMap := map[string]string{
		"off":     "thinkingOff",
		"minimal": "thinkingMinimal",
		"low":     "thinkingLow",
		"medium":  "thinkingMedium",
		"high":    "thinkingHigh",
		"xhigh":   "thinkingXhigh",
		"max":     "thinkingMax",
	}
	tb := make(map[string]color.Color, len(thinkingTokenMap))
	for level, token := range thinkingTokenMap {
		if hex, ok := tf.themeColor(token); ok {
			tb[level] = lipgloss.Color(hex)
		}
	}
	if len(tb) > 0 {
		p.ThinkingBorders = tb
	}
	p.Tokens = themeTokens(tf)
	return p
}

// themeTokens reads every renderer token from a theme file. A token the theme
// does not set, or cannot resolve, stays nil.
func themeTokens(tf themeFile) theme.Tokens {
	tok := func(name string) color.Color {
		if hex, ok := tf.themeColor(name); ok {
			return lipgloss.Color(hex)
		}
		return nil
	}
	return theme.Tokens{
		Text:            tok("text"),
		Muted:           tok("muted"),
		Dim:             tok("dim"),
		Accent:          tok("accent"),
		Border:          tok("border"),
		BorderAccent:    tok("borderAccent"),
		BorderMuted:     tok("borderMuted"),
		Success:         tok("success"),
		Error:           tok("error"),
		Warning:         tok("warning"),
		SelectedBg:      tok("selectedBg"),
		UserMessageBg:   tok("userMessageBg"),
		UserMessageText: tok("userMessageText"),
		ThinkingText:    tok("thinkingText"),
		MdHeading:       tok("mdHeading"),
		MdLink:          tok("mdLink"),
		MdCode:          tok("mdCode"),
		MdCodeBlock:     tok("mdCodeBlock"),
		MdListBullet:    tok("mdListBullet"),
		ToolDiffAdded:   tok("toolDiffAdded"),
		ToolDiffRemoved: tok("toolDiffRemoved"),
		ToolDiffContext: tok("toolDiffContext"),
		ToolPendingBg:     tok("toolPendingBg"),
		ToolSuccessBg:     tok("toolSuccessBg"),
		ToolErrorBg:       tok("toolErrorBg"),
		ToolTitle:         tok("toolTitle"),
		ToolOutput:        tok("toolOutput"),
		SyntaxComment:     tok("syntaxComment"),
		SyntaxKeyword:     tok("syntaxKeyword"),
		SyntaxFunction:    tok("syntaxFunction"),
		SyntaxVariable:    tok("syntaxVariable"),
		SyntaxString:      tok("syntaxString"),
		SyntaxNumber:      tok("syntaxNumber"),
		SyntaxType:        tok("syntaxType"),
		SyntaxOperator:    tok("syntaxOperator"),
		SyntaxPunctuation: tok("syntaxPunctuation"),
	}
}

// validThemeName rejects names that could escape the themes directory.
func validThemeName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, `/\`)
}

func parseThemeFile(data []byte) (themeFile, error) {
	var tf themeFile
	err := json.Unmarshal(data, &tf)
	return tf, err
}

// builtinThemeNames lists the themes that ship with pi-native-tui.
var builtinThemeNames = []string{"dark", "light"}

func isBuiltinThemeName(name string) bool {
	for _, b := range builtinThemeNames {
		if b == name {
			return true
		}
	}
	return false
}

// userThemePath returns <agentDir>/themes/<name>.json.
func userThemePath(agentDir, name string) string {
	return filepath.Join(agentDir, "themes", name+".json")
}

// loadThemeByName resolves a theme name to a palette. A user file in
// <agentDir>/themes overrides a built-in theme of the same name.
func loadThemeByName(name, agentDir string, isDark bool) (ThemePalette, bool) {
	if !validThemeName(name) {
		return ThemePalette{}, false
	}
	if agentDir != "" {
		if data, err := os.ReadFile(userThemePath(agentDir, name)); err == nil {
			if tf, err := parseThemeFile(data); err == nil {
				return paletteFromTheme(tf, isDark), true
			}
		}
	}
	if isBuiltinThemeName(name) {
		data, err := builtinThemeFiles.ReadFile("themes/" + name + ".json")
		if err != nil {
			return ThemePalette{}, false
		}
		tf, err := parseThemeFile(data)
		if err != nil {
			return ThemePalette{}, false
		}
		return paletteFromTheme(tf, isDark), true
	}
	return ThemePalette{}, false
}

// parseThemePair splits Pi's "light/dark" pair syntax.
func parseThemePair(setting string) (light, dark string, ok bool) {
	l, d, found := strings.Cut(setting, "/")
	if !found || l == "" || d == "" {
		return "", "", false
	}
	return l, d, true
}

// themeNameForAppearance picks the theme name to use for a terminal background.
// For a "light/dark" pair it returns the matching half; otherwise the setting itself.
func themeNameForAppearance(setting string, isDark bool) string {
	if l, d, ok := parseThemePair(setting); ok {
		if isDark {
			return d
		}
		return l
	}
	return setting
}

// resolveAgentDir returns the configured agent dir, PI_CODING_AGENT_DIR, or ~/.pi/agent.
func resolveAgentDir(configured string) string {
	if configured != "" {
		return configured
	}
	if env := os.Getenv("PI_CODING_AGENT_DIR"); env != "" {
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".pi", "agent")
}

// readThemeSetting returns the "theme" value from <agentDir>/settings.json, or "".
func readThemeSetting(agentDir string) string {
	if agentDir == "" {
		return ""
	}
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		return ""
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	var s string
	if err := json.Unmarshal(m["theme"], &s); err != nil {
		return ""
	}
	return strings.TrimSpace(s)
}

// writeThemeSetting sets "theme" in <agentDir>/settings.json and keeps every
// other key. An existing file that is not a JSON object is left untouched.
func writeThemeSetting(agentDir, theme string) error {
	return writeSettingValue(agentDir, "theme", theme)
}


// listUserThemeNames returns the sorted names of <agentDir>/themes/*.json.
func listUserThemeNames(agentDir string) []string {
	if agentDir == "" {
		return nil
	}
	entries, err := os.ReadDir(filepath.Join(agentDir, "themes"))
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		name := strings.TrimSuffix(e.Name(), ".json")
		if validThemeName(name) {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}
