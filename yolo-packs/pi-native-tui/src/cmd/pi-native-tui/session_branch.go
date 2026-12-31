package main

import (
	"errors"
	"strconv"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// Session branching overlays: /tree (read-only inspector over get_tree), /fork
// (picker over get_fork_messages, then fork), and /clone (clone RPC).

// treeReadOnlyNotice is shown after Enter on a /tree entry. /tree never mutates
// the session because Pi RPC does not yet expose in-place leaf navigation.
const treeReadOnlyNotice = "/tree is read-only: in-place branch navigation is not yet exposed over Pi RPC; use /fork to branch from a user message"

// treeLabelNotice is shown after saving the Shift+L label input. Pi RPC has no
// set-label command, so the label input is accepted but the label is not saved.
const treeLabelNotice = "/tree label editing is not yet exposed over Pi RPC; the label was not saved"

// treeCopiedNotice is shown after Ctrl+X copies the highlighted /tree entry.
const treeCopiedNotice = "Copied entry text"

// treeFilterMode selects which tree entries /tree shows. Ctrl+O cycles forward
// and Shift+Ctrl+O cycles backward in Pi core's order; Ctrl+D/T/U/L/A select or
// toggle a single filter.
type treeFilterMode int

const (
	treeFilterDefault treeFilterMode = iota
	treeFilterNoTools
	treeFilterUserOnly
	treeFilterLabeledOnly
	treeFilterAll
	treeFilterCount
)

func (m treeFilterMode) String() string {
	switch m {
	case treeFilterNoTools:
		return "no-tools"
	case treeFilterUserOnly:
		return "user-only"
	case treeFilterLabeledOnly:
		return "labeled-only"
	case treeFilterAll:
		return "all"
	default:
		return "default"
	}
}

func (m treeFilterMode) next() treeFilterMode {
	return (m + 1) % treeFilterCount
}

func (m treeFilterMode) prev() treeFilterMode {
	return (m + treeFilterCount - 1) % treeFilterCount
}

// treeAction records the last request made on /tree so the app can act on it.
type treeAction int

const (
	treeActionBranch treeAction = iota
	treeActionCopy
)

// sessionTreeState backs a /tree overlay. It keeps the raw forest so the
// filter mode and folds can change without another RPC round trip.
type sessionTreeState struct {
	nodes  []rpc.SessionTreeNode
	leafID string
	mode   treeFilterMode
	// folded holds the path keys of collapsed nodes. Changing the filter clears it.
	folded map[string]bool
	// showLabelTimes (Shift+T) shows each label's timestamp before its text.
	showLabelTimes bool
}

// treeRow is one visible line of the flattened tree.
type treeRow struct {
	key      string
	entry    rpc.SessionTreeEntry
	depth    int
	last     bool
	active   bool
	foldable bool
	folded   bool
	// parent is the key of the nearest visible ancestor row, or "" for a root.
	parent  string
	text    string
	full    string
	label   string
	labelTS string
	ts      string
	search  string
}

// treeNodeVisible reports whether a node passes the filter mode. The default
// mode hides bookkeeping entries; no-tools also hides tool results; user-only
// keeps user messages; labeled-only keeps labeled nodes; all keeps everything.
func treeNodeVisible(n rpc.SessionTreeNode, mode treeFilterMode) bool {
	switch mode {
	case treeFilterAll:
		return true
	case treeFilterUserOnly:
		return n.Entry.Type == "message" && n.Entry.Message != nil && n.Entry.Message.Role == "user"
	case treeFilterLabeledOnly:
		return n.Label != ""
	case treeFilterNoTools:
		return !treeBookkeepingEntry(n.Entry) && !(n.Entry.Type == "message" && n.Entry.Message != nil && n.Entry.Message.Role == "toolResult")
	default:
		return !treeBookkeepingEntry(n.Entry)
	}
}

// treeBookkeepingEntry reports whether an entry is settings or bookkeeping that
// the default view hides.
func treeBookkeepingEntry(e rpc.SessionTreeEntry) bool {
	switch e.Type {
	case "label", "custom", "model_change", "thinking_level_change",
		"context_limit_change", "context_edit", "session_info":
		return true
	}
	return false
}

// describeTreeEntry returns a one-line summary of a tree entry.
func describeTreeEntry(e rpc.SessionTreeEntry) string {
	if e.Type != "message" || e.Message == nil {
		return "[" + e.Type + "]"
	}
	role := "message"
	switch e.Message.Role {
	case "user":
		role = "you"
	case "assistant":
		role = "assistant"
	case "toolResult":
		role = "tool"
	case "bashExecution":
		role = "bash"
	case "":
	default:
		role = e.Message.Role
	}
	text := firstLineOf(e.Message.Text())
	if text == "" {
		text = "(no text)"
	}
	return role + ": " + text
}

// firstLineOf returns the first non-empty line, trimmed and rune-truncated.
func firstLineOf(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexAny(s, "\r\n"); i >= 0 {
		s = strings.TrimSpace(s[:i])
	}
	const maxRunes = 100
	if r := []rune(s); len(r) > maxRunes {
		return string(r[:maxRunes-1]) + "…"
	}
	return s
}

// formatTreeTimestamp shortens an RFC 3339 timestamp; unparsable input is returned as-is.
func formatTreeTimestamp(ts string) string {
	t, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return ts
	}
	return t.Local().Format("2006-01-02 15:04")
}

// hasVisibleDescendant reports whether any node under nodes passes the filter.
// A node with such a descendant can be folded.
func hasVisibleDescendant(nodes []rpc.SessionTreeNode, mode treeFilterMode) bool {
	for i := range nodes {
		if treeNodeVisible(nodes[i], mode) || hasVisibleDescendant(nodes[i].Children, mode) {
			return true
		}
	}
	return false
}

// flattenSessionTree turns the forest into visible rows in depth-first order.
// Hidden nodes do not add depth, so their visible children attach to the
// nearest visible ancestor's level. Children of folded rows are omitted.
func flattenSessionTree(st *sessionTreeState) []treeRow {
	if st == nil {
		return nil
	}
	var rows []treeRow
	var walk func(nodes []rpc.SessionTreeNode, depth int, prefix, parent string)
	walk = func(nodes []rpc.SessionTreeNode, depth int, prefix, parent string) {
		for i := range nodes {
			n := &nodes[i]
			key := strconv.Itoa(i)
			if prefix != "" {
				key = prefix + "." + key
			}
			childDepth := depth
			childParent := parent
			if treeNodeVisible(*n, st.mode) {
				text := describeTreeEntry(n.Entry)
				folded := st.folded[key]
				rows = append(rows, treeRow{
					key:      key,
					entry:    n.Entry,
					depth:    depth,
					last:     !hasVisibleDescendant(nodes[i+1:], st.mode),
					active:   n.Entry.ID != "" && n.Entry.ID == st.leafID,
					foldable: hasVisibleDescendant(n.Children, st.mode),
					folded:   folded,
					parent:   parent,
					text:     text,
					full:     fullTreeEntryText(n.Entry),
					label:    n.Label,
					labelTS:  formatTreeTimestamp(n.LabelTimestamp),
					ts:       formatTreeTimestamp(n.Entry.Timestamp),
					search:   strings.Join([]string{text, n.Label, n.Entry.Type}, " "),
				})
				if folded {
					continue
				}
				childDepth = depth + 1
				childParent = key
			}
			walk(n.Children, childDepth, key, childParent)
		}
	}
	walk(st.nodes, 0, "", "")
	return rows
}

// fullTreeEntryText is the untruncated text Ctrl+X copies: a message's text, or
// the one-line description for entries that carry no message text.
func fullTreeEntryText(e rpc.SessionTreeEntry) string {
	if e.Type == "message" && e.Message != nil {
		if text := strings.TrimSpace(e.Message.Text()); text != "" {
			return text
		}
	}
	return describeTreeEntry(e)
}

// treeSegmentStart is Pi Core's branch-segment move, over the visible rows. Up
// walks toward the root and stops at the first segment start (the first row of
// a branch point's child) that comes before idx; with none, it stops at the
// root. Down follows single children and stops at the first child of the next
// branch point, or stays on the last row when nothing branches below.
func treeSegmentStart(rows []treeRow, idx int, up bool) int {
	index := make(map[string]int, len(rows))
	kids := make(map[string][]int, len(rows))
	for i, r := range rows {
		index[r.key] = i
		kids[r.parent] = append(kids[r.parent], i)
	}
	cur := idx
	if !up {
		for {
			children := kids[rows[cur].key]
			switch {
			case len(children) == 0:
				return cur
			case len(children) > 1:
				return children[0]
			default:
				cur = children[0]
			}
		}
	}
	for {
		parent := rows[cur].parent
		if parent == "" {
			return cur
		}
		if len(kids[parent]) > 1 && cur < idx {
			return cur
		}
		cur = index[parent]
	}
}

// treeItemID is the picker id for a flattened row, so selection survives rebuilds.
func treeItemID(key string) string {
	return "tree-" + key
}

// buildTreePickerItems converts the visible tree rows into picker items. The
// title carries the active-leaf marker, the fold glyph (⊞ folded, ⊟ foldable)
// in the branch connector, and the label (with its time when Shift+T is on);
// the description carries the timestamp.
func buildTreePickerItems(st *sessionTreeState) []pickerItem {
	rows := flattenSessionTree(st)
	items := make([]pickerItem, 0, len(rows))
	for _, r := range rows {
		marker := "  "
		if r.active {
			marker = "● "
		}
		glyph := "─"
		switch {
		case r.folded:
			glyph = "⊞"
		case r.foldable:
			glyph = "⊟"
		}
		var gutter string
		if r.depth == 0 {
			gutter = "  "
			if r.folded || r.foldable {
				gutter = glyph + " "
			}
		} else {
			gutter = strings.Repeat("  ", r.depth-1)
			if r.last {
				gutter += "└" + glyph + " "
			} else {
				gutter += "├" + glyph + " "
			}
		}
		title := marker + gutter
		anchorCol := lipgloss.Width(title)
		if r.label != "" {
			title += "[" + r.label + "] "
			if st.showLabelTimes && r.labelTS != "" {
				title += r.labelTS + " "
			}
		}
		title += r.text
		desc := r.ts
		if r.active {
			desc = strings.TrimSpace(desc + " · active leaf")
		}
		items = append(items, pickerItem{
			id:        treeItemID(r.key),
			title:     title,
			desc:      desc,
			filterVal: r.search + " " + r.label,
			anchorCol: anchorCol,
		})
	}
	return items
}

func treeOverlayTitle(mode treeFilterMode) string {
	return "Session Tree · " + mode.String()
}

// rebuildTree re-flattens the /tree rows and keeps the row keyed by keepKey
// highlighted when it is still visible. The search query is preserved.
func (p *pickerOverlay) rebuildTree(keepKey string) {
	p.title = treeOverlayTitle(p.tree.mode)
	if p.tree.showLabelTimes {
		p.title += " · label time"
	}
	p.SetItems(buildTreePickerItems(p.tree))
	if keepKey != "" {
		p.selectID(treeItemID(keepKey))
	}
}

// treeLeafKey returns the path key of the node matching st.leafID, or "".
func treeLeafKey(st *sessionTreeState) string {
	if st == nil || st.leafID == "" {
		return ""
	}
	var found string
	var walk func(nodes []rpc.SessionTreeNode, prefix string) bool
	walk = func(nodes []rpc.SessionTreeNode, prefix string) bool {
		for i := range nodes {
			key := strconv.Itoa(i)
			if prefix != "" {
				key = prefix + "." + key
			}
			if nodes[i].Entry.ID == st.leafID {
				found = key
				return true
			}
			if walk(nodes[i].Children, key) {
				return true
			}
		}
		return false
	}
	walk(st.nodes, "")
	return found
}

// treeNearestVisibleKey mirrors Pi Core's findNearestVisibleIndex: starting at
// targetKey (or st.leafID when empty), it walks up the ancestor chain until it
// hits a currently visible row, falling back to the newest (last) visible row.
func treeNearestVisibleKey(st *sessionTreeState, targetKey string) string {
	rows := flattenSessionTree(st)
	if len(rows) == 0 {
		return ""
	}
	visible := make(map[string]bool, len(rows))
	for _, r := range rows {
		visible[r.key] = true
	}
	cur := targetKey
	if cur == "" {
		cur = treeLeafKey(st)
	}
	for cur != "" {
		if visible[cur] {
			return cur
		}
		dot := strings.LastIndexByte(cur, '.')
		if dot < 0 {
			break
		}
		cur = cur[:dot]
	}
	return rows[len(rows)-1].key
}

// setTreeFilter switches the /tree filter. Folds are cleared, as in Pi core.
func (p *pickerOverlay) setTreeFilter(mode treeFilterMode) {
	if p.tree == nil {
		return
	}
	prevKey := strings.TrimPrefix(p.highlightedID(), treeItemID(""))
	p.tree.mode = mode
	p.tree.folded = nil
	keepKey := treeNearestVisibleKey(p.tree, prevKey)
	p.rebuildTree(keepKey)
}

// toggleTreeFilter selects mode, or returns to the default filter when mode is
// already active. This is the Ctrl+T/U/L/A behavior.
func (p *pickerOverlay) toggleTreeFilter(mode treeFilterMode) {
	if p.tree == nil {
		return
	}
	if p.tree.mode == mode {
		mode = treeFilterDefault
	}
	p.setTreeFilter(mode)
}

// cycleTreeFilter advances the /tree filter mode and rebuilds the visible rows.
// The search query is preserved.
func (p *pickerOverlay) cycleTreeFilter(forward bool) {
	if p.tree == nil {
		return
	}
	if forward {
		p.setTreeFilter(p.tree.mode.next())
	} else {
		p.setTreeFilter(p.tree.mode.prev())
	}
}

// highlightedTreeRow returns the full-tree row under the cursor, if any.
func (p *pickerOverlay) highlightedTreeRow(rows []treeRow) (int, bool) {
	id := p.highlightedID()
	for i, r := range rows {
		if treeItemID(r.key) == id {
			return i, true
		}
	}
	return 0, false
}

// treeFoldOrUp implements Left (and ctrl/alt+left, as in Pi Core): fold the
// highlighted node when it can fold and is open, otherwise move to the
// previous branch segment start.
func (p *pickerOverlay) treeFoldOrUp() {
	rows := flattenSessionTree(p.tree)
	idx, ok := p.highlightedTreeRow(rows)
	if !ok {
		return
	}
	cur := rows[idx]
	if cur.foldable && !cur.folded {
		if p.tree.folded == nil {
			p.tree.folded = map[string]bool{}
		}
		p.tree.folded[cur.key] = true
		p.rebuildTree(cur.key)
		return
	}
	p.selectID(treeItemID(rows[treeSegmentStart(rows, idx, true)].key))
}

// treeUnfoldOrDown implements Right (and ctrl/alt+right, as in Pi Core): unfold
// the highlighted node when it is folded, otherwise move to the next branch
// segment start.
func (p *pickerOverlay) treeUnfoldOrDown() {
	rows := flattenSessionTree(p.tree)
	idx, ok := p.highlightedTreeRow(rows)
	if !ok {
		return
	}
	cur := rows[idx]
	if cur.folded {
		delete(p.tree.folded, cur.key)
		p.rebuildTree(cur.key)
		return
	}
	p.selectID(treeItemID(rows[treeSegmentStart(rows, idx, false)].key))
}

// startTreeLabelEdit opens the inline label input (Shift+L) for the highlighted
// row, seeded with its current label. The label input replaces the list.
func (p *pickerOverlay) startTreeLabelEdit() {
	rows := flattenSessionTree(p.tree)
	idx, ok := p.highlightedTreeRow(rows)
	if !ok {
		return
	}
	p.labelEditing = true
	p.labelInput = rows[idx].label
	p.notice = ""
}

// toggleTreeLabelTimes flips the label timestamps (Shift+T) and keeps the row
// under the cursor highlighted.
func (p *pickerOverlay) toggleTreeLabelTimes() {
	rows := flattenSessionTree(p.tree)
	keep := ""
	if idx, ok := p.highlightedTreeRow(rows); ok {
		keep = rows[idx].key
	}
	p.tree.showLabelTimes = !p.tree.showLabelTimes
	p.rebuildTree(keep)
}

// copyHighlightedTreeEntry selects the highlighted row for the app to copy
// (Ctrl+X). The picker stays open; the app reads treeCopyText from the
// selection. An empty row reports nothing to copy.
func (p *pickerOverlay) copyHighlightedTreeEntry() (*pickerItem, bool) {
	rows := flattenSessionTree(p.tree)
	idx, ok := p.highlightedTreeRow(rows)
	if !ok || rows[idx].full == "" || p.cursor < 0 || p.cursor >= len(p.filtered) {
		p.notice = "Nothing to copy"
		return nil, true
	}
	p.treeCopyText = rows[idx].full
	p.treeAction = treeActionCopy
	sel := p.filtered[p.cursor]
	return &sel, true
}

// handleTreeKey runs the /tree-only hotkeys. It reports whether the key was
// consumed. Enter and Ctrl+X return the highlighted row for the app; the other
// keys act on the overlay itself.
func (p *pickerOverlay) handleTreeKey(key string) (*pickerItem, bool) {
	switch {
	case pickerHit(p.kb, key, "app.tree.filter.default", "ctrl+d"):
		p.setTreeFilter(treeFilterDefault)
	case pickerHit(p.kb, key, "app.tree.filter.noTools", "ctrl+t"):
		p.toggleTreeFilter(treeFilterNoTools)
	case pickerHit(p.kb, key, "app.tree.filter.userOnly", "ctrl+u"):
		p.toggleTreeFilter(treeFilterUserOnly)
	case pickerHit(p.kb, key, "app.tree.filter.labeledOnly", "ctrl+l"):
		p.toggleTreeFilter(treeFilterLabeledOnly)
	case pickerHit(p.kb, key, "app.tree.filter.all", "ctrl+a"):
		p.toggleTreeFilter(treeFilterAll)
	case key == "left" || pickerHit(p.kb, key, "app.tree.foldOrUp", "ctrl+left", "alt+left"):
		p.treeFoldOrUp()
	case key == "right" || pickerHit(p.kb, key, "app.tree.unfoldOrDown", "ctrl+right", "alt+right"):
		p.treeUnfoldOrDown()
	case pickerHit(p.kb, key, "app.tree.editLabel", "L", "shift+l"):
		p.startTreeLabelEdit()
	case pickerHit(p.kb, key, "app.tree.toggleLabelTimestamp", "T", "shift+t"):
		p.toggleTreeLabelTimes()
	case pickerHit(p.kb, key, "app.message.copy", "ctrl+x"):
		return p.copyHighlightedTreeEntry()
	default:
		return nil, false
	}
	return nil, true
}

// buildForkPickerItems lists selectable user messages. The entry id is kept on
// the item so Enter can fork from it.
func buildForkPickerItems(msgs []rpc.ForkMessage) []pickerItem {
	items := make([]pickerItem, 0, len(msgs))
	for _, m := range msgs {
		items = append(items, pickerItem{
			id:        m.EntryID,
			title:     firstLineOf(m.Text),
			filterVal: m.Text,
		})
	}
	return items
}

// forkDoneMsg carries the outcome of an RPC fork.
type forkDoneMsg struct {
	text      string
	cancelled bool
	err       error
}

// cloneDoneMsg carries the outcome of an RPC clone. cloned is true once clone
// succeeded, so a later state refresh error is not reported as a clone failure.
type cloneDoneMsg struct {
	state     rpc.SessionState
	cloned    bool
	cancelled bool
	err       error
}

var errRPCNotConnected = errors.New("RPC client not connected")

// reloadSessionTranscriptCmd re-reads state and messages after a fork and
// rebuilds the transcript from the new session.
func (a *App) reloadSessionTranscriptCmd(notice string) tea.Cmd {
	a.mu.Lock()
	ctx := a.callCtxLocked()
	client := a.cfg.Client
	a.mu.Unlock()
	return func() tea.Msg {
		if client == nil {
			return sessionHydratedMsg{err: errRPCNotConnected}
		}
		st, err := client.GetState(ctx)
		if err != nil {
			return sessionHydratedMsg{err: err}
		}
		msgs, err := client.GetTranscriptMessages(ctx)
		if err != nil {
			// Keep the current transcript when the new one cannot be read.
			return sessionHydratedMsg{err: err}
		}
		return sessionHydratedMsg{state: st, messages: msgs, notice: notice, reset: true}
	}
}

// handleForkDone applies a finished fork. A cancelled fork leaves the
// transcript untouched; a successful one prefills the returned text and reloads.
func (a *App) handleForkDone(m forkDoneMsg) tea.Cmd {
	a.mu.Lock()
	if m.err != nil {
		a.notifyText = "Fork failed: " + m.err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return nil
	}
	if m.cancelled {
		a.notifyText = "Fork cancelled"
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return nil
	}
	if m.text != "" {
		prevH := a.editor.Height()
		a.editor.SetText(m.text)
		if a.editor.Height() != prevH {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
	}
	a.notifyText = "Forked session: edit the prompt and send it to continue"
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	text := m.text
	a.mu.Unlock()
	if text != "" {
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})
	}
	return a.reloadSessionTranscriptCmd("Forked session")
}

// forkCmd runs the fork RPC for an entry chosen in the /fork picker.
func (a *App) forkCmd(entryID string) tea.Cmd {
	a.mu.Lock()
	ctx := a.callCtxLocked()
	client := a.cfg.Client
	a.mu.Unlock()
	return func() tea.Msg {
		if client == nil {
			return forkDoneMsg{err: errRPCNotConnected}
		}
		res, err := client.Fork(ctx, entryID)
		if err != nil {
			return forkDoneMsg{err: err}
		}
		if !res.Cancelled {
			a.invalidateCompactionQueueForSessionChange()
		}
		return forkDoneMsg{text: res.Text, cancelled: res.Cancelled}
	}
}

// cloneCmd runs the clone RPC and then refreshes sessionState with get_state.
func (a *App) cloneCmd() tea.Cmd {
	a.mu.Lock()
	ctx := a.callCtxLocked()
	client := a.cfg.Client
	a.mu.Unlock()
	return func() tea.Msg {
		if client == nil {
			return cloneDoneMsg{err: errRPCNotConnected}
		}
		res, err := client.Clone(ctx)
		if err != nil {
			return cloneDoneMsg{err: err}
		}
		if res.Cancelled {
			return cloneDoneMsg{cancelled: true}
		}
		a.invalidateCompactionQueueForSessionChange()
		st, err := client.GetState(ctx)
		return cloneDoneMsg{state: st, cloned: true, err: err}
	}
}

// handleCloneDone applies a finished clone to the UI.
func (a *App) handleCloneDone(m cloneDoneMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case m.cancelled:
		a.notifyText = "Clone cancelled"
	case m.err != nil && !m.cloned:
		a.notifyText = "Clone failed: " + m.err.Error()
	case m.err != nil:
		a.notifyText = "Cloned session, but state refresh failed: " + m.err.Error()
	default:
		a.invalidateCompactionQueueForSessionChangeLocked()
		a.sessionState = m.state
		a.notifyText = "Cloned session"
		a.redrawWelcomeHeaderLocked()
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}
