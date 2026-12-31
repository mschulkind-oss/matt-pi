package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func TestHotkeyParityAppSuspendReturnsSuspendCmd(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: t.TempDir()})
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'z', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("ctrl+z (app.suspend) returned nil cmd, want tea.Suspend")
	}
	if _, ok := cmd().(tea.SuspendMsg); !ok {
		t.Fatalf("ctrl+z cmd produced %T, want tea.SuspendMsg", cmd())
	}

	// User override in keybindings.json remaps app.suspend.
	dir := writeKeybindingsFile(t, `{"app.suspend": "alt+z"}`)
	app2 := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	if _, cmd := app2.Update(tea.KeyPressMsg{Code: 'z', Mod: tea.ModCtrl}); cmd != nil {
		if _, ok := cmd().(tea.SuspendMsg); ok {
			t.Fatal("ctrl+z must not suspend when app.suspend is remapped to alt+z")
		}
	}
	_, cmd = app2.Update(tea.KeyPressMsg{Code: 'z', Mod: tea.ModAlt})
	if cmd == nil {
		t.Fatal("remapped alt+z (app.suspend) returned nil cmd")
	}
	if _, ok := cmd().(tea.SuspendMsg); !ok {
		t.Fatalf("remapped alt+z produced %T, want tea.SuspendMsg", cmd())
	}
}

func TestHotkeyParityAppThinkingSavePersistsAndNotifies(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark"}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	app.mu.Lock()
	app.sessionState.ThinkingLevel = "high"
	app.sessionState.Model = &rpc.ModelInfo{Provider: "anthropic", ID: "claude-sonnet-4-6"}
	app.mu.Unlock()

	_, cmd := app.Update(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("ctrl+s (app.thinking.save) should return a transient toast timer cmd")
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "Default thinking level: high") {
		t.Fatalf("notifyText = %q, want Default thinking level: high", notice)
	}

	m := readSettingsMap(t, dir)
	if string(m["theme"]) != `"dark"` {
		t.Fatalf("existing settings key lost: %s", m)
	}
	if string(m["defaultThinkingLevel"]) != `"high"` {
		t.Fatalf("defaultThinkingLevel = %s, want \"high\"", m["defaultThinkingLevel"])
	}
	var perModel map[string]string
	if err := json.Unmarshal(m["modelThinkingLevels"], &perModel); err != nil {
		t.Fatalf("unmarshal modelThinkingLevels: %v", err)
	}
	if perModel["anthropic/claude-sonnet-4-6"] != "high" {
		t.Fatalf("modelThinkingLevels = %v, want anthropic/claude-sonnet-4-6=high", perModel)
	}

	// Empty thinking level shows notice without corrupting settings.json.
	appEmpty := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: t.TempDir()})
	_, cmd = appEmpty.Update(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatal("ctrl+s with empty thinking level should return transient toast cmd")
	}
	appEmpty.mu.Lock()
	emptyNotice := appEmpty.notifyText
	appEmpty.mu.Unlock()
	if emptyNotice == "" {
		t.Fatal("expected toast when no active thinking level is set")
	}
}

func TestHotkeyParityThinkingPickerCtrlSSetsDefault(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(AppConfig{Columns: 100, Rows: 30, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{
		kind:   pickerThinking,
		levels: []string{"off", "low", "medium", "high"},
		state:  rpc.SessionState{ThinkingLevel: "low"},
	})
	// Move down to "medium" and press Ctrl+S.
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyDown})
	app.handlePickerKey(tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl})
	if app.picker != nil {
		t.Fatal("/thinking picker must close after Ctrl+S")
	}
	m := readSettingsMap(t, dir)
	if string(m["defaultThinkingLevel"]) != `"medium"` {
		t.Fatalf("defaultThinkingLevel = %s, want \"medium\"", m["defaultThinkingLevel"])
	}
}

func TestHotkeyParityResumeAllHotkeys(t *testing.T) {
	now := time.Now()
	sessions := []rpc.SessionInfo{
		{Path: "/tmp/s/older-named.jsonl", ID: "s1", Name: "Alpha deploy", FirstMessage: "deploy pipeline", Modified: now.Add(-2 * time.Hour)},
		{Path: "/tmp/s/newest-unnamed.jsonl", ID: "s2", FirstMessage: "alpha bug fix", Modified: now.Add(-5 * time.Minute)},
		{Path: "/tmp/s/mid-named.jsonl", ID: "s3", Name: "Beta notes", FirstMessage: "exact phrase match here", Modified: now.Add(-1 * time.Hour)},
	}
	items := buildResumePickerItems(sessions, resumeScopeCurrent)
	p := newPickerOverlay(pickerResume, "Resume Session", items, 120, 40, true)
	p.activePath = "/tmp/s/older-named.jsonl"

	// 1. Ctrl+S cycles sort mode: Threaded -> Recent -> Fuzzy (relevance) -> Threaded.
	if p.sortMode != resumeSortThreaded || p.sortMode.Label() != "Threaded" {
		t.Fatalf("initial sortMode = %v (%s), want Threaded", p.sortMode, p.sortMode.Label())
	}
	p.Update(ctrlKey('s'))
	if p.sortMode != resumeSortRecent || p.sortMode.Label() != "Recent" {
		t.Fatalf("after 1st ctrl+s: sortMode = %v, want Recent", p.sortMode)
	}
	// Recent re-sorts newest first!
	if got := p.filtered[0].id; got != "/tmp/s/newest-unnamed.jsonl" {
		t.Fatalf("Recent sort first item = %q, want newest-unnamed.jsonl", got)
	}
	// Highlighted item (older-named.jsonl) stays selected after re-sort.
	if got := p.highlightedID(); got != "/tmp/s/older-named.jsonl" {
		t.Fatalf("ctrl+s lost highlight, got %q want /tmp/s/older-named.jsonl", got)
	}
	inline := strings.Join(plainInline(p, 120, 40, 30), "\n")
	if !strings.Contains(inline, "Sort: Recent") {
		t.Fatalf("inline header missing Sort: Recent:\n%s", inline)
	}

	// Search "alpha": in Recent mode newest-unnamed (message hit) comes first;
	// in Fuzzy/relevance mode older-named (name hit) comes first!
	for _, r := range "alpha" {
		p.Update(resumeKey(r))
	}
	if len(p.filtered) != 2 || p.filtered[0].id != "/tmp/s/newest-unnamed.jsonl" {
		t.Fatalf("Recent mode with query 'alpha' = %+v, want newest first", p.filtered)
	}
	p.Update(ctrlKey('s'))
	if p.sortMode != resumeSortRelevance || p.sortMode.Label() != "Fuzzy" {
		t.Fatalf("after 2nd ctrl+s: sortMode = %v, want Relevance/Fuzzy", p.sortMode)
	}
	if len(p.filtered) != 2 || p.filtered[0].id != "/tmp/s/older-named.jsonl" {
		t.Fatalf("Fuzzy/relevance mode with query 'alpha' = %+v, want name match first", p.filtered)
	}
	p.Update(ctrlKey('s'))
	if p.sortMode != resumeSortThreaded {
		t.Fatalf("after 3rd ctrl+s: sortMode = %v, want Threaded", p.sortMode)
	}
	// Clear query with Esc.
	p.Update(tea.KeyPressMsg{Code: tea.KeyEscape})

	// 2. Ctrl+P toggles showPath (and does NOT move cursor up).
	p.cursor = 1
	p.Update(ctrlKey('p'))
	if !p.showPath {
		t.Fatal("ctrl+p must enable showPath")
	}
	if p.cursor != 1 {
		t.Fatalf("ctrl+p must not move cursor on /resume, cursor=%d", p.cursor)
	}
	inlineOn := strings.Join(plainInline(p, 120, 40, 30), "\n")
	if !strings.Contains(inlineOn, "path (on)") || !strings.Contains(inlineOn, "/tmp/s/newest-unnamed.jsonl") {
		t.Fatalf("showPath on should render path and hint:\n%s", inlineOn)
	}
	p.Update(ctrlKey('p'))
	if p.showPath {
		t.Fatal("second ctrl+p must disable showPath")
	}
	inlineOff := strings.Join(plainInline(p, 120, 40, 30), "\n")
	if !strings.Contains(inlineOff, "path (off)") {
		t.Fatalf("showPath off should render path (off):\n%s", inlineOff)
	}

	// 3. Ctrl+Backspace (app.session.deleteNoninvasive):
	//    - with non-empty query: deletes previous word instead of triggering delete!
	for _, r := range "hello world" {
		p.Update(resumeKey(r))
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl})
	if p.confirmDelete != "" {
		t.Fatalf("ctrl+backspace with non-empty query must not arm delete, confirm=%q", p.confirmDelete)
	}
	if p.query != "hello " {
		t.Fatalf("ctrl+backspace with non-empty query should delete previous word, query=%q", p.query)
	}
	//    - with empty query: triggers delete confirmation (and guards active session)!
	p.Update(tea.KeyPressMsg{Code: tea.KeyEscape}) // clear query
	p.cursor = 0                                   // active session (/tmp/s/older-named.jsonl)
	p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl})
	if p.confirmDelete != "" || !strings.Contains(p.notice, "Cannot delete the currently active session") {
		t.Fatalf("ctrl+backspace on active session must refuse delete, confirm=%q notice=%q", p.confirmDelete, p.notice)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyDown}) // move to inactive session
	p.Update(tea.KeyPressMsg{Code: tea.KeyBackspace, Mod: tea.ModCtrl})
	if p.confirmDelete != "/tmp/s/newest-unnamed.jsonl" {
		t.Fatalf("ctrl+backspace with empty query must arm delete confirmation, got %q", p.confirmDelete)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	req := p.takeRequest()
	if req == nil || req.kind != resumeReqDelete || req.path != "/tmp/s/newest-unnamed.jsonl" {
		t.Fatalf("confirming ctrl+backspace delete produced %+v", req)
	}

	// 4. Ctrl+N (named filter), Ctrl+R (rename), Ctrl+D (delete).
	p.Update(ctrlKey('n'))
	if !p.namedOnly || len(p.filtered) != 2 {
		t.Fatalf("ctrl+n namedOnly=%v len=%d, want true, 2", p.namedOnly, len(p.filtered))
	}
	p.Update(ctrlKey('n'))
	p.cursor = 2 // Beta notes
	p.Update(ctrlKey('r'))
	if !p.renaming || p.renameInput != "Beta notes" {
		t.Fatalf("ctrl+r renaming=%v input=%q", p.renaming, p.renameInput)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	p.Update(ctrlKey('d'))
	if p.confirmDelete != "/tmp/s/mid-named.jsonl" {
		t.Fatalf("ctrl+d confirmDelete=%q, want /tmp/s/mid-named.jsonl", p.confirmDelete)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEscape})

	// 5. Regex (re:<pattern>) and exact phrase ("...") search in /resume.
	p.query = `re:^beta`
	p.applyFilter()
	if len(p.filtered) != 1 || p.filtered[0].id != "/tmp/s/mid-named.jsonl" {
		t.Fatalf("re:^beta filtered = %+v", p.filtered)
	}
	p.query = `"exact phrase"`
	p.applyFilter()
	if len(p.filtered) != 1 || p.filtered[0].id != "/tmp/s/mid-named.jsonl" {
		t.Fatalf(`"exact phrase" filtered = %+v`, p.filtered)
	}
}

func TestHotkeyParityScopedModelsAllHotkeys(t *testing.T) {
	dir := t.TempDir()
	models := []rpc.ModelInfo{
		{Provider: "anthropic", ID: "sonnet", Name: "Sonnet"},
		{Provider: "anthropic", ID: "opus", Name: "Opus"},
		{Provider: "openai", ID: "gpt-5", Name: "GPT-5"},
		{Provider: "openai", ID: "o3", Name: "o3"},
	}
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{kind: pickerScopedModels, models: models})
	p := app.picker

	// 1. Ctrl+X (app.models.clearAll) clears all enabled models.
	app.handlePickerKey(ctrlKey('x'))
	if !p.scopedExplicit || len(p.scopedEnabled) != 0 || !p.scopedDirty {
		t.Fatalf("ctrl+x: explicit=%v enabled=%v dirty=%v", p.scopedExplicit, p.scopedEnabled, p.scopedDirty)
	}
	inline := strings.Join(plainInline(p, 140, 40, 30), "\n")
	if !strings.Contains(inline, "0/4 enabled") || !strings.Contains(inline, "(unsaved)") {
		t.Fatalf("after ctrl+x expected 0/4 enabled (unsaved):\n%s", inline)
	}

	// 2. Ctrl+A (app.models.enableAll) with search filter enables only filtered models.
	app.handlePickerKey(resumeKey('g'))
	app.handlePickerKey(resumeKey('p'))
	app.handlePickerKey(resumeKey('t'))
	app.handlePickerKey(ctrlKey('a'))
	if strings.Join(p.scopedEnabled, ",") != "openai/gpt-5" {
		t.Fatalf("filtered ctrl+a enabled=%v, want [openai/gpt-5]", p.scopedEnabled)
	}
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEscape}) // clear search

	// 3. Ctrl+P (app.models.toggleProvider) toggles all models of highlighted model's provider.
	// Highlighted item is openai/gpt-5 (enabled-first ordering); openai has gpt-5 (on) and o3 (off) -> enables both!
	p.cursor = 0
	app.handlePickerKey(ctrlKey('p'))
	if strings.Join(p.scopedEnabled, ",") != "openai/gpt-5,openai/o3" {
		t.Fatalf("1st ctrl+p (openai) enabled=%v, want [openai/gpt-5 openai/o3]", p.scopedEnabled)
	}
	// Pressing Ctrl+P again when all openai models are enabled disables all openai models.
	p.cursor = 0
	app.handlePickerKey(ctrlKey('p'))
	if len(p.scopedEnabled) != 0 {
		t.Fatalf("2nd ctrl+p (openai) enabled=%v, want []", p.scopedEnabled)
	}

	// Enable anthropic provider + openai/gpt-5 to test Alt+Up / Alt+Down reorder.
	// With 0 enabled, catalog order is anthropic/sonnet, anthropic/opus, openai/gpt-5, openai/o3.
	p.cursor = 0
	app.handlePickerKey(ctrlKey('p')) // enables anthropic/sonnet, anthropic/opus
	p.cursor = 2                      // openai/gpt-5
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	if strings.Join(p.scopedEnabled, ",") != "anthropic/sonnet,anthropic/opus,openai/gpt-5" {
		t.Fatalf("before reorder enabled=%v", p.scopedEnabled)
	}

	// 4. Alt+Up (app.models.reorderUp) moves openai/gpt-5 up from index 2 to index 1.
	p.cursor = 2
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModAlt})
	if strings.Join(p.scopedEnabled, ",") != "anthropic/sonnet,openai/gpt-5,anthropic/opus" {
		t.Fatalf("after alt+up enabled=%v", p.scopedEnabled)
	}
	if p.cursor != 1 {
		t.Fatalf("after alt+up cursor=%d, want 1", p.cursor)
	}

	// 5. Alt+Down (app.models.reorderDown) moves openai/gpt-5 back down to index 2.
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyDown, Mod: tea.ModAlt})
	if strings.Join(p.scopedEnabled, ",") != "anthropic/sonnet,anthropic/opus,openai/gpt-5" {
		t.Fatalf("after alt+down enabled=%v", p.scopedEnabled)
	}
	if p.cursor != 2 {
		t.Fatalf("after alt+down cursor=%d, want 2", p.cursor)
	}

	// 6. Ctrl+S (app.models.save) persists to settings.json, clears dirty, and shows confirmation notice.
	if got := readEnabledModels(dir); len(got) != 0 {
		t.Fatalf("settings.json should not be written before ctrl+s, got %v", got)
	}
	app.handlePickerKey(ctrlKey('s'))
	if p.scopedDirty {
		t.Fatal("ctrl+s must clear scopedDirty")
	}
	if got := strings.Join(readEnabledModels(dir), ","); got != "anthropic/sonnet,anthropic/opus,openai/gpt-5" {
		t.Fatalf("after ctrl+s settings.json enabledModels = %q", got)
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "Model selection saved to settings") {
		t.Fatalf("notifyText = %q, want Model selection saved to settings", notice)
	}

	// 7. Ctrl+A with empty query enables all models (collapsing back to unscoped).
	app.handlePickerKey(ctrlKey('a'))
	if p.scopedExplicit {
		t.Fatalf("ctrl+a with empty query should collapse to unscoped, explicit=%v enabled=%v", p.scopedExplicit, p.scopedEnabled)
	}
	app.handlePickerKey(ctrlKey('s'))
	if got := readEnabledModels(dir); len(got) != 0 {
		t.Fatalf("saving all-enabled should persist empty array, got %v", got)
	}
}

func TestHotkeyParityModelPickerCtrlSSetsDefaultModel(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark"}`)
	models := []rpc.ModelInfo{
		{Provider: "anthropic", ID: "claude-sonnet-4-6", Name: "Claude Sonnet 4.6"},
		{Provider: "openai", ID: "gpt-5", Name: "GPT-5"},
	}
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: dir})
	app.handlePickerLoaded(pickerLoadedMsg{
		kind:   pickerModel,
		models: models,
		state:  rpc.SessionState{Model: &models[0]},
	})
	// Highlight second model (openai/gpt-5) and press Ctrl+S.
	app.handlePickerKey(tea.KeyPressMsg{Code: tea.KeyDown})
	cmd := app.handlePickerKey(ctrlKey('s'))
	if cmd == nil {
		t.Fatal("ctrl+s in /model should return transient toast cmd")
	}
	if app.picker != nil {
		t.Fatal("/model picker must close after ctrl+s")
	}
	app.mu.Lock()
	cur := app.sessionState.Model
	notice := app.notifyText
	app.mu.Unlock()
	if cur == nil || cur.Provider != "openai" || cur.ID != "gpt-5" {
		t.Fatalf("sessionState.Model = %+v, want openai/gpt-5", cur)
	}
	if !strings.Contains(notice, "Default model: openai/gpt-5") {
		t.Fatalf("notifyText = %q, want Default model: openai/gpt-5", notice)
	}
	m := readSettingsMap(t, dir)
	if string(m["defaultProvider"]) != `"openai"` || string(m["defaultModel"]) != `"gpt-5"` {
		t.Fatalf("settings.json defaultProvider/defaultModel = %s / %s", m["defaultProvider"], m["defaultModel"])
	}
	if string(m["theme"]) != `"dark"` {
		t.Fatalf("existing settings key lost: %s", m)
	}
}

func TestHotkeyParitySettingsPickerSpaceActivatesWhenQueryEmpty(t *testing.T) {
	items := buildSettingsPickerItems(rpc.SessionState{AutoCompactionEnabled: false}, defaultLocalSettings())
	p := newPickerOverlay(pickerSettings, "Settings", items, 100, 30, true)

	// Space with empty query activates highlighted item.
	sel, closed, _ := p.Update(tea.KeyPressMsg{Code: tea.KeySpace, Text: " "})
	if closed || sel == nil || sel.id != "transcript-presentation" {
		t.Fatalf("space with empty query: sel=%+v closed=%v, want transcript-presentation", sel, closed)
	}

	// Space with non-empty query types into the search box instead of activating.
	p.Update(resumeKey('h'))
	sel, closed, _ = p.Update(tea.KeyPressMsg{Code: tea.KeySpace, Text: " "})
	if closed || sel != nil || p.query != "h " {
		t.Fatalf("space with non-empty query: sel=%+v query=%q, want nil and \"h \"", sel, p.query)
	}
}

func TestHotkeyParityTreeAllHotkeys(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)

	// Fold/unfold with ctrl+left / ctrl+right and alt+left / alt+right.
	p.cursor = 1 // a1 (path key "0.0", has children tr1, u2)
	p.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl})
	if !st.folded["0.0"] {
		t.Fatalf("ctrl+left must fold a1, folded=%v", st.folded)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl})
	if st.folded["0.0"] {
		t.Fatalf("ctrl+right must unfold a1, folded=%v", st.folded)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt})
	if !st.folded["0.0"] {
		t.Fatalf("alt+left must fold a1, folded=%v", st.folded)
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModAlt})
	if st.folded["0.0"] {
		t.Fatalf("alt+right must unfold a1, folded=%v", st.folded)
	}

	// Cycle filter forward (ctrl+o) and backward (ctrl+shift+o).
	p.Update(ctrlKey('o'))
	if st.mode != treeFilterNoTools {
		t.Fatalf("ctrl+o mode = %v, want no-tools", st.mode)
	}
	p.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl | tea.ModShift})
	if st.mode != treeFilterDefault {
		t.Fatalf("ctrl+shift+o mode = %v, want default", st.mode)
	}

	// Direct filters: ctrl+t, ctrl+u, ctrl+l, ctrl+a, ctrl+d.
	for _, tc := range []struct {
		key  tea.KeyPressMsg
		want treeFilterMode
	}{
		{ctrlKey('t'), treeFilterNoTools},
		{ctrlKey('u'), treeFilterUserOnly},
		{ctrlKey('l'), treeFilterLabeledOnly},
		{ctrlKey('a'), treeFilterAll},
		{ctrlKey('d'), treeFilterDefault},
	} {
		p.Update(tc.key)
		if st.mode != tc.want {
			t.Fatalf("key %s: mode = %v, want %v", tc.key.String(), st.mode, tc.want)
		}
	}

	// Shift+L opens label editing; Enter closes with graceful notice.
	p.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	if !p.labelEditing {
		t.Fatal("shift+l must enter labelEditing")
	}
	p.Update(tea.KeyPressMsg{Code: tea.KeyEnter})
	if p.labelEditing || p.notice == "" {
		t.Fatalf("enter in labelEditing: editing=%v notice=%q", p.labelEditing, p.notice)
	}

	// Shift+T toggles label timestamps.
	if st.showLabelTimes {
		t.Fatal("showLabelTimes should start false")
	}
	p.Update(tea.KeyPressMsg{Code: 'T', Text: "T", Mod: tea.ModShift})
	if !st.showLabelTimes {
		t.Fatal("shift+t must toggle showLabelTimes on")
	}
	p.Update(tea.KeyPressMsg{Code: 'T', Text: "T", Mod: tea.ModShift})
	if st.showLabelTimes {
		t.Fatal("second shift+t must toggle showLabelTimes off")
	}
}

func TestHotkeyParityTUISelectOverridesInPicker(t *testing.T) {
	dir := writeKeybindingsFile(t, `{
		"tui.select.up": "alt+k",
		"tui.select.down": "alt+j",
		"tui.select.pageUp": "alt+u",
		"tui.select.pageDown": "alt+d",
		"tui.select.confirm": "alt+y",
		"tui.select.cancel": "alt+q"
	}`)
	kb := loadKeybindingTable(dir)
	if len(kb.warnings) != 0 {
		t.Fatalf("tui.select.* overrides should produce no warnings, got %v", kb.warnings)
	}

	items := make([]pickerItem, 20)
	for i := range items {
		items[i] = pickerItem{id: string(rune('a' + i)), title: "Item " + string(rune('A'+i))}
	}
	p := newPickerOverlay(pickerHistory, "History", items, 80, 14, true)
	p.kb = kb

	// Overridden default 'down' no longer moves cursor.
	p.Update(tea.KeyPressMsg{Code: tea.KeyDown})
	if p.cursor != 0 {
		t.Fatalf("default down should not move cursor when overridden, cursor=%d", p.cursor)
	}

	// Custom alt+j moves down, alt+k moves up.
	p.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModAlt})
	if p.cursor != 1 {
		t.Fatalf("alt+j cursor = %d, want 1", p.cursor)
	}
	p.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModAlt})
	if p.cursor != 0 {
		t.Fatalf("alt+k cursor = %d, want 0", p.cursor)
	}

	// Custom alt+d pages down, alt+u pages up.
	p.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModAlt})
	if p.cursor <= 1 {
		t.Fatalf("alt+d should page down past row 1, cursor=%d", p.cursor)
	}
	afterPageDown := p.cursor
	p.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModAlt})
	if p.cursor >= afterPageDown {
		t.Fatalf("alt+u should page up from %d, cursor=%d", afterPageDown, p.cursor)
	}

	// Custom alt+y confirms highlighted item.
	p.cursor = 2
	sel, closed, _ := p.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModAlt})
	if closed || sel == nil || sel.id != "c" {
		t.Fatalf("alt+y confirm: sel=%+v closed=%v, want id=c", sel, closed)
	}

	// Custom alt+q cancels picker.
	sel, closed, _ = p.Update(tea.KeyPressMsg{Code: 'q', Mod: tea.ModAlt})
	if !closed || sel != nil {
		t.Fatalf("alt+q cancel: sel=%+v closed=%v, want closed=true", sel, closed)
	}
}

func TestHotkeyParityTUISelectOverridesInExtensionDialogs(t *testing.T) {
	dir := writeKeybindingsFile(t, `{
		"tui.select.up": "alt+k",
		"tui.select.down": "alt+j",
		"tui.select.pageUp": "alt+u",
		"tui.select.pageDown": "alt+d",
		"tui.select.confirm": "alt+y",
		"tui.select.cancel": "alt+q"
	}`)

	// Helper builds a connected app with custom keybindings.json.
	newCustomDialogApp := func(t *testing.T) (*App, <-chan map[string]any, func()) {
		t.Helper()
		frames := make(chan map[string]any, 32)
		app, cleanup := newTestRPCApp(t, t.TempDir(), dir, func(msg map[string]any, _ func(any)) {
			frames <- msg
		})
		return app, frames, cleanup
	}

	t.Run("select_dialog", func(t *testing.T) {
		app, frames, cleanup := newCustomDialogApp(t)
		defer cleanup()

		opts := make([]string, 15)
		for i := range opts {
			opts[i] = "opt-" + string(rune('a'+i))
		}
		app.handleUIRequest(rpc.UIRequest{ID: "sel-1", Method: "select", Title: "Choose", Options: opts})

		// Hints reflect overridden confirm/cancel keys.
		box := dialogBox(t, app, 100, 30)
		if !strings.Contains(box, "alt+y") || !strings.Contains(box, "alt+q") {
			t.Fatalf("select dialog hint should display overridden keys:\n%s", box)
		}

		// alt+j down, alt+k up, alt+d pageDown, alt+u pageUp, alt+y confirm.
		app.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModAlt})
		app.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModAlt})
		app.Update(tea.KeyPressMsg{Code: 'k', Mod: tea.ModAlt})
		app.mu.Lock()
		gotSel := app.dialogs[0].Selected
		app.mu.Unlock()
		if gotSel != 1 {
			t.Fatalf("after alt+j/j/k Selected=%d, want 1", gotSel)
		}

		app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModAlt})
		app.mu.Lock()
		gotSel = app.dialogs[0].Selected
		app.mu.Unlock()
		if gotSel != 11 {
			t.Fatalf("after alt+d pageDown Selected=%d, want 11", gotSel)
		}

		app.Update(tea.KeyPressMsg{Code: 'u', Mod: tea.ModAlt})
		app.mu.Lock()
		gotSel = app.dialogs[0].Selected
		app.mu.Unlock()
		if gotSel != 1 {
			t.Fatalf("after alt+u pageUp Selected=%d, want 1", gotSel)
		}

		app.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModAlt})
		drainSendCh(app)
		resps := dialogResponses(recvFrames(frames), "sel-1")
		if len(resps) != 1 || resps[0]["value"] != "opt-b" {
			t.Fatalf("alt+y confirm responses = %+v, want opt-b", resps)
		}
	})

	t.Run("confirm_dialog_and_cancel", func(t *testing.T) {
		app, frames, cleanup := newCustomDialogApp(t)
		defer cleanup()

		app.handleUIRequest(rpc.UIRequest{ID: "cfm-1", Method: "confirm", Title: "Sure?"})
		app.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModAlt}) // Yes -> No
		app.Update(tea.KeyPressMsg{Code: 'y', Mod: tea.ModAlt}) // confirm No
		drainSendCh(app)
		resps := dialogResponses(recvFrames(frames), "cfm-1")
		if len(resps) != 1 || resps[0]["confirmed"] != false {
			t.Fatalf("confirm dialog alt+j + alt+y = %+v, want confirmed=false", resps)
		}

		app.handleUIRequest(rpc.UIRequest{ID: "cfm-2", Method: "confirm", Title: "Cancel me"})
		app.Update(tea.KeyPressMsg{Code: 'q', Mod: tea.ModAlt}) // cancel
		drainSendCh(app)
		resps = dialogResponses(recvFrames(frames), "cfm-2")
		if len(resps) != 1 || resps[0]["cancelled"] != true {
			t.Fatalf("confirm dialog alt+q = %+v, want cancelled=true", resps)
		}
	})
}

func TestHotkeyParityInlineModelAndScopedRefreshIndicator(t *testing.T) {
	models := []rpc.ModelInfo{{Provider: "anthropic", ID: "sonnet", Name: "Sonnet"}}
	p := newPickerOverlay(pickerModel, "Select Model", buildModelPickerItems(models, &models[0]), 100, 30, true)
	p.catalogRefreshed = true
	lines := ansi.Strip(strings.Join(p.InlineLines(DefaultPalette(true), 100, 30, 28), "\n"))
	if !strings.Contains(lines, "Model catalogs refreshed.") || !strings.Contains(lines, "Ctrl+S to set as default") {
		t.Fatalf("inlineModel missing refreshed status or Ctrl+S hint:\n%s", lines)
	}

	sp := newPickerOverlay(pickerScopedModels, "Scoped Models", buildScopedModelPickerItems(models, nil), 120, 30, true)
	sp.catalogRefreshed = true
	slines := ansi.Strip(strings.Join(sp.InlineLines(DefaultPalette(true), 120, 30, 28), "\n"))
	for _, want := range []string{
		"Ctrl+S to save to settings.",
		"Model catalogs refreshed.",
		"Ctrl+A all",
		"Ctrl+X clear",
		"Ctrl+P provider",
		"Alt+Up/Alt+Down reorder",
		"Ctrl+S save",
	} {
		if !strings.Contains(slines, want) {
			t.Fatalf("inlineScoped missing %q:\n%s", want, slines)
		}
	}
}
