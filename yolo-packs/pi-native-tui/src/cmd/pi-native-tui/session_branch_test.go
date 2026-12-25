package main

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func treeMsg(id, role, text, ts string) rpc.SessionTreeNode {
	content, _ := json.Marshal(text)
	return rpc.SessionTreeNode{Entry: rpc.SessionTreeEntry{
		Type: "message", ID: id, Timestamp: ts,
		Message: &rpc.SessionTreeMessage{Role: role, Content: content},
	}}
}

func sampleTree() []rpc.SessionTreeNode {
	// u1 -> a1 -> u2 (leaf branch) and u1 -> a2 (sibling branch), plus a label entry.
	u2 := treeMsg("u2", "user", "second question", "2024-05-01T10:00:00Z")
	a1 := treeMsg("a1", "assistant", "answer one", "2024-05-01T09:59:00Z")
	a1.Children = []rpc.SessionTreeNode{u2}
	a2 := treeMsg("a2", "assistant", "answer two", "2024-05-01T09:58:00Z")
	a2.Label = "alt"
	lbl := rpc.SessionTreeNode{Entry: rpc.SessionTreeEntry{Type: "label", ID: "l1"}}
	u1 := treeMsg("u1", "user", "first question", "2024-05-01T09:57:00Z")
	u1.Children = []rpc.SessionTreeNode{a1, a2, lbl}
	return []rpc.SessionTreeNode{u1}
}

func TestFlattenSessionTreeFilterModes(t *testing.T) {
	st := &sessionTreeState{nodes: sampleTree(), leafID: "u2", mode: treeFilterDefault}

	rows := flattenSessionTree(st)
	// Default hides the label entry; the four messages remain.
	if len(rows) != 4 {
		t.Fatalf("default rows = %d, want 4", len(rows))
	}
	if !rows[2].active || rows[0].active || rows[3].active {
		t.Fatalf("active marker should be on the leaf u2 only: %+v", rows)
	}
	if rows[0].depth != 0 || rows[1].depth != 1 || rows[2].depth != 2 {
		t.Fatalf("unexpected depths: %d %d %d", rows[0].depth, rows[1].depth, rows[2].depth)
	}

	st.mode = treeFilterUserOnly
	rows = flattenSessionTree(st)
	if len(rows) != 2 || !strings.HasPrefix(rows[0].text, "you:") || !strings.HasPrefix(rows[1].text, "you:") {
		t.Fatalf("user-only rows = %+v", rows)
	}

	st.mode = treeFilterAll
	if n := len(flattenSessionTree(st)); n != 5 {
		t.Fatalf("all rows = %d, want 5 (label included)", n)
	}
}

func TestTreeFilterModeCycles(t *testing.T) {
	if treeFilterDefault.next() != treeFilterNoTools || treeFilterAll.next() != treeFilterDefault {
		t.Fatalf("forward cycle wrong")
	}
	if treeFilterDefault.prev() != treeFilterAll || treeFilterNoTools.prev() != treeFilterDefault {
		t.Fatalf("backward cycle wrong")
	}
}

func TestTreeOverlayCtrlOCyclesAndEnterNotifies(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_tree" {
			write(okResp(msg["id"], "get_tree", map[string]any{
				"tree":   sampleTreeJSON(),
				"leafId": "u2",
			}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/tree")
	if cmd == nil {
		t.Fatalf("expected async command for /tree")
	}
	app.Update(cmd())
	if !rec.saw("get_tree") {
		t.Fatalf("expected get_tree RPC, saw %v", rec.types)
	}

	app.mu.Lock()
	p := app.picker
	app.mu.Unlock()
	if p == nil || p.kind != pickerTree {
		t.Fatalf("expected /tree overlay, got %+v", p)
	}
	if !strings.Contains(p.title, "default") {
		t.Fatalf("title = %q", p.title)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if !strings.Contains(app.picker.title, "no-tools") {
		t.Fatalf("ctrl+o should cycle to no-tools, title = %q", app.picker.title)
	}
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	if !strings.Contains(app.picker.title, "user-only") {
		t.Fatalf("second ctrl+o should cycle to user-only, title = %q", app.picker.title)
	}
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl | tea.ModShift})
	if !strings.Contains(app.picker.title, "no-tools") {
		t.Fatalf("shift+ctrl+o should cycle back to no-tools, title = %q", app.picker.title)
	}
	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl | tea.ModShift})
	if !strings.Contains(app.picker.title, "default") {
		t.Fatalf("shift+ctrl+o should cycle back to default, title = %q", app.picker.title)
	}

	app.Update(keySpecial(tea.KeyEnter))
	if app.picker != nil {
		t.Fatalf("Enter should close /tree")
	}
	if got := noteOf(app); got != treeReadOnlyNotice {
		t.Fatalf("notice = %q", got)
	}
	if !strings.Contains(treeReadOnlyNotice, "/fork") || !strings.Contains(treeReadOnlyNotice, "Pi RPC") {
		t.Fatalf("read-only notice must explain RPC limit and point to /fork")
	}
}

func TestTreeEscClearsQueryThenCloses(t *testing.T) {
	st := &sessionTreeState{nodes: sampleTree(), leafID: "u2"}
	p := newPickerOverlay(pickerTree, treeOverlayTitle(st.mode), buildTreePickerItems(st), 120, 40, true)
	p.tree = st
	p.Update(keyRune('a'))
	if p.query == "" {
		t.Fatalf("expected query to be set")
	}
	if _, closed, _ := p.Update(keySpecial(tea.KeyEscape)); closed {
		t.Fatalf("first Esc should only clear the query")
	}
	if p.query != "" {
		t.Fatalf("query not cleared")
	}
	if _, closed, _ := p.Update(keySpecial(tea.KeyEscape)); !closed {
		t.Fatalf("second Esc should close")
	}
}

func sampleTreeJSON() []any {
	return []any{
		map[string]any{
			"entry": map[string]any{"type": "message", "id": "u1", "timestamp": "2024-05-01T09:57:00Z",
				"message": map[string]any{"role": "user", "content": "first question"}},
			"children": []any{
				map[string]any{
					"entry": map[string]any{"type": "message", "id": "a1", "timestamp": "2024-05-01T09:59:00Z",
						"message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "answer one"}}}},
					"children": []any{
						map[string]any{
							"entry":    map[string]any{"type": "message", "id": "u2", "timestamp": "2024-05-01T10:00:00Z", "message": map[string]any{"role": "user", "content": "second question"}},
							"children": []any{},
						},
					},
				},
			},
		},
	}
}

func TestForkPickerForksAndPrefillsText(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		switch msg["type"] {
		case "get_fork_messages":
			write(okResp(msg["id"], "get_fork_messages", map[string]any{
				"messages": []any{
					map[string]any{"entryId": "u1", "text": "first question"},
					map[string]any{"entryId": "u2", "text": "second question"},
				},
			}))
		case "fork":
			write(okResp(msg["id"], "fork", map[string]any{"text": "second question", "cancelled": false}))
		case "get_state":
			write(okResp(msg["id"], "get_state", map[string]any{"sessionId": "sess-2"}))
		case "get_messages":
			write(okResp(msg["id"], "get_messages", map[string]any{"messages": []any{}}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/fork")
	app.Update(cmd())
	if app.picker == nil || app.picker.kind != pickerFork {
		t.Fatalf("expected /fork picker")
	}
	for _, r := range "second" {
		app.Update(keyRune(r))
	}
	_, cmd = app.Update(keySpecial(tea.KeyEnter))
	if cmd == nil {
		t.Fatalf("expected fork command on Enter")
	}
	done := cmd()
	if !rec.saw("fork") {
		// fork runs inside cmd; check after the message is produced.
		t.Fatalf("expected fork RPC")
	}
	if rec.params["fork"]["entryId"] != "u2" {
		t.Fatalf("fork entryId = %v, want u2", rec.params["fork"]["entryId"])
	}
	_, next := app.Update(done)
	if next == nil {
		t.Fatalf("expected reload command after fork")
	}
	if got := app.editor.Text(); got != "second question" {
		t.Fatalf("editor prefill = %q", got)
	}
	if reloaded := next(); reloaded == nil {
		t.Fatalf("expected reload message after fork")
	}
	if !rec.saw("get_state") || !rec.saw("get_messages") {
		t.Fatalf("expected get_state and get_messages reload, saw %v", rec.types)
	}
}

func TestForkCancelledKeepsTranscript(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "fork" {
			write(okResp(msg["id"], "fork", map[string]any{"text": "", "cancelled": true}))
		}
	})
	defer cleanup()

	_, next := app.Update(forkDoneMsg{cancelled: true})
	if next != nil {
		t.Fatalf("cancelled fork must not reload the transcript")
	}
	if got := noteOf(app); got != "Fork cancelled" {
		t.Fatalf("notice = %q", got)
	}
}

func TestCloneSuccessRefreshesStateAndReportsCancel(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		switch msg["type"] {
		case "clone":
			write(okResp(msg["id"], "clone", map[string]any{"cancelled": false}))
		case "get_state":
			write(okResp(msg["id"], "get_state", map[string]any{"sessionId": "clone-1"}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/clone")
	if cmd == nil {
		t.Fatalf("expected clone command")
	}
	app.Update(cmd())
	if !rec.saw("clone") || !rec.saw("get_state") {
		t.Fatalf("expected clone then get_state, saw %v", rec.types)
	}
	if got := noteOf(app); got != "Cloned session" {
		t.Fatalf("notice = %q", got)
	}
	app.mu.Lock()
	id := app.sessionState.SessionID
	app.mu.Unlock()
	if id != "clone-1" {
		t.Fatalf("sessionState not refreshed: %q", id)
	}

	app.Update(cloneDoneMsg{cancelled: true})
	if got := noteOf(app); got != "Clone cancelled" {
		t.Fatalf("cancel notice = %q", got)
	}
	app.Update(cloneDoneMsg{err: errRPCNotConnected})
	if got := noteOf(app); !strings.HasPrefix(got, "Clone failed:") {
		t.Fatalf("error notice = %q", got)
	}
}

func TestBranchCommandsAreBuiltins(t *testing.T) {
	want := map[string]bool{"tree": false, "fork": false, "clone": false}
	for _, c := range builtinSlashCommands() {
		if _, ok := want[c.Name]; ok {
			want[c.Name] = true
		}
	}
	for name, ok := range want {
		if !ok {
			t.Fatalf("/%s missing from builtinSlashCommands", name)
		}
	}
}
