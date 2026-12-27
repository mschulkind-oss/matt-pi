package main

import (
	"strings"

	"charm.land/bubbles/v2/textarea"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/rivo/uniseg"
)

const (
	editorMaxVisibleLines = 5
	editorPromptWidth     = 0
	editorMaxHistory      = 200
)

// Editor wraps bubbles/v2/textarea as a soft-wrapping local multi-line editor
// that never blocks on the RPC backend.
type Editor struct {
	ta           textarea.Model
	history      []string
	historyIdx   int
	historyDraft string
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
		return ""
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

	return &Editor{ta: ta, historyIdx: -1}
}

// newDialogEditor creates the multi-line field of an editor dialog, filled from
// text. It has no history or autocomplete. Its text is not capped at the
// prompt's line limit: the field shows up to editorMaxVisibleLines rows and
// scrolls, so typed lines past the fifth are kept.
func newDialogEditor(width int, text string) *Editor {
	e := NewEditor(width)
	e.ta.MaxHeight = 0
	e.SetText(text)
	return e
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
	e.historyIdx = -1
	e.historyDraft = ""
	e.syncHeight()
}

// History returns a copy of recorded prompts from oldest to newest.
func (e *Editor) History() []string {
	out := make([]string, len(e.history))
	copy(out, e.history)
	return out
}

// AddToHistory records a submitted prompt for Up/Down history recall.
func (e *Editor) AddToHistory(text string) {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return
	}
	if n := len(e.history); n > 0 && e.history[n-1] == text {
		e.historyIdx = -1
		e.historyDraft = ""
		return
	}
	e.history = append(e.history, text)
	if len(e.history) > editorMaxHistory {
		e.history = e.history[len(e.history)-editorMaxHistory:]
	}
	e.historyIdx = -1
	e.historyDraft = ""
}

// HistoryUp recalls the previous prompt when the cursor is on the first line
// (or already browsing history). Returns true if the key was consumed.
func (e *Editor) HistoryUp() bool {
	if len(e.history) == 0 {
		return false
	}
	if e.historyIdx < 0 {
		if e.ta.Line() > 0 {
			return false
		}
		e.historyDraft = e.ta.Value()
		e.historyIdx = len(e.history) - 1
	} else if e.historyIdx > 0 {
		e.historyIdx--
	}
	e.ta.SetValue(e.history[e.historyIdx])
	e.ta.CursorEnd()
	e.syncHeight()
	return true
}

// HistoryDown moves forward in prompt history (restoring the unsent draft
// when stepping past the newest entry) when browsing history on the last line.
func (e *Editor) HistoryDown() bool {
	if e.historyIdx < 0 || e.ta.Line() < e.ta.LineCount()-1 {
		return false
	}
	if e.historyIdx < len(e.history)-1 {
		e.historyIdx++
		e.ta.SetValue(e.history[e.historyIdx])
	} else {
		e.historyIdx = -1
		e.ta.SetValue(e.historyDraft)
		e.historyDraft = ""
	}
	e.ta.CursorEnd()
	e.syncHeight()
	return true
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
	prev := e.ta.Value()
	var cmd tea.Cmd
	e.ta, cmd = e.ta.Update(msg)
	if e.ta.Value() != prev {
		e.historyIdx = -1
	}
	e.syncHeight()
	return cmd
}

// View renders the editor lines, painting the cursor cell inverted (\x1b[7m...\x1b[27m)
// to match Pi Core's editor cursor cell when focused.
func (e *Editor) View() string {
	return e.ViewWithCursor(true)
}

// ViewWithCursor renders the editor lines, painting the inverted cursor cell
// only when showCursor is true and the editor is focused.
func (e *Editor) ViewWithCursor(showCursor bool) string {
	raw := e.ta.View()
	if !showCursor {
		return raw
	}
	cur := e.ta.Cursor()
	if cur == nil {
		return raw
	}
	lines := strings.Split(raw, "\n")
	if cur.Y < 0 || cur.Y >= len(lines) {
		return raw
	}
	lines[cur.Y] = paintInvertedCursorCell(lines[cur.Y], cur.X)
	return strings.Join(lines, "\n")
}

// paintInvertedCursorCell wraps the grapheme cell at display column col in SGR
// reverse video (\x1b[7m...\x1b[27m), matching Pi Core's editor fake cursor.
func paintInvertedCursorCell(line string, col int) string {
	if col < 0 {
		col = 0
	}
	lineWidth := ansi.StringWidth(line)
	if col >= lineWidth {
		return line + strings.Repeat(" ", col-lineWidth) + "\x1b[7m \x1b[27m"
	}
	cellWidth := graphemeWidthAtColumn(ansi.Strip(line), col)
	if cellWidth <= 0 {
		cellWidth = 1
	}
	before := ansi.Cut(line, 0, col)
	cell := ansi.Strip(ansi.Cut(line, col, col+cellWidth))
	if cell == "" {
		cell = " "
	}
	after := ansi.Cut(line, col+cellWidth, lineWidth)
	return before + "\x1b[7m" + cell + "\x1b[27m" + after
}

func graphemeWidthAtColumn(plain string, targetCol int) int {
	col := 0
	gr := uniseg.NewGraphemes(plain)
	for gr.Next() {
		w := gr.Width()
		if w <= 0 {
			continue
		}
		if col <= targetCol && targetCol < col+w {
			return w
		}
		col += w
		if col > targetCol {
			break
		}
	}
	return 1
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
