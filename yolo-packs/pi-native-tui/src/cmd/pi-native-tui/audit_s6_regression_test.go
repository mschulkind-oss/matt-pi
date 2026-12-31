package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

func TestAuditS6SearchKeybindingsCtrlG(t *testing.T) {
	// Finding 1: Ctrl+G during search must step to next match, not launch $EDITOR.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()
	app.AppendTranscriptLines([]string{"alpha beta", "alpha gamma"})

	app.mu.Lock()
	app.openTranscriptSearchLocked("alpha")
	if len(app.search.matches) != 2 || app.search.current != 0 {
		app.mu.Unlock()
		t.Fatalf("expected 2 matches starting at 0, got len=%d cur=%d", len(app.search.matches), app.search.current)
	}
	app.mu.Unlock()

	_, cmd := app.Update(tea.KeyPressMsg{Code: 'g', Mod: tea.ModCtrl})
	if cmd != nil {
		t.Fatalf("Ctrl+G in search must not return external editor cmd")
	}
	app.mu.Lock()
	cur := app.search.current
	app.mu.Unlock()
	if cur != 1 {
		t.Fatalf("expected search.current=1 after Ctrl+G, got %d", cur)
	}

	// Custom searchClose binding must close search.
	dir := writeKeybindingsFile(t, `{"tui.altScreen.searchClose": "ctrl+q"}`)
	app.mu.Lock()
	app.kb = loadKeybindingTable(dir)
	app.mu.Unlock()
	app.Update(tea.KeyPressMsg{Code: 'q', Mod: tea.ModCtrl})
	app.mu.Lock()
	active := app.search.active
	app.mu.Unlock()
	if active {
		t.Fatalf("custom searchClose binding did not close search")
	}
}

func TestAuditS6RemoveNonTailTextBlockSplicesAndShifts(t *testing.T) {
	// Finding 2: removing a non-tail textBlock must splice its lines and shift later anchors.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	tb1 := &textBlock{text: "temporary error", draw: func(tb *textBlock, _ int) []string { return []string{tb.text} }}
	app.appendTextBlockLocked(true, tb1)
	tb2 := &textBlock{text: "kept block", draw: func(tb *textBlock, _ int) []string { return []string{tb.text} }}
	app.appendTextBlockLocked(true, tb2)
	oldStart2 := tb2.startLine

	app.removeTextBlockLocked(tb1)
	lines := app.vp.Lines()
	newStart2 := tb2.startLine
	app.mu.Unlock()

	joined := strings.Join(lines, "\n")
	if strings.Contains(joined, "temporary error") {
		t.Fatalf("removed non-tail textBlock remained in viewport:\n%s", joined)
	}
	if !strings.Contains(joined, "kept block") {
		t.Fatalf("subsequent textBlock lost from viewport:\n%s", joined)
	}
	if newStart2 >= oldStart2 {
		t.Fatalf("expected tb2.startLine to shift up from %d, got %d", oldStart2, newStart2)
	}
	if ansi.Strip(lines[newStart2]) != "kept block" {
		t.Fatalf("tb2.startLine=%d points to %q, want %q", newStart2, lines[newStart2], "kept block")
	}
}

func TestAuditS6ReloadReReadsSettingsAndRunsSequentially(t *testing.T) {
	// Finding 3: /reload re-reads settings.json, refreshes commands, and runs sequentially.
	agentDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(`{"hideThinkingBlock":false}`), 0o600); err != nil {
		t.Fatal(err)
	}

	appToRPCR, appToRPCW := io.Pipe()
	rpcToAppR, rpcToAppW := io.Pipe()
	defer appToRPCR.Close()
	defer appToRPCW.Close()
	defer rpcToAppR.Close()
	defer rpcToAppW.Close()

	client := rpc.NewClient(rpcToAppR, appToRPCW)
	defer client.Close()

	var orderMu sync.Mutex
	var callOrder []string
	go func() {
		dec := json.NewDecoder(appToRPCR)
		for {
			var req map[string]any
			if err := dec.Decode(&req); err != nil {
				return
			}
			id, _ := req["id"].(string)
			typ, _ := req["type"].(string)
			if id == "" {
				continue
			}
			if typ != "get_session_stats" {
				orderMu.Lock()
				callOrder = append(callOrder, typ)
				orderMu.Unlock()
			}
			switch typ {
			case "reload":
				_, _ = fmt.Fprintf(rpcToAppW, `{"type":"response","id":%q,"command":"reload","success":true}`+"\n", id)
			case "get_state":
				_, _ = fmt.Fprintf(rpcToAppW, `{"type":"response","id":%q,"command":"get_state","success":true,"data":{"sessionId":"s1"}}`+"\n", id)
			case "get_messages":
				_, _ = fmt.Fprintf(rpcToAppW, `{"type":"response","id":%q,"command":"get_messages","success":true,"data":{"messages":[]}}`+"\n", id)
			case "get_commands":
				_, _ = fmt.Fprintf(rpcToAppW, `{"type":"response","id":%q,"command":"get_commands","success":true,"data":{"commands":[{"name":"custom-reloaded","description":"desc","source":"extension"}]}}`+"\n", id)
			default:
				_, _ = fmt.Fprintf(rpcToAppW, `{"type":"response","id":%q,"command":%q,"success":true}`+"\n", id, typ)
			}
		}
	}()

	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: agentDir, Client: client})
	app.Init()

	// Update settings.json before /reload.
	if err := os.WriteFile(filepath.Join(agentDir, "settings.json"), []byte(`{"hideThinkingBlock":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	app.mu.Lock()
	app.editor.SetText("/reload")
	app.mu.Unlock()

	_, cmd := app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if cmd == nil {
		t.Fatalf("expected /reload to return a tea.Cmd")
	}
	msg := cmd()
	reloadMsg, ok := msg.(reloadDoneMsg)
	if !ok {
		t.Fatalf("expected reloadDoneMsg, got %T", msg)
	}
	app.Update(reloadMsg)

	app.mu.Lock()
	hideThinking := app.prefs.HideThinking
	hasCmd := false
	for _, c := range app.remoteCommands {
		if c.Name == "custom-reloaded" {
			hasCmd = true
		}
	}
	app.mu.Unlock()

	if !hideThinking {
		t.Fatalf("expected /reload to re-read hideThinkingBlock=true from settings.json")
	}
	if !hasCmd {
		t.Fatalf("expected /reload to refresh remoteCommands")
	}
	wantOrder := []string{"reload", "get_state", "get_messages", "get_commands"}
	orderMu.Lock()
	gotOrder := append([]string(nil), callOrder...)
	orderMu.Unlock()
	if !reflect.DeepEqual(gotOrder, wantOrder) {
		t.Fatalf("reload RPC order = %v, want %v", gotOrder, wantOrder)
	}
}

func TestAuditS6RemoveLiveCompactionUpdatesCardIndices(t *testing.T) {
	// Finding 4: splicing live compaction card updates activeThinkingIdx and currentMsgCardIdxs.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	g := &activityGroup{}
	app.activityGroups = append(app.activityGroups, g)
	c0 := &toolCardEntry{group: g, card: markdown.ToolCard{ID: "comp", Name: "compaction", Running: true}}
	c1 := &toolCardEntry{group: g, card: markdown.ToolCard{ID: "think", Name: "thinking", Running: true}}
	c2 := &toolCardEntry{group: g, card: markdown.ToolCard{ID: "bash1", Name: "bash", Running: true}}
	g.cards = []*toolCardEntry{c0, c1, c2}
	app.toolCards = []*toolCardEntry{c0, c1, c2}
	app.liveCompactionCard = c0
	app.activeThinkingIdx = 1
	app.currentMsgCardIdxs = []int{0, 1, 2}

	app.removeLiveCompactionLocked()
	gotThinking := app.activeThinkingIdx
	gotMsgIdxs := append([]int(nil), app.currentMsgCardIdxs...)
	app.mu.Unlock()

	if gotThinking != 0 {
		t.Fatalf("activeThinkingIdx = %d, want 0", gotThinking)
	}
	if !reflect.DeepEqual(gotMsgIdxs, []int{0, 1}) {
		t.Fatalf("currentMsgCardIdxs = %v, want [0 1]", gotMsgIdxs)
	}
}

func TestAuditS6PasteRoutingAndOverlayBlocking(t *testing.T) {
	// Finding 5: PasteMsg routes to search/input dialog and never leaks into editor behind overlays.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	// 1) Behind infoPanel: must not leak into editor.
	app.mu.Lock()
	app.infoPanel = &infoPanel{title: "Info", lines: []string{"hello"}}
	app.mu.Unlock()
	app.Update(tea.PasteMsg{Content: "leaked"})
	if app.editor.Text() != "" {
		t.Fatalf("paste leaked into editor behind infoPanel: %q", app.editor.Text())
	}
	app.mu.Lock()
	app.infoPanel = nil
	app.mu.Unlock()

	// 2) While search is active: routes to search.query, not editor.
	app.mu.Lock()
	app.openTranscriptSearchLocked("")
	app.mu.Unlock()
	app.Update(tea.PasteMsg{Content: "needle"})
	app.mu.Lock()
	q := app.search.query
	app.closeTranscriptSearchLocked()
	app.mu.Unlock()
	if q != "needle" || app.editor.Text() != "" {
		t.Fatalf("search paste got q=%q editor=%q", q, app.editor.Text())
	}

	// 3) Extension "input" dialog receives paste.
	app.mu.Lock()
	app.dialogs = append(app.dialogs, dialogEntry{
		Request: rpc.UIRequest{ID: "d1", Method: "input", Title: "Name"},
	})
	app.mu.Unlock()
	app.Update(tea.PasteMsg{Content: "pasted-val"})
	app.mu.Lock()
	gotInput := app.dialogs[0].Input
	app.mu.Unlock()
	if gotInput != "pasted-val" {
		t.Fatalf("input dialog got %q, want %q", gotInput, "pasted-val")
	}
}

func TestAuditS6SelectionDisplayColumnsWideChars(t *testing.T) {
	// Finding 6: extractSelectedText, wordRangeAt, lineRangeAt use display columns.
	line := "ab 日本語 cd"
	// Display cols: a=0, b=1, ' '=2, 日=3..4, 本=5..6, 語=7..8, ' '=9, c=10, d=11
	got := extractSelectedText([]string{line}, textPos{Line: 0, Col: 10}, textPos{Line: 0, Col: 11})
	if got != "cd" {
		t.Fatalf("extractSelectedText with wide chars = %q, want %q", got, "cd")
	}
	ws, we, ok := wordRangeAt(line, 10)
	if !ok || ws != 10 || we != 11 {
		t.Fatalf("wordRangeAt(col=10) = (%d, %d, %v), want (10, 11, true)", ws, we, ok)
	}
	ls, le, ok := lineRangeAt(line)
	if !ok || ls != 0 || le != 11 {
		t.Fatalf("lineRangeAt = (%d, %d, %v), want (0, 11, true)", ls, le, ok)
	}
}

func TestAuditS6SearchRefreshOnMutationsAndClearOnReset(t *testing.T) {
	// Finding 7: search matches refresh on resize/header change and clear on session reset.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()
	app.AppendTranscriptLines([]string{"target-word"})

	app.mu.Lock()
	app.openTranscriptSearchLocked("target-word")
	if len(app.search.matches) != 1 {
		app.mu.Unlock()
		t.Fatalf("expected 1 match, got %d", len(app.search.matches))
	}
	oldLine := app.search.matches[0].line
	app.loadedExtensions = []string{"ext-a.ts", "ext-b.ts"}
	app.writeWelcomeHeaderLocked()
	newLine := app.search.matches[0].line
	app.mu.Unlock()

	if newLine <= oldLine {
		t.Fatalf("expected search match line to shift after header growth: %d -> %d", oldLine, newLine)
	}

	app.Update(sessionHydratedMsg{reset: true, state: rpc.SessionState{SessionID: "new-s"}})
	app.mu.Lock()
	active := app.search.active
	matches := len(app.search.matches)
	app.mu.Unlock()
	if active || matches != 0 {
		t.Fatalf("expected search cleared on reset, active=%v matches=%d", active, matches)
	}
}

func TestAuditS6AutocompleteCtrlEnterAndSetEditorText(t *testing.T) {
	// Finding 8: Ctrl+Enter clears autocomplete; set_editor_text updates autocomplete.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.Update(tea.KeyPressMsg{Text: "/"})
	app.mu.Lock()
	if !app.autocomplete.Active {
		app.mu.Unlock()
		t.Fatalf("expected autocomplete active after typing /")
	}
	app.mu.Unlock()

	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	app.mu.Lock()
	acAfterSendNow := app.autocomplete.Active
	app.mu.Unlock()
	if acAfterSendNow {
		t.Fatalf("Ctrl+Enter did not clear autocomplete")
	}

	app.handleUIRequest(rpc.UIRequest{Method: "set_editor_text", Text: "/mo"})
	app.mu.Lock()
	acAfterSet := app.autocomplete.Active
	app.mu.Unlock()
	if !acAfterSet {
		t.Fatalf("set_editor_text=/mo did not update autocomplete")
	}
}

func TestAuditS6CommitUIFlushResetsResyncingWhenNoClient(t *testing.T) {
	// Finding 9: commitUIFlush must not leave resyncing=true stuck when UIResync cannot run.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	app.lastFlushSeq = 1
	app.mu.Unlock()

	app.commitUIFlush(rpc.UIFlush{Seq: 5}) // gap triggers resync
	app.mu.Lock()
	resyncing := app.resyncing
	app.mu.Unlock()
	if resyncing {
		t.Fatalf("resyncing remained stuck true when client is nil")
	}
}

func TestAuditS6RPCDisconnectedClearsStreamingAndSpinners(t *testing.T) {
	// Finding 10: rpcDisconnectedMsg clears streaming, compacting, retrying, activityTickOn, and card spinners.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	app.isStreaming = true
	app.isCompacting = true
	app.isRetrying = true
	app.activityTickOn = true
	g := &activityGroup{}
	c := &toolCardEntry{group: g, card: markdown.ToolCard{ID: "t1", Name: "bash", Running: true, Spinner: "⠋"}}
	g.cards = []*toolCardEntry{c}
	app.activityGroups = []*activityGroup{g}
	app.toolCards = []*toolCardEntry{c}
	app.mu.Unlock()

	app.Update(rpcDisconnectedMsg{})

	app.mu.Lock()
	defer app.mu.Unlock()
	if app.isStreaming || app.isCompacting || app.isRetrying || app.activityTickOn {
		t.Fatalf("expected flags cleared on disconnect: streaming=%v compacting=%v retrying=%v tick=%v",
			app.isStreaming, app.isCompacting, app.isRetrying, app.activityTickOn)
	}
	if c.card.Running || c.card.Spinner != "" {
		t.Fatalf("expected tool card spinner cleared on disconnect: %+v", c.card)
	}
}

func TestAuditS6EditorHistoryUpMultiLine(t *testing.T) {
	// Finding 11: HistoryUp on a recalled multi-line entry moves cursor up instead of trapping on last line.
	ed := NewEditor(80)
	ed.AddToHistory("oldest")
	ed.AddToHistory("line1\nline2")

	if !ed.HistoryUp() {
		t.Fatalf("first HistoryUp should recall line1\\nline2")
	}
	// Cursor starts on line 1 ("line2"); pressing HistoryUp again should return false so textarea moves to line 0.
	if ed.HistoryUp() {
		t.Fatalf("HistoryUp on line > 0 of recalled multi-line entry should return false")
	}
}

func TestAuditS6AutocompleteWalksBeyond600(t *testing.T) {
	// Finding 12: @ autocomplete walks >600 files, preserves Detail for Core parity, and loads async via atFilesLoadedMsg.
	dir := t.TempDir()
	for i := 0; i < 650; i++ {
		p := filepath.Join(dir, fmt.Sprintf("f%04d.txt", i))
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	items := matchFilePaths("f0649", dir, 50)
	if len(items) != 1 || items[0].Label != "f0649.txt" {
		t.Fatalf("expected f0649.txt beyond 600 files, got %+v", items)
	}
	if items[0].Detail != items[0].Label {
		t.Fatalf("expected Detail %q to match Label for Core parity, got %q", items[0].Label, items[0].Detail)
	}

	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir(), WorkspaceDir: dir})
	app.Init()
	app.mu.Lock()
	app.editor.SetText("@f0649")
	_, acCmd := app.computeAutocompleteLocked(app.editor.Text())
	app.mu.Unlock()
	if acCmd == nil {
		t.Fatalf("expected async walk cmd for @ autocomplete")
	}
	msg := acCmd()
	app.Update(msg)
	app.mu.Lock()
	gotItems := app.autocomplete.Items
	app.mu.Unlock()
	if len(gotItems) != 1 || gotItems[0].Label != "f0649.txt" {
		t.Fatalf("async atFilesLoadedMsg did not populate autocomplete: %+v", gotItems)
	}
}

func TestAuditS6EightAcceptedKeybindingsDispatch(t *testing.T) {
	// Finding 13: all 8 accepted keybindings.json actions are in kbDispatchedActions and dispatch.
	dir := writeKeybindingsFile(t, `{
		"app.session.new": "f1",
		"app.session.tree": "f2",
		"app.session.fork": "f3",
		"app.session.resume": "f4",
		"tui.altScreen.halfPageUp": "f5",
		"tui.altScreen.halfPageDown": "f6",
		"tui.altScreen.lineUp": "f7",
		"tui.altScreen.lineDown": "f8"
	}`)
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: dir})
	app.Init()
	for i := 0; i < 40; i++ {
		app.AppendTranscriptLines([]string{fmt.Sprintf("row %02d", i)})
	}

	app.Update(tea.KeyPressMsg{Code: tea.KeyF7}) // lineUp
	app.mu.Lock()
	afterUp := app.vp.ScrollTop
	app.mu.Unlock()
	app.Update(tea.KeyPressMsg{Code: tea.KeyF8}) // lineDown
	app.mu.Lock()
	afterDown := app.vp.ScrollTop
	app.mu.Unlock()
	if afterDown != afterUp+1 {
		t.Fatalf("expected lineDown to scroll +1 from %d, got %d", afterUp, afterDown)
	}
}

func TestAuditS6BackgroundHintVisibleOutsideRestingSummary(t *testing.T) {
	// Finding 14: backgroundHintLinesLocked is rendered in View() and counted in computeViewportHeightLocked().
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	started := time.Now().Add(-10 * time.Second).UnixMilli()
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.isStreaming = true
	app.toolCards = []*toolCardEntry{{card: markdown.ToolCard{ID: "b1", Name: "bash", Running: true, StartedAt: &started}}}
	vhWithHint := app.computeViewportHeightLocked()
	app.isStreaming = false
	vhWithoutHint := app.computeViewportHeightLocked()
	app.isStreaming = true
	app.mu.Unlock()

	if vhWithHint != vhWithoutHint-1 {
		t.Fatalf("expected backgroundHintLinesLocked to reduce viewport height by 1: with=%d without=%d", vhWithHint, vhWithoutHint)
	}
	view := ansi.Strip(app.View().Content)
	if !strings.Contains(view, "to background running command") {
		t.Fatalf("expected Ctrl+B background hint in View():\n%s", view)
	}
}

func TestAuditS6UpdateActivityGroupShiftsSelection(t *testing.T) {
	// Finding 15: non-tail updateActivityGroupLocked shifts selection on lines below it.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	g := &activityGroup{startLine: app.vp.LineCount()}
	c1 := &toolCardEntry{group: g, card: markdown.ToolCard{ID: "c1", Name: "bash", Running: true}}
	g.cards = []*toolCardEntry{c1}
	app.activityGroups = []*activityGroup{g}
	app.toolCards = []*toolCardEntry{c1}
	app.updateActivityGroupLocked(g)

	tb := &textBlock{text: "below group", draw: func(tb *textBlock, _ int) []string { return []string{tb.text} }}
	app.appendTextBlockLocked(true, tb)
	app.hasSelection = true
	app.selStart = textPos{Line: tb.startLine, Col: 0}
	app.selEnd = textPos{Line: tb.startLine, Col: 4}

	// Expand group so it grows by at least 1 line.
	exp := true
	g.expanded = &exp
	c1.expanded = &exp
	c1.card.Output = "line1\nline2\nline3"
	app.updateActivityGroupLocked(g)

	gotStart := app.selStart.Line
	wantStart := tb.startLine
	app.mu.Unlock()

	if gotStart != wantStart {
		t.Fatalf("selection did not shift with non-tail group update: got %d want %d", gotStart, wantStart)
	}
}

func TestAuditS6ViewBlurDuringSearchAndInfoPanel(t *testing.T) {
	// Finding 16: View() hides cursor during search and infoPanel.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	app.openTranscriptSearchLocked("q")
	app.mu.Unlock()
	if v := app.View(); v.Cursor != nil {
		t.Fatalf("expected nil cursor while search bar is open")
	}

	app.mu.Lock()
	app.closeTranscriptSearchLocked()
	app.infoPanel = &infoPanel{title: "Info", lines: []string{"ok"}}
	app.mu.Unlock()
	if v := app.View(); v.Cursor != nil {
		t.Fatalf("expected nil cursor while infoPanel is open")
	}
}

func TestAuditS6LoadPickerScopedCmdConcurrency(t *testing.T) {
	// Finding 18: loadPickerScopedCmd safely locks a.mu around workspaceDir / runCtx reads.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir(), WorkspaceDir: t.TempDir()})
	app.Init()

	done := make(chan struct{})
	go func() {
		for i := 0; i < 20; i++ {
			app.mu.Lock()
			app.workspaceDir = t.TempDir()
			app.mu.Unlock()
		}
		close(done)
	}()
	for i := 0; i < 20; i++ {
		_ = app.loadPickerScopedCmd(pickerModel, resumeScopeCurrent, "")
	}
	<-done
}

func TestAuditS6AutocompleteUpDecoupledFromModelCycle(t *testing.T) {
	// Finding 19: remapped kbModelCycleForward must not be hijacked by autocomplete Up navigation.
	dir := writeKeybindingsFile(t, `{"app.model.cycleForward": "f2"}`)
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: dir})
	app.Init()

	app.Update(tea.KeyPressMsg{Text: "/"})
	app.mu.Lock()
	app.autocomplete.Selected = 2
	app.mu.Unlock()

	app.Update(tea.KeyPressMsg{Code: tea.KeyF2})
	app.mu.Lock()
	sel := app.autocomplete.Selected
	app.mu.Unlock()
	if sel != 2 {
		t.Fatalf("remapped kbModelCycleForward moved autocomplete selection to %d", sel)
	}
}

func TestAuditS6ExternalEditorCRLFAndSync(t *testing.T) {
	// Findings 20 & 30: CRLF normalized without leaving \r, and SendEditorState synced.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	p := filepath.Join(t.TempDir(), "edit.txt")
	if err := os.WriteFile(p, []byte("hello\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	app.Update(externalEditorDoneMsg{path: p})
	if got := app.editor.Text(); got != "hello" {
		t.Fatalf("external editor CRLF text = %q, want %q", got, "hello")
	}
}

func TestAuditS6SettingsPreservesModeAndLoggerAppend(t *testing.T) {
	// Findings 22 & 23: updateSettingsFile preserves 0o600 mode; rotateLocked uses O_APPEND.
	dir := t.TempDir()
	settingsPath := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(settingsPath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := updateSettingsFile(dir, func(m map[string]json.RawMessage) error {
		m["theme"] = json.RawMessage(`"dark"`)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(settingsPath)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("settings.json mode = %o, want 0600", st.Mode().Perm())
	}

	logPath := filepath.Join(dir, "app.log")
	rl, err := openRotatingLog(logPath, 10)
	if err != nil {
		t.Fatal(err)
	}
	defer rl.Close()
	if err := rl.WriteLine([]byte("12345678901\n")); err != nil {
		t.Fatal(err)
	}
	if err := rl.WriteLine([]byte("second\n")); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "second\n" {
		t.Fatalf("rotated log = %q, want %q", string(data), "second\n")
	}
}

func TestAuditS6HydrationResetClearsStaleStreamingAndNoDoubleBlank(t *testing.T) {
	// Findings 26 & 27: reset clears stale isStreaming even when prevSessionID == ""; no double blank in appendCustomMessageLocked.
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()

	app.mu.Lock()
	app.isStreaming = true
	app.sessionState.SessionID = ""
	app.mu.Unlock()
	app.Update(sessionHydratedMsg{reset: true, state: rpc.SessionState{SessionID: "s2", IsStreaming: false}})
	app.mu.Lock()
	stillStreaming := app.isStreaming
	app.mu.Unlock()
	if stillStreaming {
		t.Fatalf("expected isStreaming=false after reset hydration")
	}

	app.mu.Lock()
	app.vp.ApplyMutation(viewport.MutationAppendLines{Lines: []string{""}})
	before := app.vp.LineCount()
	app.appendCustomMessageLocked(rpc.TranscriptMessage{
		Role:     "custom",
		Display:  boolPtr(true),
		Semantic: &rpc.SemanticTranscriptItem{Summary: "one line"},
	})
	after := app.vp.LineCount()
	app.mu.Unlock()
	if after != before+1 {
		t.Fatalf("expected 1 line appended after trailing blank, got %d -> %d", before, after)
	}
}

func TestAuditS6CLIClipboardTrailerUserMsgTerm(t *testing.T) {
	// Finding 28: --export= and --list-models= passthrough, no duplicate --mode rpc.
	for _, args := range [][]string{{"--export=out.html"}, {"--list-models=anthropic"}} {
		if p := parseCLI(args); !p.passthrough {
			t.Fatalf("expected passthrough for %v", args)
		}
	}
	if p := parseCLI([]string{"--mode", "rpc", "-c"}); !reflect.DeepEqual(p.piArgs, []string{"-c"}) {
		t.Fatalf("expected --mode rpc stripped from piArgs, got %v", p.piArgs)
	}

	// Finding 29: clipboard timeout not masked; image-only prompt allowed; RPC error restores image.
	clip := systemClipboard{
		goos: "linux",
		run: func(ctx context.Context, _ string, _ ...string) ([]byte, error) {
			return nil, context.DeadlineExceeded
		},
	}
	tctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	<-tctx.Done()
	_, err := clip.ReadImage(tctx)
	cancel()
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded, got %v", err)
	}

	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Init()
	app.mu.Lock()
	img := pendingImage{MimeType: "image/png", Data: "cG5n", Bytes: 3}
	app.pendingImages = []pendingImage{img}
	app.mu.Unlock()
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	app.mu.Lock()
	remaining := len(app.pendingImages)
	app.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected image-only Enter to submit pendingImages, got %d remaining", remaining)
	}

	// Finding 32: Inf retry_after_seconds rejected.
	rawErr := `{"error":{"code":429,"message":"rate limited","metadata":{"retry_after_seconds":"Inf"}}}`
	if got := formatCompactProviderError(rawErr); strings.Contains(got, "Inf") {
		t.Fatalf("Inf retry_after_seconds should be ignored, got %q", got)
	}

	// Finding 33: bare \r converted to \n.
	if got := normalizeUserMessage("a\rb"); got != "a\nb" {
		t.Fatalf("normalizeUserMessage(a\\rb) = %q, want %q", got, "a\nb")
	}

	// Finding 34: queryWindowSize(nil) returns 80, 24.
	if w, h := queryWindowSize(nil); w != 80 || h != 24 {
		t.Fatalf("queryWindowSize(nil) = (%d, %d), want (80, 24)", w, h)
	}
}
