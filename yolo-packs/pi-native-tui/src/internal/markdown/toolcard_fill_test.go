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
			if len(lines) < 2 {
				t.Fatalf("expected header plus body, got %d lines", len(lines))
			}
			for i, line := range lines {
				if !strings.HasPrefix(line, tc.bg) {
					t.Errorf("line %d lacks status background %q: %q", i, tc.bg, line)
				}
				if w := ansi.StringWidth(line); w != width {
					t.Errorf("line %d width = %d, want full width %d: %q", i, w, width, ansi.Strip(line))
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
