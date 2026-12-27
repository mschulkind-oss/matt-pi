package main

import (
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// statusEvent delivers one RPC event to the app, as the reader goroutine would.
func statusEvent(app *App, typ, raw string) {
	app.handleRPCEvent(rpc.Event{Type: typ, Raw: []byte(raw)})
}

// statusScreen returns the plain-text view and the lines that carry a spinner glyph.
// H1 requires exactly one border/status spinner line: the editor's top border.
func statusScreen(app *App) (string, []string) {
	plain := ansi.Strip(app.View().Content)
	var spinnerLines []string
	for _, line := range strings.Split(plain, "\n") {
		for _, g := range spinnerGlyphs {
			if strings.Contains(line, g) {
				spinnerLines = append(spinnerLines, line)
				break
			}
		}
	}
	return plain, spinnerLines
}

// borderStatusScreen returns the plain-text view and the spinner lines outside
// live transcript activity rows (e.g. the editor's top border status).
func borderStatusScreen(app *App) (string, []string) {
	plain, spinnerLines := statusScreen(app)
	var borderLines []string
	for _, line := range spinnerLines {
		if strings.Contains(line, "compaction ") {
			continue
		}
		borderLines = append(borderLines, line)
	}
	return plain, borderLines
}

// streamingStatusApp returns a sized app that is streaming and shows the working status.
func streamingStatusApp(t *testing.T, cols int) *App {
	t.Helper()
	app := NewApp(AppConfig{Columns: cols, Rows: 24})
	app.mu.Lock()
	app.workingVisible = true
	app.workingMessage = "Working..."
	app.isStreaming = true
	app.mu.Unlock()
	return app
}

func TestTopBorderShowsOneStatusAtATime(t *testing.T) {
	app := streamingStatusApp(t, 120)
	steps := []struct {
		name  string
		event string
		raw   string
		want  string
		avoid []string
	}{
		{"compaction", "compaction_start", `{"type":"compaction_start","reason":"threshold"}`,
			"Auto-compacting... (escape to cancel)", []string{"Working...", "Retrying"}},
		{"retry during compaction", "summarization_retry_scheduled",
			`{"type":"summarization_retry_scheduled","attempt":1,"maxAttempts":3,"delayMs":4000,"errorMessage":"overloaded"}`,
			"Retrying (1/3) in 4s... (escape to cancel)", []string{"Auto-compacting", "Working..."}},
		{"compaction attempt again", "summarization_retry_attempt_start",
			`{"type":"summarization_retry_attempt_start","source":"compaction","reason":"threshold"}`,
			"Auto-compacting... (escape to cancel)", []string{"Retrying", "Working..."}},
		{"compaction ends, working resumes", "compaction_end",
			`{"type":"compaction_end","reason":"threshold"}`,
			"Working...", []string{"Auto-compacting", "Retrying"}},
		{"branch summary", "summarization_retry_attempt_start",
			`{"type":"summarization_retry_attempt_start","source":"branchSummary"}`,
			"Summarizing branch... (escape to cancel)", []string{"Working...", "Auto-compacting"}},
		{"turn starts", "turn_start", `{"type":"turn_start"}`,
			"Working...", []string{"Summarizing branch"}},
	}
	for _, s := range steps {
		t.Run(s.name, func(t *testing.T) {
			statusEvent(app, s.event, s.raw)
			plain, spinnerLines := borderStatusScreen(app)
			if len(spinnerLines) != 1 {
				t.Fatalf("want exactly one border spinner row (the top border), got %d:\n%s", len(spinnerLines), plain)
			}
			if !strings.Contains(spinnerLines[0], s.want) || !strings.Contains(spinnerLines[0], "══") {
				t.Fatalf("top border = %q, want it to carry %q", spinnerLines[0], s.want)
			}
			for _, bad := range s.avoid {
				if strings.Contains(spinnerLines[0], bad) {
					t.Fatalf("%q must not show on top border while %s is the status:\n%s", bad, s.name, plain)
				}
			}
		})
	}
}

func TestCompactionWordingPerReason(t *testing.T) {
	for reason, want := range map[string]string{
		"manual":    "Compacting context... (escape to cancel)",
		"threshold": "Auto-compacting... (escape to cancel)",
		"overflow":  "Context overflow detected, Auto-compacting... (escape to cancel)",
	} {
		t.Run(reason, func(t *testing.T) {
			app := streamingStatusApp(t, 120)
			statusEvent(app, "compaction_start", `{"type":"compaction_start","reason":"`+reason+`"}`)
			if _, lines := borderStatusScreen(app); len(lines) != 1 || !strings.Contains(lines[0], want) {
				t.Fatalf("want top border with %q, got %v", want, lines)
			}
		})
	}
}

func TestWorkingStatusLivesInTopBorder(t *testing.T) {
	app := streamingStatusApp(t, 120)
	app.mu.Lock()
	app.workingMessage = "Thinking hard\nnow"
	app.mu.Unlock()

	plain, lines := statusScreen(app)
	if len(lines) != 1 || !strings.Contains(lines[0], "Thinking hard now") {
		t.Fatalf("working text must join the top border with line breaks as spaces, got %v", lines)
	}
	if strings.Count(plain, "Thinking hard") != 1 {
		t.Fatalf("working text must appear once, got:\n%s", plain)
	}
}

func TestStatusSpinnerTicks(t *testing.T) {
	app := streamingStatusApp(t, 120)
	_, before := statusScreen(app)
	app.Update(activityTickMsg{})
	_, after := statusScreen(app)
	if len(before) != 1 || len(after) != 1 {
		t.Fatalf("want one border row before and after the tick, got %d and %d", len(before), len(after))
	}
	if before[0] == after[0] {
		t.Fatalf("a tick must advance the border spinner, got unchanged %q", after[0])
	}
}

func TestInterruptLabelFollowsKeybindings(t *testing.T) {
	app := streamingStatusApp(t, 120)
	app.mu.Lock()
	app.kb = &keybindingTable{keys: map[string][]string{kbInterrupt: {"ctrl+c", "esc"}}}
	app.mu.Unlock()
	statusEvent(app, "compaction_start", `{"type":"compaction_start","reason":"manual"}`)
	if _, lines := borderStatusScreen(app); len(lines) != 1 || !strings.Contains(lines[0], "Compacting context... (ctrl+c/escape to cancel)") {
		t.Fatalf("want label from the app.interrupt bindings, got %v", lines)
	}

	app.mu.Lock()
	app.kb = &keybindingTable{keys: map[string][]string{}}
	app.mu.Unlock()
	plain, _ := statusScreen(app)
	if !strings.Contains(plain, "Compacting context...") || strings.Contains(plain, "to cancel") {
		t.Fatalf("an unbound interrupt must drop the whole parenthesis, got:\n%s", plain)
	}
}

func TestSpinnerOnlyBelowStatusWidth(t *testing.T) {
	app := streamingStatusApp(t, 120)
	app.mu.Lock()
	pal := app.palette
	app.mu.Unlock()
	st := topStatus{kind: opCompaction, spinner: "⠋", text: "Auto-compacting... (escape to cancel)"}
	// status is 39 columns; the full text needs 44 (status + 5).
	full := renderStatusTopBorder(44, pal, pal.BorderFg, st, "")
	if w := lipgloss.Width(full); w != 44 || !strings.Contains(ansi.Strip(full), st.text) {
		t.Fatalf("44 columns must show the full text, got width %d: %q", w, ansi.Strip(full))
	}
	for _, cols := range []int{43, 16, 10, 1} {
		line := renderStatusTopBorder(cols, pal, pal.BorderFg, st, "")
		plain := ansi.Strip(line)
		if w := lipgloss.Width(line); w != cols {
			t.Fatalf("%d columns: border width %d", cols, w)
		}
		if strings.Contains(plain, "compacting") || !strings.Contains(plain, "⠋") {
			t.Fatalf("%d columns must show the spinner only, got %q", cols, plain)
		}
	}
}

func TestScrolledUpHintSharesBorderWithStatus(t *testing.T) {
	app := streamingStatusApp(t, 120)
	app.mu.Lock()
	pal := app.palette
	app.mu.Unlock()
	const hint = "↑ Scrolled up · Ctrl+End to jump to latest"
	st := topStatus{kind: opCompaction, spinner: "⠋", text: "Auto-compacting... (escape to cancel)"}

	wide := ansi.Strip(renderStatusTopBorder(120, pal, pal.BorderFg, st, hint))
	if !strings.Contains(wide, st.text) || !strings.Contains(wide, hint) || !strings.HasSuffix(wide, " ══") {
		t.Fatalf("120 columns: want status, hint at the right ending in ' ══', got %q", wide)
	}
	mid := ansi.Strip(renderStatusTopBorder(80, pal, pal.BorderFg, st, hint))
	if strings.Contains(mid, "compacting") || !strings.Contains(mid, "⠋") || !strings.Contains(mid, hint) {
		t.Fatalf("80 columns: want spinner and hint, got %q", mid)
	}
	narrow := ansi.Strip(renderStatusTopBorder(50, pal, pal.BorderFg, st, hint))
	if strings.Contains(narrow, hint) || !strings.Contains(narrow, "⠋") {
		t.Fatalf("50 columns: want spinner alone, got %q", narrow)
	}
}

func TestEscAbortsBranchSummaryWithoutQueueing(t *testing.T) {
	app, frames, cleanup := queueApp(t)
	defer cleanup()
	app.mu.Lock()
	app.isStreaming = false
	app.mu.Unlock()
	statusEvent(app, "summarization_retry_attempt_start", `{"type":"summarization_retry_attempt_start","source":"branchSummary"}`)

	app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	waitForFrame(t, frames, "abort")
}

func TestHydratingAnotherSessionClearsStatus(t *testing.T) {
	app := streamingStatusApp(t, 120)
	statusEvent(app, "compaction_start", `{"type":"compaction_start","reason":"manual"}`)
	app.mu.Lock()
	app.hydrateMessagesLocked(nil)
	status := app.opStatusLocked()
	compacting := app.isCompacting
	app.mu.Unlock()
	if status != opNone || compacting {
		t.Fatalf("loading another session must clear the operation status")
	}
}

// waitForFrame waits until the fake backend records a frame of typ. Abort from a
// non-streaming Esc is sent off the serial queue, so it can arrive after the key press returns.
func waitForFrame(t *testing.T, frames <-chan map[string]any, typ string) {
	t.Helper()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case msg := <-frames:
			if msg["type"] == typ {
				return
			}
		case <-deadline:
			t.Fatalf("no %q frame was sent", typ)
		}
	}
}
