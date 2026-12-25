package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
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

	// Right on an open leaf with no further branch stays put (Pi Core's branch-segment rule).
	p.selectID(treeItemID("0.0.1")) // u2
	p.Update(keySpecial(tea.KeyRight))
	if p.highlightedID() != treeItemID("0.0.1") {
		t.Fatalf("right on leaf u2 should stay put, got %q", p.highlightedID())
	}
	// Left on a leaf that is not a branch point jumps to the segment start of its branch: a1.
	p.selectID(treeItemID("0.0.1"))
	p.Update(keySpecial(tea.KeyLeft))
	if p.highlightedID() != treeItemID("0.0") {
		t.Fatalf("left on leaf u2 should move to segment start a1, got %q", p.highlightedID())
	}
}

// Pi Core binds fold/segment navigation to ctrl+left/right and alt+left/right too.
func TestTreeFoldUnfoldCtrlAndAltArrows(t *testing.T) {
	cases := []struct {
		name string
		key  tea.KeyPressMsg
		from string
		want string
	}{
		{"ctrl+left segment-up from u2", tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModCtrl}, "0.0.1", "0.0"},
		{"alt+left segment-up from u2", tea.KeyPressMsg{Code: tea.KeyLeft, Mod: tea.ModAlt}, "0.0.1", "0.0"},
		{"ctrl+right segment-down from u1", tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModCtrl}, "0", "0.0"},
		{"alt+right segment-down from a1", tea.KeyPressMsg{Code: tea.KeyRight, Mod: tea.ModAlt}, "0.0", "0.0.0"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
			p := newTreePicker(st)
			p.selectID(treeItemID(c.from))
			p.Update(c.key)
			if p.highlightedID() != treeItemID(c.want) {
				t.Fatalf("highlight = %q, want %q", p.highlightedID(), treeItemID(c.want))
			}
		})
	}
}

// Left on a node with no fold and no earlier branch point goes to the root;
// right on a branch point goes to the first child of the next branch.
func TestTreeBranchSegmentNavigation(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)

	// a2 is the second branch of u1; segment-up from it has no earlier branch point, so it reaches u1.
	p.selectID(treeItemID("0.1"))
	p.Update(keySpecial(tea.KeyLeft))
	if p.highlightedID() != treeItemID("0") {
		t.Fatalf("left on a2 should reach root u1, got %q", p.highlightedID())
	}

	// From the root, right jumps to the first child of the branch point.
	p.Update(keySpecial(tea.KeyRight))
	if st.folded["0"] {
		t.Fatalf("right on an unfolded root must not fold it")
	}
	if p.highlightedID() != treeItemID("0.0") {
		t.Fatalf("right on u1 should jump to first branch a1, got %q", p.highlightedID())
	}
}

// Fold connectors sit in the tree gutter: ⊟ for an open foldable row, ⊞ for a folded one.
func TestTreeFoldConnectorGlyphs(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.0"))
	if !strings.Contains(p.filtered[p.cursor].title, "├⊟ ") {
		t.Fatalf("open foldable a1 should show ⊟ in its connector: %q", p.filtered[p.cursor].title)
	}
	p.Update(keySpecial(tea.KeyLeft)) // fold a1
	if !strings.Contains(p.filtered[p.cursor].title, "├⊞ ") {
		t.Fatalf("folded a1 should show ⊞ in its connector: %q", p.filtered[p.cursor].title)
	}
	if strings.Contains(p.filtered[p.cursor].title, "⊟") {
		t.Fatalf("folded a1 must not also show ⊟: %q", p.filtered[p.cursor].title)
	}
}

// Ctrl+X copies the highlighted entry's full text and keeps /tree open.
func TestTreeCopyHotkeyReturnsFullText(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1")) // a2, "answer two"
	sel, closed, _ := p.Update(ctrlKey('x'))
	if closed || sel == nil {
		t.Fatalf("ctrl+x should return the highlighted row without closing, sel=%v closed=%v", sel, closed)
	}
	if p.treeAction != treeActionCopy {
		t.Fatalf("treeAction = %v, want copy", p.treeAction)
	}
	if p.treeCopyText != "answer two" {
		t.Fatalf("copy text = %q, want full entry text", p.treeCopyText)
	}
}

// Shift+T toggles label timestamps: labeled rows then show their label time before the text.
func TestTreeLabelTimestampToggle(t *testing.T) {
	nodes := actionTree()
	a2 := &nodes[0].Children[1]
	a2.LabelTimestamp = "2024-05-02T11:30:00Z"
	st := &sessionTreeState{nodes: nodes, leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1"))
	want := formatTreeTimestamp(a2.LabelTimestamp)
	if strings.Contains(p.filtered[p.cursor].title, want) {
		t.Fatalf("label time should be hidden by default: %q", p.filtered[p.cursor].title)
	}
	p.Update(tea.KeyPressMsg{Code: 'T', Text: "T", Mod: tea.ModShift})
	if !st.showLabelTimes {
		t.Fatalf("shift+T should enable label timestamps")
	}
	if !strings.Contains(p.filtered[p.cursor].title, "[alt] "+want+" ") {
		t.Fatalf("label row should show label then its time: %q", p.filtered[p.cursor].title)
	}
	if p.query != "" {
		t.Fatalf("shift+T must not type into the query, query = %q", p.query)
	}
}

// Shift+L swaps the tree list for an inline label input seeded with the current label.
func TestTreeShiftLOpensInlineLabelInput(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1")) // a2, labeled "alt"
	sel, closed, _ := p.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	if closed || sel != nil {
		t.Fatalf("shift+L should open the label input in place, sel=%v closed=%v", sel, closed)
	}
	if !p.labelEditing || p.labelInput != "alt" {
		t.Fatalf("label input = (%v, %q), want (true, \"alt\")", p.labelEditing, p.labelInput)
	}
	p.Update(keyRune('!'))
	if p.labelInput != "alt!" {
		t.Fatalf("typed text should go to the label input, got %q", p.labelInput)
	}
	if p.query != "" {
		t.Fatalf("label typing must not reach the search query, query = %q", p.query)
	}
	out := p.View(ThemePalette{})
	if strings.Contains(out, "first question") {
		t.Fatalf("label input should replace the tree list, view still lists rows")
	}
	if !strings.Contains(out, "alt!") {
		t.Fatalf("label input should be drawn, view = %q", out)
	}
}

// Enter saves through the graceful fallback: Pi RPC has no set-label command, so the
// label stays as it was, the notice says so, and /tree stays open on the list.
func TestTreeLabelEnterFallsBackWithNotice(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1"))
	p.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	p.Update(keyRune('x'))
	sel, closed, _ := p.Update(keySpecial(tea.KeyEnter))
	if closed || sel != nil {
		t.Fatalf("label save must not close /tree, sel=%v closed=%v", sel, closed)
	}
	if p.labelEditing {
		t.Fatalf("enter should leave the label input")
	}
	if p.notice != treeLabelNotice {
		t.Fatalf("notice = %q, want label fallback notice", p.notice)
	}
	if st.nodes[0].Children[1].Label != "alt" {
		t.Fatalf("label must not change without an RPC, got %q", st.nodes[0].Children[1].Label)
	}
}

// Esc cancels the label input and returns to the list without typing into the query.
func TestTreeLabelEscCancelsToList(t *testing.T) {
	st := &sessionTreeState{nodes: actionTree(), leafID: "u2"}
	p := newTreePicker(st)
	p.selectID(treeItemID("0.1"))
	p.Update(tea.KeyPressMsg{Code: 'L', Text: "L", Mod: tea.ModShift})
	sel, closed, _ := p.Update(keySpecial(tea.KeyEscape))
	if closed || sel != nil || p.labelEditing {
		t.Fatalf("esc should cancel the label input only, sel=%v closed=%v editing=%v", sel, closed, p.labelEditing)
	}
	if p.query != "" {
		t.Fatalf("esc in label input must not change the query, query = %q", p.query)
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
	if app.picker == nil || !app.picker.labelEditing {
		t.Fatalf("shift+L should open the inline label input and keep /tree open")
	}
	app.Update(keySpecial(tea.KeyEnter))
	if app.picker == nil {
		t.Fatalf("saving a label must keep /tree open")
	}
	if app.picker.notice != treeLabelNotice {
		t.Fatalf("picker notice = %q, want label fallback notice", app.picker.notice)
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

func TestTreePansToKeepDeepSelectionReadable(t *testing.T) {
	st := &sessionTreeState{nodes: deepTree(40), leafID: "n39"}
	p := newTreePicker(st)
	p.SetSize(60, 20)
	p.selectID(p.filtered[len(p.filtered)-1].id)
	if view := ansi.Strip(p.View(ThemePalette{})); !strings.Contains(view, "deep 39") {
		t.Fatalf("the selected entry's text is off the right edge:\n%s", view)
	}
}

func TestTreeShallowSelectionDoesNotPan(t *testing.T) {
	st := &sessionTreeState{nodes: deepTree(3), leafID: "n2"}
	p := newTreePicker(st)
	p.SetSize(60, 20)
	p.selectID(p.filtered[len(p.filtered)-1].id)
	view := ansi.Strip(p.View(ThemePalette{}))
	if !strings.Contains(view, "deep 0") || !strings.Contains(view, "deep 2") {
		t.Fatalf("a shallow tree must not shift:\n%s", view)
	}
}

func TestTreePanReturnsToRoot(t *testing.T) {
	st := &sessionTreeState{nodes: deepTree(40), leafID: "n39"}
	p := newTreePicker(st)
	p.SetSize(60, 20)
	before := ansi.Strip(p.View(ThemePalette{}))
	p.selectID(p.filtered[len(p.filtered)-1].id)
	p.selectID(p.filtered[0].id)
	if after := ansi.Strip(p.View(ThemePalette{})); !strings.Contains(after, "deep 0") || strings.Contains(after, "deep 39") {
		t.Fatalf("moving back to the root should return the list to its start:\n%s", after)
	}
	_ = before
}

// deepTree is a single chain of n user messages: n0 -> n1 -> ... Each step is one level deeper.
func deepTree(n int) []rpc.SessionTreeNode {
	var next []rpc.SessionTreeNode
	for i := n - 1; i >= 0; i-- {
		node := treeMsg(fmt.Sprintf("n%d", i), "user", fmt.Sprintf("deep %d", i), "2024-05-01T10:00:00Z")
		node.Children = next
		next = []rpc.SessionTreeNode{node}
	}
	return next
}

func TestTreePanIgnoresOffScreenWideRows(t *testing.T) {
	// Visible rows are 50 columns wide, so the rendered rows allow a 12-column pan.
	// The off-screen row is far wider; it must not allow a larger pan.
	p := &pickerOverlay{tree: &sessionTreeState{}}
	p.filtered = []pickerItem{{title: strings.Repeat("wide ", 60)}}
	for i := 0; i < 30; i++ {
		p.filtered = append(p.filtered, pickerItem{title: strings.Repeat("x", 50), anchorCol: 30})
	}
	p.cursor = 25
	p.scrollOffset = 20
	if got := p.treeHorizontalScroll(20, 31, 40); got != 12 {
		t.Fatalf("pan = %d, want 12 (limited by the rendered rows, not the off-screen row)", got)
	}
}
