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

// languageForPath returns a Chroma lexer name for a file path's extension, or
// empty when the path has no recognized code extension.
func languageForPath(p string) string {
	dot := strings.LastIndexByte(p, '.')
	if dot < 0 || dot == len(p)-1 {
		return ""
	}
	switch strings.ToLower(p[dot+1:]) {
	case "ts", "mts", "cts":
		return "typescript"
	case "tsx":
		return "tsx"
	case "js", "mjs", "cjs":
		return "javascript"
	case "jsx":
		return "jsx"
	case "go":
		return "go"
	case "py":
		return "python"
	case "rs":
		return "rust"
	case "sh", "bash", "zsh":
		return "bash"
	case "json":
		return "json"
	case "yaml", "yml":
		return "yaml"
	case "toml":
		return "toml"
	case "md", "markdown":
		return "markdown"
	case "css":
		return "css"
	case "html", "htm":
		return "html"
	case "sql":
		return "sql"
	case "c", "h":
		return "c"
	case "cc", "cpp", "cxx", "hpp":
		return "cpp"
	case "java":
		return "java"
	case "rb":
		return "ruby"
	default:
		return ""
	}
}

// highlightCodeWithTokens highlights code using Pi's syntax* theme tokens when
// present, matching Pi Core's highlightCode(code, lang) in theme.ts.
func highlightCodeWithTokens(lang, code string, pal Palette) string {
	if code == "" {
		return ""
	}
	lexer := lexers.Get(lang)
	if lexer == nil {
		return pal.fgText + code + sgrReset
	}
	lexer = chroma.Coalesce(lexer)
	iter, err := lexer.Tokenise(nil, code)
	if err != nil {
		return pal.fgText + code + sgrReset
	}
	tokens := iter.Tokens()

	pick := func(primary, fallback string) string {
		if primary != "" {
			return primary
		}
		return fallback
	}
	baseFg := pick(pal.fgToolTitle, pal.fgText)
	kwFg := pick(pal.fgSyntaxKeyword, pal.fgH1)
	fnFg := pick(pal.fgSyntaxFunction, pal.fgInlineCode)
	varFg := pick(pal.fgSyntaxVariable, baseFg)
	strFg := pick(pal.fgSyntaxString, pal.fgStatusOK)
	numFg := pick(pal.fgSyntaxNumber, pal.fgStatusWarn)
	cmtFg := pick(pal.fgSyntaxComment, pal.fgMuted)
	typeFg := pick(pal.fgSyntaxType, pal.fgAccentStream)
	opFg := pick(pal.fgSyntaxOperator, baseFg)
	punctFg := pick(pal.fgSyntaxPunct, baseFg)

	// Track function-header context ("function name(param1, param2)") so
	// Chroma tokens match highlight.js's hljs-function / hljs-title / hljs-params
	// spans used by Pi Core.
	sawFuncKw := false
	inFuncParams := false
	paramDepth := 0

	var b strings.Builder
	for i, tok := range tokens {
		if tok.Value == "" {
			continue
		}
		if tok.Type == chroma.TextWhitespace || tok.Type == chroma.Text {
			b.WriteString(tok.Value)
			continue
		}
		val := tok.Value
		var fg string
		switch {
		case tok.Type.InCategory(chroma.Comment):
			fg = cmtFg
		case tok.Type.InCategory(chroma.Keyword):
			switch tok.Type {
			case chroma.KeywordType:
				fg = typeFg
			case chroma.KeywordConstant:
				fg = numFg
			default:
				fg = kwFg
			}
			if val == "function" || val == "func" || val == "def" || val == "fn" {
				sawFuncKw = true
			}
		case tok.Type.InCategory(chroma.LiteralString):
			fg = strFg
		case tok.Type.InCategory(chroma.LiteralNumber):
			fg = numFg
		case tok.Type == chroma.NameFunction || tok.Type == chroma.NameFunctionMagic:
			fg = fnFg
			sawFuncKw = false
			if i+1 < len(tokens) && strings.HasPrefix(tokens[i+1].Value, "(") {
				inFuncParams = true
			}
		case tok.Type == chroma.NameClass || tok.Type == chroma.NameBuiltin || tok.Type == chroma.NameBuiltinPseudo:
			fg = typeFg
		case sawFuncKw && tok.Type.InCategory(chroma.Name):
			fg = fnFg
			sawFuncKw = false
			if i+1 < len(tokens) && strings.HasPrefix(tokens[i+1].Value, "(") {
				inFuncParams = true
			}
		case tok.Type.InCategory(chroma.NameVariable) || tok.Type == chroma.NameAttribute:
			fg = varFg
		case tok.Type.InCategory(chroma.Name):
			if inFuncParams && paramDepth > 0 {
				fg = varFg
			} else {
				fg = baseFg
			}
		case tok.Type.InCategory(chroma.Operator):
			fg = opFg
		case tok.Type == chroma.Punctuation:
			if sawFuncKw {
				sawFuncKw = false
				if strings.HasPrefix(val, "(") {
					inFuncParams = true
				}
			}
			if inFuncParams {
				// Emit each character in punctuation chunks like "()" or "){"
				// so opening/closing parens of the function signature get fnFg
				// and body braces get punctFg.
				for _, r := range val {
					if r == '(' {
						paramDepth++
						b.WriteString(fnFg)
						b.WriteRune(r)
						b.WriteString(sgrReset)
					} else if r == ')' && paramDepth > 0 {
						paramDepth--
						b.WriteString(fnFg)
						b.WriteRune(r)
						b.WriteString(sgrReset)
						if paramDepth == 0 {
							inFuncParams = false
						}
					} else {
						b.WriteString(punctFg)
						b.WriteRune(r)
						b.WriteString(sgrReset)
					}
				}
				continue
			}
			fg = punctFg
		default:
			fg = baseFg
		}
		// Preserve newlines outside SGR spans so per-line splitting keeps clean SGR.
		if strings.ContainsRune(val, '\n') {
			parts := strings.Split(val, "\n")
			for pi, part := range parts {
				if pi > 0 {
					b.WriteByte('\n')
				}
				if part != "" {
					b.WriteString(fg)
					b.WriteString(part)
					b.WriteString(sgrReset)
				}
			}
		} else {
			b.WriteString(fg)
			b.WriteString(val)
			b.WriteString(sgrReset)
		}
	}
	return b.String()
}
