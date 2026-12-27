package markdown

import (
	"image/color"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

var (
	pendingRGB = color.RGBA{0x11, 0x22, 0x33, 0xff}
	successRGB = color.RGBA{0x44, 0x55, 0x66, 0xff}
	errorRGB   = color.RGBA{0x77, 0x88, 0x99, 0xff}
)

func toolFillTones() Tones {
	return Tones{Tokens: theme.Tokens{
		ToolPendingBg: pendingRGB,
		ToolSuccessBg: successRGB,
		ToolErrorBg:   errorRGB,
	}}
}

func TestExpandedToolCardFillsEveryLineFullWidthWithStatusBackground(t *testing.T) {
	cases := []struct {
		name string
		card ToolCard
		bg   string
	}{
		{"running uses pending", ToolCard{Name: "bash", Summary: "ls", Running: true, Expanded: true, Output: "a\nb"}, "\x1b[48;2;17;34;51m"},
		{"ok uses success", ToolCard{Name: "bash", Summary: "ls", Status: "ok", Expanded: true, Output: "a\nb"}, "\x1b[48;2;68;85;102m"},
		{"error uses error", ToolCard{Name: "bash", Summary: "ls", IsError: true, Expanded: true, Output: "a\nb"}, "\x1b[48;2;119;136;153m"},
	}
	const width = 40
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			lines := RenderToolCardThemed(tc.card, width, false, toolFillTones())
			if len(lines) < 5 {
				t.Fatalf("expected header, spacer, and padded box, got %d lines", len(lines))
			}
			// Activity header and spacer stay on the terminal background (matching Pi Core).
			if strings.Contains(lines[0], tc.bg) || strings.Contains(lines[1], tc.bg) {
				t.Errorf("header and spacer must keep terminal background: %q / %q", lines[0], lines[1])
			}
			for i := 2; i < len(lines); i++ {
				line := lines[i]
				if !strings.HasPrefix(line, tc.bg) {
					t.Errorf("box line %d lacks status background %q: %q", i, tc.bg, line)
				}
				if w := ansi.StringWidth(line); w != width {
					t.Errorf("box line %d width = %d, want full width %d: %q", i, w, width, ansi.Strip(line))
				}
			}
		})
	}
}

func TestCollapsedToolCardHasNoBackgroundFill(t *testing.T) {
	lines := RenderToolCardThemed(ToolCard{Name: "bash", Summary: "ls", Status: "ok"}, 40, false, toolFillTones())
	if strings.Contains(lines[0], "48;2;68;85;102m") {
		t.Errorf("collapsed cards keep the terminal-native background: %q", lines[0])
	}
}

func TestExpandedToolCardWithoutThemeTokensKeepsTerminalBackground(t *testing.T) {
	lines := RenderToolCardThemed(ToolCard{Name: "bash", Summary: "ls", Status: "ok", Expanded: true, Output: "x"}, 40, false, Tones{})
	for _, line := range lines {
		if strings.Contains(line, "\x1b[48;2;") {
			t.Errorf("no theme token means no fill: %q", line)
		}
	}
}

func TestExpandedReadToolCardHighlightsTypeScriptWithSyntaxTokens(t *testing.T) {
	tones := Tones{Tokens: theme.Tokens{
		ToolSuccessBg:     successRGB,
		ToolTitle:         color.RGBA{0xd4, 0xd4, 0xd4, 0xff},
		Accent:            color.RGBA{0x8a, 0xbe, 0xb7, 0xff},
		SyntaxKeyword:     color.RGBA{0x56, 0x9c, 0xd6, 0xff},
		SyntaxFunction:    color.RGBA{0xdc, 0xdc, 0xaa, 0xff},
		SyntaxVariable:    color.RGBA{0x9c, 0xdc, 0xfe, 0xff},
		SyntaxPunctuation: color.RGBA{0xd4, 0xd4, 0xd4, 0xff},
	}}
	card := ToolCard{
		Name:     "read",
		Summary:  "read src/index.ts",
		Path:     "src/index.ts",
		Status:   "ok",
		Expanded: true,
		Output:   "export function main(argv) {}",
	}
	lines := RenderToolCardThemed(card, 60, false, tones)
	if len(lines) != 7 {
		t.Fatalf("expected 7 lines (header + spacer + 5-line box), got %d", len(lines))
	}
	title := lines[3]
	if !strings.Contains(title, "\x1b[1m\x1b[38;2;212;212;212mread\x1b[0m") || !strings.Contains(title, "\x1b[38;2;138;190;183msrc/index.ts") {
		t.Errorf("unexpected read box title: %q", title)
	}
	code := lines[5]
	for _, want := range []string{
		"\x1b[38;2;86;156;214mexport",
		"\x1b[38;2;86;156;214mfunction",
		"\x1b[38;2;220;220;170mmain",
		"\x1b[38;2;156;220;254margv",
	} {
		if !strings.Contains(code, want) {
			t.Errorf("read box code line missing %q: %q", want, code)
		}
	}
}
