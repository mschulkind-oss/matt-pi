package main

import (
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

func clickAt(app *App, x, y int, mod tea.KeyMod) tea.Cmd {
	app.Update(tea.MouseClickMsg{X: x, Y: y, Button: tea.MouseLeft, Mod: mod})
	_, cmd := app.Update(tea.MouseReleaseMsg{X: x, Y: y, Button: tea.MouseLeft, Mod: mod})
	return cmd
}

func hoverBgSequence(p ThemePalette) string {
	sample := highlightLineHover("x", 2, p)
	prefix, _, ok := strings.Cut(sample, "x")
	if !ok {
		return ""
	}
	return prefix
}

// --- P0 #1: Expanded activity card body click-to-collapse & full-card hover ---

func TestP0_1_ExpandedCardBodyClickCollapsesAllActivityKinds(t *testing.T) {
	t.Run("tool card body click collapses", func(t *testing.T) {
		app := activityKeysApp(t)
		// Expand second card (edit b.go with diff) via its header at docLine 1.
		clickAt(app, 0, activityRowY(app, 1), 0)
		if !strings.Contains(activityViewport(app), "+new") {
			t.Fatalf("expected expanded diff detail, got:\n%s", activityViewport(app))
		}
		app.mu.Lock()
		g := app.activityGroups[0]
		entry := g.cards[1]
		headerDoc := g.startLine + entry.headerLine
		lineCount := entry.lineCount
		app.mu.Unlock()
		if lineCount <= 1 {
			t.Fatalf("expected expanded tool card lineCount > 1, got %d", lineCount)
		}
		// Click the last body line of the expanded card (not the header!).
		bodyDoc := headerDoc + lineCount - 1
		clickAt(app, 0, activityRowY(app, bodyDoc), 0)
		if strings.Contains(activityViewport(app), "+new") {
			t.Fatalf("clicking expanded tool card body line %d must collapse it, got:\n%s", bodyDoc, activityViewport(app))
		}
	})

	t.Run("thinking card body click collapses", func(t *testing.T) {
		app := NewApp(AppConfig{Columns: 100, Rows: 30})
		app.mu.Lock()
		app.showThinking = true
		app.prefs.RestingMode = restingHeadTail
		app.appendToolCardLocked(markdown.ToolCard{
			Name:            "thinking",
			Summary:         "Thinking",
			Output:          "line one of reasoning\nline two of reasoning\nline three of reasoning",
			OutputReasoning: true,
		})
		g := app.activityGroups[0]
		entry := g.cards[0]
		headerDoc := g.startLine + entry.headerLine
		app.mu.Unlock()

		// Expand via header click.
		clickAt(app, 0, activityRowY(app, headerDoc), 0)
		if !strings.Contains(activityViewport(app), "line three of reasoning") {
			t.Fatalf("expected expanded thinking detail, got:\n%s", activityViewport(app))
		}
		app.mu.Lock()
		bodyDoc := g.startLine + entry.headerLine + entry.lineCount - 1
		app.mu.Unlock()
		if bodyDoc <= headerDoc {
			t.Fatalf("expected thinking card bodyDoc (%d) > headerDoc (%d)", bodyDoc, headerDoc)
		}
		clickAt(app, 0, activityRowY(app, bodyDoc), 0)
		if strings.Contains(activityViewport(app), "line three of reasoning") {
			t.Fatalf("clicking expanded thinking card body must collapse it, got:\n%s", activityViewport(app))
		}
	})

	t.Run("compaction and branch-summary body clicks collapse", func(t *testing.T) {
		app := NewApp(AppConfig{Columns: 100, Rows: 30})
		app.mu.Lock()
		app.prefs.RestingMode = restingHeadTail
		app.appendToolCardLocked(markdown.ToolCard{
			Name:    "compaction",
			Summary: "Compacted ~100k → ~10k tokens",
			Output:  "compaction detail alpha\ncompaction detail beta",
		})
		app.appendToolCardLocked(markdown.ToolCard{
			Name:    "branch",
			Summary: "Branch summary",
			Output:  "branch detail gamma\nbranch detail delta",
		})
		g := app.activityGroups[0]
		app.mu.Unlock()

		for idx, needle := range []string{"compaction detail beta", "branch detail delta"} {
			app.mu.Lock()
			entry := g.cards[idx]
			headerDoc := g.startLine + entry.headerLine
			app.mu.Unlock()

			clickAt(app, 0, activityRowY(app, headerDoc), 0)
			if !strings.Contains(activityViewport(app), needle) {
				t.Fatalf("card %d did not expand to show %q:\n%s", idx, needle, activityViewport(app))
			}
			app.mu.Lock()
			bodyDoc := g.startLine + entry.headerLine + entry.lineCount - 1
			app.mu.Unlock()
			if bodyDoc <= headerDoc {
				t.Fatalf("card %d expected multi-line expanded span, header=%d body=%d", idx, headerDoc, bodyDoc)
			}
			clickAt(app, 0, activityRowY(app, bodyDoc), 0)
			if strings.Contains(activityViewport(app), needle) {
				t.Fatalf("card %d body click did not collapse %q:\n%s", idx, needle, activityViewport(app))
			}
		}
	})
}

func TestP0_1_ExpandedCardFullSpanHoverHighlight(t *testing.T) {
	app := activityKeysApp(t)
	// Expand second card (edit b.go with diff).
	clickAt(app, 0, activityRowY(app, 1), 0)

	app.mu.Lock()
	g := app.activityGroups[0]
	firstCard := g.cards[0]
	secondCard := g.cards[1]
	firstDoc := g.startLine + firstCard.headerLine
	secondStart := g.startLine + secondCard.headerLine
	secondCount := secondCard.lineCount
	topY := app.viewportTopYLocked()
	hoverSeq := hoverBgSequence(app.palette)
	app.mu.Unlock()

	if secondCount <= 2 {
		t.Fatalf("expected expanded card to span > 2 lines, got %d", secondCount)
	}
	if hoverSeq == "" {
		t.Fatalf("expected non-empty HoverBg SGR prefix")
	}

	// Hover the last body line of the expanded card.
	bodyDoc := secondStart + secondCount - 1
	app.Update(tea.MouseMotionMsg{X: 4, Y: activityRowY(app, bodyDoc)})

	frameLines := strings.Split(app.View().Content, "\n")
	// First (sibling) card row must NOT have hover highlight.
	if strings.Contains(frameLines[topY+firstDoc], hoverSeq) {
		t.Fatalf("sibling card row %d must not be hover-highlighted", firstDoc)
	}
	// Every row in the expanded card's span [secondStart, secondStart+secondCount) MUST carry HoverBg.
	for doc := secondStart; doc < secondStart+secondCount; doc++ {
		if !strings.Contains(frameLines[topY+doc], hoverSeq) {
			t.Fatalf("expanded card docLine %d (span %d..%d) missing HoverBg %q in %q",
				doc, secondStart, secondStart+secondCount-1, hoverSeq, frameLines[topY+doc])
		}
	}
}

// --- P0 #2: Clickable centered Pi Core scroll-to-end pill ---

func TestP0_2_ClickableCenteredScrollToEndPill(t *testing.T) {
	app := newSizedApp(100, 16)
	app.mu.Lock()
	var many []string
	for i := 0; i < 60; i++ {
		many = append(many, fmt.Sprintf("transcript row %03d", i))
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	vh := app.computeViewportHeightLocked()
	topY := app.viewportTopYLocked()
	app.vp.ScrollBy(-15, vh)
	app.mu.Unlock()

	raw := app.View().Content
	plainLines := strings.Split(ansi.Strip(raw), "\n")
	pillRowIdx := topY + vh - 1
	if pillRowIdx < 0 || pillRowIdx >= len(plainLines) {
		t.Fatalf("pillRowIdx=%d out of range (%d lines)", pillRowIdx, len(plainLines))
	}
	wantPill := " ↓ Jump to latest message · Ctrl+End "
	pillLine := plainLines[pillRowIdx]
	col := strings.Index(pillLine, wantPill)
	if col < 0 {
		t.Fatalf("bottom viewport row %d missing pill %q; got %q\nfull view:\n%s",
			pillRowIdx, wantPill, pillLine, ansi.Strip(raw))
	}
	// Verify centered placement (matches Math.floor((cols - labelWidth) / 2)).
	wantCol := (100 - ansi.StringWidth(wantPill)) / 2
	if col != wantCol {
		t.Fatalf("pill column = %d, want centered %d (row=%q)", col, wantCol, pillLine)
	}
	// Verify old top-border notice is gone.
	if strings.Contains(ansi.Strip(raw), "Scrolled up") {
		t.Fatalf("old non-clickable 'Scrolled up' top-border notice must be removed:\n%s", ansi.Strip(raw))
	}

	// Clicking outside the pill on the bottom viewport row must NOT jump to bottom.
	clickAt(app, 1, pillRowIdx, 0)
	app.mu.Lock()
	stillScrolledUp := !app.vp.FollowEnd
	app.mu.Unlock()
	if !stillScrolledUp {
		t.Fatalf("clicking outside the pill must not jump to bottom")
	}

	// Re-render to ensure pill rect is current, then left-click inside the pill.
	_ = app.View()
	clickAt(app, col+len(wantPill)/2, pillRowIdx, 0)

	app.mu.Lock()
	follow := app.vp.FollowEnd
	scrollTop := app.vp.ScrollTop
	maxTop := app.vp.LineCount() - app.computeViewportHeightLocked()
	hasSel := app.hasSelection
	selecting := app.selecting
	app.mu.Unlock()

	if !follow || scrollTop != maxTop {
		t.Fatalf("clicking pill must jump to bottom: FollowEnd=%v ScrollTop=%d want maxTop=%d", follow, scrollTop, maxTop)
	}
	if hasSel || selecting {
		t.Fatalf("clicking pill must not start text selection: hasSelection=%v selecting=%v", hasSel, selecting)
	}
	afterPlain := ansi.Strip(app.View().Content)
	if strings.Contains(afterPlain, "Jump to latest message") {
		t.Fatalf("pill must disappear after jumping to bottom:\n%s", afterPlain)
	}
}

func TestP0_2_ScrollToEndPillFollowsCustomKeybinding(t *testing.T) {
	dir := writeKeybindingsFile(t, `{"tui.altScreen.bottom": "alt+end"}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 16, AgentDir: dir})
	app.mu.Lock()
	var many []string
	for i := 0; i < 60; i++ {
		many = append(many, fmt.Sprintf("row %03d", i))
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	app.vp.ScrollBy(-15, app.computeViewportHeightLocked())
	app.mu.Unlock()

	plain := ansi.Strip(app.View().Content)
	if !strings.Contains(plain, " ↓ Jump to latest message · Alt+End ") {
		t.Fatalf("pill must reflect custom tui.altScreen.bottom keybinding, got:\n%s", plain)
	}

	// Unbound tui.altScreen.bottom omits the shortcut suffix instead of printing (unbound).
	dirUnbound := writeKeybindingsFile(t, `{"tui.altScreen.bottom": []}`)
	app2 := NewApp(AppConfig{Columns: 100, Rows: 16, AgentDir: dirUnbound})
	app2.mu.Lock()
	app2.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	app2.vp.ScrollBy(-15, app2.computeViewportHeightLocked())
	app2.mu.Unlock()
	plain2 := ansi.Strip(app2.View().Content)
	if !strings.Contains(plain2, " ↓ Jump to latest message ") || strings.Contains(plain2, "(unbound)") {
		t.Fatalf("unbound pill must omit shortcut cleanly, got:\n%s", plain2)
	}
}

// --- P0 #3: PageUp / PageDown / Ctrl+Home / custom tui.altScreen.bottom ---

func TestP0_3_PageScrollCtrlHomeAndCustomBottomKeybinding(t *testing.T) {
	dir := writeKeybindingsFile(t, `{"tui.altScreen.bottom": "alt+end"}`)
	app := NewApp(AppConfig{Columns: 100, Rows: 18, AgentDir: dir})
	app.mu.Lock()
	var lines []string
	for i := 0; i < 80; i++ {
		lines = append(lines, fmt.Sprintf("line %03d", i))
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
	vh := app.computeViewportHeightLocked()
	app.vp.ScrollToEnd(vh)
	maxTop := app.vp.ScrollTop
	step := maxInt(1, vh-2)
	app.mu.Unlock()

	// PageUp scrolls up by max(1, vh-2) lines and disarms FollowEnd.
	app.Update(tea.KeyPressMsg{Code: tea.KeyPgUp})
	app.mu.Lock()
	gotTop, gotFollow := app.vp.ScrollTop, app.vp.FollowEnd
	app.mu.Unlock()
	if gotFollow || gotTop != maxTop-step {
		t.Fatalf("PageUp: got (ScrollTop=%d, FollowEnd=%v), want (%d, false)", gotTop, gotFollow, maxTop-step)
	}

	// PageDown scrolls down by max(1, vh-2) and re-arms FollowEnd when reaching >= maxTop.
	app.Update(tea.KeyPressMsg{Code: tea.KeyPgDown})
	app.mu.Lock()
	gotTop, gotFollow = app.vp.ScrollTop, app.vp.FollowEnd
	app.mu.Unlock()
	if !gotFollow || gotTop != maxTop {
		t.Fatalf("PageDown to bottom: got (ScrollTop=%d, FollowEnd=%v), want (%d, true)", gotTop, gotFollow, maxTop)
	}

	// Ctrl+Home jumps to ScrollTop=0 with FollowEnd=false.
	app.Update(tea.KeyPressMsg{Code: tea.KeyHome, Mod: tea.ModCtrl})
	app.mu.Lock()
	gotTop, gotFollow = app.vp.ScrollTop, app.vp.FollowEnd
	app.mu.Unlock()
	if gotFollow || gotTop != 0 {
		t.Fatalf("Ctrl+Home: got (ScrollTop=%d, FollowEnd=%v), want (0, false)", gotTop, gotFollow)
	}

	// Hardcoded ctrl+end must NOT jump when tui.altScreen.bottom was remapped to alt+end.
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnd, Mod: tea.ModCtrl})
	app.mu.Lock()
	gotTop, gotFollow = app.vp.ScrollTop, app.vp.FollowEnd
	app.mu.Unlock()
	if gotFollow || gotTop != 0 {
		t.Fatalf("unmapped Ctrl+End must not jump to bottom when remapped: got (%d, %v)", gotTop, gotFollow)
	}

	// Custom alt+end jumps to bottom and re-arms FollowEnd.
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnd, Mod: tea.ModAlt})
	app.mu.Lock()
	gotTop, gotFollow = app.vp.ScrollTop, app.vp.FollowEnd
	app.mu.Unlock()
	if !gotFollow || gotTop != maxTop {
		t.Fatalf("custom tui.altScreen.bottom (alt+end): got (%d, %v), want (%d, true)", gotTop, gotFollow, maxTop)
	}
}

// --- P1 #4: Clicking [collapse] resets per-card entry.expanded overrides ---

func TestP1_4_CollapseHeaderClearsPerCardExpandedOverrides(t *testing.T) {
	app := activityKeysApp(t)
	// Open this group from the resting view so the [collapse] header is drawn at docLine 0.
	app.mu.Lock()
	g := app.activityGroups[0]
	g.inspect = true
	app.updateActivityGroupLocked(g)
	secondHeader := g.startLine + g.cards[1].headerLine
	collapseDoc := g.startLine + g.collapseLine
	app.mu.Unlock()

	// Manually expand the second card.
	clickAt(app, 0, activityRowY(app, secondHeader), 0)
	if !strings.Contains(activityViewport(app), "+new") {
		t.Fatalf("expected second card to expand before [collapse]")
	}

	// Click [collapse].
	clickAt(app, 0, activityRowY(app, collapseDoc), 0)

	app.mu.Lock()
	for i, c := range g.cards {
		if c.expanded != nil {
			app.mu.Unlock()
			t.Fatalf("card %d still has non-nil expanded override (%v) after clicking [collapse]", i, *c.expanded)
		}
	}
	app.mu.Unlock()

	if strings.Contains(activityViewport(app), "+new") {
		t.Fatalf("card detail must collapse when [collapse] is clicked:\n%s", activityViewport(app))
	}
}

// --- P1 #6: Clickable semantic transcript entries ---

func TestP1_6_SemanticTranscriptEntryClickTogglesDetail(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 30})
	app.mu.Lock()
	app.appendCustomMessageLocked(rpc.TranscriptMessage{
		Role:       "custom",
		CustomType: "audit",
		Display:    boolPtr(true),
		Semantic: &rpc.SemanticTranscriptItem{
			Summary: "Audit summary row",
			Detail: &rpc.SemanticNode{
				Kind: "text",
				Lines: []rpc.SemanticTextLine{
					{Text: "SEMANTIC_DETAIL_LINE_1"},
					{Text: "SEMANTIC_DETAIL_LINE_2"},
				},
			},
		},
	})
	entry := app.semanticEntries[0]
	startDoc := entry.startLine
	app.mu.Unlock()

	if strings.Contains(activityViewport(app), "SEMANTIC_DETAIL_LINE_2") {
		t.Fatalf("semantic entry must start collapsed")
	}

	// Click summary row -> expands detail.
	clickAt(app, 0, activityRowY(app, startDoc), 0)
	if !strings.Contains(activityViewport(app), "SEMANTIC_DETAIL_LINE_2") {
		t.Fatalf("clicking semantic entry must expand detail:\n%s", activityViewport(app))
	}

	// Click last detail line -> collapses back.
	app.mu.Lock()
	bodyDoc := entry.startLine + entry.lineCount - 1
	app.mu.Unlock()
	if bodyDoc <= startDoc {
		t.Fatalf("expected expanded semantic entry lineCount > 1, got start=%d body=%d", startDoc, bodyDoc)
	}
	clickAt(app, 0, activityRowY(app, bodyDoc), 0)
	if strings.Contains(activityViewport(app), "SEMANTIC_DETAIL_LINE_2") {
		t.Fatalf("clicking expanded semantic entry must collapse detail:\n%s", activityViewport(app))
	}
}

// --- P1 #7: Clickable direct !cmd / !!cmd bash blocks ---

func TestP1_7_DirectBashBlockClickExpandsCollapsedOutput(t *testing.T) {
	for _, excluded := range []bool{false, true} {
		name := "bang_cmd"
		if excluded {
			name = "double_bang_cmd"
		}
		t.Run(name, func(t *testing.T) {
			app := NewApp(AppConfig{Columns: 100, Rows: 40})
			var rows []string
			for i := 1; i <= 26; i++ {
				rows = append(rows, fmt.Sprintf("bash-out-%02d", i))
			}
			code := 0
			app.mu.Lock()
			e := &bashExecEntry{
				command:  "seq 26",
				excluded: excluded,
				exitCode: &code,
				output:   strings.Join(rows, "\n"),
			}
			app.appendBashEntryLocked(e)
			docLine := e.tb.startLine + 1
			app.mu.Unlock()

			before := activityViewport(app)
			if strings.Contains(before, "bash-out-01") || !strings.Contains(before, "... 6 more lines") {
				t.Fatalf("expected collapsed bash block hiding first 6 lines, got:\n%s", before)
			}

			// Click collapsed bash block -> expands full output.
			clickAt(app, 0, activityRowY(app, docLine), 0)
			after := activityViewport(app)
			if !strings.Contains(after, "bash-out-01") || !strings.Contains(after, "to collapse") {
				t.Fatalf("clicking collapsed bash block must expand full output, got:\n%s", after)
			}

			// Clicking again while already expanded keeps it expanded (matches Core bash-execution.ts:104-119).
			clickAt(app, 0, activityRowY(app, docLine), 0)
			stillExpanded := activityViewport(app)
			if !strings.Contains(stillExpanded, "bash-out-01") {
				t.Fatalf("clicking an already-expanded bash block must not collapse it, got:\n%s", stillExpanded)
			}
		})
	}
}

// --- P1 #8: Click vs drag / modifier-click / double & triple click guards ---

func TestP1_8_DragAwayAndBackNeverTogglesCard(t *testing.T) {
	app := activityKeysApp(t)
	y := activityRowY(app, 1)

	// Press at (4, y), drag out to (12, y), drag back to (4, y), release at (4, y).
	app.Update(tea.MouseClickMsg{X: 4, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 12, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 4, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseReleaseMsg{X: 4, Y: y, Button: tea.MouseLeft})

	if strings.Contains(activityViewport(app), "+new") {
		t.Fatalf("drag-away-and-back must NOT toggle activity card:\n%s", activityViewport(app))
	}
}

func TestP1_8_ModifierClicksNeverToggleCard(t *testing.T) {
	mods := []struct {
		name string
		mod  tea.KeyMod
	}{
		{"shift", tea.ModShift},
		{"alt", tea.ModAlt},
		{"ctrl", tea.ModCtrl},
	}
	for _, tc := range mods {
		t.Run(tc.name, func(t *testing.T) {
			app := activityKeysApp(t)
			y := activityRowY(app, 1)
			clickAt(app, 0, y, tc.mod)
			if strings.Contains(activityViewport(app), "+new") {
				t.Fatalf("%s+click must NOT toggle activity card:\n%s", tc.name, activityViewport(app))
			}
		})
	}
}

func TestP1_8_DoubleClickSelectsWordAndTripleClickSelectsLine(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 20})
	app.mu.Lock()
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: []string{"hello world-item third"}})
	app.mu.Unlock()

	y := activityRowY(app, 0)
	// First click on "world-item" (col 8 is 'r').
	clickAt(app, 8, y, 0)
	// Second click (double-click) selects "world-item".
	cmd2 := clickAt(app, 8, y, 0)
	if cmd2 == nil {
		t.Fatalf("double-click on word must return clipboard copy command")
	}
	app.mu.Lock()
	sel2 := extractSelectedText(app.vp.Lines(), app.selStart, app.selEnd)
	hasSel2 := app.hasSelection
	app.mu.Unlock()
	if !hasSel2 || sel2 != "world-item" {
		t.Fatalf("double-click selected %q (hasSelection=%v), want %q", sel2, hasSel2, "world-item")
	}

	// Third click (triple-click) selects the entire line.
	cmd3 := clickAt(app, 8, y, 0)
	if cmd3 == nil {
		t.Fatalf("triple-click must return clipboard copy command")
	}
	app.mu.Lock()
	sel3 := extractSelectedText(app.vp.Lines(), app.selStart, app.selEnd)
	hasSel3 := app.hasSelection
	app.mu.Unlock()
	if !hasSel3 || sel3 != "hello world-item third" {
		t.Fatalf("triple-click selected %q (hasSelection=%v), want %q", sel3, hasSel3, "hello world-item third")
	}
}

func TestP1_8_DoubleClickOnCardWordSelectsInsteadOfCollapsingBack(t *testing.T) {
	app := activityKeysApp(t)
	// Find column of "edit" on card row 1.
	app.mu.Lock()
	line := ansi.Strip(app.vp.Lines()[1])
	app.mu.Unlock()
	wordCol := strings.Index(line, "edit")
	if wordCol < 0 {
		t.Fatalf("expected 'edit' in card row 1, got %q", line)
	}
	y := activityRowY(app, 1)

	// Click 1 expands the card.
	clickAt(app, wordCol+1, y, 0)
	if !strings.Contains(activityViewport(app), "+new") {
		t.Fatalf("first click on card should expand detail")
	}
	// Rapid Click 2 on the word "edit" must select the word, NOT toggle-collapse the card!
	cmd := clickAt(app, wordCol+1, y, 0)
	if cmd == nil {
		t.Fatalf("double-click on card word must copy selected word")
	}
	if !strings.Contains(activityViewport(app), "+new") {
		t.Fatalf("double-click on card word must NOT toggle-collapse the card")
	}
	app.mu.Lock()
	selected := extractSelectedText(app.vp.Lines(), app.selStart, app.selEnd)
	app.mu.Unlock()
	if selected != "edit" {
		t.Fatalf("double-click on card selected %q, want %q", selected, "edit")
	}
}
