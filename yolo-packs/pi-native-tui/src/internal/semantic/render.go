// Package semantic renders the v1 SemanticNode primitives (metricsBar, tree,
// list, picker, table, diff, panel, actions, text, log, form, input) using a
// calm 24-bit Lip Gloss v2 palette and records hit targets for semantic_action
// events. Plain-text layout mirrors the classic Pi reference renderer
// (forks/pi/packages/coding-agent/.../semantic-surface.ts) cell for cell; only
// colour may differ.
package semantic

import (
	"image/color"
	"regexp"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// Options configures semantic node rendering and interactive state.
type Options struct {
	Width      int
	IsDark     bool
	Expanded   map[string]bool
	SelectedID string
	FocusedID  string
	Filter     string
	// InputValues overrides a field's Value by field ID (unsaved edits).
	InputValues map[string]string
	// Tokens overrides built-in colors with the active Pi theme. Nil tokens keep them.
	Tokens theme.Tokens
	// LogOffset is a manual log scroll offset (clamped to [0, maxStart]).
	LogOffset *int
}

// HitTarget maps a rendered line and column span to a semantic action.
type HitTarget struct {
	Line     int
	XStart   int
	XEnd     int
	ActionID string
	TargetID string
}

// RenderedSurface holds rendered terminal lines and interactive hit targets.
type RenderedSurface struct {
	Lines   []string
	Targets []HitTarget
}

type palette struct {
	Text      color.Color
	Muted     color.Color
	Dim       color.Color
	Accent    color.Color
	Success   color.Color
	Warning   color.Color
	Error     color.Color
	Border    color.Color
	SurfaceBg color.Color
	SelectBg  color.Color
	DiffAddFg color.Color
	DiffAddBg color.Color
	DiffDelFg color.Color
	DiffDelBg color.Color
}

// defaultWideThresholdCols is the metricsBar single-row threshold
// (docs/reference/status-bar.md); the reference renderer uses the same value.
const defaultWideThresholdCols = 140

// metricSeparator joins metrics and action chips; matches the reference "  ".
const metricSeparator = "  "

var newlineRun = regexp.MustCompile(`[\r\n]+`)

func getPalette(isDark bool) palette {
	if isDark {
		return palette{
			Text:      lipgloss.Color("#E2E8F0"),
			Muted:     lipgloss.Color("#8B949E"),
			Dim:       lipgloss.Color("#475569"),
			Accent:    lipgloss.Color("#58A6FF"),
			Success:   lipgloss.Color("#86EFAC"),
			Warning:   lipgloss.Color("#FBBF24"),
			Error:     lipgloss.Color("#FCA5A5"),
			Border:    lipgloss.Color("#30363D"),
			SurfaceBg: lipgloss.Color("#161B22"),
			SelectBg:  lipgloss.Color("#264F78"),
			DiffAddFg: lipgloss.Color("#A7F3D0"),
			DiffAddBg: lipgloss.Color("#12261E"),
			DiffDelFg: lipgloss.Color("#FCA5A5"),
			DiffDelBg: lipgloss.Color("#2A1519"),
		}
	}
	return palette{
		Text:      lipgloss.Color("#1F2328"),
		Muted:     lipgloss.Color("#57606A"),
		Dim:       lipgloss.Color("#6E7781"),
		Accent:    lipgloss.Color("#0969DA"),
		Success:   lipgloss.Color("#1A7F37"),
		Warning:   lipgloss.Color("#9A6700"),
		Error:     lipgloss.Color("#CF222E"),
		Border:    lipgloss.Color("#D0D7DE"),
		SurfaceBg: lipgloss.Color("#F6F8FA"),
		SelectBg:  lipgloss.Color("#B6E3FF"),
		DiffAddFg: lipgloss.Color("#116329"),
		DiffAddBg: lipgloss.Color("#DAFBE1"),
		DiffDelFg: lipgloss.Color("#82071E"),
		DiffDelBg: lipgloss.Color("#FFEBE9"),
	}
}

// paletteFor returns the built-in palette with every token the theme sets
// replacing the matching slot.
func paletteFor(isDark bool, tok theme.Tokens) palette {
	p := getPalette(isDark)
	set := func(dst *color.Color, c color.Color) {
		if c != nil {
			*dst = c
		}
	}
	set(&p.Text, tok.Text)
	set(&p.Muted, tok.Muted)
	set(&p.Dim, tok.Dim)
	set(&p.Accent, tok.Accent)
	set(&p.Success, tok.Success)
	set(&p.Warning, tok.Warning)
	set(&p.Error, tok.Error)
	set(&p.Border, tok.Border)
	set(&p.SelectBg, tok.SelectedBg)
	set(&p.DiffAddFg, tok.ToolDiffAdded)
	set(&p.DiffDelFg, tok.ToolDiffRemoved)
	return p
}

// Render renders a SemanticNode into terminal lines and hit targets.
func Render(node *rpc.SemanticNode, opts Options) RenderedSurface {
	if node == nil {
		return RenderedSurface{}
	}
	if opts.Width <= 0 {
		opts.Width = 80
	}
	pal := paletteFor(opts.IsDark, opts.Tokens)
	switch node.Kind {
	case "metricsBar":
		return renderMetricsBar(node, opts, pal)
	case "tree":
		return renderTree(node, opts, pal)
	case "list":
		return renderList(node, opts, pal)
	case "picker":
		return renderPicker(node, opts, pal)
	case "table":
		return renderTable(node, opts, pal)
	case "diff":
		return renderDiff(node, opts, pal)
	case "panel":
		return renderPanel(node, opts, pal)
	case "actions":
		return renderActions(node, opts, pal)
	case "text":
		return renderText(node, opts, pal)
	case "log":
		return renderLog(node, opts, pal)
	case "form":
		return renderForm(node, opts, pal)
	case "input":
		return renderInput(node, opts, pal)
	default:
		return fallbackLine(node, opts, pal)
	}
}

// RenderLines renders a SemanticNode and returns only its output lines.
func RenderLines(node *rpc.SemanticNode, opts Options) []string {
	return Render(node, opts).Lines
}

// RenderTranscriptItem renders a SemanticTranscriptItem. Collapsed (the default)
// it is exactly one line: the summary clamped to width. Expanded it appends the
// detail node beneath the summary, with hit targets shifted down one line.
func RenderTranscriptItem(item *rpc.SemanticTranscriptItem, expanded bool, opts Options) RenderedSurface {
	if item == nil {
		return RenderedSurface{}
	}
	if opts.Width <= 0 {
		opts.Width = 80
	}
	pal := paletteFor(opts.IsDark, opts.Tokens)
	summary := newlineRun.ReplaceAllString(item.Summary, " ")
	out := RenderedSurface{Lines: []string{clamp(toned(summary, item.Tone, pal), opts.Width)}}
	if expanded && item.Detail != nil {
		detail := Render(item.Detail, opts)
		out.Lines = append(out.Lines, detail.Lines...)
		for _, t := range detail.Targets {
			t.Line++
			out.Targets = append(out.Targets, t)
		}
	}
	return out
}

func toneColor(tone string, pal palette) color.Color {
	switch tone {
	case "muted":
		return pal.Muted
	case "dim":
		return pal.Dim
	case "accent", "cyan":
		return pal.Accent
	case "warning":
		return pal.Warning
	case "error":
		return pal.Error
	case "success":
		return pal.Success
	default:
		return pal.Text
	}
}

// paint foreground-colours text; empty text stays empty.
func paint(text string, c color.Color) string {
	if text == "" {
		return ""
	}
	return lipgloss.NewStyle().Foreground(c).Render(text)
}

func toned(text, tone string, pal palette) string {
	return paint(text, toneColor(tone, pal))
}

func boldText(text string) string {
	return lipgloss.NewStyle().Bold(true).Render(text)
}

func clamp(line string, width int) string {
	if ansi.StringWidth(line) > width {
		return ansi.Truncate(line, width, "")
	}
	return line
}

func spaces(n int) string {
	return strings.Repeat(" ", n)
}

// selectLine highlights a row whose id matches the selection.
func selectLine(line string, selected bool, pal palette) string {
	if !selected {
		return line
	}
	return lipgloss.NewStyle().Background(pal.SelectBg).Render(line)
}

// surfaceBuilder accumulates lines so hit targets always carry the line index
// they were recorded on.
type surfaceBuilder struct {
	RenderedSurface
}

func (b *surfaceBuilder) line(s string) {
	b.Lines = append(b.Lines, s)
}

// rowTarget records a whole-row hit target on the most recent line.
func (b *surfaceBuilder) rowTarget(text, actionID, targetID string, width int) {
	if targetID == "" || len(b.Lines) == 0 {
		return
	}
	b.Targets = append(b.Targets, HitTarget{
		Line:     len(b.Lines) - 1,
		XStart:   0,
		XEnd:     maxInt(1, width),
		ActionID: actionID,
		TargetID: targetID,
	})
}

// actions appends an action-chip row for actions (nothing when empty).
func (b *surfaceBuilder) actions(actions []rpc.SemanticAction, width int, pal palette, targetID string) {
	row, targets, ok := actionRow(actions, width, pal, len(b.Lines), targetID)
	if !ok {
		return
	}
	b.Lines = append(b.Lines, row)
	b.Targets = append(b.Targets, targets...)
}

// appendRendered appends a child surface, shifting its hit targets.
func (b *surfaceBuilder) appendRendered(src RenderedSurface) {
	base := len(b.Lines)
	b.Lines = append(b.Lines, src.Lines...)
	for _, t := range src.Targets {
		t.Line += base
		b.Targets = append(b.Targets, t)
	}
}

func actionLabel(a rpc.SemanticAction) string {
	if a.Shortcut != "" {
		return "[" + a.Shortcut + " " + a.Label + "]"
	}
	return "[" + a.Label + "]"
}

// actionRow lays out action chips on one row starting at line. ok is false
// when there are no actions.
func actionRow(actions []rpc.SemanticAction, width int, pal palette, line int, targetID string) (string, []HitTarget, bool) {
	if len(actions) == 0 {
		return "", nil, false
	}
	var parts []string
	var targets []HitTarget
	col := 0
	for _, a := range actions {
		label := actionLabel(a)
		w := ansi.StringWidth(label)
		if col < width {
			targets = append(targets, HitTarget{
				Line:     line,
				XStart:   col,
				XEnd:     minInt(width, col+w),
				ActionID: a.ID,
				TargetID: targetID,
			})
		}
		c := pal.Accent
		if a.Destructive {
			c = pal.Error
		}
		parts = append(parts, paint(label, c), " ")
		col += w + 1
	}
	row := strings.TrimRight(strings.Join(parts, ""), " ")
	return clamp(row, width), targets, true
}

// filterItems keeps items whose label contains filter (case-insensitive).
func filterItems(items []rpc.SemanticListItem, filter string) []rpc.SemanticListItem {
	if filter == "" {
		return items
	}
	needle := strings.ToLower(filter)
	var out []rpc.SemanticListItem
	for _, it := range items {
		if strings.Contains(strings.ToLower(it.Label), needle) {
			out = append(out, it)
		}
	}
	return out
}

// listItemLine renders one list/picker row: an icon or checkbox prefix (or the
// marker), the toned label, an accent badge and a muted detail.
func listItemLine(item rpc.SemanticListItem, marker string, pal palette) string {
	prefix := marker
	switch {
	case item.Icon != "":
		prefix = "  " + item.Icon + " "
	case item.Checked != nil && *item.Checked:
		prefix = "  [x] "
	case item.Checked != nil:
		prefix = "  [ ] "
	}
	s := prefix + toned(item.Label, item.Tone, pal)
	if item.Badge != "" {
		s += " " + paint("("+item.Badge+")", pal.Accent)
	}
	if item.Detail != "" {
		s += " " + paint(item.Detail, pal.Muted)
	}
	return s
}

func renderTree(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	var walk func(nodes []rpc.SemanticTreeNode, depth int)
	walk = func(nodes []rpc.SemanticTreeNode, depth int) {
		for i := range nodes {
			n := &nodes[i]
			expanded := n.Expanded == nil || *n.Expanded
			if v, ok := opts.Expanded[n.ID]; ok {
				expanded = v
			}
			marker := "•"
			if len(n.Children) > 0 {
				marker = "▾"
				if !expanded {
					marker = "▸"
				}
			}
			left := strings.Repeat("  ", depth) + toned(marker+" "+n.Label, n.Tone, pal)
			if n.Detail != "" {
				left += " " + paint(n.Detail, pal.Muted)
			}
			if n.Status != "" {
				left += " " + paint(n.Status, pal.Dim)
			}
			line := left
			if n.Meta != "" {
				gap := maxInt(1, w-ansi.StringWidth(left)-ansi.StringWidth(n.Meta))
				line = left + spaces(gap) + paint(n.Meta, pal.Dim)
			}
			b.line(selectLine(clamp(line, w), n.ID == opts.SelectedID, pal))
			actionID := "select"
			if len(n.Children) > 0 {
				actionID = "toggle"
			}
			b.rowTarget(line, actionID, n.ID, ansi.StringWidth(left))
			b.actions(n.Actions, w, pal, n.ID)
			if len(n.Children) > 0 && expanded {
				walk(n.Children, depth+1)
			}
		}
	}
	walk(node.Nodes, 0)
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

func renderList(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	items := filterItems(node.ListItems, opts.Filter)
	if len(items) == 0 {
		return RenderedSurface{}
	}
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	for _, it := range items {
		selected := it.ID == opts.SelectedID
		marker := "• "
		if selected {
			marker = "› "
		}
		row := listItemLine(it, marker, pal)
		b.line(selectLine(clamp(row, w), selected, pal))
		b.rowTarget(row, "select", it.ID, ansi.StringWidth(row))
		b.actions(it.Actions, w, pal, it.ID)
	}
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

func renderPicker(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.ListItems) == 0 {
		return RenderedSurface{}
	}
	items := pickerFilter(node.ListItems, opts.Filter)
	b.line(clamp(boldText(node.Title), w))
	if opts.Filter != "" {
		b.line(clamp(paint("> "+opts.Filter+"▏", pal.Accent), w))
	} else if node.Placeholder != "" {
		b.line(clamp(paint(node.Placeholder, pal.Dim), w))
	}
	if len(items) == 0 && opts.Filter != "" {
		b.line(clamp(paint("(no matches)", pal.Dim), w))
	}
	activeID := ""
	for _, it := range items {
		if it.ID == opts.SelectedID {
			activeID = it.ID
		}
	}
	if activeID == "" && len(items) > 0 {
		activeID = items[0].ID
	}
	for _, it := range items {
		marker := "  "
		if it.ID == activeID {
			marker = "› "
		}
		row := listItemLine(it, marker, pal)
		b.line(selectLine(clamp(row, w), it.ID == activeID, pal))
		b.rowTarget(row, "select", it.ID, ansi.StringWidth(row))
		b.actions(it.Actions, w, pal, it.ID)
	}
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

// pickerFilter keeps items whose label + " " + detail + " " + id contains the
// query as a case-insensitive subsequence (mirrors the classic Pi picker).
func pickerFilter(items []rpc.SemanticListItem, query string) []rpc.SemanticListItem {
	if query == "" {
		return items
	}
	var out []rpc.SemanticListItem
	for _, it := range items {
		if fuzzySubsequence(query, it.Label+" "+it.Detail+" "+it.ID) {
			out = append(out, it)
		}
	}
	return out
}

// fuzzySubsequence reports whether every rune of query appears in order in
// haystack, ignoring case.
func fuzzySubsequence(query, haystack string) bool {
	needle := []rune(strings.ToLower(query))
	i := 0
	for _, ch := range strings.ToLower(haystack) {
		if i < len(needle) && ch == needle[i] {
			i++
		}
	}
	return i == len(needle)
}

func renderTable(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.Columns) == 0 && len(node.Rows) == 0 {
		return RenderedSurface{}
	}
	if len(node.Columns) > 0 {
		b.line(clamp(boldText(strings.Join(node.Columns, " │ ")), w))
	}
	for _, row := range node.Rows {
		b.line(clamp(strings.Join(row.Cells, " │ "), w))
		b.rowTarget(strings.Join(row.Cells, " │ "), "select", row.ID, w)
		b.actions(row.Actions, w, pal, row.ID)
	}
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

func renderDiff(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.Hunks) == 0 {
		return RenderedSurface{}
	}
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	for _, hunk := range node.Hunks {
		for _, ln := range strings.Split(hunk, "\n") {
			c := pal.Text
			switch {
			case strings.HasPrefix(ln, "+"):
				c = pal.DiffAddFg
			case strings.HasPrefix(ln, "-"):
				c = pal.DiffDelFg
			}
			b.line(clamp(paint(ln, c), w))
		}
	}
	return b.RenderedSurface
}

func renderPanel(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.Children) == 0 {
		return RenderedSurface{}
	}
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	if node.Layout == "split" && len(node.Children) == 2 && w >= 80 {
		leftW := w * 38 / 100
		rightW := w - leftW - 1
		leftOpts, rightOpts := opts, opts
		leftOpts.Width, rightOpts.Width = leftW, rightW
		left := Render(&node.Children[0], leftOpts)
		right := Render(&node.Children[1], rightOpts)
		base := len(b.Lines)
		rows := maxInt(len(left.Lines), len(right.Lines))
		divider := paint("│", pal.Border)
		for i := 0; i < rows; i++ {
			l := ""
			if i < len(left.Lines) {
				l = left.Lines[i]
			}
			r := ""
			if i < len(right.Lines) {
				r = right.Lines[i]
			}
			pad := strings.Repeat(" ", maxInt(0, leftW-ansi.StringWidth(l)))
			b.Lines = append(b.Lines, l+pad+divider+r)
		}
		for _, t := range left.Targets {
			t.Line += base
			b.Targets = append(b.Targets, t)
		}
		for _, t := range right.Targets {
			t.Line += base
			t.XStart += leftW + 1
			t.XEnd += leftW + 1
			b.Targets = append(b.Targets, t)
		}
	} else {
		for i := range node.Children {
			b.appendRendered(Render(&node.Children[i], opts))
		}
	}
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

func renderActions(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	b.actions(node.ActionItems, opts.Width, pal, "")
	return b.RenderedSurface
}

func renderText(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.Lines) == 0 {
		return RenderedSurface{}
	}
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	wrap := node.Wrap == nil || *node.Wrap
	for _, ln := range node.Lines {
		pieces := []string{ln.Text}
		if wrap {
			pieces = strings.Split(ansi.Wrap(ln.Text, w, ""), "\n")
		}
		for _, piece := range pieces {
			b.line(clamp(toned(piece, ln.Tone, pal), w))
		}
	}
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

func renderLog(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if len(node.Lines) == 0 {
		return RenderedSurface{}
	}
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	body := make([]string, 0, len(node.Lines))
	for _, ln := range node.Lines {
		body = append(body, clamp(toned(ln.Text, ln.Tone, pal), w))
	}
	maxH := node.MaxHeight
	if maxH <= 0 {
		maxH = len(body)
	}
	followEnd := node.FollowEnd == nil || *node.FollowEnd
	maxStart := maxInt(0, len(body)-maxH)
	start := 0
	if followEnd {
		start = maxStart
	}
	if opts.LogOffset != nil {
		start = minInt(maxInt(*opts.LogOffset, 0), maxStart)
	}
	end := minInt(len(body), start+maxH)
	b.Lines = append(b.Lines, body[start:end]...)
	b.actions(node.Actions, w, pal, "")
	return b.RenderedSurface
}

// inputLine renders one input or form field. The marker is an accent caret
// when focused; secrets are masked per rune; select shows the chosen option.
func inputLine(id, label, inputType, value, placeholder string, required bool, options []rpc.SemanticOption, focused bool, width int, pal palette) string {
	marker := " "
	if focused {
		marker = paint("›", pal.Accent)
	}
	req := ""
	if required {
		req = paint("*", pal.Warning)
	}
	if inputType == "select" {
		shown := placeholder
		if shown == "" {
			shown = "(none)"
		}
		for _, o := range options {
			if o.ID == value {
				shown = o.Label
				break
			}
		}
		return clamp(marker+" "+label+req+": "+paint("< "+shown+" >", pal.Accent), width)
	}
	shown := value
	if inputType == "secret" {
		shown = strings.Repeat("•", len([]rune(value)))
	}
	text := paint(placeholder, pal.Muted)
	if shown != "" {
		text = shown
	}
	cursor := ""
	if focused {
		cursor = paint("▏", pal.Accent)
	}
	return clamp(marker+" "+label+req+": "+text+cursor, width)
}

func renderInput(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	value := node.Value
	if v, ok := opts.InputValues[node.ID]; ok {
		value = v
	}
	b.line(inputLine(node.ID, node.Label, node.InputType, value, node.Placeholder, node.Required,
		node.Options, opts.FocusedID != "" && opts.FocusedID == node.ID, opts.Width, pal))
	return b.RenderedSurface
}

func renderForm(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var b surfaceBuilder
	w := opts.Width
	if node.Title != "" {
		b.line(clamp(boldText(node.Title), w))
	}
	if node.Description != "" {
		b.line(clamp(paint(node.Description, pal.Muted), w))
	}
	for _, f := range node.Fields {
		value := f.Value
		if v, ok := opts.InputValues[f.ID]; ok {
			value = v
		}
		b.line(inputLine(f.ID, f.Label, f.InputType, value, f.Placeholder, f.Required,
			f.Options, opts.FocusedID != "" && opts.FocusedID == f.ID, w, pal))
	}
	buttons := append([]rpc.SemanticAction{}, node.Actions...)
	submit, cancel := node.SubmitLabel, node.CancelLabel
	if submit == "" {
		submit = "Submit"
	}
	if cancel == "" {
		cancel = "Cancel"
	}
	buttons = append(buttons, rpc.SemanticAction{ID: "submit", Label: submit}, rpc.SemanticAction{ID: "cancel", Label: cancel})
	b.actions(buttons, w, pal, "")
	return b.RenderedSurface
}

// metricText is the toned form of a metric: spans when present, else a muted
// label followed by the toned value.
func metricText(m rpc.SemanticMetricItem, pal palette) string {
	if len(m.Spans) > 0 {
		var sb strings.Builder
		for _, s := range m.Spans {
			sb.WriteString(toned(s.Text, s.Tone, pal))
		}
		return sb.String()
	}
	return paint(m.Label+" ", pal.Muted) + toned(m.Value, m.Tone, pal)
}

// metricPlain is the unstyled form of a metric, used for width arithmetic.
func metricPlain(m rpc.SemanticMetricItem) string {
	if len(m.Spans) > 0 {
		var sb strings.Builder
		for _, s := range m.Spans {
			sb.WriteString(s.Text)
		}
		return sb.String()
	}
	return m.Label + " " + m.Value
}

func metricPriority(m rpc.SemanticMetricItem) int {
	if m.Priority <= 0 {
		return 5
	}
	return m.Priority
}

func joinMetrics(items []rpc.SemanticMetricItem, pal palette) string {
	parts := make([]string, 0, len(items))
	for _, m := range items {
		parts = append(parts, metricText(m, pal))
	}
	return strings.Join(parts, metricSeparator)
}

// fitMetrics drops the highest-priority-number item (last on ties) until the
// plain-text row fits; at least one item is always kept.
func fitMetrics(items []rpc.SemanticMetricItem, width int) []rpc.SemanticMetricItem {
	kept := append([]rpc.SemanticMetricItem(nil), items...)
	plainWidth := func(list []rpc.SemanticMetricItem) int {
		total := 0
		for i, m := range list {
			if i > 0 {
				total += len(metricSeparator)
			}
			total += ansi.StringWidth(metricPlain(m))
		}
		return total
	}
	for len(kept) > 1 && plainWidth(kept) > width {
		drop := 0
		for i := 1; i < len(kept); i++ {
			if metricPriority(kept[i]) >= metricPriority(kept[drop]) {
				drop = i
			}
		}
		kept = append(kept[:drop], kept[drop+1:]...)
	}
	return kept
}

// renderMetricsBar lays out the status row per docs/reference/status-bar.md.
// At or above the wide threshold both sides share one row with priority
// collapse. Below it, with both sides present, items go on row 1 and right on
// row 2; narrowMode "collapse" drops the lowest-priority items per row, while
// "wrap" greedily wraps every item across rows so none is dropped or repeated.
func renderMetricsBar(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	left, right := node.Metrics, node.Right
	if len(left) == 0 && len(right) == 0 {
		return RenderedSurface{}
	}
	w := opts.Width
	threshold := node.WideThresholdCols
	if threshold <= 0 {
		threshold = defaultWideThresholdCols
	}
	wrap := node.NarrowMode == "wrap"
	var b surfaceBuilder
	switch {
	case w >= threshold || len(left) == 0 || len(right) == 0:
		if !(w < threshold && wrap) {
			b.line(singleMetricsRow(left, right, w, pal))
			break
		}
		for _, line := range wrapMetrics(left, w, pal) {
			b.line(line)
		}
		for _, line := range wrapMetrics(right, w, pal) {
			b.line(line)
		}
	case wrap:
		for _, line := range wrapMetrics(left, w, pal) {
			b.line(line)
		}
		for _, line := range wrapMetrics(right, w, pal) {
			b.line(line)
		}
	default:
		b.line(clamp(joinMetrics(fitMetrics(left, w), pal), w))
		b.line(clamp(joinMetrics(fitMetrics(right, w), pal), w))
	}
	return b.RenderedSurface
}

func dropLowestPriorityMetric(items []rpc.SemanticMetricItem) []rpc.SemanticMetricItem {
	if len(items) <= 1 {
		return items
	}
	drop := 0
	for i := 1; i < len(items); i++ {
		if metricPriority(items[i]) >= metricPriority(items[drop]) {
			drop = i
		}
	}
	return append(items[:drop], items[drop+1:]...)
}

// singleMetricsRow puts left items and right items on one padded row, collapsing
// overflowing items by priority across both zones (preferring the wider zone).
func singleMetricsRow(left, right []rpc.SemanticMetricItem, w int, pal palette) string {
	if len(right) == 0 {
		return clamp(joinMetrics(fitMetrics(left, w), pal), w)
	}
	if len(left) == 0 {
		return clamp(joinMetrics(fitMetrics(right, w), pal), w)
	}
	keptLeft := append([]rpc.SemanticMetricItem(nil), left...)
	keptRight := append([]rpc.SemanticMetricItem(nil), right...)
	for {
		lw := ansi.StringWidth(joinMetricsPlain(keptLeft))
		rw := ansi.StringWidth(joinMetricsPlain(keptRight))
		if lw+1+rw <= w || (len(keptLeft) <= 1 && len(keptRight) <= 1) {
			break
		}
		if len(keptRight) > 1 && (len(keptLeft) <= 1 || rw >= lw) {
			keptRight = dropLowestPriorityMetric(keptRight)
		} else {
			keptLeft = dropLowestPriorityMetric(keptLeft)
		}
	}
	leftText := joinMetrics(keptLeft, pal)
	rightText := joinMetrics(keptRight, pal)
	gap := spaces(maxInt(1, w-ansi.StringWidth(leftText)-ansi.StringWidth(rightText)))
	return clamp(leftText+gap+rightText, w)
}

// wrapMetrics greedily packs items into rows no wider than w. Items are never
// dropped or duplicated; an item wider than w gets a row of its own and is clamped.
func wrapMetrics(items []rpc.SemanticMetricItem, w int, pal palette) []string {
	var rows []string
	var cur []rpc.SemanticMetricItem
	curWidth := 0
	for _, m := range items {
		iw := ansi.StringWidth(metricPlain(m))
		need := iw
		if len(cur) > 0 {
			need = curWidth + len(metricSeparator) + iw
		}
		if len(cur) > 0 && need > w {
			rows = append(rows, clamp(joinMetrics(cur, pal), w))
			cur = nil
			need = iw
		}
		cur = append(cur, m)
		curWidth = need
	}
	if len(cur) > 0 {
		rows = append(rows, clamp(joinMetrics(cur, pal), w))
	}
	return rows
}

func joinMetricsPlain(items []rpc.SemanticMetricItem) string {
	parts := make([]string, 0, len(items))
	for _, m := range items {
		parts = append(parts, metricPlain(m))
	}
	return strings.Join(parts, metricSeparator)
}

// fallbackLine renders an unknown kind as one muted line (title or kind name),
// so forward-compatible nodes never break the layout.
func fallbackLine(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	label := node.Title
	if label == "" {
		label = "[unsupported surface: " + node.Kind + "]"
	}
	return RenderedSurface{Lines: []string{clamp(paint(label, pal.Muted), opts.Width)}}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
