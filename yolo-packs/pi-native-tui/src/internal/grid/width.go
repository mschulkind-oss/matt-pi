package grid

import (
	"unicode"
	"unicode/utf8"
)

// VisibleWidth returns the terminal display column width of s, ignoring ANSI
// CSI and OSC escape sequences.
func VisibleWidth(s string) int {
	total := 0
	for len(s) > 0 {
		if s[0] == '\x1b' {
			s = skipEscape(s)
			continue
		}
		_, w, rest := nextCluster(s)
		total += w
		s = rest
	}
	return total
}

// GraphemeWidth returns the terminal display column width of a single grapheme cluster.
func GraphemeWidth(cluster string) int {
	if cluster == "" {
		return 0
	}
	_, w, _ := nextCluster(cluster)
	return w
}

// skipEscape advances past an ANSI escape sequence starting at s[0] == '\x1b'.
func skipEscape(s string) string {
	if len(s) < 2 {
		return ""
	}
	switch s[1] {
	case '[': // CSI: \x1b[ ... final byte 0x40..0x7E
		for i := 2; i < len(s); i++ {
			if s[i] >= 0x40 && s[i] <= 0x7e {
				return s[i+1:]
			}
		}
		return ""
	case ']': // OSC: \x1b] ... (\x07 or \x1b\\)
		for i := 2; i < len(s); i++ {
			if s[i] == '\x07' {
				return s[i+1:]
			}
			if s[i] == '\x1b' && i+1 < len(s) && s[i+1] == '\\' {
				return s[i+2:]
			}
		}
		return ""
	default:
		return s[2:]
	}
}

// nextCluster extracts the next grapheme cluster from s and computes its display width.
func nextCluster(s string) (cluster string, width int, rest string) {
	if s == "" {
		return "", 0, ""
	}
	// Fast path for printable ASCII.
	if s[0] >= 0x20 && s[0] < 0x7f {
		if len(s) == 1 || s[1] < 0x80 {
			return s[:1], 1, s[1:]
		}
	}

	r, size := utf8.DecodeRuneInString(s)
	end := size
	w := runeWidth(r)

	// Regional indicator pairs (flags like 🇺🇸).
	if isRegionalIndicator(r) {
		if r2, size2 := utf8.DecodeRuneInString(s[end:]); size2 > 0 && isRegionalIndicator(r2) {
			end += size2
			return s[:end], 2, s[end:]
		}
	}

	for end < len(s) {
		nextR, nextSize := utf8.DecodeRuneInString(s[end:])
		if nextR == utf8.RuneError && nextSize == 1 {
			break
		}
		if nextR == 0x200d { // ZWJ joins the following rune into this cluster.
			end += nextSize
			if end < len(s) {
				joinedR, joinedSize := utf8.DecodeRuneInString(s[end:])
				end += joinedSize
				if jw := runeWidth(joinedR); jw > w {
					w = jw
				}
				if w < 2 {
					w = 2
				}
			}
			continue
		}
		if isExtend(nextR) {
			end += nextSize
			if nextR == 0xfe0f && w == 1 {
				w = 2
			}
			continue
		}
		break
	}
	return s[:end], w, s[end:]
}

func isRegionalIndicator(r rune) bool {
	return r >= 0x1f1e6 && r <= 0x1f1ff
}

func isExtend(r rune) bool {
	if r >= 0xfe00 && r <= 0xfe0f { // Variation selectors
		return true
	}
	if r >= 0xe0100 && r <= 0xe01ef { // Variation selectors supplement
		return true
	}
	if r >= 0x1f3fb && r <= 0x1f3ff { // Emoji skin tone modifiers
		return true
	}
	return unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Me, r) || unicode.Is(unicode.Mc, r)
}

func runeWidth(r rune) int {
	if r < 0x20 || (r >= 0x7f && r < 0xa0) {
		return 0
	}
	if isExtend(r) || r == 0x200d || r == 0x200b || r == 0xfeff {
		return 0
	}
	if isWideRune(r) {
		return 2
	}
	return 1
}

func isWideRune(r rune) bool {
	switch {
	case r >= 0x1100 && r <= 0x115f: // Hangul Jamo init
		return true
	case r == 0x2329 || r == 0x232a:
		return true
	case r >= 0x2e80 && r <= 0x303e: // CJK Radicals, Kangxi, Symbols
		return true
	case r >= 0x3040 && r <= 0xa4cf: // Hiragana, Katakana, CJK, Yi
		return true
	case r >= 0xac00 && r <= 0xd7a3: // Hangul Syllables
		return true
	case r >= 0xf900 && r <= 0xfaff: // CJK Compatibility Ideographs
		return true
	case r >= 0xfe10 && r <= 0xfe19: // Vertical forms
		return true
	case r >= 0xfe30 && r <= 0xfe6f: // CJK Compatibility Forms
		return true
	case r >= 0xff00 && r <= 0xff60: // Fullwidth Forms
		return true
	case r >= 0xffe0 && r <= 0xffe6:
		return true
	case r >= 0x1f300 && r <= 0x1faff: // Emoji & Pictographs
		return true
	case r >= 0x20000 && r <= 0x3fffd: // CJK Ext B..G
		return true
	default:
		return false
	}
}
