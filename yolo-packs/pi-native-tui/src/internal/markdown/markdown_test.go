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
	if !strings.Contains(lightOut, "38;2;31;35;40") {
		t.Fatalf("expected dark-on-light text foreground #1F2328 in light theme, got %q", lightOut)
	}
}

func BenchmarkRenderStreamingMarkdown(b *testing.B) {
	src := "# Heading\n\nStreaming **markdown** with `inline` and [link](file:///a.go).\n\n```go\nfunc add(a, b int) int {\n\treturn a + b\n}\n```\n"
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_ = Render(src, Options{Width: 100, Streaming: true})
	}
}
