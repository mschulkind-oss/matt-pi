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
// PgUp/PgDn/Ctrl+End/mouse-wheel at every scroll boundary so downward navigation
// when already at the bottom can never disarm FollowEnd or show "Scrolled up".
func TestScrollNavigationBoundaryInvariants(t *testing.T) {
	buildApp := func(totalLines int, promptLines []int) *App {
		app := newSizedApp(100, 20)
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

	hasScrollHint := func(app *App) bool {
		return strings.Contains(ansi.Strip(app.View().Content), "Scrolled up")
	}

	t.Run("PageDown at bottom with last prompt inside visible bottom page stays at bottom", func(t *testing.T) {
		// 60 lines total, viewport ~13 lines -> maxTop ~47; last prompt at line 52 (> ScrollTop!).
		app := buildApp(60, []int{5, 25, 52})
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})

		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow {
			t.Fatalf("PageDown while already at bottom must keep FollowEnd=true")
		}
		if hasScrollHint(app) {
			t.Fatalf("PageDown while already at bottom must not show Scrolled up hint:\n%s", ansi.Strip(app.View().Content))
		}
	})

	t.Run("PageDown on short transcript that fits in viewport stays at bottom", func(t *testing.T) {
		app := buildApp(5, []int{1, 3})
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollHint(app) {
			t.Fatalf("PageDown on short transcript must keep FollowEnd=true and no Scrolled up hint")
		}
	})

	t.Run("PageDown from mid-scroll to last prompt at bottom re-arms FollowEnd", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52})
		// Scroll up to first prompt.
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
		if !hasScrollHint(app) {
			t.Fatalf("expected Scrolled up hint after PageUp")
		}
		// Jump forward twice: line 25 (still scrolled up), then line 52 (>= maxTop -> re-arms FollowEnd).
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollHint(app) {
			t.Fatalf("PageDown landing at bottom must re-arm FollowEnd and clear Scrolled up hint")
		}
	})

	t.Run("Wheel down at bottom stays at bottom", func(t *testing.T) {
		app := buildApp(60, []int{5, 25, 52})
		app.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown})
		app.mu.Lock()
		follow := app.vp.FollowEnd
		app.mu.Unlock()
		if !follow || hasScrollHint(app) {
			t.Fatalf("Wheel down at bottom must keep FollowEnd=true and no Scrolled up hint")
		}
	})
}
