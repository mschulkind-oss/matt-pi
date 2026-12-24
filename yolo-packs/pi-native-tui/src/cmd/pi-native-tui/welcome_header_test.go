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

	if header != 13 {
		t.Fatalf("header must be 13 lines without a session name, got %d", header)
	}
	lines := plainTranscript(app)
	title := firstLineContaining(lines, "pi · native-tui")
	prompt := firstLineContaining(lines, "hello there")
	if title < 0 || title >= header {
		t.Fatalf("title must sit inside the header (lines 0..%d), got line %d", header-1, title)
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
	if title := firstLineContaining(lines, "pi · native-tui"); title < 0 || title >= header {
		t.Fatalf("hydrated transcript must start with the header, title at %d, header %d", title, header)
	}
	if q := firstLineContaining(lines, "resumed question"); q < header {
		t.Fatalf("hydrated message must follow the header, got line %d with header %d", q, header)
	}
	app.mu.Lock()
	streaming := app.streamingStart
	app.mu.Unlock()
	if streaming != -1 {
		t.Fatalf("hydration must leave streamingStart at -1, got %d", streaming)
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

	if strings.Contains(atEnd, "pi · native-tui") {
		t.Fatalf("header must scroll out of view once the transcript overflows")
	}
	if !strings.Contains(atTop, "pi · native-tui") {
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
		if got != 13 {
			t.Fatalf("%s: header is %d lines, want 13", label, got)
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

func TestWelcomeSessionRowKeepsOffsetsAndScrollAnchor(t *testing.T) {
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

	app.sessionState.SessionName = "named session"
	app.writeWelcomeHeaderLocked()
	app.mu.Unlock()

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.welcomeLines != 14 {
		t.Fatalf("a session name adds one header row, want 14 got %d", app.welcomeLines)
	}
	if anchor.startLine != oldStart+1 {
		t.Fatalf("activity start must shift by one row, got %d want %d", anchor.startLine, oldStart+1)
	}
	if got := stripTestANSI(app.vp.Lines()[anchor.startLine]); !strings.Contains(got, "anchor summary") {
		t.Fatalf("shifted start must still point at the anchored row, got %q", got)
	}
	if app.vp.ScrollTop != oldTop+1 {
		t.Fatalf("scroll anchor must follow the shift, got %d want %d", app.vp.ScrollTop, oldTop+1)
	}
	if app.selStart.Line != oldStart+1 || app.selEnd.Line != oldStart+1 || app.hoverLine != oldStart+1 {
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
