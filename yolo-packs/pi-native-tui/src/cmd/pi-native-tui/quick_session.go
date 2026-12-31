package main

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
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
		a.appendHotkeysInlineLocked()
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
			a.syncViewportHeightLocked()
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
		a.appendSessionInfoInlineLocked(a.sessionState.SessionName, m.stats)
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

// formatCommaInt formats an integer with US thousands separators (matching
// JavaScript's Number.prototype.toLocaleString() in C08 /session output).
func formatCommaInt(n int) string {
	s := strconv.Itoa(n)
	neg := false
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	}
	if len(s) <= 3 {
		if neg {
			return "-" + s
		}
		return s
	}
	var b strings.Builder
	if neg {
		b.WriteByte('-')
	}
	rem := len(s) % 3
	if rem > 0 {
		b.WriteString(s[:rem])
	}
	for i := rem; i < len(s); i += 3 {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteString(s[i : i+3])
	}
	return b.String()
}

// wrapSessionInfoLine wraps a single "Label: value" line the same way Pi Core's
// wrapTextWithAnsi wraps ThemedText(renderInfo, 1, 0): word-break on spaces first,
// then hard-break any single overlong token (such as a session file path) at width.
func wrapSessionInfoLine(styledPrefix, plainValue string, prefixWidth, width int) []string {
	if width < 1 {
		width = 1
	}
	if plainValue == "" {
		return []string{styledPrefix}
	}
	if prefixWidth+1+ansi.StringWidth(plainValue) <= width {
		return []string{styledPrefix + " " + plainValue}
	}
	// If the value has no spaces (e.g. a file path), break at the space after
	// the label and character-wrap the value at width, matching Pi Core.
	if !strings.ContainsAny(plainValue, " \t") {
		out := []string{styledPrefix}
		runes := []rune(plainValue)
		for len(runes) > 0 {
			take := 0
			w := 0
			for take < len(runes) {
				rw := ansi.StringWidth(string(runes[take]))
				if take > 0 && w+rw > width {
					break
				}
				w += rw
				take++
			}
			if take == 0 {
				take = 1
			}
			out = append(out, string(runes[:take]))
			runes = runes[take:]
		}
		return out
	}
	// General word-wrapped value.
	wrapped := wrapNotifyLines(plainValue, width, 1000)
	if len(wrapped) == 0 {
		return []string{styledPrefix}
	}
	if prefixWidth+1+ansi.StringWidth(wrapped[0]) <= width {
		wrapped[0] = styledPrefix + " " + wrapped[0]
		return wrapped
	}
	return append([]string{styledPrefix}, wrapped...)
}

// appendSessionInfoInlineLocked appends Pi Core's inline /session report into
// the scrollable transcript (Spacer(1) + ThemedText(renderInfo, 1, 0)).
func (a *App) appendSessionInfoInlineLocked(sessionName string, s rpc.SessionStats) {
	cols := maxInt(1, a.cols)
	contentW, pad := cols, ""
	if cols >= 3 {
		contentW, pad = cols-2, " "
	}
	bold := lipgloss.NewStyle().Bold(true)
	dim := lipgloss.NewStyle().Foreground(footerDimFg(a.palette))

	var out []string
	if a.needsLeadingBlankLineLocked() {
		out = append(out, "")
	}
	add := func(line string) {
		if line == "" {
			out = append(out, "")
			return
		}
		out = append(out, pad+line)
	}
	addKV := func(indent, label, value string) {
		prefix := indent + dim.Render(label)
		pw := ansi.StringWidth(indent) + ansi.StringWidth(label)
		for _, wl := range wrapSessionInfoLine(prefix, value, pw, contentW) {
			add(wl)
		}
	}

	add(bold.Render("Session Info"))
	add("")
	if sessionName != "" {
		addKV("", "Name:", sessionName)
	}
	file := s.SessionFile
	if file == "" {
		file = "In-memory"
	}
	addKV("", "File:", file)
	addKV("", "ID:", s.SessionID)
	add("")

	add(bold.Render("Messages"))
	addKV("", "Total:", strconv.Itoa(s.TotalMessages))
	addKV("", "User:", strconv.Itoa(s.UserMessages))
	addKV("", "Assistant:", strconv.Itoa(s.AssistantMessages))
	addKV("", "Tools:", fmt.Sprintf("%d calls, %d results", s.ToolCalls, s.ToolResults))
	add("")

	add(bold.Render("Tokens"))
	promptTokens := s.Tokens.Input + s.Tokens.CacheRead + s.Tokens.CacheWrite
	addKV("", "Input:", formatCommaInt(promptTokens))
	if promptTokens > 0 && (s.Tokens.CacheRead > 0 || s.Tokens.CacheWrite > 0) {
		hitRate := dim.Render(fmt.Sprintf("(%.1f%%)", float64(s.Tokens.CacheRead)/float64(promptTokens)*100))
		add("  " + dim.Render("Cached:") + " " + formatCommaInt(s.Tokens.CacheRead) + " " + hitRate)
		written := ""
		if s.Tokens.CacheWrite > 0 {
			written = " " + dim.Render(fmt.Sprintf("(%s written to cache)", formatCommaInt(s.Tokens.CacheWrite)))
		}
		add("  " + dim.Render("Uncached:") + " " + formatCommaInt(s.Tokens.Input+s.Tokens.CacheWrite) + written)
	}
	addKV("", "Output:", formatCommaInt(s.Tokens.Output))
	addKV("", "Total:", formatCommaInt(s.Tokens.Total))
	add("")

	cwMode := a.prefs.CacheWarmingMode
	if cwMode == "" {
		cwMode = "idle"
	}
	cwStatus := "Inactive (waiting for first request)"
	if cwMode == "off" {
		cwStatus = "Inactive (disabled in settings)"
	}
	add(bold.Render("Cache Warming"))
	addKV("", "Mode:", cwMode)
	addKV("", "Status:", cwStatus)

	if s.Cost > 0 {
		add("")
		add(bold.Render("Cost"))
		addKV("", "Total:", fmt.Sprintf("$%.3f", s.Cost))
	} else {
		// Core's renderInfo() ends with "\n" when no Cost section is appended,
		// producing one trailing blank line in ThemedText.
		add("")
	}

	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
}

var hotkeysDisplayNames = map[string]string{
	"ctrl": "Ctrl", "alt": "Alt", "shift": "Shift",
	"esc": "Escape", "escape": "Escape", "enter": "Enter", "tab": "Tab",
	"backspace": "Backspace", "space": "Space",
	"up": "Up", "down": "Down", "left": "Left", "right": "Right",
	"home": "Home", "end": "End", "pgup": "PageUp", "pgdown": "PageDown",
	"delete": "Delete", "insert": "Insert",
}

func hotkeysFormatSpec(spec string) string {
	parts := strings.Split(spec, "+")
	for i, p := range parts {
		if d, ok := hotkeysDisplayNames[p]; ok {
			parts[i] = d
		} else if isKbFunctionKey(p) {
			parts[i] = strings.ToUpper(p)
		} else if len(p) == 1 && p[0] >= 'a' && p[0] <= 'z' {
			parts[i] = strings.ToUpper(p)
		}
	}
	return strings.Join(parts, "+")
}

// hotkeysKeyDisplay formats an action's resolved bindings the way Pi Core's
// handleHotkeysCommand displays them (joined with "/", capitalized key names).
func hotkeysKeyDisplay(kb *keybindingTable, action string) string {
	if kb == nil {
		kb = kbFallbackTable
	}
	specs := kb.specsFor(action)
	if len(specs) == 0 {
		return "(unbound)"
	}
	// Pi Core binds app.model.cycleBackward to a single key (Shift+Ctrl+P);
	// Native adds alt+p as an internal fallback. Show only the primary binding
	// when the default fallback pair is unchanged so the table width matches Core.
	if action == kbModelCycleBackward && len(specs) == 2 && specs[0] == "ctrl+shift+p" && specs[1] == "alt+p" {
		return "Shift+Ctrl+P"
	}
	labels := make([]string, 0, len(specs))
	for _, s := range specs {
		labels = append(labels, hotkeysFormatSpec(s))
	}
	return strings.Join(labels, "/")
}

// formatHotkeysMarkdown builds Pi Core's exact /hotkeys markdown tables
// (Navigation, Editing, Other) using the live keybinding table.
func formatHotkeysMarkdown(kb *keybindingTable) string {
	if kb == nil {
		kb = kbFallbackTable
	}
	key := func(action string) string { return hotkeysKeyDisplay(kb, action) }
	return strings.TrimSpace(fmt.Sprintf(`
**Navigation**
| Key | Action |
|-----|--------|
| `+"`Up` / `Down` / `Left` / `Right`"+` | Move cursor / browse history |
| `+"`Alt+Left/Ctrl+Left` / `Alt+Right/Ctrl+Right`"+` | Move by word |
| `+"`Home/Ctrl+A`"+` | Start of line |
| `+"`End/Ctrl+E`"+` | End of line |
| `+"`Ctrl+]`"+` | Jump forward to character |
| `+"`Ctrl+Alt+]`"+` | Jump backward to character |
| `+"`PageUp` / `PageDown`"+` | Scroll by page |

**Editing**
| Key | Action |
|-----|--------|
| `+"`Enter`"+` | Send message |
| `+"`Shift+Enter`"+` | New line |
| `+"`Ctrl+W/Alt+Backspace`"+` | Delete word backwards |
| `+"`Alt+D/Alt+Delete`"+` | Delete word forwards |
| `+"`Ctrl+U`"+` | Delete to start of line |
| `+"`Ctrl+K`"+` | Delete to end of line |
| `+"`Ctrl+Y`"+` | Paste the most-recently-deleted text |
| `+"`Alt+Y`"+` | Cycle through the deleted text after pasting |
| `+"`Ctrl+-`"+` | Undo |

**Other**
| Key | Action |
|-----|--------|
| `+"`Tab`"+` | Path completion / accept autocomplete |
| `+"`Escape/Ctrl+C`"+` | Cancel autocomplete |
| `+"`%s`"+` | Abort streaming or running bash command |
| `+"`%s`"+` | Clear editor (first) / exit (second) |
| `+"`%s`"+` | Exit (when editor is empty) |
| `+"`%s`"+` | Suspend to background |
| `+"`%s`"+` | Cycle thinking level |
| `+"`%s` / `%s`"+` | Cycle models |
| `+"`%s`"+` | Open model selector |
| `+"`%s`"+` | Toggle plugin details; in inspection toggle list/full |
| `+"`%s`"+` | Toggle activity summary/list without changing plugins |
| `+"`%s`"+` | Open all activity details |
| `+"`%s`"+` | Open or close thinking in the activity list |
| `+"`%s`"+` | Edit message in external editor |
| `+"`%s`"+` | Copy selection or last assistant message |
| `+"`%s`"+` | Queue follow-up message |
| `+"`%s`"+` | Interrupt and send immediately; with an empty editor, send all queued prompts now |
| `+"`%s`"+` | Move the running bash command to a background task |
| `+"`%s`"+` | Restore queued messages |
| `+"`%s`"+` | Paste files on macOS, images, or text from clipboard |
| `+"`/`"+` | Slash commands |
| `+"`!`"+` | Run bash command |
| `+"`!!`"+` | Run bash command (excluded from context) |
`,
		key(kbInterrupt),
		key(kbClear),
		key(kbExit),
		key("app.suspend"),
		key(kbThinkingCycle),
		key(kbModelCycleForward),
		key(kbModelCycleBackward),
		key(kbModelSelect),
		key(kbToolsExpand),
		key(kbToolsInspect),
		key(kbToolsExpandAll),
		key(kbThinkingToggle),
		key(kbEditorExternal),
		key(kbMessageCopy),
		key(kbMessageFollowUp),
		key(kbMessageSendNow),
		key(kbToolsBackground),
		key(kbMessageDequeue),
		key(kbClipboardPasteImage),
	))
}

// appendHotkeysInlineLocked appends Pi Core's inline /hotkeys block into the
// scrollable transcript: Spacer(1), DynamicBorder, bold accent heading,
// Spacer(1), Markdown(hotkeys, 1, 1), DynamicBorder.
func (a *App) appendHotkeysInlineLocked() {
	cols := maxInt(1, a.cols)
	borderFg := a.palette.Tokens.Border
	if borderFg == nil {
		borderFg = a.palette.EditorBorderFg
	}
	if borderFg == nil {
		borderFg = a.palette.BorderFg
	}
	borderLine := lipgloss.NewStyle().Foreground(borderFg).Render(strings.Repeat("─", cols))
	titleStyle := lipgloss.NewStyle().Foreground(a.palette.AccentFg).Bold(true)

	mdW, pad := cols, ""
	if cols >= 3 {
		mdW, pad = cols-2, " "
	}
	mdLines := markdown.Render(formatHotkeysMarkdown(a.kb), markdown.Options{
		Width:  mdW,
		Light:  !a.palette.IsDark,
		Tokens: a.palette.Tokens,
	})

	var out []string
	if a.needsLeadingBlankLineLocked() {
		out = append(out, "")
	}
	out = append(out,
		borderLine,
		pad+titleStyle.Render("Keyboard Shortcuts"),
		"",
		"", // Markdown paddingY top
	)
	for _, l := range mdLines {
		if l == "" {
			out = append(out, "")
		} else {
			out = append(out, pad+l)
		}
	}
	out = append(out,
		"", // Markdown paddingY bottom
		borderLine,
	)
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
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

// scrollBy shifts the info panel scroll offset by delta lines and clamps it to
// the visible window for a terminal of rows lines.
func (p *infoPanel) scrollBy(delta, rows int) {
	if p == nil {
		return
	}
	window := maxInt(3, minInt(len(p.lines), rows-8))
	maxOffset := maxInt(0, len(p.lines)-window)
	p.offset = minInt(maxInt(0, p.offset+delta), maxOffset)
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
