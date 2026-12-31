package main

// Core-style two-line footer. Line 1 is the working path, git branch and
// session name, with extension statuses in the right half. Line 2 is the
// session's token, cost, cache and context telemetry, with the model on the
// right. The layout follows Pi Core's footer.ts; the figures come from one
// get_session_stats call, refreshed as described in refreshFooterStatsLocked.

import (
	"context"
	"fmt"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// footerStatsMsg is sent when a footer refresh lands, so the screen redraws.
type footerStatsMsg struct{}

// refreshFooterStatsLocked asks Pi for fresh footer figures. Only one call is
// in flight at a time; a trigger that arrives meanwhile sets one pending flag,
// which starts one more call when the first returns. Caller holds a.mu.
func (a *App) refreshFooterStatsLocked() {
	client := a.cfg.Client
	if client == nil {
		return
	}
	if a.footerFetching {
		a.footerPending = true
		return
	}
	a.footerFetching = true
	baseCtx := a.callCtxLocked()
	go func() {
		ctx, cancel := context.WithTimeout(baseCtx, 3*time.Second)
		defer cancel()
		st, err := client.GetSessionStats(ctx)
		a.mu.Lock()
		a.footerFetching = false
		switch {
		case err != nil:
			a.logDebug("footer_stats_error", map[string]any{"error": err.Error()})
		case st.SessionID != a.sessionState.SessionID:
			a.logDebug("footer_stats_stale", map[string]any{"session": st.SessionID})
		default:
			a.footerStats = &st
		}
		if a.footerPending {
			a.footerPending = false
			a.refreshFooterStatsLocked()
		}
		a.mu.Unlock()
		a.sendAppMsg(footerStatsMsg{})
	}()
}

// defaultFooterLinesLocked returns the two Core-style footer lines, or none
// when there is neither a model nor a workspace directory.
func (a *App) defaultFooterLinesLocked(cols int, pal ThemePalette) []string {
	if cols <= 0 || (a.sessionState.Model == nil && a.workspaceDir == "") {
		return nil
	}
	return []string{a.footerLine1Locked(cols, pal), a.footerLine2Locked(cols, pal)}
}

// defaultFooterShownLocked reports whether the two-line footer is the footer
// on screen. An extension footer replaces it.
func (a *App) defaultFooterShownLocked(cols int, pal ThemePalette) bool {
	return len(a.footerLines) == 0 && a.semanticSlotHeightLocked("footer") == 0 &&
		len(a.defaultFooterLinesLocked(cols, pal)) > 0
}

func (a *App) footerLine1Locked(cols int, pal ThemePalette) string {
	cwd := a.workspaceDir
	var branch string
	if st := a.footerStats; st != nil && st.Footer != nil {
		if st.Footer.Cwd != "" {
			cwd = st.Footer.Cwd
		}
		if st.Footer.GitBranch != nil {
			branch = *st.Footer.GitBranch
		}
	}
	left := footerShortenHome(cwd, os.Getenv("HOME"))
	if branch != "" {
		left += " (" + branch + ")"
	}
	if name := a.sessionState.SessionName; name != "" {
		left += " • " + name
	}
	muted := lipgloss.NewStyle().Foreground(footerDimFg(pal))
	statuses := a.footerStatusTextLocked()
	if statuses == "" {
		return muted.Render(truncateToWidth(left, cols))
	}
	rightW := min(cols, max(12, cols/2))
	leftW := cols - rightW - 1
	if leftW <= 0 {
		return muted.Render(truncateToWidth(statuses, cols))
	}
	leftCell := footerFixed(left, leftW)
	return muted.Render(leftCell + " " + truncateToWidth(statuses, rightW))
}

// footerStatusTextLocked joins the setStatus entries in key order, with
// whitespace runs collapsed to single spaces.
func (a *App) footerStatusTextLocked() string {
	keys := make([]string, 0, len(a.statuses))
	for k := range a.statuses {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		if text := strings.Join(strings.Fields(a.statuses[k]), " "); text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, " ")
}

func (a *App) footerLine2Locked(cols int, pal ThemePalette) string {
	muted := func(s string) string { return lipgloss.NewStyle().Foreground(footerDimFg(pal)).Render(s) }
	model := a.sessionState.Model
	st := a.footerStats
	var footer *rpc.FooterStats
	var totals rpc.SessionStats
	if st != nil {
		totals = *st
		footer = st.Footer
	}

	// Context: percent, window and (auto). Percent is nil right after
	// compaction, shown as "?" as Core does.
	window := 0
	var percent *float64
	if st != nil && st.ContextUsage != nil {
		window = st.ContextUsage.ContextWindow
		percent = st.ContextUsage.Percent
	} else if model != nil {
		window = model.ContextWindow
	}
	auto := ""
	if a.sessionState.AutoCompactionEnabled {
		auto = " (auto)"
	}
	display := "?/" + footerFormatTokens(window) + auto
	if percent != nil {
		display = footerHalfUp(*percent, 1) + "%/" + footerFormatTokens(window) + auto
	}
	ctxStyled := lipgloss.NewStyle().Foreground(footerContextColor(percent, pal)).Render(display)
	compactions := 0
	if footer != nil {
		compactions = footer.CompactionCount
	}
	ctxLabel := muted("\uee9c") + ctxStyled + muted(fmt.Sprintf(" ↻%d", compactions))

	numeric := []string{
		"↑" + footerFormatTokens(totals.Tokens.Input),
		"↓" + footerFormatTokens(totals.Tokens.Output),
		"R" + footerFormatTokens(totals.Tokens.CacheRead),
		"W" + footerFormatTokens(totals.Tokens.CacheWrite),
	}
	sub := ""
	if footer != nil && footer.UsingSubscription {
		sub = " (sub)"
	}
	costText := "$" + footerHalfUp(totals.Cost, 3)
	cacheText := "CH?"
	if footer != nil && footer.LatestCacheHitRate != nil {
		cacheText = "CH" + footerHalfUp(*footer.LatestCacheHitRate, 1) + "%"
	}

	var statsLeft string
	switch {
	case cols >= 120:
		statsLeft = footerMetric(muted(numeric[0]), 8) + footerMetric(muted(numeric[1]), 8) +
			footerMetric(muted(numeric[2]), 8) + footerMetric(muted(numeric[3]), 8) +
			footerMetric(muted(costText+sub), 12) + footerMetric(muted(cacheText), 8) +
			footerFixed(ctxLabel, 28)
	case cols >= 70:
		statsLeft = footerFixed(ctxLabel, 28) + footerMetric(muted(numeric[0]), 8) +
			footerMetric(muted(numeric[1]), 8) + footerMetric(muted(costText), 10)
	default:
		statsLeft = ctxLabel
	}
	statsLeftW := ansi.StringWidth(statsLeft)
	if statsLeftW > cols {
		statsLeft = truncateToWidth(statsLeft, cols)
		statsLeftW = ansi.StringWidth(statsLeft)
	}

	if model == nil {
		return statsLeft
	}
	const minPadding = 2
	modelName := model.Name
	if modelName == "" {
		modelName = model.ID
	}
	if modelName == "" {
		modelName = "no-model"
	}
	right := modelName
	if model.Reasoning {
		level := a.sessionState.ThinkingLevel
		if level == "" {
			level = "off"
		}
		if level == "off" {
			right += " • thinking off"
		} else {
			right += " • " + level
		}
	}
	if footer != nil && footer.RoutedModel != nil {
		right += " → " + footer.RoutedModel.Name
		if footer.RoutedModel.ThinkingLevel != "" {
			right += " • " + footer.RoutedModel.ThinkingLevel
		}
	}
	rightSide := right
	if footer != nil && footer.AvailableProviderCount > 1 {
		prefixed := "(" + model.Provider + ") " + right
		if statsLeftW+minPadding+ansi.StringWidth(prefixed) <= cols {
			rightSide = prefixed
		}
	}
	rightSide = muted(rightSide)
	rightW := ansi.StringWidth(rightSide)
	if statsLeftW+minPadding+rightW <= cols {
		return statsLeft + strings.Repeat(" ", cols-statsLeftW-rightW) + rightSide
	}
	avail := cols - statsLeftW - minPadding
	if avail <= 0 {
		return statsLeft
	}
	trimmed := truncateToWidth(rightSide, avail)
	return statsLeft + strings.Repeat(" ", max(0, cols-statsLeftW-ansi.StringWidth(trimmed))) + trimmed
}

// footerDimFg is Core's footer color: the theme's "dim" token, or MutedFg when
// the theme does not set one.
func footerDimFg(pal ThemePalette) color.Color {
	if pal.Tokens.Dim != nil {
		return pal.Tokens.Dim
	}
	return pal.MutedFg
}

// footerContextColor colors the context text: error above 90%, warning above
// 70% (compared unrounded, so exactly 70 or 90 does not cross), and dim
// otherwise or when the percent is unknown.
func footerContextColor(percent *float64, pal ThemePalette) color.Color {
	switch {
	case percent == nil:
		return footerDimFg(pal)
	case *percent > 90:
		return pal.ErrorFg
	case *percent > 70:
		return pal.WarningFg
	default:
		return footerDimFg(pal)
	}
}

// footerFixed clips text to cells and pads it with spaces to exactly cells.
func footerFixed(text string, cells int) string {
	clipped := truncateToWidth(text, cells)
	return clipped + strings.Repeat(" ", max(0, cells-ansi.StringWidth(clipped)))
}

// footerMetric renders a numeric slot, or blanks it when the text does not
// fit, so the slots keep their columns.
func footerMetric(text string, cells int) string {
	if ansi.StringWidth(text) <= cells {
		return footerFixed(text, cells)
	}
	return strings.Repeat(" ", cells)
}

// footerFormatTokens formats a token count as Core's formatTokens does.
func footerFormatTokens(n int) string {
	switch {
	case n < 1000:
		return strconv.Itoa(n)
	case n < 10000:
		return footerHalfUp(float64(n)/1000, 1) + "k"
	case n < 1000000:
		return strconv.Itoa(int(math.Floor(float64(n)/1000+0.5))) + "k"
	case n < 10000000:
		return footerHalfUp(float64(n)/1000000, 1) + "M"
	default:
		return strconv.Itoa(int(math.Floor(float64(n)/1000000+0.5))) + "M"
	}
}

// footerHalfUp formats v with digits decimals, rounding halves up as
// JavaScript's toFixed does for the values Core prints.
func footerHalfUp(v float64, digits int) string {
	p := math.Pow(10, float64(digits))
	return strconv.FormatFloat(math.Floor(v*p+0.5)/p, 'f', digits, 64)
}

// footerShortenHome replaces the home directory prefix with "~".
func footerShortenHome(cwd, home string) string {
	if home == "" || cwd == "" {
		return cwd
	}
	if cwd == home {
		return "~"
	}
	if strings.HasPrefix(cwd, home+string(filepath.Separator)) {
		return "~" + cwd[len(home):]
	}
	return cwd
}
