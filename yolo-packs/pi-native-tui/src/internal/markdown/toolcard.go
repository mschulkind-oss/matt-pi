package markdown

import (
	"strings"
)

// ToolCard represents a collapsible tool or thinking activity card in the transcript.
type ToolCard struct {
	ID              string
	Name            string
	Summary         string
	Output          string
	Origin          string
	Status          string
	StartedAt       *int64
	EndedAt         *int64
	ElapsedMs       *int64
	OutputTokens    *int
	OutputEstimated bool
	OutputReasoning bool
	IsError         bool
	Running         bool
	Expanded        bool
}

// RenderToolCard renders a collapsible tool card directly on the terminal's
// native background using Pi-parity fixed-width activity row headers, with
// red/green diff rendering when expanded output is a unified diff.
func RenderToolCard(card ToolCard, width int) []string {
	return RenderToolCardWithOptions(card, width, false)
}

// RenderToolCardWithOptions renders a collapsible tool card adapted for dark
// or light terminal backgrounds.
func RenderToolCardWithOptions(card ToolCard, width int, light bool) []string {
	return RenderToolCardThemed(card, width, light, Tones{})
}

// RowKind maps a tool name to its Pi activity category: bash and powershell
// are "shell" rows, and every other name keeps its own category.
func RowKind(name string) string {
	switch name {
	case "bash", "powershell":
		return "shell"
	}
	return name
}

// RenderToolCardThemed renders a tool card with the active theme's tones.
// Thinking cards expand into italic thinkingText markdown with no gutter bar.
func RenderToolCardThemed(card ToolCard, width int, light bool, tones Tones) []string {
	if width <= 0 {
		width = 80
	}
	pal := tones.apply(themePalette(light))

	status := card.Status
	if status == "" {
		if card.Running {
			status = "running"
		} else if card.IsError {
			status = "error"
		} else {
			status = "ok"
		}
	}

	elapsed := card.ElapsedMs
	if elapsed == nil && card.StartedAt != nil && card.EndedAt != nil {
		d := *card.EndedAt - *card.StartedAt
		if d < 0 {
			d = 0
		}
		elapsed = &d
	}

	header := FormatActivityRowTones(ActivityRowData{
		Origin:          card.Origin,
		Type:            RowKind(card.Name),
		Description:     card.Summary,
		Metadata:        status,
		ElapsedMs:       elapsed,
		StartedAt:       card.StartedAt,
		EndedAt:         card.EndedAt,
		OutputTokens:    card.OutputTokens,
		OutputEstimated: card.OutputEstimated,
		OutputReasoning: card.OutputReasoning,
	}, width, light, tones)

	if !card.Expanded {
		return []string{header}
	}

	out := []string{header}
	if card.Output == "" {
		msg := "(no output)"
		if card.Running {
			msg = "running…"
		}
		out = append(out, pal.fgAccentSettled+"│ "+pal.fgMuted+msg+sgrReset)
		return out
	}

	if card.Name == "thinking" {
		return append(out, ThinkingLines(card.Output, width, light, tones)...)
	}

	if IsUnifiedDiff(card.Output) {
		out = append(out, renderDiffLinesWithPalette(card.Output, width, false, pal)...)
		return out
	}

	bodyW := width - 2
	if bodyW < 8 {
		bodyW = 8
	}
	for _, rawLine := range strings.Split(strings.TrimSuffix(card.Output, "\n"), "\n") {
		wrapped := wrapStyled(pal.fgText+rawLine+sgrReset, bodyW)
		if len(wrapped) == 0 {
			out = append(out, pal.fgAccentSettled+"│ "+sgrReset)
			continue
		}
		for _, wl := range wrapped {
			out = append(out, pal.fgAccentSettled+"│ "+wl+sgrReset)
		}
	}
	return out
}
