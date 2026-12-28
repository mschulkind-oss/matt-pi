package main

import (
	"fmt"
	"image/color"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/theme"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// userMessageApp returns an App at the given width with a user message sent
// after the given number of filler lines, so tests can place a block anywhere.
func userMessageApp(t *testing.T, cols int, fillerLines int, prompt string) *App {
	t.Helper()
	app := NewApp(AppConfig{Columns: cols, Rows: 12, AgentDir: t.TempDir()})
	app.mu.Lock()
	defer app.mu.Unlock()
	for i := 0; i < fillerLines; i++ {
		app.vp.ApplyMutation(viewportAppend(strings.Repeat("filler ", 6) + string(rune('a'+i%26))))
	}
	app.appendUserPromptLocked(prompt)
	return app
}

// bgSeq is the truecolor SGR parameter for a background color.
func bgSeq(c color.Color) string {
	r, g, b, _ := c.RGBA()
	return fmt.Sprintf("48;2;%d;%d;%d", r>>8, g>>8, b>>8)
}

func viewportAppend(s string) viewport.Mutation {
	return viewport.MutationAppendLines{Lines: []string{s}}
}

func lockedLines(app *App) []string {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.vp.Lines()
}

// userBlockPlain returns the plain text of tracked user block i.
func userBlockPlain(t *testing.T, app *App, i int) []string {
	t.Helper()
	app.mu.Lock()
	defer app.mu.Unlock()
	u := app.userMessages[i]
	var out []string
	for _, l := range app.vp.Lines()[u.startLine : u.startLine+u.lineCount] {
		out = append(out, ansi.Strip(l))
	}
	return out
}

func TestUserMessageFillsFullWidthWithBgAndNoPrefix(t *testing.T) {
	const cols = 40
	app := userMessageApp(t, cols, 0, "hello there")
	app.mu.Lock()
	bg := app.palette.UserMessageBg
	app.mu.Unlock()
	lines := lockedLines(app)
	if len(lines) != 2 || lines[1] != "" {
		t.Fatalf("one-row message should be one shaded line + one trailing blank line, got %d (%q)", len(lines), lines)
	}
	if w := ansi.StringWidth(lines[0]); w != cols {
		t.Fatalf("row width = %d, want full width %d", w, cols)
	}
	if !strings.Contains(lines[0], bgSeq(bg)) {
		t.Fatalf("row lacks UserMessageBg fill: %q", lines[0])
	}
	plain := ansi.Strip(lines[0])
	if strings.HasPrefix(strings.TrimLeft(plain, " "), ">") || strings.Contains(plain, "❯") {
		t.Fatalf("row has a prompt prefix: %q", plain)
	}
	if plain != " hello there"+strings.Repeat(" ", cols-len(" hello there")) {
		t.Fatalf("plain row = %q", plain)
	}
	if strings.Contains(lines[0], "\x1b[1m") {
		t.Fatalf("user text must be regular weight, got bold: %q", lines[0])
	}
}

func TestUserMessageWrapsToWidthMinusTwoAndFillsEveryRow(t *testing.T) {
	const cols = 12
	app := userMessageApp(t, cols, 0, "one two three four\n\nend")
	rows := userBlockPlain(t, app, 0)
	if len(rows) < 4 {
		t.Fatalf("expected wrapping plus a blank source row, got %q", rows)
	}
	for _, r := range rows {
		if ansi.StringWidth(r) != cols {
			t.Fatalf("row %q width %d, want %d", r, ansi.StringWidth(r), cols)
		}
		if !strings.HasPrefix(r, " ") {
			t.Fatalf("row %q lacks the one-column left padding", r)
		}
		if strings.TrimSpace(r) != "" && ansi.StringWidth(strings.TrimRight(r, " ")) > cols-1 {
			t.Fatalf("row %q is wider than width minus two", r)
		}
	}
	if strings.TrimSpace(rows[2]) != "" {
		t.Fatalf("blank source line should be a blank filled row, got %q", rows[2])
	}
}

func TestUserMessagePathsHaveNoPrefix(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.hydrateMessagesLocked([]rpc.TranscriptMessage{{Role: "user", Text: "replayed text"}})
	app.mu.Unlock()
	app.mu.Lock()
	app.appendUserPromptLocked("sent text")
	app.mu.Unlock()
	for i, want := range []string{"replayed text", "sent text"} {
		rows := userBlockPlain(t, app, i)
		if !strings.Contains(strings.Join(rows, "\n"), want) {
			t.Fatalf("block %d = %q, want text %q", i, rows, want)
		}
		for _, r := range rows {
			if strings.Contains(r, ">") || strings.Contains(r, "❯") {
				t.Fatalf("block %d has a prompt prefix: %q", i, r)
			}
		}
	}
}

func writeUserMessageTheme(t *testing.T, dir, name, bg, fg string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "themes"), 0o755); err != nil {
		t.Fatal(err)
	}
	body := `{"name":"` + name + `","vars":{},"colors":{"userMessageBg":"` + bg + `","userMessageText":"` + fg + `"}}`
	if err := os.WriteFile(filepath.Join(dir, "themes", name+".json"), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestThemeChangeRerendersUserBlockInPlaceKeepingSelection(t *testing.T) {
	app := userMessageApp(t, 30, 3, "themed message")
	dir := app.agentDir
	writeUserMessageTheme(t, dir, "alt", "#102030", "#ABCDEF")

	app.mu.Lock()
	before := app.vp.Lines()
	app.mu.Unlock()
	beforePlain := ansi.Strip(strings.Join(before, "\n"))

	app.mu.Lock()
	app.themeSetting = "alt"
	// Select the user block's row and keep following the end.
	u := app.userMessages[0]
	app.hasSelection = true
	app.selStart = textPos{Line: u.startLine, Col: 1}
	app.selEnd = textPos{Line: u.startLine, Col: 3}
	app.applyThemeLocked(true)
	after := app.vp.Lines()
	selStart, selEnd, hasSel := app.selStart, app.selEnd, app.hasSelection
	bg := app.palette.UserMessageBg
	app.mu.Unlock()

	if got := ansi.Strip(strings.Join(after, "\n")); got != beforePlain {
		t.Fatalf("theme change must not change plain text or layout")
	}
	if !strings.Contains(after[u.startLine], bgSeq(lipgloss.Color("#102030"))) {
		t.Fatalf("block row not re-rendered with new bg: %q", after[u.startLine])
	}
	if bgSeq(bg) == bgSeq(lipgloss.Color("#1C2430")) {
		t.Fatalf("theme background should differ from the default")
	}
	if !hasSel || selStart.Line != u.startLine || selEnd.Col != 3 {
		t.Fatalf("selection should survive a theme change, got %v %v %v", hasSel, selStart, selEnd)
	}
}

func TestWidthChangeRewrapsBlockAndKeepsScrollAnchor(t *testing.T) {
	app := userMessageApp(t, 40, 20, "a long prompt that will be rewrapped when the terminal narrows down")
	app.mu.Lock()
	u := app.userMessages[0]
	oldRows := u.lineCount
	// The viewport clamps the scroll near the end, so the top line is a filler
	// line above the block. Lines above a block do not move when it rewraps.
	app.vp.ScrollTo(u.startLine, app.computeViewportHeightLocked(), true)
	oldTop := app.vp.ScrollTop
	app.mu.Unlock()
	app.handleResize(20, 12)

	app.mu.Lock()
	defer app.mu.Unlock()
	if got := app.userMessages[0].lineCount; got <= oldRows {
		t.Fatalf("narrower width should add rows: %d -> %d", oldRows, got)
	}
	rows := app.vp.Lines()[app.userMessages[0].startLine:]
	for _, r := range rows[:app.userMessages[0].lineCount] {
		if ansi.StringWidth(r) != 20 {
			t.Fatalf("rewrapped row width %d, want 20", ansi.StringWidth(r))
		}
	}
	if oldTop >= u.startLine {
		t.Fatalf("test setup: top line %d should sit above the block at %d", oldTop, u.startLine)
	}
	if app.vp.ScrollTop != oldTop {
		t.Fatalf("scroll top = %d, want unchanged %d above the block", app.vp.ScrollTop, oldTop)
	}
}

func TestWidthChangeClearsSelectionOnRewrappedRow(t *testing.T) {
	app := userMessageApp(t, 40, 0, "a long prompt that will be rewrapped when the terminal narrows")
	app.mu.Lock()
	app.hasSelection = true
	app.selecting = true
	app.selStart = textPos{Line: 0, Col: 1}
	app.selEnd = textPos{Line: 0, Col: 4}
	app.mu.Unlock()
	app.handleResize(20, 12)
	app.mu.Lock()
	defer app.mu.Unlock()
	if app.hasSelection || app.selecting {
		t.Fatalf("rewrapped selected row must clear selection and drag state")
	}
}

func TestHeightOnlyResizeLeavesBlocksAlone(t *testing.T) {
	app := userMessageApp(t, 40, 0, "stable")
	app.mu.Lock()
	before := app.vp.Lines()
	app.mu.Unlock()
	app.handleResize(40, 30)
	if got := lockedLines(app); strings.Join(got, "\n") != strings.Join(before, "\n") {
		t.Fatalf("height-only resize must not re-render")
	}
}

func TestToggleKeepsUserBlockPositionsAfterActivityChangesHeight(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	app.appendUserPromptLocked("after the activity")
	app.mu.Unlock()

	app.mu.Lock()
	app.toggleAllActivityLocked(activityInspect)
	app.mu.Unlock()
	rows := userBlockPlain(t, app, 0)
	if !strings.Contains(strings.Join(rows, " "), "after the activity") {
		t.Fatalf("user block moved after toggle; rows=%q", rows)
	}
	app.mu.Lock()
	app.toggleAllActivityLocked(activityHeadTail)
	app.mu.Unlock()
	rows = userBlockPlain(t, app, 0)
	if !strings.Contains(strings.Join(rows, " "), "after the activity") {
		t.Fatalf("user block moved after collapse; rows=%q", rows)
	}
}

func TestSendDuringReplyKeepsStreamedTextAboveMessage(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 12, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.streamingText = "partial reply"
	app.streamingBlock = app.appendTextBlockLocked(false, &textBlock{text: "partial reply", streaming: true, draw: app.drawMarkdownLocked})
	app.appendUserPromptLocked("interrupting question")
	streamingBlock, streamingText := app.streamingBlock, app.streamingText
	app.mu.Unlock()

	lines := ansi.Strip(strings.Join(lockedLines(app), "\n"))
	iReply := strings.Index(lines, "partial reply")
	iQuestion := strings.Index(lines, "interrupting question")
	if iReply < 0 || iQuestion < 0 || iReply > iQuestion {
		t.Fatalf("streamed text must stay above the sent message:\n%s", lines)
	}
	if streamingBlock != nil || streamingText != "" {
		t.Fatalf("streaming should be finalized before the message, block=%v text=%q", streamingBlock, streamingText)
	}
}

func TestCopyDropsUserBlockFill(t *testing.T) {
	lines := []string{"  hi" + strings.Repeat(" ", 10)}
	got := extractSelectedText(lines, textPos{Line: 0, Col: 0}, textPos{Line: 0, Col: 40})
	if got != "  hi" {
		t.Fatalf("copied text = %q, want trailing fill removed", got)
	}
}

func TestWelcomeHeaderRewriteKeepsUserBlockPosition(t *testing.T) {
	app := userMessageApp(t, 40, 0, "below the header")
	app.mu.Lock()
	app.redrawWelcomeHeaderLocked()
	app.mu.Unlock()
	rows := userBlockPlain(t, app, 0)
	if !strings.Contains(strings.Join(rows, " "), "below the header") {
		t.Fatalf("welcome header rewrite moved the user block; rows=%q", rows)
	}
}

// userBlockRaw returns the styled rows of tracked user block i.
func userBlockRaw(t *testing.T, app *App, i int) []string {
	t.Helper()
	app.mu.Lock()
	defer app.mu.Unlock()
	u := app.userMessages[i]
	return append([]string(nil), app.vp.Lines()[u.startLine:u.startLine+u.lineCount]...)
}

func TestUserMessageRendersMarkdownOverUserBackground(t *testing.T) {
	const cols = 40
	app := userMessageApp(t, cols, 0, "**bold** and `code`\n\n- first item")
	app.mu.Lock()
	bg := app.palette.UserMessageBg
	text := app.palette.UserMessageText
	app.mu.Unlock()

	joined := strings.Join(userBlockPlain(t, app, 0), "\n")
	if strings.Contains(joined, "**") || strings.Contains(joined, "`") {
		t.Fatalf("markdown markers must not stay visible, got %q", joined)
	}
	if !strings.Contains(joined, "bold and code") || !strings.Contains(joined, "first item") {
		t.Fatalf("markdown text missing, got %q", joined)
	}
	raw := userBlockRaw(t, app, 0)
	if !strings.Contains(strings.Join(raw, "\n"), "\x1b[1m") {
		t.Fatalf("**bold** must render with bold styling, got %q", raw)
	}
	if fg, _ := theme.FgSGR(text); !strings.Contains(strings.Join(raw, "\n"), fg) {
		t.Fatalf("body text must use UserMessageText, got %q", raw)
	}
	for _, r := range raw {
		if w := ansi.StringWidth(r); w != cols {
			t.Fatalf("row %q width %d, want %d", r, w, cols)
		}
		if !strings.Contains(r, bgSeq(bg)) {
			t.Fatalf("row lacks UserMessageBg fill: %q", r)
		}
	}
}

func longInputLines(n int) string {
	lines := make([]string, 0, n)
	for i := 0; i < n; i++ {
		lines = append(lines, fmt.Sprintf("line %02d", i))
	}
	return strings.Join(lines, "\n")
}

func TestUserMessageLongInputFoldsUntilCtrlOToggles(t *testing.T) {
	app := userMessageApp(t, 60, 0, longInputLines(25))

	folded := strings.Join(userBlockPlain(t, app, 0), "\n")
	if !strings.Contains(folded, "line 04") || strings.Contains(folded, "line 05") {
		t.Fatalf("folded preview must show exactly five lines, got %q", folded)
	}
	if !strings.Contains(folded, "long input folded · 25 lines") || !strings.Contains(folded, "ctrl+o to expand") {
		t.Fatalf("folded hint missing, got %q", folded)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	expanded := strings.Join(userBlockPlain(t, app, 0), "\n")
	if !strings.Contains(expanded, "line 24") || strings.Contains(expanded, "long input folded") {
		t.Fatalf("Ctrl+O must expand the full message without the hint, got %q", expanded)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	refolded := strings.Join(userBlockPlain(t, app, 0), "\n")
	if strings.Contains(refolded, "line 05") || !strings.Contains(refolded, "long input folded") {
		t.Fatalf("second Ctrl+O must fold again, got %q", refolded)
	}
}

func TestUserMessageFoldsOnCodePointLimitWithPreviewCap(t *testing.T) {
	app := userMessageApp(t, 80, 0, strings.Repeat("é", 2100))
	plain := strings.Join(userBlockPlain(t, app, 0), "\n")
	if !strings.Contains(plain, "long input folded · 1 lines, 2100 chars") {
		t.Fatalf("2100 code points must fold, got %q", plain)
	}
	if n := strings.Count(plain, "é"); n != 500 || !strings.Contains(plain, "…") {
		t.Fatalf("preview must keep 500 code points and end with an ellipsis, got %d", n)
	}
}

func TestUserMessageAtFoldThresholdIsNotFolded(t *testing.T) {
	app := userMessageApp(t, 80, 0, longInputLines(20))
	plain := strings.Join(userBlockPlain(t, app, 0), "\n")
	if strings.Contains(plain, "long input folded") || !strings.Contains(plain, "line 19") {
		t.Fatalf("20 lines is at the limit and must show in full, got %q", plain)
	}
}

func TestInitialPromptDoesNotDoubleAcrossResume(t *testing.T) {
	app := NewApp(AppConfig{
		Columns:       80,
		Rows:          24,
		AgentDir:      t.TempDir(),
		InitialPrompt: "relaunched. continue everything",
		Client:        &rpc.Client{},
	})
	// Run the InitialPrompt command from Init() (the last command in the batch) without
	// touching live hydration RPCs: Init() must NOT optimistically append InitialPrompt
	// before hydration / Resumed-at banner + RPC message_start.
	initCmd := app.Init()
	if initCmd != nil {
		if batch, ok := initCmd().(tea.BatchMsg); ok && len(batch) > 0 {
			if last := batch[len(batch)-1]; last != nil {
				_ = last()
			}
		}
	}
	app.mu.Lock()
	earlyPlain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if strings.Contains(earlyPlain, "relaunched. continue everything") {
		t.Fatalf("InitialPrompt must not be optimistically appended before RPC message_start (causes doubling across Resumed-at banner); got:\n%s", earlyPlain)
	}

	// Simulate Resumed-at banner followed by real RPC message_start for the CLI prompt.
	app.handleRPCEvent(rpc.Event{
		Type: "message_start",
		Raw:  []byte(`{"type":"message_start","message":{"role":"custom","content":"Resumed at Dec 28, 2026, 11:53:35 AM EST","display":true}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "message_start",
		Raw:  []byte(`{"type":"message_start","message":{"role":"user","content":"relaunched. continue everything"}}`),
	})
	app.mu.Lock()
	finalPlain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if count := strings.Count(finalPlain, "relaunched. continue everything"); count != 1 {
		t.Fatalf("expected InitialPrompt to appear exactly once after Resumed-at banner, got %d:\n%s", count, finalPlain)
	}
}
