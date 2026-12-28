package main

import (
	"fmt"
	"strings"
	"testing"
	"time"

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
	// Enter inspect/list view so card 1 stays at docLine 1 when expanded.
	app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl})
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

// --- P1 #5: head-tail resting hover & click parity ---

func TestP1_5_HeadTailWithHiddenMiddleHoverAndClick(t *testing.T) {
	app := NewApp(AppConfig{Columns: 120, Rows: 40})
	app.prefs.RestingMode = restingHeadTail
	for i := 0; i < 6; i++ {
		app.mu.Lock()
		app.appendToolCardLocked(markdown.ToolCard{
			Name:    "read",
			Summary: fmt.Sprintf("read f%d.go", i),
			Output:  fmt.Sprintf("DETAIL_BODY_%d", i),
		})
		app.mu.Unlock()
	}

	app.mu.Lock()
	g := app.activityGroups[0]
	start := g.startLine
	count := g.lineCount
	topY := app.viewportTopYLocked()
	hoverSeq := hoverBgSequence(app.palette)
	app.mu.Unlock()

	if count != 5 {
		t.Fatalf("6-card resting head-tail must draw 5 lines (2 head + omitted + 2 tail), got %d", count)
	}
	if hoverSeq == "" {
		t.Fatalf("expected non-empty HoverBg SGR prefix")
	}

	// Hovering ANY row (head row 0, omitted row 2, tail row 4) must highlight the ENTIRE group span.
	for _, probeRel := range []int{0, 2, 4} {
		app.Update(tea.MouseMotionMsg{X: 4, Y: activityRowY(app, start+probeRel)})
		frameLines := strings.Split(app.View().Content, "\n")
		for rel := 0; rel < count; rel++ {
			row := frameLines[topY+start+rel]
			if !strings.Contains(row, hoverSeq) {
				t.Fatalf("hovering head-tail row %d with hidden middle must highlight entire group; row %d missing HoverBg in %q",
					probeRel, rel, row)
			}
		}
	}

	// Clicking a head row (row 0) opens the full group list view with [collapse] and ALL card details closed.
	clickRow(app, activityRowY(app, start+0))
	plain := activityViewport(app)
	if !strings.Contains(plain, "[collapse]") {
		t.Fatalf("clicking head row of hidden-middle group must open list view with [collapse], got:\n%s", plain)
	}
	if n := activityLineCount(app); n != 7 {
		t.Fatalf("list view of 6 cards + [collapse] must have 7 lines, got %d:\n%s", n, plain)
	}
	if strings.Contains(plain, "DETAIL_BODY_") {
		t.Fatalf("clicking hidden-middle group must keep all card details closed, got:\n%s", plain)
	}

	// Click [collapse] to return to resting head-tail, then click a tail row (row 4).
	clickRow(app, activityRowY(app, start+0))
	if n := activityLineCount(app); n != 5 {
		t.Fatalf("clicking [collapse] must return to 5-line head-tail view, got %d", n)
	}
	clickRow(app, activityRowY(app, start+4))
	plainAfterTail := activityViewport(app)
	if !strings.Contains(plainAfterTail, "[collapse]") || activityLineCount(app) != 7 || strings.Contains(plainAfterTail, "DETAIL_BODY_") {
		t.Fatalf("clicking tail row of hidden-middle group must open list view with [collapse] and all details closed, got:\n%s", plainAfterTail)
	}
}

func TestP1_5_HeadTailWithoutHiddenMiddleClickOpensListAndOnlyClickedCard(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	topY := app.viewportTopYLocked()
	hoverSeq := hoverBgSequence(app.palette)
	app.mu.Unlock()

	// Without hidden middle, hovering row 1 highlights ONLY row 1 (not row 0).
	app.Update(tea.MouseMotionMsg{X: 4, Y: activityRowY(app, 1)})
	frameLines := strings.Split(app.View().Content, "\n")
	if strings.Contains(frameLines[topY+0], hoverSeq) {
		t.Fatalf("head-tail without hidden middle must NOT highlight sibling row 0 when hovering row 1")
	}
	if !strings.Contains(frameLines[topY+1], hoverSeq) {
		t.Fatalf("head-tail without hidden middle must highlight hovered row 1")
	}

	// Clicking card 1 (edit b.go) enters group list view with [collapse] and opens ONLY card 1.
	clickRow(app, activityRowY(app, 1))
	plain := activityViewport(app)
	if !strings.Contains(plain, "[collapse]") {
		t.Fatalf("clicking card in head-tail without hidden middle must enter list view with [collapse], got:\n%s", plain)
	}
	if !strings.Contains(plain, "+new") {
		t.Fatalf("clicked card (edit b.go) must be expanded, got:\n%s", plain)
	}
	if strings.Contains(plain, "package main") {
		t.Fatalf("sibling card (read a.go) must stay closed, got:\n%s", plain)
	}
}

// --- P1 #9: Ctrl+T preserves non-thinking overrides & persists hideThinkingBlock ---

func TestP1_9_CtrlTPreservesToolCardOverridesAndPersistsHideThinking(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark"}`)
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: dir})
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.appendToolCardLocked(markdown.ToolCard{
		Name:            "thinking",
		Summary:         "Thinking",
		Output:          "SECRET_REASONING_BODY",
		OutputReasoning: true,
	})
	app.appendToolCardLocked(markdown.ToolCard{
		Name:    "edit",
		Summary: "edit b.go",
		Output:  "--- a/b.go\n+++ b/b.go\n@@ -1 +1 @@\n-old\n+KEEP_THIS_DIFF",
	})
	g := app.activityGroups[0]
	g.inspect = true
	trueVal1, trueVal2 := true, true
	g.cards[0].expanded = &trueVal1
	g.cards[1].expanded = &trueVal2
	app.updateActivityGroupLocked(g)
	app.mu.Unlock()

	before := activityViewport(app)
	if !strings.Contains(before, "SECRET_REASONING_BODY") || !strings.Contains(before, "+KEEP_THIS_DIFF") {
		t.Fatalf("precondition failed: expected both thinking and tool card expanded, got:\n%s", before)
	}

	// First Ctrl+T hides thinking, preserves tool card override & list view, and persists hideThinkingBlock=true.
	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	afterHide := activityViewport(app)
	if strings.Contains(afterHide, "SECRET_REASONING_BODY") {
		t.Fatalf("Ctrl+T must hide thinking reasoning, got:\n%s", afterHide)
	}
	if !strings.Contains(afterHide, "+KEEP_THIS_DIFF") {
		t.Fatalf("Ctrl+T must preserve non-thinking tool card expanded override, got:\n%s", afterHide)
	}
	app.mu.Lock()
	thinkOverride := g.cards[0].expanded
	toolOverride := g.cards[1].expanded
	app.mu.Unlock()
	if thinkOverride != nil {
		t.Fatalf("Ctrl+T must clear thinking card expanded override, got %v", *thinkOverride)
	}
	if toolOverride == nil || !*toolOverride {
		t.Fatalf("Ctrl+T must preserve tool card expanded override=true, got %v", toolOverride)
	}

	m := readSettingsMap(t, dir)
	if string(m["hideThinkingBlock"]) != "true" {
		t.Fatalf("Ctrl+T must persist hideThinkingBlock=true to settings.json, got %s", m["hideThinkingBlock"])
	}
	if string(m["theme"]) != `"dark"` {
		t.Fatalf("Ctrl+T persistence must keep existing settings.json keys, got %s", m["theme"])
	}
	if reopened := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: dir}); reopened.showThinking {
		t.Fatalf("restarted app must honor persisted hideThinkingBlock=true")
	}

	// Second Ctrl+T shows thinking again (collapsed because its override was cleared) while keeping tool card expanded.
	app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	afterShow := activityViewport(app)
	if strings.Contains(afterShow, "SECRET_REASONING_BODY") {
		t.Fatalf("thinking card must stay collapsed after its override was cleared by Ctrl+T, got:\n%s", afterShow)
	}
	if !strings.Contains(afterShow, "+KEEP_THIS_DIFF") {
		t.Fatalf("second Ctrl+T must still preserve tool card expanded override, got:\n%s", afterShow)
	}
	m2 := readSettingsMap(t, dir)
	if string(m2["hideThinkingBlock"]) != "false" {
		t.Fatalf("second Ctrl+T must persist hideThinkingBlock=false, got %s", m2["hideThinkingBlock"])
	}
}

// --- P2 #11: Interactive scrollbar click & drag ---

func TestP2_11_InteractiveScrollbarClickAndDrag(t *testing.T) {
	app := newSizedApp(100, 16)
	app.mu.Lock()
	app.prefs.RestingMode = restingHeadTail
	app.appendToolCardLocked(markdown.ToolCard{
		Name:    "edit",
		Summary: "edit card.go",
		Output:  "--- a/card.go\n+++ b/card.go\n@@ -1 +1 @@\n-old\n+NEVER_EXPAND_ON_SCROLLBAR",
	})
	var many []string
	many = append(many, app.vp.Lines()...)
	for i := 0; i < 80; i++ {
		many = append(many, fmt.Sprintf("scrollable transcript line %03d", i))
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: many})
	vh := app.computeViewportHeightLocked()
	topY := app.viewportTopYLocked()
	app.vp.ScrollToEnd(vh)
	maxTop := app.vp.ScrollTop
	app.markScrollbarActivityLocked(vh)
	app.mu.Unlock()

	// Confirm the scrollbar actually renders in column cols-1.
	framePlain := strings.Split(ansi.Strip(app.View().Content), "\n")
	sbRow := framePlain[topY]
	if !strings.HasSuffix(sbRow, "│") && !strings.HasSuffix(sbRow, "┃") {
		t.Fatalf("expected scrollbar glyph at right edge of row %d, got %q", topY, sbRow)
	}

	// Left-click at top of scrollbar (cols-1, topY) jumps to ScrollTop=0 with FollowEnd=false,
	// without starting text selection or toggling the card at line 0.
	_, cmd := app.Update(tea.MouseClickMsg{X: 99, Y: topY, Button: tea.MouseLeft})
	_ = cmd
	app.mu.Lock()
	topAfterClick := app.vp.ScrollTop
	followAfterClick := app.vp.FollowEnd
	selecting := app.selecting
	hasSel := app.hasSelection
	app.mu.Unlock()
	if topAfterClick != 0 || followAfterClick {
		t.Fatalf("clicking top of scrollbar: got (ScrollTop=%d, FollowEnd=%v), want (0, false)", topAfterClick, followAfterClick)
	}
	if selecting || hasSel {
		t.Fatalf("scrollbar click must not start text selection: selecting=%v hasSelection=%v", selecting, hasSel)
	}

	// Drag smoothly to midpoint of viewport track.
	midY := topY + vh/2
	app.Update(tea.MouseMotionMsg{X: 99, Y: midY, Button: tea.MouseLeft})
	app.mu.Lock()
	midTop := app.vp.ScrollTop
	midFollow := app.vp.FollowEnd
	app.mu.Unlock()
	if midTop <= 0 || midTop >= maxTop || midFollow {
		t.Fatalf("dragging scrollbar to midpoint: got (ScrollTop=%d, FollowEnd=%v), want (0 < top < %d, false)", midTop, midFollow, maxTop)
	}

	// Drag to bottom of track and release -> re-arms FollowEnd and returns no clipboard copy.
	app.Update(tea.MouseMotionMsg{X: 99, Y: topY + vh - 1, Button: tea.MouseLeft})
	_, relCmd := app.Update(tea.MouseReleaseMsg{X: 99, Y: topY + vh - 1, Button: tea.MouseLeft})
	_ = relCmd
	app.mu.Lock()
	endTop := app.vp.ScrollTop
	endFollow := app.vp.FollowEnd
	endSel := app.hasSelection
	app.mu.Unlock()
	if endTop != maxTop || !endFollow {
		t.Fatalf("dragging scrollbar to bottom: got (ScrollTop=%d, FollowEnd=%v), want (%d, true)", endTop, endFollow, maxTop)
	}
	if endSel {
		t.Fatalf("scrollbar release left stale selection")
	}
	// Motion after release must NOT continue scrubbing the scrollbar.
	app.Update(tea.MouseMotionMsg{X: 99, Y: topY})
	app.mu.Lock()
	afterReleaseTop := app.vp.ScrollTop
	app.mu.Unlock()
	if afterReleaseTop != maxTop {
		t.Fatalf("motion after scrollbar release must not continue dragging: got ScrollTop=%d want %d", afterReleaseTop, maxTop)
	}
	if strings.Contains(activityViewport(app), "+NEVER_EXPAND_ON_SCROLLBAR") {
		t.Fatalf("clicking/dragging scrollbar must never toggle an activity card")
	}
}

// --- P2 #13: Mouse wheel hover hygiene, Alt+wheel step & overlay routing ---

func TestP2_13_MouseWheelHoverHygieneAltStepAndOverlayRouting(t *testing.T) {
	t.Run("wheel clears off-cursor hover highlight", func(t *testing.T) {
		app := newSizedApp(100, 16)
		app.mu.Lock()
		app.prefs.RestingMode = restingHeadTail
		var pre []string
		for i := 0; i < 40; i++ {
			pre = append(pre, fmt.Sprintf("plain transcript row %02d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: pre})
		app.appendToolCardLocked(markdown.ToolCard{
			Name:    "read",
			Summary: "read target.go",
			Output:  "content",
		})
		g := app.activityGroups[0]
		cardDoc := g.startLine
		vh := app.computeViewportHeightLocked()
		topY := app.viewportTopYLocked()
		app.vp.ScrollToEnd(vh)
		cardScreenY := topY + (cardDoc - app.vp.ScrollTop)
		hoverSeq := hoverBgSequence(app.palette)
		app.mu.Unlock()

		// Hover the card row and verify HoverBg renders on it.
		app.Update(tea.MouseMotionMsg{X: 4, Y: cardScreenY})
		beforeLines := strings.Split(app.View().Content, "\n")
		if !strings.Contains(beforeLines[cardScreenY], hoverSeq) {
			t.Fatalf("expected HoverBg on hovered card row %d", cardScreenY)
		}

		// Wheel up while cursor stays at cardScreenY -> card moves off screen and a plain row sits under cursor.
		app.Update(tea.MouseWheelMsg{X: 4, Y: cardScreenY, Button: tea.MouseWheelUp})
		afterLines := strings.Split(app.View().Content, "\n")
		for y := topY; y < topY+vh; y++ {
			if strings.Contains(afterLines[y], hoverSeq) {
				t.Fatalf("wheel scroll left stale HoverBg on viewport row %d: %q", y, afterLines[y])
			}
		}
		if active, _ := activityHover(app); active {
			t.Fatalf("hoverActive must clear when a non-interactive row scrolls under the cursor")
		}
	})

	t.Run("alt+wheel scales scroll step", func(t *testing.T) {
		app := newSizedApp(100, 16)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 100; i++ {
			lines = append(lines, fmt.Sprintf("row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		startTop := app.vp.ScrollTop
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 4, Y: 4, Button: tea.MouseWheelUp})
		app.mu.Lock()
		normalDelta := startTop - app.vp.ScrollTop
		afterNormal := app.vp.ScrollTop
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 4, Y: 4, Button: tea.MouseWheelUp, Mod: tea.ModAlt})
		app.mu.Lock()
		altDelta := afterNormal - app.vp.ScrollTop
		app.mu.Unlock()

		if normalDelta != 3 {
			t.Fatalf("normal wheel step = %d, want 3", normalDelta)
		}
		if altDelta < normalDelta*3 {
			t.Fatalf("Alt+wheel step = %d, want at least 3x normal (%d)", altDelta, normalDelta*3)
		}
	})

	t.Run("wheel routes to semantic overlay log without scrolling transcript", func(t *testing.T) {
		app := newSizedApp(100, 24)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 80; i++ {
			lines = append(lines, fmt.Sprintf("bg row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		bgTop := app.vp.ScrollTop

		var logLines []rpc.SemanticTextLine
		for i := 0; i < 30; i++ {
			logLines = append(logLines, rpc.SemanticTextLine{Text: fmt.Sprintf("log line %02d", i)})
		}
		followEnd := true
		app.semanticSurfaces["sem:log"] = &semanticSurfaceEntry{
			SurfaceKey: "sem:log",
			Slot:       "overlay",
			Node: &rpc.SemanticNode{
				Kind:      "log",
				MaxHeight: 8,
				FollowEnd: &followEnd,
				Lines:     logLines,
			},
		}
		app.semanticOrder = append(app.semanticOrder, "sem:log")
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 10, Y: 10, Button: tea.MouseWheelUp})
		app.mu.Lock()
		gotBgTop := app.vp.ScrollTop
		logOff := app.semanticSurfaces["sem:log"].LogOffset
		app.mu.Unlock()

		if gotBgTop != bgTop {
			t.Fatalf("wheel with semantic overlay open scrolled background transcript: %d -> %d", bgTop, gotBgTop)
		}
		if logOff == nil || *logOff >= 22 {
			t.Fatalf("wheel up must scroll semantic log upward from maxStart=22, got LogOffset=%v", logOff)
		}
	})

	t.Run("wheel routes to extension select dialog without scrolling transcript", func(t *testing.T) {
		app := newSizedApp(100, 24)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 80; i++ {
			lines = append(lines, fmt.Sprintf("bg row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		app.dialogs = append(app.dialogs, dialogEntry{
			Request: rpc.UIRequest{
				ID:      "d1",
				Method:  "select",
				Title:   "Pick one",
				Options: []string{"first", "second", "third"},
			},
			Selected: 0,
		})
		app.syncViewportHeightLocked()
		bgTop := app.vp.ScrollTop
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 10, Y: 10, Button: tea.MouseWheelDown})
		app.mu.Lock()
		gotBgTop := app.vp.ScrollTop
		sel := app.dialogs[0].Selected
		app.mu.Unlock()
		if gotBgTop != bgTop {
			t.Fatalf("wheel with dialog open scrolled background transcript: %d -> %d", bgTop, gotBgTop)
		}
		if sel != 1 {
			t.Fatalf("wheel down in select dialog: Selected = %d, want 1", sel)
		}
	})

	t.Run("wheel routes to info panel without scrolling transcript", func(t *testing.T) {
		app := newSizedApp(100, 20)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 80; i++ {
			lines = append(lines, fmt.Sprintf("bg row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		bgTop := app.vp.ScrollTop
		var panelLines []string
		for i := 0; i < 40; i++ {
			panelLines = append(panelLines, fmt.Sprintf("hotkey row %02d", i))
		}
		app.infoPanel = &infoPanel{title: "Keyboard shortcuts", lines: panelLines}
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 10, Y: 10, Button: tea.MouseWheelDown})
		app.mu.Lock()
		gotBgTop := app.vp.ScrollTop
		gotOffset := app.infoPanel.offset
		app.mu.Unlock()
		if gotBgTop != bgTop {
			t.Fatalf("wheel with info panel open scrolled background transcript: %d -> %d", bgTop, gotBgTop)
		}
		if gotOffset <= 0 {
			t.Fatalf("wheel down must scroll info panel forward, got offset=%d", gotOffset)
		}
	})

	t.Run("wheel routes to semantic overlay selectable list without scrolling transcript", func(t *testing.T) {
		app := newSizedApp(100, 24)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 80; i++ {
			lines = append(lines, fmt.Sprintf("bg row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		bgTop := app.vp.ScrollTop
		app.semanticSurfaces["sem:list"] = &semanticSurfaceEntry{
			SurfaceKey: "sem:list",
			Slot:       "overlay",
			SelectedID: "item-1",
			Node: &rpc.SemanticNode{
				Kind: "list",
				ListItems: []rpc.SemanticListItem{
					{ID: "item-1", Label: "One"},
					{ID: "item-2", Label: "Two"},
					{ID: "item-3", Label: "Three"},
				},
			},
		}
		app.semanticOrder = append(app.semanticOrder, "sem:list")
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 10, Y: 10, Button: tea.MouseWheelDown})
		app.mu.Lock()
		gotBgTop := app.vp.ScrollTop
		gotSel := app.semanticSurfaces["sem:list"].SelectedID
		app.mu.Unlock()
		if gotBgTop != bgTop {
			t.Fatalf("wheel with semantic list overlay scrolled background transcript: %d -> %d", bgTop, gotBgTop)
		}
		if gotSel != "item-2" {
			t.Fatalf("wheel down in semantic list overlay: SelectedID = %q, want %q", gotSel, "item-2")
		}
	})

	t.Run("wheel does not scroll transcript behind raw overlay", func(t *testing.T) {
		app := newSizedApp(100, 24)
		app.mu.Lock()
		var lines []string
		for i := 0; i < 80; i++ {
			lines = append(lines, fmt.Sprintf("bg row %03d", i))
		}
		app.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
		vh := app.computeViewportHeightLocked()
		app.vp.ScrollToEnd(vh)
		bgTop := app.vp.ScrollTop
		app.overlays = append(app.overlays, overlayEntry{ID: "ov1", Lines: []string{"raw overlay"}})
		app.mu.Unlock()

		app.Update(tea.MouseWheelMsg{X: 10, Y: 10, Button: tea.MouseWheelUp})
		app.mu.Lock()
		gotBgTop := app.vp.ScrollTop
		app.mu.Unlock()
		if gotBgTop != bgTop {
			t.Fatalf("wheel with raw overlay open scrolled background transcript: %d -> %d", bgTop, gotBgTop)
		}
	})
}

// --- P2 #14: Ctrl+X copies screen-mode selection from lastFrameLines ---

func TestP2_14_CtrlXCopiesScreenModeSelectionFromLastFrameLines(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 20})
	app.mu.Lock()
	var vpLines []string
	for i := 0; i < 30; i++ {
		vpLines = append(vpLines, "VIEWPORT_ROW_MUST_NOT_BE_COPIED")
	}
	app.vp.ApplyMutation(viewport.MutationSetLines{Lines: vpLines})
	app.footerLines = []string{"FOOTER_TARGET_TEXT trailing"}
	app.mu.Unlock()

	// Render a frame so lastFrameLines contains the footer row.
	_ = app.View()

	app.mu.Lock()
	footerY := -1
	for y, l := range app.lastFrameLines {
		if strings.Contains(ansi.Strip(l), "FOOTER_TARGET_TEXT") {
			footerY = y
			break
		}
	}
	app.mu.Unlock()
	if footerY < 0 {
		t.Fatalf("footer line not found in lastFrameLines")
	}

	// Drag across "FOOTER_TARGET_TEXT" (cols 0..17) on the footer row (screen mode).
	app.Update(tea.MouseClickMsg{X: 0, Y: footerY, Button: tea.MouseLeft})
	app.Update(tea.MouseMotionMsg{X: 17, Y: footerY, Button: tea.MouseLeft})
	app.Update(tea.MouseReleaseMsg{X: 17, Y: footerY, Button: tea.MouseLeft})

	app.mu.Lock()
	isScreen := app.selScreenMode
	hasSel := app.hasSelection
	app.notifyText = ""
	app.flashes = nil
	app.mu.Unlock()
	if !isScreen || !hasSel {
		t.Fatalf("precondition failed: expected screen-mode selection active, got selScreenMode=%v hasSelection=%v", isScreen, hasSel)
	}

	// Press Ctrl+X (kbMessageCopy) and inspect the clipboard payload from the returned BatchMsg.
	_, cmd := app.Update(tea.KeyPressMsg{Code: 'x', Mod: tea.ModCtrl})
	if cmd == nil {
		t.Fatalf("Ctrl+X with active screen-mode selection must return clipboard copy cmd")
	}
	msg := cmd()
	var copied string
	if batch, ok := msg.(tea.BatchMsg); ok {
		for _, sub := range batch {
			if sub == nil {
				continue
			}
			// Only inspect the first (SetClipboard) cmd; skip the 1s flash tick timer.
			copied = fmt.Sprint(sub())
			break
		}
	} else {
		copied = fmt.Sprint(msg)
	}
	if copied != "FOOTER_TARGET_TEXT" {
		t.Fatalf("Ctrl+X copied %q, want %q from lastFrameLines", copied, "FOOTER_TARGET_TEXT")
	}
	app.mu.Lock()
	stillSel := app.hasSelection
	notice := app.notifyText
	flashCount := len(app.flashes)
	var flashID int
	if flashCount > 0 {
		flashID = app.flashes[0].id
	}
	app.mu.Unlock()
	if stillSel {
		t.Fatalf("Ctrl+X must clear hasSelection after copying")
	}
	if notice != "" {
		t.Fatalf("Ctrl+X must not pollute notifyText, got %q", notice)
	}
	if flashCount != 1 {
		t.Fatalf("Ctrl+X flash count = %d, want 1", flashCount)
	}
	viewLines := strings.Split(app.View().Content, "\n")
	if len(viewLines) == 0 {
		t.Fatalf("expected non-empty View() output")
	}
	wantPill := "\x1b[7m Copied! \x1b[27m"
	if !strings.Contains(viewLines[0], wantPill) {
		t.Fatalf("expected top-right reverse-video flash %q on row 0, got %q", wantPill, viewLines[0])
	}
	plainRow0 := ansi.Strip(viewLines[0])
	if !strings.HasSuffix(plainRow0, " Copied! ") {
		t.Fatalf("expected row 0 to end with %q, got %q", " Copied! ", plainRow0)
	}
	if ansi.StringWidth(viewLines[0]) != app.cols {
		t.Fatalf("row 0 visible width = %d, want %d", ansi.StringWidth(viewLines[0]), app.cols)
	}
	app.Update(flashExpireMsg{id: flashID})
	afterExpire := strings.Split(app.View().Content, "\n")
	if strings.Contains(afterExpire[0], "Copied!") {
		t.Fatalf("expected flash to disappear after flashExpireMsg, got row 0 %q", afterExpire[0])
	}
}

func TestAltScreenFlashStackingAndSelectionHighlight(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 10})
	app.mu.Lock()
	app.headerLines = []string{"\x1b[38;2;120;180;255mheader-left\x1b[0m"}
	app.mu.Unlock()

	beforeLines := strings.Split(app.View().Content, "\n")

	app.mu.Lock()
	_ = app.flashLocked("Copied!", time.Second)
	_ = app.flashLocked("Second", time.Second)
	id0 := app.flashes[0].id
	id1 := app.flashes[1].id
	app.mu.Unlock()

	withFlashes := strings.Split(app.View().Content, "\n")
	if len(withFlashes) != len(beforeLines) {
		t.Fatalf("flashes must not shift layout height: got %d rows, want %d", len(withFlashes), len(beforeLines))
	}
	if !strings.Contains(withFlashes[0], "\x1b[38;2;120;180;255mheader-left") {
		t.Fatalf("flash overlay must preserve ANSI styling to the left, got %q", withFlashes[0])
	}
	if !strings.Contains(withFlashes[0], "\x1b[7m Copied! \x1b[27m") || !strings.HasSuffix(ansi.Strip(withFlashes[0]), " Copied! ") {
		t.Fatalf("expected first flash at top-right of row 0, got %q", withFlashes[0])
	}
	if !strings.Contains(withFlashes[1], "\x1b[7m Second \x1b[27m") || !strings.HasSuffix(ansi.Strip(withFlashes[1]), " Second ") {
		t.Fatalf("expected second flash stacked at top-right of row 1, got %q", withFlashes[1])
	}
	if ansi.StringWidth(withFlashes[0]) != 40 || ansi.StringWidth(withFlashes[1]) != 40 {
		t.Fatalf("flash row widths = (%d, %d), want (40, 40)", ansi.StringWidth(withFlashes[0]), ansi.StringWidth(withFlashes[1]))
	}

	// Expire first flash: second shifts up to row 0.
	app.Update(flashExpireMsg{id: id0})
	afterFirst := strings.Split(app.View().Content, "\n")
	if !strings.HasSuffix(ansi.Strip(afterFirst[0]), " Second ") {
		t.Fatalf("expected remaining flash on row 0, got %q", afterFirst[0])
	}
	if strings.Contains(afterFirst[1], "Second") {
		t.Fatalf("expected row 1 cleared after first flash expired, got %q", afterFirst[1])
	}

	// Expire second flash: clean screen.
	app.Update(flashExpireMsg{id: id1})
	afterAll := strings.Split(app.View().Content, "\n")
	if strings.Contains(afterAll[0], "Second") || strings.Contains(afterAll[0], "Copied!") {
		t.Fatalf("expected all flashes cleared, got row 0 %q", afterAll[0])
	}

	// Narrow terminal truncates the flash message without exceeding width.
	narrow := renderFlashLine("Copied!", 5)
	if ansi.StringWidth(narrow) != 5 || !strings.HasPrefix(narrow, "\x1b[7m") || !strings.HasSuffix(narrow, "\x1b[27m") {
		t.Fatalf("narrow flash = %q (width %d), want width 5 wrapped in SGR 7/27", narrow, ansi.StringWidth(narrow))
	}

	// Reverse-video selection highlight preserves ANSI fg/bg before, inside, and after selection.
	styled := "\x1b[38;2;100;100;100mfoo\x1b[0m\x1b[38;2;200;200;200mbar\x1b[0m"
	hl := highlightLineSelection(styled, 1, 4, ThemePalette{})
	wantHL := "\x1b[38;2;100;100;100mf\x1b[7moo\x1b[0m\x1b[7m\x1b[38;2;200;200;200m\x1b[7mba\x1b[27mr\x1b[0m"
	if hl != wantHL {
		t.Fatalf("highlightLineSelection = %q, want %q", hl, wantHL)
	}
}
