package main

import (
	"context"
	"errors"
	"fmt"
	"strings"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// Quick session slash commands run locally in the TUI and call existing Pi RPC
// commands. Their results come back as quickSessionMsg so the Bubble Tea loop
// stays the only writer of App state.

type quickSessionKind string

const (
	quickCopy    quickSessionKind = "copy"
	quickName    quickSessionKind = "name"
	quickSession quickSessionKind = "session"
	quickExport  quickSessionKind = "export"
)

// quickSessionMsg carries the outcome of one quick session RPC. failure is the
// notice prefix used when err is set.
type quickSessionMsg struct {
	kind    quickSessionKind
	text    string
	name    string
	stats   rpc.SessionStats
	path    string
	err     error
	failure string
}

var quickSessionSlashWords = map[string]bool{
	"/copy":    true,
	"/name":    true,
	"/session": true,
	"/export":  true,
	"/quit":    true,
	"/hotkeys": true,
}

// parseQuickSessionCommand splits an editor line such as "/name New title" into
// the command name ("name") and its trimmed argument. ok is false for any other line.
func parseQuickSessionCommand(line string) (name, arg string, ok bool) {
	word := line
	if i := strings.IndexAny(line, " \t"); i >= 0 {
		word, arg = line[:i], strings.TrimSpace(line[i:])
	}
	if !quickSessionSlashWords[word] {
		return "", "", false
	}
	return word[1:], arg, true
}

// runQuickSessionCommand starts a quick session command. The caller must not
// hold a.mu. Local commands (/quit, /hotkeys, bare /name) finish here; RPC-backed
// ones return a command that yields a quickSessionMsg.
func (a *App) runQuickSessionCommand(name, arg string) tea.Cmd {
	switch name {
	case "quit":
		return tea.Quit

	case "hotkeys":
		a.mu.Lock()
		a.infoPanel = newHotkeysPanel(a.kb)
		a.mu.Unlock()
		return nil

	case "name":
		if arg == "" {
			a.mu.Lock()
			if current := a.sessionState.SessionName; current != "" {
				a.notifyText = "Session name: " + current
			} else {
				a.notifyText = "Usage: /name <title>"
			}
			a.mu.Unlock()
			return nil
		}
		return a.quickRPC(quickName, "Rename failed: ", func(ctx context.Context, c *rpc.Client) quickSessionMsg {
			if err := c.SetSessionName(ctx, arg); err != nil {
				return quickSessionMsg{kind: quickName, err: err, failure: "Rename failed: "}
			}
			return quickSessionMsg{kind: quickName, name: arg}
		})

	case "copy":
		return a.quickRPC(quickCopy, "Copy failed: ", func(ctx context.Context, c *rpc.Client) quickSessionMsg {
			text, err := c.GetLastAssistantText(ctx)
			return quickSessionMsg{kind: quickCopy, text: text, err: err, failure: "Copy failed: "}
		})

	case "session":
		return a.quickRPC(quickSession, "Session stats unavailable: ", func(ctx context.Context, c *rpc.Client) quickSessionMsg {
			stats, err := c.GetSessionStats(ctx)
			return quickSessionMsg{kind: quickSession, stats: stats, err: err, failure: "Session stats unavailable: "}
		})

	case "export":
		return a.quickRPC(quickExport, "Export failed: ", func(ctx context.Context, c *rpc.Client) quickSessionMsg {
			path, err := c.ExportHTML(ctx, arg)
			return quickSessionMsg{kind: quickExport, path: path, err: err, failure: "Export failed: "}
		})
	}
	return nil
}

// quickRPC wraps fn in a command that runs against the connected client. A
// missing client becomes an error message instead of a panic.
func (a *App) quickRPC(kind quickSessionKind, failure string, fn func(context.Context, *rpc.Client) quickSessionMsg) tea.Cmd {
	a.mu.Lock()
	ctx := a.callCtxLocked()
	a.mu.Unlock()
	client := a.cfg.Client
	return func() tea.Msg {
		if client == nil {
			return quickSessionMsg{kind: kind, err: errors.New("RPC client not connected"), failure: failure}
		}
		return fn(ctx, client)
	}
}

// handleQuickSessionMsg applies a finished quick session RPC to the UI. It
// returns a follow-up command only for /copy, which writes the clipboard.
func (a *App) handleQuickSessionMsg(m quickSessionMsg) tea.Cmd {
	a.mu.Lock()
	defer a.mu.Unlock()

	if m.err != nil {
		a.notifyText = m.failure + m.err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return nil
	}

	var clipboard tea.Cmd
	switch m.kind {
	case quickCopy:
		if m.text == "" {
			a.notifyText = "No assistant message to copy"
		} else {
			a.notifyText = "Copied last assistant message"
			clipboard = tea.SetClipboard(m.text)
		}
	case quickName:
		a.sessionState.SessionName = m.name
		a.notifyText = "Session named: " + m.name
	case quickSession:
		a.infoPanel = newSessionStatsPanel(a.sessionState.SessionName, m.stats)
	case quickExport:
		a.notifyText = "Exported session: " + m.path
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	return clipboard
}

// infoPanel is a dismissible, scrollable overlay (Esc or q closes it).
type infoPanel struct {
	title  string
	lines  []string
	offset int
}

func newSessionStatsPanel(sessionName string, s rpc.SessionStats) *infoPanel {
	display := sessionName
	if display == "" {
		display = "(unnamed)"
	}
	id := s.SessionID
	if id == "" {
		id = "(none)"
	}
	file := s.SessionFile
	if file == "" {
		file = "(not saved)"
	}
	return &infoPanel{
		title: "Session",
		lines: []string{
			"Name: " + display,
			"ID: " + id,
			"File: " + file,
			"",
			fmt.Sprintf("Messages: %d (user %d, assistant %d)", s.TotalMessages, s.UserMessages, s.AssistantMessages),
			fmt.Sprintf("Tool calls: %d, tool results: %d", s.ToolCalls, s.ToolResults),
			"",
			fmt.Sprintf("Tokens: %d total (input %d, output %d)", s.Tokens.Total, s.Tokens.Input, s.Tokens.Output),
			fmt.Sprintf("Cache read: %d", s.Tokens.CacheRead),
			fmt.Sprintf("Cache write: %d", s.Tokens.CacheWrite),
			fmt.Sprintf("Cost: $%.4f", s.Cost),
		},
	}
}

// hotkeyGroup is one heading and its bindings on the /hotkeys overlay.
type hotkeyGroup struct {
	heading  string
	bindings []hotkeyRow
}

// hotkeyRow is one overlay line. When action is set, its key column is the
// live resolved binding for that action from <agentDir>/keybindings.json;
// otherwise keys is shown verbatim (keys handled outside the action table).
type hotkeyRow struct {
	keys   string
	desc   string
	action string
}

// hotkeyGroups lists the keys handled by handleKeyPress, handleEditorKey, and
// handleInfoPanelKey. Keep it in step with those switches.
var hotkeyGroups = []hotkeyGroup{
	{"Session", []hotkeyRow{
		{keys: "Enter", desc: "Send prompt or run slash command"},
		{desc: "Clear, abort turn, or quit when idle", action: kbClear},
		{desc: "Quit when the editor is empty", action: kbExit},
		{desc: "Open the model picker", action: kbModelSelect},
		{desc: "Cycle model forward", action: kbModelCycleForward},
		{desc: "Cycle model backward", action: kbModelCycleBackward},
		{desc: "Copy selection or last assistant message", action: kbMessageCopy},
		{desc: "Send follow-up message", action: kbMessageFollowUp},
		{desc: "Interrupt and send now (or send queued)", action: kbMessageSendNow},
		{desc: "Move the running bash command to background", action: kbToolsBackground},
		{desc: "Restore queued messages", action: kbMessageDequeue},
		{desc: "Cancel the turn", action: kbInterrupt},
	}},
	{"Editor and commands", []hotkeyRow{
		{keys: "/", desc: "Open slash-command autocomplete"},
		{keys: "@", desc: "Complete workspace file paths"},
		{keys: "Tab", desc: "Accept highlighted completion"},
		{keys: "Up / Ctrl+P", desc: "Previous completion"},
		{keys: "Down / Ctrl+N", desc: "Next completion"},
		{keys: "Esc", desc: "Close autocomplete"},
		{desc: "Open external editor", action: kbEditorExternal},
		{desc: "Paste clipboard image", action: kbClipboardPasteImage},
	}},
	{"Navigation", []hotkeyRow{
		{desc: "Jump to previous prompt", action: kbAltPreviousPrompt},
		{desc: "Jump to next prompt", action: kbAltNextPrompt},
		{desc: "Search transcript", action: kbAltSearch},
		{keys: "End", desc: "Jump to newest output (empty editor)"},
	}},
	{"Activity", []hotkeyRow{
		{desc: "Cycle activity detail", action: kbToolsExpand},
		{desc: "Toggle inspect mode", action: kbToolsInspect},
		{desc: "Show head-tail activity", action: kbToolsCollapseAll},
		{desc: "Show full activity", action: kbToolsExpandAll},
		{desc: "Toggle thinking blocks", action: kbThinkingToggle},
		{desc: "Cycle thinking level", action: kbThinkingCycle},
	}},
	{"Display", []hotkeyRow{
		{keys: "Alt+M", desc: "Toggle mouse capture (native selection)"},
		{keys: "Drag", desc: "Select transcript text to copy"},
	}},
	{"Overlay", []hotkeyRow{
		{keys: "Up / Down, PgUp / PgDn", desc: "Scroll this overlay"},
		{keys: "Esc / q", desc: "Close this overlay"},
	}},
}

func newHotkeysPanel(kb *keybindingTable) *infoPanel {
	if kb == nil {
		kb = kbFallbackTable
	}
	var lines []string
	for i, g := range hotkeyGroups {
		if i > 0 {
			lines = append(lines, "")
		}
		lines = append(lines, g.heading)
		for _, r := range g.bindings {
			keys := r.keys
			if r.action != "" {
				keys = kb.label(r.action)
			}
			lines = append(lines, fmt.Sprintf("  %-28s %s", keys, r.desc))
		}
	}
	return &infoPanel{title: "Keyboard shortcuts", lines: lines}
}

// handleInfoPanelKey routes keys while an info panel is open. The caller holds
// no lock.
func (a *App) handleInfoPanelKey(msg tea.KeyPressMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	p := a.infoPanel
	if p == nil {
		return
	}
	switch msg.String() {
	case "esc", "q":
		a.infoPanel = nil
	case "up", "k":
		p.offset--
	case "down", "j":
		p.offset++
	case "pgup":
		p.offset -= 8
	case "pgdown":
		p.offset += 8
	case "home":
		p.offset = 0
	case "end":
		p.offset = len(p.lines)
	}
}

// View renders the panel centered by the caller. It clamps the scroll offset to
// the rows that fit in a window of rows terminal lines.
func (p *infoPanel) View(pal ThemePalette, cols, rows int) string {
	width := minInt(maxInt(44, cols-6), 100)
	if cols > 0 && width > cols {
		width = cols
	}
	innerW := maxInt(20, width-4)
	window := maxInt(3, minInt(len(p.lines), rows-8))
	maxOffset := maxInt(0, len(p.lines)-window)
	p.offset = minInt(maxInt(0, p.offset), maxOffset)

	titleStyle := lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true)
	mutedStyle := lipgloss.NewStyle().Foreground(pal.MutedFg)

	body := []string{titleStyle.Render(p.title), ""}
	for _, l := range p.lines[p.offset:minInt(len(p.lines), p.offset+window)] {
		body = append(body, truncateToWidth(l, innerW))
	}
	footer := "esc or q to close"
	if maxOffset > 0 {
		footer += fmt.Sprintf(" · ↑↓ scroll · %d–%d of %d", p.offset+1, minInt(len(p.lines), p.offset+window), len(p.lines))
	}
	body = append(body, mutedStyle.Render(truncateToWidth(footer, innerW)))

	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(pal.BorderFg).
		Padding(0, 1).
		Width(width).
		Render(strings.Join(body, "\n"))
}
