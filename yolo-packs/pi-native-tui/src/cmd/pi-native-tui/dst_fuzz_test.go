package main

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/semantic"
)

// FuzzFullSurface runs coverage-guided Go fuzzing over the ENTIRE user-facing
// surface of pi-native-tui using the exact same unified dstAction vocabulary,
// byte-stream decoder, RPC backend, and every-step invariant suite as
// TestDSTSimulation (see dst_surface_test.go).
func FuzzFullSurface(f *testing.F) {
	// Seed 1: Slash pickers (inline & modal) + filtering + Esc unwind.
	f.Add(append([]byte{100, 30, 0}, encodeDSTSteps([]dstStep{
		{dstActSlashModel, 0, 0, 0},
		{dstActPickerFilterType, 1, 0, 0},
		{dstActKeyDown, 0, 0, 0},
		{dstActKeyEsc, 0, 0, 0},
		{dstActTogglePickerStyle, 0, 0, 0},
		{dstActSlashSettings, 0, 0, 0},
		{dstActKeyEnter, 0, 0, 0},
		{dstActSlashTree, 0, 0, 0},
		{dstActPickerHotkeys, 0, 0, 0},
		{dstActCleanEscUnwind, 0, 0, 0},
	})...))
	// Seed 2: Extension dialogs (select, confirm, input, editor) + paste + countdown + concurrent queue.
	f.Add(append([]byte{80, 24, 2}, encodeDSTSteps([]dstStep{
		{dstActDialogSelect, 0, 0, 0},
		{dstActDialogDigitOrConfirmKey, 1, 0, 0},
		{dstActDialogEditor, 0, 0, 0},
		{dstActPasteMultiline, 1, 2, 0},
		{dstActDialogQueueConcurrent, 0, 0, 0},
		{dstActDialogCountdownTick, 0, 0, 0},
		{dstActCleanEscUnwind, 0, 0, 0},
	})...))
	// Seed 3: Streaming turn + tools + bash + search + mouse + resizes.
	f.Add(append([]byte{120, 36, 1}, encodeDSTSteps([]dstStep{
		{dstActAgentStart, 0, 0, 0},
		{dstActToolStart, 3, 1, 0},
		{dstActKeyBackgroundBash, 0, 0, 0},
		{dstActToolUpdateEnd, 0, 1, 0},
		{dstActSubmitPrompt, 2, 0, 0},
		{dstActBashExec, 0, 0, 0},
		{dstActBashDone, 0, 0, 0},
		{dstActMouseTargetItem, 0, 0, 0},
		{dstActKeyTranscriptSearch, 0, 0, 0},
		{dstActKeyTranscriptSearch, 1, 0, 0},
		{dstActKeyTranscriptSearch, 5, 0, 0},
		{dstActResize, 40, 20, 0},
		{dstActAgentEnd, 2, 0, 0},
	})...))
	// Seed 4: Semantic overlays (all kinds) + raw overlay + autocomplete.
	f.Add(append([]byte{90, 28, 4}, encodeDSTSteps([]dstStep{
		{dstActAutocompleteSlash, 0, 0, 0},
		{dstActKeyTab, 0, 0, 0},
		{dstActAutocompleteAt, 0, 0, 0},
		{dstActKeyEsc, 0, 0, 0},
		{dstActSemanticOverlay, 0, 0, 0},
		{dstActSemanticOverlay, 2, 0, 0},
		{dstActSemanticOverlay, 1, 6, 0},
		{dstActRawOverlay, 0, 0, 0},
		{dstActCleanEscUnwind, 0, 0, 0},
	})...))
	f.Add([]byte{})

	withDSTStubEditor(f)
	f.Fuzz(func(t *testing.T, data []byte) {
		runDSTByteStream(t, 0, true, data, 48)
	})
}

// FuzzAppInteractionAndRPC drives arbitrary sequences of RPC events, keyboard
// inputs, mouse events, resizes, and semantic surface mutations into App and
// asserts panic freedom plus viewport/layout bounds.
func FuzzAppInteractionAndRPC(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19})
	f.Add([]byte{1, 4, 5, 6, 2, 9, 10, 11, 12, 3, 8, 7})
	f.Add([]byte{12, 40, 12, 1, 2, 3, 13, 200, 50, 7, 8, 9, 14, 15, 18, 19})
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, data []byte) {
		app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: t.TempDir()})
		app.Update(tea.WindowSizeMsg{Width: 100, Height: 30})

		for i := 0; i < len(data) && i < 64; i++ {
			b := data[i]
			switch b % 20 {
			case 0:
				app.Update(dstEvent("agent_start", map[string]any{"type": "agent_start"}))
			case 1:
				app.Update(dstEvent("turn_start", map[string]any{"type": "turn_start"}))
			case 2:
				app.Update(dstEvent("message_update", map[string]any{
					"type":                  "message_update",
					"assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "chunk **md** 日本語\n"},
				}))
			case 3:
				app.Update(dstEvent("message_update", map[string]any{
					"type":                  "message_update",
					"assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": "reasoning"},
				}))
			case 4:
				app.Update(dstEvent("tool_execution_start", map[string]any{
					"type": "tool_execution_start", "toolCallId": "fz-1", "toolName": "read",
					"args": map[string]any{"path": "a.go"},
				}))
			case 5:
				app.Update(dstEvent("tool_execution_end", map[string]any{
					"type": "tool_execution_end", "toolCallId": "fz-1", "toolName": "read", "durationMs": 5,
				}))
			case 6:
				app.Update(dstEvent("agent_end", map[string]any{"type": "agent_end"}))
			case 7:
				app.handleSessionHydrated(sessionHydratedMsg{
					state:    rpc.SessionState{SessionID: "fz-sess", IsStreaming: b&16 != 0},
					messages: []rpc.TranscriptMessage{{Role: "user", Text: "fuzz"}},
					reset:    b&32 != 0,
				})
			case 8:
				app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
			case 9:
				app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
			case 10:
				app.Update(tea.MouseWheelMsg{X: int(b % 40), Y: int(b % 12), Button: tea.MouseWheelUp})
			case 11:
				app.Update(tea.MouseWheelMsg{X: int(b % 40), Y: int(b % 12), Button: tea.MouseWheelDown})
			case 12:
				cols := 40 + int(b)*3%201
				rows := 12 + int(b)%49
				app.Update(tea.WindowSizeMsg{Width: cols, Height: rows})
			case 13:
				app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
			case 14:
				app.Update(tea.KeyPressMsg{Code: tea.KeyEnd, Mod: tea.ModCtrl})
			case 15:
				app.Update(activityTickMsg{})
			case 16:
				app.Update(tea.PasteMsg{Content: "fuzz-lf-1\nfuzz-lf-2\nfuzz-lf-3"})
				if h := app.editor.Height(); h <= 1 {
					t.Fatalf("LF multi-line paste left editor.Height()=%d <= 1", h)
				}
			case 17:
				app.Update(tea.PasteMsg{Content: "fuzz-crlf-1\r\nfuzz-crlf-2\r\nfuzz-crlf-3"})
				if h := app.editor.Height(); h <= 1 {
					t.Fatalf("CRLF multi-line paste left editor.Height()=%d <= 1", h)
				}
			case 18:
				app.Update(tea.PasteMsg{Content: "fuzz-cr-1\rfuzz-cr-2\rfuzz-cr-3\rfuzz-cr-4\rfuzz-cr-5\rfuzz-cr-6"})
				if h := app.editor.Height(); h <= 1 {
					t.Fatalf("CR multi-line paste left editor.Height()=%d <= 1", h)
				}
			case 19:
				app.Update(tea.PasteMsg{Content: strings.Repeat("wordwrap ", 35)})
				if h := app.editor.Height(); h <= 1 {
					t.Fatalf("long paragraph paste left editor.Height()=%d <= 1", h)
				}
			}
		}

		v := app.View().Content
		lines := strings.Split(v, "\n")
		app.mu.Lock()
		cols, rows := app.cols, app.rows
		top, count, vh := app.vp.ScrollTop, app.vp.LineCount(), app.vp.ViewportHeight
		app.mu.Unlock()

		maxTop := 0
		if vh > 0 && count > vh {
			maxTop = count - vh
		}
		if top < 0 || top > maxTop {
			t.Fatalf("ScrollTop=%d out of [0,%d]", top, maxTop)
		}
		if len(lines) != rows {
			t.Fatalf("height=%d != rows=%d", len(lines), rows)
		}
		for idx, line := range lines {
			if w := ansi.StringWidth(line); w > cols {
				t.Fatalf("line %d width=%d > cols=%d", idx, w, cols)
			}
		}
	})
}

// FuzzMarkdownRender fuzzes markdown.Render and markdown.RenderToolCardThemed
// across arbitrary UTF-8/ANSI/CJK/markdown inputs and terminal widths.
func FuzzMarkdownRender(f *testing.F) {
	f.Add("# Heading\n\n**bold** and `inline`\n```go\nfmt.Println(\"hi\")\n```\n", 80, false, false)
	f.Add("| a | b |\n|---|---|\n| 1 | 日本語テスト |\n", 40, true, true)
	f.Add("\x1b[31mred\x1b[0m\x00\u202eoverride\r\n> quote\n- item", 20, true, false)
	f.Add("", 1, false, false)
	f.Add(strings.Repeat("x", 500), 12, false, true)

	f.Fuzz(func(t *testing.T, input string, width int, streaming bool, light bool) {
		if len(input) > 8192 {
			input = input[:8192]
		}
		if width < 1 {
			width = 1
		}
		if width > 240 {
			width = 240
		}
		_ = markdown.Render(input, markdown.Options{
			Width:     width,
			PaddingX:  1,
			Streaming: streaming,
			Light:     light,
		})
		card := markdown.ToolCard{
			Name:     "bash",
			Summary:  input,
			Output:   input,
			Status:   "ok",
			Expanded: streaming,
			Running:  light,
		}
		_ = markdown.RenderToolCardThemed(card, width, light, markdown.Tones{})
	})
}

// FuzzSemanticSurface fuzzes semantic.Render with arbitrary JSON SemanticNode
// payloads across narrow and wide widths, asserting panic freedom and width bounds.
func FuzzSemanticSurface(f *testing.F) {
	f.Add(`{"kind":"metricsBar","items":[{"id":"w","value":"Working · 5s","tone":"dim"}]}`, 80, true)
	f.Add(`{"kind":"list","title":"Tasks","items":[{"id":"1","label":"one","detail":"desc","status":"running"}]}`, 40, false)
	f.Add(`{"kind":"text","title":"Notice","body":"line1\nline2\n日本語"}`, 24, true)
	f.Add(`{"kind":"panel","title":"P","children":[{"kind":"text","title":"child"}]}`, 120, true)
	f.Add(`{"kind":"table","columns":[{"id":"a","label":"Col"}],"rows":[["val"]]}`, 60, false)
	f.Add(`{"kind":"unknown","title":"fallback"}`, 10, true)

	f.Fuzz(func(t *testing.T, rawJSON string, width int, isDark bool) {
		if len(rawJSON) > 8192 {
			return
		}
		var node rpc.SemanticNode
		if err := json.Unmarshal([]byte(rawJSON), &node); err != nil {
			return
		}
		if width < 1 {
			width = 1
		}
		if width > 240 {
			width = 240
		}
		rendered := semantic.Render(&node, semantic.Options{
			Width:  width,
			IsDark: isDark,
		})
		for idx, line := range rendered.Lines {
			if w := ansi.StringWidth(line); w > width {
				t.Fatalf("semantic line %d width=%d > width=%d: %q", idx, w, width, ansi.Strip(line))
			}
		}
	})
}
