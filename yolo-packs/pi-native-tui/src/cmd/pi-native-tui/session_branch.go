package main

import (
	"errors"
	"fmt"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// Session branching overlays: /tree (read-only inspector over get_tree), /fork
// (picker over get_fork_messages, then fork), and /clone (clone RPC).

// treeReadOnlyNotice is shown after Enter on a /tree entry. /tree never mutates
// the session because Pi RPC does not yet expose in-place leaf navigation.
const treeReadOnlyNotice = "/tree is read-only: in-place branch navigation is not yet exposed over Pi RPC; use /fork to branch from a user message"

// treeFilterMode selects which tree entries /tree shows. Ctrl+O cycles forward
// and Shift+Ctrl+O cycles backward, matching Pi core's tree filter bindings.
type treeFilterMode int

const (
	treeFilterDefault treeFilterMode = iota
	treeFilterUserOnly
	treeFilterAll
	treeFilterCount
)

func (m treeFilterMode) String() string {
	switch m {
	case treeFilterUserOnly:
		return "user-only"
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

// sessionTreeState backs a /tree overlay. It keeps the raw forest so the
// filter mode can be changed without another RPC round trip.
type sessionTreeState struct {
	nodes  []rpc.SessionTreeNode
	leafID string
	mode   treeFilterMode
}

// treeRow is one visible line of the flattened tree.
type treeRow struct {
	depth  int
	last   bool
	active bool
	text   string
	label  string
	ts     string
	search string
}

// treeNodeVisible reports whether a node passes the filter mode. The default
// mode hides bookkeeping entries; user-only keeps user messages; all keeps everything.
func treeNodeVisible(n rpc.SessionTreeNode, mode treeFilterMode) bool {
	switch mode {
	case treeFilterAll:
		return true
	case treeFilterUserOnly:
		return n.Entry.Type == "message" && n.Entry.Message != nil && n.Entry.Message.Role == "user"
	default:
		switch n.Entry.Type {
		case "label", "custom", "model_change", "thinking_level_change",
			"context_limit_change", "usage", "context_edit", "session_info":
			return false
		}
		return true
	}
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

// flattenSessionTree turns the forest into visible rows in depth-first order.
// Hidden nodes do not add depth, so their visible children attach to the
// nearest visible ancestor's level.
func flattenSessionTree(st *sessionTreeState) []treeRow {
	var rows []treeRow
	var walk func(nodes []rpc.SessionTreeNode, depth int)
	walk = func(nodes []rpc.SessionTreeNode, depth int) {
		for i := range nodes {
			n := &nodes[i]
			childDepth := depth
			if treeNodeVisible(*n, st.mode) {
				text := describeTreeEntry(n.Entry)
				rows = append(rows, treeRow{
					depth:  depth,
					last:   i == len(nodes)-1,
					active: n.Entry.ID != "" && n.Entry.ID == st.leafID,
					text:   text,
					label:  n.Label,
					ts:     formatTreeTimestamp(n.Entry.Timestamp),
					search: strings.Join([]string{text, n.Label, n.Entry.Type}, " "),
				})
				childDepth = depth + 1
			}
			walk(n.Children, childDepth)
		}
	}
	walk(st.nodes, 0)
	return rows
}

// buildTreePickerItems converts the visible tree rows into picker items. The
// title carries the active-leaf marker, branch connectors, and label; the
// description carries the timestamp.
func buildTreePickerItems(st *sessionTreeState) []pickerItem {
	rows := flattenSessionTree(st)
	items := make([]pickerItem, 0, len(rows))
	for i, r := range rows {
		marker := "  "
		if r.active {
			marker = "● "
		}
		indent := ""
		if r.depth > 0 {
			indent = strings.Repeat("  ", r.depth-1)
			if r.last {
				indent += "└─ "
			} else {
				indent += "├─ "
			}
		}
		title := marker + indent + r.text
		if r.label != "" {
			title += " [" + r.label + "]"
		}
		desc := r.ts
		if r.active {
			desc = strings.TrimSpace(desc + " · active leaf")
		}
		items = append(items, pickerItem{
			id:        fmt.Sprintf("tree-%d", i),
			title:     title,
			desc:      desc,
			filterVal: r.search + " " + r.label,
		})
	}
	return items
}

func treeOverlayTitle(mode treeFilterMode) string {
	return "Session Tree · " + mode.String()
}

// cycleTreeFilter advances the /tree filter mode and rebuilds the visible rows.
// The search query is preserved.
func (p *pickerOverlay) cycleTreeFilter(forward bool) {
	if p.tree == nil {
		return
	}
	if forward {
		p.tree.mode = p.tree.mode.next()
	} else {
		p.tree.mode = p.tree.mode.prev()
	}
	p.title = treeOverlayTitle(p.tree.mode)
	p.SetItems(buildTreePickerItems(p.tree))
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
		msgs, err := client.GetMessages(ctx)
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
		a.sessionState = m.state
		a.notifyText = "Cloned session"
		a.redrawWelcomeHeaderLocked()
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}
