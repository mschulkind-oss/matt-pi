package markdown

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

// accentSGR and mutedSGR are theme colors that differ from the built-in palette, so a test can see which one drew a cell.
const (
	accentSGR   = "\x1b[38;2;1;2;3m"
	mutedSGR    = "\x1b[38;2;4;5;6m"
	thinkingSGR = "\x1b[38;2;7;8;9m"
	builtinBlue = "96;165;250" // #60A5FA, the hardcoded activity accent before theming
)

func TestRowKindMapsBashToShellAndKeepsFileCategories(t *testing.T) {
	cases := map[string]string{
		"bash":       "shell",
		"powershell": "shell",
		"read":       "read",
		"write":      "write",
		"edit":       "edit",
		"thinking":   "thinking",
	}
	for name, want := range cases {
		if got := RowKind(name); got != want {
			t.Errorf("RowKind(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestToolCardShellRowUsesShellCategoryAndDollarDescription(t *testing.T) {
	card := ToolCard{Name: "bash", Summary: "$ go test ./...", Status: "ok"}
	plain := ansi.Strip(RenderToolCard(card, 100)[0])
	if !strings.Contains(plain, "shell") {
		t.Fatalf("shell row must use the shell category, got %q", plain)
	}
	if strings.Contains(plain, "bash") {
		t.Fatalf("shell row must not show the bash category, got %q", plain)
	}
	if !strings.Contains(plain, "$ go test ./...") {
		t.Fatalf("shell row must keep its $ description, got %q", plain)
	}
}

func TestFileRowsKeepReadWriteEditCategoriesAndPaths(t *testing.T) {
	cases := []struct {
		name, summary string
	}{
		{"read", "read roadmap.md:1-60"},
		{"write", "write notes/out.md"},
		{"edit", "edit internal/app.go"},
	}
	for _, c := range cases {
		plain := ansi.Strip(RenderToolCard(ToolCard{Name: c.name, Summary: c.summary, Status: "ok"}, 100)[0])
		if !strings.Contains(plain, c.name) {
			t.Errorf("%s row missing its category: %q", c.name, plain)
		}
		if !strings.Contains(plain, c.summary) {
			t.Errorf("%s row missing description %q: %q", c.name, c.summary, plain)
		}
	}
}

func TestActivityRowCategoryUsesThemeAccentAndMuted(t *testing.T) {
	data := ActivityRowData{
		Type:        "read",
		Description: "read a.go",
		Metadata:    "ok",
		StartedAt:   int64Ptr(1_700_000_000_000),
	}
	themed := FormatActivityRowTones(data, 100, false, Tones{Accent: accentSGR, Muted: mutedSGR})
	if !strings.Contains(themed, accentSGR) {
		t.Fatalf("category must use the theme accent, got %q", themed)
	}
	if strings.Contains(themed, mutedSGR) {
		t.Fatalf("clock and counts are dim cells and must not use the theme muted color, got %q", themed)
	}
	if !strings.Contains(themed, fgAccentSettled) {
		t.Fatalf("clock and counts must use the dim color (built-in fallback), got %q", themed)
	}
	if strings.Contains(themed, builtinBlue) {
		t.Fatalf("themed row must not keep the hardcoded bright blue, got %q", themed)
	}

	builtin := FormatActivityRow(data, 100, false, false)
	if !strings.Contains(builtin, builtinBlue) {
		t.Fatalf("unthemed row must keep the built-in accent (no regression), got %q", builtin)
	}
}

func TestThinkingLinesAreItalicMarkdownWithoutRawMarkersOrGutter(t *testing.T) {
	src := "**Plan** first\n\nCheck `go test` now."
	lines := ThinkingLines(src, 80, false, Tones{Thinking: thinkingSGR})
	raw := strings.Join(lines, "\n")
	plain := ansi.Strip(raw)

	if strings.Contains(plain, "**") {
		t.Fatalf("thinking must not leave raw ** markers, got %q", plain)
	}
	if strings.Contains(plain, "│") {
		t.Fatalf("thinking must not draw a left gutter bar, got %q", plain)
	}
	if !strings.Contains(plain, "Plan first") || !strings.Contains(plain, "Check go test now.") {
		t.Fatalf("thinking must keep its text, got %q", plain)
	}
	if !strings.Contains(raw, sgrItalic) {
		t.Fatalf("thinking text must be italic, got %q", raw)
	}
	if !strings.Contains(raw, thinkingSGR) {
		t.Fatalf("thinking text must use the theme thinkingText color, got %q", raw)
	}
}

func TestExpandedThinkingCardHasNoGutterAndIsItalic(t *testing.T) {
	card := ToolCard{
		Name:     "thinking",
		Summary:  "Plan first",
		Output:   "**Plan** first",
		Status:   "info",
		Expanded: true,
	}
	lines := RenderToolCardThemed(card, 80, false, Tones{Thinking: thinkingSGR})
	if len(lines) < 2 {
		t.Fatalf("expanded thinking must render a body, got %d lines", len(lines))
	}
	for _, line := range lines[1:] {
		if strings.Contains(ansi.Strip(line), "│") {
			t.Fatalf("expanded thinking body must have no │ gutter: %q", ansi.Strip(line))
		}
	}
	if !strings.Contains(ansi.Strip(strings.Join(lines[1:], "\n")), "Plan first") {
		t.Fatalf("expanded thinking body must keep its text")
	}
	if !strings.Contains(strings.Join(lines[1:], "\n"), sgrItalic) {
		t.Fatalf("expanded thinking body must be italic")
	}
}
