package markdown

import (
	"bytes"
	"strings"

	"github.com/alecthomas/chroma/v2"
	"github.com/alecthomas/chroma/v2/formatters"
	"github.com/alecthomas/chroma/v2/lexers"
	"github.com/alecthomas/chroma/v2/styles"
)

var (
	chromaStyle      = loadChromaStyle("github-dark")
	chromaStyleLight = loadChromaStyle("github")
	chromaFormatter  = loadChromaFormatter()
)

func loadChromaStyle(name string) *chroma.Style {
	if s := styles.Get(name); s != nil {
		return s
	}
	return styles.Fallback
}

func loadChromaFormatter() chroma.Formatter {
	if f := formatters.Get("terminal16m"); f != nil {
		return f
	}
	return formatters.Fallback
}

// TrimPartialClosingFence scans src for fenced code blocks. When streaming is
// true and the final fence is unclosed, it trims any trailing partial closing
// fence line (e.g. "`" or "“") so code blocks do not flicker mid-stream, and
// reports unclosedFence = true.
func TrimPartialClosingFence(src string, streaming bool) (cleaned string, unclosedFence bool) {
	if src == "" {
		return src, false
	}
	lines := strings.Split(src, "\n")
	var fenceChar byte
	fenceLen := 0

	for _, line := range lines {
		trimmedLeft := strings.TrimLeft(line, " ")
		if len(line)-len(trimmedLeft) > 3 {
			continue
		}
		if fenceChar == 0 {
			if ch, n := countLeadingFence(trimmedLeft); n >= 3 {
				// Backtick info strings cannot contain backticks.
				if ch == '`' && strings.ContainsRune(trimmedLeft[n:], '`') {
					continue
				}
				fenceChar = ch
				fenceLen = n
			}
			continue
		}
		// Inside open fence: check for valid closing fence.
		if ch, n := countLeadingFence(trimmedLeft); ch == fenceChar && n >= fenceLen {
			if strings.TrimSpace(trimmedLeft[n:]) == "" {
				fenceChar = 0
				fenceLen = 0
			}
		}
	}

	if !streaming || fenceChar == 0 {
		return src, false
	}

	// Currently inside an unclosed fence while streaming.
	if len(lines) > 0 {
		last := strings.TrimRight(lines[len(lines)-1], " \t\r")
		trimmedLast := strings.TrimLeft(last, " ")
		if len(last)-len(trimmedLast) <= 3 && len(trimmedLast) > 0 && len(trimmedLast) < fenceLen {
			allSame := true
			for i := 0; i < len(trimmedLast); i++ {
				if trimmedLast[i] != fenceChar {
					allSame = false
					break
				}
			}
			if allSame {
				lines = lines[:len(lines)-1]
			}
		}
	}
	return strings.Join(lines, "\n"), true
}

func countLeadingFence(s string) (byte, int) {
	if len(s) == 0 {
		return 0, 0
	}
	ch := s[0]
	if ch != '`' && ch != '~' {
		return 0, 0
	}
	n := 0
	for n < len(s) && s[n] == ch {
		n++
	}
	return ch, n
}

// RenderCodeBlock renders a backtick-free shaded code block (#161B22 surface,
// #1E2530 header with accent bar, Chroma 24-bit highlighting, or unified diff
// / Mermaid fallback).
func RenderCodeBlock(lang, code string, width int, streaming bool) []string {
	return renderCodeBlockWithPalette(lang, code, width, streaming, darkPalette)
}

func renderCodeBlockWithPalette(lang, code string, width int, streaming bool, pal Palette) []string {
	normLang := strings.ToLower(strings.TrimSpace(lang))
	displayLang := strings.TrimSpace(lang)
	if displayLang == "" {
		displayLang = "text"
	}

	accent := pal.fgAccentSettled
	if streaming {
		accent = pal.fgAccentStream
	}

	headerLabel := accent + "▎ " + pal.fgMuted + displayLang
	if normLang == "mermaid" {
		headerLabel = accent + "▎ " + pal.fgMuted + "mermaid (diagram fallback)"
	}
	if streaming {
		headerLabel += pal.fgAccentStream + " · streaming…"
	}
	out := []string{headerLabel + sgrReset}

	if normLang == "diff" || normLang == "patch" {
		out = append(out, renderDiffLinesWithPalette(code, width, streaming, pal)...)
		return out
	}

	trimmedCode := strings.TrimSuffix(code, "\n")
	if normLang == "mermaid" {
		for _, line := range strings.Split(trimmedCode, "\n") {
			out = append(out, accent+"▎ "+pal.fgCodeBlock+line+sgrReset)
		}
		return out
	}

	highlighted := highlightCodeWithPalette(normLang, trimmedCode, pal)
	for _, line := range strings.Split(highlighted, "\n") {
		line = strings.ReplaceAll(line, "\x1b[m", sgrReset)
		out = append(out, accent+"▎ "+line+sgrReset)
	}
	return out
}

func highlightCode(lang, code string) string {
	return highlightCodeWithPalette(lang, code, darkPalette)
}

func highlightCodeWithPalette(lang, code string, pal Palette) string {
	if code == "" {
		return ""
	}
	lexer := lexers.Get(lang)
	if lexer == nil {
		lexer = lexers.Fallback
	}
	lexer = chroma.Coalesce(lexer)
	iter, err := lexer.Tokenise(nil, code)
	if err != nil {
		return pal.fgCodeBlock + code
	}
	st := chromaStyle
	if pal.light {
		st = chromaStyleLight
	}
	var buf bytes.Buffer
	if err := chromaFormatter.Format(&buf, st, iter); err != nil {
		return pal.fgCodeBlock + code
	}
	return strings.TrimSuffix(buf.String(), "\n")
}
