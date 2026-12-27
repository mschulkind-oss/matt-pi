package main

// picker_inline.go draws a picker the way Pi Core does: the picker takes the
// editor's place between two rules, and each block copies its Core component
// (see forks/pi/packages/coding-agent/src/modes/interactive/components/).

import (
	"fmt"
	"image/color"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// inlineKind ranks a line for shrinking. Rows shrink first, then blank lines,
// then titles and hints. Rules, the search line, the count line and empty-list
// lines are kept to the end.
type inlineKind int

const (
	inlineKeep inlineKind = iota
	inlineBlank
	inlineChrome
)

type inlineLine struct {
	text     string
	kind     inlineKind
	selected bool
}

// inlineRowStyle splits a row into its current marker, title and description.
type inlineRowStyle func(it pickerItem) (mark, title, desc string)

// coreKeyDefaults are Core's keys for the tui.* actions the native keybinding
// table does not hold. Hint text prints them when the user has not bound them.
var coreKeyDefaults = map[string]string{
	"tui.select.confirm":     "enter",
	"tui.select.cancel":      "escape/ctrl+c",
	"tui.select.up":          "up",
	"tui.select.down":        "down",
	"tui.input.tab":          "tab",
	"tui.input.submit":       "enter",
	"tui.input.newLine":      "shift+enter/ctrl+j",
	"tui.editor.cursorLeft":  "left",
	"tui.editor.cursorRight": "right",
}

// arrowWords maps key names to the arrows Core's tree help prints.
var arrowWords = regexp.MustCompile(`\b(up|down|left|right)\b`)

var arrowGlyphs = map[string]string{"up": "↑", "down": "↓", "left": "←", "right": "→"}

// inlineTreeHelp is Core's TREE_HELP_ITEMS: the actions each help item names, its label, and whether the label comes first.
var inlineTreeHelp = []struct {
	actions    []string
	label      string
	labelFirst bool
}{
	{[]string{"tui.select.up", "tui.select.down"}, "move", false},
	{[]string{"tui.editor.cursorLeft", "tui.editor.cursorRight"}, "page", false},
	{[]string{"app.tree.foldOrUp", "app.tree.unfoldOrDown"}, "branch", false},
	{[]string{"app.message.copy"}, "copy", false},
	{[]string{"app.tree.editLabel"}, "label", false},
	{[]string{"app.tree.toggleLabelTimestamp"}, "label time", false},
	{[]string{"app.tree.filter.default", "app.tree.filter.noTools", "app.tree.filter.userOnly", "app.tree.filter.labeledOnly", "app.tree.filter.all"}, "filters", true},
	{[]string{"app.tree.filter.cycleForward", "app.tree.filter.cycleBackward"}, "cycle", true},
}

// InlineLines returns the picker drawn inline: at most maxLines lines, each at
// most cols cells wide. rows is the terminal height, which sizes /tree. It
// changes no picker state.
func (p *pickerOverlay) InlineLines(pal ThemePalette, cols, rows, maxLines int) []string {
	lines, _ := p.inlineLayout(pal, cols, rows, maxLines)
	return lines
}

// inlineLayout is InlineLines plus the number of list rows the frame was given.
func (p *pickerOverlay) inlineLayout(pal ThemePalette, cols, rows, maxLines int) ([]string, int) {
	if cols <= 0 || maxLines <= 0 {
		return nil, 0
	}
	lines, shown := p.inlineFit(pal, cols, rows, maxLines)
	lines = dropInlineKind(lines, inlineBlank, maxLines)
	lines = dropInlineKind(lines, inlineChrome, maxLines)
	lines = keepSelectedInline(lines, maxLines)
	out := make([]string, len(lines))
	for i, l := range lines {
		out[i] = truncateToWidth(l.text, cols)
	}
	return out, shown
}

// inlineFit builds the frame with as many rows as fit, taking one row away at a time. It also returns that row count.
func (p *pickerOverlay) inlineFit(pal ThemePalette, cols, rows, maxLines int) ([]inlineLine, int) {
	n := minInt(p.inlineRowLimit(rows), len(p.filtered))
	for {
		lines := p.inlineFrame(pal, cols, rows, n)
		if len(lines) <= maxLines || n <= 1 {
			return lines, n
		}
		n--
	}
}

// inlineRowLimit is the most rows each Core component shows at once.
func (p *pickerOverlay) inlineRowLimit(rows int) int {
	switch p.kind {
	case pickerScopedModels:
		return 8
	case pickerTree:
		return maxInt(5, rows/2)
	case pickerThinking:
		return len(p.filtered) // Core lists every level
	}
	return 10
}

// dropInlineKind removes lines of kind, first to last, until the frame fits.
func dropInlineKind(lines []inlineLine, kind inlineKind, maxLines int) []inlineLine {
	for i := 0; len(lines) > maxLines && i < len(lines); {
		if lines[i].kind != kind {
			i++
			continue
		}
		lines = append(lines[:i], lines[i+1:]...)
	}
	return lines
}

// keepSelectedInline is the last resort when even the shrunk frame is too tall: a window around the selected row.
func keepSelectedInline(lines []inlineLine, maxLines int) []inlineLine {
	if len(lines) <= maxLines {
		return lines
	}
	sel := 0
	for i, l := range lines {
		if l.selected {
			sel = i
			break
		}
	}
	start := maxInt(0, minInt(sel-maxLines/2, len(lines)-maxLines))
	return lines[start : start+maxLines]
}

func (p *pickerOverlay) inlineFrame(pal ThemePalette, cols, rows, n int) []inlineLine {
	switch p.kind {
	case pickerModel:
		return p.inlineModel(pal, cols, n)
	case pickerScopedModels:
		return p.inlineScoped(pal, cols, n)
	case pickerSettings:
		return p.inlineSettings(pal, cols, n)
	case pickerThinking:
		return p.inlineThinking(pal, cols, n)
	case pickerTheme:
		return p.inlineTheme(pal, cols, n)
	case pickerResume:
		return p.inlineResume(pal, cols, n)
	case pickerTree:
		return p.inlineTree(pal, cols, rows, n)
	case pickerFork:
		return p.inlineFork(pal, cols, n)
	case pickerHistory:
		return p.inlineHistory(pal, cols, n)
	}
	return nil
}

// inlineModel follows Core's model-selector: the "Only showing" hint, search, list, refresh status, and keys.
func (p *pickerOverlay) inlineModel(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineWarningLine(pal, "Only showing models from configured providers. Use /login to add providers."), inlineBlankLine(),
		inlineSearch(p.query), inlineBlankLine(),
	}
	if len(p.filtered) == 0 {
		out = append(out, inlineMutedLine(pal, "  No matching models"))
	} else {
		start, end := inlineWindow(len(p.filtered), p.cursor, n)
		for i := start; i < end; i++ {
			it := p.filtered[i]
			selected := i == p.cursor
			cursor := "  "
			if selected {
				cursor = inlineAccent(pal, "→ ")
			}
			isCurrent := strings.HasPrefix(it.title, "● ")
			mark := "  "
			if isCurrent {
				mark = inlineAccent(pal, "✓ ")
			}
			var line string
			if m := it.model; m != nil {
				displayName := m.Name
				if displayName == "" {
					displayName = m.ID
				}
				modelText := displayName
				if selected {
					modelText = inlineAccent(pal, displayName)
				}
				labelText := ""
				if m.Label != "" {
					labelText = inlineMuted(pal, " · "+m.Label)
				}
				rawID := ""
				if selected && m.ID != displayName {
					rawID = inlineDim(pal, " "+m.ID)
				}
				providerBadge := inlineMuted(pal, "["+m.Provider+"]")
				line = cursor + mark + modelText + labelText + rawID + " " + providerBadge
			} else {
				_, title, desc := modelRowStyle(it)
				text := formatPickerRow(cursor+mark, title, desc, cols)
				if selected {
					text = inlineAccent(pal, text)
				}
				line = text
			}
			out = append(out, inlineLine{text: line, selected: selected})
		}
		if start > 0 || end < len(p.filtered) {
			out = append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
		}
	}
	out = append(out, inlineBlankLine(), inlineSuccessLine(pal, "  Model catalogs refreshed."))
	keys := "  " + inlineKeyDisplay(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyDisplay(p.kb, "app.models.save") + " to set as default · " +
		inlineKeyDisplay(p.kb, "tui.select.cancel") + " to cancel"
	return append(out, inlineBlankLine(), inlineDimLine(pal, keys), inlineRule(pal.EditorBorderFg, cols))
}

// inlineScoped follows Core's scoped-models-selector: a title, the list, the selected model's name, refresh status, and the key footer.
func (p *pickerOverlay) inlineScoped(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineTitle(pal, "Model Configuration"),
		inlineHint(pal, "Session-only. "+inlineKeyDisplay(p.kb, "app.models.save")+" to save to settings."),
		inlineBlankLine(), inlineSearch(p.query), inlineBlankLine(),
	}
	if len(p.filtered) == 0 {
		out = append(out, inlineMutedLine(pal, "  No matching models"))
	} else {
		start, end := inlineWindow(len(p.filtered), p.cursor, n)
		for i := start; i < end; i++ {
			it := p.filtered[i]
			selected := i == p.cursor
			prefix := "  "
			if selected {
				prefix = inlineAccent(pal, "→ ")
			}
			enabled := strings.HasPrefix(it.title, "[x] ")
			status := "  "
			if enabled {
				status = inlineAccent(pal, "✓ ")
			}
			var line string
			if m := it.model; m != nil {
				idText := m.ID
				if selected {
					idText = inlineAccent(pal, idText)
				}
				nameText := ""
				if dn := distinctModelName(m.ID, m.Name); dn != "" {
					nameText = inlineMuted(pal, " ("+dn+")")
				}
				labelText := ""
				if m.Label != "" {
					labelText = inlineMuted(pal, " · "+m.Label)
				}
				providerBadge := inlineMuted(pal, " ["+m.Provider+"]")
				line = prefix + status + idText + nameText + labelText + providerBadge
			} else {
				_, title, _ := scopedRowStyle(it)
				if selected {
					title = inlineAccent(pal, title)
				}
				line = prefix + status + title + inlineMuted(pal, " [unavailable]")
			}
			out = append(out, inlineLine{text: line, selected: selected})
		}
		if start > 0 || end < len(p.filtered) {
			out = append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
		}
		name := "Model unavailable"
		if m := p.filtered[p.cursor].model; m != nil {
			name = "Model Name: " + m.Name
		}
		out = append(out, inlineBlankLine(), inlineHint(pal, "  "+name))
	}
	enabledCount := 0
	for _, it := range p.allItems {
		if strings.HasPrefix(it.title, "[x] ") {
			enabledCount++
		}
	}
	count := fmt.Sprintf("%d/%d enabled", enabledCount, len(p.allItems))
	if enabledCount == len(p.allItems) {
		count = "all enabled"
	}
	footer := "  " + strings.Join([]string{
		inlineKeyDisplay(p.kb, "tui.select.confirm") + " toggle",
		inlineKeyDisplay(p.kb, "app.models.enableAll") + " all",
		inlineKeyDisplay(p.kb, "app.models.clearAll") + " clear",
		inlineKeyDisplay(p.kb, "app.models.toggleProvider") + " provider",
		inlineKeyDisplay(p.kb, "app.models.reorderUp") + "/" + inlineKeyDisplay(p.kb, "app.models.reorderDown") + " reorder",
		inlineKeyDisplay(p.kb, "app.models.save") + " save",
		count,
	}, " · ")
	return append(out, inlineBlankLine(), inlineSuccessLine(pal, "  Model catalogs refreshed."), inlineDimLine(pal, footer), inlineRule(pal.EditorBorderFg, cols))
}

func inlineSuccessLine(pal ThemePalette, text string) inlineLine {
	c := pal.Tokens.Success
	if c == nil {
		c = pal.AccentFg
	}
	return inlineLine{text: lipgloss.NewStyle().Foreground(c).Render(text), kind: inlineChrome}
}

// distinctModelName mirrors Pi Core's getDistinctModelName (model-search.ts).
func distinctModelName(id, name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	split := func(v string) []string {
		return strings.FieldsFunc(strings.ToLower(v), func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsNumber(r)
		})
	}
	idWords := split(id)
	idSet := make(map[string]bool, len(idWords))
	for _, w := range idWords {
		idSet[w] = true
	}
	compact := strings.Join(idWords, "")
	for _, w := range split(name) {
		if !(idSet[w] || (len([]rune(w)) > 1 && strings.Contains(compact, w))) {
			return name
		}
	}
	return ""
}

// inlineSettings follows Core's SettingsList with search: search line, aligned label+value rows, count, selected description, and hint.
func (p *pickerOverlay) inlineSettings(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{inlineRule(pal.EditorBorderFg, cols), inlineSearch(p.query), inlineBlankLine()}
	if len(p.filtered) == 0 {
		out = append(out, inlineDimLine(pal, "  No matching settings"))
	} else {
		maxLabel := 0
		for _, it := range p.allItems {
			if it.searchOnly {
				continue
			}
			if w := lipgloss.Width(it.title); w > maxLabel {
				maxLabel = w
			}
		}
		if maxLabel > 36 {
			maxLabel = 36
		}
		start, end := inlineWindow(len(p.filtered), p.cursor, n)
		for i := start; i < end; i++ {
			it := p.filtered[i]
			selected := i == p.cursor
			prefix := "  "
			if selected {
				prefix = inlineAccent(pal, "→ ")
			}
			pad := maxInt(0, maxLabel-lipgloss.Width(it.title))
			label := it.title + strings.Repeat(" ", pad)
			if selected {
				label = inlineAccent(pal, label)
			}
			const sep = "  "
			valMax := maxInt(0, cols-(2+maxLabel+2)-2)
			val := truncateToWidth(it.desc, valMax)
			if selected {
				val = inlineAccent(pal, val)
			} else {
				val = inlineMuted(pal, val)
			}
			out = append(out, inlineLine{text: truncateToWidth(prefix+label+sep+val, cols), selected: selected})
		}
		if start > 0 || end < len(p.filtered) {
			out = append(out, inlineDimLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
		}
		if p.cursor >= 0 && p.cursor < len(p.filtered) && p.filtered[p.cursor].detail != "" {
			out = append(out, inlineBlankLine())
			for _, line := range wrapInlineText(p.filtered[p.cursor].detail, maxInt(1, cols-4)) {
				out = append(out, inlineDimLine(pal, "  "+line))
			}
		}
	}
	hint := "  Type to search · " + inlineKeyText(p.kb, "tui.select.confirm") + "/space to change · " +
		inlineKeyText(p.kb, "tui.select.cancel") + " to cancel"
	return append(out, inlineBlankLine(), inlineDimLine(pal, hint), inlineRule(pal.EditorBorderFg, cols))
}

// inlineThinking follows Core's thinking-selector: the title, the cycling hint, search, every level, and the keys.
func (p *pickerOverlay) inlineThinking(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineText("Thinking Level"), inlineBlankLine(),
		inlineText(inlineKeyDisplay(p.kb, "app.thinking.cycle") + " cycles thinking levels in-session"), inlineBlankLine(),
		inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "→ ", thinkingRowStyle, "  No matching commands")...)
	keys := "  " + inlineKeyDisplay(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyDisplay(p.kb, "app.thinking.save") + " to set as default · " +
		inlineKeyDisplay(p.kb, "tui.select.cancel") + " to cancel"
	return append(out, inlineBlankLine(), inlineHint(pal, keys), inlineRule(pal.EditorBorderFg, cols))
}

// inlineTheme follows the Theme submenu in Core's settings-selector: a title, a description, the list, and the keys.
// inlineTheme follows the Theme submenu in Core's settings-selector: a title, a description, the SelectList, and the keys.
// Type-to-filter has no Core line; the search line appears only while the query is not empty.
func (p *pickerOverlay) inlineTheme(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols),
		inlineTitle(pal, "Theme"), inlineBlankLine(),
		inlineHint(pal, "Select a theme, or choose automatic to follow terminal appearance."),
	}
	if p.query != "" {
		out = append(out, inlineBlankLine(), inlineSearch(p.query))
	}
	out = append(out, inlineBlankLine())
	out = append(out, p.inlineSelectList(pal, cols, n, 12, 32, themeRowStyle, "  No matching commands")...)
	keys := "  " + inlineKeyText(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyText(p.kb, "tui.select.cancel") + " to go back"
	return append(out, inlineBlankLine(), inlineDimLine(pal, keys), inlineRule(pal.EditorBorderFg, cols))
}

// inlineSelectList renders rows matching Core's SelectList primary-column layout.
func (p *pickerOverlay) inlineSelectList(pal ThemePalette, cols, n, minCol, maxCol int, style inlineRowStyle, empty string) []inlineLine {
	if len(p.filtered) == 0 {
		return []inlineLine{inlineMutedLine(pal, empty)}
	}
	widest := 0
	for _, it := range p.filtered {
		mark, title, _ := style(it)
		if w := lipgloss.Width(mark+title) + 2; w > widest {
			widest = w
		}
	}
	primaryCol := maxInt(minCol, minInt(widest, maxCol))
	start, end := inlineWindow(len(p.filtered), p.cursor, n)
	out := make([]inlineLine, 0, end-start+1)
	for i := start; i < end; i++ {
		selected := i == p.cursor
		prefix := "  "
		if selected {
			prefix = "→ "
		}
		mark, title, desc := style(p.filtered[i])
		primary := mark + title
		var line string
		if desc != "" && cols > 40 {
			effCol := maxInt(1, minInt(primaryCol, cols-6))
			maxPrimary := maxInt(1, effCol-2)
			truncPrimary := truncateToWidth(primary, maxPrimary)
			pw := lipgloss.Width(truncPrimary)
			spacing := strings.Repeat(" ", maxInt(1, effCol-pw))
			rem := cols - (2 + pw + len(spacing)) - 2
			if rem > 10 {
				truncDesc := truncateToWidth(desc, rem)
				if selected {
					line = inlineAccent(pal, prefix+truncPrimary+spacing+truncDesc)
				} else {
					line = prefix + truncPrimary + inlineMuted(pal, spacing+truncDesc)
				}
			}
		}
		if line == "" {
			truncPrimary := truncateToWidth(primary, maxInt(1, cols-4))
			if selected {
				line = inlineAccent(pal, prefix+truncPrimary)
			} else {
				line = prefix + truncPrimary
			}
		}
		out = append(out, inlineLine{text: line, selected: selected})
	}
	if start > 0 || end < len(p.filtered) {
		out = append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
	}
	return out
}

// wrapInlineText wraps plain text to maxWidth cells on word boundaries.
func wrapInlineText(text string, maxWidth int) []string {
	if maxWidth <= 0 || lipgloss.Width(text) <= maxWidth {
		return []string{text}
	}
	words := strings.Fields(text)
	if len(words) == 0 {
		return []string{""}
	}
	var lines []string
	cur := words[0]
	for _, w := range words[1:] {
		if lipgloss.Width(cur)+1+lipgloss.Width(w) <= maxWidth {
			cur += " " + w
		} else {
			lines = append(lines, cur)
			cur = w
		}
	}
	return append(lines, cur)
}

// inlineHistory follows the /thinking order without its cycling hint. Core has no /history picker.
func (p *pickerOverlay) inlineHistory(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineText("Prompt History"), inlineBlankLine(),
		inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "→ ", plainRowStyle, "  No matching prompts")...)
	keys := "  " + inlineKeyDisplay(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyDisplay(p.kb, "tui.select.cancel") + " to cancel"
	return append(out, inlineBlankLine(), inlineHint(pal, keys), inlineRule(pal.EditorBorderFg, cols))
}

// inlineResume follows Core's session-selector: the header, two key lines, the search line, the rows, and the rule.
// The rename prompt replaces the whole body.
func (p *pickerOverlay) inlineResume(pal ThemePalette, cols, n int) []inlineLine {
	if p.renaming {
		return p.inlineRename(pal, cols)
	}
	title := "Resume Session (Current Folder)"
	// Core draws the active scope in the accent color and the other one muted.
	scope := inlineAccent(pal, "◉ Current Folder") + inlineMuted(pal, " | ○ All")
	if p.resumeScope == resumeScopeAll {
		title = "Resume Session (All)"
		scope = inlineMuted(pal, "○ Current Folder | ") + inlineAccent(pal, "◉ All")
	}
	unreadableCount := 0
	for _, it := range p.allItems {
		if it.session != nil && it.session.Unreadable != "" {
			unreadableCount++
		}
	}
	if unreadableCount > 0 {
		scope += inlineWarning(pal, fmt.Sprintf(" · %d unreadable", unreadableCount))
	}
	nameValue := "All"
	if p.namedOnly {
		nameValue = "Named"
	}
	right := scope + "  " + inlineMuted(pal, "Name: ") + inlineAccent(pal, nameValue) +
		"  " + inlineMuted(pal, "Sort: ") + inlineAccent(pal, "Threaded")
	gap := maxInt(1, cols-lipgloss.Width(title)-lipgloss.Width(right))
	header := inlineBoldText(title) + strings.Repeat(" ", gap) + right

	hint1, hint2 := p.resumeKeyLines(pal)
	out := []inlineLine{
		inlineBlankLine(), inlineRule(pal.AccentFg, cols), inlineBlankLine(),
		{text: header, kind: inlineChrome}, hint1, hint2,
		inlineBlankLine(), inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineResumeRows(pal, cols, n)...)
	return append(out, inlineBlankLine(), inlineRule(pal.AccentFg, cols))
}

func (p *pickerOverlay) inlineResumeRows(pal ThemePalette, cols, n int) []inlineLine {
	if len(p.filtered) == 0 {
		return []inlineLine{inlineMutedLine(pal, p.resumeEmptyText())}
	}
	start, end := inlineWindow(len(p.filtered), p.cursor, n)
	out := make([]inlineLine, 0, end-start+1)
	for i := start; i < end; i++ {
		it := p.filtered[i]
		selected := i == p.cursor
		cursor := "  "
		if selected {
			cursor = inlineAccent(pal, "› ")
		}
		var line string
		if s := it.session; s != nil {
			isCurrent := p.activePath != "" && sameSessionPath(s.Path, p.activePath)
			isConfirming := p.confirmDelete != "" && sameSessionPath(s.Path, p.confirmDelete)
			msgText := s.Name
			if s.Unreadable != "" {
				if msgText == "" {
					msgText = s.ID
				}
				msgText = fmt.Sprintf("%s (unreadable: %s)", msgText, s.Unreadable)
			} else if msgText == "" {
				if s.FirstMessage != "" {
					msgText = s.FirstMessage
				} else {
					msgText = "(no messages)"
				}
			}
			msgText = strings.Join(strings.Fields(msgText), " ")
			rightPart := fmt.Sprintf("%d %s", s.MessageCount, formatCoreSessionDate(s.Modified))
			if p.resumeScope == resumeScopeAll && s.Cwd != "" {
				rightPart = shortenHomePath(s.Cwd) + " " + rightPart
			}
			maxMsg := cols - 2 - lipgloss.Width(rightPart) - 1
			if maxMsg < 1 {
				maxMsg = 1
			}
			msgText = truncateToWidth(msgText, maxMsg)
			msgStyle := lipgloss.NewStyle()
			switch {
			case isConfirming:
				msgStyle = msgStyle.Foreground(pal.ErrorFg)
			case isCurrent:
				msgStyle = msgStyle.Foreground(pal.AccentFg)
			case s.Unreadable != "":
				msgStyle = msgStyle.Foreground(pal.ErrorFg)
			case s.Name != "":
				msgStyle = msgStyle.Foreground(pal.WarningFg)
			}
			if selected {
				msgStyle = msgStyle.Bold(true)
			}
			styledMsg := msgStyle.Render(msgText)
			styledRight := inlineDim(pal, rightPart)
			if isConfirming {
				styledRight = lipgloss.NewStyle().Foreground(pal.ErrorFg).Render(rightPart)
			}
			gap := maxInt(1, cols-2-lipgloss.Width(msgText)-lipgloss.Width(rightPart))
			line = cursor + styledMsg + strings.Repeat(" ", gap) + styledRight
		} else {
			_, title, desc := resumeRowStyle(it)
			line = formatPickerRow(cursor, title, desc, cols)
			if selected {
				line = inlineAccent(pal, line)
			}
		}
		if selected {
			line = inlineSelectedBg(pal, line)
		}
		out = append(out, inlineLine{text: line, selected: selected})
	}
	if start > 0 || end < len(p.filtered) {
		out = append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
	}
	return out
}

// formatCoreSessionDate mirrors Pi Core's formatSessionDate (session-selector.ts).
func formatCoreSessionDate(t time.Time) string {
	if t.IsZero() {
		return "now"
	}
	diff := time.Since(t)
	mins := int(diff.Minutes())
	hours := int(diff.Hours())
	days := int(diff.Hours() / 24)
	switch {
	case mins < 1:
		return "now"
	case mins < 60:
		return fmt.Sprintf("%dm", mins)
	case hours < 24:
		return fmt.Sprintf("%dh", hours)
	case days < 7:
		return fmt.Sprintf("%dd", days)
	case days < 30:
		return fmt.Sprintf("%dw", days/7)
	case days < 365:
		return fmt.Sprintf("%dmo", days/30)
	default:
		return fmt.Sprintf("%dy", days/365)
	}
}

// resumeKeyLines are the two /resume key lines. A delete prompt or notice takes the first, as Core's status message does.
func (p *pickerOverlay) resumeKeyLines(pal ThemePalette) (inlineLine, inlineLine) {
	switch {
	case p.confirmDelete != "":
		prompt := "Delete session? " + inlineKeyText(p.kb, "tui.select.confirm") + " confirm · " +
			inlineKeyText(p.kb, "tui.select.cancel") + " cancel"
		return inlineLine{text: lipgloss.NewStyle().Foreground(pal.ErrorFg).Render(prompt), kind: inlineChrome}, inlineLine{kind: inlineChrome}
	case p.notice != "":
		return inlineLine{text: lipgloss.NewStyle().Foreground(pal.ErrorFg).Render(p.notice), kind: inlineChrome}, inlineLine{kind: inlineChrome}
	}
	// Core's keyHint: the key in the dim color, its description muted.
	first := inlineKeyHint(pal, inlineKeyText(p.kb, "tui.input.tab"), "scope") +
		inlineMuted(pal, " · re:<pattern> regex · \"phrase\" exact")
	second := strings.Join([]string{
		inlineKeyHint(pal, inlineKeyText(p.kb, "app.session.toggleSort"), "sort"),
		inlineKeyHint(pal, inlineKeyText(p.kb, "app.session.toggleNamedFilter"), "named"),
		inlineKeyHint(pal, inlineKeyText(p.kb, "app.session.delete"), "delete"),
		inlineKeyHint(pal, inlineKeyText(p.kb, "app.session.togglePath"), "path (off)"),
		inlineKeyHint(pal, inlineKeyText(p.kb, "app.session.rename"), "rename"),
	}, inlineMuted(pal, " · "))
	return inlineLine{text: first, kind: inlineChrome}, inlineLine{text: second, kind: inlineChrome}
}

// resumeEmptyText is the empty-list line Core's session list prints for the current filter and scope.
func (p *pickerOverlay) resumeEmptyText() string {
	toggle := inlineKeyText(p.kb, "app.session.toggleNamedFilter")
	tab := inlineKeyText(p.kb, "tui.input.tab")
	switch {
	case p.namedOnly && p.resumeScope == resumeScopeAll:
		return fmt.Sprintf("  No named sessions found. Press %s to show all.", toggle)
	case p.namedOnly:
		return fmt.Sprintf("  No named sessions in current folder. Press %s to show all, or %s to view all.", toggle, tab)
	case p.resumeScope == resumeScopeAll:
		return "  No sessions found"
	}
	return fmt.Sprintf("  No sessions in current folder. Press %s to view all.", tab)
}

// inlineRename is Core's rename panel, which replaces the /resume body.
func (p *pickerOverlay) inlineRename(pal ThemePalette, cols int) []inlineLine {
	return []inlineLine{
		inlineBlankLine(), inlineRule(pal.AccentFg, cols), inlineBlankLine(),
		inlineText(" " + inlineBoldText("Rename Session")), inlineBlankLine(),
		inlineSearch(p.renameInput), inlineBlankLine(),
		inlineHint(pal, " "+inlineKeyText(p.kb, "tui.input.submit")+" to save · "+inlineKeyText(p.kb, "tui.select.cancel")+" to cancel"),
		inlineBlankLine(), inlineRule(pal.AccentFg, cols),
	}
}

// inlineTree follows Core's tree-selector: the title, help lines, search line, and a rule. Then the list or the label input, then a rule.
func (p *pickerOverlay) inlineTree(pal ThemePalette, cols, rows, n int) []inlineLine {
	out := []inlineLine{
		inlineBlankLine(), inlineRule(pal.EditorBorderFg, cols),
		inlineText(" " + inlineBoldText("  Session Tree")),
	}
	if p.notice != "" {
		out = append(out, inlineHint(pal, "  "+p.notice))
	} else {
		for _, line := range p.inlineTreeHelp(cols) {
			out = append(out, inlineHint(pal, line))
		}
	}
	query := p.query
	out = append(out, inlineLine{text: inlineMuted(pal, "  Type to search:") + " " + inlineAccent(pal, query) + inlineCursor()}, inlineRule(pal.EditorBorderFg, cols), inlineBlankLine())
	if p.labelEditing {
		out = append(out,
			inlineSearchLine("  Label (empty to remove):"),
			inlineSearchLine("  > "+p.labelInput+inlineCursor()),
			inlineHint(pal, "  "+inlineKeyText(p.kb, "tui.select.confirm")+" save  "+inlineKeyText(p.kb, "tui.select.cancel")+" cancel"),
		)
	} else {
		out = append(out, p.inlineTreeRows(pal, cols, n)...)
	}
	return append(out, inlineBlankLine(), inlineRule(pal.EditorBorderFg, cols))
}

// inlineTreeRows draws the /tree window. Core always shows the count line, with the filter labels.
func (p *pickerOverlay) inlineTreeRows(pal ThemePalette, cols, n int) []inlineLine {
	if len(p.filtered) == 0 {
		return []inlineLine{inlineMutedLine(pal, "  No entries found"), inlineMutedLine(pal, "  (0/0)"+p.inlineTreeLabels())}
	}
	start, end := inlineWindow(len(p.filtered), p.cursor, n)
	pan := p.treeHorizontalScroll(start, end, cols)
	allRows := flattenSessionTree(p.tree)
	rows := make(map[string]treeRow, len(allRows))
	for _, r := range allRows {
		rows[r.key] = r
	}
	visRows := make([]treeRow, 0, len(p.filtered))
	for _, it := range p.filtered {
		key := strings.TrimPrefix(it.id, treeItemID(""))
		if r, ok := rows[key]; ok {
			visRows = append(visRows, r)
		}
	}
	visuals := buildInlineTreeVisuals(visRows)
	onPath := treePathKeys(p.tree)
	out := make([]inlineLine, 0, end-start+1)
	for i := start; i < end; i++ {
		it := p.filtered[i]
		selected := i == p.cursor
		cursor := "  "
		if selected {
			cursor = inlineAccent(pal, "› ")
		}
		key := strings.TrimPrefix(it.id, treeItemID(""))
		var body string
		if r, ok := rows[key]; ok {
			v := visuals[key]
			body = inlineTreeRowBody(pal, r, v, onPath[key], p.tree != nil && p.tree.showLabelTimes, selected)
		} else {
			body = it.title
			if selected {
				body = inlineBoldText(body)
			}
		}
		var text string
		if pan > 0 {
			text = cursor + ansi.Cut(body, pan, pan+maxInt(0, cols-2))
		} else {
			text = cursor + body
		}
		text = truncateToWidth(text, cols)
		if selected {
			text = inlineSelectedBg(pal, text)
		}
		out = append(out, inlineLine{text: text, selected: selected})
	}
	return append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)%s", p.cursor+1, len(p.filtered), p.inlineTreeLabels())))
}

// inlineTreeLabels is the filter mode and label-time state Core prints after the count.
func (p *pickerOverlay) inlineTreeLabels() string {
	if p.tree == nil {
		return ""
	}
	labels := ""
	switch p.tree.mode {
	case treeFilterNoTools:
		labels = " [no-tools]"
	case treeFilterUserOnly:
		labels = " [user]"
	case treeFilterLabeledOnly:
		labels = " [labeled]"
	case treeFilterAll:
		labels = " [all]"
	}
	if p.tree.showLabelTimes {
		labels += " [+label time]"
	}
	return labels
}

// inlineTreeHelp packs Core's tree help items into lines of cols width, as Core's TreeHelp does.
func (p *pickerOverlay) inlineTreeHelp(cols int) []string {
	const indent, sep = "  ", " · "
	items := make([]string, 0, len(inlineTreeHelp))
	for _, h := range inlineTreeHelp {
		var keys []string
		for _, action := range h.actions {
			if specs := inlineSpecs(p.kb, action); len(specs) > 0 {
				keys = append(keys, specs[0])
			}
		}
		text := arrowWords.ReplaceAllStringFunc(inlineCompactKeys(keys), func(w string) string { return arrowGlyphs[w] })
		switch {
		case text == "":
			items = append(items, h.label)
		case h.labelFirst:
			items = append(items, h.label+" "+text)
		default:
			items = append(items, text+" "+h.label)
		}
	}
	var lines []string
	current := ""
	for _, item := range items {
		candidate := indent + item
		if current != "" {
			candidate = current + sep + item
		}
		if current == "" || lipgloss.Width(candidate) <= cols {
			current = candidate
			continue
		}
		lines = append(lines, current)
		current = indent + item
		if lipgloss.Width(current) > cols {
			current = item
		}
	}
	if current != "" {
		lines = append(lines, current)
	}
	return lines
}

// inlineFork follows Core's user-message-selector: a title above the first rule, then three lines per message.
// Type-to-filter has no Core line; the search line appears only while the query is not empty.
func (p *pickerOverlay) inlineFork(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineBlankLine(), inlineText(" " + inlineBoldText("Fork from Message")),
		inlineHint(pal, " Select a user message to copy the active path up to that point into a new session"),
		inlineBlankLine(), inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
	}
	if p.query != "" {
		out = append(out, inlineSearch(p.query), inlineBlankLine())
	}
	if len(p.filtered) == 0 {
		out = append(out, inlineMutedLine(pal, "  No user messages found"))
	}
	start, end := inlineWindow(len(p.filtered), p.cursor, n)
	for i := start; i < end; i++ {
		selected := i == p.cursor
		cursor := "  "
		msg := truncateToWidth(p.filtered[i].title, maxInt(0, cols-2))
		if selected {
			cursor = inlineAccent(pal, "› ")
			msg = inlineBoldText(msg)
		}
		out = append(out, inlineLine{text: cursor + msg, selected: selected})
		out = append(out, inlineMutedLine(pal, fmt.Sprintf("  Message %d of %d", i+1, len(p.filtered))), inlineBlankLine())
	}
	if start > 0 || end < len(p.filtered) {
		out = append(out, inlineMutedLine(pal, fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))))
	}
	return append(out, inlineBlankLine(), inlineRule(pal.EditorBorderFg, cols))
}

// inlineRowsOrEmpty draws the list window, or the empty-list line when there are no rows.
func (p *pickerOverlay) inlineRowsOrEmpty(pal ThemePalette, cols, n int, cursor string, style inlineRowStyle, empty string) []inlineLine {
	return p.inlineRowList(pal, cols, n, cursor, style, empty, false)
}

// inlineRowList is inlineRowsOrEmpty; countDim draws the "(n/m)" line in Core's dim color, as the settings list does.
func (p *pickerOverlay) inlineRowList(pal ThemePalette, cols, n int, cursor string, style inlineRowStyle, empty string, countDim bool) []inlineLine {
	if len(p.filtered) == 0 {
		return []inlineLine{inlineMutedLine(pal, empty)}
	}
	start, end := inlineWindow(len(p.filtered), p.cursor, n)
	out := make([]inlineLine, 0, end-start+1)
	for i := start; i < end; i++ {
		selected := i == p.cursor
		prefix := "  "
		if selected {
			prefix = cursor
		}
		mark, title, desc := style(p.filtered[i])
		text := formatPickerRow(prefix+mark, title, desc, cols)
		if !selected {
			// Core draws the enabled and current marks in the accent color.
			text = strings.Replace(text, "✓", inlineAccent(pal, "✓"), 1)
		}
		out = append(out, inlineRowLine(pal, text, selected))
	}
	if start > 0 || end < len(p.filtered) {
		count := fmt.Sprintf("  (%d/%d)", p.cursor+1, len(p.filtered))
		if countDim {
			out = append(out, inlineDimLine(pal, count))
		} else {
			out = append(out, inlineMutedLine(pal, count))
		}
	}
	return out
}

// inlineWindow is Core's visible range: n rows centered on the cursor and clamped to the list.
func inlineWindow(count, cursor, n int) (int, int) {
	n = minInt(n, count)
	if n <= 0 {
		return 0, 0
	}
	start := maxInt(0, minInt(cursor-n/2, count-n))
	return start, start + n
}

func modelRowStyle(it pickerItem) (string, string, string) {
	if rest, ok := strings.CutPrefix(it.title, "● "); ok {
		return "✓ ", rest, it.desc
	}
	return "  ", it.title, it.desc
}

func scopedRowStyle(it pickerItem) (string, string, string) {
	for _, box := range []string{"[x] ", "[ ] "} {
		if rest, ok := strings.CutPrefix(it.title, box); ok {
			if box == "[x] " {
				return "✓ ", rest, it.desc
			}
			return "  ", rest, it.desc
		}
	}
	return "  ", it.title, it.desc
}

func settingsRowStyle(it pickerItem) (string, string, string) {
	return "", it.title, it.desc
}

func themeRowStyle(it pickerItem) (string, string, string) {
	if desc, ok := strings.CutSuffix(it.desc, " · current"); ok {
		return "✓ ", it.title, desc
	}
	return "  ", it.title, it.desc
}

func thinkingRowStyle(it pickerItem) (string, string, string) {
	if it.desc == "current" {
		return "✓ ", it.title, ""
	}
	return "  ", it.title, it.desc
}

func resumeRowStyle(it pickerItem) (string, string, string) {
	return "", it.title, it.desc
}

func plainRowStyle(it pickerItem) (string, string, string) {
	return "", it.title, it.desc
}

type inlineTreeGutter struct {
	position int
	show     bool
}

type inlineTreeVisual struct {
	prefix     string
	foldMarker string
}

// buildInlineTreeVisuals mirrors Pi Core's TreeList.recalculateVisualStructure:
// single-child chains stay flat, connectors appear only when a parent has >1
// visible children, and fold markers sit in the connector (or before roots).
func buildInlineTreeVisuals(rows []treeRow) map[string]inlineTreeVisual {
	out := make(map[string]inlineTreeVisual, len(rows))
	if len(rows) == 0 {
		return out
	}
	byKey := make(map[string]treeRow, len(rows))
	children := make(map[string][]string)
	for _, r := range rows {
		byKey[r.key] = r
		parent := r.parent
		if _, ok := byKey[parent]; !ok {
			parent = ""
		}
		children[parent] = append(children[parent], r.key)
	}
	// Second pass in case a child appeared before its parent (shouldn't happen in DFS, safe anyway).
	for k := range children {
		delete(children, k)
	}
	for _, r := range rows {
		parent := r.parent
		if _, ok := byKey[parent]; !ok {
			parent = ""
		}
		children[parent] = append(children[parent], r.key)
	}
	roots := children[""]
	multipleRoots := len(roots) > 1
	isFoldable := func(key string) bool {
		kids := children[key]
		if len(kids) == 0 {
			return false
		}
		r := byKey[key]
		parent := r.parent
		if _, ok := byKey[parent]; !ok {
			return true
		}
		return len(children[parent]) > 1
	}

	type frame struct {
		key                string
		indent             int
		justBranched       bool
		showConnector      bool
		isLast             bool
		gutters            []inlineTreeGutter
		isVirtualRootChild bool
	}
	var stack []frame
	for i := len(roots) - 1; i >= 0; i-- {
		stack = append(stack, frame{
			key:                roots[i],
			indent:             boolInt(multipleRoots),
			justBranched:       multipleRoots,
			showConnector:      multipleRoots,
			isLast:             i == len(roots)-1,
			isVirtualRootChild: multipleRoots,
		})
	}
	for len(stack) > 0 {
		f := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		r := byKey[f.key]
		displayIndent := f.indent
		if multipleRoots {
			displayIndent = maxInt(0, f.indent-1)
		}
		showsConnector := f.showConnector && !f.isVirtualRootChild
		connectorPos := -1
		if showsConnector {
			connectorPos = displayIndent - 1
		}
		totalChars := displayIndent * 3
		var sb strings.Builder
		for pos := 0; pos < totalChars; pos++ {
			level := pos / 3
			inLevel := pos % 3
			var g *inlineTreeGutter
			for gi := range f.gutters {
				if f.gutters[gi].position == level {
					g = &f.gutters[gi]
					break
				}
			}
			switch {
			case g != nil:
				if inLevel == 0 && g.show {
					sb.WriteString("│")
				} else {
					sb.WriteByte(' ')
				}
			case showsConnector && level == connectorPos:
				switch inLevel {
				case 0:
					if f.isLast {
						sb.WriteString("└")
					} else {
						sb.WriteString("├")
					}
				case 1:
					switch {
					case r.folded:
						sb.WriteString("⊞")
					case isFoldable(f.key):
						sb.WriteString("⊟")
					default:
						sb.WriteString("─")
					}
				default:
					sb.WriteByte(' ')
				}
			default:
				sb.WriteByte(' ')
			}
		}
		foldMarker := ""
		if r.folded && !showsConnector {
			foldMarker = "⊞ "
		}
		out[f.key] = inlineTreeVisual{prefix: sb.String(), foldMarker: foldMarker}

		kids := children[f.key]
		multiKids := len(kids) > 1
		childIndent := f.indent
		if multiKids || (f.justBranched && f.indent > 0) {
			childIndent = f.indent + 1
		}
		childGutters := f.gutters
		if showsConnector {
			cg := make([]inlineTreeGutter, len(f.gutters)+1)
			copy(cg, f.gutters)
			cg[len(f.gutters)] = inlineTreeGutter{position: maxInt(0, displayIndent-1), show: !f.isLast}
			childGutters = cg
		}
		for i := len(kids) - 1; i >= 0; i-- {
			stack = append(stack, frame{
				key:           kids[i],
				indent:        childIndent,
				justBranched:  multiKids,
				showConnector: multiKids,
				isLast:        i == len(kids)-1,
				gutters:       childGutters,
			})
		}
	}
	return out
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// inlineTreeRowBody renders a /tree row body matching Pi Core's TreeList.render
// and getEntryDisplayText: dimmed prefix, optional fold marker, accent "• " on
// active path, warning label, muted label timestamp, and colored role + content
// (bolded when selected).
func inlineTreeRowBody(pal ThemePalette, r treeRow, v inlineTreeVisual, onPath, showLabelTimes, selected bool) string {
	var sb strings.Builder
	if v.prefix != "" {
		sb.WriteString(inlineDim(pal, v.prefix))
	}
	if v.foldMarker != "" {
		sb.WriteString(inlineAccent(pal, v.foldMarker))
	}
	if onPath {
		sb.WriteString(inlineAccent(pal, "• "))
	}
	if r.label != "" {
		sb.WriteString(inlineWarning(pal, "["+r.label+"] "))
		if showLabelTimes && r.labelTS != "" {
			sb.WriteString(inlineMuted(pal, r.labelTS+" "))
		}
	}
	sb.WriteString(inlineTreeEntryDisplay(pal, r.entry, r.text, selected))
	return sb.String()
}

func inlineTreeEntryDisplay(pal ThemePalette, e rpc.SessionTreeEntry, fallback string, selected bool) string {
	style := func(c color.Color, text string) string {
		st := lipgloss.NewStyle()
		if c != nil {
			st = st.Foreground(c)
		}
		if selected {
			st = st.Bold(true)
		}
		return st.Render(text)
	}
	normalize := func(s string) string {
		s = strings.NewReplacer("\n", " ", "\r", " ", "\t", " ").Replace(s)
		s = strings.TrimSpace(s)
		if runes := []rune(s); len(runes) > 200 {
			s = string(runes[:200])
		}
		return s
	}
	if e.Type == "message" && e.Message != nil {
		switch e.Message.Role {
		case "user":
			return style(pal.AccentFg, "user: ") + style(nil, normalize(e.Message.Text()))
		case "assistant":
			succ := pal.Tokens.Success
			if succ == nil {
				succ = pal.AccentFg
			}
			txt := normalize(e.Message.Text())
			if txt != "" {
				return style(succ, "assistant: ") + style(nil, txt)
			}
			return style(succ, "assistant: ") + style(pal.MutedFg, "(no content)")
		case "toolResult":
			return style(pal.MutedFg, "[tool]")
		case "bashExecution":
			return style(footerDimFg(pal), "[bash]: "+normalize(e.Message.Text()))
		default:
			return style(footerDimFg(pal), "["+e.Message.Role+"]")
		}
	}
	if e.Type != "" {
		return style(footerDimFg(pal), "["+e.Type+"]")
	}
	return style(nil, fallback)
}

func inlineWarning(pal ThemePalette, text string) string {
	return lipgloss.NewStyle().Foreground(pal.WarningFg).Render(text)
}

// inlineSelectedBg applies Core's selectedBg background across text while
// preserving inner foreground SGRs and bold attributes.
func inlineSelectedBg(pal ThemePalette, text string) string {
	bg := pal.Tokens.SelectedBg
	if bg == nil {
		bg = pal.SelectionBg
	}
	sgr, ok := theme.BgSGR(bg)
	if !ok {
		return text
	}
	patched := strings.ReplaceAll(text, "\x1b[0m", "\x1b[0m"+sgr)
	patched = strings.ReplaceAll(patched, "\x1b[m", "\x1b[m"+sgr)
	return sgr + patched + "\x1b[49m"
}

// inlineTreeTitle rebuilds a /tree title the way Core's tree-selector lays it out: the connector (or a
// root's fold glyph), then Core's "• " for an entry on the path to the leaf, then the text. Native's title
// starts with a two-cell marker slot, which Core does not have, so it is dropped here.
func inlineTreeTitle(title string, r treeRow, onPath bool) string {
	rest, ok := strings.CutPrefix(title, "● ")
	if !ok {
		rest = strings.TrimPrefix(title, "  ")
	}
	width := 2*r.depth + 1
	if r.depth == 0 {
		width = 2
	}
	gutter := ansi.Cut(rest, 0, width)
	if r.depth == 0 && !r.folded {
		gutter = "" // Core draws a root's fold glyph only when it is folded
	}
	marker := ""
	if onPath {
		marker = "• "
	}
	return gutter + marker + ansi.Cut(rest, width, lipgloss.Width(rest))
}

// treeRowsByKey indexes the visible /tree rows by their key.
func treeRowsByKey(st *sessionTreeState) map[string]treeRow {
	out := map[string]treeRow{}
	if st == nil {
		return out
	}
	for _, r := range flattenSessionTree(st) {
		out[r.key] = r
	}
	return out
}

// treePathKeys returns the keys of the entries from the root to the leaf, hidden or not, as Core's activePathIds does.
func treePathKeys(st *sessionTreeState) map[string]bool {
	path := map[string]bool{}
	if st == nil || st.leafID == "" {
		return path
	}
	var walk func(nodes []rpc.SessionTreeNode, prefix string) bool
	walk = func(nodes []rpc.SessionTreeNode, prefix string) bool {
		for i := range nodes {
			key := strconv.Itoa(i)
			if prefix != "" {
				key = prefix + "." + key
			}
			if nodes[i].Entry.ID == st.leafID || walk(nodes[i].Children, key) {
				path[key] = true
				return true
			}
		}
		return false
	}
	walk(st.nodes, "")
	return path
}

// inlineSpecs returns the keys bound to action: the user's table, else Core's default for a tui.* action.
func inlineSpecs(kb *keybindingTable, action string) []string {
	if kb == nil {
		kb = kbFallbackTable
	}
	if _, ok := kb.keys[action]; ok {
		return kb.spelled[action]
	}
	if fallback := coreKeyDefaults[action]; fallback != "" {
		return strings.Split(fallback, "/")
	}
	return nil
}

// inlineKeyText is Core's keyText: the keys bound to action, lowercase, joined by "/".
func inlineKeyText(kb *keybindingTable, action string) string {
	specs := inlineSpecs(kb, action)
	out := make([]string, len(specs))
	for i, s := range specs {
		out[i] = coreKeySpelling(s)
	}
	return strings.Join(out, "/")
}

// inlineKeyDisplay is Core's keyDisplayText: keyText with each word capitalized, as in "Ctrl+S".
func inlineKeyDisplay(kb *keybindingTable, action string) string {
	specs := inlineSpecs(kb, action)
	out := make([]string, len(specs))
	for i, s := range specs {
		words := strings.Split(coreKeySpelling(s), "+")
		for j, w := range words {
			if w != "" {
				words[j] = strings.ToUpper(w[:1]) + w[1:]
			}
		}
		out[i] = strings.Join(words, "+")
	}
	return strings.Join(out, "/")
}

// coreKeySpelling turns the native spelling of a key into Core's: "esc" is "escape".
func coreKeySpelling(spec string) string {
	words := strings.Split(spec, "+")
	for i, w := range words {
		if w == "esc" {
			words[i] = "escape"
		}
	}
	return strings.Join(words, "+")
}

// inlineCompactKeys is Core's compactRawKeys: keys that share a modifier prefix print as prefix+a/b.
func inlineCompactKeys(keys []string) string {
	if len(keys) == 1 {
		return keys[0]
	}
	prefixOf := func(k string) string {
		if i := strings.LastIndex(k, "+"); i >= 0 {
			return k[:i+1]
		}
		return ""
	}
	prefix := prefixOf(keys[0])
	shared := prefix != ""
	suffixes := make([]string, len(keys))
	for i, k := range keys {
		if prefixOf(k) != prefix {
			shared = false
		}
		suffixes[i] = k[len(prefixOf(k)):]
	}
	if shared {
		return prefix + strings.Join(suffixes, "/")
	}
	return strings.Join(keys, "/")
}

func inlineRule(c color.Color, cols int) inlineLine {
	return inlineLine{text: lipgloss.NewStyle().Foreground(c).Render(strings.Repeat("─", cols))}
}

func inlineBlankLine() inlineLine {
	return inlineLine{kind: inlineBlank}
}

// inlineText is a plain line that shrinks with the chrome.
func inlineText(text string) inlineLine {
	return inlineLine{text: text, kind: inlineChrome}
}

// inlineTitle is a bold accent title line.
func inlineTitle(pal ThemePalette, text string) inlineLine {
	return inlineLine{text: lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true).Render(text), kind: inlineChrome}
}

// inlineHint is a muted hint line.
func inlineHint(pal ThemePalette, text string) inlineLine {
	return inlineLine{text: inlineMuted(pal, text), kind: inlineChrome}
}

// inlineDimLine is a hint line in Core's dim color, the token Core's key and hint lines use.
func inlineDimLine(pal ThemePalette, text string) inlineLine {
	return inlineLine{text: inlineDim(pal, text), kind: inlineChrome}
}

// inlineWarningLine is a hint line in the theme's warning color, as Core's model hint is.
func inlineWarningLine(pal ThemePalette, text string) inlineLine {
	return inlineLine{text: lipgloss.NewStyle().Foreground(pal.WarningFg).Render(text), kind: inlineChrome}
}

// inlineKeyHint is Core's keyHint: the key in the dim color and its description muted.
func inlineKeyHint(pal ThemePalette, key, desc string) string {
	return inlineDim(pal, key) + inlineMuted(pal, " "+desc)
}

// inlineDim renders text in Core's dim token, falling back to muted when the theme sets none.
func inlineDim(pal ThemePalette, text string) string {
	return lipgloss.NewStyle().Foreground(footerDimFg(pal)).Render(text)
}

// inlineAccent renders text in the accent color.
func inlineAccent(pal ThemePalette, text string) string {
	return lipgloss.NewStyle().Foreground(pal.AccentFg).Render(text)
}

// inlineMutedLine is a muted line that stays until the end, such as a count or an empty-list message.
func inlineMutedLine(pal ThemePalette, text string) inlineLine {
	return inlineLine{text: inlineMuted(pal, text)}
}

func inlineMuted(pal ThemePalette, text string) string {
	return lipgloss.NewStyle().Foreground(pal.MutedFg).Render(text)
}

func inlineBoldText(text string) string {
	return lipgloss.NewStyle().Bold(true).Render(text)
}

// inlineCursor is the cursor after a typed query. Core draws it in reverse video, so the text of the line
// ends at the query; a literal block character would add a glyph Core's screen does not have.
func inlineCursor() string {
	return lipgloss.NewStyle().Reverse(true).Render(" ")
}

// inlineSearch is the search line: "> " and the query, with the cursor after it.
func inlineSearch(query string) inlineLine {
	return inlineLine{text: "> " + query + inlineCursor()}
}

// inlineSearchLine is a line that stays until the end, such as the /tree search or label prompt.
func inlineSearchLine(text string) inlineLine {
	return inlineLine{text: text}
}

// inlineRowLine is a list row; the selected row takes the accent color.
func inlineRowLine(pal ThemePalette, text string, selected bool) inlineLine {
	if selected {
		text = lipgloss.NewStyle().Foreground(pal.AccentFg).Render(text)
	}
	return inlineLine{text: text, selected: selected}
}
