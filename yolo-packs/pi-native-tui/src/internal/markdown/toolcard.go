package markdown

import (
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// ToolCard represents a collapsible tool execution card in the transcript.
type ToolCard struct {
	ID       string
	Name     string
	Summary  string
	Output   string
	IsError  bool
	Running  bool
	Expanded bool
}

// RenderToolCard renders a collapsible tool card in a calm 24-bit palette
// (#141922 surface, ▸ collapsed / ▾ expanded, with red/green diff rendering
// when the output is a unified diff).
func RenderToolCard(card ToolCard, width int) []string {
	if width <= 0 {
		width = 80
	}

	chevron := "▸"
	headerBg := bgToolCard
	if card.Expanded {
		chevron = "▾"
		headerBg = bgCodeHeader
	}

	statusStr := fgStatusOK + "✓"
	if card.Running {
		statusStr = fgStatusRun + "…"
	} else if card.IsError {
		statusStr = fgStatusErr + "✗"
	}

	title := fgAccentStream + chevron + " " + sgrBold + fgH2 + card.Name + sgrReset
	if card.Summary != "" {
		title += " " + fgMuted + card.Summary
	}

	statusW := ansi.StringWidth(statusStr)
	maxTitleW := width - statusW - 2
	if maxTitleW < 8 {
		maxTitleW = 8
	}
	if ansi.StringWidth(title) > maxTitleW {
		title = ansi.Truncate(title, maxTitleW, "…")
	}
	gap := width - ansi.StringWidth(title) - statusW
	if gap < 1 {
		gap = 1
	}
	header := padSurfaceLine(title+strings.Repeat(" ", gap)+statusStr, headerBg, width)

	if !card.Expanded {
		return []string{header}
	}

	out := []string{header}
	if card.Output == "" {
		msg := "(no output)"
		if card.Running {
			msg = "running…"
		}
		out = append(out, padSurfaceLine(fgAccentSettled+"│ "+fgMuted+msg, bgToolCard, width))
		return out
	}

	if IsUnifiedDiff(card.Output) {
		out = append(out, RenderDiffLines(card.Output, width, false)...)
		return out
	}

	bodyW := width - 2
	if bodyW < 8 {
		bodyW = 8
	}
	for _, rawLine := range strings.Split(strings.TrimSuffix(card.Output, "\n"), "\n") {
		wrapped := wrapStyled(fgText+rawLine+sgrReset, bodyW)
		if len(wrapped) == 0 {
			out = append(out, padSurfaceLine(fgAccentSettled+"│ ", bgToolCard, width))
			continue
		}
		for _, wl := range wrapped {
			out = append(out, padSurfaceLine(fgAccentSettled+"│ "+wl, bgToolCard, width))
		}
	}
	return out
}
