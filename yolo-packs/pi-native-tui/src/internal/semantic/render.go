// Package semantic renders the 8 composable SemanticNode primitives
// (metricsBar, tree, list, table, diff, panel, picker, actions) using a calm
// 24-bit Lip Gloss v2 palette and records hit targets for semantic_action events.
package semantic

import (
	"image/color"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// Options configures semantic node rendering and interactive state.
type Options struct {
	Width      int
	IsDark     bool
	Expanded   map[string]bool
	SelectedID string
	Filter     string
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

func getPalette(isDark bool) palette {
	if isDark {
		return palette{
			Text:      lipgloss.Color("#E2E8F0"),
			Muted:     lipgloss.Color("#8B949E"),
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

// Render renders a SemanticNode into terminal lines and hit targets.
func Render(node *rpc.SemanticNode, opts Options) RenderedSurface {
	if node == nil {
		return RenderedSurface{}
	}
	if opts.Width <= 0 {
		opts.Width = 80
	}
	pal := getPalette(opts.IsDark)
	switch node.Kind {
	case "metricsBar":
		return renderMetricsBar(node, opts, pal)
	case "tree":
		return renderTree(node, opts, pal)
	case "list":
		return renderList(node, opts, pal)
	case "table":
		return renderTable(node, opts, pal)
	case "diff":
		return renderDiff(node, opts, pal)
	case "panel":
		return renderPanel(node, opts, pal)
	case "picker":
		return renderPicker(node, opts, pal)
	case "actions":
		return renderActions(node.ActionItems, "", opts.Width, pal)
	default:
		return RenderedSurface{}
	}
}

// RenderLines renders a SemanticNode and returns only its output lines.
func RenderLines(node *rpc.SemanticNode, opts Options) []string {
	return Render(node, opts).Lines
}

func toneColor(tone string, pal palette) color.Color {
	switch tone {
	case "muted":
		return pal.Muted
	case "accent":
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

func formatMetric(m rpc.SemanticMetricItem, pal palette) string {
	st := lipgloss.NewStyle().Foreground(toneColor(m.Tone, pal))
	var text string
	switch {
	case m.Label != "" && m.Value != "":
		text = m.Label + " " + m.Value
	case m.Value != "":
		text = m.Value
	default:
		text = m.Label
	}
	return st.Render(text)
}

func renderMetricsBar(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var out RenderedSurface
	sep := lipgloss.NewStyle().Foreground(pal.Muted).Render(" │ ")

	leftParts := make([]string, 0, len(node.Metrics))
	for _, m := range node.Metrics {
		leftParts = append(leftParts, formatMetric(m, pal))
	}
	leftStr := strings.Join(leftParts, sep)

	rightParts := make([]string, 0, len(node.Right))
	for _, m := range node.Right {
		rightParts = append(rightParts, formatMetric(m, pal))
	}
	rightStr := strings.Join(rightParts, sep)

	if rightStr == "" {
		if leftStr != "" {
			out.Lines = append(out.Lines, ansi.Truncate(leftStr, opts.Width, "…"))
		}
	} else if leftStr == "" {
		out.Lines = append(out.Lines, ansi.Truncate(rightStr, opts.Width, "…"))
	} else {
		lw := ansi.StringWidth(leftStr)
		rw := ansi.StringWidth(rightStr)
		if lw+2+rw <= opts.Width {
			gap := strings.Repeat(" ", opts.Width-lw-rw)
			out.Lines = append(out.Lines, leftStr+gap+rightStr)
		} else {
			out.Lines = append(out.Lines, ansi.Truncate(leftStr, opts.Width, "…"))
			out.Lines = append(out.Lines, ansi.Truncate(rightStr, opts.Width, "…"))
		}
	}

	if len(node.Actions) > 0 {
		actSurf := renderActions(node.Actions, "", opts.Width, pal)
		appendSurface(&out, actSurf, 0)
	}
	return out
}

func renderTree(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var out RenderedSurface
	var walk func(nodes []rpc.SemanticTreeNode, depth int)
	walk = func(nodes []rpc.SemanticTreeNode, depth int) {
		for _, n := range nodes {
			indent := strings.Repeat("  ", depth)
			expanded := true
			if n.Expanded != nil {
				expanded = *n.Expanded
			}
			if opts.Expanded != nil {
				if v, ok := opts.Expanded[n.ID]; ok {
					expanded = v
				}
			}

			glyph := "•"
			if len(n.Children) > 0 {
				if expanded {
					glyph = "▾"
				} else {
					glyph = "▸"
				}
			} else if n.Status != "" {
				glyph = statusGlyph(n.Status)
			}

			glyphStyle := lipgloss.NewStyle().Foreground(statusColor(n.Status, pal))
			labelStyle := lipgloss.NewStyle().Foreground(pal.Text)
			if n.ID == opts.SelectedID {
				labelStyle = labelStyle.Background(pal.SelectBg).Bold(true)
			}
			line := indent + glyphStyle.Render(glyph) + " " + labelStyle.Render(n.Label)
			if n.Status != "" {
				line += " " + lipgloss.NewStyle().Foreground(statusColor(n.Status, pal)).Render("["+n.Status+"]")
			}
			if n.Detail != "" {
				line += " " + lipgloss.NewStyle().Foreground(pal.Muted).Render(n.Detail)
			}

			lineIdx := len(out.Lines)
			actionID := "select"
			if len(n.Children) > 0 {
				actionID = "toggle"
			}
			baseW := ansi.StringWidth(line)
			if len(n.Actions) > 0 {
				chips, targets := formatActionChips(n.Actions, n.ID, baseW+1, lineIdx)
				if baseW+1+ansi.StringWidth(chips) <= opts.Width {
					line += " " + chips
					out.Targets = append(out.Targets, targets...)
				}
			}

			out.Lines = append(out.Lines, ansi.Truncate(line, opts.Width, "…"))
			out.Targets = append(out.Targets, HitTarget{
				Line:     lineIdx,
				XStart:   0,
				XEnd:     maxInt(1, baseW),
				ActionID: actionID,
				TargetID: n.ID,
			})

			if len(n.Children) > 0 && expanded {
				walk(n.Children, depth+1)
			}
		}
	}
	walk(node.Nodes, 0)
	if len(node.Actions) > 0 {
		appendSurface(&out, renderActions(node.Actions, "", opts.Width, pal), 0)
	}
	return out
}

func renderList(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	return renderListItems(node.Title, "", node.ListItems, node.Actions, opts, pal, false)
}

func renderPicker(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	return renderListItems(node.Title, node.Placeholder, node.ListItems, node.Actions, opts, pal, true)
}

func renderListItems(
	title string,
	placeholder string,
	items []rpc.SemanticListItem,
	actions []rpc.SemanticAction,
	opts Options,
	pal palette,
	isPicker bool,
) RenderedSurface {
	var out RenderedSurface
	if title != "" {
		out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.Accent).Bold(true).Render(ansi.Truncate(title, opts.Width, "…")))
	}
	if isPicker {
		filterText := opts.Filter
		var filterLine string
		if filterText != "" {
			filterLine = lipgloss.NewStyle().Foreground(pal.Accent).Render("> ") + lipgloss.NewStyle().Foreground(pal.Text).Render(filterText)
		} else {
			ph := placeholder
			if ph == "" {
				ph = "Type to filter…"
			}
			filterLine = lipgloss.NewStyle().Foreground(pal.Accent).Render("> ") + lipgloss.NewStyle().Foreground(pal.Muted).Render(ph)
		}
		out.Lines = append(out.Lines, ansi.Truncate(filterLine, opts.Width, "…"))
	}

	query := strings.ToLower(strings.TrimSpace(opts.Filter))
	for _, it := range items {
		if isPicker && query != "" {
			hay := strings.ToLower(it.Label + " " + it.Detail + " " + it.Badge)
			if !strings.Contains(hay, query) {
				continue
			}
		}
		prefix := "  "
		labelStyle := lipgloss.NewStyle().Foreground(toneColor(it.Tone, pal))
		if it.ID == opts.SelectedID {
			prefix = lipgloss.NewStyle().Foreground(pal.Accent).Bold(true).Render("› ")
			labelStyle = labelStyle.Background(pal.SelectBg).Bold(true)
		}
		check := ""
		if it.Icon != "" {
			check = it.Icon + " "
		} else if it.Checked != nil {
			if *it.Checked {
				check = lipgloss.NewStyle().Foreground(pal.Success).Render("[✓] ")
			} else {
				check = lipgloss.NewStyle().Foreground(pal.Muted).Render("[ ] ")
			}
		}
		line := prefix + check + labelStyle.Render(it.Label)
		if it.Badge != "" {
			line += " " + lipgloss.NewStyle().Foreground(pal.Accent).Render("["+it.Badge+"]")
		}
		if it.Detail != "" {
			line += " " + lipgloss.NewStyle().Foreground(pal.Muted).Render(it.Detail)
		}

		lineIdx := len(out.Lines)
		baseW := ansi.StringWidth(line)
		if len(it.Actions) > 0 {
			chips, targets := formatActionChips(it.Actions, it.ID, baseW+1, lineIdx)
			if baseW+1+ansi.StringWidth(chips) <= opts.Width {
				line += " " + chips
				out.Targets = append(out.Targets, targets...)
			}
		}
		out.Lines = append(out.Lines, ansi.Truncate(line, opts.Width, "…"))
		out.Targets = append(out.Targets, HitTarget{
			Line:     lineIdx,
			XStart:   0,
			XEnd:     maxInt(1, baseW),
			ActionID: "select",
			TargetID: it.ID,
		})
	}
	if len(actions) > 0 {
		appendSurface(&out, renderActions(actions, "", opts.Width, pal), 0)
	}
	return out
}

func renderTable(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var out RenderedSurface
	colCount := len(node.Columns)
	for _, r := range node.Rows {
		if len(r.Cells) > colCount {
			colCount = len(r.Cells)
		}
	}
	if colCount == 0 {
		return out
	}

	widths := make([]int, colCount)
	for i, c := range node.Columns {
		if w := ansi.StringWidth(c); w > widths[i] {
			widths[i] = w
		}
	}
	for _, r := range node.Rows {
		for i, cell := range r.Cells {
			if w := ansi.StringWidth(cell); w > widths[i] {
				widths[i] = w
			}
		}
	}

	formatRow := func(cells []string) string {
		parts := make([]string, colCount)
		for i := 0; i < colCount; i++ {
			var c string
			if i < len(cells) {
				c = cells[i]
			}
			w := ansi.StringWidth(c)
			pad := widths[i] - w
			if pad < 0 {
				pad = 0
			}
			parts[i] = c + strings.Repeat(" ", pad)
		}
		return strings.Join(parts, " │ ")
	}

	if len(node.Columns) > 0 {
		hdr := lipgloss.NewStyle().Foreground(pal.Accent).Bold(true).Render(formatRow(node.Columns))
		out.Lines = append(out.Lines, ansi.Truncate(hdr, opts.Width, "…"))
		sepParts := make([]string, colCount)
		for i, w := range widths {
			sepParts[i] = strings.Repeat("─", maxInt(1, w))
		}
		sep := lipgloss.NewStyle().Foreground(pal.Border).Render(strings.Join(sepParts, "─┼─"))
		out.Lines = append(out.Lines, ansi.Truncate(sep, opts.Width, "…"))
	}

	for _, r := range node.Rows {
		lineIdx := len(out.Lines)
		rowText := formatRow(r.Cells)
		if r.ID != "" && r.ID == opts.SelectedID {
			rowText = lipgloss.NewStyle().Background(pal.SelectBg).Bold(true).Render(rowText)
		}
		out.Lines = append(out.Lines, ansi.Truncate(rowText, opts.Width, "…"))
		if r.ID != "" {
			out.Targets = append(out.Targets, HitTarget{
				Line:     lineIdx,
				XStart:   0,
				XEnd:     opts.Width,
				ActionID: "select",
				TargetID: r.ID,
			})
		}
	}

	if len(node.Actions) > 0 {
		appendSurface(&out, renderActions(node.Actions, "", opts.Width, pal), 0)
	}
	return out
}

func renderDiff(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	var out RenderedSurface
	if node.Title != "" {
		out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.Accent).Bold(true).Render(ansi.Truncate(node.Title, opts.Width, "…")))
	}
	for _, hunk := range node.Hunks {
		for _, rawLine := range strings.Split(hunk, "\n") {
			truncated := ansi.Truncate(rawLine, opts.Width, "…")
			pad := maxInt(0, opts.Width-ansi.StringWidth(truncated))
			full := truncated + strings.Repeat(" ", pad)
			switch {
			case strings.HasPrefix(rawLine, "+") && !strings.HasPrefix(rawLine, "+++"):
				out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.DiffAddFg).Background(pal.DiffAddBg).Render(full))
			case strings.HasPrefix(rawLine, "-") && !strings.HasPrefix(rawLine, "---"):
				out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.DiffDelFg).Background(pal.DiffDelBg).Render(full))
			case strings.HasPrefix(rawLine, "@@"):
				out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.Accent).Render(truncated))
			default:
				out.Lines = append(out.Lines, lipgloss.NewStyle().Foreground(pal.Muted).Render(truncated))
			}
		}
	}
	if len(node.Actions) > 0 {
		appendSurface(&out, renderActions(node.Actions, "", opts.Width, pal), 0)
	}
	return out
}

func renderPanel(node *rpc.SemanticNode, opts Options, pal palette) RenderedSurface {
	innerW := maxInt(10, opts.Width-4)
	var bodySurf RenderedSurface

	if node.Layout == "split" && len(node.Children) > 1 {
		colW := maxInt(8, (innerW-(len(node.Children)-1)*2)/len(node.Children))
		cols := make([]string, len(node.Children))
		xOff := 2 // left border + padding
		for i := range node.Children {
			child := node.Children[i]
			cs := Render(&child, Options{
				Width:      colW,
				IsDark:     opts.IsDark,
				Expanded:   opts.Expanded,
				SelectedID: opts.SelectedID,
				Filter:     opts.Filter,
			})
			cols[i] = strings.Join(cs.Lines, "\n")
			yOff := 1 // top border
			if node.Title != "" {
				yOff++
			}
			for _, t := range cs.Targets {
				t.Line += yOff
				t.XStart += xOff
				t.XEnd += xOff
				bodySurf.Targets = append(bodySurf.Targets, t)
			}
			xOff += colW + 2
		}
		joined := lipgloss.JoinHorizontal(lipgloss.Top, cols...)
		bodySurf.Lines = strings.Split(joined, "\n")
	} else {
		yOff := 1 // top border
		if node.Title != "" {
			yOff++
		}
		for i := range node.Children {
			child := node.Children[i]
			cs := Render(&child, Options{
				Width:      innerW,
				IsDark:     opts.IsDark,
				Expanded:   opts.Expanded,
				SelectedID: opts.SelectedID,
				Filter:     opts.Filter,
			})
			for _, t := range cs.Targets {
				t.Line += yOff + len(bodySurf.Lines)
				t.XStart += 2
				t.XEnd += 2
				bodySurf.Targets = append(bodySurf.Targets, t)
			}
			bodySurf.Lines = append(bodySurf.Lines, cs.Lines...)
		}
	}

	var contentParts []string
	if node.Title != "" {
		contentParts = append(contentParts, lipgloss.NewStyle().Foreground(pal.Accent).Bold(true).Render(ansi.Truncate(node.Title, innerW, "…")))
	}
	contentParts = append(contentParts, bodySurf.Lines...)
	if len(contentParts) == 0 {
		contentParts = append(contentParts, "")
	}

	box := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(pal.Border).
		Padding(0, 1).
		Width(minInt(opts.Width, innerW+4)).
		Render(strings.Join(contentParts, "\n"))

	out := RenderedSurface{
		Lines:   strings.Split(box, "\n"),
		Targets: bodySurf.Targets,
	}
	if len(node.Actions) > 0 {
		appendSurface(&out, renderActions(node.Actions, "", opts.Width, pal), 0)
	}
	return out
}

func renderActions(actions []rpc.SemanticAction, targetID string, width int, pal palette) RenderedSurface {
	var out RenderedSurface
	if len(actions) == 0 {
		return out
	}
	var line strings.Builder
	col := 0
	for i, act := range actions {
		if i > 0 {
			line.WriteString(" ")
			col++
		}
		label := "[" + act.Label + "]"
		if act.Shortcut != "" {
			label = "[" + act.Shortcut + " " + act.Label + "]"
		}
		st := lipgloss.NewStyle().Foreground(pal.Accent)
		if act.Destructive {
			st = lipgloss.NewStyle().Foreground(pal.Error)
		}
		rendered := st.Render(label)
		w := ansi.StringWidth(rendered)
		out.Targets = append(out.Targets, HitTarget{
			Line:     0,
			XStart:   col,
			XEnd:     col + w,
			ActionID: act.ID,
			TargetID: targetID,
		})
		line.WriteString(rendered)
		col += w
	}
	out.Lines = []string{ansi.Truncate(line.String(), width, "…")}
	return out
}

func formatActionChips(actions []rpc.SemanticAction, targetID string, startX, lineIdx int) (string, []HitTarget) {
	var sb strings.Builder
	var targets []HitTarget
	col := startX
	for i, act := range actions {
		if i > 0 {
			sb.WriteString(" ")
			col++
		}
		chip := "[" + act.Label + "]"
		if act.Shortcut != "" {
			chip = "[" + act.Shortcut + " " + act.Label + "]"
		}
		w := ansi.StringWidth(chip)
		targets = append(targets, HitTarget{
			Line:     lineIdx,
			XStart:   col,
			XEnd:     col + w,
			ActionID: act.ID,
			TargetID: targetID,
		})
		sb.WriteString(chip)
		col += w
	}
	return sb.String(), targets
}

func appendSurface(dst *RenderedSurface, src RenderedSurface, xOff int) {
	baseLine := len(dst.Lines)
	dst.Lines = append(dst.Lines, src.Lines...)
	for _, t := range src.Targets {
		t.Line += baseLine
		t.XStart += xOff
		t.XEnd += xOff
		dst.Targets = append(dst.Targets, t)
	}
}

func statusGlyph(status string) string {
	switch strings.ToLower(status) {
	case "running", "in-progress", "active":
		return "●"
	case "done", "completed", "ok", "success":
		return "✓"
	case "failed", "error":
		return "✗"
	case "attention", "warning", "blocked":
		return "⚠"
	default:
		return "○"
	}
}

func statusColor(status string, pal palette) color.Color {
	switch strings.ToLower(status) {
	case "running", "in-progress", "active":
		return pal.Accent
	case "done", "completed", "ok", "success":
		return pal.Success
	case "failed", "error":
		return pal.Error
	case "attention", "warning", "blocked":
		return pal.Warning
	default:
		return pal.Muted
	}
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
