package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

var allPickerKinds = []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerTheme, pickerResume, pickerTree, pickerFork}

// placementApp has a 60-line transcript, one history entry, and the draft "my draft" with the
// cursor moved two columns left.
func placementApp(t *testing.T, settings string, cols, rows int) *App {
	t.Helper()
	dir := t.TempDir()
	writeSettings(t, dir, settings)
	app := NewApp(AppConfig{AgentDir: dir})
	app.Update(tea.WindowSizeMsg{Width: cols, Height: rows})
	app.mu.Lock()
	for i := 0; i < 60; i++ {
		app.appendTranscriptNoticeLocked(fmt.Sprintf("transcript line %02d", i), "info")
	}
	app.editor.AddToHistory("an earlier prompt")
	app.mu.Unlock()
	typeText(app, "my draft")
	app.Update(keySpecial(tea.KeyLeft))
	app.Update(keySpecial(tea.KeyLeft))
	return app
}

// openPicker opens a picker through the path the app uses. /history opens from the editor, so its
// draft is empty.
func openPicker(app *App, kind pickerKind) {
	if kind == pickerHistory {
		app.mu.Lock()
		app.editor.SetText("")
		app.mu.Unlock()
		typeText(app, "/history")
		app.Update(keySpecial(tea.KeyEnter))
		return
	}
	models := inlineModels(20)
	app.handlePickerLoaded(pickerLoadedMsg{
		kind: kind, models: models, state: rpc.SessionState{Model: &models[0]}, levels: []string{"off", "low", "high"},
		sessions: resumeTestSessions(), treeNodes: actionTree(), treeLeaf: "u2",
		forkMessages: []rpc.ForkMessage{{EntryID: "e1", Text: "first"}, {EntryID: "e2", Text: "second"}},
	})
}

func viewportHeight(app *App) int {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.vp.ViewportHeight
}

func TestPickersReplaceEditorByDefault(t *testing.T) {
	for _, kind := range allPickerKinds {
		t.Run(string(kind), func(t *testing.T) {
			app := placementApp(t, `{}`, 100, 40)
			if kind == pickerHistory {
				app.editor.SetText("")
			}
			before := app.View()
			height := viewportHeight(app)

			openPicker(app, kind)
			if app.picker == nil {
				t.Fatal("picker did not open")
			}
			open := renderedView(app)
			if strings.ContainsAny(open, "╭╮╰╯═") || strings.Contains(open, "my draft") {
				t.Fatalf("picker must replace the editor and draw no box:\n%s", open)
			}
			if !strings.Contains(open, "\n"+strings.Repeat("─", 100)) || !strings.Contains(open, "transcript line 59") {
				t.Fatalf("want full-width rules below a readable transcript:\n%s", open)
			}
			if n := strings.Count(open, "\n") + 1; n != 40 {
				t.Fatalf("frame has %d lines, want 40", n)
			}
			if h := viewportHeight(app); h >= height {
				t.Fatalf("viewport height %d did not shrink from %d", h, height)
			}

			app.Update(keySpecial(tea.KeyEscape))
			after := app.View()
			if app.picker != nil || stripTestANSI(after.Content) != stripTestANSI(before.Content) {
				t.Fatalf("closing must restore the frame, got:\n%s", stripTestANSI(after.Content))
			}
			if h := viewportHeight(app); h != height {
				t.Fatalf("viewport height %d, want %d back", h, height)
			}
			if before.Cursor == nil || after.Cursor == nil || before.Cursor.Position != after.Cursor.Position {
				t.Fatalf("cursor moved: before %+v, after %+v", before.Cursor, after.Cursor)
			}
		})
	}
}

func TestInlinePickerOnShortTerminalKeepsSelectionAndTranscript(t *testing.T) {
	app := placementApp(t, `{}`, 100, 40)
	openPicker(app, pickerModel)
	typeText(app, "model")
	for i := 0; i < 12; i++ {
		app.Update(keySpecial(tea.KeyDown))
	}
	app.Update(tea.WindowSizeMsg{Width: 100, Height: 14})
	view := renderedView(app)
	for _, want := range []string{"transcript line 59", "> model", "Model 12 model-12 [prov]", "(13/20)"} {
		if !strings.Contains(view, want) {
			t.Fatalf("missing %q after shrinking to 14 rows:\n%s", want, view)
		}
	}
	if n := strings.Count(view, "\n") + 1; n != 14 {
		t.Fatalf("frame has %d lines, want 14", n)
	}
}

func TestModalPickerStyleKeepsCenteredBox(t *testing.T) {
	for _, kind := range allPickerKinds {
		app := placementApp(t, `{"pickerStyle":"modal"}`, 100, 40)
		height := viewportHeight(app)
		openPicker(app, kind)
		view := renderedView(app)
		if !strings.Contains(view, "╭") || !strings.Contains(view, "═") || !strings.Contains(view, "▸ ") {
			t.Errorf("%s: want the centered box over the editor:\n%s", kind, view)
		}
		if h := viewportHeight(app); h != height {
			t.Errorf("%s: the box must not change the transcript height (%d, was %d)", kind, h, height)
		}
	}
}

func TestInvalidPickerStyleIsInlineWithOneNotice(t *testing.T) {
	for _, value := range []string{`"popup"`, `true`, `null`} {
		body := `{"pickerStyle":` + value + `}`
		app := placementApp(t, body, 100, 140)
		view := renderedView(app)
		if strings.Count(view, "pickerStyle") != 1 || !strings.Contains(view, `"inline"`) || !strings.Contains(view, `"modal"`) {
			t.Errorf("%s: want one notice naming the key and both values:\n%s", value, view)
		}
		openPicker(app, pickerModel)
		if strings.Contains(renderedView(app), "╭") {
			t.Errorf("%s: want the inline style", value)
		}
		if raw, _ := os.ReadFile(filepath.Join(app.agentDir, "settings.json")); string(raw) != body {
			t.Errorf("settings.json changed to %s", raw)
		}
	}
	for _, body := range []string{`{}`, `{"pickerStyle":"inline"}`, `{"pickerStyle":"modal"}`} {
		if strings.Contains(renderedView(placementApp(t, body, 100, 140)), "pickerStyle") {
			t.Errorf("%s: unexpected notice", body)
		}
	}
}

func TestPickerStyleRowSwitchesOpenPickerAndPersists(t *testing.T) {
	app := placementApp(t, `{"theme":"dark"}`, 100, 40)
	height := viewportHeight(app)
	openPicker(app, pickerSettings)
	typeText(app, "picker style")
	app.Update(keySpecial(tea.KeyEnter))
	if view := renderedView(app); !strings.Contains(view, "╭") || viewportHeight(app) != height {
		t.Fatalf("Enter must switch the open picker to the box at once:\n%s", view)
	}
	raw, err := os.ReadFile(filepath.Join(app.agentDir, "settings.json"))
	var saved map[string]any
	if err != nil || json.Unmarshal(raw, &saved) != nil || saved["pickerStyle"] != "modal" || saved["theme"] != "dark" {
		t.Fatalf("settings.json = %s (%v)", raw, err)
	}
	if got := readLocalSettings(app.agentDir).PickerStyle; got != pickerStyleModal {
		t.Fatalf("after restart PickerStyle = %q", got)
	}
	app.Update(keySpecial(tea.KeyEnter))
	if strings.Contains(renderedView(app), "╭") {
		t.Fatal("a second Enter must switch back to inline")
	}
}

// TestHistorySlashCommandPrintsCoreStatus verifies /history matches Pi Core:
// it prints "All transcript history is already visible." in the transcript and keeps the editor open.
func TestHistorySlashCommandPrintsCoreStatus(t *testing.T) {
	app := placementApp(t, `{}`, 100, 40)
	app.mu.Lock()
	app.editor.SetText("")
	app.mu.Unlock()
	typeText(app, "/history")
	app.Update(keySpecial(tea.KeyEnter))
	if app.picker != nil {
		t.Fatalf("/history must not open a picker; got %+v", app.picker.kind)
	}
	view := renderedView(app)
	if !strings.Contains(view, "All transcript history is already visible.") {
		t.Fatalf("missing Core /history status line:\n%s", view)
	}
	if !strings.Contains(view, "══") {
		t.Fatalf("editor must remain visible after /history:\n%s", view)
	}
}

// TestShortTerminalKeepsEveryPickerReadable checks all eight pickers at 14 rows with a filter typed.
func TestShortTerminalKeepsEveryPickerReadable(t *testing.T) {
	queries := map[pickerKind]string{pickerModel: "model", pickerScopedModels: "model", pickerSettings: "mode", pickerThinking: "o",
		pickerTheme: "a", pickerResume: "a", pickerTree: "o", pickerFork: "s", pickerHistory: "earlier"}
	for _, kind := range allPickerKinds {
		t.Run(string(kind), func(t *testing.T) {
			app := placementApp(t, `{}`, 100, 14)
			height := viewportHeight(app)
			closed := strings.Split(renderedView(app), "\n")
			openPicker(app, kind)
			typeText(app, queries[kind])
			view := renderedView(app)
			lines := strings.Split(view, "\n")
			if len(app.picker.filtered) == 0 {
				t.Fatalf("query %q matches nothing", queries[kind])
			}
			if !strings.Contains(view, "transcript line 59") {
				t.Errorf("no transcript line shows:\n%s", view)
			}
			if !strings.Contains(view, "> "+queries[kind]) && !strings.Contains(view, "Type to search: "+queries[kind]) {
				t.Errorf("the filter text is hidden:\n%s", view)
			}
			if !strings.Contains(view, "→ ") && !strings.Contains(view, "› ") {
				t.Errorf("the selected row is hidden:\n%s", view)
			}
			if len(lines) != 14 || lines[13] != closed[13] {
				t.Errorf("want 14 lines ending in the footer:\n%s", view)
			}

			// Growing back restores the full layout with the same filter.
			app.Update(tea.WindowSizeMsg{Width: 100, Height: 40})
			if n := len(strings.Split(renderedView(app), "\n")); n != 40 || app.picker.query != queries[kind] {
				t.Errorf("after growing: %d lines, query %q", n, app.picker.query)
			}
			app.Update(tea.WindowSizeMsg{Width: 100, Height: 14})
			app.Update(keySpecial(tea.KeyEscape)) // clears the filter
			app.Update(keySpecial(tea.KeyEscape))
			if h := viewportHeight(app); app.picker != nil || h != height {
				t.Errorf("viewport height %d after closing, want %d", h, height)
			}
		})
	}
}

// TestInlinePickerViewportHeightFollowsEveryChange checks the stored height, which scrolling uses,
// against the drawn frame while the picker's line count changes.
func TestInlinePickerViewportHeightFollowsEveryChange(t *testing.T) {
	app := placementApp(t, `{}`, 100, 40)
	openPicker(app, pickerModel)
	check := func(step string) {
		t.Helper()
		stored := viewportHeight(app) // before View, which refreshes it
		if view := renderedView(app); viewportHeight(app) != stored {
			t.Errorf("%s: stored height %d, drawn height %d:\n%s", step, stored, viewportHeight(app), view)
		}
	}
	check("open")
	full := viewportHeight(app)
	typeText(app, "model-07")
	check("filter")
	if h := viewportHeight(app); h <= full {
		t.Errorf("filtering to one row left the transcript at %d rows, was %d", h, full)
	}
	app.Update(keySpecial(tea.KeyEscape))
	check("clear filter")
	app.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown})
	check("wheel")
	app.Update(keySpecial(tea.KeyEnter))
	check("select")
	if app.picker != nil {
		t.Fatal("Enter must close /model")
	}
}

// TestInlinePickerPagesByVisibleRows checks PgDn in both styles: visible rows minus one.
func TestInlinePickerPagesByVisibleRows(t *testing.T) {
	for _, tc := range []struct {
		settings string
		rows     int
		want     int
	}{
		{`{}`, 40, 9}, // ten rows show
		{`{}`, 14, 1}, // one row shows, and a page still moves
		{`{"pickerStyle":"modal"}`, 20, 9},
	} {
		app := placementApp(t, tc.settings, 100, tc.rows)
		openPicker(app, pickerModel)
		app.Update(keySpecial(tea.KeyPgDown))
		if app.picker.cursor != tc.want {
			t.Errorf("%s at %d rows: PgDn moved to %d, want %d", tc.settings, tc.rows, app.picker.cursor, tc.want)
		}
	}
}

// TestInlinePickerKeepsScrolledTranscript checks that a scrolled-up transcript is back where it was after closing.
func TestInlinePickerKeepsScrolledTranscript(t *testing.T) {
	app := placementApp(t, `{}`, 100, 40)
	app.ScrollViewport(-3)
	before := renderedView(app)
	openPicker(app, pickerTree)
	app.Update(keySpecial(tea.KeyEscape))
	if after := renderedView(app); after != before {
		t.Fatalf("closing moved the transcript:\n%s\nwant:\n%s", after, before)
	}
}
