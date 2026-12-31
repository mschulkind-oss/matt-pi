package grid

import (
	"bytes"
	"strings"
	"testing"
)

func TestGraphemeAndVisibleWidth(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want int
	}{
		{"ascii", "hello", 5},
		{"ansi_sgr", "\x1b[31;1mhello\x1b[0m", 5},
		{"cjk_wide", "你好世界", 8},
		{"mixed_cjk_ascii", "a你b", 4},
		{"combining_mark", "e\u0301", 1},
		{"emoji_zwj", "👨‍👩‍👧‍👦", 2},
		{"flag_emoji", "🇺🇸", 2},
		{"empty", "", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := VisibleWidth(tc.in); got != tc.want {
				t.Fatalf("VisibleWidth(%q) = %d, want %d", tc.in, got, tc.want)
			}
		})
	}
}

func TestDrawTextAndSGRParsing(t *testing.T) {
	buf := NewBuffer(20, 3)
	buf.DrawText(0, 0, "\x1b[1;38;2;255;128;0mHi\x1b[0m 世界", Style{})

	c0 := buf.At(0, 0)
	if c0.Cluster != "H" || c0.Width != 1 {
		t.Fatalf("cell (0,0) = %+v, want H width 1", c0)
	}
	if c0.Style.Attrs&AttrBold == 0 {
		t.Fatalf("expected bold attr on (0,0)")
	}
	if c0.Style.FG.Mode != ColorRGB || c0.Style.FG.R != 255 || c0.Style.FG.G != 128 || c0.Style.FG.B != 0 {
		t.Fatalf("unexpected FG color on (0,0): %+v", c0.Style.FG)
	}

	c3 := buf.At(3, 0)
	if c3.Cluster != "世" || c3.Width != 2 {
		t.Fatalf("cell (3,0) = %+v, want 世 width 2", c3)
	}
	if c3.Style.Attrs != 0 || c3.Style.FG.Mode != ColorDefault {
		t.Fatalf("expected reset style after SGR 0, got %+v", c3.Style)
	}
	c4 := buf.At(4, 0)
	if c4.Width != 0 || c4.Cluster != "" {
		t.Fatalf("expected continuation cell at (4,0), got %+v", c4)
	}
}

func TestRenderANSISparseDiffAndSyncOutput(t *testing.T) {
	prev := NewBuffer(40, 10)
	next := NewBuffer(40, 10)
	prev.DrawText(0, 0, "status: idle", Style{})
	next.DrawText(0, 0, "status: idle", Style{})

	if out := RenderANSI(prev, next); len(out) != 0 {
		t.Fatalf("expected empty diff for identical buffers, got %q", out)
	}

	next.DrawText(8, 2, "\x1b[32mOK\x1b[0m", Style{})
	out := RenderANSI(prev, next)
	if !bytes.HasPrefix(out, []byte("\x1b[?2026h")) {
		t.Fatalf("expected synchronized output start prefix, got %q", out)
	}
	if !bytes.HasSuffix(out, []byte("\x1b[?2026l")) {
		t.Fatalf("expected synchronized output end suffix, got %q", out)
	}
	if !bytes.Contains(out, []byte("\x1b[3;9H")) {
		t.Fatalf("expected cursor move to row 3 col 9, got %q", out)
	}
	if !bytes.Contains(out, []byte("OK")) {
		t.Fatalf("expected changed text OK, got %q", out)
	}
	if bytes.Contains(out, []byte("status: idle")) {
		t.Fatalf("expected sparse diff not to redraw unchanged row 0, got %q", out)
	}
}

func TestDegenerateAndResizeDimensions(t *testing.T) {
	zero := NewBuffer(0, 0)
	if zero.Width != 0 || zero.Height != 0 {
		t.Fatalf("expected 0x0 buffer, got %dx%d", zero.Width, zero.Height)
	}
	zero.DrawText(0, 0, "ignored", Style{})
	if out := RenderANSI(nil, zero); len(out) != 0 {
		t.Fatalf("expected empty ANSI for 0x0 buffer, got %q", out)
	}

	neg := NewBuffer(-5, -2)
	if neg.Width != 0 || neg.Height != 0 {
		t.Fatalf("expected clamped 0x0 buffer, got %dx%d", neg.Width, neg.Height)
	}

	prev := NewBuffer(10, 4)
	prev.DrawText(0, 0, "hello", Style{})
	next := NewBuffer(12, 5)
	next.DrawText(0, 0, "hello world", Style{})
	out := RenderANSI(prev, next)
	if !bytes.HasPrefix(out, []byte("\x1b[?2026h")) || !bytes.HasSuffix(out, []byte("\x1b[?2026l")) {
		t.Fatalf("expected sync wrapper on resize diff, got %q", out)
	}
	if !bytes.Contains(out, []byte("hello world")) {
		t.Fatalf("expected full redraw content on resize, got %q", out)
	}
}

func TestDrawTextWideGlyphClippedAtMinusOne(t *testing.T) {
	buf := NewBuffer(5, 1)
	buf.DrawText(0, 0, "界xyz", Style{})

	style := Style{Attrs: AttrBold}
	buf.DrawText(-1, 0, "世a", style)

	c0 := buf.At(0, 0)
	if c0.Cluster != " " || c0.Width != 1 || c0.Style.Attrs&AttrBold == 0 {
		t.Fatalf("cell (0,0) = %+v, want styled space width 1", c0)
	}
	c1 := buf.At(1, 0)
	if c1.Cluster != "a" || c1.Width != 1 || c1.Style.Attrs&AttrBold == 0 {
		t.Fatalf("cell (1,0) = %+v, want 'a' width 1", c1)
	}
}

func BenchmarkRenderANSI120x40Sparse(b *testing.B) {
	prev := NewBuffer(120, 40)
	next := NewBuffer(120, 40)
	line := strings.Repeat("abcdefghij", 12)
	for y := 0; y < 40; y++ {
		prev.DrawText(0, y, line, Style{})
		next.DrawText(0, y, line, Style{})
	}
	next.DrawText(20, 15, "\x1b[33mstreaming token\x1b[0m", Style{})

	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = RenderANSI(prev, next)
	}
}
