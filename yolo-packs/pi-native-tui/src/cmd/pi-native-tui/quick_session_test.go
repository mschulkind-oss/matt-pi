package main

import (
	"reflect"
	"strings"
	"sync"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// recordedRPC captures every RPC request type and params seen by the fake peer.
// The peer's reader goroutine writes it while the test goroutine reads it, so
// every access goes through mu.
type recordedRPC struct {
	mu     sync.Mutex
	types  []string
	params map[string]map[string]any
}

func (r *recordedRPC) record(msg map[string]any) {
	typ, _ := msg["type"].(string)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.types = append(r.types, typ)
	r.params[typ] = msg
}

func (r *recordedRPC) saw(typ string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, t := range r.types {
		if t == typ {
			return true
		}
	}
	return false
}

// paramsOf returns the last request frame of type typ, or nil when none arrived.
func (r *recordedRPC) paramsOf(typ string) map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.params[typ]
}

// runQuickCommand executes the async command returned by Enter and feeds the
// resulting message back through Update, returning the follow-up command's message
// (nil when there is none).
func runQuickCommand(t *testing.T, app *App, cmd tea.Cmd) (tea.Msg, tea.Cmd) {
	t.Helper()
	if cmd == nil {
		t.Fatalf("expected an async command from Enter")
	}
	msg := cmd()
	_, next := app.Update(msg)
	if next == nil {
		return nil, nil
	}
	return next(), next
}

func submitLine(t *testing.T, app *App, line string) tea.Cmd {
	t.Helper()
	app.mu.Lock()
	app.editor.SetText(line)
	app.mu.Unlock()
	_, cmd := app.Update(keySpecial(tea.KeyEnter))
	return cmd
}

func noteOf(app *App) string {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.notifyText
}

func infoPanelOpen(app *App) bool {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.infoPanel != nil
}

func okResp(id any, command string, data map[string]any) map[string]any {
	resp := map[string]any{"id": id, "type": "response", "command": command, "success": true}
	if data != nil {
		resp["data"] = data
	}
	return resp
}

func errResp(id any, command, message string) map[string]any {
	return map[string]any{"id": id, "type": "response", "command": command, "success": false, "error": message}
}

func newQuickSessionApp(t *testing.T, handler func(msg map[string]any, rec *recordedRPC, writeResp func(any))) (*App, *recordedRPC, func()) {
	t.Helper()
	rec := &recordedRPC{params: map[string]map[string]any{}}
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		rec.record(msg)
		handler(msg, rec, writeResp)
	})
	return app, rec, cleanup
}

func TestCopyCommandCopiesLastAssistantText(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_last_assistant_text" {
			write(okResp(msg["id"], "get_last_assistant_text", map[string]any{"text": "hello there"}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/copy")
	msg, next := runQuickCommand(t, app, cmd)

	if !rec.saw("get_last_assistant_text") {
		t.Fatalf("expected get_last_assistant_text RPC, saw %v", rec.types)
	}
	if got := noteOf(app); got != "Copied last assistant message" {
		t.Fatalf("notice = %q", got)
	}
	if next == nil {
		t.Fatalf("expected OSC-52 clipboard command after /copy")
	}
	v := reflect.ValueOf(msg)
	if v.Kind() == reflect.Invalid {
		t.Fatalf("clipboard message is nil")
	}
	if v.Kind() != reflect.String || v.String() != "hello there" {
		t.Fatalf("clipboard payload = %#v, want %q", msg, "hello there")
	}
}

func TestCopyWithNoAssistantTextReportsEmpty(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_last_assistant_text" {
			write(okResp(msg["id"], "get_last_assistant_text", map[string]any{"text": nil}))
		}
	})
	defer cleanup()

	cmd := submitLine(t, app, "/copy")
	msg, next := runQuickCommand(t, app, cmd)
	if got := noteOf(app); got != "No assistant message to copy" {
		t.Fatalf("notice = %q", got)
	}
	if next != nil || msg != nil {
		t.Fatalf("empty copy must not write the clipboard, got %#v", msg)
	}
}

func TestCopyRPCErrorIsReported(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_last_assistant_text" {
			write(errResp(msg["id"], "get_last_assistant_text", "boom"))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/copy"))
	if got := noteOf(app); !strings.Contains(got, "Copy failed") || !strings.Contains(got, "boom") {
		t.Fatalf("notice = %q, want a copy failure naming the RPC error", got)
	}
}

func TestNameCommandSetsTrimmedSessionName(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "set_session_name" {
			write(okResp(msg["id"], "set_session_name", nil))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/name   Release notes  "))

	req := rec.paramsOf("set_session_name")
	if req == nil {
		t.Fatalf("expected set_session_name RPC")
	}
	if req["name"] != "Release notes" {
		t.Fatalf("set_session_name name = %#v, want trimmed title", req["name"])
	}
	app.mu.Lock()
	gotName := app.sessionState.SessionName
	app.mu.Unlock()
	if gotName != "Release notes" {
		t.Fatalf("local session name = %q", gotName)
	}
	if got := noteOf(app); !strings.Contains(got, "Release notes") {
		t.Fatalf("notice = %q, want the new name", got)
	}
}

func TestBareNameReportsCurrentNameWithoutMutating(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {})
	defer cleanup()

	app.mu.Lock()
	app.sessionState.SessionName = "Old title"
	app.mu.Unlock()

	_ = submitLine(t, app, "/name")
	drainSendCh(app)
	if rec.saw("set_session_name") {
		t.Fatalf("bare /name must not call set_session_name")
	}
	if got := noteOf(app); !strings.Contains(got, "Old title") {
		t.Fatalf("notice = %q, want current session name", got)
	}
}

func TestBareNameWithoutSessionNameShowsUsage(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {})
	defer cleanup()

	_ = submitLine(t, app, "/name")
	drainSendCh(app)
	if rec.saw("set_session_name") {
		t.Fatalf("bare /name must not call set_session_name")
	}
	if got := noteOf(app); got != "Usage: /name <title>" {
		t.Fatalf("notice = %q", got)
	}
}

func TestSessionCommandShowsStatsOverlay(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_session_stats" {
			write(okResp(msg["id"], "get_session_stats", map[string]any{
				"sessionFile":  "/s/abc.jsonl",
				"sessionId":    "abc-123",
				"userMessages": 3, "assistantMessages": 4, "toolCalls": 2, "toolResults": 2,
				"totalMessages": 9,
				"tokens":        map[string]any{"input": 1200, "output": 340, "cacheRead": 500, "cacheWrite": 70, "total": 2110},
				"cost":          0.0421,
			}))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/session"))
	if !infoPanelOpen(app) {
		t.Fatalf("expected /session to open the stats overlay")
	}
	plain := ansi.Strip(app.View().Content)
	for _, want := range []string{"abc-123", "Messages: 9", "2110", "Cache read: 500", "Cache write: 70", "$0.0421"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("overlay missing %q:\n%s", want, plain)
		}
	}

	app.Update(keyRune('q'))
	if infoPanelOpen(app) {
		t.Fatalf("q must dismiss the stats overlay")
	}
}

func TestSessionStatsErrorIsReported(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "get_session_stats" {
			write(errResp(msg["id"], "get_session_stats", "no session"))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/session"))
	if infoPanelOpen(app) {
		t.Fatalf("failed stats must not open an overlay")
	}
	if got := noteOf(app); !strings.Contains(got, "Session stats unavailable") {
		t.Fatalf("notice = %q", got)
	}
}

func TestExportPassesOutputPathAndNotifies(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "export_html" {
			write(okResp(msg["id"], "export_html", map[string]any{"path": "/work/out.html"}))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/export ./out.html"))
	if got := rec.paramsOf("export_html")["outputPath"]; got != "./out.html" {
		t.Fatalf("outputPath = %#v, want ./out.html", got)
	}
	if got := noteOf(app); !strings.Contains(got, "/work/out.html") {
		t.Fatalf("notice = %q, want exported path", got)
	}
}

func TestBareExportOmitsOutputPath(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "export_html" {
			write(okResp(msg["id"], "export_html", map[string]any{"path": "/work/default.html"}))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/export"))
	if _, present := rec.paramsOf("export_html")["outputPath"]; present {
		t.Fatalf("bare /export must not send outputPath: %#v", rec.paramsOf("export_html"))
	}
	if got := noteOf(app); !strings.Contains(got, "/work/default.html") {
		t.Fatalf("notice = %q", got)
	}
}

func TestExportRPCErrorIsReported(t *testing.T) {
	app, _, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {
		if msg["type"] == "export_html" {
			write(errResp(msg["id"], "export_html", "disk full"))
		}
	})
	defer cleanup()

	_, _ = runQuickCommand(t, app, submitLine(t, app, "/export"))
	if got := noteOf(app); !strings.Contains(got, "Export failed") || !strings.Contains(got, "disk full") {
		t.Fatalf("notice = %q", got)
	}
}

func TestQuitCommandExitsLikeCtrlD(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {})
	defer cleanup()

	cmd := submitLine(t, app, "/quit")
	if cmd == nil {
		t.Fatalf("/quit must return a quit command")
	}
	if _, ok := cmd().(tea.QuitMsg); !ok {
		t.Fatalf("/quit command did not produce tea.QuitMsg")
	}
	drainSendCh(app)
	if rec.saw("prompt") {
		t.Fatalf("/quit must not send a prompt")
	}
}

func TestHotkeysOverlayListsBindingsAndCloses(t *testing.T) {
	app, rec, cleanup := newQuickSessionApp(t, func(msg map[string]any, _ *recordedRPC, write func(any)) {})
	defer cleanup()

	_ = submitLine(t, app, "/hotkeys")
	drainSendCh(app)
	if !infoPanelOpen(app) {
		t.Fatalf("expected /hotkeys to open the overlay")
	}
	plain := ansi.Strip(app.View().Content)
	for _, want := range []string{"Keyboard shortcuts", "Session", "Ctrl+L", "Ctrl+D"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("hotkeys overlay missing %q:\n%s", want, plain)
		}
	}
	if rec.saw("prompt") {
		t.Fatalf("/hotkeys must stay local")
	}

	// The panel is taller than a 24-row terminal, so the last group needs scrolling.
	app.Update(keySpecial(tea.KeyEnd))
	plain = ansi.Strip(app.View().Content)
	for _, want := range []string{"Display", "Alt+M", "Esc / q"} {
		if !strings.Contains(plain, want) {
			t.Fatalf("scrolled hotkeys overlay missing %q:\n%s", want, plain)
		}
	}

	app.Update(keySpecial(tea.KeyEscape))
	if infoPanelOpen(app) {
		t.Fatalf("Esc must dismiss the hotkeys overlay")
	}
}

func TestQuickSessionCommandsRegisteredInAutocomplete(t *testing.T) {
	want := []string{"copy", "name", "session", "export", "quit", "hotkeys"}
	byName := map[string]rpc.SlashCommandInfo{}
	for _, c := range builtinSlashCommands() {
		byName[c.Name] = c
	}
	for _, name := range want {
		c, ok := byName[name]
		if !ok {
			t.Fatalf("/%s missing from builtin slash commands", name)
		}
		if strings.TrimSpace(c.Description) == "" {
			t.Fatalf("/%s has no description", name)
		}
	}

	ac := computeAutocomplete("/", nil, t.TempDir())
	got := map[string]string{}
	for _, it := range ac.Items {
		got[it.InsertText] = it.Detail
	}
	for _, name := range want {
		detail, ok := got["/"+name]
		if !ok {
			t.Fatalf("/%s not offered by / autocomplete", name)
		}
		if detail == "" {
			t.Fatalf("/%s autocomplete entry has no description", name)
		}
	}
}

func TestParseQuickSessionCommand(t *testing.T) {
	cases := []struct {
		line, name, arg string
		ok              bool
	}{
		{"/copy", "copy", "", true},
		{"/name  New  name ", "name", "New  name", true},
		{"/export\t./a.html", "export", "./a.html", true},
		{"/quit", "quit", "", true},
		{"/hotkeys", "hotkeys", "", true},
		{"/model", "", "", false},
		{"copy", "", "", false},
		{"/copyx", "", "", false},
	}
	for _, c := range cases {
		name, arg, ok := parseQuickSessionCommand(c.line)
		if ok != c.ok || name != c.name || arg != c.arg {
			t.Fatalf("parse(%q) = (%q, %q, %v), want (%q, %q, %v)", c.line, name, arg, ok, c.name, c.arg, c.ok)
		}
	}
}
