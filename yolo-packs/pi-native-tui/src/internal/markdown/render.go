package markdown

import (
	"fmt"
	"image/color"
	"strings"

	"github.com/charmbracelet/x/ansi"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	east "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/text"

	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
)

var mdParser = goldmark.New(goldmark.WithExtensions(extension.GFM))

// Options configures Markdown rendering.
type Options struct {
	Width     int
	PaddingX  int
	Streaming bool
	Light     bool
	// Tokens overrides built-in colors with the active Pi theme. Nil tokens keep them.
	Tokens theme.Tokens
	// Foreground, when set, replaces the body text color. Nil keeps the palette text color.
	Foreground color.Color
}

// Render parses src as GFM and renders it into terminal-ready 24-bit ANSI
// lines wrapped to opts.Width.
func Render(src string, opts Options) []string {
	pal := Tones{Tokens: opts.Tokens}.apply(themePalette(opts.Light))
	if s, ok := theme.FgSGR(opts.Foreground); ok {
		pal.fgText = s
	} else {
		// Match Pi Core's Markdown defaultTextStyle=undefined: assistant body text
		// inherits the terminal's default foreground rather than painting tok.Text.
		pal.fgText = ""
	}
	return renderMarkdown(src, opts, pal, false)
}

// ThinkingLines renders a thinking block as italic markdown in the theme's
// thinkingText color. Unlike Render it never draws a left gutter, and raw
// emphasis markers such as **heading** are parsed rather than left visible.
func ThinkingLines(src string, width int, light bool, tones Tones) []string {
	pal := tones.apply(themePalette(light))
	pal.fgText = pal.fgThinking
	return renderMarkdown(src, Options{Width: width, PaddingX: 1, Light: light}, pal, true)
}

func renderMarkdown(src string, opts Options, pal Palette, italic bool) []string {
	if src == "" {
		return nil
	}
	width := opts.Width
	if width <= 0 {
		width = 80
	}
	padX := opts.PaddingX
	if padX < 0 || width < 2*padX+1 {
		padX = 0
	}

	cleaned, hasStreamingFence := TrimPartialClosingFence(src, opts.Streaming)
	srcBytes := []byte(cleaned)
	doc := mdParser.Parser().Parse(text.NewReader(srcBytes))

	r := &renderer{
		src:               srcBytes,
		width:             width,
		hasStreamingFence: hasStreamingFence,
		docLastChild:      doc.LastChild(),
		pal:               pal,
		italic:            italic,
	}
	return r.renderTopLevelBlocks(doc, width, padX)
}

type renderer struct {
	src               []byte
	width             int
	hasStreamingFence bool
	docLastChild      ast.Node
	pal               Palette
	// italic makes every paragraph, list item, and table cell italic.
	italic bool
}

// baseStyle is the style of unmarked body text: the palette's text color, italic when the renderer is set to italic.
func (r *renderer) baseStyle() inlineStyle {
	return inlineStyle{fg: r.pal.fgText, italic: r.italic}
}

func isCodeBlockNode(node ast.Node) bool {
	switch node.(type) {
	case *ast.FencedCodeBlock, *ast.CodeBlock:
		return true
	default:
		return false
	}
}

func (r *renderer) renderTopLevelBlocks(parent ast.Node, width, padX int) []string {
	if padX <= 0 {
		return r.renderBlocks(parent, width)
	}
	contentWidth := width - 2*padX
	leftMargin := strings.Repeat(" ", padX)
	var out []string
	for child := parent.FirstChild(); child != nil; child = child.NextSibling() {
		flush := isCodeBlockNode(child)
		blockW := contentWidth
		if flush {
			blockW = width
		}
		lines := r.renderBlock(child, blockW)
		if len(lines) == 0 {
			continue
		}
		if !flush {
			for i, line := range lines {
				if line != "" {
					lines[i] = leftMargin + line
				}
			}
		}
		if len(out) > 0 && needsBlankSeparator(child.PreviousSibling(), child) {
			out = append(out, "")
		}
		out = append(out, lines...)
	}
	return out
}

func (r *renderer) renderBlocks(parent ast.Node, width int) []string {
	var out []string
	for child := parent.FirstChild(); child != nil; child = child.NextSibling() {
		lines := r.renderBlock(child, width)
		if len(lines) == 0 {
			continue
		}
		if len(out) > 0 && needsBlankSeparator(child.PreviousSibling(), child) {
			out = append(out, "")
		}
		out = append(out, lines...)
	}
	return out
}

func needsBlankSeparator(prev, curr ast.Node) bool {
	if prev == nil {
		return false
	}
	// Keep tight list items together.
	if prev.Kind() == ast.KindListItem && curr.Kind() == ast.KindListItem {
		return false
	}
	return true
}

func (r *renderer) renderBlock(node ast.Node, width int) []string {
	switch n := node.(type) {
	case *ast.Heading:
		inline := r.renderInlines(n, inlineStyle{bold: true, fg: headingColor(n.Level, r.pal)})
		return wrapStyled(inline, width)

	case *ast.Paragraph:
		inline := r.renderInlines(n, r.baseStyle())
		return wrapStyled(inline, width)

	case *ast.TextBlock:
		inline := r.renderInlines(n, r.baseStyle())
		return wrapStyled(inline, width)

	case *ast.FencedCodeBlock:
		lang := string(n.Language(r.src))
		code := extractLines(n, r.src)
		isStreaming := r.hasStreamingFence && node == r.docLastChild
		return renderCodeBlockWithPalette(lang, code, width, isStreaming, r.pal)

	case *ast.CodeBlock:
		code := extractLines(n, r.src)
		return renderCodeBlockWithPalette("", code, width, false, r.pal)

	case *ast.Blockquote:
		innerW := width - 2
		if innerW < 10 {
			innerW = 10
		}
		inner := r.renderBlocks(n, innerW)
		out := make([]string, 0, len(inner))
		quoteStyle := sgrItalic + r.pal.fgMuted
		for _, line := range inner {
			patched := replaceResets(line, quoteStyle)
			out = append(out, r.pal.fgBorder+"│ "+sgrReset+quoteStyle+patched+sgrReset)
		}
		return out

	case *ast.List:
		return r.renderList(n, width, 0)

	case *east.Table:
		return r.renderTable(n, width)

	case *ast.ThematicBreak:
		return []string{r.pal.fgBorder + strings.Repeat("─", width) + sgrReset}

	case *ast.HTMLBlock:
		raw := strings.TrimSuffix(extractLines(n, r.src), "\n")
		if raw == "" {
			return nil
		}
		return wrapStyled(r.pal.fgMuted+raw+sgrReset, width)

	default:
		if node.HasChildren() {
			return r.renderBlocks(node, width)
		}
		return nil
	}
}

func (r *renderer) renderList(list *ast.List, width, depth int) []string {
	var out []string
	idx := list.Start
	if idx == 0 {
		idx = 1
	}
	bullets := []string{"•", "◦", "▪"}
	bullet := bullets[depth%len(bullets)]

	for item := list.FirstChild(); item != nil; item = item.NextSibling() {
		var marker string
		if list.IsOrdered() {
			marker = fmt.Sprintf("%d. ", idx)
			idx++
		} else {
			marker = bullet + " "
		}
		markerW := ansi.StringWidth(marker)
		contentW := width - markerW
		if contentW < 8 {
			contentW = 8
		}

		// Render item children.
		var itemLines []string
		for child := item.FirstChild(); child != nil; child = child.NextSibling() {
			switch c := child.(type) {
			case *ast.List:
				itemLines = append(itemLines, r.renderList(c, contentW, depth+1)...)
			default:
				itemLines = append(itemLines, r.renderBlock(child, contentW)...)
			}
		}
		if len(itemLines) == 0 {
			itemLines = []string{""}
		}
		pad := strings.Repeat(" ", markerW)
		for i, line := range itemLines {
			if i == 0 {
				out = append(out, r.pal.fgBullet+marker+sgrReset+line)
			} else {
				out = append(out, pad+line)
			}
		}
	}
	return out
}

func (r *renderer) renderTable(tbl *east.Table, width int) []string {
	type tableRow struct {
		isHeader bool
		cells    []string
	}
	var rows []tableRow
	numCols := 0

	for child := tbl.FirstChild(); child != nil; child = child.NextSibling() {
		switch row := child.(type) {
		case *east.TableHeader:
			var cells []string
			for c := row.FirstChild(); c != nil; c = c.NextSibling() {
				cells = append(cells, r.renderInlines(c, inlineStyle{bold: true}))
			}
			if len(cells) > numCols {
				numCols = len(cells)
			}
			rows = append(rows, tableRow{isHeader: true, cells: cells})
		case *east.TableRow:
			var cells []string
			for c := row.FirstChild(); c != nil; c = c.NextSibling() {
				cells = append(cells, r.renderInlines(c, r.baseStyle()))
			}
			if len(cells) > numCols {
				numCols = len(cells)
			}
			rows = append(rows, tableRow{isHeader: false, cells: cells})
		}
	}
	if numCols == 0 || len(rows) == 0 {
		return nil
	}

	colWidths := make([]int, numCols)
	for _, row := range rows {
		for i := 0; i < numCols && i < len(row.cells); i++ {
			w := ansi.StringWidth(row.cells[i])
			if w > colWidths[i] {
				colWidths[i] = w
			}
		}
	}
	for i := range colWidths {
		if colWidths[i] < 1 {
			colWidths[i] = 1
		}
	}

	// Box overhead: 1 left border + numCols*(2 padding + 1 right border) = 3*numCols + 1.
	overhead := 3*numCols + 1
	avail := width - overhead
	if avail < numCols {
		avail = numCols
	}
	totalContent := 0
	for _, w := range colWidths {
		totalContent += w
	}
	if totalContent > avail {
		// Shrink widest columns iteratively until totalContent <= avail.
		for totalContent > avail {
			maxIdx := 0
			for i := 1; i < numCols; i++ {
				if colWidths[i] > colWidths[maxIdx] {
					maxIdx = i
				}
			}
			if colWidths[maxIdx] <= 1 {
				break
			}
			colWidths[maxIdx]--
			totalContent--
		}
	}

	borderLine := func(left, mid, right string) string {
		var sb strings.Builder
		sb.WriteString(left)
		for i, w := range colWidths {
			sb.WriteString(strings.Repeat("─", w+2))
			if i < numCols-1 {
				sb.WriteString(mid)
			}
		}
		sb.WriteString(right)
		return sb.String()
	}

	out := make([]string, 0, len(rows)*2+2)
	out = append(out, borderLine("┌", "┬", "┐"))
	for idx, row := range rows {
		var sb strings.Builder
		sb.WriteString("│")
		for i := 0; i < numCols; i++ {
			cell := ""
			if i < len(row.cells) {
				cell = row.cells[i]
			}
			cw := ansi.StringWidth(cell)
			if cw > colWidths[i] {
				cell = ansi.Truncate(cell, colWidths[i], "…")
				cw = ansi.StringWidth(cell)
			}
			pad := colWidths[i] - cw
			if pad < 0 {
				pad = 0
			}
			sb.WriteString(" ")
			sb.WriteString(cell)
			sb.WriteString(strings.Repeat(" ", pad))
			sb.WriteString(" ")
			sb.WriteString("│")
		}
		out = append(out, sb.String())
		if idx < len(rows)-1 {
			out = append(out, borderLine("├", "┼", "┤"))
		}
	}
	out = append(out, borderLine("└", "┴", "┘"))
	return out
}

type inlineStyle struct {
	fg     string
	bold   bool
	italic bool
	under  bool
	strike bool
}

func (s inlineStyle) prefix() string {
	var sb strings.Builder
	if s.fg != "" {
		sb.WriteString(s.fg)
	}
	if s.bold {
		sb.WriteString(sgrBold)
	}
	if s.italic {
		sb.WriteString(sgrItalic)
	}
	if s.under {
		sb.WriteString(sgrUnder)
	}
	if s.strike {
		sb.WriteString(sgrStrike)
	}
	return sb.String()
}

func (r *renderer) renderInlines(parent ast.Node, st inlineStyle) string {
	var sb strings.Builder
	for child := parent.FirstChild(); child != nil; child = child.NextSibling() {
		sb.WriteString(r.renderInlineNode(child, st))
	}
	return sb.String()
}

func (r *renderer) renderInlineNode(node ast.Node, st inlineStyle) string {
	switch n := node.(type) {
	case *ast.Text:
		txt := string(n.Value(r.src))
		var sb strings.Builder
		if txt != "" {
			if pref := st.prefix(); pref != "" {
				sb.WriteString(pref)
				sb.WriteString(txt)
				sb.WriteString(sgrReset)
			} else {
				sb.WriteString(txt)
			}
		}
		if n.HardLineBreak() {
			sb.WriteByte('\n')
		} else if n.SoftLineBreak() {
			sb.WriteByte(' ')
		}
		return sb.String()

	case *ast.String:
		if pref := st.prefix(); pref != "" {
			return pref + string(n.Value) + sgrReset
		}
		return string(n.Value)

	case *ast.CodeSpan:
		var code strings.Builder
		for c := n.FirstChild(); c != nil; c = c.NextSibling() {
			if t, ok := c.(*ast.Text); ok {
				val := string(t.Value(r.src))
				hadNewline := strings.ContainsAny(val, "\r\n")
				if hadNewline {
					val = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(val)
				}
				code.WriteString(val)
				if !hadNewline && (t.SoftLineBreak() || t.HardLineBreak()) {
					code.WriteByte(' ')
				}
			}
		}
		return r.pal.fgInlineCode + code.String() + sgrReset

	case *ast.Emphasis:
		next := st
		if n.Level == 2 {
			next.bold = true
		} else {
			next.italic = true
		}
		return r.renderInlines(n, next)

	case *east.Strikethrough:
		next := st
		next.strike = true
		return r.renderInlines(n, next)

	case *east.TaskCheckBox:
		if n.IsChecked {
			return r.pal.fgStatusOK + "[✓] " + sgrReset
		}
		return r.pal.fgMuted + "[ ] " + sgrReset

	case *ast.Link:
		linkStyle := st
		linkStyle.fg = r.pal.fgLink
		linkStyle.under = true
		label := r.renderInlines(n, linkStyle)
		uri := normalizeLinkURI(string(n.Destination))
		return osc8Link(uri, label)

	case *ast.AutoLink:
		raw := string(n.URL(r.src))
		label := string(n.Label(r.src))
		uri := normalizeLinkURI(raw)
		if n.AutoLinkType == ast.AutoLinkEmail && !strings.HasPrefix(uri, "mailto:") {
			uri = "mailto:" + raw
		}
		return osc8Link(uri, r.pal.fgLink+sgrUnder+label+sgrReset)

	case *ast.Image:
		alt := r.renderInlines(n, inlineStyle{fg: r.pal.fgMuted})
		if alt == "" {
			alt = string(n.Destination)
		}
		return r.pal.fgMuted + "[image: " + alt + "]" + sgrReset

	case *ast.RawHTML:
		var raw strings.Builder
		for i := 0; i < n.Segments.Len(); i++ {
			seg := n.Segments.At(i)
			raw.Write(seg.Value(r.src))
		}
		return r.pal.fgMuted + raw.String() + sgrReset

	default:
		if node.HasChildren() {
			return r.renderInlines(node, st)
		}
		return ""
	}
}

func headingColor(level int, pal Palette) string {
	switch level {
	case 1:
		return pal.fgH1
	case 2:
		return pal.fgH2
	default:
		return pal.fgH3
	}
}

func extractLines(n ast.Node, src []byte) string {
	var sb strings.Builder
	lines := n.Lines()
	for i := 0; i < lines.Len(); i++ {
		seg := lines.At(i)
		sb.Write(seg.Value(src))
	}
	return sb.String()
}

func wrapStyled(s string, width int) []string {
	if s == "" {
		return nil
	}
	var lines []string
	if width <= 0 {
		lines = strings.Split(s, "\n")
	} else {
		lines = strings.Split(ansi.Wrap(s, width, ""), "\n")
	}
	var st sgrState
	for i, line := range lines {
		prefix := ""
		if i > 0 {
			prefix = st.emit()
		}
		st.scanLine(line)
		suffix := ""
		if i < len(lines)-1 && st.isActive() {
			suffix = sgrReset
		}
		if prefix != "" || suffix != "" {
			lines[i] = prefix + line + suffix
		}
	}
	return lines
}

type sgrState struct {
	bold   bool
	dim    bool
	italic bool
	under  bool
	strike bool
	fg     string
	bg     string
}

func (s *sgrState) reset() {
	*s = sgrState{}
}

func (s *sgrState) isActive() bool {
	return s.bold || s.dim || s.italic || s.under || s.strike || s.fg != "" || s.bg != ""
}

func (s *sgrState) emit() string {
	if !s.isActive() {
		return ""
	}
	var parts []string
	if s.bold {
		parts = append(parts, "1")
	}
	if s.dim {
		parts = append(parts, "2")
	}
	if s.italic {
		parts = append(parts, "3")
	}
	if s.under {
		parts = append(parts, "4")
	}
	if s.strike {
		parts = append(parts, "9")
	}
	if s.fg != "" {
		parts = append(parts, s.fg)
	}
	if s.bg != "" {
		parts = append(parts, s.bg)
	}
	return "\x1b[" + strings.Join(parts, ";") + "m"
}

func (s *sgrState) scanLine(line string) {
	for i := 0; i < len(line); i++ {
		if line[i] != '\x1b' || i+1 >= len(line) || line[i+1] != '[' {
			continue
		}
		end := -1
		for j := i + 2; j < len(line); j++ {
			if line[j] >= 0x40 && line[j] <= 0x7e {
				end = j
				break
			}
		}
		if end == -1 {
			break
		}
		if line[end] == 'm' {
			s.apply(line[i+2 : end])
		}
		i = end
	}
}

func (s *sgrState) apply(params string) {
	if params == "" {
		s.reset()
		return
	}
	parts := strings.Split(params, ";")
	for i := 0; i < len(parts); i++ {
		p := parts[i]
		switch p {
		case "", "0":
			s.reset()
		case "1":
			s.bold = true
		case "2":
			s.dim = true
		case "3":
			s.italic = true
		case "4":
			s.under = true
		case "9":
			s.strike = true
		case "22":
			s.bold = false
			s.dim = false
		case "23":
			s.italic = false
		case "24":
			s.under = false
		case "29":
			s.strike = false
		case "39":
			s.fg = ""
		case "49":
			s.bg = ""
		case "38", "48":
			if i+1 < len(parts) {
				var seq string
				if parts[i+1] == "5" && i+2 < len(parts) {
					seq = p + ";5;" + parts[i+2]
					i += 2
				} else if parts[i+1] == "2" && i+4 < len(parts) {
					seq = p + ";2;" + parts[i+2] + ";" + parts[i+3] + ";" + parts[i+4]
					i += 4
				}
				if seq != "" {
					if p == "38" {
						s.fg = seq
					} else {
						s.bg = seq
					}
				}
			}
		case "30", "31", "32", "33", "34", "35", "36", "37",
			"90", "91", "92", "93", "94", "95", "96", "97":
			s.fg = p
		case "40", "41", "42", "43", "44", "45", "46", "47",
			"100", "101", "102", "103", "104", "105", "106", "107":
			s.bg = p
		}
	}
}
