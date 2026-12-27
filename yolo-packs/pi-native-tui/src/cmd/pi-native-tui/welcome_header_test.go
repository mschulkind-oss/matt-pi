package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// welcomeTestApp builds an app the way the program does at startup: NewApp,
// then Init, which writes the welcome header at the top of the transcript.
func welcomeTestApp(t *testing.T, cols, rows int) *App {
	t.Helper()
	app := NewApp(AppConfig{Columns: cols, Rows: rows, AgentDir: t.TempDir()})
	app.Init()
	return app
}

// plainTranscript returns the whole transcript with ANSI styling removed.
func plainTranscript(app *App) []string {
	app.mu.Lock()
	defer app.mu.Unlock()
	out := app.vp.Lines()
	for i := range out {
		out[i] = stripTestANSI(out[i])
	}
	return out
}

func plainJoin(lines []string) string {
	plain := make([]string, len(lines))
	for i, l := range lines {
		plain[i] = stripTestANSI(l)
	}
	return strings.Join(plain, "\n")
}

func firstLineContaining(lines []string, needle string) int {
	for i, l := range lines {
		if strings.Contains(l, needle) {
			return i
		}
	}
	return -1
}

func TestWelcomeHeaderStaysAboveFirstSentMessage(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)

	app.mu.Lock()
	header := app.welcomeLines
	app.appendUserPromptLocked("hello there")
	app.mu.Unlock()

	if header != 7 {
		t.Fatalf("header must be 7 lines (leading blank row + 5 header rows + trailing blank row), got %d", header)
	}
	lines := plainTranscript(app)
	if lines[0] != "" {
		t.Fatalf("row 0 must be blank (Core Spacer(1)), got %q", lines[0])
	}
	title := firstLineContaining(lines, " ▀▀█")
	prompt := firstLineContaining(lines, "hello there")
	if title != 1 {
		t.Fatalf("title must sit at row 1 inside the header, got line %d", title)
	}
	if prompt < header {
		t.Fatalf("first sent message must follow the header, got line %d with header %d", prompt, header)
	}
}

func TestWelcomeHeaderSurvivesHydrationAboveMessages(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	app.mu.Lock()
	app.hydrateMessagesLocked([]rpc.TranscriptMessage{{Role: "user", Text: "resumed question"}})
	header := app.welcomeLines
	app.mu.Unlock()

	lines := plainTranscript(app)
	if title := firstLineContaining(lines, " ▀▀█"); title != 1 || title >= header {
		t.Fatalf("hydrated transcript must start with the header at row 1, title at %d, header %d", title, header)
	}
	if q := firstLineContaining(lines, "resumed question"); q < header {
		t.Fatalf("hydrated message must follow the header, got line %d with header %d", q, header)
	}
	app.mu.Lock()
	streaming := app.streamingBlock
	app.mu.Unlock()
	if streaming != nil {
		t.Fatalf("hydration must leave streamingBlock nil, got %v", streaming)
	}
}

func TestWelcomeHeaderRevealedByScrollingUpAfterOverflow(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	filler := make([]string, 0, 100)
	for i := 0; i < 100; i++ {
		filler = append(filler, fmt.Sprintf("filler line %03d", i))
	}
	app.AppendTranscriptLines(filler)

	app.mu.Lock()
	vh := app.computeViewportHeightLocked()
	atEnd := plainJoin(app.vp.VisibleSlice(vh))
	app.vp.ScrollTo(0, vh, true)
	atTop := plainJoin(app.vp.VisibleSlice(vh))
	app.mu.Unlock()

	if strings.Contains(atEnd, " ▀▀█") {
		t.Fatalf("header must scroll out of view once the transcript overflows")
	}
	if !strings.Contains(atTop, " ▀▀█") {
		t.Fatalf("scrolling to the top must reveal the header, got %q", atTop)
	}
}

func TestWelcomeHeaderLineCountStableAcrossSizesThemesAndFrames(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	check := func(label string) {
		t.Helper()
		app.mu.Lock()
		got := app.welcomeLines
		app.mu.Unlock()
		if got != 7 {
			t.Fatalf("%s: header is %d lines, want 7", label, got)
		}
	}

	for _, size := range [][2]int{{40, 8}, {120, 60}, {20, 5}} {
		app.handleResize(size[0], size[1])
		check(fmt.Sprintf("resize to %dx%d", size[0], size[1]))
	}

	app.mu.Lock()
	app.applyThemeLocked(false)
	app.writeWelcomeHeaderLocked()
	app.mu.Unlock()
	check("light theme")

	for i := 0; i < 5; i++ {
		app.Update(launchAnimTickMsg{})
		check(fmt.Sprintf("animation frame %d", i))
	}
}

func TestWelcomeExtensionsListKeepsOffsetsAndScrollAnchor(t *testing.T) {
	app := welcomeTestApp(t, 100, 24)

	app.mu.Lock()
	app.appendCustomMessageLocked(rpc.TranscriptMessage{
		Role:       "custom",
		CustomType: "pi-status",
		Display:    boolPtr(true),
		Semantic:   &rpc.SemanticTranscriptItem{Summary: "anchor summary"},
	})
	anchor := app.semanticEntries[0]
	for i := 0; i < 60; i++ {
		app.vp.ApplyMutation(viewport.MutationAppendLines{Lines: []string{fmt.Sprintf("below %02d", i)}})
	}
	vh := app.computeViewportHeightLocked()
	app.vp.ScrollTo(anchor.startLine, vh, true)
	oldTop := app.vp.ScrollTop
	app.hasSelection = true
	app.selStart = textPos{Line: anchor.startLine, Col: 0}
	app.selEnd = textPos{Line: anchor.startLine, Col: 4}
	app.hoverActive = true
	app.hoverLine = anchor.startLine
	oldStart := anchor.startLine

	// SessionName must NOT add an extra session: row (Pi Core parity).
	app.sessionState.SessionName = "named session"
	app.writeWelcomeHeaderLocked()
	if app.welcomeLines != 7 {
		app.mu.Unlock()
		t.Fatalf("session name must not add a header row, want 7 got %d", app.welcomeLines)
	}

	// Loading extensions adds the 3-row [Extensions] block and shifts every offset.
	app.piVersion = "1.12.0"
	app.loadedExtensions = []string{"harness-ext.mjs", "task-owner-ext.mjs"}
	app.writeWelcomeHeaderLocked()
	app.mu.Unlock()

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.welcomeLines != 10 {
		t.Fatalf("extensions list must add 3 header rows (7 -> 10), got %d", app.welcomeLines)
	}
	if anchor.startLine != oldStart+3 {
		t.Fatalf("activity start must shift by 3 rows, got %d want %d", anchor.startLine, oldStart+3)
	}
	if got := stripTestANSI(app.vp.Lines()[anchor.startLine]); !strings.Contains(got, "anchor summary") {
		t.Fatalf("shifted start must still point at the anchored row, got %q", got)
	}
	if app.vp.ScrollTop != oldTop+3 {
		t.Fatalf("scroll anchor must follow the shift, got %d want %d", app.vp.ScrollTop, oldTop+3)
	}
	if app.selStart.Line != oldStart+3 || app.selEnd.Line != oldStart+3 || app.hoverLine != oldStart+3 {
		t.Fatalf("selection and hover must shift with the transcript: sel %d..%d hover %d", app.selStart.Line, app.selEnd.Line, app.hoverLine)
	}
}

func TestWelcomeLaunchAnimationSettlesAtFrameLimit(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	var cmd tea.Cmd
	for i := 0; i < launchAnimMaxFrames; i++ {
		_, cmd = app.Update(launchAnimTickMsg{})
		if i < launchAnimMaxFrames-1 && cmd == nil {
			t.Fatalf("tick %d must keep animating", i+1)
		}
	}
	if cmd != nil {
		t.Fatalf("ticking must stop at the frame limit")
	}
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.launchAnimFrame != launchAnimMaxFrames {
		t.Fatalf("animation must rest on the settled frame, got %d", app.launchAnimFrame)
	}
}

func TestWelcomeLaunchAnimationSettlesWhenMessageArrivesFirst(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	app.Update(launchAnimTickMsg{})
	app.AppendTranscriptLines([]string{"first message"})
	_, cmd := app.Update(launchAnimTickMsg{})
	if cmd != nil {
		t.Fatalf("a message below the header must stop the animation")
	}

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.launchAnimFrame != launchAnimMaxFrames {
		t.Fatalf("animation must settle when a message arrives first, got frame %d", app.launchAnimFrame)
	}
	settled := app.renderWelcomeHeaderLocked(app.cols, app.palette)
	for i, want := range settled {
		if got := app.vp.Lines()[i]; got != want {
			t.Fatalf("header row %d must rest on the settled frame", i)
		}
	}
}

func TestNewSessionCancelledFlag(t *testing.T) {
	cases := []struct {
		name string
		resp rpc.Response
		want bool
	}{
		{"cancelled", rpc.Response{Success: true, Data: json.RawMessage(`{"cancelled":true}`)}, true},
		{"not cancelled", rpc.Response{Success: true, Data: json.RawMessage(`{"cancelled":false}`)}, false},
		{"no data", rpc.Response{Success: true}, false},
	}
	for _, c := range cases {
		if got := newSessionCancelled(c.resp); got != c.want {
			t.Fatalf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestSessionResetKeepsOnlyTheHeader(t *testing.T) {
	app := welcomeTestApp(t, 80, 24)
	app.AppendTranscriptLines([]string{"old question", "old answer"})

	app.handleSessionHydrated(sessionHydratedMsg{reset: true})

	lines := plainTranscript(app)
	app.mu.Lock()
	header := app.welcomeLines
	app.mu.Unlock()
	if len(lines) != header {
		t.Fatalf("reset must leave only the header, got %d lines with header %d", len(lines), header)
	}
	if strings.Contains(plainJoin(lines), "old question") {
		t.Fatalf("reset must drop the old transcript")
	}
}

func TestWelcomeHeaderMatchesCoreLogoAndExtensions(t *testing.T) {
	app := welcomeTestApp(t, 120, 36)
	app.mu.Lock()
	app.piVersion = "1.12.0"
	app.loadedExtensions = []string{"harness-ext.mjs", "session-lifecycle.ts"}
	header := app.renderWelcomeHeaderLocked(120, app.palette)
	app.mu.Unlock()

	if len(header) != 10 {
		t.Fatalf("expected 10 header rows (7 welcome + 3 [Extensions]), got %d", len(header))
	}
	if stripTestANSI(header[0]) != "" {
		t.Fatalf("row 0 must be blank, got %q", stripTestANSI(header[0]))
	}
	if got := stripTestANSI(header[1]); got != " ▀▀█  v1.12.0" {
		t.Fatalf("row 1 mismatch: got %q", got)
	}
	if !strings.Contains(header[1], "\x1b[38;2;228;138;122m\x1b[48;2;79;142;179m▀") {
		t.Fatalf("row 1 missing Core coral/blue logo cell: %q", header[1])
	}
	if got := stripTestANSI(header[2]); got != " █▀ █ escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · ctrl+shift+o more" {
		t.Fatalf("row 2 mismatch: got %q", got)
	}
	if !strings.Contains(header[2], "\x1b[38;2;234;182;93m█") {
		t.Fatalf("row 2 missing Core yellow logo cell: %q", header[2])
	}
	if got := stripTestANSI(header[7]); got != "[Extensions]" {
		t.Fatalf("row 7 must be [Extensions] at col 0, got %q", got)
	}
	if got := stripTestANSI(header[8]); got != "  harness-ext.mjs, session-lifecycle.ts" {
		t.Fatalf("row 8 must list extensions with 2-space indent, got %q", got)
	}
	if stripTestANSI(header[9]) != "" {
		t.Fatalf("row 9 must be trailing blank row after [Extensions], got %q", stripTestANSI(header[9]))
	}
}

func TestResumeMarkerDeduplicatedDimDividerAndSpaced(t *testing.T) {
	app := welcomeTestApp(t, 120, 36)

	// Simulate session-lifecycle.ts appending an early Resumed marker and a startup warning
	// before startup hydration completes, followed by a duplicate custom entry afterwards.
	app.mu.Lock()
	app.appendLifecycleMarkerLocked("Resumed at Dec 27, 2026, 2:00:00 AM EST", "resumed")
	app.appendTranscriptNoticeLocked("Warning: saved model not found", "warning")
	app.mu.Unlock()

	app.handleSessionHydrated(sessionHydratedMsg{
		state:    rpc.SessionState{SessionID: "sess-1"},
		messages: []rpc.TranscriptMessage{{Role: "user", Text: "hello"}, {Role: "assistant", Text: "world"}},
	})

	// A duplicate entry_appended after hydration must not emit a second Resumed at line.
	app.mu.Lock()
	app.appendLifecycleMarkerLocked("Resumed at Dec 27, 2026, 2:00:00 AM EST", "resumed")
	rawLines := append([]string(nil), app.vp.Lines()...)
	app.mu.Unlock()

	resumedIdx := -1
	resumedCount := 0
	warningIdx := -1
	for i, raw := range rawLines {
		plain := stripTestANSI(raw)
		if strings.HasPrefix(plain, "─── Resumed at ") && strings.HasSuffix(plain, " ───") {
			resumedCount++
			resumedIdx = i
			if raw == plain {
				t.Fatalf("Resumed at divider must be styled with dim foreground SGR, got unstyled %q", raw)
			}
		}
		if strings.Contains(plain, "Warning: saved model not found") {
			warningIdx = i
		}
	}
	if resumedCount != 1 {
		t.Fatalf("expected exactly 1 Resumed at divider line, got %d in %q", resumedCount, plainTranscript(app))
	}
	if resumedIdx <= 0 || stripTestANSI(rawLines[resumedIdx-1]) != "" {
		t.Fatalf("expected 1 blank row before Resumed at (idx=%d)", resumedIdx)
	}
	if warningIdx != resumedIdx+2 || stripTestANSI(rawLines[resumedIdx+1]) != "" {
		t.Fatalf("expected 1 blank row between Resumed at (%d) and Warning (%d)", resumedIdx, warningIdx)
	}
}

func TestErrorTrailerHasSingleBlankLineAfterUserMessage(t *testing.T) {
	app := welcomeTestApp(t, 120, 36)
	app.mu.Lock()
	app.appendUserPromptLocked("trigger error")
	app.appendTrailerLocked("Error: 400 Bad Request")
	lines := app.vp.Lines()
	app.mu.Unlock()

	userIdx, errIdx := -1, -1
	for i, l := range lines {
		p := stripTestANSI(l)
		if strings.Contains(p, "trigger error") {
			userIdx = i
		}
		if strings.Contains(p, "Error: 400 Bad Request") {
			errIdx = i
		}
	}
	if userIdx < 0 || errIdx < 0 {
		t.Fatalf("missing user (%d) or error (%d) line", userIdx, errIdx)
	}
	if errIdx-userIdx != 2 {
		t.Fatalf("expected exactly 1 blank line between user prompt (%d) and Error trailer (%d), got %d", userIdx, errIdx, errIdx-userIdx-1)
	}
}

func TestEditorViewPaintsInvertedCursorWhenFocused(t *testing.T) {
	ed := NewEditor(80)
	focused := ed.ViewWithCursor(true)
	if !strings.Contains(focused, "\x1b[7m \x1b[27m") {
		t.Fatalf("focused empty editor must paint inverted space cursor, got %q", focused)
	}
	unfocused := ed.ViewWithCursor(false)
	if strings.Contains(unfocused, "\x1b[7m") {
		t.Fatalf("unfocused editor must not paint inverted cursor, got %q", unfocused)
	}
}
