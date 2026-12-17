// Package viewport implements a pure scrollback viewport state machine that
// preserves a stationary anchor line while FollowEnd is false and never emits
// scrollback-wipe (\x1b[3J) sequences.
package viewport

import "strings"

// Mutation represents a concurrent state change applied to a viewport.
type Mutation interface {
	isMutation()
}

// MutationAppendLines appends new lines to the tail of the transcript.
type MutationAppendLines struct {
	Lines []string
}

func (MutationAppendLines) isMutation() {}

// MutationUpdateTail replaces lines starting at ReplaceFrom with Lines.
type MutationUpdateTail struct {
	ReplaceFrom int
	Lines       []string
}

func (MutationUpdateTail) isMutation() {}

// MutationSetLines replaces the entire line slice.
type MutationSetLines struct {
	Lines []string
}

func (MutationSetLines) isMutation() {}

// MutationSetChromeHeight updates the visible transcript height after footer or
// widget chrome changes.
type MutationSetChromeHeight struct {
	ViewportHeight int
}

func (MutationSetChromeHeight) isMutation() {}

// MutationResize updates terminal width and viewport height, optionally
// supplying rewrapped lines.
type MutationResize struct {
	Width          int
	ViewportHeight int
	Lines          []string
}

func (MutationResize) isMutation() {}

// State holds the transcript lines, scroll offset, and follow-end mode.
// FollowEnd starts true and is only re-armed by explicit user scroll actions.
type State struct {
	Width          int
	ViewportHeight int
	ScrollTop      int
	FollowEnd      bool
	lines          []string
}

// NewState creates a viewport State with FollowEnd initially armed.
func NewState(width, viewportHeight int) *State {
	if width < 0 {
		width = 0
	}
	if viewportHeight < 0 {
		viewportHeight = 0
	}
	return &State{
		Width:          width,
		ViewportHeight: viewportHeight,
		FollowEnd:      true,
	}
}

// LineCount returns the total number of lines in the viewport buffer.
func (s *State) LineCount() int {
	return len(s.lines)
}

// Lines returns a copy of the underlying line slice.
func (s *State) Lines() []string {
	out := make([]string, len(s.lines))
	copy(out, s.lines)
	return out
}

// ApplyMutation updates the viewport while preserving ScrollTop as a stationary
// anchor whenever FollowEnd is false.
func (s *State) ApplyMutation(m Mutation) {
	switch v := m.(type) {
	case MutationAppendLines:
		s.lines = appendSanitized(s.lines, v.Lines)
		s.reconcile(s.ViewportHeight)
	case MutationUpdateTail:
		from := v.ReplaceFrom
		if from < 0 {
			from = 0
		}
		if from > len(s.lines) {
			from = len(s.lines)
		}
		oldTail := len(s.lines) - from
		s.lines = appendSanitized(s.lines[:from], v.Lines)
		if !s.FollowEnd && from < s.ScrollTop {
			delta := len(v.Lines) - oldTail
			s.ScrollTop += delta
		}
		s.reconcile(s.ViewportHeight)
	case MutationSetLines:
		s.lines = appendSanitized(s.lines[:0], v.Lines)
		s.reconcile(s.ViewportHeight)
	case MutationSetChromeHeight:
		if v.ViewportHeight >= 0 {
			s.ViewportHeight = v.ViewportHeight
		}
		s.reconcile(s.ViewportHeight)
	case MutationResize:
		if v.Width >= 0 {
			s.Width = v.Width
		}
		if v.ViewportHeight >= 0 {
			s.ViewportHeight = v.ViewportHeight
		}
		if v.Lines != nil {
			s.lines = appendSanitized(s.lines[:0], v.Lines)
		}
		s.reconcile(s.ViewportHeight)
	}
}

// ScrollBy shifts ScrollTop by delta lines. Scrolling up (delta < 0) disarms
// FollowEnd; scrolling down to the bottom re-arms FollowEnd.
func (s *State) ScrollBy(delta, height int) {
	if height >= 0 {
		s.ViewportHeight = height
	}
	maxTop := s.maxScrollTop(s.ViewportHeight)
	if delta < 0 {
		s.FollowEnd = false
		s.ScrollTop += delta
		if s.ScrollTop < 0 {
			s.ScrollTop = 0
		}
		return
	}
	if delta > 0 {
		s.ScrollTop += delta
		if s.ScrollTop >= maxTop {
			s.ScrollTop = maxTop
			s.FollowEnd = true
		}
	}
}

// ScrollTo moves ScrollTop to offset. When disableFollow is true, FollowEnd is
// disarmed even if offset reaches maxScrollTop.
func (s *State) ScrollTo(offset, height int, disableFollow bool) {
	if height >= 0 {
		s.ViewportHeight = height
	}
	maxTop := s.maxScrollTop(s.ViewportHeight)
	if offset < 0 {
		offset = 0
	}
	if offset > maxTop {
		offset = maxTop
	}
	s.ScrollTop = offset
	if disableFollow {
		s.FollowEnd = false
	} else if offset >= maxTop {
		s.FollowEnd = true
	}
}

// ScrollToEnd jumps to the bottom and re-arms FollowEnd.
func (s *State) ScrollToEnd(height int) {
	if height >= 0 {
		s.ViewportHeight = height
	}
	s.FollowEnd = true
	s.ScrollTop = s.maxScrollTop(s.ViewportHeight)
}

// ScrollToStart jumps to line 0. FollowEnd is disarmed if content exceeds the
// viewport height.
func (s *State) ScrollToStart() {
	s.ScrollTop = 0
	if len(s.lines) > s.ViewportHeight {
		s.FollowEnd = false
	}
}

// VisibleSlice returns the slice of lines visible in a viewport of height rows.
// It never flips FollowEnd from false to true.
func (s *State) VisibleSlice(height int) []string {
	if height <= 0 {
		return nil
	}
	s.ViewportHeight = height
	s.reconcile(height)
	start := s.ScrollTop
	if start > len(s.lines) {
		start = len(s.lines)
	}
	end := start + height
	if end > len(s.lines) {
		end = len(s.lines)
	}
	out := make([]string, end-start)
	copy(out, s.lines[start:end])
	return out
}

func (s *State) maxScrollTop(height int) int {
	if height <= 0 || len(s.lines) <= height {
		return 0
	}
	return len(s.lines) - height
}

// reconcile clamps ScrollTop (or tracks the bottom when FollowEnd is true)
// without ever flipping FollowEnd from false to true.
func (s *State) reconcile(height int) {
	maxTop := s.maxScrollTop(height)
	if s.FollowEnd {
		s.ScrollTop = maxTop
		return
	}
	if s.ScrollTop < 0 {
		s.ScrollTop = 0
	}
	if s.ScrollTop > maxTop {
		s.ScrollTop = maxTop
	}
}

func appendSanitized(dst []string, src []string) []string {
	for _, line := range src {
		if strings.Contains(line, "\x1b[3J") {
			line = strings.ReplaceAll(line, "\x1b[3J", "")
		}
		dst = append(dst, line)
	}
	return dst
}
