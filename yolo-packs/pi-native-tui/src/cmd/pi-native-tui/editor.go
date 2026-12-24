package main

import (
	"strings"

	"charm.land/bubbles/v2/textarea"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
)

const (
	editorMaxVisibleLines = 5
	editorPromptWidth     = 2
)

// Editor wraps bubbles/v2/textarea as a soft-wrapping local multi-line editor
// that never blocks on the RPC backend.
type Editor struct {
	ta textarea.Model
}

// NewEditor creates a soft-wrapping local Editor sized to width columns.
func NewEditor(width int) *Editor {
	ta := textarea.New()
	ta.ShowLineNumbers = false
	ta.EndOfBufferCharacter = ' '
	ta.CharLimit = 0
	ta.MaxHeight = editorMaxVisibleLines
	ta.SetVirtualCursor(false)
	ta.SetPromptFunc(editorPromptWidth, func(info textarea.PromptInfo) string {
		if info.LineNumber == 0 {
			return "> "
		}
		return "  "
	})
	styles := textarea.DefaultStyles(true)
	styles.Focused.CursorLine = lipgloss.NewStyle()
	styles.Blurred.CursorLine = lipgloss.NewStyle()
	ta.SetStyles(styles)
	// Alt+Enter submits (or queues a follow-up while streaming), so it is not a newline key.
	ta.KeyMap.InsertNewline.SetKeys("shift+enter", "ctrl+j")
	ta.SetWidth(maxInt(editorPromptWidth+1, width))
	ta.SetHeight(1)
	ta.Focus()

	return &Editor{ta: ta}
}

// Text returns the full editor contents joined by "\n".
func (e *Editor) Text() string {
	return e.ta.Value()
}

// IsEmpty reports whether the editor has no text.
func (e *Editor) IsEmpty() bool {
	return e.ta.Value() == ""
}

// SetText replaces the editor contents and adjusts its visible height.
func (e *Editor) SetText(text string) {
	e.ta.SetValue(text)
	e.syncHeight()
}

// Clear resets the editor to an empty single line.
func (e *Editor) Clear() {
	e.ta.Reset()
	e.syncHeight()
}

// SetDark updates the editor styles for dark or light terminal backgrounds.
func (e *Editor) SetDark(isDark bool) {
	styles := textarea.DefaultStyles(isDark)
	styles.Focused.CursorLine = lipgloss.NewStyle()
	styles.Blurred.CursorLine = lipgloss.NewStyle()
	e.ta.SetStyles(styles)
}

// SetWidth updates the soft-wrap width of the editor.
func (e *Editor) SetWidth(width int) {
	e.ta.SetWidth(maxInt(editorPromptWidth+1, width))
	e.syncHeight()
}

// Height returns the current visible height (1..5 rows).
func (e *Editor) Height() int {
	return maxInt(1, e.ta.Height())
}

// Update forwards a Bubble Tea message to the underlying textarea and adjusts height.
func (e *Editor) Update(msg tea.Msg) tea.Cmd {
	var cmd tea.Cmd
	e.ta, cmd = e.ta.Update(msg)
	e.syncHeight()
	return cmd
}

// View renders the editor lines.
func (e *Editor) View() string {
	return e.ta.View()
}

// Cursor returns the terminal cursor relative to the editor's top-left corner.
func (e *Editor) Cursor() *tea.Cursor {
	return e.ta.Cursor()
}

func (e *Editor) syncHeight() {
	contentWidth := maxInt(1, e.ta.Width()-editorPromptWidth)
	lines := strings.Split(e.ta.Value(), "\n")
	visual := 0
	for _, l := range lines {
		w := lipgloss.Width(l)
		if w == 0 {
			visual++
		} else {
			visual += (w + contentWidth - 1) / contentWidth
		}
		if visual >= editorMaxVisibleLines {
			visual = editorMaxVisibleLines
			break
		}
	}
	if visual < 1 {
		visual = 1
	}
	grew := visual > e.ta.Height()
	e.ta.SetHeight(visual)
	// A multi-line paste can grow the box in one step while the cursor sits on the
	// last line. bubbles only scrolls to keep the cursor visible, so the stale
	// viewport offset would hide the earlier lines. Re-anchor to the end.
	if grew && e.ta.Line() == len(lines)-1 {
		e.ta.MoveToBegin()
		e.ta.MoveToEnd()
	}
}
