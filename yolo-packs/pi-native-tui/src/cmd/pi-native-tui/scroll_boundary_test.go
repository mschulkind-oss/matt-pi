package main

import (
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// TestScrollNavigationBoundaryInvariants enforces UI boundary invariants across
// PgUp/PgDn/Ctrl+Home/Ctrl+End/mouse-wheel at every scroll boundary so downward
// navigation when already at the bottom can never disarm FollowEnd or show the
// scroll-to-end pill.
func TestScrollNavigationBoundaryInvariants(t *testing.T) {
	buildApp := func(totalLines int, promptLines []int, agentDir string) *App {
		app := NewApp(AppConfig{Columns: 100, Rows: 20, AgentDir: agentDir})
		app.mu.Lock()
		lines := make([]string, totalLines)
		for i := range lines {
			lines[i] = fmt.Sprintf("line %03d", i)
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		app.userMessages = nil
		for _, start := range promptLines {
			app.userMessages = append(app.userMessages, &userMessageEntry{
				startLine: start,
				lineCount: 1,
				text:      fmt.Sprintf("prompt at %d", start),
			})
		}
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		app.mu.Unlock()
		return app
	}

	hasScrollPill := func(app *App) bool {
		return strings.Contains(ansi.Strip(app.View().Content), "Jump to latest message")
	}

	t.Run("PageDown at bottom stays at bottom", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52}, t.TempDir())
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})

		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow {
			t.Fatalf("PageDown while already at bottom must keep FollowEnd=true")
		}
		if hasScrollPill(app) {
			t.Fatalf("PageDown while already at bottom must not show scroll-to-end pill:\n%s", ansi.Strip(app.View().Content))
		}
	})

	t.Run("PageDown on short transcript that fits in viewport stays at bottom", func(t *testing.T) {
		app := buildApp(5, []int{1, 3}, t.TempDir())
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollPill(app) {
			t.Fatalf("PageDown on short transcript must keep FollowEnd=true and no scroll-to-end pill")
		}
	})

	t.Run("PageUp and PageDown page-scroll and re-arm FollowEnd at bottom", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52}, t.TempDir())
		app.mu.Lock()
		vh := app.computeViewportHeightLocked()
		maxTop := app.vp.ScrollTop
		step := maxInt(1, vh-2)
		app.mu.Unlock()

		// Scroll up two pages.
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
		app.mu.Lock()
		afterOne := app.vp.ScrollTop
		app.mu.Unlock()
		if afterOne != maxTop-step {
			t.Fatalf("PageUp scrolled to %d, want %d (step=%d)", afterOne, maxTop-step, step)
		}
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
		if !hasScrollPill(app) {
			t.Fatalf("expected scroll-to-end pill after PageUp")
		}
		// Page down twice: returns to bottom and re-arms FollowEnd.
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		scrollTop := app.vp.ScrollTop
		app.mu.Unlock()
		if !follow || scrollTop != maxTop || hasScrollPill(app) {
			t.Fatalf("PageDown landing at bottom must re-arm FollowEnd and clear scroll-to-end pill (follow=%v top=%d want=%d)", follow, scrollTop, maxTop)
		}
	})

	t.Run("Ctrl+Home jumps to top and disarms FollowEnd", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52}, t.TempDir())
		app.Update(tea.KeyPressMsg{Code: tea.KeyHome, Mod: tea.ModCtrl})
		app.mu.Lock()
		top, follow := app.vp.ScrollTop, app.vp.FollowEnd
		app.mu.Unlock()
		if top != 0 || follow || !hasScrollPill(app) {
			t.Fatalf("Ctrl+Home must jump to 0 and show scroll-to-end pill: top=%d follow=%v", top, follow)
		}
	})

	t.Run("Custom tui.altScreen.bottom keybinding jumps to bottom", func(t *testing.T) {
		dir := writeKeybindingsFile(t, `{"tui.altScreen.bottom": "alt+end"}`)
		app := buildApp(60, []int{5, 25, 52}, dir)
		app.Update(tea.KeyPressMsg{Code: tea.KeyHome, Mod: tea.ModCtrl})
		app.Update(tea.KeyPressMsg{Code: tea.KeyEnd, Mod: tea.ModAlt})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollPill(app) {
			t.Fatalf("custom tui.altScreen.bottom must re-arm FollowEnd and clear scroll-to-end pill")
		}
	})

	t.Run("Wheel down at bottom stays at bottom", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52}, t.TempDir())
		app.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollPill(app) {
			t.Fatalf("Wheel down at bottom must keep FollowEnd=true and no scroll-to-end pill")
		}
	})
}
