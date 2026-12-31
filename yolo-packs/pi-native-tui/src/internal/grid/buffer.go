package grid

import (
	"strconv"
	"strings"
)

// ColorMode identifies how a Color value is encoded.
type ColorMode uint8

const (
	ColorDefault ColorMode = iota
	Color16
	Color256
	ColorRGB
)

// Color represents a terminal foreground or background color.
type Color struct {
	Mode ColorMode
	R    uint8 // Also holds 16-color/256-color index when Mode != ColorRGB.
	G    uint8
	B    uint8
}

// Attr is a bitmask of SGR text attributes.
type Attr uint16

const (
	AttrBold Attr = 1 << iota
	AttrDim
	AttrItalic
	AttrUnderline
	AttrBlink
	AttrInverse
	AttrHidden
	AttrStrike
)

// Style holds foreground, background, and SGR attributes for a cell.
type Style struct {
	FG    Color
	BG    Color
	Attrs Attr
}

// Cell is a single terminal grid cell.
// Wide glyphs occupy two horizontal cells: the lead cell has Width=2, and the
// following continuation cell has Width=0 and Cluster="".
type Cell struct {
	Cluster string
	Width   uint8
	Style   Style
}

// Buffer is a 2D row-major terminal cell grid.
type Buffer struct {
	Width  int
	Height int
	Cells  []Cell
}

// NewBuffer allocates a Buffer of width x height initialized with spaces.
// Non-positive dimensions are clamped to 0.
func NewBuffer(width, height int) *Buffer {
	if width < 0 {
		width = 0
	}
	if height < 0 {
		height = 0
	}
	b := &Buffer{
		Width:  width,
		Height: height,
		Cells:  make([]Cell, width*height),
	}
	b.Clear()
	return b
}

// Resize reinitializes the buffer to width x height and clears its cells.
func (b *Buffer) Resize(width, height int) {
	if width < 0 {
		width = 0
	}
	if height < 0 {
		height = 0
	}
	b.Width = width
	b.Height = height
	total := width * height
	if cap(b.Cells) >= total {
		b.Cells = b.Cells[:total]
	} else {
		b.Cells = make([]Cell, total)
	}
	b.Clear()
}

// Clear resets every cell in the buffer to a default-styled space.
func (b *Buffer) Clear() {
	blank := Cell{Cluster: " ", Width: 1}
	for i := range b.Cells {
		b.Cells[i] = blank
	}
}

// At returns the cell at (x, y), or a zero Cell if out of bounds.
func (b *Buffer) At(x, y int) Cell {
	if x < 0 || y < 0 || x >= b.Width || y >= b.Height {
		return Cell{}
	}
	return b.Cells[y*b.Width+x]
}

// SetCell writes a grapheme cluster at (x, y) with the given display width and style.
func (b *Buffer) SetCell(x, y int, cluster string, width int, style Style) {
	if x < 0 || y < 0 || x >= b.Width || y >= b.Height || width <= 0 {
		return
	}
	row := y * b.Width
	// If overwriting the continuation half of a wide char, clear its lead cell.
	if b.Cells[row+x].Width == 0 && x > 0 {
		b.Cells[row+x-1] = Cell{Cluster: " ", Width: 1, Style: b.Cells[row+x-1].Style}
	}
	if width == 2 {
		if x+1 >= b.Width {
			// Wide glyph does not fit at the right margin; render a space instead.
			b.Cells[row+x] = Cell{Cluster: " ", Width: 1, Style: style}
			return
		}
		// If x+1 was the lead of another wide char, clear x+2.
		if b.Cells[row+x+1].Width == 2 && x+2 < b.Width {
			b.Cells[row+x+2] = Cell{Cluster: " ", Width: 1, Style: b.Cells[row+x+2].Style}
		}
		b.Cells[row+x] = Cell{Cluster: cluster, Width: 2, Style: style}
		b.Cells[row+x+1] = Cell{Cluster: "", Width: 0, Style: style}
		return
	}
	// If x was the lead of a wide char, clear its continuation cell at x+1.
	if b.Cells[row+x].Width == 2 && x+1 < b.Width {
		b.Cells[row+x+1] = Cell{Cluster: " ", Width: 1, Style: b.Cells[row+x+1].Style}
	}
	b.Cells[row+x] = Cell{Cluster: cluster, Width: 1, Style: style}
}

// DrawText renders s starting at (x, y), parsing ANSI SGR sequences and clipping
// at the right edge of the buffer.
func (b *Buffer) DrawText(x, y int, s string, baseStyle Style) {
	if y < 0 || y >= b.Height || b.Width <= 0 {
		return
	}
	style := baseStyle
	col := x
	for len(s) > 0 && col < b.Width {
		if s[0] == '\x1b' {
			if len(s) >= 2 && s[1] == '[' {
				end := -1
				for i := 2; i < len(s); i++ {
					if s[i] >= 0x40 && s[i] <= 0x7e {
						end = i
						break
					}
				}
				if end == -1 {
					break
				}
				if s[end] == 'm' {
					style = applySGR(style, s[2:end])
				}
				s = s[end+1:]
				continue
			}
			s = skipEscape(s)
			continue
		}
		cluster, w, rest := nextCluster(s)
		s = rest
		if w == 0 {
			continue
		}
		if col >= 0 {
			b.SetCell(col, y, cluster, w, style)
		} else if col+w > 0 {
			// Wide glyph clipped on the left edge: render styled space(s) in remaining visible columns.
			for x := 0; x < col+w && x < b.Width; x++ {
				b.SetCell(x, y, " ", 1, style)
			}
		}
		col += w
	}
}

func applySGR(style Style, params string) Style {
	if params == "" {
		return Style{}
	}
	parts := strings.Split(params, ";")
	for i := 0; i < len(parts); i++ {
		code := 0
		if parts[i] != "" {
			v, err := strconv.Atoi(parts[i])
			if err != nil {
				continue
			}
			code = v
		}
		switch {
		case code == 0:
			style = Style{}
		case code == 1:
			style.Attrs |= AttrBold
		case code == 2:
			style.Attrs |= AttrDim
		case code == 3:
			style.Attrs |= AttrItalic
		case code == 4:
			style.Attrs |= AttrUnderline
		case code == 5:
			style.Attrs |= AttrBlink
		case code == 7:
			style.Attrs |= AttrInverse
		case code == 8:
			style.Attrs |= AttrHidden
		case code == 9:
			style.Attrs |= AttrStrike
		case code == 22:
			style.Attrs &^= AttrBold | AttrDim
		case code == 23:
			style.Attrs &^= AttrItalic
		case code == 24:
			style.Attrs &^= AttrUnderline
		case code == 25:
			style.Attrs &^= AttrBlink
		case code == 27:
			style.Attrs &^= AttrInverse
		case code == 28:
			style.Attrs &^= AttrHidden
		case code == 29:
			style.Attrs &^= AttrStrike
		case code >= 30 && code <= 37:
			style.FG = Color{Mode: Color16, R: uint8(code - 30)}
		case code == 39:
			style.FG = Color{}
		case code >= 90 && code <= 97:
			style.FG = Color{Mode: Color16, R: uint8(code - 90 + 8)}
		case code >= 40 && code <= 47:
			style.BG = Color{Mode: Color16, R: uint8(code - 40)}
		case code == 49:
			style.BG = Color{}
		case code >= 100 && code <= 107:
			style.BG = Color{Mode: Color16, R: uint8(code - 100 + 8)}
		case code == 38 || code == 48:
			isFG := code == 38
			if i+1 < len(parts) {
				sub, _ := strconv.Atoi(parts[i+1])
				if sub == 5 && i+2 < len(parts) {
					idx, _ := strconv.Atoi(parts[i+2])
					c := Color{Mode: Color256, R: uint8(idx)}
					if isFG {
						style.FG = c
					} else {
						style.BG = c
					}
					i += 2
				} else if sub == 2 && i+4 < len(parts) {
					r, _ := strconv.Atoi(parts[i+2])
					g, _ := strconv.Atoi(parts[i+3])
					b, _ := strconv.Atoi(parts[i+4])
					c := Color{Mode: ColorRGB, R: uint8(r), G: uint8(g), B: uint8(b)}
					if isFG {
						style.FG = c
					} else {
						style.BG = c
					}
					i += 4
				}
			}
		}
	}
	return style
}
