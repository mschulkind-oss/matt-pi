package main

import (
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// startRunningBash marks a foreground bash tool call as running, the state in
// which Ctrl+B and Ctrl+Enter background the command instead of killing it.
func startRunningBash(app *App) {
	app.handleRPCEvent(rpc.Event{
		Type: "tool_execution_start",
		Raw:  []byte(`{"type":"tool_execution_start","toolCallId":"bash-1","toolName":"bash","args":{"command":"sleep 30"}}`),
	})
}

func pressCtrlB(app *App) {
	app.Update(tea.KeyPressMsg{Code: 'b', Mod: tea.ModCtrl})
}

func TestCtrlBBackgroundsRunningBashWithoutKilling(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)
	startRunningBash(app)

	pressCtrlB(app)
	drainSendCh(app)

	got := takeFrames(frames)
	if findFrame(t, got, "background_running_tool") == nil {
		t.Fatalf("Ctrl+B with a running bash command must call background_running_tool, frames=%v", got)
	}
	if findFrame(t, got, "abort") != nil {
		t.Fatalf("Ctrl+B must not abort the turn or kill the command, frames=%v", got)
	}
}

func TestCtrlBWithoutRunningBashSendsNothing(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	pressCtrlB(app)
	drainSendCh(app)

	if got := takeFrames(frames); findFrame(t, got, "background_running_tool") != nil {
		t.Fatalf("Ctrl+B with no running bash must not call background_running_tool, frames=%v", got)
	}
}

func TestCtrlEnterAutoBackgroundsRunningBashAndSteers(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)
	startRunningBash(app)

	typeText(app, "check the log")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	drainSendCh(app)

	got := takeFrames(frames)
	bg := findFrame(t, got, "background_running_tool")
	if bg == nil {
		t.Fatalf("Ctrl+Enter with a running bash command must background it, frames=%v", got)
	}
	steer := findFrame(t, got, "steer")
	if steer == nil || steer["message"] != "check the log" {
		t.Fatalf("Ctrl+Enter must deliver the prompt as steer, frames=%v", got)
	}
	if findFrame(t, got, "abort") != nil || findFrame(t, got, "prompt") != nil {
		t.Fatalf("Ctrl+Enter with a running bash command must not abort the command or the turn, frames=%v", got)
	}
}

func TestCtrlEnterWithoutRunningBashKeepsAbortAndSend(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)

	typeText(app, "stop and go")
	app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
	drainSendCh(app)

	got := takeFrames(frames)
	if findFrame(t, got, "abort") == nil || findFrame(t, got, "prompt") == nil {
		t.Fatalf("Ctrl+Enter without a running bash command must abort and send, frames=%v", got)
	}
	if findFrame(t, got, "background_running_tool") != nil {
		t.Fatalf("Ctrl+Enter without a running bash command must not background anything, frames=%v", got)
	}
}

func TestRunningBashShowsCtrlBHintAfterFiveSecondsWithTimer(t *testing.T) {
	app, _, cleanup := queueApp(t)
	defer cleanup()
	setStreaming(app, true)
	startRunningBash(app)

	early := renderedView(app)
	if strings.Contains(early, "to background") {
		t.Fatalf("Ctrl+B hint must stay hidden during the first 5 seconds, got:\n%s", early)
	}

	app.mu.Lock()
	past := time.Now().Add(-7 * time.Second).UnixMilli()
	idx := len(app.toolCards) - 1
	app.toolCards[idx].card.StartedAt = &past
	app.updateToolCardLocked(idx)
	app.mu.Unlock()

	view := renderedView(app)
	if !strings.Contains(view, "Ctrl+B to background") {
		t.Fatalf("running bash card must show Ctrl+B hint after 5s, got:\n%s", view)
	}
	if strings.Contains(view, "Ctrl+B to background (7s)") {
		t.Fatalf("Ctrl+B hint must not repeat elapsed timer already shown on the running row, got:\n%s", view)
	}
	if !strings.Contains(view, "Working") {
		t.Fatalf("top border must show Pi Core's Working status label, got:\n%s", view)
	}
	if strings.Contains(view, "Running bash") {
		t.Fatalf("top border must not override Working with Running bash, got:\n%s", view)
	}
}

func TestHotkeysListsCtrlBBackground(t *testing.T) {
	panel := newHotkeysPanel(nil)
	text := strings.Join(panel.lines, "\n")
	if !strings.Contains(text, "Ctrl+B") || !strings.Contains(text, "Move the running bash command to background") {
		t.Fatalf("/hotkeys must list Ctrl+B background, got:\n%s", text)
	}
}
