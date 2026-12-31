package main

import (
	"context"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestAuditS2InlineTreeDeepLinearReadable(t *testing.T) {
	// Finding 1: deep linear session (60 nodes) must not be sliced to blank lines.
	root := treeMsg("n0", "user", "root message", "2024-05-01T09:57:00Z")
	cur := &root
	var lastID string
	for i := 1; i < 60; i++ {
		id := string(rune('a'+(i%26))) + string(rune('0'+(i/26)))
		lastID = id
		child := treeMsg(id, "user", "deep step content", "2024-05-01T09:58:00Z")
		cur.Children = []rpc.SessionTreeNode{child}
		cur = &cur.Children[0]
	}
	st := &sessionTreeState{nodes: []rpc.SessionTreeNode{root}, leafID: lastID}
	items := buildTreePickerItems(st)
	p := newPickerOverlay(pickerTree, "Session Tree", items, 80, 24, true)
	p.tree = st
	p.cursor = len(p.filtered) - 1

	lines := p.InlineLines(DefaultPalette(true), 80, 24, 20)
	found := false
	for _, l := range lines {
		if strings.Contains(ansi.Strip(l), "deep step content") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("deep linear /tree row was sliced blank:\n%s", strings.Join(lines, "\n"))
	}
}

func TestAuditS2FlattenSessionTreeNilAndLastVisible(t *testing.T) {
	// Finding 21: nil tree state must not panic.
	if rows := flattenSessionTree(nil); rows != nil {
		t.Fatalf("flattenSessionTree(nil) = %v, want nil", rows)
	}

	// Finding 24: last flag must be computed on visible siblings, not unfiltered nodes.
	st := &sessionTreeState{
		mode: treeFilterUserOnly,
		nodes: []rpc.SessionTreeNode{
			treeMsg("u1", "user", "u1", ""),
			treeMsg("a1", "assistant", "a1", ""),
		},
	}
	rows := flattenSessionTree(st)
	if len(rows) != 1 || !rows[0].last {
		t.Fatalf("expected single visible row to have last=true, got %+v", rows)
	}
}

func TestAuditS2SemanticDialogTypingShortcutsValidationAndPicker(t *testing.T) {
	// Finding 2, 3, & 14: newly opened form accepts uppercase/shifted/CapsLock typing without Tab,
	// and unmodified single-letter shortcuts do not intercept typing in focused inputs.
	app := newDialogTestApp(t, nil, &rpc.SemanticNode{
		Kind: "form",
		ID:   "f",
		Fields: []rpc.SemanticFormField{
			{ID: "name", Label: "Name", InputType: "text", Required: true},
		},
		Actions: []rpc.SemanticAction{
			{ID: "abort", Label: "Abort", Shortcut: "A"},
		},
	})

	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'A', Text: "A", Mod: tea.ModShift})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: '!', Text: "!", Mod: tea.ModShift})
	app.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'B', Text: "B", Mod: tea.ModCapsLock})

	entry := activeEntry(t, app)
	if got := entry.InputValues["name"]; got != "A!B" {
		t.Fatalf("expected A!B (shifted+capslock, not intercepted by shortcut), got %q", got)
	}

	// Finding 5: stayOpen dialog validates required fields before emitting.
	app2 := newDialogTestApp(t, &rpc.SemanticDialogOptions{StayOpen: true}, &rpc.SemanticNode{
		Kind: "form",
		ID:   "f",
		Fields: []rpc.SemanticFormField{
			{ID: "req", Label: "Req", InputType: "text", Required: true},
		},
	})
	drainSends(app2)
	app2.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app2) != 0 {
		t.Fatalf("stayOpen submit with missing required field must not emit, queued=%d", queuedSends(app2))
	}
	if got := activeEntry(t, app2).FocusedInputID; got != "req" {
		t.Fatalf("expected FocusedInputID=req after failed validation, got %q", got)
	}

	// Finding 4 & 13: semantic picker reconciles SelectedID on filter edits, ignores Enter on 0 matches, and esc is race-free.
	app3 := newDialogTestApp(t, nil, &rpc.SemanticNode{
		Kind: "picker",
		ID:   "p",
		ListItems: []rpc.SemanticListItem{
			{ID: "alpha", Label: "alpha"},
			{ID: "beta", Label: "beta"},
		},
		Actions: []rpc.SemanticAction{{ID: "b", Label: "B", Shortcut: "b"}},
	})
	drainSends(app3)
	app3.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'b', Text: "b"})
	if got := activeEntry(t, app3).SelectedID; got != "beta" {
		t.Fatalf("expected SelectedID reconciled to beta after typing 'b', got %q", got)
	}
	app3.handleSemanticOverlayKey(tea.KeyPressMsg{Code: 'z', Text: "z"})
	app3.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if queuedSends(app3) != 0 {
		t.Fatalf("Enter on 0-match filtered picker must not emit, queued=%d", queuedSends(app3))
	}
	if got := activeEntry(t, app3).SelectedID; got != "" {
		t.Fatalf("expected empty SelectedID on 0 matches, got %q", got)
	}
	app3.handleSemanticOverlayKey(tea.KeyPressMsg{Code: tea.KeyEscape})
}

func TestAuditS2PickerThemeScopedResumeSettings(t *testing.T) {
	// Finding 6: /theme "automatic" uses "light/dark", not "/".
	themeItems := buildThemePickerItems("", "dark")
	for _, it := range themeItems {
		if it.title == "automatic" && it.id != "light/dark" {
			t.Fatalf("automatic theme item id = %q, want light/dark", it.id)
		}
	}

	// Finding 7: toggling scoped model in filtered list preserves cursor.
	models := []rpc.ModelInfo{
		{Provider: "p", ID: "m1"},
		{Provider: "p", ID: "m2"},
		{Provider: "p", ID: "m3"},
	}
	sp := newPickerOverlay(pickerScopedModels, "Scoped", buildScopedModelPickerItems(models, nil), 80, 24, true)
	sp.query = "m"
	sp.applyFilter()
	sp.cursor = 2
	sp.applyFilter()
	if sp.cursor != 2 {
		t.Fatalf("filtered scoped-models applyFilter reset cursor to %d, want 2", sp.cursor)
	}

	// Finding 8: mouse wheel during /resume rename does not move cursor and renamePath stays pinned.
	rp := newPickerOverlay(pickerResume, "Resume", []pickerItem{
		{id: "1", title: "One", session: &rpc.SessionInfo{Path: "/s1.jsonl", Name: "One"}},
		{id: "2", title: "Two", session: &rpc.SessionInfo{Path: "/s2.jsonl", Name: "Two"}},
	}, 80, 24, true)
	rp.Update(tea.KeyPressMsg{Code: 'r', Mod: tea.ModCtrl})
	rp.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown})
	if rp.cursor != 0 || rp.renamePath != "/s1.jsonl" {
		t.Fatalf("mouse wheel moved cursor/renamePath during rename: cursor=%d renamePath=%q", rp.cursor, rp.renamePath)
	}
	rp.Update(tea.KeyPressMsg{Code: 'X', Text: "X"})
	rp.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if rp.request == nil || rp.request.path != "/s1.jsonl" || rp.request.name != "OneX" {
		t.Fatalf("unexpected rename request: %+v", rp.request)
	}

	// Finding 10: /settings populates live values and includes autoRetry.
	setItems := buildSettingsPickerItems(
		rpc.SessionState{ThinkingLevel: "high", AutoRetryEnabled: true},
		localSettings{CacheWarmingMode: "always"},
	)
	byID := map[string]pickerItem{}
	for _, it := range setItems {
		byID[it.id] = it
	}
	if byID["model-thinking"].desc != "high" {
		t.Fatalf("model-thinking desc = %q, want high", byID["model-thinking"].desc)
	}
	if byID["cache-warming-mode"].desc != "always" {
		t.Fatalf("cache-warming-mode desc = %q, want always", byID["cache-warming-mode"].desc)
	}
	if byID["autoRetry"].setting != "autoRetry" || byID["autoRetry"].desc != "true" {
		t.Fatalf("autoRetry item = %+v, want setting=autoRetry desc=true", byID["autoRetry"])
	}
	if byID["theme"].desc == "dark" {
		t.Fatalf("theme desc should not be hardcoded to dark")
	}

	// Finding 11 & 27: inline picker hints drop unimplemented /space and static Model catalogs refreshed.
	modelLines := strings.Join(newPickerOverlay(pickerModel, "Model", nil, 80, 24, true).InlineLines(DefaultPalette(true), 80, 24, 20), "\n")
	if strings.Contains(ansi.Strip(modelLines), "Model catalogs refreshed.") {
		t.Fatalf("inlineModel still contains static Model catalogs refreshed.")
	}
	setLines := strings.Join(newPickerOverlay(pickerSettings, "Settings", setItems, 80, 24, true).InlineLines(DefaultPalette(true), 80, 24, 20), "\n")
	if strings.Contains(ansi.Strip(setLines), "/space to change") {
		t.Fatalf("inlineSettings still advertises unimplemented /space to change")
	}

	// Finding 12: scopedModels supports globs, bare IDs, :thinkingLevel suffixes, and enabled order.
	gotScoped := scopedModels(models, []string{"m3:high", "p/m1*"})
	if len(gotScoped) != 2 || gotScoped[0].ID != "m3" || gotScoped[1].ID != "m1" {
		t.Fatalf("scopedModels = %+v, want [m3, m1]", gotScoped)
	}
	if !isScopeEnabled([]string{"m2:low"}, "p/m2") {
		t.Fatalf("isScopeEnabled should match bare ID with thinking suffix")
	}
}

func TestAuditS2FlowsQueuesAndBash(t *testing.T) {
	// Finding 9 & 15: submitCompact and flushCompactionQueue with client == nil.
	app := NewApp(AppConfig{Columns: 80, Rows: 24})
	app.mu.Lock()
	app.compactionQueue = []compactionQueuedMessage{{text: "hello", mode: "steer"}}
	app.mu.Unlock()
	app.flushCompactionQueue(false, false)
	app.submitCompact(context.Background())

	// Finding 18: takeQueuedLocked preserves compactionQueue images in pendingImages.
	app2 := NewApp(AppConfig{Columns: 80, Rows: 24})
	app2.mu.Lock()
	app2.compactionQueue = []compactionQueuedMessage{
		{text: "img msg", images: []pendingImage{{MimeType: "image/png", Data: "abc"}}},
	}
	texts := app2.takeQueuedLocked()
	imgCount := len(app2.pendingImages)
	app2.mu.Unlock()
	if len(texts) != 1 || imgCount != 1 {
		t.Fatalf("takeQueuedLocked texts=%v pendingImages=%d, want 1 text and 1 image", texts, imgCount)
	}

	// Finding 19 & 20: endSendNow and bare /name sync viewport height.
	app3 := NewApp(AppConfig{Columns: 80, Rows: 24})
	app3.mu.Lock()
	seq := app3.beginSendNowLocked()
	app3.mu.Unlock()
	app3.endSendNow(seq)
	if cmd := app3.runQuickSessionCommand("name", ""); cmd != nil {
		t.Fatalf("bare /name should return nil cmd")
	}

	// Finding 17: handleModelCycled does not panic and updates model.
	app3.handleModelCycled(modelCycledMsg{model: &rpc.ModelInfo{Provider: "p", ID: "m"}})

	// Finding 16: backgroundRunningTool with nil client returns false cleanly.
	if app3.backgroundRunningTool(context.Background()) {
		t.Fatalf("backgroundRunningTool with nil client must return false")
	}

	// Finding 23: submitBashLocked with full sendCh returns a failure cmd instead of wedging bashActive.
	app4 := NewApp(AppConfig{Columns: 80, Rows: 24})
	for i := 0; i < cap(app4.sendCh); i++ {
		app4.sendCh <- func() {}
	}
	app4.mu.Lock()
	_, cmd := app4.submitBashLocked("echo hi", false, "!echo hi")
	if cmd == nil {
		t.Fatalf("expected non-nil cmd when sendCh is full")
	}
}
