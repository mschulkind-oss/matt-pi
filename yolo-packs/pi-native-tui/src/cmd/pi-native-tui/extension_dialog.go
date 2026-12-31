package main

import (
	"fmt"
	"image/color"
	"math"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const (
	// dialogMaxOptions caps how many select options show at once.
	dialogMaxOptions = 10
	// dialogCountdownTick is how often a timed dialog redraws its seconds left.
	dialogCountdownTick = 250 * time.Millisecond
)

// dialogCountdownTickMsg drives the countdown of timed extension dialogs.
type dialogCountdownTickMsg struct{}

// dialogDeadline returns when a request's timeout ends, or the zero time when
// the request has none. Pi sends timeout in milliseconds. Editor dialogs have
// no timeout in Pi.
func dialogDeadline(req rpc.UIRequest, now time.Time) time.Time {
	if req.Timeout <= 0 || req.Method == "editor" {
		return time.Time{}
	}
	return now.Add(time.Duration(req.Timeout) * time.Millisecond)
}

// dialogSecondsLeft returns the seconds until d's deadline, rounded up and
// never below one while the dialog is open.
func dialogSecondsLeft(d dialogEntry, now time.Time) int {
	secs := int(math.Ceil(d.Deadline.Sub(now).Seconds()))
	return maxInt(1, secs)
}

// expireDialogsLocked removes every timed dialog whose deadline has passed,
// matching each by request id, and sends each one a cancelled response, the
// same answer Esc gives. Caller holds a.mu.
func (a *App) expireDialogsLocked(now time.Time) {
	var expired []string
	kept := a.dialogs[:0]
	for _, d := range a.dialogs {
		if !d.Deadline.IsZero() && !now.Before(d.Deadline) {
			expired = append(expired, d.Request.ID)
			continue
		}
		kept = append(kept, d)
	}
	a.dialogs = kept
	if len(expired) > 0 {
		a.syncViewportHeightLocked()
	}
	for _, id := range expired {
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendUIResponseCancelled(id)
			}
		})
	}
}

// maybeStartDialogTickLocked returns the countdown tick when an open dialog
// has a deadline and no tick is already pending. Caller holds a.mu.
func (a *App) maybeStartDialogTickLocked() tea.Cmd {
	if a.dialogTickOn {
		return nil
	}
	for _, d := range a.dialogs {
		if !d.Deadline.IsZero() {
			a.dialogTickOn = true
			return tea.Tick(dialogCountdownTick, func(time.Time) tea.Msg { return dialogCountdownTickMsg{} })
		}
	}
	return nil
}

// dialogOptionLines lays out one select option. The first line starts with
// marker (the arrow and the number); every other line, whether it comes from a
// newline in the option string or from wrapping, is indented to line up with
// the label.
func dialogOptionLines(marker string, label string, width int) []string {
	indent := strings.Repeat(" ", lipgloss.Width(marker))
	textW := maxInt(1, width-len(indent))
	var out []string
	for i, l := range strings.Split(label, "\n") {
		for j, w := range wrapLines([]string{l}, textW) {
			prefix := indent
			if i == 0 && j == 0 {
				prefix = marker
			}
			out = append(out, prefix+w)
		}
	}
	return out
}

// selectWindow picks the contiguous run of options to draw: it always holds
// the selected option, stops at dialogMaxOptions, and stops before the lines
// would exceed budget. It returns the half-open range [start, end).
func selectWindow(optLines [][]string, sel, budget int) (int, int) {
	start, end := sel, sel+1
	used := len(optLines[sel])
	for {
		grew := false
		if end < len(optLines) && end-start < dialogMaxOptions && used+len(optLines[end]) <= budget {
			used += len(optLines[end])
			end++
			grew = true
		}
		if start > 0 && end-start < dialogMaxOptions && used+len(optLines[start-1]) <= budget {
			start--
			used += len(optLines[start])
			grew = true
		}
		if !grew {
			return start, end
		}
	}
}

// dialogOuterBorderColor returns Pi Core's DynamicBorder color ("border" token).
func dialogOuterBorderColor(pal ThemePalette) color.Color {
	if pal.EditorBorderFg != nil {
		return pal.EditorBorderFg
	}
	if pal.Tokens.Border != nil {
		return pal.Tokens.Border
	}
	return pal.BorderFg
}

// dialogInnerBorderColor returns Pi Core's getEditorTheme().borderColor ("borderMuted" token).
func dialogInnerBorderColor(pal ThemePalette) color.Color {
	if pal.Tokens.BorderMuted != nil {
		return pal.Tokens.BorderMuted
	}
	return pal.BorderFg
}

// dialogTextStyle returns Pi Core's theme.fg("text", ...) style.
func dialogTextStyle(pal ThemePalette) lipgloss.Style {
	if pal.Tokens.Text != nil {
		return lipgloss.NewStyle().Foreground(pal.Tokens.Text)
	}
	return lipgloss.NewStyle()
}

// dialogInputLine renders Pi Core's Input line: "> " plus the visible slice of
// input with a reverse-video cursor cell at cursorBack runes from the end. It
// returns the line and the cursor's display column.
func dialogInputLine(input string, cursorBack int, cols int) (string, int) {
	const prompt = "> "
	avail := cols - 2
	if avail <= 0 {
		return truncateToWidth(prompt, cols), 0
	}
	runes := []rune(input)
	pos := singleLineCursorPos(runes, cursorBack)
	if pos == len(runes) {
		visible := input
		if ansi.StringWidth(visible) >= avail {
			scrollW := avail - 1
			if scrollW <= 0 {
				visible = ""
			} else {
				total := ansi.StringWidth(visible)
				visible = ansi.Cut(visible, maxInt(0, total-scrollW), total)
			}
		}
		return prompt + visible + inlineCursor(), 2 + ansi.StringWidth(visible)
	}
	before := string(runes[:pos])
	curCh := string(runes[pos : pos+1])
	after := string(runes[pos+1:])
	beforeW := ansi.StringWidth(before)
	curW := maxInt(1, ansi.StringWidth(curCh))
	scrollStart := 0
	if beforeW+curW > avail {
		scrollStart = beforeW + curW - avail
	}
	visBefore := ansi.Cut(before, scrollStart, beforeW)
	rem := maxInt(0, avail-ansi.StringWidth(visBefore)-curW)
	visAfter := ansi.Cut(after, 0, rem)
	return prompt + visBefore + "\x1b[7m" + curCh + "\x1b[27m" + visAfter, 2 + ansi.StringWidth(visBefore)
}

// layoutDialogLines draws the top extension dialog inline in place of the
// editor, matching Pi Core's ExtensionSelectorComponent, ExtensionInputComponent,
// and ExtensionEditorComponent. It returns at most maxLines lines (each at most
// cols cells wide) and the terminal cursor position relative to row 0 of the
// returned slice (set for input and editor dialogs). Caller holds a.mu.
func (a *App) layoutDialogLines(d dialogEntry, cols, maxLines int) ([]string, *tea.Cursor) {
	if cols <= 0 || maxLines <= 0 {
		return nil, nil
	}
	pal := a.palette
	outerBorder := dialogOuterBorderColor(pal)
	textW := maxInt(1, cols-2)

	title := d.Request.Title
	if !d.Deadline.IsZero() {
		countdown := fmt.Sprintf("(%ds)", dialogSecondsLeft(d, time.Now()))
		if title == "" {
			title = countdown
		} else {
			title += " " + countdown
		}
	}

	var cur *tea.Cursor
	var curLine *inlineLine
	var items []inlineLine

	addTitleLines := func(raw string, bold bool) {
		if raw == "" {
			return
		}
		style := lipgloss.NewStyle().Foreground(pal.AccentFg)
		if bold {
			style = style.Bold(true)
		}
		for _, l := range wrapLines(strings.Split(raw, "\n"), textW) {
			items = append(items, inlineLine{text: " " + style.Render(l), kind: inlineChrome})
		}
	}

	switch d.Request.Method {
	case "select", "confirm":
		options := d.Request.Options
		if d.Request.Method == "confirm" {
			options = []string{"Yes", "No"}
		}
		items = append(items, inlineRule(outerBorder, cols), inlineBlankLine())
		addTitleLines(title, true)
		if d.Request.Message != "" {
			addTitleLines(d.Request.Message, true)
		}
		items = append(items, inlineBlankLine())

		sel := 0
		if n := len(options); n > 0 {
			sel = minInt(maxInt(d.Selected, 0), n-1)
		}
		optTextW := maxInt(1, textW-2) // reserve 2 cols for "→ " or "  "
		optLines := make([][]string, len(options))
		for i, opt := range options {
			optLines[i] = dialogOptionLines(fmt.Sprintf("%d) ", i+1), opt, optTextW)
		}
		if len(optLines) > 0 {
			// Fixed chrome around options: items so far + trailing blank + hint + blank + bottom rule,
			// plus 1 line reserved for a scroll position counter if truncated.
			chromeAfter := 4
			avail := maxInt(1, maxLines-len(items)-chromeAfter-1)
			start, end := selectWindow(optLines, sel, avail)
			accentStyle := lipgloss.NewStyle().Foreground(pal.AccentFg)
			unselectedStyle := dialogTextStyle(pal)
			for i := start; i < end; i++ {
				for j, l := range optLines[i] {
					var rendered string
					if i == sel {
						prefix := "  "
						if j == 0 {
							prefix = "→ "
						}
						rendered = " " + accentStyle.Render(prefix+l)
					} else {
						rendered = "   " + unselectedStyle.Render(l)
					}
					items = append(items, inlineLine{text: rendered, selected: i == sel})
				}
			}
			if start > 0 || end < len(optLines) {
				scrollInfo := fmt.Sprintf("  (%d/%d)", sel+1, len(optLines))
				items = append(items, inlineMutedLine(pal, scrollInfo))
			}
		}
		hint := " " +
			inlineKeyHint(pal, "↑↓", "navigate") + "  " +
			inlineKeyHint(pal, "1-9", "select") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.select.confirm"), "select") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.select.cancel"), "cancel")
		items = append(items, inlineBlankLine(), inlineText(hint), inlineBlankLine(), inlineRule(outerBorder, cols))

	case "input":
		items = append(items, inlineRule(outerBorder, cols), inlineBlankLine())
		addTitleLines(title, false)
		if d.Request.Message != "" {
			addTitleLines(d.Request.Message, false)
		}
		items = append(items, inlineBlankLine())
		line, curX := dialogInputLine(d.Input, d.InputCursorBack, cols)
		items = append(items, inlineLine{text: line, selected: true})
		cur = tea.NewCursor(curX, len(items)-1)
		curLine = &items[len(items)-1]
		hint := " " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.select.confirm"), "submit") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.select.cancel"), "cancel")
		items = append(items, inlineBlankLine(), inlineText(hint), inlineBlankLine(), inlineRule(outerBorder, cols))

	case "editor":
		innerBorder := dialogInnerBorderColor(pal)
		items = append(items, inlineRule(outerBorder, cols), inlineBlankLine())
		addTitleLines(title, false)
		if d.Request.Message != "" {
			addTitleLines(d.Request.Message, false)
		}
		items = append(items, inlineBlankLine(), inlineRule(innerBorder, cols))
		if d.Editor != nil {
			d.Editor.SetWidth(cols)
			edStart := len(items)
			edLines := strings.Split(d.Editor.ViewWithCursor(true), "\n")
			c := d.Editor.Cursor()
			for i, l := range edLines {
				isCur := c != nil && i == c.Y
				items = append(items, inlineLine{text: l, selected: isCur})
			}
			if c != nil {
				c.Y += edStart
				cur = c
				if c.Y >= 0 && c.Y < len(items) {
					curLine = &items[c.Y]
				}
			}
		}
		items = append(items, inlineRule(innerBorder, cols))
		if d.EditErr != "" {
			warnStyle := lipgloss.NewStyle().Foreground(pal.WarningFg)
			for _, l := range wrapLines(strings.Split(d.EditErr, "\n"), textW) {
				items = append(items, inlineLine{text: " " + warnStyle.Render(l)})
			}
		}
		hint := " " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.input.submit"), "submit") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.input.newLine"), "newline") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, "tui.select.cancel"), "cancel") + "  " +
			inlineKeyHint(pal, inlineKeyText(a.kb, kbEditorExternal), "external editor")
		items = append(items, inlineBlankLine(), inlineText(hint), inlineBlankLine(), inlineRule(outerBorder, cols))
	}

	// Shrink gracefully when the terminal is very short, keeping the selected/cursor row visible.
	if len(items) > maxLines {
		items = dropInlineKind(items, inlineBlank, maxLines)
		items = dropInlineKind(items, inlineChrome, maxLines)
		items = keepSelectedInline(items, maxLines)
		if cur != nil && curLine != nil {
			// Recompute cursor Y after dropping lines above it.
			cur.Y = -1
			for i, l := range items {
				if l.selected {
					cur.Y = i
					break
				}
			}
			if cur.Y < 0 {
				cur = nil
			}
		}
	}

	out := make([]string, len(items))
	for i, l := range items {
		out[i] = truncateToWidth(l.text, cols)
	}
	return out, cur
}

// layoutDialog draws the top extension dialog inline as newline-joined rows and
// returns the terminal cursor position inside it. Caller holds a.mu.
func (a *App) layoutDialog(d dialogEntry, cols, rows int) (string, *tea.Cursor) {
	lines, cur := a.layoutDialogLines(d, cols, rows)
	return strings.Join(lines, "\n"), cur
}
