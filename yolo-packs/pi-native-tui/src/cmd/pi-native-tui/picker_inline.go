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

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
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

// inlineModel follows Core's model-selector: the "Only showing" hint, search, list, and keys.
func (p *pickerOverlay) inlineModel(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineWarningLine(pal, "Only showing models from configured providers. Use /login to add providers."), inlineBlankLine(),
		inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "→ ", modelRowStyle, "  No matching models")...)
	keys := "  " + inlineKeyDisplay(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyDisplay(p.kb, "app.models.save") + " to set as default · " +
		inlineKeyDisplay(p.kb, "tui.select.cancel") + " to cancel"
	return append(out, inlineBlankLine(), inlineDimLine(pal, keys), inlineRule(pal.EditorBorderFg, cols))
}

// inlineScoped follows Core's scoped-models-selector: a title, the list, the selected model's name, and the key footer.
func (p *pickerOverlay) inlineScoped(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{
		inlineRule(pal.EditorBorderFg, cols), inlineBlankLine(),
		inlineTitle(pal, "Model Configuration"),
		inlineHint(pal, "Session-only. "+inlineKeyDisplay(p.kb, "app.models.save")+" to save to settings."),
		inlineBlankLine(), inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "→ ", scopedRowStyle, "  No matching models")...)
	if len(p.filtered) > 0 {
		name := "Model unavailable"
		if m := p.filtered[p.cursor].model; m != nil {
			name = "Model Name: " + m.Name
		}
		out = append(out, inlineBlankLine(), inlineHint(pal, "  "+name))
	}
	enabled := 0
	for _, it := range p.allItems {
		if strings.HasPrefix(it.title, "[x] ") {
			enabled++
		}
	}
	count := fmt.Sprintf("%d/%d enabled", enabled, len(p.allItems))
	if enabled == len(p.allItems) {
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
	return append(out, inlineBlankLine(), inlineDimLine(pal, footer), inlineRule(pal.EditorBorderFg, cols))
}

// inlineSettings follows Core's SettingsList with search: the search line first, then the rows and the hint.
func (p *pickerOverlay) inlineSettings(pal ThemePalette, cols, n int) []inlineLine {
	out := []inlineLine{inlineRule(pal.EditorBorderFg, cols), inlineSearch(p.query), inlineBlankLine()}
	out = append(out, p.inlineRowList(pal, cols, n, "→ ", settingsRowStyle, "  No matching settings", true)...)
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
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "→ ", themeRowStyle, "  No matching commands")...)
	keys := "  " + inlineKeyText(p.kb, "tui.select.confirm") + " to select · " +
		inlineKeyText(p.kb, "tui.select.cancel") + " to go back"
	return append(out, inlineBlankLine(), inlineDimLine(pal, keys), inlineRule(pal.EditorBorderFg, cols))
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
	nameValue := "All"
	if p.namedOnly {
		nameValue = "Named"
	}
	// Native lists sessions newest-first, which is Core's "Recent" order.
	right := scope + "  " + inlineMuted(pal, "Name: ") + inlineAccent(pal, nameValue) +
		"  " + inlineMuted(pal, "Sort: ") + inlineAccent(pal, "Recent")
	gap := maxInt(1, cols-lipgloss.Width(title)-lipgloss.Width(right))
	header := inlineBoldText(title) + strings.Repeat(" ", gap) + right

	hint1, hint2 := p.resumeKeyLines(pal)
	out := []inlineLine{
		inlineBlankLine(), inlineRule(pal.AccentFg, cols), inlineBlankLine(),
		{text: header, kind: inlineChrome}, hint1, hint2,
		inlineBlankLine(), inlineSearch(p.query), inlineBlankLine(),
	}
	out = append(out, p.inlineRowsOrEmpty(pal, cols, n, "› ", resumeRowStyle, p.resumeEmptyText())...)
	return append(out, inlineBlankLine(), inlineRule(pal.AccentFg, cols))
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
		inlineText("   " + inlineBoldText("Session Tree")),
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
	rows := treeRowsByKey(p.tree)
	onPath := treePathKeys(p.tree)
	out := make([]inlineLine, 0, end-start+1)
	for i := start; i < end; i++ {
		it := p.filtered[i]
		selected := i == p.cursor
		cursor := "  "
		if selected {
			cursor = "› "
		}
		key := strings.TrimPrefix(it.id, treeItemID(""))
		if r, ok := rows[key]; ok {
			it.title = inlineTreeTitle(it.title, r, onPath[key])
		}
		text := formatPickerRow(cursor, it.title, it.desc, cols)
		if pan > 0 {
			text = cursor + ansi.Cut(treeRowBody(it), pan, pan+maxInt(0, cols-2))
		}
		out = append(out, inlineRowLine(pal, text, selected))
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
		if selected {
			cursor = "› "
		}
		out = append(out, inlineRowLine(pal, cursor+p.filtered[i].title, selected))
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
