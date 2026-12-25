package main

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// treeToolResultNode is a toolResult message, which the no-tools filter hides.
func treeToolResultNode(id, ts string) rpc.SessionTreeNode {
	content, _ := json.Marshal("tool output")
	return rpc.SessionTreeNode{Entry: rpc.SessionTreeEntry{
		Type: "message", ID: id, Timestamp: ts,
		Message: &rpc.SessionTreeMessage{Role: "toolResult", Content: content},
	}}
}

// actionTree is u1 -> {a1 -> {tr1, u2}, a2 (labeled "alt"), label entry}.
// Default rows: u1, a1, tr1, u2, a2. Labeled-only: a2 only.
func actionTree() []rpc.SessionTreeNode {
	ts := "2024-05-01T10:00:00Z"
	u2 := treeMsg("u2", "user", "second question", ts)
	tr1 := treeToolResultNode("tr1", ts)
	a1 := treeMsg("a1", "assistant", "answer one", ts)
	a1.Children = []rpc.SessionTreeNode{tr1, u2}
	a2 := treeMsg("a2", "assistant", "answer two", ts)
	a2.Label = "alt"
	lbl := rpc.SessionTreeNode{Entry: rpc.SessionTreeEntry{Type: "label", ID: "l1"}}
	u1 := treeMsg("u1", "user", "first question", ts)
	u1.Children = []rpc.SessionTreeNode{a1, a2, lbl}
	return []rpc.SessionTreeNode{u1}
}

func newTreePicker(st *sessionTreeState) *pickerOverlay {
	p := newPickerOverlay(pickerTree, treeOverlayTitle(st.mode), buildTreePickerItems(st), 120, 40, true)
	p.tree = st
	return p
}

func pickerRowCount(p *pickerOverlay) int { return len(p.filtered) }

func TestTreeFilterHotkeysSelectModes(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	steps := []struct {
		key  tea.KeyPressMsg
		mode treeFilterMode
		rows int
	}{
		{ctrlKey('t'), treeFilterNoTools, 4},
		{ctrlKey('t'), treeFilterDefault, 5},
		{ctrlKey('u'), treeFilterUserOnly, 2},
		{ctrlKey('u'), treeFilterDefault, 5},
		{ctrlKey('l'), treeFilterLabeledOnly, 1},
		{ctrlKey('l'), treeFilterDefault, 5},
		{ctrlKey('a'), treeFilterAll, 6},
		{ctrlKey('a'), treeFilterDefault, 5},
		{ctrlKey('a'), treeFilterAll, 6},
		{ctrlKey('d'), treeFilterDefault, 5},
	}
	for i, s := range steps {
		p.Update(s.key)
		if st.mode != s.mode {
			t.Fatalf("step %d: mode = %v, want %v", i, st.mode, s.mode)
		}
		if got := pickerRowCount(p); got != s.rows {
			t.Fatalf("step %d (%v): rows = %d, want %d", i, st.mode, got, s.rows)
		}
		if !strings.Contains(p.title, s.mode.String()) {
			t.Fatalf("step %d: title = %q, want mode %q", i, p.title, s.mode.String())
		}
	}
}

func TestTreeNoToolsHidesToolResultsOnly(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), mode: treeFilterNoTools}
	rows := flattenSessionTree(st)
	if len(rows) != 4 {
		t.Fatalf("no-tools rows = %d, want 4", len(rows))
	}
	for _, r := range rows {
		if strings.Contains(r.text, "tool output") {
			t.Fatalf("no-tools kept tool result row %q", r.text)
		}
	}
}

func TestTreeFilterHotkeysKeepQueryAndUCtrlDoesNotClear(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree()}
	p := newTreePicker(st)
	for _, r := range "answer" {
		p.Update(keyRune(r))
	}
	p.Update(ctrlKey('u'))
	if p.query != "answer" {
		t.Fatalf("ctrl+u on /tree must not clear the query, query = %q", p.query)
	}
	if st.mode != treeFilterUserOnly {
		t.Fatalf("ctrl+u should select user-only, mode = %v", st.mode)
	}
}

func TestTreeFoldUnfoldArrows(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0")) // u1

	// Left folds u1: only the root row remains.
	p.Update(keySpecial(tea.KeyLeft))
	if !st.folded["0"] || pickerRowCount(p) != 1 {
		t.Fatalf("left on u1 should fold it, folded=%v rows=%d", st.folded, pickerRowCount(p))
	}
	if !strings.Contains(p.filtered[0].title, "⊞") {
		t.Fatalf("folded row should show ⊞ marker: %q", p.filtered[0].title)
	}

	// Right unfolds u1 and keeps the cursor on it.
	p.Update(keySpecial(tea.KeyRight))
	if st.folded["0"] || pickerRowCount(p) != 5 {
		t.Fatalf("right on folded u1 should unfold, folded=%v rows=%d", st.folded, pickerRowCount(p))
	}
	if p.highlightedID() != treeItemID("0") {
		t.Fatalf("cursor moved after unfold: %q", p.highlightedID())
	}

	// Left on an open node with children folds it, hiding its subtree.
	p.selectID(treeItemID("0.0")) // a1
	p.Update(keySpecial(tea.KeyLeft))
	if !st.folded["0.0"] || pickerRowCount(p) != 3 {
		t.Fatalf("left on a1 should fold it, rows=%d", pickerRowCount(p))
	}

	// Left on a folded node moves to its parent.
	p.Update(keySpecial(tea.KeyLeft))
	if p.highlightedID() != treeItemID("0") {
		t.Fatalf("left on folded a1 should move to parent u1, got %q", p.highlightedID())
	}

	// Right on a folded node unfolds it; the subtree returns.
	p.selectID(treeItemID("0.0"))
	p.Update(keySpecial(tea.KeyRight))
	if st.folded["0.0"] || pickerRowCount(p) != 5 {
		t.Fatalf("right on folded a1 should unfold, rows=%d", pickerRowCount(p))
	}

	// Right on an open leaf moves down; left on a leaf moves to its parent row.
	p.selectID(treeItemID("0.0.1")) // u2
	p.Update(keySpecial(tea.KeyRight))
	if p.highlightedID() != treeItemID("0.1") {
		t.Fatalf("right on leaf u2 should move down to a2, got %q", p.highlightedID())
	}
	p.selectID(treeItemID("0.0.1"))
	p.Update(keySpecial(tea.KeyLeft))
	if p.highlightedID() != treeItemID("0.0") {
		t.Fatalf("left on leaf u2 should move to parent a1, got %q", p.highlightedID())
	}
}

func TestTreeFilterChangeClearsFolds(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0"))
	p.Update(keySpecial(tea.KeyLeft))
	if len(st.folded) == 0 {
		t.Fatalf("expected a fold before changing filter")
	}
	p.Update(ctrlKey('t'))
	if len(st.folded) != 0 {
		t.Fatalf("filter change should clear folds, folded=%v", st.folded)
	}
	if pickerRowCount(p) != 4 {
		t.Fatalf("no-tools after clearing folds rows = %d, want 4", pickerRowCount(p))
	}
}

func TestTreeSelectionSurvivesRebuild(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.0.1")) // u2
	p.Update(ctrlKey('u'))          // user-only keeps u2
	if p.highlightedID() != treeItemID("0.0.1") {
		t.Fatalf("selection should stay on u2 after rebuild, got %q", p.highlightedID())
	}
}

func TestTreeShiftLReturnsLabelRowWithoutQueryText(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1")) // a2, labeled "alt"
	sel, closed, _ := p.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	if closed || sel == nil || sel.id != treeItemID("0.1") {
		t.Fatalf("shift+L should select the highlighted row, sel=%+v closed=%v", sel, closed)
	}
	if p.treeAction != treeActionLabel {
		t.Fatalf("treeAction = %v, want label", p.treeAction)
	}
	if p.query != "" {
		t.Fatalf("shift+L must not type into the query, query = %q", p.query)
	}
}

func TestTreeShiftLNoticeThroughApp(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_tree" {
			write(okResp(msg["id"], "get_tree", map[string]any{
				"tree":   sampleTreeJSON(),
				"leafId": "u2",
			}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/tree")
	app.Update(cmd())
	app.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	if app.picker != nil {
		t.Fatalf("shift+L should close /tree with a notice")
	}
	if got := noteOf(app); got != treeLabelNotice {
		t.Fatalf("notice = %q, want label notice", got)
	}
}

func TestTreeEnterNoticeStillReadOnly(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	sel, closed, _ := p.Update(keySpecial(tea.KeyEnter))
	if sel == nil || closed {
		t.Fatalf("enter should return the highlighted row")
	}
	if p.treeAction != treeActionBranch {
		t.Fatalf("enter should record branch action, got %v", p.treeAction)
	}
}
