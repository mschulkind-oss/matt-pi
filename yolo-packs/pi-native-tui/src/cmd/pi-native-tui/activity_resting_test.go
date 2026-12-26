package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// toolStartMsg is a tool_execution_start event for a tool with no result yet.
func toolStartMsg(id, name, args string) rpcEventMsg {
	raw := fmt.Sprintf(`{"type":"tool_execution_start","toolCallId":%q,"toolName":%q,"args":%s}`, id, name, args)
	return rpcEventMsg{ev: rpc.Event{Type: "tool_execution_start", Raw: json.RawMessage(raw)}}
}

func omittedCards(names ...string) []*toolCardEntry {
	out := make([]*toolCardEntry, 0, len(names))
	for _, n := range names {
		out = append(out, &toolCardEntry{card: markdown.ToolCard{Name: n}})
	}
	return out
}

// TestOmittedBreakdownCoversNineteenCategories checks every Core category, its
// aliases, the memory_ prefix, singular and plural labels, display order, and
// that unknown names are counted last as other items.
func TestOmittedBreakdownCoversNineteenCategories(t *testing.T) {
	if len(omittedCategories) != 19 {
		t.Fatalf("omittedCategories has %d categories, want 19", len(omittedCategories))
	}
	cases := []struct {
		name, want string
	}{
		{"read", "1 read"},
		{"write", "1 write"},
		{"edit", "1 edit"},
		{"bash", "1 command"},
		{"powershell", "1 command"},
		{"shell", "1 command"},
		{"code", "1 script"},
		{"codemode", "1 script"},
		{"todo", "1 todo update"},
		{"background", "1 task control"},
		{"background_task", "1 task control"},
		{"bg_wait", "1 task control"},
		{"memory", "1 memory operation"},
		{"memory_search", "1 memory operation"},
		{"agent", "1 agent call"},
		{"subagent", "1 agent call"},
		{"thinking", "1 thought"},
		{"taskResult", "1 result update"},
		{"task", "1 result update"},
		{"backgroundWake", "1 wake-up"},
		{"watch", "1 watch update"},
		{"observation", "1 observation"},
		{"receipt", "1 receipt"},
		{"event", "1 event"},
		{"compaction", "1 compaction"},
		{"skill", "1 skill"},
		{"source", "1 source"},
		{"mystery", "1 other item"},
	}
	for _, c := range cases {
		if got := omittedBreakdown(omittedCards(c.name)); got != c.want {
			t.Fatalf("omittedBreakdown(%q) = %q, want %q", c.name, got, c.want)
		}
	}
	for _, plural := range []struct{ name, want string }{
		{"read", "2 reads"}, {"bash", "2 commands"}, {"memory_x", "2 memory operations"},
		{"taskResult", "2 result updates"}, {"thinking", "2 thoughts"},
	} {
		if got := omittedBreakdown(omittedCards(plural.name, plural.name)); got != plural.want {
			t.Fatalf("omittedBreakdown(2x %q) = %q, want %q", plural.name, got, plural.want)
		}
	}
	got := omittedBreakdown(omittedCards("mystery", "thinking", "read", "tool", "read"))
	if want := "2 reads · 1 thought · 2 other items"; got != want {
		t.Fatalf("mixed breakdown = %q, want %q", got, want)
	}
}

func TestReadLocalSettingsRestingMode(t *testing.T) {
	cases := map[string]string{
		``:                                             restingSummary,
		`{"activityView":{"headRows":3}}`:              restingSummary,
		`{"activityView":{"restingMode":"summary"}}`:   restingSummary,
		`{"activityView":{"restingMode":"head-tail"}}`: restingHeadTail,
		`{"activityView":{"restingMode":"bogus"}}`:     restingSummary,
		`{"activityView":"summary"}`:                   restingSummary,
	}
	for body, want := range cases {
		dir := t.TempDir()
		if body != "" {
			writeSettings(t, dir, body)
		}
		if got := readLocalSettings(dir).RestingMode; got != want {
			t.Fatalf("settings %q: RestingMode = %q, want %q", body, got, want)
		}
	}
}

func TestWriteActivityRestingModePreservesOtherFields(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"theme":"dark","activityView":{"headRows":3,"tailRows":1,"future":true}}`)
	if err := writeActivityRestingMode(dir, restingSummary); err != nil {
		t.Fatalf("writeActivityRestingMode: %v", err)
	}
	m := readSettingsMap(t, dir)
	if string(m["theme"]) != `"dark"` {
		t.Fatalf("unrelated theme key lost: %s", m["theme"])
	}
	var view map[string]any
	if err := json.Unmarshal(m["activityView"], &view); err != nil {
		t.Fatalf("activityView not an object: %v", err)
	}
	if view["restingMode"] != "summary" || view["headRows"] != float64(3) || view["tailRows"] != float64(1) || view["future"] != true {
		t.Fatalf("activityView after save = %v", view)
	}
}

func TestWriteActivityRestingModeRefusesNonObjectActivityView(t *testing.T) {
	dir := t.TempDir()
	body := `{"activityView":"summary","theme":"dark"}`
	writeSettings(t, dir, body)
	if err := writeActivityRestingMode(dir, restingSummary); err == nil {
		t.Fatalf("non-object activityView must be an error")
	}
	raw, err := os.ReadFile(filepath.Join(dir, "settings.json"))
	if err != nil || string(raw) != body {
		t.Fatalf("settings.json changed: %q (err %v)", raw, err)
	}
}

// TestActivityViewToggleRedrawsAndPersists selects the /settings row twice,
// checks the rest view in each direction, and checks that a restart keeps the choice.
func TestActivityViewToggleRedrawsAndPersists(t *testing.T) {
	dir := t.TempDir()
	writeSettings(t, dir, `{"activityView":{"headRows":2,"tailRows":2}}`)
	app := NewApp(AppConfig{Columns: 120, Rows: 40, AgentDir: dir})
	app.Update(toolStartMsg("t1", "read", `{"path":"a.go"}`))
	app.Update(toolStartMsg("t2", "edit", `{"path":"b.go"}`))
	openSettingsPicker(app)

	if n := activityLineCount(app); n != 1 {
		t.Fatalf("summary default must draw one count row, got %d lines", n)
	}
	if plain := activityViewport(app); !strings.Contains(plain, "· activity ·") || !strings.Contains(plain, "2 calls") {
		t.Fatalf("summary row = %q", plain)
	}
	app.mu.Lock()
	app.handleSettingSelectionLocked("activityView")
	mode := app.prefs.RestingMode
	app.mu.Unlock()
	if mode != restingHeadTail {
		t.Fatalf("after toggle RestingMode = %q, want head-tail", mode)
	}
	if n := activityLineCount(app); n != 2 {
		t.Fatalf("head-tail view must show one row per card, got %d lines", n)
	}
	m := readSettingsMap(t, dir)
	if plain := string(m["activityView"]); !strings.Contains(plain, `"restingMode": "head-tail"`) && !strings.Contains(plain, `"restingMode":"head-tail"`) {
		t.Fatalf("settings.json activityView = %s", plain)
	}
	if !strings.Contains(string(m["activityView"]), `"headRows": 2`) && !strings.Contains(string(m["activityView"]), `"headRows":2`) {
		t.Fatalf("headRows must survive the save: %s", m["activityView"])
	}
	if got := readLocalSettings(dir).RestingMode; got != restingHeadTail {
		t.Fatalf("restart reads RestingMode %q, want head-tail", got)
	}

	app.mu.Lock()
	app.handleSettingSelectionLocked("activityView")
	mode = app.prefs.RestingMode
	app.mu.Unlock()
	if mode != restingSummary {
		t.Fatalf("second toggle RestingMode = %q, want summary", mode)
	}
	if n := activityLineCount(app); n != 1 {
		t.Fatalf("toggling back to summary must draw one count row, got %d lines", n)
	}
}

// TestCollapseEverythingRowOpensAndCloses checks that the summary row counts
// like the [collapse] header, opens its group on click, and closes on [collapse].
func TestCollapseEverythingRowOpensAndCloses(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	app.prefs.RestingMode = restingSummary
	app.rerenderTranscriptLocked(true)
	app.mu.Unlock()

	if n := activityLineCount(app); n != 1 {
		t.Fatalf("one-row summary expected, got %d lines", n)
	}
	clickRow(app, activityRowY(app, 0))
	if n := activityLineCount(app); n != 3 {
		t.Fatalf("clicking the summary must open the list (collapse header + 2 rows), got %d lines", n)
	}
	if plain := activityViewport(app); !strings.Contains(plain, "[collapse]") || !strings.Contains(plain, "2 calls") {
		t.Fatalf("opened group must keep the same counts, got %q", plain)
	}
	clickRow(app, activityRowY(app, 0))
	if n := activityLineCount(app); n != 1 {
		t.Fatalf("clicking [collapse] must return to the one-row summary, got %d lines", n)
	}
}

// TestHoveredSummaryRowKeepsText checks the live hover on the summary row keeps
// its text and layout.
func TestHoveredSummaryRowKeepsText(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	app.prefs.RestingMode = restingSummary
	app.rerenderTranscriptLocked(true)
	app.mu.Unlock()
	before := activityViewport(app)
	app.Update(tea.MouseMotionMsg{X: 3, Y: activityRowY(app, 0)})
	if active, line := activityHover(app); !active || line != 0 {
		t.Fatalf("hover on summary row = (%v,%d), want (true,0)", active, line)
	}
	if after := activityViewport(app); after != before {
		t.Fatalf("hover changed the summary text")
	}
	app.mu.Lock()
	out := highlightLineHover("· activity · 2 calls", 40, app.palette)
	app.mu.Unlock()
	const text = "· activity · 2 calls"
	want := text + strings.Repeat(" ", 40-ansi.StringWidth(text))
	if plain := stripTestANSI(out); plain != want {
		t.Fatalf("hovered summary plain text = %q, want %q", plain, want)
	}
}

// TestHighlightLineHoverRestoresBackgroundAfterPlainReset checks that padding
// after a "\x1b[m" reset (which Lip Gloss emits) also gets the hover background.
func TestHighlightLineHoverRestoresBackgroundAfterPlainReset(t *testing.T) {
	app := activityKeysApp(t)
	app.mu.Lock()
	p := app.palette
	app.mu.Unlock()
	out := highlightLineHover("a\x1b[mb", 4, p)
	idx := strings.Index(out, "\x1b[m")
	if idx < 0 {
		t.Fatalf("expected the plain reset to survive, got %q", out)
	}
	if !strings.HasPrefix(out[idx+len("\x1b[m"):], "\x1b[48;") {
		t.Fatalf("background not restored right after plain reset: %q", out)
	}
	if plain := stripTestANSI(out); plain != "ab  " {
		t.Fatalf("plain text = %q, want %q", plain, "ab  ")
	}
}

// Core takes a block's clocks from its tool calls only (blockTiming in
// routine-tool-transcript.ts): thoughts and compactions add none.
func TestGroupTimingComesFromToolCallsOnly(t *testing.T) {
	ms := func(v int64) *int64 { return &v }
	card := func(name string, start, end int64) *toolCardEntry {
		return &toolCardEntry{card: markdown.ToolCard{Name: name, StartedAt: ms(start), EndedAt: ms(end)}}
	}
	running := &toolCardEntry{card: markdown.ToolCard{Name: "thinking", StartedAt: ms(100), Running: true}}

	for name, cards := range map[string][]*toolCardEntry{
		"thought":          {card("thinking", 100, 200)},
		"running thought":  {running},
		"compaction":       {card("compaction", 100, 200)},
		"thought and more": {card("thinking", 100, 200), card("compaction", 200, 300)},
	} {
		if got := groupActivityTiming(cards, 1000); got != nil {
			t.Errorf("%s: timing = %+v, want none", name, *got)
		}
	}

	got := groupActivityTiming([]*toolCardEntry{card("thinking", 100, 200), card("bash", 300, 400), card("thinking", 500, 600)}, 1000)
	if got == nil || got.StartedAt == nil || *got.StartedAt != 300 || got.EndedAt == nil || *got.EndedAt != 400 {
		t.Errorf("mixed group timing = %+v, want the bash call's 300 to 400", got)
	}
}
