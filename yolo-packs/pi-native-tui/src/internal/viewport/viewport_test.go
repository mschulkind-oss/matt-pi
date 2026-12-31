package viewport

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

func makeLines(n int) []string {
	out := make([]string, n)
	for i := 0; i < n; i++ {
		out[i] = fmt.Sprintf("line-%03d", i)
	}
	return out
}

func TestAnchorInvarianceWhileNotFollowingEnd(t *testing.T) {
	s := NewState(80, 10)
	s.ApplyMutation(MutationAppendLines{Lines: makeLines(50)})

	if !s.FollowEnd {
		t.Fatal("expected FollowEnd to start true")
	}
	gotBottom := s.VisibleSlice(10)
	if gotBottom[0] != "line-040" || gotBottom[9] != "line-049" {
		t.Fatalf("unexpected initial bottom slice: %v", gotBottom)
	}

	// User scrolls up to read line-015..line-024.
	s.ScrollBy(-25, 10)
	if s.FollowEnd {
		t.Fatal("expected FollowEnd=false after scrolling up")
	}
	anchorSlice := slices.Clone(s.VisibleSlice(10))
	if anchorSlice[0] != "line-015" {
		t.Fatalf("expected anchor line-015, got %q", anchorSlice[0])
	}

	// 1. Transcript appends at tail.
	s.ApplyMutation(MutationAppendLines{Lines: []string{"line-050", "line-051", "line-052"}})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false after append")
	}
	if got := s.VisibleSlice(10); !slices.Equal(got, anchorSlice) {
		t.Fatalf("append shifted viewport: got %v, want %v", got, anchorSlice)
	}

	// 2. Streaming tail growth (replacing last line with 4 wrapped lines).
	s.ApplyMutation(MutationUpdateTail{
		ReplaceFrom: s.LineCount() - 1,
		Lines:       []string{"stream-a", "stream-b", "stream-c", "stream-d"},
	})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false after tail growth")
	}
	if got := s.VisibleSlice(10); !slices.Equal(got, anchorSlice) {
		t.Fatalf("streaming tail growth shifted viewport: got %v, want %v", got, anchorSlice)
	}

	// 3. Footer/widget height changes (shrinks viewport from 10 to 6, then grows to 12).
	s.ApplyMutation(MutationSetChromeHeight{ViewportHeight: 6})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false after chrome height shrink")
	}
	if got := s.VisibleSlice(6); !slices.Equal(got, anchorSlice[:6]) {
		t.Fatalf("chrome height shrink shifted anchor: got %v, want %v", got, anchorSlice[:6])
	}
	s.ApplyMutation(MutationSetChromeHeight{ViewportHeight: 12})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false after chrome height grow")
	}
	if got := s.VisibleSlice(10); !slices.Equal(got, anchorSlice) {
		t.Fatalf("chrome height grow shifted anchor: got %v, want %v", got, anchorSlice)
	}

	// 4. Width resize while scrolled up: keeps !FollowEnd and preserves anchor region.
	s.ApplyMutation(MutationResize{
		Width:          40,
		ViewportHeight: 10,
	})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false after width resize")
	}
	if s.ScrollTop != 15 {
		t.Fatalf("expected ScrollTop to remain 15 on width resize, got %d", s.ScrollTop)
	}

	// 5. Explicit ScrollToEnd re-arms FollowEnd and shows latest tail.
	s.ScrollToEnd(10)
	if !s.FollowEnd {
		t.Fatal("expected ScrollToEnd to re-arm FollowEnd")
	}
	endSlice := s.VisibleSlice(10)
	if endSlice[len(endSlice)-1] != "stream-d" {
		t.Fatalf("expected latest tail stream-d at bottom, got %v", endSlice)
	}
}

func TestTransientShrinkNeverRearmsFollowEnd(t *testing.T) {
	s := NewState(80, 10)
	s.ApplyMutation(MutationAppendLines{Lines: makeLines(20)})
	s.ScrollTo(10, 10, true)
	if s.FollowEnd {
		t.Fatal("expected FollowEnd=false when disableFollow=true")
	}

	// Shrink content to 10 lines (maxScrollTop becomes 0 == ScrollTop after clamp).
	s.ApplyMutation(MutationUpdateTail{ReplaceFrom: 10, Lines: nil})
	if s.FollowEnd {
		t.Fatal("transient shrink must never re-arm FollowEnd")
	}
	_ = s.VisibleSlice(10)
	if s.FollowEnd {
		t.Fatal("VisibleSlice must never re-arm FollowEnd")
	}
}

func TestNoScrollbackWipeSequence(t *testing.T) {
	s := NewState(80, 5)
	s.ApplyMutation(MutationAppendLines{Lines: []string{"hello", "world"}})
	for _, line := range s.VisibleSlice(5) {
		if strings.Contains(line, "\x1b[3J") {
			t.Fatalf("unexpected \\x1b[3J in viewport line %q", line)
		}
	}
}

func TestUpdateTailBeforeScrollTopKeepsAnchorStationary(t *testing.T) {
	s := NewState(80, 10)
	s.ApplyMutation(MutationAppendLines{Lines: makeLines(40)})
	s.ScrollTo(20, 10, true)

	// Streaming tail block starting at line 15 grows by 5 lines.
	// ScrollTop must remain stationary at 20 instead of shifting downward.
	s.ApplyMutation(MutationUpdateTail{
		ReplaceFrom: 15,
		Lines:       makeLines(30),
	})
	if s.FollowEnd {
		t.Fatal("FollowEnd must remain false")
	}
	if s.ScrollTop != 20 {
		t.Fatalf("expected ScrollTop to stay at 20, got %d", s.ScrollTop)
	}
}
