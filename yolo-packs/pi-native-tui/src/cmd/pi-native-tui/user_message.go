package main

import (
	"strings"
	"unicode"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// userMessageEntry is a sent or replayed user message tracked as a transcript
// block: its normalized source text plus where its rendered rows sit.
type userMessageEntry struct {
	text      string
	startLine int
	lineCount int
}

// normalizeUserMessage prepares raw prompt text for display: escape sequences
// and control characters are removed, tabs become three spaces, and leading and
// trailing whitespace is trimmed. An empty result means nothing is shown.
func normalizeUserMessage(raw string) string {
	s := ansi.Strip(raw)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\t", "   ")
	s = strings.Map(func(r rune) rune {
		if r != '\n' && unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

// renderUserMessageLocked lays out a user message at the given width. Each row
// has one column of left padding, is wrapped to the width minus two, and is
// filled to the full width with UserMessageBg. Text uses UserMessageText at
// regular weight with no prompt prefix. Below three columns the padding is dropped.
func (a *App) renderUserMessageLocked(text string, cols int) []string {
	cols = maxInt(1, cols)
	wrapW, pad := cols, ""
	if cols >= 3 {
		wrapW, pad = cols-2, " "
	}
	style := lipgloss.NewStyle().
		Foreground(a.palette.UserMessageText).
		Background(a.palette.UserMessageBg)
	var out []string
	for _, src := range strings.Split(text, "\n") {
		for _, row := range strings.Split(ansi.Wrap(src, wrapW, " "), "\n") {
			line := pad + row
			if w := ansi.StringWidth(line); w < cols {
				line += strings.Repeat(" ", cols-w)
			}
			out = append(out, style.Render(line))
		}
	}
	return out
}

// appendUserMessageLocked adds a user message as a tracked block below the
// transcript. A blank unshaded line separates it from earlier content (when
// below the welcome header) and another blank unshaded line follows it so
// subsequent activity rows or replies never touch the shaded block; neither
// blank line is part of the tracked block.
func (a *App) appendUserMessageLocked(raw string) {
	text := normalizeUserMessage(raw)
	if text == "" {
		return
	}
	var out []string
	if a.vp.LineCount() > a.welcomeLines {
		out = append(out, "")
	}
	rows := a.renderUserMessageLocked(text, a.cols)
	a.userMessages = append(a.userMessages, &userMessageEntry{
		text:      text,
		startLine: a.vp.LineCount() + len(out),
		lineCount: len(rows),
	})
	out = append(out, rows...)
	out = append(out, "")
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
}

// appendUserPromptLocked records a message the user sent. Text already streamed
// for the current reply stays above it, and the rest of the reply continues below.
func (a *App) appendUserPromptLocked(msg string) {
	a.lastEchoedPrompt = msg
	a.finalizeStreamingLocked()
	a.appendUserMessageLocked(msg)
}
