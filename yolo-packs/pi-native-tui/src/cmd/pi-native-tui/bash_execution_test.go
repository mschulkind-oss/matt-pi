package main

import (
	"encoding/json"
	"fmt"
	"image/color"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

func bashViewport(app *App) string {
	app.mu.Lock()
	defer app.mu.Unlock()
	var b strings.Builder
	for _, l := range app.vp.Lines() {
		b.WriteString(ansi.Strip(l))
		b.WriteString("\n")
	}
	return b.String()
}

func TestParseBashInput(t *testing.T) {
	cases := []struct {
		in       string
		cmd      string
		excluded bool
		ok       bool
	}{
		{"!ls -la", "ls -la", false, true},
		{"!!git status", "git status", true, true},
		{"!  echo hi  ", "echo hi", false, true},
		{"!!  ", "", true, true},
		{"!", "", false, true},
		{"ls", "", false, false},
		{" !ls", "", false, false},
	}
	for _, c := range cases {
		cmd, excl, ok := parseBashInput(c.in)
		if cmd != c.cmd || excl != c.excluded || ok != c.ok {
			t.Errorf("parseBashInput(%q) = (%q, %v, %v), want (%q, %v, %v)",
				c.in, cmd, excl, ok, c.cmd, c.excluded, c.ok)
		}
	}
}

// bashRPCApp returns an app wired to a fake backend. bashCalls receives every
// "bash" request, abortCalls every "abort_bash" request.
func bashRPCApp(t *testing.T, bashCalls, abortCalls chan map[string]any) (*App, func()) {
	t.Helper()
	return newTestRPCApp(t, t.TempDir(), t.TempDir(), func(msg map[string]any, writeResp func(any)) {
		switch msg["type"] {
		case "bash":
			bashCalls <- msg
		case "abort_bash":
			abortCalls <- msg
			writeResp(map[string]any{
				"id": msg["id"], "type": "response", "command": "abort_bash", "success": true, "data": map[string]any{},
			})
		}
	})
}

func submitEditorLine(t *testing.T, app *App, text string) {
	t.Helper()
	app.mu.Lock()
	app.editor.SetText(text)
	app.mu.Unlock()
	app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(app)
}

// finishBash completes the running direct command as if the backend had answered
// "bash" with exit code 0, so a following submission is accepted.
func finishBash(app *App) {
	app.mu.Lock()
	e := app.bashActive
	app.mu.Unlock()
	if e == nil {
		return
	}
	app.Update(bashDoneMsg{entry: e, resp: rpc.Response{Success: true, Data: json.RawMessage(`{"output":"ok","exitCode":0}`)}})
}

func recvMap(t *testing.T, ch chan map[string]any) map[string]any {
	t.Helper()
	select {
	case m := <-ch:
		return m
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for RPC request")
		return nil
	}
}

func TestBashFramingBangAndDoubleBang(t *testing.T) {
	bashCalls := make(chan map[string]any, 4)
	abortCalls := make(chan map[string]any, 4)
	app, cleanup := bashRPCApp(t, bashCalls, abortCalls)
	defer cleanup()

	submitEditorLine(t, app, "!echo hi")
	got := recvMap(t, bashCalls)
	if got["command"] != "echo hi" || got["excludeFromContext"] != false {
		t.Fatalf("! framing = %v, want command \"echo hi\" excludeFromContext false", got)
	}
	finishBash(app)

	submitEditorLine(t, app, "!!git status")
	got = recvMap(t, bashCalls)
	if got["command"] != "git status" || got["excludeFromContext"] != true {
		t.Fatalf("!! framing = %v, want command \"git status\" excludeFromContext true", got)
	}
}

func TestBashEmptyCommandIsNoOp(t *testing.T) {
	bashCalls := make(chan map[string]any, 4)
	abortCalls := make(chan map[string]any, 4)
	app, cleanup := bashRPCApp(t, bashCalls, abortCalls)
	defer cleanup()

	submitEditorLine(t, app, "!   ")
	submitEditorLine(t, app, "!!")
	select {
	case m := <-bashCalls:
		t.Fatalf("empty shell command must not call bash, got %v", m)
	case <-time.After(50 * time.Millisecond):
	}
	app.mu.Lock()
	notice := app.notifyText
	app.mu.Unlock()
	if !strings.Contains(notice, "Shell command is empty") {
		t.Fatalf("notice = %q, want empty-command notice", notice)
	}
}

func TestBashEscAbortsRunningCommand(t *testing.T) {
	bashCalls := make(chan map[string]any, 4)
	abortCalls := make(chan map[string]any, 4)
	app, cleanup := bashRPCApp(t, bashCalls, abortCalls)
	defer cleanup()

	// The fake backend never answers "bash", so the command stays running.
	submitEditorLine(t, app, "!sleep 100")
	recvMap(t, bashCalls)

	app.Update(keySpecial(tea.KeyEscape))
	drainSendCh(app)
	recvMap(t, abortCalls)

	app.mu.Lock()
	entry := app.bashActive
	app.mu.Unlock()
	if entry == nil || !entry.cancelled {
		t.Fatalf("running entry after Esc = %+v, want cancelled", entry)
	}
	if out := bashViewport(app); !strings.Contains(out, "cancelled") {
		t.Fatalf("viewport lacks cancelled status:\n%s", out)
	}
}

func TestBashExecutionRenderLive(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	app.mu.Lock()
	e := &bashExecEntry{command: "make", running: true, output: "building\nlinking"}
	app.appendBashEntryLocked(e)
	app.mu.Unlock()

	out := bashViewport(app)
	for _, want := range []string{"$ make", "building", "linking", "running"} {
		if !strings.Contains(out, want) {
			t.Fatalf("live render lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "exit") {
		t.Fatalf("live render shows exit status before completion:\n%s", out)
	}
	if !strings.Contains(out, spinnerGlyphs[0]) {
		t.Fatalf("live render lacks spinner frame:\n%s", out)
	}
	if strings.Contains(out, "excluded from context") {
		t.Fatalf("!-command shows excluded badge:\n%s", out)
	}
}

func TestBashExecutionRenderExcludedBadge(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	app.mu.Lock()
	code := 0
	app.appendBashEntryLocked(&bashExecEntry{command: "pwd", excluded: true, exitCode: &code, output: "/tmp"})
	app.mu.Unlock()

	out := bashViewport(app)
	if !strings.Contains(out, "$ pwd") || !strings.Contains(out, "[excluded from context]") {
		t.Fatalf("!! render lacks command or badge:\n%s", out)
	}
	if strings.Contains(out, "exit 0") {
		t.Fatalf("exit 0 must not show a status line:\n%s", out)
	}
}

func TestBashExecutionRenderNonZeroExit(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	app.mu.Lock()
	code := 2
	app.appendBashEntryLocked(&bashExecEntry{command: "false", exitCode: &code})
	app.mu.Unlock()

	out := bashViewport(app)
	if !strings.Contains(out, "exit 2") {
		t.Fatalf("non-zero render lacks exit status:\n%s", out)
	}
}

func TestBashExecutionResumedTranscript(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	var msgs []rpc.TranscriptMessage
	raw := `[{"role":"bashExecution","command":"ls","output":"a.go","exitCode":3,"excludeFromContext":true},
	{"role":"bashExecution","command":"sleep 9","output":"","cancelled":true}]`
	if err := json.Unmarshal([]byte(raw), &msgs); err != nil {
		t.Fatalf("unmarshal transcript: %v", err)
	}
	app.mu.Lock()
	app.hydrateMessagesLocked(msgs)
	app.mu.Unlock()

	out := bashViewport(app)
	for _, want := range []string{"$ ls", "a.go", "[excluded from context]", "exit 3", "$ sleep 9", "cancelled"} {
		if !strings.Contains(out, want) {
			t.Fatalf("resumed transcript lacks %q:\n%s", want, out)
		}
	}
}

func TestBashDoneRecordsExitCode(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	app.mu.Lock()
	e := &bashExecEntry{command: "false", running: true}
	app.appendBashEntryLocked(e)
	app.bashActive = e
	app.mu.Unlock()

	resp := rpc.Response{Success: true, Data: json.RawMessage(`{"output":"","exitCode":1}`)}
	app.Update(bashDoneMsg{entry: e, resp: resp})

	app.mu.Lock()
	defer app.mu.Unlock()
	if e.running || e.exitCode == nil || *e.exitCode != 1 || app.bashActive != nil {
		t.Fatalf("done state = running %v exit %v active %v", e.running, e.exitCode, app.bashActive)
	}
}

func TestBashModeTextIndicatesShellMode(t *testing.T) {
	if !isBashModeText("!ls") || !isBashModeText("!!ls") || !isBashModeText("!") {
		t.Fatal("! and !! prefixes must put the editor in shell mode")
	}
	if isBashModeText("ls !x") || isBashModeText("") {
		t.Fatal("text without a leading ! must not be shell mode")
	}
}

func TestBashBlockBordersUseBashModeOrDim(t *testing.T) {
	app := NewApp(AppConfig{Columns: 40, Rows: 20})
	app.mu.Lock()
	app.palette.Tokens.Dim = lipgloss.Color("#123456")
	code := 0
	live := &bashExecEntry{command: "ls", exitCode: &code, output: "a.go"}
	app.appendBashEntryLocked(live)
	dimmed := &bashExecEntry{command: "pwd", excluded: true, exitCode: &code, output: "/tmp"}
	app.appendBashEntryLocked(dimmed)
	pal := app.palette
	lines := app.vp.Lines()
	app.mu.Unlock()

	rule := strings.Repeat("─", 40)
	check := func(name string, e *bashExecEntry, fg color.Color) {
		t.Helper()
		want := lipgloss.NewStyle().Foreground(fg).Render(rule)
		top := lines[e.tb.startLine]
		bottom := lines[e.tb.startLine+e.tb.lineCount-1]
		if top != want || bottom != want {
			t.Errorf("%s borders: top %q bottom %q, want both %q", name, top, bottom, want)
		}
	}
	check("! command", live, pal.BashModeFg)
	check("!! command", dimmed, pal.Tokens.Dim)
}

func TestBashRunningSpinnerAnimates(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 20})
	app.mu.Lock()
	e := &bashExecEntry{command: "sleep 9", running: true}
	app.appendBashEntryLocked(e)
	app.bashActive = e
	app.spinnerFrame = 0
	app.mu.Unlock()

	if out := bashViewport(app); !strings.Contains(out, spinnerGlyphs[0]) {
		t.Fatalf("first frame lacks %q:\n%s", spinnerGlyphs[0], out)
	}
	app.Update(activityTickMsg{})
	out := bashViewport(app)
	if !strings.Contains(out, spinnerGlyphs[1]) || strings.Contains(out, spinnerGlyphs[0]) {
		t.Fatalf("tick did not advance spinner to %q:\n%s", spinnerGlyphs[1], out)
	}
}

func TestBashSubmitStartsSpinnerTick(t *testing.T) {
	bashCalls := make(chan map[string]any, 4)
	abortCalls := make(chan map[string]any, 4)
	app, cleanup := bashRPCApp(t, bashCalls, abortCalls)
	defer cleanup()

	submitEditorLine(t, app, "!sleep 100")
	recvMap(t, bashCalls)
	app.mu.Lock()
	on := app.activityTickOn
	app.mu.Unlock()
	if !on {
		t.Fatal("running ! command did not arm the spinner tick")
	}
}

func TestBashOutputExpandsAndCollapses(t *testing.T) {
	app := NewApp(AppConfig{Columns: 60, Rows: 40})
	var rows []string
	for i := 1; i <= 25; i++ {
		rows = append(rows, fmt.Sprintf("line-%02d", i))
	}
	code := 0
	app.mu.Lock()
	app.appendBashEntryLocked(&bashExecEntry{command: "seq 25", exitCode: &code, output: strings.Join(rows, "\n")})
	app.mu.Unlock()

	out := bashViewport(app)
	if strings.Contains(out, "line-01") || !strings.Contains(out, "... 5 more lines") || !strings.Contains(out, "line-25") {
		t.Fatalf("collapsed view wrong:\n%s", out)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	out = bashViewport(app)
	if !strings.Contains(out, "line-01") || strings.Contains(out, "more lines") {
		t.Fatalf("expanded view wrong:\n%s", out)
	}

	app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	out = bashViewport(app)
	if strings.Contains(out, "line-01") || !strings.Contains(out, "... 5 more lines") {
		t.Fatalf("re-collapsed view wrong:\n%s", out)
	}
}

func TestBashExitStatusFormatting(t *testing.T) {
	two, zero := 2, 0
	cases := []struct {
		name  string
		entry bashExecEntry
		want  []string
		avoid []string
	}{
		{"exit 0 omitted", bashExecEntry{command: "true", output: "ok", exitCode: &zero}, nil, []string{"exit", "cancelled"}},
		{"non-zero exit", bashExecEntry{command: "false", exitCode: &two}, []string{"(exit 2)"}, []string{"cancelled"}},
		{"cancelled", bashExecEntry{command: "sleep 9", cancelled: true}, []string{"(cancelled)"}, []string{"(exit"}},
		{"cancelled wins over exit", bashExecEntry{command: "x", cancelled: true, exitCode: &two}, []string{"(cancelled)"}, []string{"(exit"}},
		{"running shows no status", bashExecEntry{command: "sleep", running: true}, nil, []string{"(exit", "(cancelled)"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			app := NewApp(AppConfig{Columns: 60, Rows: 20})
			e := c.entry
			app.mu.Lock()
			app.appendBashEntryLocked(&e)
			app.mu.Unlock()
			out := bashViewport(app)
			for _, w := range c.want {
				if !strings.Contains(out, w) {
					t.Errorf("missing %q:\n%s", w, out)
				}
			}
			for _, a := range c.avoid {
				if strings.Contains(out, a) {
					t.Errorf("unexpected %q:\n%s", a, out)
				}
			}
		})
	}
}
