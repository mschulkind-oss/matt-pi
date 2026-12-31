package main

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// Long-input fold thresholds and preview size, matching Pi Core's
// user-message.ts. A message folds when it has more than userFoldMaxLines lines
// or more than userFoldMaxCodePoints code points.
const (
	userFoldMaxLines      = 20
	userFoldMaxCodePoints = 2000
	userFoldPreviewLines  = 5
	userFoldPreviewPoints = 500
	sgrResetSeq           = "\x1b[0m"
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
	s = strings.ReplaceAll(s, "\r", "\n")
	s = strings.ReplaceAll(s, "\t", "   ")
	s = strings.Map(func(r rune) rune {
		if r != '\n' && unicode.IsControl(r) {
			return -1
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

// foldUserMessage returns what to show for a long message: a five-line,
// 500-code-point preview and a hint naming the expand key. A message within the
// thresholds is returned unchanged with folded false. The canonical text is never
// changed; only the display is folded.
func foldUserMessage(text, expandKey string) (shown, hint string, folded bool) {
	lines := strings.Count(text, "\n") + 1
	points := utf8.RuneCountInString(text)
	if lines <= userFoldMaxLines && points <= userFoldMaxCodePoints {
		return text, "", false
	}
	parts := strings.Split(text, "\n")
	if len(parts) > userFoldPreviewLines {
		parts = parts[:userFoldPreviewLines]
	}
	shown = strings.Join(parts, "\n")
	if rs := []rune(shown); len(rs) > userFoldPreviewPoints {
		shown = string(rs[:userFoldPreviewPoints]) + "…"
	}
	hint = fmt.Sprintf("long input folded · %d lines, %d chars · %s to expand", lines, points, expandKey)
	return shown, hint, true
}

// userMessagesExpandedLocked reports whether long user messages show in full.
// It follows the global expand state that Ctrl+O toggles, as Pi Core's
// user messages follow toolOutputExpanded.
func (a *App) userMessagesExpandedLocked() bool {
	return a.activityMode == activityFull
}

// fillUserRow pads one styled row to cols with the user background and default
// foreground. Every SGR reset inside the row re-applies both so neither the
// shaded background nor the user text color drops after an inline Markdown span.
func fillUserRow(row, pad, bg, fg string, cols int) string {
	base := bg + fg
	line := pad + strings.ReplaceAll(row, sgrResetSeq, sgrResetSeq+base)
	if w := ansi.StringWidth(line); w < cols {
		line += strings.Repeat(" ", cols-w)
	}
	return base + line + sgrResetSeq
}

// renderUserMessageLocked lays out a user message at the given width. The body
// is Markdown in UserMessageText over UserMessageBg. Each row has one column of
// left padding (dropped below three columns), is wrapped to the width minus two,
// and is filled to the full width with UserMessageBg. A long message shows a
// preview and a dim hint unless expanded is true.
func (a *App) renderUserMessageLocked(text string, cols int, expanded bool) []string {
	cols = maxInt(1, cols)
	wrapW, pad := cols, ""
	if cols >= 3 {
		wrapW, pad = cols-2, " "
	}
	shown, hint, folded := text, "", false
	if !expanded {
		shown, hint, folded = foldUserMessage(text, strings.ToLower(a.kb.label(kbToolsExpand)))
	}
	bg, _ := theme.BgSGR(a.palette.UserMessageBg)
	fg, _ := theme.FgSGR(a.palette.UserMessageText)
	muted, _ := theme.FgSGR(a.palette.MutedFg)
	var out []string
	for _, row := range markdown.Render(shown, markdown.Options{
		Width:      wrapW,
		Light:      !a.palette.IsDark,
		Tokens:     a.palette.Tokens,
		Foreground: a.palette.UserMessageText,
	}) {
		out = append(out, fillUserRow(row, pad, bg, fg, cols))
	}
	if folded {
		for _, row := range strings.Split(ansi.Wrap(hint, wrapW, ""), "\n") {
			out = append(out, fillUserRow(muted+row+sgrResetSeq, pad, bg, fg, cols))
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
	if a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked() {
		out = append(out, "")
	}
	rows := a.renderUserMessageLocked(text, a.cols, a.userMessagesExpandedLocked())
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
