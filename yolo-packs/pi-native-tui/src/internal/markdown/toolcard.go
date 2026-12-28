package markdown

import (
	"strings"
)

// ToolCard represents a collapsible tool or thinking activity card in the transcript.
type ToolCard struct {
	ID              string
	Name            string
	Summary         string
	Path            string
	Output          string
	Origin          string
	Status          string
	Spinner         string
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
		Spinner:         card.Spinner,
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

	if card.Name == "thinking" {
		if card.Output == "" {
			return []string{header}
		}
		return append([]string{header}, ThinkingLines(card.Output, width, light, tones)...)
	}

	// Match Pi Core's RoutineToolTranscriptContainer + ToolExecutionComponent:
	// the activity header sits on the terminal background, followed by a blank
	// Spacer(1) row, followed by a Box(1, 1, statusBg) containing the bold tool
	// call title and the indented output without a vertical gutter bar.
	boxLines := expandedToolBoxLines(card, width, pal)
	if bg := toolCardBg(card, status, pal); bg != "" {
		for i := range boxLines {
			boxLines[i] = padSurfaceLine(boxLines[i], bg, width)
		}
	}
	out := make([]string, 0, 2+len(boxLines))
	out = append(out, header, "")
	out = append(out, boxLines...)
	return out
}

// toolCardBg picks the status background for an expanded tool card: pending
// while it runs, error after a failure, and success otherwise. An empty result
// means the theme sets no fill for that state.
func toolCardBg(card ToolCard, status string, pal Palette) string {
	switch {
	case card.Running || status == "running":
		return pal.bgToolPending
	case card.IsError || status == "error" || status == "failed":
		return pal.bgToolError
	default:
		return pal.bgToolSuccess
	}
}

// toolCardPath returns the explicit file path when set, or extracts it from
// single-path tool summaries such as "read src/index.ts".
func toolCardPath(card ToolCard) string {
	if p := strings.TrimSpace(card.Path); p != "" {
		return p
	}
	s := strings.TrimSpace(card.Summary)
	prefix := card.Name + " "
	if strings.HasPrefix(s, prefix) {
		rest := strings.TrimSpace(s[len(prefix):])
		if rest != "" {
			return strings.Fields(rest)[0]
		}
	}
	if card.Name == "read" || card.Name == "write" || card.Name == "edit" {
		if s != "" && !strings.ContainsAny(s, " \t") {
			return s
		}
	}
	return ""
}

// toolBoxTitle renders the first row inside an expanded tool Box, matching Pi
// Core's per-tool renderCall titles (bold toolTitle + accent path).
func toolBoxTitle(card ToolCard, pal Palette) string {
	titleFg := pal.fgToolTitle
	if titleFg == "" {
		titleFg = pal.fgText
	}
	accentFg := pal.fgAccentStream
	if accentFg == "" {
		accentFg = pal.fgText
	}
	switch card.Name {
	case "bash", "powershell":
		cmd := SanitizeTranscriptText(card.Summary)
		if cmd == "" {
			cmd = "$"
		} else if !strings.HasPrefix(cmd, "$") {
			cmd = "$ " + cmd
		}
		return sgrBold + titleFg + cmd + sgrReset
	case "read", "write", "edit", "ls", "grep", "find":
		arg := strings.TrimSpace(card.Path)
		if arg == "" {
			s := SanitizeTranscriptText(card.Summary)
			if strings.HasPrefix(s, card.Name+" ") {
				arg = strings.TrimSpace(s[len(card.Name)+1:])
			} else if s != "" && s != card.Name {
				arg = s
			}
		}
		if arg != "" {
			return sgrBold + titleFg + card.Name + sgrReset + " " + accentFg + arg + sgrReset
		}
		return sgrBold + titleFg + card.Name + sgrReset
	default:
		label := card.Name
		if label == "" {
			label = "tool"
		}
		if s := SanitizeTranscriptText(card.Summary); s != "" && s != label {
			return sgrBold + titleFg + label + sgrReset + " " + pal.fgMuted + s + sgrReset
		}
		return sgrBold + titleFg + label + sgrReset
	}
}

// expandedToolBoxLines renders the interior of Pi Core's Box(1, 1, bgFn):
// top padding row, 1-col padded title row, optional blank separator + 1-col
// padded body rows, and bottom padding row.
func expandedToolBoxLines(card ToolCard, width int, pal Palette) []string {
	bodyW := width - 2
	if bodyW < 8 {
		bodyW = 8
	}
	lines := []string{""}
	for _, wl := range wrapStyled(toolBoxTitle(card, pal), bodyW) {
		lines = append(lines, " "+wl)
	}

	if card.Output != "" {
		lines = append(lines, "")
		switch {
		case IsUnifiedDiff(card.Output):
			for _, dl := range renderDiffLinesWithPalette(card.Output, bodyW, false, pal) {
				lines = append(lines, " "+dl)
			}
		case IsPiLineDiff(card.Output):
			for _, dl := range renderPiLineDiff(card.Output, bodyW, pal) {
				lines = append(lines, " "+dl)
			}
		case (card.Name == "read" || card.Name == "write") && !card.IsError && languageForPath(toolCardPath(card)) != "":
			lang := languageForPath(toolCardPath(card))
			highlighted := highlightCodeWithTokens(lang, strings.TrimSuffix(card.Output, "\n"), pal)
			for _, rawLine := range strings.Split(highlighted, "\n") {
				wrapped := wrapStyled(rawLine, bodyW)
				if len(wrapped) == 0 {
					lines = append(lines, "")
					continue
				}
				for _, wl := range wrapped {
					lines = append(lines, " "+wl)
				}
			}
		default:
			outFg := pal.fgToolOutput
			if outFg == "" {
				outFg = pal.fgMuted
			}
			for _, rawLine := range strings.Split(strings.TrimSuffix(card.Output, "\n"), "\n") {
				wrapped := wrapStyled(outFg+rawLine+sgrReset, bodyW)
				if len(wrapped) == 0 {
					lines = append(lines, "")
					continue
				}
				for _, wl := range wrapped {
					lines = append(lines, " "+wl)
				}
			}
		}
	}

	lines = append(lines, "")
	return lines
}
