package markdown

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestRenderCodeBlockBacktickFreeAndStreaming(t *testing.T) {
	src := "Here is code:\n\n```go\npackage main\nfunc main() {}\n``"
	lines := Render(src, Options{Width: 60, Streaming: true})
	joined := strings.Join(lines, "\n")

	if strings.Contains(joined, "```") {
		t.Fatalf("expected backtick-free code block, got literal triple backticks in:\n%s", joined)
	}
	if strings.Contains(ansi.Strip(joined), "``") {
		t.Fatalf("expected partial closing fence to be trimmed, got:\n%s", ansi.Strip(joined))
	}
	if strings.Contains(joined, "48;2;30;37;48") || strings.Contains(joined, "48;2;22;27;34") {
		t.Fatalf("expected terminal-native background (no hardcoded navy surface fills) in:\n%q", joined)
	}
	if !strings.Contains(joined, "▎ ") || !strings.Contains(joined, "go") {
		t.Fatalf("expected accent bar and language header, got:\n%s", ansi.Strip(joined))
	}
	if !strings.Contains(joined, "· streaming…") {
		t.Fatalf("expected streaming indicator on unclosed fence, got:\n%s", ansi.Strip(joined))
	}

	// Settled block should not show streaming indicator.
	settledSrc := "```go\npackage main\n```"
	settled := strings.Join(Render(settledSrc, Options{Width: 60, Streaming: true}), "\n")
	if strings.Contains(settled, "· streaming…") {
		t.Fatalf("did not expect streaming indicator on closed fence, got:\n%s", ansi.Strip(settled))
	}
}

func TestRenderGFMTableAndBlockquote(t *testing.T) {
	src := "> Quoted wisdom\n\n| Name | Status |\n| --- | --- |\n| tui | ok |\n"
	lines := Render(src, Options{Width: 60})
	plain := ansi.Strip(strings.Join(lines, "\n"))
	raw := strings.Join(lines, "\n")

	if !strings.Contains(raw, "\x1b[3m") || !strings.Contains(plain, "│ Quoted wisdom") {
		t.Fatalf("expected italic blockquote with border, got:\n%s", raw)
	}
	for _, boxChar := range []string{"┌", "┬", "┐", "├", "┼", "┤", "└", "┴", "┘", "│"} {
		if !strings.Contains(plain, boxChar) {
			t.Fatalf("expected box-drawn table border %q in:\n%s", boxChar, plain)
		}
	}
}

func TestRenderOSC8FileLinks(t *testing.T) {
	src := "See [app.go](file:///workspace/app.go) and [main.go](/workspace/main.go)."
	lines := Render(src, Options{Width: 80})
	raw := strings.Join(lines, "\n")

	if !strings.Contains(raw, "\x1b]8;;file:///workspace/app.go\x07") {
		t.Fatalf("expected OSC-8 file:// link for app.go, got:\n%q", raw)
	}
	if !strings.Contains(raw, "\x1b]8;;file:///workspace/main.go\x07") {
		t.Fatalf("expected OSC-8 file:// link for normalized /workspace/main.go, got:\n%q", raw)
	}
}

func TestRenderUnifiedDiff(t *testing.T) {
	src := "```diff\n--- a/foo.go\n+++ b/foo.go\n@@ -1,2 +1,2 @@\n-oldLine()\n+newLine()\n```"
	lines := Render(src, Options{Width: 60})
	raw := strings.Join(lines, "\n")

	if !strings.Contains(raw, "48;2;18;38;30") {
		t.Fatalf("expected #12261E green diff background")
	}
	if !strings.Contains(raw, "48;2;42;21;25") {
		t.Fatalf("expected #2A1519 red diff background")
	}
}

func TestRenderMermaidFallback(t *testing.T) {
	src := "```mermaid\ngraph TD\n  A --> B\n```"
	lines := Render(src, Options{Width: 60})
	raw := strings.Join(lines, "\n")
	plain := ansi.Strip(raw)

	if strings.Contains(raw, "\x1b_G") {
		t.Fatalf("did not expect Kitty graphics protocol for deferred mermaid")
	}
	if !strings.Contains(plain, "mermaid (diagram fallback)") || !strings.Contains(plain, "A --> B") {
		t.Fatalf("expected plain mermaid fallback, got:\n%s", plain)
	}
}

func TestRenderToolCardCollapsedAndExpanded(t *testing.T) {
	card := ToolCard{
		ID:       "call-1",
		Name:     "edit",
		Summary:  "app.go",
		Output:   "--- a/app.go\n+++ b/app.go\n@@ -1 +1 @@\n-old\n+new",
		Expanded: false,
	}
	collapsed := RenderToolCard(card, 80)
	if len(collapsed) != 1 {
		t.Fatalf("expected 1 line when collapsed, got %d", len(collapsed))
	}
	collapsedPlain := ansi.Strip(collapsed[0])
	if !strings.Contains(collapsedPlain, "✓") || !strings.Contains(collapsedPlain, "edit") || !strings.Contains(collapsedPlain, "app.go") {
		t.Fatalf("unexpected collapsed header: %s", collapsedPlain)
	}
	if strings.Contains(collapsed[0], "48;2;20;25;34") {
		t.Fatalf("expected terminal-native background (no hardcoded navy tool card fill)")
	}

	card.Expanded = true
	expanded := RenderToolCard(card, 80)
	if len(expanded) < 5 {
		t.Fatalf("expected multi-line expanded card, got %d lines", len(expanded))
	}
	expandedPlain := ansi.Strip(expanded[0])
	if !strings.Contains(expandedPlain, "✓") || !strings.Contains(expandedPlain, "edit") || !strings.Contains(expandedPlain, "app.go") {
		t.Fatalf("unexpected expanded header: %s", expandedPlain)
	}
	joined := strings.Join(expanded, "\n")
	if !strings.Contains(joined, "48;2;18;38;30") || !strings.Contains(joined, "48;2;42;21;25") {
		t.Fatalf("expected diff tints inside expanded tool card")
	}
}

func TestRenderToolCardMultilineSummaryStaysSingleLine(t *testing.T) {
	card := ToolCard{
		ID:       "call-bash-1",
		Name:     "bash",
		Summary:  "echo \"line 1\"\nrg -l foo bar\necho \"line 3\"",
		Expanded: false,
	}
	collapsed := RenderToolCard(card, 80)
	if len(collapsed) != 1 {
		t.Fatalf("expected 1 line when collapsed, got %d", len(collapsed))
	}
	if strings.ContainsAny(collapsed[0], "\r\n") {
		t.Fatalf("collapsed tool card header must not contain embedded newlines: %q", collapsed[0])
	}
	plain := ansi.Strip(collapsed[0])
	if !strings.Contains(plain, "shell") || strings.Contains(plain, "bash") || !strings.Contains(plain, "echo \"line 1\" rg -l foo bar") {
		t.Fatalf("unexpected sanitized summary: %q", plain)
	}
}

func TestRenderDiffLinesNativeBackground(t *testing.T) {
	diff := "--- a/a.go\n+++ b/a.go\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n"
	lines := RenderDiffLines(diff, 80, false)
	joined := strings.Join(lines, "\n")
	if strings.Contains(joined, "48;2;22;27;34") {
		t.Fatalf("diff context/header lines should not emit hardcoded navy bg #161B22: %q", joined)
	}
	if !strings.Contains(joined, "48;2;18;38;30") || !strings.Contains(joined, "48;2;42;21;25") {
		t.Fatalf("expected green/red diff tints, got %q", joined)
	}
}

func TestRenderLightThemeAdaptsColors(t *testing.T) {
	src := "# Heading\n\nBody text with `code`.\n"
	darkOut := strings.Join(Render(src, Options{Width: 80, Light: false}), "\n")
	lightOut := strings.Join(Render(src, Options{Width: 80, Light: true}), "\n")
	if darkOut == lightOut {
		t.Fatalf("expected light theme rendering to differ from dark theme")
	}
	// Heading and inline code adapt to light palette; unmarked body text uses
	// terminal default foreground to match Pi Core's Markdown defaultTextStyle.
	if !strings.Contains(lightOut, "38;2;9;105;218") || !strings.Contains(lightOut, "38;2;5;80;174") {
		t.Fatalf("expected light-theme heading/code foregrounds, got %q", lightOut)
	}
	if !strings.Contains(lightOut, "\n\nBody text with ") {
		t.Fatalf("expected assistant body text to use default foreground (no SGR fg prefix), got %q", lightOut)
	}
}

func TestRenderPaddingXNonCodeBlocksAndCodeFlush(t *testing.T) {
	const width = 24 // content width = width - 2 = 22
	src := strings.Join([]string{
		"# Title Heading Here Too Long",
		"",
		"alpha beta gamma delta epsilon zeta",
		"",
		"- item one wraps past twenty two columns",
		"",
		"> quoted text wraps past twenty two cols",
		"",
		"| Name | Status |",
		"| --- | --- |",
		"| tui | ok |",
		"",
		"```go",
		"func main() {}",
		"```",
		"",
		"    indentedCode()",
	}, "\n")

	lines := Render(src, Options{Width: width, PaddingX: 1})
	if len(lines) == 0 {
		t.Fatalf("expected rendered lines")
	}

	plain := make([]string, len(lines))
	for i, l := range lines {
		plain[i] = ansi.Strip(l)
	}

	findLine := func(needle string) string {
		for _, p := range plain {
			if strings.Contains(p, needle) {
				return p
			}
		}
		t.Fatalf("missing line containing %q in:\n%s", needle, strings.Join(plain, "\n"))
		return ""
	}

	// Non-code blocks start at col 1 and wrap within width - 2 (+ 1 left margin => <= width - 1).
	for _, needle := range []string{"Title Heading", "alpha beta", "• item one", "│ quoted text", "┌", "│ Name", "└"} {
		line := findLine(needle)
		if !strings.HasPrefix(line, " ") {
			t.Errorf("non-code line %q must start with 1-space left margin, got %q", needle, line)
		}
		if strings.HasPrefix(line, "  ") {
			t.Errorf("non-code line %q must have 1-space (not 2-space) left margin, got %q", needle, line)
		}
		if w := ansi.StringWidth(line); w > width-1 {
			t.Errorf("non-code line %q width = %d, want <= %d (wrap at width-2 + 1 left margin): %q", needle, w, width-1, line)
		}
	}

	// Paragraph wrapping respects width - 2 (22 cols): "alpha beta gamma delta" is 22 chars,
	// so "epsilon" must wrap onto the next line, also starting with a 1-space left margin.
	epsLine := findLine("epsilon")
	if !strings.HasPrefix(epsLine, " ") {
		t.Errorf("wrapped paragraph continuation must start with 1-space margin, got %q", epsLine)
	}

	// Fenced code block stays flush at column 0 (width).
	fencedHeader := findLine("go")
	if strings.HasPrefix(fencedHeader, " ") {
		t.Errorf("fenced code header must stay flush at col 0, got %q", fencedHeader)
	}
	fencedBody := findLine("func main()")
	if strings.HasPrefix(fencedBody, " ") {
		t.Errorf("fenced code body must stay flush at col 0, got %q", fencedBody)
	}

	// Indented code block stays flush at column 0 (width).
	indentedBody := findLine("indentedCode()")
	if strings.HasPrefix(indentedBody, " ") {
		t.Errorf("indented code body must stay flush at col 0, got %q", indentedBody)
	}
}

func TestRenderPaddingXDroppedBelowWidthThree(t *testing.T) {
	for _, w := range []int{1, 2} {
		lines := Render("ab", Options{Width: w, PaddingX: 1})
		if len(lines) == 0 {
			t.Fatalf("width=%d: expected rendered lines", w)
		}
		first := ansi.Strip(lines[0])
		if strings.HasPrefix(first, " ") {
			t.Fatalf("width=%d: expected PaddingX to drop to 0 below width 3, got %q", w, first)
		}
	}
}

func TestThinkingLinesUseOneColumnMargin(t *testing.T) {
	lines := ThinkingLines("Check **the** entry point.", 40, false, Tones{})
	if len(lines) == 0 {
		t.Fatalf("expected thinking lines")
	}
	first := ansi.Strip(lines[0])
	if !strings.HasPrefix(first, " Check the entry point.") {
		t.Fatalf("expected ThinkingLines to start at col 1, got %q", first)
	}
	narrow := ThinkingLines("ab", 2, false, Tones{})
	if len(narrow) == 0 || strings.HasPrefix(ansi.Strip(narrow[0]), " ") {
		t.Fatalf("expected ThinkingLines to drop margin at width < 3, got %q", narrow)
	}
}

func TestWrapStyledPreservesSGRAcrossLineBreaks(t *testing.T) {
	lines := wrapStyled("\x1b[1;38;2;10;20;30mhello world\x1b[0m", 6)
	if len(lines) < 2 {
		t.Fatalf("expected wrapped lines, got %v", lines)
	}
	if !strings.HasSuffix(lines[0], sgrReset) {
		t.Fatalf("expected first line to close SGR with reset, got %q", lines[0])
	}
	if !strings.HasPrefix(lines[1], "\x1b[1;38;2;10;20;30m") {
		t.Fatalf("expected continuation line to re-emit active SGR, got %q", lines[1])
	}
}

func TestPadSurfaceLineRestoresBgAfterShortReset(t *testing.T) {
	bg := SGRBackground(10, 20, 30)
	out := padSurfaceLine("a\x1b[mb", bg, 5)
	if !strings.Contains(out, "\x1b[m"+bg) {
		t.Fatalf("expected background restored after short reset \\x1b[m, got %q", out)
	}
}

func TestMultilineCodeSpanAndMultiChildLink(t *testing.T) {
	codeLines := Render("`foo\nbar`", Options{Width: 40})
	if got := ansi.Strip(strings.Join(codeLines, "\n")); got != "foo bar" {
		t.Fatalf("expected multiline code span to preserve space, got %q", got)
	}

	linkLines := Render("[foo *bar* baz](https://example.com)", Options{Width: 80})
	joined := strings.Join(linkLines, "\n")
	// "foo ", "*bar*", and " baz" must all carry link underline and link color.
	if !strings.Contains(joined, darkPalette.fgLink+sgrUnder+"foo "+sgrReset) {
		t.Fatalf("expected 'foo ' in link to have fgLink+underline, got %q", joined)
	}
	if !strings.Contains(joined, darkPalette.fgLink+sgrItalic+sgrUnder+"bar"+sgrReset) {
		t.Fatalf("expected 'bar' in link to have fgLink+italic+underline, got %q", joined)
	}
	if !strings.Contains(joined, darkPalette.fgLink+sgrUnder+" baz"+sgrReset) {
		t.Fatalf("expected ' baz' in link to keep fgLink+underline after emphasis, got %q", joined)
	}
}

func TestHighlightCodeGoReceiverAndAnonJSFunc(t *testing.T) {
	pal := darkPalette
	pal.fgSyntaxFunction = "\x1b[38;2;111;222;111m"
	pal.fgSyntaxVariable = "\x1b[38;2;200;100;50m"

	goOut := highlightCodeWithTokens("go", "func (r *Srv) Handle() {}", pal)
	if strings.Contains(goOut, pal.fgSyntaxFunction+"r"+sgrReset) {
		t.Fatalf("Go method receiver 'r' must not be colored as function name: %q", goOut)
	}
	if !strings.Contains(goOut, pal.fgSyntaxFunction+"Handle"+sgrReset) {
		t.Fatalf("Go method 'Handle' should be colored as function name: %q", goOut)
	}

	jsOut := highlightCodeWithTokens("javascript", "const f = function(a, b) { return a; };", pal)
	if strings.Contains(jsOut, pal.fgSyntaxFunction+"a"+sgrReset) || strings.Contains(jsOut, pal.fgSyntaxFunction+"b"+sgrReset) {
		t.Fatalf("anonymous JS function params must not be colored as function names: %q", jsOut)
	}
}

func TestBlockquoteRestoresItalicMutedAfterInlineReset(t *testing.T) {
	lines := Render("> hello **bold** world", Options{Width: 60})
	if len(lines) != 1 {
		t.Fatalf("expected 1 line, got %d: %v", len(lines), lines)
	}
	wantSuffix := sgrReset + sgrItalic + darkPalette.fgMuted + " world" + sgrReset
	if !strings.Contains(lines[0], wantSuffix) {
		t.Fatalf("expected blockquote to restore italic+muted after inline reset, got %q", lines[0])
	}
}

func BenchmarkRenderStreamingMarkdown(b *testing.B) {
	src := "# Heading\n\nStreaming **markdown** with `inline` and [link](file:///a.go).\n\n```go\nfunc add(a, b int) int {\n\treturn a + b\n}\n```\n"
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_ = Render(src, Options{Width: 100, Streaming: true})
	}
}
