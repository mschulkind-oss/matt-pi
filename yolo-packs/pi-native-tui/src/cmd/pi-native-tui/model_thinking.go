package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// thinkingChangedMsg reports the outcome of a thinking-level change.
type thinkingChangedMsg struct {
	level       string
	unsupported bool
	err         error
}

// modelCycledMsg reports the outcome of a model cycle.
type modelCycledMsg struct {
	model       *rpc.ModelInfo
	thinking    string
	hasThinking bool
	notice      string
	err         error
}

// rpcResultErr folds a transport error and an unsuccessful response into one error.
func rpcResultErr(command string, resp rpc.Response, err error) error {
	if err != nil {
		return err
	}
	if !resp.Success {
		if resp.Error == "" {
			return fmt.Errorf("%s failed", command)
		}
		return errors.New(resp.Error)
	}
	return nil
}

// isNullData reports whether an RPC response carried no data payload.
func isNullData(data json.RawMessage) bool {
	s := strings.TrimSpace(string(data))
	return s == "" || s == "null"
}

// parseThinkingCommand recognises "/thinking" and "/thinking <level>".
func parseThinkingCommand(trimmed string) (string, bool) {
	if trimmed == "/thinking" {
		return "", true
	}
	if rest, ok := strings.CutPrefix(trimmed, "/thinking "); ok {
		return strings.TrimSpace(rest), true
	}
	return "", false
}

// cycleThinkingCmdLocked returns a command that calls RPC cycle_thinking_level (Shift+Tab).
func (a *App) cycleThinkingCmdLocked() tea.Cmd {
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	return func() tea.Msg {
		if client == nil {
			return thinkingChangedMsg{err: errRPCNotConnected}
		}
		resp, err := client.Call(ctx, "cycle_thinking_level", nil)
		if err := rpcResultErr("cycle_thinking_level", resp, err); err != nil {
			return thinkingChangedMsg{err: err}
		}
		if isNullData(resp.Data) {
			return thinkingChangedMsg{unsupported: true}
		}
		var data struct {
			Level string `json:"level"`
		}
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return thinkingChangedMsg{err: err}
		}
		return thinkingChangedMsg{level: data.Level}
	}
}

// setThinkingCmdLocked returns a command that calls RPC set_thinking_level.
func (a *App) setThinkingCmdLocked(level string) tea.Cmd {
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	return func() tea.Msg {
		if client == nil {
			return thinkingChangedMsg{err: errRPCNotConnected}
		}
		resp, err := client.Call(ctx, "set_thinking_level", map[string]any{"level": level})
		if err := rpcResultErr("set_thinking_level", resp, err); err != nil {
			return thinkingChangedMsg{err: err}
		}
		return thinkingChangedMsg{level: level}
	}
}

func (a *App) handleThinkingChanged(m thinkingChangedMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case m.err != nil:
		a.notifyText = m.err.Error()
	case m.unsupported:
		a.notifyText = "Thinking unavailable: current model does not support reasoning"
	default:
		a.sessionState.ThinkingLevel = m.level
		a.notifyText = "Thinking: " + m.level
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// activeEnabledModelsLocked returns the active enabledModels scope for Ctrl+P
// cycling: in-session /scoped-models changes take precedence over settings.json.
// Caller holds a.mu.
func (a *App) activeEnabledModelsLocked() []string {
	if a.hasSessionScopedModels {
		out := make([]string, len(a.sessionScopedModels))
		copy(out, a.sessionScopedModels)
		return out
	}
	return readEnabledModels(a.agentDir)
}

// cycleModelCmdLocked returns a command that calls RPC cycle_model (forward, Ctrl+P).
func (a *App) cycleModelCmdLocked() tea.Cmd {
	if len(a.activeEnabledModelsLocked()) > 0 {
		return a.cycleModelClientCmdLocked(1)
	}
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	return func() tea.Msg {
		if client == nil {
			return modelCycledMsg{err: errRPCNotConnected}
		}
		resp, err := client.Call(ctx, "cycle_model", nil)
		if err := rpcResultErr("cycle_model", resp, err); err != nil {
			return modelCycledMsg{err: err}
		}
		if isNullData(resp.Data) {
			return modelCycledMsg{notice: "Only one model available"}
		}
		var data struct {
			Model         *rpc.ModelInfo `json:"model"`
			ThinkingLevel string         `json:"thinkingLevel"`
		}
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return modelCycledMsg{err: err}
		}
		return modelCycledMsg{model: data.Model, thinking: data.ThinkingLevel, hasThinking: true}
	}
}

// previousModel returns the model before cur in models, wrapping around.
// It reports false when fewer than two models are available.
func previousModel(models []rpc.ModelInfo, cur *rpc.ModelInfo) (rpc.ModelInfo, bool) {
	return stepModel(models, cur, -1)
}

// cycleModelBackwardCmdLocked cycles to the previous model client-side (Ctrl+Shift+P, Alt+P).
func (a *App) cycleModelBackwardCmdLocked() tea.Cmd {
	return a.cycleModelClientCmdLocked(-1)
}

// cycleModelClientCmdLocked steps delta models through the available models,
// limited to the enabledModels scope from settings.json when it is non-empty.
func (a *App) cycleModelClientCmdLocked(delta int) tea.Cmd {
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	enabled := a.activeEnabledModelsLocked()
	var cur *rpc.ModelInfo
	if a.sessionState.Model != nil {
		m := *a.sessionState.Model
		cur = &m
	}
	return func() tea.Msg {
		if client == nil {
			return modelCycledMsg{err: errRPCNotConnected}
		}
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		ctx = cctx
		models, err := client.GetAvailableModels(ctx)
		if err != nil {
			return modelCycledMsg{err: err}
		}
		scoped := scopedModels(models, enabled)
		if len(enabled) > 0 && len(scoped) == 0 {
			return modelCycledMsg{notice: "No enabled models available; use /scoped-models"}
		}
		next, ok := stepModel(scoped, cur, delta)
		if !ok {
			return modelCycledMsg{notice: "Only one model available"}
		}
		if err := client.SetModel(ctx, next.Provider, next.ID); err != nil {
			return modelCycledMsg{err: err}
		}
		msg := modelCycledMsg{model: &next}
		if state, err := client.GetState(ctx); err == nil {
			msg.thinking = state.ThinkingLevel
			msg.hasThinking = true
		}
		return msg
	}
}

func (a *App) handleModelCycled(m modelCycledMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case m.err != nil:
		a.notifyText = m.err.Error()
	case m.model != nil:
		modelCopy := *m.model
		a.sessionState.Model = &modelCopy
		if m.hasThinking {
			a.sessionState.ThinkingLevel = m.thinking
		}
		a.redrawWelcomeHeaderLocked()
		a.refreshFooterStatsLocked()
		a.notifyText = "Model: " + m.model.Provider + "/" + m.model.ID
	case m.notice != "":
		a.notifyText = m.notice
	default:
		a.notifyText = "Model cycling unavailable"
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// buildThinkingPickerItems lists thinking levels; the current level is marked.
func buildThinkingPickerItems(levels []string, current string) []pickerItem {
	if len(levels) == 0 {
		levels = []string{"off", "minimal", "low", "medium", "high"}
	}
	items := make([]pickerItem, 0, len(levels))
	for _, lv := range levels {
		desc := ""
		if lv == current {
			desc = "current"
		}
		items = append(items, pickerItem{
			id:        lv,
			title:     lv,
			desc:      desc,
			filterVal: "thinking level " + lv,
		})
	}
	return items
}

// visibleCardsLocked returns the cards of g that the transcript shows. Every card
// visibleCardsLocked returns the cards that render a row in the current
// showThinking state. Hidden non-redacted thinking cards render 0 lines (they
// stay counted in the group summary header via g.cards) and are omitted here
// so they never skew head/tail slicing or steal a subsequent card's headerLine.
func (a *App) visibleCardsLocked(g *activityGroup) []*toolCardEntry {
	if a.showThinking {
		return g.cards
	}
	out := make([]*toolCardEntry, 0, len(g.cards))
	for _, entry := range g.cards {
		if entry.card.Name == "thinking" && !entry.redacted && !entry.card.Running {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// renderCardRowLocked draws one card's row. A hidden completed thinking card
// renders nothing; an actively running hidden thinking card still shows a
// generic "thinking" live row (without reasoning text) so "Working" always has
// a visible active activity row. A redacted row draws its normal card, since it
// shows no reasoning. A running bash card attaches the Ctrl+B background hint
// directly under the command once it has been waiting for at least 5 seconds.
func (a *App) renderCardRowLocked(entry *toolCardEntry, c markdown.ToolCard, cols int, tones markdown.Tones) []string {
	if !a.showThinking && c.Name == "thinking" && !entry.redacted {
		if !c.Running {
			return nil
		}
		c.Summary = "thinking"
		c.Output = ""
		c.Expanded = false
	}
	if c.Running || c.Status == "pending" {
		if c.Running {
			c.Spinner = spinnerGlyphs[a.spinnerFrame%len(spinnerGlyphs)]
		}
		if c.StartedAt != nil && *c.StartedAt > 0 {
			ms := time.Since(time.UnixMilli(*c.StartedAt)).Milliseconds()
			if ms < 0 {
				ms = 0
			}
			c.ElapsedMs = &ms
		}
	}
	lines := markdown.RenderToolCardThemed(c, cols, !a.palette.IsDark, tones)
	if c.Name == "bash" && c.Running && a.isStreaming && !a.isCompacting && c.StartedAt != nil && *c.StartedAt > 0 {
		elapsed := time.Since(time.UnixMilli(*c.StartedAt))
		if elapsed >= backgroundHintDelay {
			hint := truncateToWidth(
				fmt.Sprintf("  ↳ %s to background", a.kb.label(kbToolsBackground)),
				cols,
			)
			lines = append(lines, lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(hint))
		}
	}
	return lines
}

// appendRedactedThinkingLocked adds the row for one run of redacted reasoning.
func (a *App) appendRedactedThinkingLocked(timestamp int64) {
	a.appendRedactedThinkingWithTimingLocked(timestamp, nil, nil)
}

func (a *App) appendRedactedThinkingWithTimingLocked(startedAt int64, endedAt *int64, metrics *rpc.ResponseMetrics) {
	card := markdown.ToolCard{
		Name:    "thinking",
		Summary: redactedReasoningLabel,
		Status:  "info",
		Running: false,
	}
	if startedAt > 0 {
		ts := startedAt
		card.StartedAt = &ts
	}
	if endedAt != nil && *endedAt > 0 {
		end := *endedAt
		card.EndedAt = &end
		if card.StartedAt != nil {
			d := end - *card.StartedAt
			if d < 0 {
				d = 0
			}
			card.ElapsedMs = &d
		}
	}
	applyResponseMetricsToCard(&card, metrics)
	a.appendToolCardEntryLocked(&toolCardEntry{card: card, redacted: true})
}

// toggleThinkingVisibilityLocked flips thinking visibility (Ctrl+T), clears
// per-card expanded overrides on thinking cards only (preserving non-thinking
// tool-card and group overrides), persists hideThinkingBlock to settings.json,
// and rerenders the transcript without resetting unrelated blocks.
// Caller must hold a.mu.
func (a *App) toggleThinkingVisibilityLocked() {
	a.showThinking = !a.showThinking
	a.prefs.HideThinking = !a.showThinking
	for _, g := range a.activityGroups {
		for _, entry := range g.cards {
			if entry.card.Name == "thinking" {
				entry.expanded = nil
			}
		}
	}
	a.flushDeferredThinkingLocked()
	a.rerenderTranscriptLocked(false)
	a.persistSettingLocked("hideThinkingBlock", a.prefs.HideThinking)
	state := "open"
	if !a.showThinking {
		state = "collapsed"
	}
	a.appendTranscriptNoticeLocked("Thinking in activity list: "+state, "info")
}
