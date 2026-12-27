package main

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func plainViewportLines(app *App) []string {
	raw := lockedLines(app)
	out := make([]string, len(raw))
	for i, line := range raw {
		out[i] = ansi.Strip(line)
	}
	return out
}

func findPlainLine(t *testing.T, lines []string, needle string) string {
	t.Helper()
	for _, line := range lines {
		if strings.Contains(line, needle) {
			return line
		}
	}
	t.Fatalf("line containing %q not found in viewport:\n%s", needle, strings.Join(lines, "\n"))
	return ""
}

func TestTranscriptMarginStreamingAssistantMarkdownStartsAtCol1(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 24, AgentDir: t.TempDir()})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_update",
		Raw:  json.RawMessage(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"Streaming assistant reply."}}`),
	}})
	line := findPlainLine(t, plainViewportLines(app), "Streaming assistant reply.")
	if col := strings.Index(line, "Streaming assistant reply."); col != 1 {
		t.Fatalf("streaming assistant markdown col = %d, want 1 (line=%q)", col, line)
	}
}

func TestTranscriptMarginHydratedAssistantMarkdownAndCodeBlock(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 24, AgentDir: t.TempDir()})
	var msg rpc.TranscriptMessage
	raw := `{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"Hydrated reply line.\n\n` + "```go\\nfunc hello() {}\\n```" + `"}]}`
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	app.hydrateMessagesLocked([]rpc.TranscriptMessage{msg})
	app.mu.Unlock()

	lines := plainViewportLines(app)
	textLine := findPlainLine(t, lines, "Hydrated reply line.")
	if col := strings.Index(textLine, "Hydrated reply line."); col != 1 {
		t.Fatalf("hydrated assistant markdown col = %d, want 1 (line=%q)", col, textLine)
	}
	codeLine := findPlainLine(t, lines, "func hello()")
	if strings.HasPrefix(codeLine, " ") {
		t.Fatalf("fenced code block inside assistant markdown must stay flush at col 0, got %q", codeLine)
	}
}

func TestTranscriptMarginAssistantTrailerStartsAtCol1AndWrapsAtColsMinus2(t *testing.T) {
	app := NewApp(AppConfig{Columns: 24, Rows: 24, AgentDir: t.TempDir()})
	app.Update(rpcEventMsg{ev: rpc.Event{
		Type: "message_end",
		Raw:  json.RawMessage(`{"type":"message_end","message":{"role":"assistant","stopReason":"length","content":[]}}`),
	}})
	lines := plainViewportLines(app)
	line := findPlainLine(t, lines, "Response was")
	if col := strings.Index(line, "Response was"); col != 1 {
		t.Fatalf("assistant trailer col = %d, want 1 (line=%q)", col, line)
	}
	if w := ansi.StringWidth(line); w > 23 {
		t.Fatalf("assistant trailer width = %d, want <= 23 (cols-2 wrap + 1 left margin): %q", w, line)
	}

	// Below width 3, margin drops to 0.
	app.mu.Lock()
	narrow := app.drawTrailerLocked(&textBlock{text: "ab"}, 2)
	app.mu.Unlock()
	if len(narrow) < 2 || strings.HasPrefix(ansi.Strip(narrow[1]), " ") {
		t.Fatalf("narrow trailer (cols=2) must drop left margin, got %q", narrow)
	}
}

func TestTranscriptMarginHiddenThinkingMarkerStartsAtCol1(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.mu.Lock()
	lines := app.hiddenThinkingMarkerLocked()
	app.mu.Unlock()
	if len(lines) != 1 {
		t.Fatalf("expected 1 hidden thinking marker line, got %d", len(lines))
	}
	plain := ansi.Strip(lines[0])
	if col := strings.Index(plain, "✦"); col != 1 {
		t.Fatalf("hidden thinking marker col = %d, want 1 (line=%q)", col, plain)
	}

	narrowApp := NewApp(AppConfig{Columns: 2, Rows: 24, AgentDir: t.TempDir()})
	narrowApp.mu.Lock()
	narrowLines := narrowApp.hiddenThinkingMarkerLocked()
	narrowApp.mu.Unlock()
	if strings.HasPrefix(ansi.Strip(narrowLines[0]), " ") {
		t.Fatalf("narrow hidden thinking marker (cols=2) must drop left margin, got %q", ansi.Strip(narrowLines[0]))
	}
}

func TestTranscriptMarginExpandedThinkingBodyStartsAtCol1(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	var msg rpc.TranscriptMessage
	raw := `{"role":"assistant","stopReason":"stop","content":[{"type":"thinking","thinking":"Check the entry point first."},{"type":"text","text":"Done."}]}`
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	app.activityMode = activityFull
	app.hydrateMessagesLocked([]rpc.TranscriptMessage{msg})
	app.mu.Unlock()

	lines := plainViewportLines(app)
	var bodyLine string
	for _, line := range lines {
		if strings.Contains(line, "Check the entry point first.") && !strings.Contains(line, "thinking") {
			bodyLine = line
			break
		}
	}
	if bodyLine == "" {
		t.Fatalf("expanded thinking body line not found in viewport:\n%s", strings.Join(lines, "\n"))
	}
	if col := strings.Index(bodyLine, "Check the entry point first."); col != 1 {
		t.Fatalf("expanded thinking body col = %d, want 1 (line=%q)", col, bodyLine)
	}
}

func TestTranscriptMarginNoticesStartAtCol1AndPreserveSubIndent(t *testing.T) {
	app := NewApp(AppConfig{Columns: 30, Rows: 24, AgentDir: t.TempDir()})
	app.mu.Lock()
	app.appendTranscriptNoticeLocked("Notice header line\n  sub-item needs sign-in here now", "warning")
	app.mu.Unlock()

	lines := plainViewportLines(app)
	header := findPlainLine(t, lines, "Notice header line")
	if col := strings.Index(header, "Notice header line"); col != 1 {
		t.Fatalf("transcript notice header col = %d, want 1 (line=%q)", col, header)
	}
	sub := findPlainLine(t, lines, "sub-item")
	if col := strings.Index(sub, "sub-item"); col != 3 {
		t.Fatalf("transcript notice sub-indented line col = %d, want 3 (1 margin + 2 sub-indent, line=%q)", col, sub)
	}
	if w := ansi.StringWidth(sub); w > 29 {
		t.Fatalf("transcript notice wrapped width = %d, want <= 29 (cols-2 + 1 margin): %q", w, sub)
	}

	// Below width 3, margin drops to 0.
	narrowApp := NewApp(AppConfig{Columns: 2, Rows: 24, AgentDir: t.TempDir()})
	narrowApp.mu.Lock()
	narrowApp.appendTranscriptNoticeLocked("ab", "info")
	narrowApp.mu.Unlock()
	narrowLine := findPlainLine(t, plainViewportLines(narrowApp), "ab")
	if strings.HasPrefix(narrowLine, " ") {
		t.Fatalf("narrow transcript notice (cols=2) must drop left margin, got %q", narrowLine)
	}
}

func TestTranscriptMarginUserMessageStartsAtCol1(t *testing.T) {
	app := userMessageApp(t, 60, 0, "User prompt text")
	line := findPlainLine(t, plainViewportLines(app), "User prompt text")
	if col := strings.Index(line, "User prompt text"); col != 1 {
		t.Fatalf("user message col = %d, want 1 (line=%q)", col, line)
	}
}

func TestTranscriptMarginCollapsedActivityAndSummaryRowsStartAtCol0(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 24, AgentDir: t.TempDir()})
	var msgs []rpc.TranscriptMessage
	raw := `[
		{"role":"assistant","stopReason":"toolUse","timestamp":1765965602000,"content":[
			{"type":"toolCall","id":"call-bash-1","name":"bash","arguments":{"command":"echo hi"}},
			{"type":"toolCall","id":"call-read-1","name":"read","arguments":{"path":"src/index.ts"}}
		]},
		{"role":"toolResult","toolCallId":"call-bash-1","toolName":"bash","timestamp":1765965603000,"content":[{"type":"text","text":"hi"}]},
		{"role":"toolResult","toolCallId":"call-read-1","toolName":"read","timestamp":1765965604000,"content":[{"type":"text","text":"ok"}]}
	]`
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	app.hydrateMessagesLocked(msgs)
	app.mu.Unlock()

	collapsedLines := plainViewportLines(app)
	summary := findPlainLine(t, collapsedLines, "2 calls")
	if strings.HasPrefix(summary, " ") {
		t.Fatalf("collapsed activity summary row must start at col 0, got %q", summary)
	}

	app.mu.Lock()
	app.activityMode = activityFull
	app.rerenderTranscriptLocked(false)
	app.mu.Unlock()

	expandedLines := plainViewportLines(app)
	shellRow := findPlainLine(t, expandedLines, "shell")
	if strings.HasPrefix(shellRow, " ") {
		t.Fatalf("shell activity row must start at col 0, got %q", shellRow)
	}
	readRow := findPlainLine(t, expandedLines, "read src/index.ts")
	if strings.HasPrefix(readRow, " ") {
		t.Fatalf("read activity row must start at col 0, got %q", readRow)
	}
}
