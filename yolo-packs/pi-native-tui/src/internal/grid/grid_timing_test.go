//go:build !race

package grid

import (
	"strings"
	"testing"
	"time"
)

func TestRenderANSI120x40Under1ms(t *testing.T) {
	prev := NewBuffer(120, 40)
	next := NewBuffer(120, 40)
	line := strings.Repeat("abcdefghij", 12)
	for y := 0; y < 40; y++ {
		prev.DrawText(0, y, line, Style{})
		next.DrawText(0, y, line, Style{})
	}
	// Sparse edit across 5 rows.
	for y := 0; y < 5; y++ {
		next.DrawText(10, y*7, "\x1b[36mupdated\x1b[0m", Style{})
	}

	start := time.Now()
	const iters = 100
	for i := 0; i < iters; i++ {
		out := RenderANSI(prev, next)
		if len(out) == 0 {
			t.Fatal("expected non-empty diff")
		}
	}
	perIter := time.Since(start) / iters
	if perIter >= time.Millisecond {
		t.Fatalf("120x40 diff took %v per frame, want < 1ms", perIter)
	}
}
