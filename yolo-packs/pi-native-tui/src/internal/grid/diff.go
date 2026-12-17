package grid

import "strconv"

const (
	syncStart = "\x1b[?2026h"
	syncEnd   = "\x1b[?2026l"
)

// RenderANSI computes the minimal RLE ANSI byte sequence to transform prev into
// next, wrapped in DEC synchronized output (\x1b[?2026h ... \x1b[?2026l).
// Returns nil if next is empty or identical to prev.
func RenderANSI(prev, next *Buffer) []byte {
	if next == nil || next.Width <= 0 || next.Height <= 0 {
		return nil
	}

	fullRedraw := prev == nil || prev.Width != next.Width || prev.Height != next.Height

	var out []byte
	started := false
	curX, curY := -1, -1
	var curStyle Style

	startFrame := func() {
		if started {
			return
		}
		started = true
		out = make([]byte, 0, 1024)
		out = append(out, syncStart...)
		if fullRedraw {
			out = append(out, "\x1b[0m"...)
		}
	}

	for y := 0; y < next.Height; y++ {
		rowOffset := y * next.Width
		x := 0
		for x < next.Width {
			idx := rowOffset + x
			nc := next.Cells[idx]
			if !fullRedraw && prev.Cells[idx] == nc {
				x++
				continue
			}

			// If a continuation cell changed, back up to its lead cell so the wide
			// glyph is emitted intact.
			if nc.Width == 0 && x > 0 {
				x--
				idx = rowOffset + x
				nc = next.Cells[idx]
			}
			if nc.Width == 0 {
				x++
				continue
			}

			startFrame()
			if curY != y || curX != x {
				out = appendCursorMove(out, x+1, y+1)
			}

			// Emit a contiguous run of changed cells on this row.
			for x < next.Width {
				idx = rowOffset + x
				nc = next.Cells[idx]
				if !fullRedraw && prev.Cells[idx] == nc {
					// Peek ahead: if it's a wide char whose continuation changed, keep going.
					if !(nc.Width == 2 && x+1 < next.Width && prev.Cells[idx+1] != next.Cells[idx+1]) {
						break
					}
				}
				if nc.Width == 0 {
					x++
					continue
				}
				if nc.Style != curStyle {
					out = appendStyleTransition(out, curStyle, nc.Style)
					curStyle = nc.Style
				}
				if nc.Cluster == "" {
					out = append(out, ' ')
				} else {
					out = append(out, nc.Cluster...)
				}
				step := int(nc.Width)
				if step < 1 {
					step = 1
				}
				x += step
				curX = x
				curY = y
			}
		}
	}

	if !started {
		return nil
	}
	if curStyle != (Style{}) {
		out = append(out, "\x1b[0m"...)
	}
	out = append(out, syncEnd...)
	return out
}

func appendCursorMove(dst []byte, col, row int) []byte {
	dst = append(dst, "\x1b["...)
	dst = strconv.AppendInt(dst, int64(row), 10)
	dst = append(dst, ';')
	dst = strconv.AppendInt(dst, int64(col), 10)
	dst = append(dst, 'H')
	return dst
}

func appendStyleTransition(dst []byte, prev, next Style) []byte {
	// Reset when attributes are cleared or colors revert to default, then apply next.
	needReset := (prev.Attrs & ^next.Attrs) != 0 ||
		(prev.FG.Mode != ColorDefault && next.FG.Mode == ColorDefault) ||
		(prev.BG.Mode != ColorDefault && next.BG.Mode == ColorDefault)

	dst = append(dst, "\x1b["...)
	first := true
	addCode := func(n int) {
		if !first {
			dst = append(dst, ';')
		}
		first = false
		dst = strconv.AppendInt(dst, int64(n), 10)
	}

	if needReset {
		addCode(0)
		prev = Style{}
	}

	diffAttrs := next.Attrs & ^prev.Attrs
	if diffAttrs&AttrBold != 0 {
		addCode(1)
	}
	if diffAttrs&AttrDim != 0 {
		addCode(2)
	}
	if diffAttrs&AttrItalic != 0 {
		addCode(3)
	}
	if diffAttrs&AttrUnderline != 0 {
		addCode(4)
	}
	if diffAttrs&AttrBlink != 0 {
		addCode(5)
	}
	if diffAttrs&AttrInverse != 0 {
		addCode(7)
	}
	if diffAttrs&AttrHidden != 0 {
		addCode(8)
	}
	if diffAttrs&AttrStrike != 0 {
		addCode(9)
	}

	if next.FG != prev.FG && next.FG.Mode != ColorDefault {
		dst, first = appendColorCodes(dst, first, true, next.FG)
	}
	if next.BG != prev.BG && next.BG.Mode != ColorDefault {
		dst, first = appendColorCodes(dst, first, false, next.BG)
	}
	if first {
		// Nothing actually emitted; drop the "\x1b[" prefix.
		return dst[:len(dst)-2]
	}
	dst = append(dst, 'm')
	return dst
}

func appendColorCodes(dst []byte, first bool, fg bool, c Color) ([]byte, bool) {
	add := func(n int) {
		if !first {
			dst = append(dst, ';')
		}
		first = false
		dst = strconv.AppendInt(dst, int64(n), 10)
	}
	switch c.Mode {
	case Color16:
		base := 40
		if fg {
			base = 30
		}
		if c.R >= 8 {
			base += 60
			add(base + int(c.R-8))
		} else {
			add(base + int(c.R))
		}
	case Color256:
		if fg {
			add(38)
		} else {
			add(48)
		}
		add(5)
		add(int(c.R))
	case ColorRGB:
		if fg {
			add(38)
		} else {
			add(48)
		}
		add(2)
		add(int(c.R))
		add(int(c.G))
		add(int(c.B))
	}
	return dst, first
}
