package main

import (
	"bufio"
	"encoding/json"
	"image/color"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func newTestRPCApp(t *testing.T, wsDir, agentDir string, handler func(msg map[string]any, writeResp func(any))) (*App, func()) {
	t.Helper()
	clientToPeerR, clientToPeerW := io.Pipe()
	peerToClientR, peerToClientW := io.Pipe()

	client := rpc.NewClient(peerToClientR, clientToPeerW)

	done := make(chan struct{})
	go func() {
		defer close(done)
		scanner := bufio.NewScanner(clientToPeerR)
		for scanner.Scan() {
			var msg map[string]any
			if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
				return
			}
			handler(msg, func(v any) {
				b, _ := json.Marshal(v)
				_, _ = peerToClientW.Write(append(b, '\n'))
			})
		}
	}()

	app := NewApp(AppConfig{
		Client:       client,
		Columns:      80,
		Rows:         24,
		WorkspaceDir: wsDir,
		AgentDir:     agentDir,
	})

	cleanup := func() {
		_ = clientToPeerR.Close()
		_ = peerToClientW.Close()
		_ = client.Close()
		<-done
	}
	return app, cleanup
}

func drainSendCh(app *App) {
	for {
		select {
		case fn := <-app.sendCh:
			if fn != nil {
				fn()
			}
		default:
			return
		}
	}
}

func keyRune(r rune) tea.KeyPressMsg {
	return tea.KeyPressMsg{Code: r, Text: string(r)}
}

func keySpecial(code rune) tea.KeyPressMsg {
	return tea.KeyPressMsg{Code: code}
}

func TestModelPickerLoadsAndSetsModel(t *testing.T) {
	setModelCh := make(chan map[string]any, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "get_available_models":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_models", "success": true,
				"data": map[string]any{
					"models": []map[string]any{
						{"id": "claude-sonnet-4", "name": "Claude Sonnet 4", "provider": "anthropic", "reasoning": true, "contextWindow": 200000},
						{"id": "gpt-4o", "name": "GPT-4o", "provider": "openai", "reasoning": false, "contextWindow": 128000},
					},
				},
			})
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{
					"model": map[string]any{"id": "claude-sonnet-4", "provider": "anthropic"},
				},
			})
		case "set_model":
			setModelCh <- msg
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "set_model", "success": true, "data": map[string]any{},
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("/model")
	app.mu.Unlock()

	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	if cmd == nil {
		t.Fatalf("expected async picker load cmd for /model")
	}
	loaded := cmd()
	app.Update(loaded)

	app.mu.Lock()
	hasPicker := app.picker != nil && app.picker.kind == pickerModel
	app.mu.Unlock()
	if !hasPicker {
		t.Fatalf("expected model picker to be open")
	}

	// Move down to second model (openai/gpt-4o) and press Enter.
	app.Update(keySpecial(tea.KeyDown))
	_, selCmd := app.Update(keySpecial(tea.KeyEnter))
	_ = selCmd

	drainSendCh(app)

	select {
	case m := <-setModelCh:
		if m["provider"] != "openai" || m["modelId"] != "gpt-4o" {
			t.Fatalf("unexpected set_model payload: %+v", m)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for set_model RPC")
	}

	app.mu.Lock()
	stillOpen := app.picker != nil
	app.mu.Unlock()
	if stillOpen {
		t.Fatalf("expected model picker to close after selection")
	}
}

func TestSettingsPickerTogglesSetting(t *testing.T) {
	thinkingCh := make(chan string, 1)
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{
					"thinkingLevel": "low", "steeringMode": "one-at-a-time", "followUpMode": "one-at-a-time", "autoCompactionEnabled": true,
				},
			})
		case "get_available_thinking_levels":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_available_thinking_levels", "success": true,
				"data": map[string]any{"levels": []string{"off", "low", "high"}},
			})
		case "set_thinking_level":
			lvl, _ := msg["level"].(string)
			thinkingCh <- lvl
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "set_thinking_level", "success": true,
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("/settings")
	app.mu.Unlock()

	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	app.Update(cmd())

	app.mu.Lock()
	hasPicker := app.picker != nil && app.picker.kind == pickerSettings
	app.mu.Unlock()
	if !hasPicker {
		t.Fatalf("expected settings picker to be open")
	}

	// Filter to Thinking level ("low" -> "high").
	for _, r := range "thinking level" {
		app.Update(keyRune(r))
	}
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)

	select {
	case lvl := <-thinkingCh:
		if lvl != "high" {
			t.Fatalf("expected thinking level 'high', got %q", lvl)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for set_thinking_level")
	}

	// Esc clears the search query, then a second Esc closes the settings picker.
	app.Update(keySpecial(tea.KeyEscape))
	app.Update(keySpecial(tea.KeyEscape))
	app.mu.Lock()
	closed := app.picker == nil
	app.mu.Unlock()
	if !closed {
		t.Fatalf("expected Esc to close settings picker")
	}
}

func TestResumePickerListsAndSwitchesSession(t *testing.T) {
	wsDir := t.TempDir()
	agentDir := t.TempDir()
	sessDir, err := rpc.DefaultSessionDir(wsDir, agentDir)
	if err != nil {
		t.Fatalf("DefaultSessionDir: %v", err)
	}
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	sessFile := filepath.Join(sessDir, "2026-02-01_s1.jsonl")
	if err := os.WriteFile(sessFile, []byte(`{"type":"session","id":"s1","timestamp":"2026-02-01T12:00:00Z"}`+"\n"+`{"type":"session_info","name":"Fix bug"}`+"\n"), 0o644); err != nil {
		t.Fatalf("write session: %v", err)
	}

	switchCh := make(chan string, 1)
	app, cleanup := newTestRPCApp(t, wsDir, agentDir, func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "switch_session":
			p, _ := msg["sessionPath"].(string)
			switchCh <- p
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "switch_session", "success": true,
			})
		case "get_state":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_state", "success": true,
				"data": map[string]any{
					"sessionId":   "s1",
					"sessionName": "Fix bug",
					"model":       map[string]any{"provider": "github-copilot", "id": "claude-sonnet-4"},
				},
			})
		case "get_messages":
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "get_messages", "success": true,
				"data": map[string]any{
					"messages": []map[string]any{
						{"role": "user", "content": "please fix the resume bug"},
						{"role": "assistant", "content": []map[string]any{{"type": "text", "text": "Fixed by hydrating via get_messages."}}},
					},
				},
			})
		}
	})
	defer cleanup()

	app.mu.Lock()
	app.editor.SetText("/resume")
	app.mu.Unlock()

	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	app.Update(cmd())

	app.mu.Lock()
	hasPicker := app.picker != nil && app.picker.kind == pickerResume
	app.mu.Unlock()
	if !hasPicker {
		t.Fatalf("expected resume picker to be open")
	}

	_, resumeCmd := app.Update(keySpecial(tea.KeyEnter))
	if resumeCmd != nil {
		app.Update(resumeCmd())
	}
	drainSendCh(app)

	select {
	case gotPath := <-switchCh:
		if gotPath != sessFile {
			t.Fatalf("expected switch_session %q, got %q", sessFile, gotPath)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for switch_session")
	}

	// Verify viewport was hydrated with the resumed session messages.
	app.mu.Lock()
	lineCount := app.vp.LineCount()
	lines := app.vp.VisibleSlice(20)
	app.mu.Unlock()
	if lineCount == 0 {
		t.Fatalf("expected resumed session messages to hydrate viewport, got 0 lines")
	}
	// Compare visible text: Markdown styles each run separately, so raw rows can
	// interleave SGR codes between the words of a sentence.
	joined := stripTestANSI(strings.Join(lines, "\n"))
	if !strings.Contains(joined, "please fix the resume bug") || !strings.Contains(joined, "Fixed by hydrating") {
		t.Fatalf("expected hydrated transcript to include user & assistant messages, got:\n%s", joined)
	}
}

func TestPickerTypeToSearchAndVerticalScroll(t *testing.T) {
	models := []rpc.ModelInfo{
		{Provider: "anthropic", ID: "claude-opus-4", Name: "Claude Opus 4", ContextWindow: 200000, Reasoning: true},
		{Provider: "github-copilot", ID: "claude-sonnet-4", Name: "Claude Sonnet 4", ContextWindow: 128000, Reasoning: true},
		{Provider: "github-copilot", ID: "gpt-4.1", Name: "GPT-4.1", ContextWindow: 128000},
		{Provider: "openai", ID: "o3", Name: "OpenAI o3", ContextWindow: 200000, Reasoning: true},
	}
	items := buildModelPickerItems(models, &models[0])
	p := newPickerOverlay(pickerModel, "Select Model", items, 160, 44, true)
	if p.width <= 76 {
		t.Fatalf("expected wide picker to use screen space (>76 cols on 160-col terminal), got %d", p.width)
	}

	// Type immediately without pressing '/' first.
	for _, r := range "cop son" {
		sel, closed, _ := p.Update(keyRune(r))
		if sel != nil || closed {
			t.Fatalf("unexpected select/close while typing %q", string(r))
		}
	}
	if len(p.filtered) != 1 || p.filtered[0].id != "github-copilot/claude-sonnet-4" {
		t.Fatalf("expected 1 filtered copilot sonnet match, got %+v", p.filtered)
	}

	// Enter selects the filtered item.
	sel, closed, _ := p.Update(keySpecial(tea.KeyEnter))
	if closed || sel == nil || sel.model == nil || sel.model.ID != "claude-sonnet-4" {
		t.Fatalf("expected Enter to select claude-sonnet-4, got sel=%+v closed=%v", sel, closed)
	}

	// Esc clears query first, second Esc closes.
	_, closed, _ = p.Update(keySpecial(tea.KeyEscape))
	if closed || p.query != "" || len(p.filtered) != 4 {
		t.Fatalf("expected first Esc to clear query and restore all 4 items, got query=%q len=%d closed=%v", p.query, len(p.filtered), closed)
	}
	_, closed, _ = p.Update(keySpecial(tea.KeyEscape))
	if !closed {
		t.Fatalf("expected second Esc to close picker")
	}
}

func TestWrapNotifyLinesPreservesLongWarning(t *testing.T) {
	warn := "yolo: the profile enforces yolo's model list for github-copilot, but pi cannot refuse a model outside it there so pi --model can still run an unlisted one"
	wrapped := wrapNotifyLines(warn, 60, 4)
	if len(wrapped) < 3 {
		t.Fatalf("expected long warning to wrap across >=3 lines at 60 cols, got %d: %q", len(wrapped), wrapped)
	}
	if !strings.Contains(strings.Join(wrapped, " "), "unlisted one") {
		t.Fatalf("expected end of warning to be preserved, got: %q", wrapped)
	}
}

func TestSlashAndAtAutocomplete(t *testing.T) {
	wsDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(wsDir, "src"), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "src", "main.go"), []byte("package main\n"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	app := NewApp(AppConfig{
		Columns:      80,
		Rows:         24,
		WorkspaceDir: wsDir,
	})

	// Type "/mo" -> slash autocomplete active with /model.
	for _, r := range "/mo" {
		app.Update(keyRune(r))
	}
	app.mu.Lock()
	ac := app.autocomplete
	app.mu.Unlock()
	if !ac.Active || ac.Mode != completionSlash || len(ac.Items) == 0 || ac.Items[0].Label != "model" || ac.Items[0].InsertText != "/model" {
		t.Fatalf("expected /model slash completion, got %+v", ac)
	}

	// Tab completes "/model".
	app.Update(keySpecial(tea.KeyTab))
	app.mu.Lock()
	edText := app.editor.Text()
	acActive := app.autocomplete.Active
	app.mu.Unlock()
	if edText != "/model" || acActive {
		t.Fatalf("expected editor '/model' and closed popup, got text=%q active=%v", edText, acActive)
	}

	// Clear and test '@' file completion.
	app.mu.Lock()
	app.editor.Clear()
	app.mu.Unlock()

	for _, r := range "check @main" {
		_, cmd := app.Update(keyRune(r))
		if cmd != nil {
			switch msg := cmd().(type) {
			case tea.BatchMsg:
				for _, sub := range msg {
					if sub != nil {
						if subMsg := sub(); subMsg != nil {
							app.Update(subMsg)
						}
					}
				}
			default:
				if msg != nil {
					app.Update(msg)
				}
			}
		}
	}
	app.mu.Lock()
	ac = app.autocomplete
	app.mu.Unlock()
	if !ac.Active || ac.Mode != completionAt || len(ac.Items) == 0 || ac.Items[0].Label != "main.go" || ac.Items[0].Detail != "src/main.go" || ac.Items[0].InsertText != "@src/main.go " {
		t.Fatalf("expected @src/main.go completion, got %+v", ac)
	}

	// Tab completes "@src/main.go ".
	app.Update(keySpecial(tea.KeyTab))
	app.mu.Lock()
	edText = app.editor.Text()
	app.mu.Unlock()
	if edText != "check @src/main.go " {
		t.Fatalf("expected 'check @src/main.go ', got %q", edText)
	}
}

func TestScrollbarChromeRenderedOnlyWhenOverflowing(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 10})
	app.AppendTranscriptLines([]string{"line 1", "line 2"})

	vShort := stripTestANSI(app.View().Content)
	if strings.Contains(vShort, "┃") {
		t.Fatalf("did not expect scrollbar thumb when content fits viewport:\n%s", vShort)
	}

	var many []string
	for i := 0; i < 40; i++ {
		many = append(many, "transcript line")
	}
	app.AppendTranscriptLines(many)

	// Match Pi Core's ScrollView ("auto"): hidden at rest / follow-end so full
	// line width is preserved until the user explicitly scrolls.
	vRest := stripTestANSI(app.View().Content)
	if strings.Contains(vRest, "┃") {
		t.Fatalf("did not expect scrollbar thumb at rest before user scroll:\n%s", vRest)
	}

	// Scrolling reveals the transient scrollbar immediately.
	app.ScrollViewport(-5)
	vScrolled := stripTestANSI(app.View().Content)
	if !strings.Contains(vScrolled, "┃") {
		t.Fatalf("expected scrollbar thumb transiently after user scroll:\n%s", vScrolled)
	}

	// The auto-hide timer clears the scrollbar back to hidden.
	app.mu.Lock()
	gen := app.scrollbarHideGen
	app.mu.Unlock()
	app.Update(scrollbarHideMsg{gen: gen})
	vHidden := stripTestANSI(app.View().Content)
	if strings.Contains(vHidden, "┃") {
		t.Fatalf("expected scrollbar thumb to auto-hide after scrollbarHideMsg:\n%s", vHidden)
	}
}

func TestCopyOnSelectEmitsOSC52ClipboardCmd(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.AppendTranscriptLines([]string{
		"\x1b[1mhello world\x1b[0m",
		"second line",
	})

	// Click at (0, 0), drag to (4, 0) -> "hello".
	app.Update(tea.MouseClickMsg{X: 0, Y: 0, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 4, Y: 0, Button: tea.MouseLeft})
	_, cmd := app.Update(tea.MouseReleaseMsg{X: 4, Y: 0, Button: tea.MouseLeft})
	if cmd == nil {
		t.Fatalf("expected SetClipboard cmd on mouse drag release")
	}
	msg := cmd()
	got := extractSelectedText(app.vp.Lines(), textPos{Line: 0, Col: 0}, textPos{Line: 0, Col: 4})
	if got != "hello" {
		t.Fatalf("expected extracted text 'hello', got %q (cmd msg=%T)", got, msg)
	}
}

func TestBackgroundColorMsgAdaptsPalette(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	if !app.palette.IsDark {
		t.Fatalf("expected default palette to be dark")
	}

	app.Update(tea.BackgroundColorMsg{Color: color.RGBA{R: 255, G: 255, B: 255, A: 255}})
	app.mu.Lock()
	isDarkAfterLight := app.palette.IsDark
	app.mu.Unlock()
	if isDarkAfterLight {
		t.Fatalf("expected light BackgroundColorMsg to switch palette.IsDark to false")
	}

	app.Update(tea.BackgroundColorMsg{Color: color.RGBA{R: 0, G: 0, B: 0, A: 255}})
	app.mu.Lock()
	isDarkAfterBlack := app.palette.IsDark
	app.mu.Unlock()
	if !isDarkAfterBlack {
		t.Fatalf("expected dark BackgroundColorMsg to switch palette.IsDark to true")
	}
}

func TestWorkingRowHiddenWhenIdle(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.mu.Lock()
	app.workingVisible = true
	app.workingMessage = "Working..."
	app.isStreaming = false
	app.mu.Unlock()

	idleView := app.View().Content
	if strings.Contains(idleView, "Working...") {
		t.Fatalf("expected Working... to stay hidden when idle, got:\n%s", idleView)
	}

	app.mu.Lock()
	app.isStreaming = true
	app.mu.Unlock()
	busyView := app.View().Content
	if !strings.Contains(busyView, "Working...") {
		t.Fatalf("expected Working... to show while streaming, got:\n%s", busyView)
	}

	app.Update(rpcEventMsg{ev: rpc.Event{Type: "agent_end"}})
	afterEndView := app.View().Content
	if strings.Contains(afterEndView, "Working...") {
		t.Fatalf("expected Working... to disappear after agent_end, got:\n%s", afterEndView)
	}
}

func TestScreenWideSelectionAndAltMMouseToggle(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.mu.Lock()
	app.footerLines = []string{"status-footer-copy-me"}
	app.mu.Unlock()

	v := app.View()
	if v.MouseMode != tea.MouseModeAllMotion {
		t.Fatalf("expected default MouseModeAllMotion, got %v", v.MouseMode)
	}

	// Drag across the footer row (last line of the rendered frame).
	app.mu.Lock()
	footerY := len(app.lastFrameLines) - 1
	app.mu.Unlock()
	app.Update(tea.MouseClickMsg{X: 0, Y: footerY, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 12, Y: footerY, Button: tea.MouseLeft})
	_, cmd := app.Update(tea.MouseReleaseMsg{X: 12, Y: footerY, Button: tea.MouseLeft})
	if cmd == nil {
		t.Fatalf("expected SetClipboard cmd when dragging across footer text")
	}
	app.mu.Lock()
	notice := app.notifyText
	flashCount := len(app.flashes)
	var flashID int
	if flashCount > 0 {
		flashID = app.flashes[0].id
	}
	app.mu.Unlock()
	if notice != "" {
		t.Fatalf("expected auto-copy not to pollute notifyText, got %q", notice)
	}
	if flashCount != 1 {
		t.Fatalf("expected 1 active copy flash, got %d", flashCount)
	}
	row0 := strings.Split(app.View().Content, "\n")[0]
	if !strings.Contains(row0, "\x1b[7m Copied! \x1b[27m") || !strings.HasSuffix(ansi.Strip(row0), " Copied! ") {
		t.Fatalf("expected top-right reverse-video Copied! flash on row 0, got %q", row0)
	}
	app.Update(flashExpireMsg{id: flashID})
	row0After := strings.Split(app.View().Content, "\n")[0]
	if strings.Contains(row0After, "Copied!") {
		t.Fatalf("expected Copied! flash to disappear after flashExpireMsg, got %q", row0After)
	}

	// Alt+M toggles native terminal selection (MouseModeNone) and back.
	app.Update(tea.KeyPressMsg{Code: 'm', Mod: tea.ModAlt})
	if got := app.View().MouseMode; got != tea.MouseModeNone {
		t.Fatalf("expected MouseModeNone after Alt+M, got %v", got)
	}
	app.Update(tea.KeyPressMsg{Code: 'm', Mod: tea.ModAlt})
	if got := app.View().MouseMode; got != tea.MouseModeAllMotion {
		t.Fatalf("expected MouseModeAllMotion after second Alt+M, got %v", got)
	}
}
