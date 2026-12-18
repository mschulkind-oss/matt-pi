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

func sanitizeOneLine(s string) string {
	if s == "" {
		return ""
	}
	s = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", "\t", " ").Replace(s)
	return strings.Join(strings.Fields(s), " ")
}

// RenderToolCard renders a collapsible tool card directly on the terminal's
// native background (▸ collapsed / ▾ expanded, with red/green diff rendering
// when the output is a unified diff).
func RenderToolCard(card ToolCard, width int) []string {
	if width <= 0 {
		width = 80
	}

	chevron := "▸"
	if card.Expanded {
		chevron = "▾"
	}

	statusStr := fgStatusOK + "✓" + sgrReset
	if card.Running {
		statusStr = fgStatusRun + "…" + sgrReset
	} else if card.IsError {
		statusStr = fgStatusErr + "✗" + sgrReset
	}

	summary := sanitizeOneLine(card.Summary)
	title := fgAccentStream + chevron + " " + sgrBold + fgH2 + sanitizeOneLine(card.Name) + sgrReset
	if summary != "" {
		title += " " + fgMuted + summary + sgrReset
	}

	statusW := ansi.StringWidth(statusStr)
	maxTitleW := width - statusW - 2
	if maxTitleW < 8 {
		maxTitleW = 8
	}
	if ansi.StringWidth(title) > maxTitleW {
		title = ansi.Truncate(title, maxTitleW, "…") + sgrReset
	}
	gap := width - ansi.StringWidth(title) - statusW
	if gap < 1 {
		gap = 1
	}
	header := title + strings.Repeat(" ", gap) + statusStr

	if !card.Expanded {
		return []string{header}
	}

	out := []string{header}
	if card.Output == "" {
		msg := "(no output)"
		if card.Running {
			msg = "running…"
		}
		out = append(out, fgAccentSettled+"│ "+fgMuted+msg+sgrReset)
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
			out = append(out, fgAccentSettled+"│ "+sgrReset)
			continue
		}
		for _, wl := range wrapped {
			out = append(out, fgAccentSettled+"│ "+wl+sgrReset)
		}
	}
	return out
}
