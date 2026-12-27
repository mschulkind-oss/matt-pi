package main

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

// activityRowY returns the screen Y for a viewport document line.
func activityRowY(app *App, docLine int) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.viewportTopYLocked() + (docLine - app.vp.ScrollTop)
}

func activityHover(app *App) (bool, int) {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.hoverActive, app.hoverLine
}

func clickRow(app *App, y int) {
	// Space synthetic single-clicks past the double-click window so sequential
	// clickRow calls model distinct single clicks rather than a rapid double-click.
	app.mu.Lock()
	if !app.lastClick.at.IsZero() {
		app.lastClick.at = app.lastClick.at.Add(-2 * doubleClickInterval)
	}
	app.mu.Unlock()
	app.Update(tea.MouseClickMsg{X: 0, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseReleaseMsg{X: 0, Y: y, Button: tea.MouseLeft})
}

func TestActivityHoverTracksSummaryRowAllMotion(t *testing.T) {
	app := activityKeysApp(t)
	if got := app.View().MouseMode; got != tea.MouseModeAllMotion {
		t.Fatalf("mouse mode = %v, want AllMotion", got)
	}
	before := activityViewport(app)

	app.Update(tea.MouseMotionMsg{X: 3, Y: activityRowY(app, 0)})
	if active, line := activityHover(app); !active || line != 0 {
		t.Fatalf("hover on summary row = (%v,%d), want (true,0)", active, line)
	}
	if after := activityViewport(app); after != before {
		t.Fatalf("hover must not change viewport content")
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("hover must not change layout, got %d lines", n)
	}

	app.Update(tea.MouseMotionMsg{X: 3, Y: activityRowY(app, 0) + 50})
	if active, _ := activityHover(app); active {
		t.Fatalf("hover outside viewport rows must clear")
	}
}

func TestActivityHoverHighlightPadsWithHoverBg(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	p := app.palette
	app.mu.Unlock()
	out := highlightLineHover("abc", 10, p)
	if ansi := stripTestANSI(out); ansi != "abc       " {
		t.Fatalf("hover line plain text = %q, want padded to width 10", ansi)
	}
	if !strings.Contains(out, "\x1b[") {
		t.Fatalf("hover line must carry a background style, got %q", out)
	}
}

func TestActivityHoverTracksCardHeaderInInspect(t *testing.T) {
	app := activityKeysApp(t)
	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl})
	// Global inspect omits the [collapse] count row (matching Pi Core), so the
	// second card's header is line 1.
	app.Update(tea.MouseMotionMsg{X: 3, Y: activityRowY(app, 1)})
	if active, line := activityHover(app); !active || line != 1 {
		t.Fatalf("hover on card header = (%v,%d), want (true,1)", active, line)
	}
}

func TestActivityClickCardRowTogglesDetailInRestingView(t *testing.T) {
	app := activityKeysApp(t)
	clickRow(app, activityRowY(app, 1))
	if plain := activityViewport(app); !strings.Contains(plain, "[collapse]") || !strings.Contains(plain, "+new") {
		t.Fatalf("click on second card row in resting head-tail must open list view with [collapse] and expand its detail, got %q", plain)
	}
	app.mu.Lock()
	g := app.activityGroups[0]
	secondHeader := g.startLine + g.cards[1].headerLine
	app.mu.Unlock()
	clickRow(app, activityRowY(app, secondHeader))
	if plain := activityViewport(app); strings.Contains(plain, "+new") {
		t.Fatalf("second click on card row must collapse its detail, got %q", plain)
	}
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("click must not change global mode, got %v", got)
	}
}

func TestActivityClickCollapseHeaderReturnsToRestingRows(t *testing.T) {
	app := activityKeysApp(t)
	// Open one group from the resting view so it draws its [collapse] header
	// (matching Pi Core's showCountRow = summary || head-tail).
	app.mu.Lock()
	g := app.activityGroups[0]
	g.inspect = true
	app.updateActivityGroupLocked(g)
	app.mu.Unlock()
	if n := activityLineCount(app); n != 3 {
		t.Fatalf("opened resting group must list the [collapse] header and both cards, got %d lines", n)
	}
	clickRow(app, activityRowY(app, 0))
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("click on [collapse] must return to resting rows, got %d lines", n)
	}
	if plain := activityViewport(app); strings.Contains(plain, "[collapse]") {
		t.Fatalf("collapsed group must not show the [collapse] header, got %q", plain)
	}
	if got := activityMode(app); got != activityHeadTail {
		t.Fatalf("collapsing one group must keep the resting mode, got %v", got)
	}
}

func TestActivityDragToSelectKeepsCopyAndSkipsToggle(t *testing.T) {
	app := activityKeysApp(t)
	y := activityRowY(app, 0)
	app.Update(tea.MouseClickMsg{X: 0, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 4, Y: y, Button: tea.MouseLeft})
	_, cmd := app.Update(tea.MouseReleaseMsg{X: 4, Y: y, Button: tea.MouseLeft})
	if cmd == nil {
		t.Fatalf("drag across activity row must still copy selection")
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("drag must not toggle the group, got %d lines", n)
	}
}
