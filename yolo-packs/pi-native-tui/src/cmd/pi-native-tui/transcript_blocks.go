package main

import (
	"charm.land/lipgloss/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// textBlock is a transcript entry that keeps its source text, so a theme change
// or a width change can draw it again. Assistant markdown and compaction or
// branch markers are text blocks; user messages and activity rows have their
// own tracked kinds. Lines occupy [startLine, startLine+lineCount) in the
// viewport. Separator lines around a block are not part of it.
type textBlock struct {
	startLine, lineCount int
	text                 string
	streaming            bool
	draw                 func(tb *textBlock, cols int) []string
}

// appendTextBlockLocked draws tb and appends it to the viewport. A blank
// separator line goes first when separator is set and content sits below the
// welcome header.
func (a *App) appendTextBlockLocked(separator bool, tb *textBlock) *textBlock {
	var out []string
	if separator && a.vp.LineCount() > a.welcomeLines {
		out = append(out, "")
	}
	lines := tb.draw(tb, maxInt(1, a.cols))
	tb.startLine = a.vp.LineCount() + len(out)
	tb.lineCount = len(lines)
	out = append(out, lines...)
	a.textBlocks = append(a.textBlocks, tb)
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
	return tb
}

// refreshTextBlockLocked redraws tb from its current source. A block at the end
// of the transcript is replaced in place; any other block triggers a full
// transcript re-render, which keeps every tracked block and the scroll anchor.
func (a *App) refreshTextBlockLocked(tb *textBlock) {
	lines := tb.draw(tb, maxInt(1, a.cols))
	if tb.startLine+tb.lineCount == a.vp.LineCount() {
		a.vp.ApplyMutation(viewport.MutationUpdateTail{ReplaceFrom: tb.startLine, Lines: lines})
		tb.lineCount = len(lines)
		return
	}
	a.rerenderTranscriptLocked(false)
}

// drawMarkdownLocked renders a block's source as Markdown with the active theme.
func (a *App) drawMarkdownLocked(tb *textBlock, cols int) []string {
	return markdown.Render(tb.text, markdown.Options{
		Width:     cols,
		Streaming: tb.streaming,
		Light:     !a.palette.IsDark,
		Tokens:    a.palette.Tokens,
	})
}

// drawMarkerLocked draws a compaction or branch marker label in the theme's
// borderAccent color, falling back to the muted color.
func (a *App) drawMarkerLocked(tb *textBlock, _ int) []string {
	fg := a.palette.MutedFg
	if a.palette.Tokens.BorderAccent != nil {
		fg = a.palette.Tokens.BorderAccent
	}
	return []string{lipgloss.NewStyle().Foreground(fg).Render("── " + tb.text + " ──")}
}
