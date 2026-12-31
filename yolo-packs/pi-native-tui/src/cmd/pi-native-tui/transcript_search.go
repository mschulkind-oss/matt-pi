package main

import (
	"fmt"
	"strings"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// transcriptSearch is the in-transcript search state opened by Ctrl+F or
// /search. Matches are found over the plain text of the viewport lines.
type transcriptSearch struct {
	active  bool
	query   string
	matches []transcriptMatch
	current int // index into matches; meaningful only when matches is non-empty
}

// transcriptMatch is one case-insensitive occurrence of the query. The span is
// rune offsets into the ANSI-stripped viewport line, end exclusive.
type transcriptMatch struct {
	line       int
	start, end int
}

// findTranscriptMatches returns every non-overlapping, case-insensitive
// occurrence of query across lines, ordered top to bottom. An empty query
// matches nothing.
func findTranscriptMatches(lines []string, query string) []transcriptMatch {
	q := foldRunes([]rune(query))
	if len(q) == 0 {
		return nil
	}
	var out []transcriptMatch
	for i, l := range lines {
		plain := []rune(ansi.Strip(l))
		folded := foldRunes(plain)
		for pos := 0; pos+len(q) <= len(folded); {
			if runesEqual(folded[pos:pos+len(q)], q) {
				out = append(out, transcriptMatch{line: i, start: pos, end: pos + len(q)})
				pos += len(q)
				continue
			}
			pos++
		}
	}
	return out
}

// foldRunes lower-cases each rune without changing the rune count, so offsets
// into the folded slice match offsets into the original text.
func foldRunes(rs []rune) []rune {
	out := make([]rune, len(rs))
	for i, r := range rs {
		out[i] = unicode.ToLower(r)
	}
	return out
}

func runesEqual(a, b []rune) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// stepMatch moves the current match by delta (+1 next, -1 previous) and wraps
// past either end. It is a no-op when there are no matches.
func (s *transcriptSearch) stepMatch(delta int) {
	n := len(s.matches)
	if n == 0 {
		return
	}
	s.current = ((s.current+delta)%n + n) % n
}

// promptJumpTarget returns the start line of the user-prompt block to jump to
// from scroll offset top. dir is +1 for the next prompt and -1 for the previous
// one. starts must be ascending. ok is false when no prompt lies in that
// direction, so the jump clamps at the first or last prompt.
func promptJumpTarget(starts []int, top, dir int) (target int, ok bool) {
	if dir < 0 {
		for i := len(starts) - 1; i >= 0; i-- {
			if starts[i] < top {
				return starts[i], true
			}
		}
		return 0, false
	}
	for _, s := range starts {
		if s > top {
			return s, true
		}
	}
	return 0, false
}

// parseSearchCommand recognizes a trimmed "/search" or "/search <query>" line.
func parseSearchCommand(trimmed string) (query string, ok bool) {
	if trimmed == "/search" {
		return "", true
	}
	if rest, found := strings.CutPrefix(trimmed, "/search "); found {
		return strings.TrimSpace(rest), true
	}
	return "", false
}

// openTranscriptSearchLocked opens the search bar with query and jumps to the
// first match. Caller holds a.mu.
func (a *App) openTranscriptSearchLocked(query string) {
	a.search = transcriptSearch{active: true, query: query}
	a.refreshTranscriptSearchLocked(true)
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// closeTranscriptSearchLocked closes the search bar and clears its highlights.
// The scroll position is kept. Caller holds a.mu.
func (a *App) closeTranscriptSearchLocked() {
	a.search = transcriptSearch{}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// refreshTranscriptSearchLocked recomputes matches over the current viewport.
// The current match resets to the first one. When jump is set the viewport
// centers that match and disarms FollowEnd. Caller holds a.mu.
func (a *App) refreshTranscriptSearchLocked(jump bool) {
	a.search.matches = findTranscriptMatches(a.vp.Lines(), a.search.query)
	a.search.current = 0
	if jump {
		a.centerActiveMatchLocked()
	}
}

// stepTranscriptSearchLocked moves to the next or previous match over fresh
// matches, keeping the current index in range if the transcript has changed.
func (a *App) stepTranscriptSearchLocked(delta int) {
	prev := a.search.current
	a.search.matches = findTranscriptMatches(a.vp.Lines(), a.search.query)
	a.search.current = prev
	if a.search.current >= len(a.search.matches) {
		a.search.current = 0
	}
	a.search.stepMatch(delta)
	a.centerActiveMatchLocked()
}

// centerActiveMatchLocked scrolls so the current match sits near the middle of
// the viewport, with FollowEnd disarmed. It does nothing without matches.
func (a *App) centerActiveMatchLocked() {
	if len(a.search.matches) == 0 {
		return
	}
	vh := a.computeViewportHeightLocked()
	line := a.search.matches[a.search.current].line
	a.vp.ScrollTo(maxInt(0, line-vh/2), vh, true)
}

// jumpPromptLocked scrolls to the previous (dir -1) or next (dir +1) user prompt
// block. At the first prompt it does nothing; moving forward (dir > 0) when
// already at the bottom or when the target reaches the bottom keeps FollowEnd
// armed instead of showing a spurious "Scrolled up" indicator. Caller holds a.mu.
func (a *App) jumpPromptLocked(dir int) {
	vh := a.computeViewportHeightLocked()
	maxTop := maxInt(0, a.vp.LineCount()-vh)
	if dir > 0 && (a.vp.FollowEnd || a.vp.ScrollTop >= maxTop) {
		a.vp.ScrollToEnd(vh)
		return
	}
	starts := make([]int, len(a.userMessages))
	for i, u := range a.userMessages {
		starts[i] = u.startLine
	}
	if target, ok := promptJumpTarget(starts, a.vp.ScrollTop, dir); ok {
		if dir > 0 && target >= maxTop {
			a.vp.ScrollToEnd(vh)
			return
		}
		a.vp.ScrollTo(target, vh, true)
	}
}

// handleTranscriptSearchKeyLocked handles a key while the search bar is open.
// It returns true when the key was consumed. A consumed key releases a.mu. When
// it returns false, a.mu is still held and the key takes its normal path.
func (a *App) handleTranscriptSearchKeyLocked(msg tea.KeyPressMsg) bool {
	keyStr := msg.String()
	// tui.altScreen.search is a no-op while the bar is already open.
	if a.kb.hit(keyStr, kbAltSearch) {
		a.mu.Unlock()
		return true
	}
	switch {
	case a.kb.hit(keyStr, kbAltSearchClose):
		a.closeTranscriptSearchLocked()
	case a.kb.hit(keyStr, kbAltSearchNext) || keyStr == "ctrl+n":
		a.stepTranscriptSearchLocked(1)
	case a.kb.hit(keyStr, kbAltSearchPrevious) || keyStr == "ctrl+p":
		a.stepTranscriptSearchLocked(-1)
	case keyStr == "backspace":
		rs := []rune(a.search.query)
		if len(rs) == 0 {
			a.mu.Unlock()
			return true
		}
		a.search.query = string(rs[:len(rs)-1])
		a.refreshTranscriptSearchLocked(true)
	default:
		text := msg.Key().Text
		if text == "" {
			return false
		}
		for _, r := range text {
			if !unicode.IsControl(r) {
				a.search.query += string(r)
			}
		}
		a.refreshTranscriptSearchLocked(true)
	}
	a.mu.Unlock()
	return true
}

// transcriptSearchHighlights groups the current matches by viewport line. The
// current match is flagged active so it draws in a stronger style.
func (a *App) transcriptSearchHighlights() map[int][]searchSpan {
	if !a.search.active || len(a.search.matches) == 0 {
		return nil
	}
	out := make(map[int][]searchSpan)
	for i, m := range a.search.matches {
		out[m.line] = append(out[m.line], searchSpan{start: m.start, end: m.end, active: i == a.search.current})
	}
	return out
}

// searchSpan is one rune range to highlight within a viewport line.
type searchSpan struct {
	start, end int
	active     bool
}

// highlightSearchLine redraws line with each span highlighted in the active
// theme. Spans must be ordered and non-overlapping, as findTranscriptMatches
// produces them. The ANSI styling of the line is replaced by plain text.
func highlightSearchLine(line string, spans []searchSpan, p ThemePalette) string {
	if len(spans) == 0 {
		return line
	}
	runes := []rune(ansi.Strip(line))
	var b strings.Builder
	pos := 0
	for _, sp := range spans {
		start := minInt(maxInt(sp.start, pos), len(runes))
		end := minInt(maxInt(sp.end, start), len(runes))
		b.WriteString(string(runes[pos:start]))
		b.WriteString(searchSpanStyle(sp.active, p).Render(string(runes[start:end])))
		pos = end
	}
	b.WriteString(string(runes[pos:]))
	return b.String()
}

// searchSpanStyle picks the highlight for a match. The current match uses the
// selection colors; other matches use the notify foreground on a border background.
func searchSpanStyle(active bool, p ThemePalette) lipgloss.Style {
	if active {
		return lipgloss.NewStyle().Background(p.SelectionBg).Foreground(p.SelectionFg).Bold(true)
	}
	return lipgloss.NewStyle().Background(p.BorderFg).Foreground(p.NotifyFg)
}

// renderSearchBarLocked draws the one-line search bar shown above the editor.
func (a *App) renderSearchBarLocked(cols int) string {
	pal := a.palette
	count := "0 matches"
	switch {
	case a.search.query == "":
		count = "type to search"
	case len(a.search.matches) > 0:
		count = fmt.Sprintf("%d/%d", a.search.current+1, len(a.search.matches))
	}
	label := lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true).Render("/ ")
	query := lipgloss.NewStyle().Foreground(pal.NotifyFg).Render(a.search.query)
	hint := lipgloss.NewStyle().Foreground(pal.MutedFg).Render("  " + count +
		"  · enter next · shift+enter prev · esc close")
	return truncateToWidth(label+query+hint, cols)
}
