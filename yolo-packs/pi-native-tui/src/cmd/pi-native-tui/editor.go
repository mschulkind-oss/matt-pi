package main

import (
	"strings"

	"github.com/mschulkind-oss/pi-native-tui/internal/grid"
)

// Editor is a local multi-line text editor that never blocks on the RPC backend.
type Editor struct {
	lines     [][]rune
	cursorRow int
	cursorCol int
}

// NewEditor creates an empty single-line Editor.
func NewEditor() *Editor {
	return &Editor{
		lines: [][]rune{{}},
	}
}

// Text returns the full editor contents joined by "\n".
func (e *Editor) Text() string {
	parts := make([]string, len(e.lines))
	for i, line := range e.lines {
		parts[i] = string(line)
	}
	return strings.Join(parts, "\n")
}

// Lines returns the editor lines as strings.
func (e *Editor) Lines() []string {
	out := make([]string, len(e.lines))
	for i, line := range e.lines {
		out[i] = string(line)
	}
	return out
}

// IsEmpty reports whether the editor has no text.
func (e *Editor) IsEmpty() bool {
	return len(e.lines) == 1 && len(e.lines[0]) == 0
}

// Cursor returns the 0-based (row, displayCol) of the cursor.
func (e *Editor) Cursor() (int, int) {
	if e.cursorRow < 0 || e.cursorRow >= len(e.lines) {
		return 0, 0
	}
	col := e.cursorCol
	if col > len(e.lines[e.cursorRow]) {
		col = len(e.lines[e.cursorRow])
	}
	prefix := string(e.lines[e.cursorRow][:col])
	return e.cursorRow, grid.VisibleWidth(prefix)
}

// SetText replaces the editor contents and moves the cursor to the end.
func (e *Editor) SetText(text string) {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	rawLines := strings.Split(normalized, "\n")
	e.lines = make([][]rune, len(rawLines))
	for i, l := range rawLines {
		e.lines[i] = []rune(l)
	}
	e.cursorRow = len(e.lines) - 1
	e.cursorCol = len(e.lines[e.cursorRow])
}

// Clear resets the editor to a single empty line.
func (e *Editor) Clear() {
	e.lines = [][]rune{{}}
	e.cursorRow = 0
	e.cursorCol = 0
}

// InsertRune inserts a single rune at the cursor.
func (e *Editor) InsertRune(r rune) {
	if r == '\n' {
		e.InsertNewline()
		return
	}
	if r < 0x20 && r != '\t' {
		return
	}
	line := e.lines[e.cursorRow]
	next := make([]rune, len(line)+1)
	copy(next, line[:e.cursorCol])
	next[e.cursorCol] = r
	copy(next[e.cursorCol+1:], line[e.cursorCol:])
	e.lines[e.cursorRow] = next
	e.cursorCol++
}

// InsertText inserts a potentially multi-line string at the cursor.
func (e *Editor) InsertText(s string) {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	for _, r := range s {
		if r == '\n' {
			e.InsertNewline()
		} else {
			e.InsertRune(r)
		}
	}
}

// InsertNewline splits the current line at the cursor.
func (e *Editor) InsertNewline() {
	line := e.lines[e.cursorRow]
	before := make([]rune, e.cursorCol)
	copy(before, line[:e.cursorCol])
	after := make([]rune, len(line)-e.cursorCol)
	copy(after, line[e.cursorCol:])

	e.lines[e.cursorRow] = before
	nextLines := make([][]rune, len(e.lines)+1)
	copy(nextLines, e.lines[:e.cursorRow+1])
	nextLines[e.cursorRow+1] = after
	copy(nextLines[e.cursorRow+2:], e.lines[e.cursorRow+1:])
	e.lines = nextLines
	e.cursorRow++
	e.cursorCol = 0
}

// Backspace deletes the rune before the cursor, or joins with the previous line.
func (e *Editor) Backspace() {
	if e.cursorCol > 0 {
		line := e.lines[e.cursorRow]
		next := make([]rune, len(line)-1)
		copy(next, line[:e.cursorCol-1])
		copy(next[e.cursorCol-1:], line[e.cursorCol:])
		e.lines[e.cursorRow] = next
		e.cursorCol--
		return
	}
	if e.cursorRow > 0 {
		prev := e.lines[e.cursorRow-1]
		cur := e.lines[e.cursorRow]
		joined := make([]rune, len(prev)+len(cur))
		copy(joined, prev)
		copy(joined[len(prev):], cur)
		e.lines[e.cursorRow-1] = joined
		e.lines = append(e.lines[:e.cursorRow], e.lines[e.cursorRow+1:]...)
		e.cursorRow--
		e.cursorCol = len(prev)
	}
}

// Delete removes the rune at the cursor, or joins with the next line.
func (e *Editor) Delete() {
	line := e.lines[e.cursorRow]
	if e.cursorCol < len(line) {
		next := make([]rune, len(line)-1)
		copy(next, line[:e.cursorCol])
		copy(next[e.cursorCol:], line[e.cursorCol+1:])
		e.lines[e.cursorRow] = next
		return
	}
	if e.cursorRow+1 < len(e.lines) {
		nextLine := e.lines[e.cursorRow+1]
		joined := make([]rune, len(line)+len(nextLine))
		copy(joined, line)
		copy(joined[len(line):], nextLine)
		e.lines[e.cursorRow] = joined
		e.lines = append(e.lines[:e.cursorRow+1], e.lines[e.cursorRow+2:]...)
	}
}

// MoveLeft moves the cursor left by one rune.
func (e *Editor) MoveLeft() {
	if e.cursorCol > 0 {
		e.cursorCol--
		return
	}
	if e.cursorRow > 0 {
		e.cursorRow--
		e.cursorCol = len(e.lines[e.cursorRow])
	}
}

// MoveRight moves the cursor right by one rune.
func (e *Editor) MoveRight() {
	if e.cursorCol < len(e.lines[e.cursorRow]) {
		e.cursorCol++
		return
	}
	if e.cursorRow+1 < len(e.lines) {
		e.cursorRow++
		e.cursorCol = 0
	}
}

// MoveUp moves the cursor up one line.
func (e *Editor) MoveUp() {
	if e.cursorRow > 0 {
		e.cursorRow--
		if e.cursorCol > len(e.lines[e.cursorRow]) {
			e.cursorCol = len(e.lines[e.cursorRow])
		}
	}
}

// MoveDown moves the cursor down one line.
func (e *Editor) MoveDown() {
	if e.cursorRow+1 < len(e.lines) {
		e.cursorRow++
		if e.cursorCol > len(e.lines[e.cursorRow]) {
			e.cursorCol = len(e.lines[e.cursorRow])
		}
	}
}

// MoveHome moves the cursor to the start of the current line.
func (e *Editor) MoveHome() {
	e.cursorCol = 0
}

// MoveEnd moves the cursor to the end of the current line.
func (e *Editor) MoveEnd() {
	e.cursorCol = len(e.lines[e.cursorRow])
}
