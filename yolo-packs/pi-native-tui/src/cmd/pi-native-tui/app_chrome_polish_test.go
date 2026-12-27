package main

import (
	"image/color"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

func newSizedApp(cols, rows int) *App {
	app := NewApp(AppConfig{})
	app.Update(tea.WindowSizeMsg{Width: cols, Height: rows})
	return app
}

func TestEditorRendersTopAndBottomBordersWithThinkingColor(t *testing.T) {
	app := newSizedApp(60, 20)
	app.mu.Lock()
	app.palette.ThinkingBorders = map[string]color.Color{
		"medium": lipgloss.Color("#81A2BE"),
	}
	app.sessionState.ThinkingLevel = "medium"
	app.mu.Unlock()

	view := app.View().Content
	ruleCount := 0
	sawNativeBadge := false
	for _, line := range strings.Split(view, "\n") {
		plain := strings.TrimRight(ansi.Strip(line), " ")
		stripped := strings.Trim(strings.ReplaceAll(plain, " native ", ""), "═")
		if len(plain) >= 30 && stripped == "" {
			ruleCount++
			if strings.HasPrefix(plain, "══ native ═") && strings.HasSuffix(plain, "═ native ══") {
				sawNativeBadge = true
			}
			if !strings.Contains(line, "129;162;190") {
				t.Fatalf("editor border missing thinkingMedium RGB (#81A2BE): %q", line)
			}
		}
	}
	if ruleCount < 2 {
		t.Fatalf("expected both top and bottom editor border rules, got %d", ruleCount)
	}
	if !sawNativeBadge {
		t.Fatalf("expected bottom editor border to include '══ native ═...═ native ══' badges on both corners")
	}
}

func TestTransientNotifyAutoClearsOnlyMatchingSeq(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	_ = app.setTransientNotifyLocked("Theme: dark-readable", 4*time.Second)
	seq1 := app.notifySeq
	_ = app.setTransientNotifyLocked("Theme: nord", 4*time.Second)
	seq2 := app.notifySeq
	app.mu.Unlock()

	// Stale clear for seq1 must not erase seq2.
	app.Update(notifyClearMsg{seq: seq1})
	app.mu.Lock()
	got := app.notifyText
	app.mu.Unlock()
	if got != "Theme: nord" {
		t.Fatalf("stale clear erased newer notice: got %q", got)
	}

	// Matching clear for seq2 removes it.
	app.Update(notifyClearMsg{seq: seq2})
	app.mu.Lock()
	got = app.notifyText
	app.mu.Unlock()
	if got != "" {
		t.Fatalf("matching clear did not clear notice: got %q", got)
	}
}

func TestWorkingRowSuppressedWhenStopwatchSurfaceActive(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	app.isStreaming = true
	app.workingVisible = true
	app.workingMessage = "Working..."
	if !app.showWorkingRowLocked() {
		app.mu.Unlock()
		t.Fatalf("expected fallback working row when no stopwatch surface exists")
	}
	app.semanticSurfaces["working-stopwatch"] = &semanticSurfaceEntry{
		Slot: "aboveEditor",
		Node: &rpc.SemanticNode{Kind: "text", Title: "Working · 5s"},
	}
	app.semanticOrder = append(app.semanticOrder, "working-stopwatch")
	suppressed := !app.showWorkingRowLocked()
	app.mu.Unlock()
	if !suppressed {
		t.Fatalf("expected fallback working row to be suppressed while working-stopwatch surface is active")
	}
}

func TestStatusesRowSuppressedWhenSemanticFooterActive(t *testing.T) {
	app := newSizedApp(80, 20)
	app.mu.Lock()
	app.statuses["yolo"] = "yolo: bedrock-key"
	if !app.showStatusesRowLocked() {
		app.mu.Unlock()
		t.Fatalf("expected statuses row when no semantic footer exists")
	}
	app.semanticSurfaces["status-bar"] = &semanticSurfaceEntry{
		Slot: "footer",
		Node: &rpc.SemanticNode{Kind: "text", Title: "workspace main yolo: bedrock-key"},
	}
	app.semanticOrder = append(app.semanticOrder, "status-bar")
	suppressed := !app.showStatusesRowLocked()
	app.mu.Unlock()
	if !suppressed {
		t.Fatalf("expected duplicate statuses row to be suppressed when semantic footer is active")
	}
}

func TestEditorPromptHistoryUpDownPreservesDraft(t *testing.T) {
	ed := NewEditor(80)
	ed.AddToHistory("first prompt")
	ed.AddToHistory("second prompt")
	ed.SetText("unsent draft")

	if !ed.HistoryUp() || ed.Text() != "second prompt" {
		t.Fatalf("first Up = %q, want %q", ed.Text(), "second prompt")
	}
	if !ed.HistoryUp() || ed.Text() != "first prompt" {
		t.Fatalf("second Up = %q, want %q", ed.Text(), "first prompt")
	}
	if !ed.HistoryDown() || ed.Text() != "second prompt" {
		t.Fatalf("first Down = %q, want %q", ed.Text(), "second prompt")
	}
	if !ed.HistoryDown() || ed.Text() != "unsent draft" {
		t.Fatalf("second Down = %q, want %q", ed.Text(), "unsent draft")
	}
}

func TestResumeNoticeIsTransient(t *testing.T) {
	app := newSizedApp(80, 20)
	cmd := app.handleSessionHydrated(sessionHydratedMsg{
		notice: "Resumed: test (5 messages)",
		reset:  true,
	})
	if cmd == nil {
		t.Fatalf("expected handleSessionHydrated with notice to return auto-clear tea.Cmd")
	}
	app.mu.Lock()
	seq := app.notifySeq
	app.mu.Unlock()
	app.Update(notifyClearMsg{seq: seq})
	app.mu.Lock()
	got := app.notifyText
	app.mu.Unlock()
	if got != "" {
		t.Fatalf("expected Resumed notice to clear on notifyClearMsg, got %q", got)
	}
}

func TestExtensionNotifyAppendsToTranscriptNotGluedBanner(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleUIRequest(rpc.UIRequest{
		Method:     "notify",
		Message:    "MCP servers need attention:\n  atlassian: needs sign-in",
		NotifyType: "warning",
	})
	app.mu.Lock()
	glued := app.notifyText
	transcript := strings.Join(app.vp.Lines(), "\n")
	app.mu.Unlock()
	if glued != "" {
		t.Fatalf("expected extension notify to append to transcript, not glue to notifyText (%q)", glued)
	}
	plain := ansi.Strip(transcript)
	if !strings.Contains(plain, "MCP servers need attention:") || !strings.Contains(plain, "atlassian: needs sign-in") {
		t.Fatalf("expected multi-line warning in scrollable transcript, got:\n%s", plain)
	}
}

func TestStreamingAssistantTextHasBlankLineAfterActivityRow(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  []byte(`{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{"command":"echo hi"}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_end",
		Raw:  []byte(`{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","isError":false,"result":{"content":[{"type":"text","text":"hi"}]}}`),
	})
	app.handleRPCEvent(rpc.Event{
		Type: "message_update",
		Raw:  []byte(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Done running echo."}}`),
	})

	app.mu.Lock()
	lines := app.vp.Lines()
	app.mu.Unlock()
	replyIdx := -1
	for i, l := range lines {
		if strings.Contains(ansi.Strip(l), "Done running echo.") {
			replyIdx = i
			break
		}
	}
	if replyIdx <= 0 {
		t.Fatalf("expected assistant reply in transcript, got:\n%s", strings.Join(lines, "\n"))
	}
	if strings.TrimSpace(ansi.Strip(lines[replyIdx-1])) != "" {
		t.Fatalf("expected blank line between activity row and assistant reply, got prev line %q", ansi.Strip(lines[replyIdx-1]))
	}
}

func TestQueueUpdateAndSessionLifecycleEntryAppended(t *testing.T) {
	app := newSizedApp(100, 24)
	app.mu.Lock()
	app.queuedSteer = []string{"steer one"}
	app.mu.Unlock()

	app.handleRPCEvent(rpc.Event{
		Type: "queue_update",
		Raw:  []byte(`{"type":"queue_update","steering":[],"followUp":["later"]}`),
	})
	app.mu.Lock()
	if len(app.queuedSteer) != 0 || len(app.queuedFollowUp) != 1 {
		app.mu.Unlock()
		t.Fatalf("queue_update did not sync queues: steer=%v followUp=%v", app.queuedSteer, app.queuedFollowUp)
	}
	app.mu.Unlock()

	app.handleRPCEvent(rpc.Event{
		Type: "entry_appended",
		Raw:  []byte(`{"type":"entry_appended","entry":{"type":"custom","customType":"session-lifecycle-v1","data":{"version":1,"action":"resumed","at":1798144154000}}}`),
	})
	app.mu.Lock()
	plain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(plain, "Resumed at ") {
		t.Fatalf("expected session-lifecycle-v1 entry in transcript, got:\n%s", plain)
	}
}

func TestStartupContinueHydratesEvenAfterStartupWarnings(t *testing.T) {
	app := newSizedApp(100, 24)
	// Simulate extension startup warning arriving BEFORE get_messages finishes.
	app.handleUIRequest(rpc.UIRequest{
		Method:     "notify",
		Message:    "yolo: startup warning",
		NotifyType: "warning",
	})
	_ = app.handleSessionHydrated(sessionHydratedMsg{
		messages: []rpc.TranscriptMessage{
			{Role: "user", Text: "prior session prompt"},
			{Role: "assistant", Text: "prior session reply"},
		},
		reset: false,
	})
	app.mu.Lock()
	plain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(plain, "prior session prompt") || !strings.Contains(plain, "yolo: startup warning") || !strings.Contains(plain, "Resumed at ") {
		t.Fatalf("expected resumed transcript + Resumed at + startup warning, got:\n%s", plain)
	}
}

func TestSteeredUserMessageStartRendersInTranscript(t *testing.T) {
	app := newSizedApp(100, 24)
	app.handleRPCEvent(rpc.Event{
		Type: "message_start",
		Raw:  []byte(`{"type":"message_start","message":{"role":"user","content":"steered mid-turn"}}`),
	})
	app.mu.Lock()
	plain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(plain, "steered mid-turn") {
		t.Fatalf("expected steered user message_start to render in transcript, got:\n%s", plain)
	}
}

func TestSlashAutocompleteMatchesSkillNameNotDescription(t *testing.T) {
	remote := []rpc.SlashCommandInfo{
		{Name: "google-account", Description: "Manage whale-sized browser cookies", Source: "extension"},
		{Name: "skill:whale", Description: "Whale drain guide", Source: "skill"},
	}
	ac := computeAutocomplete("/whale", remote, "")
	if !ac.Active || len(ac.Items) == 0 || ac.Items[0].InsertText != "/skill:whale" {
		t.Fatalf("expected /whale to rank /skill:whale first without matching google-account description, got %+v", ac.Items)
	}
}

func TestCompactionUsesWorkingIndicatorHidesCtrlEnterAndRendersActivityRow(t *testing.T) {
	app := newSizedApp(100, 24)
	app.prefs.RestingMode = restingHeadTail
	app.handleRPCEvent(rpc.Event{
		Type: "compaction_start",
		Raw:  []byte(`{"type":"compaction_start","reason":"threshold"}`),
	})
	app.mu.Lock()
	if !app.isCompacting {
		t.Fatalf("expected isCompacting=true during compaction_start")
	}
	beforePlain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	if strings.Contains(beforePlain, "Compacting session context") {
		t.Fatalf("compaction_start should not print a raw transcript notice, got:\n%s", beforePlain)
	}
	app.queuedSteer = []string{"steer while compacting"}
	strip := strings.Join(app.queuedStripLinesLocked(100), "\n")
	app.mu.Unlock()
	viewPlain := ansi.Strip(app.View().Content)
	// H1 status indicator decisions: the border names the key as Core does ("escape"), not "Esc".
	if !strings.Contains(viewPlain, "══ ") || !strings.Contains(viewPlain, "Auto-compacting... (escape to cancel)") {
		t.Fatalf("expected embedded top-border compaction indicator, got:\n%s", viewPlain)
	}
	if strings.Contains(strip, "Ctrl+Enter to send now") {
		t.Fatalf("queued strip must not offer Ctrl+Enter to send now during compaction, got:\n%s", strip)
	}
	if !strings.Contains(strip, "Waiting for compaction") {
		t.Fatalf("expected Waiting for compaction hint, got:\n%s", strip)
	}

	app.handleRPCEvent(rpc.Event{
		Type: "compaction_end",
		Raw:  []byte(`{"type":"compaction_end","reason":"threshold","result":{"summary":"Condensed summary","tokensBefore":236412,"contextTokenFacts":{"before":{"tokens":236412,"estimated":true},"after":{"tokens":12400,"estimated":true}}}}`),
	})
	app.mu.Lock()
	if app.isCompacting {
		t.Fatalf("expected isCompacting=false after compaction_end")
	}
	afterPlain := ansi.Strip(strings.Join(app.vp.Lines(), "\n"))
	app.mu.Unlock()
	if !strings.Contains(afterPlain, "compaction") || !strings.Contains(afterPlain, "Compacted ~236k → ~12k tokens") {
		t.Fatalf("expected compaction activity row with token summary, got:\n%s", afterPlain)
	}
}

func TestScrolledUpShowsBottomViewportJumpPill(t *testing.T) {
	app := newSizedApp(100, 14)
	app.mu.Lock()
	var many []string
	for i := 0; i < 40; i++ {
		many = append(many, "line")
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	app.vp.ScrollBy(-10, app.computeViewportHeightLocked())
	app.mu.Unlock()
	plain := ansi.Strip(app.View().Content)
	if !strings.Contains(plain, " ↓ Jump to latest message · Ctrl+End ") {
		t.Fatalf("expected Pi Core centered jump-to-latest pill on bottom viewport row, got:\n%s", plain)
	}
	if strings.Contains(plain, "Scrolled up") {
		t.Fatalf("top editor border must not carry legacy Scrolled up hint:\n%s", plain)
	}
}

func TestAboveEditorLeadingBlankLineMatchesCore(t *testing.T) {
	app := NewApp(AppConfig{})
	app.mu.Lock()
	app.cols, app.rows = 100, 12
	var many []string
	for i := 0; i < 20; i++ {
		many = append(many, "transcript line")
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	app.widgets = map[string]widgetEntry{
		"working-stopwatch": {Lines: []string{"Working    50s"}, Placement: "aboveEditor"},
	}
	app.mu.Unlock()
	lines := strings.Split(ansi.Strip(app.View().Content), "\n")
	wIdx := -1
	for i, l := range lines {
		if strings.Contains(l, "Working    50s") {
			wIdx = i
			break
		}
	}
	if wIdx <= 0 {
		t.Fatalf("Working row not found in view:\n%s", strings.Join(lines, "\n"))
	}
	if strings.TrimSpace(lines[wIdx-1]) != "" {
		t.Fatalf("expected 1 blank line above aboveEditor widget to match Pi Core, got %q right above it", lines[wIdx-1])
	}
}

func TestScrollHintStyledConsistentlyIdleAndBusy(t *testing.T) {
	pal := NewApp(AppConfig{}).palette
	const hint = "↑ Scrolled up · Ctrl+End to jump to latest"
	idle := renderTopEditorBorder(120, pal.BorderFg, pal.AccentFg, hint)
	busy := renderStatusTopBorder(120, pal, pal.BorderFg, topStatus{
		kind: opCompaction, spinner: "⠋", text: "Auto-compacting... (escape to cancel)",
	}, hint)
	if !strings.Contains(ansi.Strip(idle), hint) || !strings.Contains(ansi.Strip(busy), hint) {
		t.Fatalf("scroll hint missing from idle or busy top border:\nidle=%q\nbusy=%q", ansi.Strip(idle), ansi.Strip(busy))
	}
}

func TestSessionBlockSpacingMatchesCore(t *testing.T) {
	app := NewApp(AppConfig{})
	app.mu.Lock()
	app.cols, app.rows = 100, 30
	app.appendUserMessageLocked("read notes")
	app.appendTextBlockLocked(true, &textBlock{text: "Let me read the file.", draw: app.drawMarkdownLocked})
	app.appendToolCardLocked(markdown.ToolCard{Name: "read", Summary: "read notes.txt"})
	app.appendTextBlockLocked(true, &textBlock{text: "The file says hello.", draw: app.drawMarkdownLocked})
	app.appendUserMessageLocked("thanks")
	app.appendTextBlockLocked(true, &textBlock{text: "All checks pass.", draw: app.drawMarkdownLocked})
	lines := make([]string, len(app.vp.Lines()))
	for i, l := range app.vp.Lines() {
		lines[i] = strings.TrimRight(ansi.Strip(l), " ")
	}
	app.mu.Unlock()

	// Never emit two consecutive blank lines between transcript blocks.
	for i := 1; i < len(lines); i++ {
		if lines[i-1] == "" && lines[i] == "" {
			t.Fatalf("double blank line at %d..%d:\n%s", i-1, i, strings.Join(lines, "\n"))
		}
	}
	// Assistant text before a tool activity group must be separated by 1 blank line (matching Pi Core)
	// and preserve its 1-space left margin.
	letMeIdx, readIdx := -1, -1
	for i, l := range lines {
		if l == " Let me read the file." {
			letMeIdx = i
		}
		if strings.Contains(l, "read notes.txt") || strings.Contains(l, "· activity ·") {
			readIdx = i
		}
	}
	if letMeIdx < 0 || readIdx < 0 || readIdx-letMeIdx != 2 || lines[letMeIdx+1] != "" {
		t.Fatalf("expected exactly 1 blank line between assistant text and activity row (letMe=%d read=%d):\n%s",
			letMeIdx, readIdx, strings.Join(lines, "\n"))
	}
}
