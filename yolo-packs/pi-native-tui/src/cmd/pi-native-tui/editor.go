package main

import (
	"strings"
	"unicode"

	"charm.land/bubbles/v2/textarea"
	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/rivo/uniseg"
)

const (
	editorMinMaxVisibleLines = 5
	editorMaxVisibleLines    = 10
	editorPromptWidth        = 0
	editorMaxHistory         = 200
	editorUndoLimit          = 1000
)

type editorActionKind uint8

const (
	editorActionNone editorActionKind = iota
	editorActionKill
	editorActionYank
	editorActionTypeWord
)

type editorJumpDir uint8

const (
	editorJumpNone editorJumpDir = iota
	editorJumpForward
	editorJumpBackward
)

type editorSnapshot struct {
	text string
	row  int
	col  int
}

type editorKillRing struct {
	ring []string
}

func (k *editorKillRing) push(text string, prepend, accumulate bool) {
	if text == "" {
		return
	}
	if accumulate && len(k.ring) > 0 {
		last := k.ring[len(k.ring)-1]
		if prepend {
			k.ring[len(k.ring)-1] = text + last
		} else {
			k.ring[len(k.ring)-1] = last + text
		}
		return
	}
	k.ring = append(k.ring, text)
}

func (k *editorKillRing) peek() (string, bool) {
	if len(k.ring) == 0 {
		return "", false
	}
	return k.ring[len(k.ring)-1], true
}

func (k *editorKillRing) rotate() {
	if len(k.ring) <= 1 {
		return
	}
	last := k.ring[len(k.ring)-1]
	copy(k.ring[1:], k.ring[:len(k.ring)-1])
	k.ring[0] = last
}

// Editor wraps bubbles/v2/textarea as a soft-wrapping local multi-line editor
// that never blocks on the RPC backend.
type Editor struct {
	ta              textarea.Model
	kb              *keybindingTable
	maxVisibleLines int
	history         []string
	historyIdx      int
	historyDraft    string
	killRing        editorKillRing
	undoStack       []editorSnapshot
	lastAction      editorActionKind
	jumpMode        editorJumpDir
}

// editorMaxVisibleForRows returns the editor's visible box line cap for a
// terminal of rows height: 30% of terminal rows, clamped to [5, 10].
func editorMaxVisibleForRows(rows int) int {
	if rows <= 0 {
		return editorMaxVisibleLines
	}
	return minInt(editorMaxVisibleLines, maxInt(editorMinMaxVisibleLines, rows*30/100))
}

// normalizePasteLineEndings converts CRLF (\r\n) and bare CR (\r) to LF (\n)
// so bracketed pastes from tmux/Ghostty/macOS/Windows expand into clean lines.
func normalizePasteLineEndings(s string) string {
	if !strings.ContainsRune(s, '\r') {
		return s
	}
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

// NewEditor creates a soft-wrapping local Editor sized to width columns.
func NewEditor(width int) *Editor {
	ta := textarea.New()
	ta.ShowLineNumbers = false
	ta.EndOfBufferCharacter = ' '
	ta.CharLimit = 0
	ta.MaxHeight = 0
	ta.SetVirtualCursor(false)
	ta.SetPromptFunc(editorPromptWidth, func(info textarea.PromptInfo) string {
		return ""
	})
	styles := textarea.DefaultStyles(true)
	styles.Focused.CursorLine = lipgloss.NewStyle()
	styles.Blurred.CursorLine = lipgloss.NewStyle()
	ta.SetStyles(styles)
	ta.SetWidth(maxInt(editorPromptWidth+1, width))
	ta.SetHeight(1)
	ta.Focus()

	ed := &Editor{ta: ta, kb: kbFallbackTable, maxVisibleLines: editorMaxVisibleLines, historyIdx: -1}
	ed.ApplyKeybindings(kbFallbackTable)
	return ed
}

// ApplyKeybindings wires resolved tui.editor.* and tui.input.* bindings into the
// editor so user keybindings.json overrides apply uniformly.
func (e *Editor) ApplyKeybindings(kb *keybindingTable) {
	if kb == nil {
		kb = kbFallbackTable
	}
	e.kb = kb
	e.ta.KeyMap.LinePrevious.SetKeys(kb.specsFor(kbEditorCursorUp)...)
	e.ta.KeyMap.LineNext.SetKeys(kb.specsFor(kbEditorCursorDown)...)
	e.ta.KeyMap.CharacterBackward.SetKeys(kb.specsFor(kbEditorCursorLeft)...)
	e.ta.KeyMap.CharacterForward.SetKeys(kb.specsFor(kbEditorCursorRight)...)
	e.ta.KeyMap.WordBackward.SetKeys(kb.specsFor(kbEditorCursorWordLeft)...)
	e.ta.KeyMap.WordForward.SetKeys(kb.specsFor(kbEditorCursorWordRight)...)
	e.ta.KeyMap.LineStart.SetKeys(kb.specsFor(kbEditorCursorLineStart)...)
	e.ta.KeyMap.LineEnd.SetKeys(kb.specsFor(kbEditorCursorLineEnd)...)
	e.ta.KeyMap.PageUp.SetKeys(kb.specsFor(kbEditorPageUp)...)
	e.ta.KeyMap.PageDown.SetKeys(kb.specsFor(kbEditorPageDown)...)
	e.ta.KeyMap.DeleteCharacterBackward.SetKeys(kb.specsFor(kbEditorDeleteCharBackward)...)
	e.ta.KeyMap.DeleteCharacterForward.SetKeys(kb.specsFor(kbEditorDeleteCharForward)...)
	e.ta.KeyMap.DeleteWordBackward.SetKeys(kb.specsFor(kbEditorDeleteWordBackward)...)
	e.ta.KeyMap.DeleteWordForward.SetKeys(kb.specsFor(kbEditorDeleteWordForward)...)
	e.ta.KeyMap.DeleteBeforeCursor.SetKeys(kb.specsFor(kbEditorDeleteToLineStart)...)
	e.ta.KeyMap.DeleteAfterCursor.SetKeys(kb.specsFor(kbEditorDeleteToLineEnd)...)
	// Alt+Enter submits (or queues a follow-up while streaming), so newline only uses tui.input.newLine.
	e.ta.KeyMap.InsertNewline.SetKeys(kb.specsFor(kbInputNewLine)...)
}

func (e *Editor) hit(keyStr, action string) bool {
	kb := e.kb
	if kb == nil {
		kb = kbFallbackTable
	}
	return kb.hit(keyStr, action)
}

// InJumpMode reports whether the editor is awaiting the target character for
// tui.editor.jumpForward or tui.editor.jumpBackward.
func (e *Editor) InJumpMode() bool {
	return e.jumpMode != editorJumpNone
}

// CancelJumpMode clears any pending character-jump state.
func (e *Editor) CancelJumpMode() {
	e.jumpMode = editorJumpNone
}

// Line returns the 0-indexed logical line of the cursor.
func (e *Editor) Line() int {
	return e.ta.Line()
}

// Column returns the 0-indexed rune column of the cursor on its logical line.
func (e *Editor) Column() int {
	return e.ta.Column()
}

// newDialogEditor creates the multi-line field of an editor dialog, filled from
// text. It has no history or autocomplete.
func newDialogEditor(width int, text string) *Editor {
	e := NewEditor(width)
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
	e.lastAction = editorActionNone
	e.jumpMode = editorJumpNone
	e.ta.SetValue(normalizePasteLineEndings(text))
	e.syncHeight()
}

// Clear resets the editor to an empty single line.
func (e *Editor) Clear() {
	e.ta.Reset()
	e.historyIdx = -1
	e.historyDraft = ""
	e.lastAction = editorActionNone
	e.jumpMode = editorJumpNone
	e.undoStack = nil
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

// HistoryUp recalls the previous prompt when the cursor is on the first line.
// Returns true if the key was consumed.
func (e *Editor) HistoryUp() bool {
	if len(e.history) == 0 || e.ta.Line() > 0 {
		return false
	}
	if e.historyIdx < 0 {
		e.historyDraft = e.ta.Value()
		e.historyIdx = len(e.history) - 1
	} else if e.historyIdx > 0 {
		e.historyIdx--
	} else {
		return false
	}
	e.lastAction = editorActionNone
	e.jumpMode = editorJumpNone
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
	e.lastAction = editorActionNone
	e.jumpMode = editorJumpNone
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

// SetMaxVisibleLines sets the visible row cap of the editor box while keeping
// stored lines unlimited so longer text scrolls cleanly.
func (e *Editor) SetMaxVisibleLines(n int) {
	if n < 1 {
		n = editorMaxVisibleLines
	}
	e.maxVisibleLines = n
	e.syncHeight()
}

func (e *Editor) maxVisible() int {
	if e.maxVisibleLines > 0 {
		return e.maxVisibleLines
	}
	return editorMaxVisibleLines
}

// Height returns the current visible height (1..maxVisible rows).
func (e *Editor) Height() int {
	return maxInt(1, e.ta.Height())
}

// Update forwards a Bubble Tea message to the underlying textarea and adjusts height.
func (e *Editor) Update(msg tea.Msg) tea.Cmd {
	if pm, ok := msg.(tea.PasteMsg); ok {
		pm.Content = normalizePasteLineEndings(pm.Content)
		e.pushUndoSnapshot()
		e.lastAction = editorActionNone
		e.jumpMode = editorJumpNone
		prev := e.ta.Value()
		var cmd tea.Cmd
		e.ta, cmd = e.ta.Update(pm)
		if e.ta.Value() != prev {
			e.historyIdx = -1
		}
		e.syncHeight()
		return cmd
	}

	if km, ok := msg.(tea.KeyPressMsg); ok {
		keyStr := km.String()

		// Character jump mode (awaiting next printable character)
		if e.jumpMode != editorJumpNone {
			if e.hit(keyStr, kbEditorJumpForward) || e.hit(keyStr, kbEditorJumpBackward) {
				e.jumpMode = editorJumpNone
				return nil
			}
			if r, ok := printableJumpRune(km); ok {
				dir := e.jumpMode
				e.jumpMode = editorJumpNone
				e.jumpToChar(r, dir)
				return nil
			}
			e.jumpMode = editorJumpNone
		}

		switch {
		case e.hit(keyStr, kbEditorUndo):
			e.undo()
			return nil
		case e.hit(keyStr, kbEditorDeleteToLineEnd):
			e.deleteToLineEnd()
			return nil
		case e.hit(keyStr, kbEditorDeleteToLineStart):
			e.deleteToLineStart()
			return nil
		case e.hit(keyStr, kbEditorDeleteWordBackward):
			e.deleteWordBackward()
			return nil
		case e.hit(keyStr, kbEditorDeleteWordForward):
			e.deleteWordForward()
			return nil
		case e.hit(keyStr, kbEditorYank):
			e.yank()
			return nil
		case e.hit(keyStr, kbEditorYankPop):
			e.yankPop()
			return nil
		case e.hit(keyStr, kbEditorDeleteCharForward):
			e.deleteCharForward()
			return nil
		case e.hit(keyStr, kbEditorDeleteCharBackward):
			e.lastAction = editorActionNone
			if e.ta.Line() > 0 || e.ta.Column() > 0 {
				e.pushUndoSnapshot()
			}
		case e.hit(keyStr, kbEditorCursorWordLeft):
			e.moveWordBackward()
			return nil
		case e.hit(keyStr, kbEditorCursorWordRight):
			e.moveWordForward()
			return nil
		case e.hit(keyStr, kbEditorJumpForward):
			e.jumpMode = editorJumpForward
			return nil
		case e.hit(keyStr, kbEditorJumpBackward):
			e.jumpMode = editorJumpBackward
			return nil
		case e.hit(keyStr, kbInputNewLine):
			e.pushUndoSnapshot()
			e.lastAction = editorActionNone
		case e.hit(keyStr, kbEditorCursorUp),
			e.hit(keyStr, kbEditorCursorDown),
			e.hit(keyStr, kbEditorCursorLeft),
			e.hit(keyStr, kbEditorCursorRight),
			e.hit(keyStr, kbEditorCursorLineStart),
			e.hit(keyStr, kbEditorCursorLineEnd),
			e.hit(keyStr, kbEditorPageUp),
			e.hit(keyStr, kbEditorPageDown):
			e.lastAction = editorActionNone
		default:
			if km.Text != "" {
				runes := []rune(km.Text)
				if len(runes) > 0 {
					if unicode.IsSpace(runes[0]) || e.lastAction != editorActionTypeWord {
						e.pushUndoSnapshot()
					}
					e.lastAction = editorActionTypeWord
				}
			}
		}
	}

	prev := e.ta.Value()
	var cmd tea.Cmd
	e.ta, cmd = e.ta.Update(msg)
	if e.ta.Value() != prev {
		e.historyIdx = -1
	}
	e.syncHeight()
	return cmd
}

// isWordPunct matches Pi Core's PUNCTUATION_REGEX for word navigation boundaries.
func isWordPunct(r rune) bool {
	return strings.ContainsRune("(){}[]<>.,;:'\"!?+-=*/\\|&%^$#@~`", r)
}

// findWordBackwardRunes returns the cursor rune index after moving one word left,
// matching Pi Core's findWordBackward (skipping trailing whitespace, then stopping
// at the next word or punctuation boundary).
func findWordBackwardRunes(runes []rune, col int) int {
	if col > len(runes) {
		col = len(runes)
	}
	if col <= 0 {
		return 0
	}
	for col > 0 && unicode.IsSpace(runes[col-1]) {
		col--
	}
	if col == 0 {
		return 0
	}
	if isWordPunct(runes[col-1]) {
		for col > 0 && isWordPunct(runes[col-1]) {
			col--
		}
	} else {
		for col > 0 && !unicode.IsSpace(runes[col-1]) && !isWordPunct(runes[col-1]) {
			col--
		}
	}
	return col
}

// findWordForwardRunes returns the cursor rune index after moving one word right,
// matching Pi Core's findWordForward (skipping leading whitespace, then stopping
// at the next word or punctuation boundary).
func findWordForwardRunes(runes []rune, col int) int {
	if col < 0 {
		col = 0
	}
	if col >= len(runes) {
		return len(runes)
	}
	for col < len(runes) && unicode.IsSpace(runes[col]) {
		col++
	}
	if col >= len(runes) {
		return len(runes)
	}
	if isWordPunct(runes[col]) {
		for col < len(runes) && isWordPunct(runes[col]) {
			col++
		}
	} else {
		for col < len(runes) && !unicode.IsSpace(runes[col]) && !isWordPunct(runes[col]) {
			col++
		}
	}
	return col
}

func printableJumpRune(msg tea.KeyPressMsg) (rune, bool) {
	if msg.Mod&(tea.ModCtrl|tea.ModAlt) != 0 {
		return 0, false
	}
	if msg.Text != "" {
		runes := []rune(msg.Text)
		if len(runes) > 0 && runes[0] >= 32 && !unicode.IsControl(runes[0]) {
			return runes[0], true
		}
	}
	if msg.Code == tea.KeySpace {
		return ' ', true
	}
	return 0, false
}

func (e *Editor) logicalLinesAndCursor() ([]string, int, int) {
	lines := strings.Split(e.ta.Value(), "\n")
	if len(lines) == 0 {
		lines = []string{""}
	}
	row := minInt(maxInt(0, e.ta.Line()), len(lines)-1)
	col := minInt(maxInt(0, e.ta.Column()), len([]rune(lines[row])))
	return lines, row, col
}

func (e *Editor) moveToLogicalPos(targetRow, targetCol int) {
	lineCount := e.ta.LineCount()
	if lineCount == 0 {
		return
	}
	targetRow = minInt(maxInt(0, targetRow), lineCount-1)
	if targetRow != e.ta.Line() {
		if targetRow == 0 {
			e.ta.MoveToBegin()
		} else {
			for e.ta.Line() < targetRow {
				e.ta.CursorEnd()
				e.ta.CursorDown()
			}
			for e.ta.Line() > targetRow {
				e.ta.CursorStart()
				e.ta.CursorUp()
			}
		}
	}
	e.ta.SetCursorColumn(targetCol)
	e.ta, _ = e.ta.Update(nil)
}

func (e *Editor) setLinesAndCursor(lines []string, row, col int) {
	if len(lines) == 0 {
		lines = []string{""}
	}
	e.ta.SetValue(strings.Join(lines, "\n"))
	e.syncHeight()
	e.moveToLogicalPos(row, col)
}

func (e *Editor) pushUndoSnapshot() {
	snap := editorSnapshot{
		text: e.ta.Value(),
		row:  e.ta.Line(),
		col:  e.ta.Column(),
	}
	if len(e.undoStack) >= editorUndoLimit {
		copy(e.undoStack, e.undoStack[1:])
		e.undoStack[len(e.undoStack)-1] = snap
		return
	}
	e.undoStack = append(e.undoStack, snap)
}

func (e *Editor) undo() {
	e.historyIdx = -1
	if len(e.undoStack) == 0 {
		return
	}
	snap := e.undoStack[len(e.undoStack)-1]
	e.undoStack = e.undoStack[:len(e.undoStack)-1]
	e.lastAction = editorActionNone
	e.setLinesAndCursor(strings.Split(snap.text, "\n"), snap.row, snap.col)
}

func (e *Editor) moveWordBackward() {
	e.lastAction = editorActionNone
	lines, row, col := e.logicalLinesAndCursor()
	if col == 0 {
		if row > 0 {
			e.moveToLogicalPos(row-1, len([]rune(lines[row-1])))
		}
		return
	}
	newCol := findWordBackwardRunes([]rune(lines[row]), col)
	e.moveToLogicalPos(row, newCol)
}

func (e *Editor) moveWordForward() {
	e.lastAction = editorActionNone
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col >= len(runes) {
		if row < len(lines)-1 {
			e.moveToLogicalPos(row+1, 0)
		}
		return
	}
	newCol := findWordForwardRunes(runes, col)
	e.moveToLogicalPos(row, newCol)
}

func (e *Editor) deleteToLineStart() {
	e.historyIdx = -1
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col > 0 {
		e.pushUndoSnapshot()
		deleted := string(runes[:col])
		e.killRing.push(deleted, true, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		lines[row] = string(runes[col:])
		e.setLinesAndCursor(lines, row, 0)
	} else if row > 0 {
		e.pushUndoSnapshot()
		e.killRing.push("\n", true, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		prevLen := len([]rune(lines[row-1]))
		lines[row-1] = lines[row-1] + lines[row]
		lines = append(lines[:row], lines[row+1:]...)
		e.setLinesAndCursor(lines, row-1, prevLen)
	}
}

func (e *Editor) deleteToLineEnd() {
	e.historyIdx = -1
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col < len(runes) {
		e.pushUndoSnapshot()
		deleted := string(runes[col:])
		e.killRing.push(deleted, false, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		lines[row] = string(runes[:col])
		e.setLinesAndCursor(lines, row, col)
	} else if row < len(lines)-1 {
		e.pushUndoSnapshot()
		e.killRing.push("\n", false, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		lines[row] = lines[row] + lines[row+1]
		lines = append(lines[:row+1], lines[row+2:]...)
		e.setLinesAndCursor(lines, row, col)
	}
}

func (e *Editor) deleteWordBackward() {
	e.historyIdx = -1
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col == 0 {
		if row > 0 {
			e.pushUndoSnapshot()
			e.killRing.push("\n", true, e.lastAction == editorActionKill)
			e.lastAction = editorActionKill
			prevLen := len([]rune(lines[row-1]))
			lines[row-1] = lines[row-1] + lines[row]
			lines = append(lines[:row], lines[row+1:]...)
			e.setLinesAndCursor(lines, row-1, prevLen)
		}
		return
	}
	from := findWordBackwardRunes(runes, col)
	if from < col {
		e.pushUndoSnapshot()
		deleted := string(runes[from:col])
		e.killRing.push(deleted, true, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		lines[row] = string(runes[:from]) + string(runes[col:])
		e.setLinesAndCursor(lines, row, from)
	}
}

func (e *Editor) deleteWordForward() {
	e.historyIdx = -1
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col >= len(runes) {
		if row < len(lines)-1 {
			e.pushUndoSnapshot()
			e.killRing.push("\n", false, e.lastAction == editorActionKill)
			e.lastAction = editorActionKill
			lines[row] = lines[row] + lines[row+1]
			lines = append(lines[:row+1], lines[row+2:]...)
			e.setLinesAndCursor(lines, row, col)
		}
		return
	}
	to := findWordForwardRunes(runes, col)
	if to > col {
		e.pushUndoSnapshot()
		deleted := string(runes[col:to])
		e.killRing.push(deleted, false, e.lastAction == editorActionKill)
		e.lastAction = editorActionKill
		lines[row] = string(runes[:col]) + string(runes[to:])
		e.setLinesAndCursor(lines, row, col)
	}
}

func (e *Editor) deleteCharForward() {
	e.historyIdx = -1
	e.lastAction = editorActionNone
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	if col < len(runes) {
		e.pushUndoSnapshot()
		lines[row] = string(runes[:col]) + string(runes[col+1:])
		e.setLinesAndCursor(lines, row, col)
	} else if row < len(lines)-1 {
		e.pushUndoSnapshot()
		lines[row] = lines[row] + lines[row+1]
		lines = append(lines[:row+1], lines[row+2:]...)
		e.setLinesAndCursor(lines, row, col)
	}
}

func (e *Editor) insertTextAtCursor(text string) {
	e.historyIdx = -1
	lines, row, col := e.logicalLinesAndCursor()
	runes := []rune(lines[row])
	before := string(runes[:col])
	after := string(runes[col:])
	insLines := strings.Split(text, "\n")
	if len(insLines) == 1 {
		lines[row] = before + insLines[0] + after
		e.setLinesAndCursor(lines, row, col+len([]rune(insLines[0])))
		return
	}
	updated := make([]string, 0, len(lines)+len(insLines)-1)
	updated = append(updated, lines[:row]...)
	updated = append(updated, before+insLines[0])
	updated = append(updated, insLines[1:len(insLines)-1]...)
	lastPart := insLines[len(insLines)-1]
	updated = append(updated, lastPart+after)
	updated = append(updated, lines[row+1:]...)
	e.setLinesAndCursor(updated, row+len(insLines)-1, len([]rune(lastPart)))
}

func (e *Editor) deleteYankedText() {
	yanked, ok := e.killRing.peek()
	if !ok || yanked == "" {
		return
	}
	lines, row, col := e.logicalLinesAndCursor()
	yankLines := strings.Split(yanked, "\n")
	if len(yankLines) == 1 {
		runes := []rune(lines[row])
		delLen := len([]rune(yanked))
		start := maxInt(0, col-delLen)
		lines[row] = string(runes[:start]) + string(runes[col:])
		e.setLinesAndCursor(lines, row, start)
		return
	}
	startRow := row - (len(yankLines) - 1)
	if startRow < 0 {
		return
	}
	startRunes := []rune(lines[startRow])
	startCol := maxInt(0, len(startRunes)-len([]rune(yankLines[0])))
	endRunes := []rune(lines[row])
	beforeYank := string(startRunes[:startCol])
	afterCursor := string(endRunes[col:])
	updated := make([]string, 0, len(lines)-(len(yankLines)-1))
	updated = append(updated, lines[:startRow]...)
	updated = append(updated, beforeYank+afterCursor)
	updated = append(updated, lines[row+1:]...)
	e.setLinesAndCursor(updated, startRow, startCol)
}

func (e *Editor) yank() {
	text, ok := e.killRing.peek()
	if !ok {
		return
	}
	e.pushUndoSnapshot()
	e.insertTextAtCursor(text)
	e.lastAction = editorActionYank
}

func (e *Editor) yankPop() {
	if e.lastAction != editorActionYank || len(e.killRing.ring) <= 1 {
		return
	}
	e.pushUndoSnapshot()
	e.deleteYankedText()
	e.killRing.rotate()
	if text, ok := e.killRing.peek(); ok {
		e.insertTextAtCursor(text)
	}
	e.lastAction = editorActionYank
}

func (e *Editor) jumpToChar(target rune, dir editorJumpDir) {
	e.lastAction = editorActionNone
	lines, curRow, curCol := e.logicalLinesAndCursor()
	isForward := dir == editorJumpForward
	step := 1
	end := len(lines)
	if !isForward {
		step = -1
		end = -1
	}
	for lineIdx := curRow; lineIdx != end; lineIdx += step {
		runes := []rune(lines[lineIdx])
		if isForward {
			start := 0
			if lineIdx == curRow {
				start = curCol + 1
			}
			for i := start; i < len(runes); i++ {
				if runes[i] == target {
					e.moveToLogicalPos(lineIdx, i)
					return
				}
			}
		} else {
			start := len(runes) - 1
			if lineIdx == curRow {
				start = curCol - 1
			}
			for i := start; i >= 0; i-- {
				if runes[i] == target {
					e.moveToLogicalPos(lineIdx, i)
					return
				}
			}
		}
	}
}

// singleLineCursorPos converts cursorBack (runes from the end; 0 means at the end)
// into a clamped 0-based rune index into runes.
func singleLineCursorPos(runes []rune, cursorBack int) int {
	back := minInt(maxInt(0, cursorBack), len(runes))
	return len(runes) - back
}

// insertSingleLineText inserts printable runes from s into *text at the cursor
// position tracked by *cursorBack (offset from the end).
func insertSingleLineText(text *string, cursorBack *int, s string) bool {
	if s == "" {
		return false
	}
	var ins []rune
	for _, r := range s {
		if r != '\r' && r != '\n' && r != '\t' && !unicode.IsControl(r) {
			ins = append(ins, r)
		}
	}
	if len(ins) == 0 {
		return false
	}
	runes := []rune(*text)
	pos := singleLineCursorPos(runes, *cursorBack)
	updated := make([]rune, 0, len(runes)+len(ins))
	updated = append(updated, runes[:pos]...)
	updated = append(updated, ins...)
	updated = append(updated, runes[pos:]...)
	*text = string(updated)
	*cursorBack = len(updated) - (pos + len(ins))
	return true
}

// editSingleLineInput applies Pi Core single-line cursor navigation, word
// navigation, deletion, kill-line, and printable text insertion to (*text, *cursorBack).
// cursorBack is the rune distance from the end of *text so its zero value places
// the cursor at the end.
func editSingleLineInput(text *string, cursorBack *int, msg tea.KeyPressMsg, kb *keybindingTable) (handled bool, changed bool) {
	if kb == nil {
		kb = kbFallbackTable
	}
	keyStr := msg.String()
	runes := []rune(*text)
	pos := singleLineCursorPos(runes, *cursorBack)

	switch {
	case kb.hit(keyStr, kbEditorCursorLeft):
		if pos > 0 {
			pos--
			*cursorBack = len(runes) - pos
		}
		return true, false
	case kb.hit(keyStr, kbEditorCursorRight):
		if pos < len(runes) {
			pos++
			*cursorBack = len(runes) - pos
		}
		return true, false
	case kb.hit(keyStr, kbEditorCursorWordLeft):
		pos = findWordBackwardRunes(runes, pos)
		*cursorBack = len(runes) - pos
		return true, false
	case kb.hit(keyStr, kbEditorCursorWordRight):
		pos = findWordForwardRunes(runes, pos)
		*cursorBack = len(runes) - pos
		return true, false
	case kb.hit(keyStr, kbEditorCursorLineStart):
		*cursorBack = len(runes)
		return true, false
	case kb.hit(keyStr, kbEditorCursorLineEnd):
		*cursorBack = 0
		return true, false
	case kb.hit(keyStr, kbEditorDeleteCharBackward):
		if pos > 0 {
			updated := append(append([]rune{}, runes[:pos-1]...), runes[pos:]...)
			*text = string(updated)
			*cursorBack = len(updated) - (pos - 1)
			return true, true
		}
		return true, false
	case kb.hit(keyStr, kbEditorDeleteCharForward):
		if pos < len(runes) {
			updated := append(append([]rune{}, runes[:pos]...), runes[pos+1:]...)
			*text = string(updated)
			*cursorBack = len(updated) - pos
			return true, true
		}
		return true, false
	case kb.hit(keyStr, kbEditorDeleteWordBackward):
		from := findWordBackwardRunes(runes, pos)
		if from < pos {
			updated := append(append([]rune{}, runes[:from]...), runes[pos:]...)
			*text = string(updated)
			*cursorBack = len(updated) - from
			return true, true
		}
		return true, false
	case kb.hit(keyStr, kbEditorDeleteWordForward):
		to := findWordForwardRunes(runes, pos)
		if to > pos {
			updated := append(append([]rune{}, runes[:pos]...), runes[to:]...)
			*text = string(updated)
			*cursorBack = len(updated) - pos
			return true, true
		}
		return true, false
	case kb.hit(keyStr, kbEditorDeleteToLineStart):
		if pos > 0 {
			updated := append([]rune{}, runes[pos:]...)
			*text = string(updated)
			*cursorBack = len(updated)
			return true, true
		}
		return true, false
	case kb.hit(keyStr, kbEditorDeleteToLineEnd):
		if pos < len(runes) {
			updated := append([]rune{}, runes[:pos]...)
			*text = string(updated)
			*cursorBack = 0
			return true, true
		}
		return true, false
	default:
		if msg.Key().Text != "" {
			if insertSingleLineText(text, cursorBack, msg.Key().Text) {
				return true, true
			}
		}
		return false, false
	}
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

// editorWrappedVisualLines returns the exact visual row count produced by
// bubbles/v2/textarea's word-wrapping for a single logical line at width.
func editorWrappedVisualLines(line string, width int) int {
	if width <= 0 {
		width = 1
	}
	runes := []rune(line)
	if len(runes) == 0 {
		return 1
	}
	rowWidth := 0
	rows := 1
	var word []rune
	spaces := 0

	for _, r := range runes {
		if unicode.IsSpace(r) {
			spaces++
		} else {
			word = append(word, r)
		}

		if spaces > 0 {
			wordWidth := uniseg.StringWidth(string(word))
			if rowWidth+wordWidth+spaces > width {
				rows++
				rowWidth = wordWidth + spaces
			} else {
				rowWidth += wordWidth + spaces
			}
			spaces = 0
			word = word[:0]
		} else {
			lastCharLen := uniseg.StringWidth(string(word[len(word)-1]))
			wordWidth := uniseg.StringWidth(string(word))
			if wordWidth+lastCharLen > width {
				if rowWidth > 0 {
					rows++
					rowWidth = 0
				}
				rowWidth += wordWidth
				word = word[:0]
			}
		}
	}

	if rowWidth+uniseg.StringWidth(string(word))+spaces >= width {
		rows++
	}
	return rows
}

func (e *Editor) syncHeight() {
	contentWidth := maxInt(1, e.ta.Width()-editorPromptWidth)
	maxVis := e.maxVisible()
	lines := strings.Split(e.ta.Value(), "\n")
	visual := 0
	for _, l := range lines {
		visual += editorWrappedVisualLines(l, contentWidth)
		if visual >= maxVis {
			visual = maxVis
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
	// viewport offset would hide the earlier lines. Re-anchor while preserving col.
	if grew && e.ta.Line() == len(lines)-1 {
		col := e.ta.Column()
		e.ta.MoveToBegin()
		e.ta.MoveToEnd()
		e.ta.SetCursorColumn(col)
	}
}
