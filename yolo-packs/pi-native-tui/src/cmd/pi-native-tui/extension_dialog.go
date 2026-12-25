package main

import (
	"fmt"
	"math"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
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

// layoutDialog draws the top extension dialog as a bordered box and returns
// the terminal cursor position inside it (set only for editor dialogs).
// Caller holds a.mu.
func (a *App) layoutDialog(d dialogEntry, cols, rows int) (string, *tea.Cursor) {
	innerW := maxInt(10, cols-6)
	budget := maxInt(1, rows-4)

	title := d.Request.Title
	if !d.Deadline.IsZero() {
		countdown := fmt.Sprintf("(%ds)", dialogSecondsLeft(d, time.Now()))
		if title == "" {
			title = countdown
		} else {
			title += " " + countdown
		}
	}
	var lines []string
	if title != "" {
		lines = append(lines, wrapLines(strings.Split(title, "\n"), innerW)...)
	}
	if d.Request.Message != "" {
		lines = append(lines, wrapLines(strings.Split(d.Request.Message, "\n"), innerW)...)
	}

	var cur *tea.Cursor
	switch d.Request.Method {
	case "select":
		const hint = "↑↓ navigate  1-9 select  enter select  esc cancel"
		sel := 0
		if n := len(d.Request.Options); n > 0 {
			sel = minInt(maxInt(d.Selected, 0), n-1)
		}
		optLines := make([][]string, len(d.Request.Options))
		for i, opt := range d.Request.Options {
			arrow := "  "
			if i == sel {
				arrow = "→ "
			}
			optLines[i] = dialogOptionLines(fmt.Sprintf("%s%2d) ", arrow, i+1), opt, innerW)
		}
		if len(optLines) > 0 {
			// Reserve one line for the hint and one for a position counter.
			avail := maxInt(1, budget-len(lines)-2)
			start, end := selectWindow(optLines, sel, avail)
			for i := start; i < end; i++ {
				for _, l := range optLines[i] {
					if i == sel {
						l = lipgloss.NewStyle().Foreground(a.palette.AccentFg).Render(l)
					}
					lines = append(lines, l)
				}
			}
			if start > 0 || end < len(optLines) {
				lines = append(lines, fmt.Sprintf("  (%d/%d)", sel+1, len(optLines)))
			}
		}
		lines = append(lines, hint)
	case "confirm":
		lines = append(lines, "[y] Yes  [n] No  (Enter=Yes, Esc=Cancel)")
	case "input":
		lines = append(lines, "> "+d.Input)
	case "editor":
		if d.Editor != nil {
			d.Editor.SetWidth(innerW)
			top := len(lines)
			lines = append(lines, strings.Split(d.Editor.View(), "\n")...)
			if c := d.Editor.Cursor(); c != nil {
				// The box adds a one-column border and padding on the left and a
				// one-row border on top.
				c.X += 2
				c.Y += top + 1
				cur = c
			}
		}
		if d.EditErr != "" {
			lines = append(lines, lipgloss.NewStyle().Foreground(a.palette.WarningFg).Render(d.EditErr))
		}
		lines = append(lines, fmt.Sprintf("enter submit  shift+enter newline  esc cancel  %s external editor", a.kb.label(kbEditorExternal)))
	}
	return renderBox(lines, nil, cols, rows), cur
}
