package main

import (
	"encoding/json"
	"image/color"
	"strings"
	"time"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// textBlock is a transcript entry that keeps its source text, so a theme change
// or a width change can draw it again. Assistant markdown and compaction or
// branch markers are text blocks; user messages and activity rows have their
// own tracked kinds. Lines occupy [startLine, startLine+lineCount) in the
// viewport. Separator lines around a block are not part of it.
type textBlock struct {
	startLine, lineCount int
	leadingSep           bool
	text                 string
	streaming            bool
	draw                 func(tb *textBlock, cols int) []string
}

// appendTextBlockLocked draws tb and appends it to the viewport. A blank
// separator line goes first when separator is set and content sits below the
// welcome header.
func (a *App) lastViewportLineNonEmptyLocked() bool {
	lines := a.vp.Lines()
	return len(lines) > 0 && lines[len(lines)-1] != ""
}

func (a *App) appendTextBlockLocked(separator bool, tb *textBlock) *textBlock {
	var out []string
	tb.leadingSep = false
	if separator && a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked() {
		out = append(out, "")
		tb.leadingSep = true
	}
	lines := tb.draw(tb, maxInt(1, a.cols))
	tb.startLine = a.vp.LineCount() + len(out)
	tb.lineCount = len(lines)
	out = append(out, lines...)
	a.textBlocks = append(a.textBlocks, tb)
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
	return tb
}

// removeTextBlockLocked removes a previously appended textBlock (such as a
// temporary empty-content assistant error trailer superseded by auto_retry_start).
func (a *App) removeTextBlockLocked(tb *textBlock) {
	if tb == nil {
		return
	}
	idx := -1
	for i, existing := range a.textBlocks {
		if existing == tb {
			idx = i
			break
		}
	}
	if idx < 0 {
		return
	}
	a.textBlocks = append(a.textBlocks[:idx], a.textBlocks[idx+1:]...)
	all := a.vp.Lines()
	if tb.startLine < 0 || tb.startLine+tb.lineCount > len(all) {
		return
	}
	cutFrom := tb.startLine
	if tb.leadingSep && cutFrom > a.welcomeLines && cutFrom-1 < len(all) && all[cutFrom-1] == "" {
		cutFrom--
	}
	oldEnd := tb.startLine + tb.lineCount
	if oldEnd == len(all) {
		a.vp.ApplyMutation(viewport.MutationUpdateTail{ReplaceFrom: cutFrom, Lines: nil})
		if a.search.active {
			a.refreshTranscriptSearchLocked(false)
		}
		return
	}
	delta := cutFrom - oldEnd
	updated := make([]string, 0, len(all)+delta)
	updated = append(updated, all[:cutFrom]...)
	updated = append(updated, all[oldEnd:]...)
	oldTop := a.vp.ScrollTop
	wasFollow := a.vp.FollowEnd
	a.shiftTranscriptAnchorsLocked(cutFrom, oldEnd, delta)
	a.vp.ApplyMutation(viewport.MutationSetLines{Lines: updated})
	if !wasFollow {
		newTop := oldTop
		if oldTop >= oldEnd {
			newTop += delta
		} else if oldTop > cutFrom {
			newTop = cutFrom
		}
		a.vp.ScrollTo(maxInt(0, newTop), a.computeViewportHeightLocked(), true)
	}
	if a.search.active {
		a.refreshTranscriptSearchLocked(false)
	}
}

// shiftTranscriptAnchorsLocked shifts tracked block anchors, hover, and
// selection after replacing viewport lines [cutFrom, oldEnd) by delta lines.
func (a *App) shiftTranscriptAnchorsLocked(cutFrom, oldEnd, delta int) {
	if delta == 0 {
		return
	}
	for _, g := range a.activityGroups {
		if g.startLine >= oldEnd {
			g.startLine += delta
		}
	}
	for _, e := range a.semanticEntries {
		if e.startLine >= oldEnd {
			e.startLine += delta
		}
	}
	for _, u := range a.userMessages {
		if u.startLine >= oldEnd {
			u.startLine += delta
		}
	}
	for _, tb := range a.textBlocks {
		if tb.startLine >= oldEnd {
			tb.startLine += delta
		}
	}
	if a.hoverActive {
		if a.hoverLine >= oldEnd {
			a.hoverLine += delta
		} else if a.hoverLine >= cutFrom {
			a.clearHoverLocked()
		}
		if a.hoverSpanEnd > a.hoverSpanStart {
			if a.hoverSpanStart >= oldEnd {
				a.hoverSpanStart += delta
				a.hoverSpanEnd += delta
			} else if a.hoverSpanEnd > cutFrom {
				a.clearHoverLocked()
			}
		}
	}
	if a.hasSelection && !a.selScreenMode {
		selA, selB := normalizeSelection(a.selStart, a.selEnd)
		if selB.Line >= cutFrom && selA.Line < oldEnd {
			a.hasSelection = false
			a.selecting = false
		} else {
			if a.selStart.Line >= oldEnd {
				a.selStart.Line += delta
			}
			if a.selEnd.Line >= oldEnd {
				a.selEnd.Line += delta
			}
		}
	}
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
		PaddingX:  1,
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

// needsLeadingBlankLineLocked reports whether appending a new transcript block
// should insert a leading blank separator line (i.e. there is already content
// below the welcome header and the last line is non-empty).
func (a *App) needsLeadingBlankLineLocked() bool {
	if a.vp.LineCount() <= a.welcomeLines {
		return false
	}
	lines := a.vp.Lines()
	if len(lines) == 0 {
		return false
	}
	return strings.TrimSpace(ansi.Strip(lines[len(lines)-1])) != ""
}

// appendTranscriptNoticeLocked appends a warning/error/info notification directly
// into the scrollable transcript (matching Pi Core's showWarning/showError/showStatus),
// so warnings like MCP/yolo notices scroll naturally and are never glued above the editor.
func (a *App) appendTranscriptNoticeLocked(text, level string) {
	trimmed := strings.TrimRight(text, "\n")
	if strings.TrimSpace(trimmed) == "" {
		return
	}
	var fg color.Color
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "warning", "warn":
		fg = a.palette.WarningFg
	case "error", "err":
		fg = a.palette.ErrorFg
	default:
		fg = footerDimFg(a.palette)
	}
	if fg == nil {
		fg = footerDimFg(a.palette)
	}
	style := lipgloss.NewStyle().Foreground(fg)
	cols := maxInt(1, a.cols)
	wrapW, pad := cols, ""
	if cols >= 3 {
		wrapW, pad = cols-2, " "
	}
	var out []string
	if a.needsLeadingBlankLineLocked() {
		out = append(out, "")
	}
	for _, rawLine := range strings.Split(trimmed, "\n") {
		if strings.TrimSpace(rawLine) == "" {
			out = append(out, "")
			continue
		}
		// Preserve leading indentation (e.g. "  atlassian: needs sign-in") after the 1-col margin.
		indentLen := len(rawLine) - len(strings.TrimLeft(rawLine, " \t"))
		indent := rawLine[:indentLen]
		body := rawLine[indentLen:]
		avail := maxInt(1, wrapW-ansi.StringWidth(indent))
		for _, wrapped := range wrapNotifyLines(body, avail, 1000) {
			out = append(out, pad+style.Render(indent+wrapped))
		}
	}
	if len(out) > 0 {
		a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
	}
}

// formatLifecycleDivider wraps a session boundary label in subtle horizontal
// rules ("─── <label> ───") and clamps it to cols, matching session-lifecycle.ts.
func formatLifecycleDivider(line string, cols int) string {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || cols <= 0 {
		return ""
	}
	if !strings.HasPrefix(trimmed, "─── ") {
		trimmed = "─── " + trimmed + " ───"
	}
	return ansi.Truncate(trimmed, cols, "")
}

func (a *App) drawLifecycleMarkerLocked(tb *textBlock, cols int) []string {
	divider := formatLifecycleDivider(tb.text, maxInt(1, cols))
	return []string{lipgloss.NewStyle().Foreground(footerDimFg(a.palette)).Render(divider)}
}

// appendLifecycleMarkerLocked appends a session boundary marker (such as
// "─── Resumed at ... ───") at column 0 in the theme's dim foreground,
// separated from preceding transcript content by one blank row, matching
// Pi Core's session-lifecycle.ts renderer. Repeated "resumed" markers for the
// same session are deduplicated so loading session-lifecycle.ts alongside
// native hydration only prints one line.
func (a *App) appendLifecycleMarkerLocked(line, action string) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return
	}
	if action == "resumed" && a.resumedMarkerShown && a.resumedMarkerSessionID == a.sessionState.SessionID {
		return
	}
	a.appendTextBlockLocked(a.needsLeadingBlankLineLocked(), &textBlock{
		text: trimmed,
		draw: a.drawLifecycleMarkerLocked,
	})
	if action == "resumed" {
		a.resumedMarkerShown = true
		a.resumedMarkerSessionID = a.sessionState.SessionID
	}
}

// extractPreHydrationResumeMarker removes any early "Resumed at ..." line from
// preLines (emitted by session-lifecycle.ts before startup hydration finished),
// returning the marker text and the remaining lines without orphaned blank edges.
func extractPreHydrationResumeMarker(preLines []string) (string, []string) {
	var marker string
	kept := make([]string, 0, len(preLines))
	for _, line := range preLines {
		plain := strings.TrimSpace(ansi.Strip(line))
		unwrapped := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(plain, "─── "), " ───"))
		if strings.HasPrefix(unwrapped, "Resumed at ") {
			if marker == "" {
				marker = unwrapped
			}
			continue
		}
		kept = append(kept, line)
	}
	for len(kept) > 0 && strings.TrimSpace(ansi.Strip(kept[0])) == "" {
		kept = kept[1:]
	}
	return marker, kept
}

func formatLifecycleMarker(action string, at time.Time) string {
	var label string
	switch action {
	case "started":
		label = "Started"
	case "resumed":
		label = "Resumed"
	case "forked":
		label = "Forked"
	default:
		return ""
	}
	return label + " at " + at.Local().Format("Jan 2, 2006, 3:04:05 PM MST")
}

func formatSessionLifecycleEntryWithAction(customType string, raw json.RawMessage) (string, string) {
	if customType != "session-lifecycle-v1" || len(raw) == 0 {
		return "", ""
	}
	var facts struct {
		Version int    `json:"version"`
		Action  string `json:"action"`
		At      int64  `json:"at"`
	}
	if err := json.Unmarshal(raw, &facts); err != nil || facts.Version != 1 || facts.At <= 0 {
		return "", ""
	}
	return formatLifecycleMarker(facts.Action, time.UnixMilli(facts.At)), facts.Action
}

func extractRawMessageText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var asStr string
	if err := json.Unmarshal(raw, &asStr); err == nil {
		return strings.TrimSpace(asStr)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err == nil {
		var parts []string
		for _, b := range blocks {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.TrimSpace(strings.Join(parts, "\n"))
	}
	return ""
}

// formatCompactRetryError formats a transient model/stream error into a concise
// one-line description for the foreground auto-retry activity row, matching Pi Core.
func formatCompactRetryError(errorMessage string) string {
	trimmed := strings.TrimSpace(errorMessage)
	if trimmed == "" {
		return "Transient provider error"
	}
	compacted := strings.Join(strings.Fields(formatCompactProviderError(trimmed)), " ")
	if compacted == "" {
		return "Transient provider error"
	}
	return compacted
}

// isEmptyAssistantErrorMessage reports whether msg is a failed assistant turn
// with no visible text, reasoning, or tool calls.
func isEmptyAssistantErrorMessage(msg rpc.TranscriptMessage) bool {
	if msg.Role != "assistant" || msg.StopReason != "error" {
		return false
	}
	if strings.TrimSpace(msg.Text) != "" {
		return false
	}
	for _, b := range msg.Blocks {
		switch b.Type {
		case "text":
			if strings.TrimSpace(b.Text) != "" {
				return false
			}
		case "thinking":
			if b.Redacted || strings.TrimSpace(b.Thinking) != "" {
				return false
			}
		case "toolCall":
			return false
		}
	}
	return true
}
