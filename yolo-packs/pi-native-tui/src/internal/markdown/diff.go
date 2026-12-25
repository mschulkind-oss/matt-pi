package markdown

import (
	"regexp"
	"strings"
	"unicode"
)

// IsUnifiedDiff reports whether text looks like a unified diff.
func IsUnifiedDiff(text string) bool {
	if text == "" {
		return false
	}
	hasHunk := false
	hasOld := false
	hasNew := false
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(line, "diff --git ") {
			return true
		}
		if strings.HasPrefix(line, "--- ") {
			hasOld = true
		} else if strings.HasPrefix(line, "+++ ") {
			hasNew = true
		} else if strings.HasPrefix(line, "@@ ") && strings.Contains(line[3:], " @@") {
			hasHunk = true
		}
		if hasHunk || (hasOld && hasNew) {
			return true
		}
	}
	return false
}

// RenderDiffLines renders unified diff text with calm red/green 24-bit
// backgrounds (#12261E for additions, #2A1519 for deletions) and terminal-native
// background for context/header lines.
func RenderDiffLines(diffText string, width int, streaming bool) []string {
	return renderDiffLinesWithPalette(diffText, width, streaming, darkPalette)
}

func renderDiffLinesWithPalette(diffText string, width int, streaming bool, pal Palette) []string {
	accent := pal.fgAccentSettled
	if streaming {
		accent = pal.fgAccentStream
	}
	rawLines := strings.Split(strings.TrimSuffix(diffText, "\n"), "\n")
	out := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		bar := accent + "▎ "
		switch {
		case strings.HasPrefix(line, "+++ ") || strings.HasPrefix(line, "--- ") || strings.HasPrefix(line, "diff --git ") || strings.HasPrefix(line, "index "):
			out = append(out, bar+sgrBold+pal.fgH2+line+sgrReset)
		case strings.HasPrefix(line, "@@"):
			out = append(out, bar+pal.fgDiffHunk+line+sgrReset)
		case strings.HasPrefix(line, "+"):
			out = append(out, padSurfaceLine(bar+pal.fgDiffAdd+line, pal.bgDiffAdd, width))
		case strings.HasPrefix(line, "-"):
			out = append(out, padSurfaceLine(bar+pal.fgDiffDel+line, pal.bgDiffDel, width))
		default:
			out = append(out, bar+pal.fgText+line+sgrReset)
		}
	}
	return out
}

// Inverse video toggles for the changed words of an intra-line diff.
const (
	sgrInverse    = "\x1b[7m"
	sgrInverseOff = "\x1b[27m"
	// maxWordDiffCells bounds the token-by-token LCS table so a very long
	// one-to-one line change falls back to plain text.
	maxWordDiffCells = 1 << 18
)

// piDiffRow matches one Pi line-numbered diff row: a sign (+, -, or a space
// for context), the padded line number, one separator space, and the content.
var piDiffRow = regexp.MustCompile(`^([+\- ])(\s*\d*)\s(.*)$`)

// piSignedRow matches a row that carries a change sign before its number.
var piSignedRow = regexp.MustCompile(`^[+-]\s*\d+ `)

// IsPiLineDiff reports whether text is Pi's line-numbered diff format, such as
// "-11 old text" and "+11 new text". Every line must be a diff row, and at least
// one row must be a signed (+ or -) numbered change. Unified diffs never match.
func IsPiLineDiff(text string) bool {
	if text == "" {
		return false
	}
	signed := false
	for _, line := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
		if !piDiffRow.MatchString(line) {
			return false
		}
		if piSignedRow.MatchString(line) {
			signed = true
		}
	}
	return signed
}

// renderPiLineDiff renders Pi line-numbered diff rows with the diff foreground
// tokens (toolDiffAdded, toolDiffRemoved, toolDiffContext). A single removed
// line followed by a single added line gets word-level inverse highlights on
// the words that changed. The tool card supplies any background fill.
func renderPiLineDiff(text string, width int, pal Palette) []string {
	rows := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	out := make([]string, 0, len(rows))
	for i := 0; i < len(rows); {
		if !strings.HasPrefix(rows[i], "-") {
			if strings.HasPrefix(rows[i], "+") {
				out = append(out, piRows(pal.fgDiffAdd, rows[i], nil, width)...)
			} else {
				out = append(out, piRows(pal.fgDiffContext, rows[i], nil, width)...)
			}
			i++
			continue
		}
		removedEnd := i
		for removedEnd < len(rows) && strings.HasPrefix(rows[removedEnd], "-") {
			removedEnd++
		}
		addedEnd := removedEnd
		for addedEnd < len(rows) && strings.HasPrefix(rows[addedEnd], "+") {
			addedEnd++
		}
		if removedEnd-i == 1 && addedEnd-removedEnd == 1 {
			oldBody, newBody := wordDiffPair(piBody(rows[i]), piBody(rows[removedEnd]))
			out = append(out, piRows(pal.fgDiffDel, rows[i], &oldBody, width)...)
			out = append(out, piRows(pal.fgDiffAdd, rows[removedEnd], &newBody, width)...)
		} else {
			for _, row := range rows[i:addedEnd] {
				fg := pal.fgDiffDel
				if strings.HasPrefix(row, "+") {
					fg = pal.fgDiffAdd
				}
				out = append(out, piRows(fg, row, nil, width)...)
			}
		}
		i = addedEnd
	}
	return out
}

// piBody returns the content of a Pi diff row with tabs replaced by spaces.
// A row that does not match the Pi format is returned unchanged.
func piBody(row string) string {
	if m := piDiffRow.FindStringSubmatch(row); m != nil {
		return replaceTabs(m[3])
	}
	return replaceTabs(row)
}

// piRows formats one diff row as styled lines wrapped to width. The sign and
// line number stay on the first line, and continuation lines are indented to
// match. body overrides the row's content when it is set, for example with
// inverse highlights already applied.
func piRows(fg, row string, body *string, width int) []string {
	prefix, content := "", replaceTabs(row)
	if m := piDiffRow.FindStringSubmatch(row); m != nil {
		prefix = m[1] + m[2] + " "
		content = replaceTabs(m[3])
	}
	if body != nil {
		content = *body
	}
	indent := strings.Repeat(" ", len(prefix))
	avail := width - len(prefix)
	if width <= 0 || avail < 8 {
		avail = 8
	}
	wrapped := wrapStyled(fg+content+sgrReset, avail)
	if len(wrapped) == 0 {
		return []string{fg + prefix + sgrReset}
	}
	out := make([]string, 0, len(wrapped))
	for i, wl := range wrapped {
		lead := indent
		if i == 0 {
			lead = prefix
		}
		out = append(out, fg+lead+wl+sgrReset)
	}
	return out
}

// wordDiffPair marks the words that differ between an old and a new line with
// inverse video. Leading whitespace both lines share stays plain, so a change
// that starts at the indentation does not highlight it.
func wordDiffPair(oldText, newText string) (string, string) {
	shared := 0
	for shared < len(oldText) && shared < len(newText) && oldText[shared] == newText[shared] && oldText[shared] == ' ' {
		shared++
	}
	oldTokens := tokenizeWords(oldText[shared:])
	newTokens := tokenizeWords(newText[shared:])
	if len(oldTokens)*len(newTokens) > maxWordDiffCells {
		return oldText, newText
	}
	oldKeep, newKeep := commonTokens(oldTokens, newTokens)
	return oldText[:shared] + markChangedTokens(oldTokens, oldKeep),
		newText[:shared] + markChangedTokens(newTokens, newKeep)
}

// tokenizeWords splits s into runs of word characters, runs of whitespace, and
// single punctuation characters. Joining the tokens restores s exactly.
func tokenizeWords(s string) []string {
	runes := []rune(s)
	var tokens []string
	for i := 0; i < len(runes); {
		class := runeClass(runes[i])
		j := i + 1
		if class != classPunct {
			for j < len(runes) && runeClass(runes[j]) == class {
				j++
			}
		}
		tokens = append(tokens, string(runes[i:j]))
		i = j
	}
	return tokens
}

const (
	classWord = iota
	classSpace
	classPunct
)

func runeClass(r rune) int {
	switch {
	case r == '_' || unicode.IsLetter(r) || unicode.IsDigit(r):
		return classWord
	case unicode.IsSpace(r):
		return classSpace
	default:
		return classPunct
	}
}

// commonTokens returns, for each token of a and b, whether it belongs to a
// longest common subsequence of the two token lists. Unkept tokens changed.
func commonTokens(a, b []string) ([]bool, []bool) {
	n, m := len(a), len(b)
	lcs := make([][]int, n+1)
	for i := range lcs {
		lcs[i] = make([]int, m+1)
	}
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				lcs[i][j] = lcs[i+1][j+1] + 1
			} else {
				lcs[i][j] = max(lcs[i+1][j], lcs[i][j+1])
			}
		}
	}
	keepA, keepB := make([]bool, n), make([]bool, m)
	for i, j := 0, 0; i < n && j < m; {
		switch {
		case a[i] == b[j]:
			keepA[i], keepB[j] = true, true
			i++
			j++
		case lcs[i+1][j] >= lcs[i][j+1]:
			i++
		default:
			j++
		}
	}
	return keepA, keepB
}

// markChangedTokens joins tokens and wraps each run of changed tokens in
// inverse video.
func markChangedTokens(tokens []string, keep []bool) string {
	var b strings.Builder
	inverse := false
	for i, tok := range tokens {
		if !keep[i] && !inverse {
			b.WriteString(sgrInverse)
			inverse = true
		} else if keep[i] && inverse {
			b.WriteString(sgrInverseOff)
			inverse = false
		}
		b.WriteString(tok)
	}
	if inverse {
		b.WriteString(sgrInverseOff)
	}
	return b.String()
}

// replaceTabs expands tabs to three spaces so diff columns line up.
func replaceTabs(text string) string {
	return strings.ReplaceAll(text, "\t", "   ")
}
