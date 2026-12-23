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
	if n := activityLineCount(app); n != 1 {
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
	app.Update(tea.MouseMotionMsg{X: 3, Y: activityRowY(app, 1)})
	if active, line := activityHover(app); !active || line != 1 {
		t.Fatalf("hover on card header = (%v,%d), want (true,1)", active, line)
	}
}

func TestActivityClickSummaryRowSwitchesGroupToInspect(t *testing.T) {
	app := activityKeysApp(t)
	clickRow(app, activityRowY(app, 0))
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("click on summary row must show per-card headers, got %d lines", n)
	}
	if plain := activityViewport(app); strings.Contains(plain, "+new") {
		t.Fatalf("inspect-by-click must keep tool details closed, got %q", plain)
	}
	if got := activityMode(app); got != activitySummary {
		t.Fatalf("click must not change global mode, got %v", got)
	}
}

func TestActivityClickCardHeaderTogglesDetail(t *testing.T) {
	app := activityKeysApp(t)
	clickRow(app, activityRowY(app, 0))
	clickRow(app, activityRowY(app, 1))
	if plain := activityViewport(app); !strings.Contains(plain, "+new") {
		t.Fatalf("click on second card header must expand its detail, got %q", plain)
	}
	clickRow(app, activityRowY(app, 1))
	if plain := activityViewport(app); strings.Contains(plain, "+new") {
		t.Fatalf("second click on card header must collapse its detail, got %q", plain)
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
	if n := activityLineCount(app); n != 1 {
		t.Fatalf("drag must not toggle the group, got %d lines", n)
	}
}
