package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"image/color"
	"strings"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// bashPreviewLines caps how many output lines a direct command block shows. The
// newest lines are kept and the rest are counted in a note above them.
const bashPreviewLines = 20

// bashExecEntry is one direct shell command typed as "!cmd" or "!!cmd". It is a
// transcript block (see transcript_blocks.go). output grows while the command
// runs and is replaced by the backend's result when the command ends.
type bashExecEntry struct {
	command   string
	excluded  bool // "!!" output is kept out of the model context
	output    string
	exitCode  *int
	running   bool
	cancelled bool
	errText   string
	// expanded is a per-block override set by clicking a collapsed bash block;
	// nil follows the global a.bashOutputExpanded flag (Ctrl+O).
	expanded *bool
	tb       *textBlock
}

// bashDoneMsg carries the outcome of an RPC "bash" call back to the Bubble Tea loop.
type bashDoneMsg struct {
	entry *bashExecEntry
	resp  rpc.Response
	err   error
}

// parseBashInput reads a shell-mode submission. "!cmd" runs cmd and includes its
// output in the conversation context; "!!cmd" runs it with the output excluded.
// ok is false when the text is not a shell submission.
func parseBashInput(text string) (command string, excluded, ok bool) {
	rest, ok := strings.CutPrefix(text, "!")
	if !ok {
		return "", false, false
	}
	if after, double := strings.CutPrefix(rest, "!"); double {
		rest, excluded = after, true
	}
	return strings.TrimSpace(rest), excluded, true
}

// isBashModeText reports whether editor text puts the editor in shell mode.
func isBashModeText(text string) bool {
	return strings.HasPrefix(text, "!")
}

// submitBashLocked starts a direct shell command. promptText is the editor text as
// submitted, restored when a command is already running. It expects a.mu held and releases it.
func (a *App) submitBashLocked(command string, excluded bool, promptText string) (tea.Model, tea.Cmd) {
	if command == "" {
		a.notifyText = "Shell command is empty: type a command after ! or !!"
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return a, nil
	}
	if a.bashActive != nil {
		a.editor.SetText(promptText)
		a.notifyText = "A shell command is still running: press " + a.kb.label(kbInterrupt) + " to cancel it"
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return a, nil
	}

	a.finalizeStreamingLocked()
	entry := &bashExecEntry{command: command, excluded: excluded, running: true}
	a.appendBashEntryLocked(entry)
	a.bashActive = entry
	tick := a.maybeStartActivityTickLocked()
	ctx := a.callCtxLocked()
	client := a.cfg.Client
	a.mu.Unlock()

	fn := func() {
		if client == nil {
			a.sendAppMsg(bashDoneMsg{entry: entry, err: errors.New("no RPC backend")})
			return
		}
		_ = client.SendEditorState("")
		// A bash call can run for a long time. It runs off the outbound queue so that
		// an abort_bash sent during the run is not stuck behind it.
		go func() {
			resp, err := client.Call(ctx, "bash", map[string]any{
				"command":            command,
				"excludeFromContext": excluded,
			})
			a.sendAppMsg(bashDoneMsg{entry: entry, resp: resp, err: err})
		}()
	}
	select {
	case a.sendCh <- fn:
		return a, tick
	default:
		failCmd := func() tea.Msg {
			return bashDoneMsg{entry: entry, err: errors.New("outbound queue saturated")}
		}
		return a, tea.Batch(tick, failCmd)
	}
}

// abortBashLocked cancels the running direct command: the block is marked
// cancelled at once and abort_bash is sent. It expects a.mu held and releases it.
func (a *App) abortBashLocked() (tea.Model, tea.Cmd) {
	entry := a.bashActive
	entry.cancelled = true
	a.refreshTextBlockLocked(entry.tb)
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	a.mu.Unlock()

	a.enqueueSend(func() {
		if client != nil {
			_, _ = client.Call(ctx, "abort_bash", nil)
		}
	})
	return a, nil
}

// handleBashDone records how a direct command ended. A result that arrives after
// the block left the transcript (a resumed session) only clears the running state.
func (a *App) handleBashDone(m bashDoneMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e := m.entry
	e.running = false
	switch {
	case m.err != nil:
		e.errText = m.err.Error()
	case !m.resp.Success:
		e.errText = m.resp.Error
		if e.errText == "" {
			e.errText = "command failed"
		}
	default:
		var res struct {
			Output    string `json:"output"`
			ExitCode  *int   `json:"exitCode"`
			Cancelled bool   `json:"cancelled"`
		}
		if json.Unmarshal(m.resp.Data, &res) == nil {
			if res.Output != "" {
				e.output = res.Output
			}
			e.exitCode = res.ExitCode
			e.cancelled = e.cancelled || res.Cancelled
		}
	}
	if a.bashActive == e {
		a.bashActive = nil
		a.refreshTextBlockLocked(e.tb)
	}
}

// handleBashDelta appends a streamed output chunk (bash_execution_update) to the
// running direct command.
func (a *App) handleBashDelta(raw json.RawMessage) {
	var ev struct {
		Delta string `json:"delta"`
	}
	if json.Unmarshal(raw, &ev) != nil || ev.Delta == "" {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if e := a.bashActive; e != nil && e.running {
		e.output += ev.Delta
		a.refreshTextBlockLocked(e.tb)
	}
}

func (a *App) bashEntryExpandedLocked(e *bashExecEntry) bool {
	if e.expanded != nil {
		return *e.expanded
	}
	return a.bashOutputExpanded
}

func (a *App) bashEntryHasHiddenLinesLocked(e *bashExecEntry) bool {
	text := normalizeUserMessage(e.output)
	if text == "" {
		return false
	}
	return strings.Count(text, "\n")+1 > bashPreviewLines
}

// appendBashEntryLocked adds a direct command block below the transcript and
// keeps it as a text block so that it redraws on theme and width changes.
func (a *App) appendBashEntryLocked(e *bashExecEntry) {
	e.tb = a.appendTextBlockLocked(true, &textBlock{
		draw: func(_ *textBlock, cols int) []string {
			return a.renderBashExecutionLocked(e, cols)
		},
	})
	a.bashEntries = append(a.bashEntries, e)
}

// renderBashExecutionLocked lays out a direct command as Pi Core's bash-execution
// component does: a rule above and below in the bashMode color ("dim" for "!!"),
// the "$ command" header, an "excluded from context" note for "!!", the output
// (the newest bashPreviewLines lines unless expanded), then a spinner while the
// command runs or a status row once it ends. Exit 0 shows no status.
func (a *App) renderBashExecutionLocked(e *bashExecEntry, cols int) []string {
	cols = maxInt(1, cols)
	pal := a.palette
	rule := lipgloss.NewStyle().Foreground(bashBorderColor(pal, e.excluded))
	header := lipgloss.NewStyle().Foreground(pal.BashModeFg).Bold(true)
	body := lipgloss.NewStyle().Foreground(pal.MutedFg)
	failed := lipgloss.NewStyle().Foreground(bashErrorColor(pal)).Bold(true)
	warn := pal.WarningFg
	if warn == nil {
		warn = pal.MutedFg
	}

	var out []string
	add := func(style lipgloss.Style, text string) {
		for _, src := range strings.Split(text, "\n") {
			for _, row := range strings.Split(ansi.Wrap(src, cols, " "), "\n") {
				out = append(out, style.Render(row))
			}
		}
	}

	out = append(out, rule.Render(strings.Repeat("─", cols)))
	add(header, "$ "+normalizeUserMessage(e.command))
	if e.excluded {
		add(body, "[excluded from context]")
	}

	var lines []string
	if text := normalizeUserMessage(e.output); text != "" {
		lines = strings.Split(text, "\n")
	}
	expanded := a.bashEntryExpandedLocked(e)
	hidden := maxInt(0, len(lines)-bashPreviewLines)
	if !expanded {
		lines = lines[hidden:]
	}
	for _, l := range lines {
		add(body, l)
	}

	if e.running && !e.cancelled {
		glyph := spinnerGlyphs[a.spinnerFrame%len(spinnerGlyphs)]
		add(rule, glyph+" running… ("+a.kb.label(kbInterrupt)+" cancels)")
	} else {
		key := a.kb.label(kbToolsExpand)
		if hidden > 0 {
			if expanded {
				add(body, fmt.Sprintf("(%s to collapse)", key))
			} else {
				add(body, fmt.Sprintf("... %d more lines (%s to expand)", hidden, key))
			}
		}
		switch {
		case e.cancelled:
			add(lipgloss.NewStyle().Foreground(warn), "(cancelled)")
		case e.errText != "":
			add(failed, "(error: "+e.errText+")")
		case e.exitCode != nil && *e.exitCode != 0:
			add(failed, fmt.Sprintf("(exit %d)", *e.exitCode))
		}
	}
	out = append(out, rule.Render(strings.Repeat("─", cols)))
	return out
}

// bashBorderColor is the bashMode color of a direct command's rules and spinner.
// "!!" commands use the theme's dim token instead, as Pi Core does, falling back to muted.
func bashBorderColor(p ThemePalette, excluded bool) color.Color {
	if !excluded {
		return p.BashModeFg
	}
	if p.Tokens.Dim != nil {
		return p.Tokens.Dim
	}
	return p.MutedFg
}

// bashErrorColor is the theme's error color, or a fallback when the theme does not set one.
func bashErrorColor(p ThemePalette) color.Color {
	if p.Tokens.Error != nil {
		return p.Tokens.Error
	}
	if p.IsDark {
		return lipgloss.Color("#F85149")
	}
	return lipgloss.Color("#CF222E")
}
