package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"charm.land/bubbles/v2/list"
	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/grid"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
)

// CellJson is a single normalized terminal grid cell for Storybook SVG rendering.
type CellJson struct {
	Ch        string `json:"ch"`
	Fg        string `json:"fg,omitempty"`
	Bg        string `json:"bg,omitempty"`
	Bold      bool   `json:"bold,omitempty"`
	Italic    bool   `json:"italic,omitempty"`
	Underline bool   `json:"underline,omitempty"`
	Dim       bool   `json:"dim,omitempty"`
	W         int    `json:"w,omitempty"`
}

// RowJson is one horizontal row of normalized cells.
type RowJson struct {
	Cells []CellJson `json:"cells"`
}

// FrameJson is the normalized renderer output consumed by the SVG/HTML compiler.
type FrameJson struct {
	ID       string    `json:"id"`
	Title    string    `json:"title"`
	Category string    `json:"category"`
	Surface  string    `json:"surface"`
	State    string    `json:"state"`
	Width    int       `json:"width"`
	Runtime  string    `json:"runtime"`
	Note     string    `json:"note,omitempty"`
	Rows     []RowJson `json:"rows"`
}

// ansi16Palette maps standard 16 ANSI colors to Tokyo Night-aligned hex values.
var ansi16Palette = [16]string{
	"#15161e", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
	"#414868", "#f7768e", "#9ece6a", "#e0af68",
	"#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
}

func colorToHex(c grid.Color) string {
	switch c.Mode {
	case grid.ColorRGB:
		return fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B)
	case grid.Color16:
		return ansi16Palette[c.R%16]
	case grid.Color256:
		return xterm256ToHex(c.R)
	default:
		return ""
	}
}

func xterm256ToHex(idx uint8) string {
	if idx < 16 {
		return ansi16Palette[idx]
	}
	if idx >= 232 {
		v := uint8(8 + int(idx-232)*10)
		return fmt.Sprintf("#%02x%02x%02x", v, v, v)
	}
	n := int(idx - 16)
	r := n / 36
	g := (n / 6) % 6
	b := n % 6
	scale := func(v int) uint8 {
		if v == 0 {
			return 0
		}
		return uint8(55 + v*40)
	}
	return fmt.Sprintf("#%02x%02x%02x", scale(r), scale(g), scale(b))
}

func linesToRows(lines []string, width int) []RowJson {
	if len(lines) == 0 || width <= 0 {
		return []RowJson{}
	}
	buf := grid.NewBuffer(width, len(lines))
	for y, line := range lines {
		buf.DrawText(0, y, line, grid.Style{})
	}

	rows := make([]RowJson, len(lines))
	for y := 0; y < len(lines); y++ {
		cells := make([]CellJson, 0, width)
		for x := 0; x < width; x++ {
			c := buf.At(x, y)
			if c.Width == 0 {
				// Continuation cell for a preceding wide glyph.
				continue
			}
			fg := colorToHex(c.Style.FG)
			bg := colorToHex(c.Style.BG)
			if c.Style.Attrs&grid.AttrInverse != 0 {
				fg, bg = bg, fg
				if fg == "" {
					fg = "#11131a"
				}
				if bg == "" {
					bg = "#c0caf5"
				}
			}
			ch := c.Cluster
			if ch == "" {
				ch = " "
			}
			w := int(c.Width)
			if w <= 0 {
				w = 1
			}
			cj := CellJson{
				Ch:        ch,
				Fg:        fg,
				Bg:        bg,
				Bold:      c.Style.Attrs&grid.AttrBold != 0,
				Italic:    c.Style.Attrs&grid.AttrItalic != 0,
				Underline: c.Style.Attrs&grid.AttrUnderline != 0,
				Dim:       c.Style.Attrs&grid.AttrDim != 0,
			}
			if w > 1 {
				cj.W = w
			}
			cells = append(cells, cj)
		}
		// Trim trailing unstyled spaces to keep FrameJson compact.
		lastNonEmpty := -1
		for i := len(cells) - 1; i >= 0; i-- {
			c := cells[i]
			if c.Ch != " " || c.Bg != "" || c.Underline {
				lastNonEmpty = i
				break
			}
		}
		if lastNonEmpty >= 0 {
			cells = cells[:lastNonEmpty+1]
		} else {
			cells = []CellJson{}
		}
		rows[y] = RowJson{Cells: cells}
	}
	return rows
}

type storyPickerItem struct {
	title string
	desc  string
}

func (i storyPickerItem) Title() string       { return i.title }
func (i storyPickerItem) Description() string { return i.desc }
func (i storyPickerItem) FilterValue() string { return i.title + " " + i.desc }

// renderPickerStory draws the model picker as a stand-in for the app's two
// styles. modal=false is the default inline layout: the list between two rules,
// where the editor sits in the app. modal=true is the opt-in pickerStyle "modal" box.
// This binary cannot import the app's package main, so both are drawn here.
func renderPickerStory(width int, modal bool) []string {
	delegate := list.NewDefaultDelegate()
	delegate.Styles = list.NewDefaultItemStyles(true)

	pw := width - 8
	if pw > 76 {
		pw = 76
	}
	if pw < 36 {
		pw = 36
	}
	items := []list.Item{
		storyPickerItem{title: "claude-sonnet-4.6", desc: "anthropic · 200k context · fast reasoning"},
		storyPickerItem{title: "gpt-5.4", desc: "openai · 400k context · coding & analysis"},
		storyPickerItem{title: "gemini-3-pro", desc: "google · 1M context · multimodal"},
	}
	m := list.New(items, delegate, pw, 12)
	m.Title = "Select Model"
	m.Styles = list.DefaultStyles(true)
	m.SetShowHelp(false)
	m.SetShowStatusBar(true)
	m.SetShowPagination(false)

	if !modal {
		rule := strings.Repeat("─", width)
		return append([]string{rule}, append(strings.Split(m.View(), "\n"), rule)...)
	}

	box := lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(lipgloss.Color("#30363D")).
		Padding(0, 1).
		Render(m.View())

	return strings.Split(box, "\n")
}

func buildStories() []FrameJson {
	widths := []int{80, 120, 160}
	var stories []FrameJson

	mdSample := strings.Join([]string{
		"# Native TUI Markdown",
		"",
		"Supports **bold**, *italic*, `inlineCode()`, and [design doc](file:///workspace/docs/design/ui-storybook.md).",
		"",
		"| Surface | Runtime | Status |",
		"| :--- | :--- | :--- |",
		"| Markdown | Go | Shipped |",
		"| Status Bar | TypeScript | Active |",
		"",
		"```go",
		"func RenderFrame(w int) []string {",
		"\treturn markdown.Render(\"# Hello\", markdown.Options{Width: w})",
		"}",
		"```",
	}, "\n")

	for _, w := range widths {
		lines := markdown.Render(mdSample, markdown.Options{Width: w})
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-markdown-rich-%d", w),
			Title:    fmt.Sprintf("Markdown Rich Document (%d cols)", w),
			Category: "markdown",
			Surface:  "native-tui",
			State:    "idle",
			Width:    w,
			Runtime:  "go",
			Note:     "Real internal/markdown.Render with headings, GFM table, OSC-8 link, and Chroma Go code block.",
			Rows:     linesToRows(lines, w),
		})
	}

	streamingMd := strings.Join([]string{
		"## Streaming Code Fence",
		"",
		"```ts",
		"export function planStatusBar(width: number) {",
		"  return { rows: width >= 140 ? 1 : 2 };",
	}, "\n")

	for _, w := range widths {
		lines := markdown.Render(streamingMd, markdown.Options{Width: w, Streaming: true})
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-markdown-streaming-%d", w),
			Title:    fmt.Sprintf("Markdown Streaming Fence (%d cols)", w),
			Category: "markdown",
			Surface:  "native-tui",
			State:    "streaming",
			Width:    w,
			Runtime:  "go",
			Note:     "Real internal/markdown.Render with Streaming: true and unclosed fence.",
			Rows:     linesToRows(lines, w),
		})
	}

	diffSample := strings.Join([]string{
		"--- a/tools/storybook/build.mjs",
		"+++ b/tools/storybook/build.mjs",
		"@@ -10,4 +10,5 @@",
		" const out = buildGalleryHtml(stories);",
		"-writeFileSync(target, out);",
		"+writeAtomic(target, out);",
		"+console.log(`wrote ${stories.length} stories`);",
	}, "\n")

	for _, w := range widths {
		lines := markdown.RenderDiffLines(diffSample, w, false)
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-diff-viewer-%d", w),
			Title:    fmt.Sprintf("Unified Diff Renderer (%d cols)", w),
			Category: "diff",
			Surface:  "native-tui",
			State:    "idle",
			Width:    w,
			Runtime:  "go",
			Note:     "Real internal/markdown.RenderDiffLines with red/green line styling.",
			Rows:     linesToRows(lines, w),
		})
	}

	for _, w := range widths {
		collapsed := markdown.RenderToolCard(markdown.ToolCard{
			ID:       "tc-1",
			Name:     "run_command",
			Summary:  "npm run storybook:build",
			Running:  true,
			Expanded: false,
		}, w)
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-toolcard-running-%d", w),
			Title:    fmt.Sprintf("Tool Card Running Collapsed (%d cols)", w),
			Category: "tool-card",
			Surface:  "native-tui",
			State:    "streaming",
			Width:    w,
			Runtime:  "go",
			Note:     "Real internal/markdown.RenderToolCard in collapsed running state.",
			Rows:     linesToRows(collapsed, w),
		})

		expandedErr := markdown.RenderToolCard(markdown.ToolCard{
			ID:       "tc-2",
			Name:     "edit_file",
			Summary:  "tools/storybook/frame-to-svg.mjs",
			Output:   diffSample,
			IsError:  true,
			Expanded: true,
		}, w)
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-toolcard-error-%d", w),
			Title:    fmt.Sprintf("Tool Card Expanded Warning/Error (%d cols)", w),
			Category: "tool-card",
			Surface:  "native-tui",
			State:    "warning",
			Width:    w,
			Runtime:  "go",
			Note:     "Real internal/markdown.RenderToolCard expanded with embedded unified diff.",
			Rows:     linesToRows(expandedErr, w),
		})
	}

	for _, w := range widths {
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-picker-model-%d", w),
			Title:    fmt.Sprintf("Model Picker, inline default (%d cols)", w),
			Category: "picker",
			Surface:  "native-tui",
			State:    "idle",
			Width:    w,
			Runtime:  "go",
			Note:     "Default inline picker. Stand-in drawn here with bubbles/v2/list between two rules; the app's picker_inline.go is not imported, because this binary cannot import package main.",
			Rows:     linesToRows(renderPickerStory(w, false), w),
		})
	}
	for _, w := range widths {
		stories = append(stories, FrameJson{
			ID:       fmt.Sprintf("go-picker-model-modal-%d", w),
			Title:    fmt.Sprintf("Model Picker, opt-in pickerStyle: \"modal\" box (%d cols)", w),
			Category: "picker",
			Surface:  "native-tui",
			State:    "idle",
			Width:    w,
			Runtime:  "go",
			Note:     "Opt-in box (pickerStyle: \"modal\"). Stand-in drawn here with bubbles/v2/list and a lipgloss/v2 rounded border; the app's picker.go is not imported, so this is not the real box.",
			Rows:     linesToRows(renderPickerStory(w, true), w),
		})
	}

	// Wide Unicode & Nerd Font glyph alignment story.
	unicodeMd := strings.Join([]string{
		"## Unicode & Wide Glyphs",
		"",
		"| Label | Glyph | Status |",
		"| :--- | :--- | :--- |",
		"| CJK | 日本語テスト | OK |",
		"| Emoji | 🚀 ✨ | Ready |",
	}, "\n")
	stories = append(stories, FrameJson{
		ID:       "go-markdown-unicode-80",
		Title:    "Unicode & Wide Glyph Alignment (80 cols)",
		Category: "markdown",
		Surface:  "native-tui",
		State:    "idle",
		Width:    80,
		Runtime:  "go",
		Note:     "Verifies 2-cell wide Unicode glyphs keep table borders aligned in grid.Buffer and SVG.",
		Rows:     linesToRows(markdown.Render(unicodeMd, markdown.Options{Width: 80}), 80),
	})

	// Empty / zero-row fixture.
	stories = append(stories, FrameJson{
		ID:       "go-markdown-empty-80",
		Title:    "Empty Transcript Frame (80 cols)",
		Category: "markdown",
		Surface:  "native-tui",
		State:    "empty",
		Width:    80,
		Runtime:  "go",
		Note:     "Real internal/markdown.Render(\"\") producing 0 rows.",
		Rows:     linesToRows(markdown.Render("", markdown.Options{Width: 80}), 80),
	})

	stories = append(stories, buildSemanticStories()...)
	return stories
}

func main() {
	stories := buildStories()
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(stories); err != nil {
		fmt.Fprintf(os.Stderr, "storybook-runner: encode json: %v\n", err)
		os.Exit(1)
	}
}
