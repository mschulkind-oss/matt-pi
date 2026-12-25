package markdown

import (
	"image/color"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

// piDiffTones maps the three Pi diff tokens to distinct, recognisable colors.
func piDiffTones() Tones {
	return Tones{Tokens: theme.Tokens{
		ToolDiffAdded:   color.RGBA{0x10, 0xAA, 0x20, 0xff},
		ToolDiffRemoved: color.RGBA{0xBB, 0x10, 0x10, 0xff},
		ToolDiffContext: color.RGBA{0x80, 0x80, 0x90, 0xff},
	}}
}

const (
	piAddFg     = "\x1b[38;2;16;170;32m"
	piRemoveFg  = "\x1b[38;2;187;16;16m"
	piContextFg = "\x1b[38;2;128;128;144m"
	sgrInvOn    = "\x1b[7m"
	sgrInvOff   = "\x1b[27m"
)

func TestIsPiLineDiffDetectsLineNumberedDiffs(t *testing.T) {
	pi := " 10 func main() {\n-11     fmt.Println(\"hello\")\n+11     fmt.Println(\"goodbye\")\n 12 }"
	if !IsPiLineDiff(pi) {
		t.Fatalf("expected Pi line-numbered diff to be detected")
	}
	for name, text := range map[string]string{
		"plain prose":   "hello\nworld",
		"bullet list":   "- apples\n- pears",
		"unified diff":  "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new",
		"empty":         "",
		"no signed num": " 10 only context\n 11 more context",
	} {
		if IsPiLineDiff(text) {
			t.Errorf("%s: must not be detected as a Pi line diff: %q", name, text)
		}
	}
}

func TestRenderPiLineDiffUsesDiffTokensNotHardcodedTints(t *testing.T) {
	text := " 10 func main() {\n-11     fmt.Println(\"hello\")\n+11     fmt.Println(\"goodbye\")\n 12 }"
	lines := RenderToolCardThemed(ToolCard{
		ID: "c", Name: "edit", Summary: "main.go", Status: "ok", Expanded: true, Output: text,
	}, 60, false, piDiffTones())

	joined := strings.Join(lines, "\n")
	for _, want := range []string{piAddFg + "+11", piRemoveFg + "-11", piContextFg + " 10"} {
		if !strings.Contains(joined, want) {
			t.Errorf("expected %q in Pi diff output", want)
		}
	}
	if strings.Contains(joined, "48;2;18;38;30") || strings.Contains(joined, "48;2;42;21;25") {
		t.Errorf("Pi line diffs must not paint hardcoded red/green line tints")
	}
	plain := ansi.Strip(joined)
	if !strings.Contains(plain, "+11     fmt.Println(\"goodbye\")") {
		t.Errorf("expected added line text preserved, got %q", plain)
	}
}

func TestRenderPiLineDiffInvertsOnlyChangedWordsInSingleLinePair(t *testing.T) {
	text := "-11 fmt.Println(\"hello\")\n+11 fmt.Println(\"goodbye\")"
	lines := renderPiLineDiff(text, 80, darkPalette)
	if len(lines) != 2 {
		t.Fatalf("expected 2 rendered lines, got %d: %q", len(lines), lines)
	}
	removed, added := lines[0], lines[1]
	if !strings.Contains(removed, sgrInvOn+"hello"+sgrInvOff) {
		t.Errorf("removed line should invert changed word 'hello': %q", removed)
	}
	if !strings.Contains(added, sgrInvOn+"goodbye"+sgrInvOff) {
		t.Errorf("added line should invert changed word 'goodbye': %q", added)
	}
	if strings.Contains(removed, sgrInvOn+"fmt") || strings.Contains(added, sgrInvOn+"Println") {
		t.Errorf("unchanged words must not be inverted: removed=%q added=%q", removed, added)
	}
}

func TestRenderPiLineDiffKeepsLeadingIndentUninverted(t *testing.T) {
	text := "-5     return a\n+5     return b"
	lines := renderPiLineDiff(text, 80, darkPalette)
	if strings.Contains(lines[1], sgrInvOn+"    ") || strings.Contains(lines[1], sgrInvOn+" ") {
		t.Errorf("common indentation must not be inverted: %q", lines[1])
	}
	if !strings.Contains(lines[1], sgrInvOn+"b"+sgrInvOff) {
		t.Errorf("changed token 'b' should be inverted: %q", lines[1])
	}
}

func TestRenderPiLineDiffSkipsWordDiffWhenNotOneToOne(t *testing.T) {
	text := "-1 alpha beta\n-2 gamma\n+1 alpha delta\n+2 gamma"
	joined := strings.Join(renderPiLineDiff(text, 80, darkPalette), "\n")
	if strings.Contains(joined, sgrInvOn) {
		t.Errorf("multi-line hunks should show lines as-is without inverse: %q", joined)
	}
}

func TestRenderPiLineDiffPreservesTabAsSpaces(t *testing.T) {
	lines := renderPiLineDiff(" 3 \tx", 80, darkPalette)
	if strings.Contains(ansi.Strip(lines[0]), "\t") {
		t.Errorf("tabs should be replaced with spaces: %q", lines[0])
	}
}
