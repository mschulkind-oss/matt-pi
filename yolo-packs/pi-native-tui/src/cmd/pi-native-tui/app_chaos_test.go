package main

import (
	"encoding/json"
	"fmt"
	"image/color"
	"math/rand/v2"
	"os"
	"strconv"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// Behavior and invariants of this suite: docs/reference/native-tui-daily-driver/e2e-and-chaos-testing.md

// chaosSteps is the number of randomized interleaved steps per seed. Keep it at
// 500 or more so every action group runs many times.
const chaosSteps = 600

// chaosSeeds are the default seeds. PI_CHAOS_SEED=<n> replays a single seed
// printed by a failure.
var chaosSeeds = []uint64{1, 7, 42}

// chaosSizes are the terminal sizes the resize action cycles through.
var chaosSizes = [][2]int{{80, 24}, {120, 36}, {160, 48}}

// chaosTrace records the most recent actions so a failure shows how it arose.
type chaosTrace struct {
	seed    uint64
	actions []string
}

func (c *chaosTrace) push(step int, action string) {
	c.actions = append(c.actions, fmt.Sprintf("%d:%s", step, action))
	if len(c.actions) > 12 {
		c.actions = c.actions[len(c.actions)-12:]
	}
}

func (c *chaosTrace) fail(t *testing.T, step int, action, format string, args ...any) {
	t.Helper()
	t.Fatalf("chaos invariant violated: %s\nseed=%d step=%d action=%s\nrecent actions: %s\nreproduce: PI_CHAOS_SEED=%d go test -mod=vendor -race -run TestAppChaos ./cmd/pi-native-tui/",
		fmt.Sprintf(format, args...), c.seed, step, action, strings.Join(c.actions, " "), c.seed)
}

// chaosState is the viewport state read under a.mu for invariant checks.
type chaosState struct {
	top, lines, vh, rows int
	follow               bool
}

func readChaosState(app *App) chaosState {
	app.mu.Lock()
	defer app.mu.Unlock()
	return chaosState{
		top:    app.vp.ScrollTop,
		lines:  app.vp.LineCount(),
		vh:     app.vp.ViewportHeight,
		rows:   app.rows,
		follow: app.vp.FollowEnd,
	}
}

func (s chaosState) maxTop() int {
	if s.vh <= 0 || s.lines <= s.vh {
		return 0
	}
	return s.lines - s.vh
}

// chaosApp builds an app with theme files and settings in a temp agent dir so
// picker commits persist harmlessly. It has no RPC client; events are injected.
func chaosApp(t *testing.T) *App {
	t.Helper()
	dir := t.TempDir()
	writeUserTheme(t, dir, "red", previewRedTheme)
	writeUserTheme(t, dir, "blue", previewBlueTheme)
	writeSettings(t, dir, `{"theme":"dark"}`)
	return NewApp(AppConfig{Columns: 120, Rows: 36, AgentDir: dir})
}

var chaosWords = []string{
	"alpha", "beta", "**bold**", "`code`", "- item", "日本語", "a long streamed line of text that wraps across the viewport width",
	"\n", "# Heading", "tool output", "```go\nfmt.Println()\n```",
}

func chaosText(rng *rand.Rand) string {
	n := 1 + rng.IntN(4)
	parts := make([]string, n)
	for i := range parts {
		parts[i] = chaosWords[rng.IntN(len(chaosWords))]
	}
	return strings.Join(parts, " ") + " "
}

func chaosEvent(typ string, payload any) rpcEventMsg {
	raw, _ := json.Marshal(payload)
	return rpcEventMsg{ev: rpc.Event{Type: typ, Raw: raw}}
}

func chaosDelta(kind, delta string) rpcEventMsg {
	return chaosEvent("message_update", map[string]any{
		"type":                  "message_update",
		"assistantMessageEvent": map[string]any{"type": kind, "delta": delta},
	})
}

// chaosToolNames are the tool names used by the streamed tool executions.
var chaosToolNames = []string{"read", "edit", "bash", "write"}

// runChaosSeed drives one seeded sequence. Every step is followed by invariant
// checks; any failure reports the seed so the exact sequence can be replayed.
func runChaosSeed(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	app := chaosApp(t)
	tr := &chaosTrace{seed: seed}

	// Concurrent reader: exercises the snapshot lock path under -race while the
	// main loop mutates state. It never mutates, so the sequence stays
	// deterministic.
	stopReader := make(chan struct{})
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		for {
			select {
			case <-stopReader:
				return
			default:
				app.ViewportSnapshot()
			}
		}
	}()
	defer func() {
		close(stopReader)
		<-readerDone
	}()

	var openTools []string
	var openToolNames []string
	toolSeq := 0
	ctrlKeys := []tea.KeyPressMsg{
		{Code: 'i', Mod: tea.ModCtrl},
		{Code: 'o', Mod: tea.ModCtrl},
		{Code: 'i', Mod: tea.ModCtrl | tea.ModShift},
		{Code: 'o', Mod: tea.ModCtrl | tea.ModShift},
	}
	models := []rpc.ModelInfo{
		{ID: "m1", Name: "Model One", Provider: "p"},
		{ID: "m2", Name: "Model Two", Provider: "p"},
		{ID: "m3", Name: "Model Three", Provider: "q"},
	}

	for step := 0; step < steps; step++ {
		var action string
		// anchorCheck marks steps that stream appends or re-render the theme;
		// a scrolled-up anchor must not jump to the bottom during them.
		anchorCheck := false

		before := readChaosState(app)
		pickerOpen := func() bool {
			app.mu.Lock()
			defer app.mu.Unlock()
			return app.picker != nil
		}()

		func() {
			defer func() {
				if r := recover(); r != nil {
					tr.fail(t, step, action, "panic: %v", r)
				}
			}()
			k := rng.IntN(100)
			if pickerOpen && rng.IntN(100) < 35 {
				// Close an open picker often so transcript, mouse, and resize
				// steps run without the overlay swallowing them.
				key := tea.KeyPressMsg{Code: tea.KeyEscape}
				if rng.IntN(3) == 0 {
					key = tea.KeyPressMsg{Code: tea.KeyEnter}
				}
				action = "picker_close:" + key.String()
				app.Update(key)
				return
			}
			switch {
			case k < 14: // assistant text streaming
				action, anchorCheck = "text_delta", true
				app.Update(chaosDelta("text_delta", chaosText(rng)))
			case k < 24: // thinking streaming
				action, anchorCheck = "thinking_delta", true
				app.Update(chaosDelta("thinking_delta", chaosText(rng)))
			case k < 30: // tool execution start
				action, anchorCheck = "tool_execution_start", true
				toolSeq++
				id := fmt.Sprintf("t%d", toolSeq)
				name := chaosToolNames[rng.IntN(len(chaosToolNames))]
				openTools = append(openTools, id)
				openToolNames = append(openToolNames, name)
				app.Update(chaosEvent("tool_execution_start", map[string]any{
					"type": "tool_execution_start", "toolCallId": id, "toolName": name,
					"args": map[string]any{"path": fmt.Sprintf("f%d.go", toolSeq)},
				}))
			case k < 36: // tool execution update
				action, anchorCheck = "tool_execution_update", true
				if len(openTools) == 0 {
					action = "tool_execution_update(noop)"
					break
				}
				i := rng.IntN(len(openTools))
				app.Update(chaosEvent("tool_execution_update", map[string]any{
					"type": "tool_execution_update", "toolCallId": openTools[i], "toolName": openToolNames[i],
					"partialResult": map[string]any{"content": []map[string]any{{"type": "text", "text": chaosText(rng)}}},
				}))
			case k < 42: // tool execution end
				action, anchorCheck = "tool_execution_end", true
				if len(openTools) == 0 {
					action = "tool_execution_end(noop)"
					break
				}
				i := rng.IntN(len(openTools))
				app.Update(chaosEvent("tool_execution_end", map[string]any{
					"type": "tool_execution_end", "toolCallId": openTools[i], "toolName": openToolNames[i],
					"isError": rng.IntN(5) == 0,
					"result":  map[string]any{"content": []map[string]any{{"type": "text", "text": chaosText(rng)}}},
				}))
				openTools = append(openTools[:i], openTools[i+1:]...)
				openToolNames = append(openToolNames[:i], openToolNames[i+1:]...)
			case k < 45: // agent lifecycle
				action = "agent_lifecycle"
				if rng.IntN(2) == 0 {
					app.Update(chaosEvent("agent_start", map[string]any{"type": "agent_start"}))
				} else {
					app.Update(chaosEvent("agent_end", map[string]any{"type": "agent_end"}))
				}
			case k < 50: // resize across the three terminal sizes
				action = "resize"
				sz := chaosSizes[rng.IntN(len(chaosSizes))]
				app.Update(tea.WindowSizeMsg{Width: sz[0], Height: sz[1]})
			case k < 56: // wheel scroll
				action = "wheel"
				btn := tea.MouseWheelUp
				if rng.IntN(2) == 0 {
					btn = tea.MouseWheelDown
				}
				app.Update(tea.MouseWheelMsg{X: rng.IntN(before.rows), Y: rng.IntN(before.rows), Button: btn})
			case k < 62: // hover sweep
				action = "hover_sweep"
				x := rng.IntN(80)
				for y := 0; y < before.rows; y += 1 + rng.IntN(3) {
					app.Update(tea.MouseMotionMsg{X: x, Y: y})
				}
			case k < 70: // stationary click: press and release at the same cell
				action = "click"
				x, y := rng.IntN(120), rng.IntN(before.rows)
				app.Update(tea.MouseClickMsg{X: x, Y: y, Button: tea.MouseLeft})
				app.Update(tea.MouseReleaseMsg{X: x, Y: y, Button: tea.MouseLeft})
			case k < 76: // drag to select: press, move, release elsewhere
				action = "drag"
				x0, y0 := rng.IntN(120), rng.IntN(before.rows)
				x1, y1 := rng.IntN(120), rng.IntN(before.rows)
				app.Update(tea.MouseClickMsg{X: x0, Y: y0, Button: tea.MouseLeft})
				app.Update(tea.MouseMotionMsg{X: x1, Y: y1})
				app.Update(tea.MouseReleaseMsg{X: x1, Y: y1, Button: tea.MouseLeft})
			case k < 84: // activity inspect/full toggles
				action = fmt.Sprintf("key_%d", rng.IntN(len(ctrlKeys)))
				app.Update(ctrlKeys[rng.IntN(len(ctrlKeys))])
			case k < 88: // open model picker through the real Ctrl+L path
				action = "open_model_picker"
				if pickerOpen {
					action = "open_model_picker(noop)"
					break
				}
				_, cmd := app.Update(tea.KeyPressMsg{Code: 'l', Mod: tea.ModCtrl})
				if cmd != nil {
					app.Update(cmd())
				}
				app.handlePickerLoaded(pickerLoadedMsg{kind: pickerModel, models: models})
			case k < 91: // open theme picker
				action, anchorCheck = "open_theme_picker", true
				if pickerOpen {
					action = "open_theme_picker(noop)"
					break
				}
				app.handlePickerLoaded(pickerLoadedMsg{kind: pickerTheme})
			case k < 95: // picker navigation, filtering, and cancel/commit
				action, anchorCheck = "picker_key", true
				keys := []tea.KeyPressMsg{
					{Code: tea.KeyDown}, {Code: tea.KeyUp},
					{Code: 'r', Text: "r"}, {Code: 'b', Text: "b"}, {Code: 'm', Text: "m"},
					{Code: tea.KeyBackspace}, {Code: tea.KeyEscape}, {Code: tea.KeyEnter},
				}
				key := keys[rng.IntN(len(keys))]
				action = "picker_key:" + key.String()
				app.Update(key)
			default: // background color flip dark/light
				action, anchorCheck = "bg_flip", true
				if rng.IntN(2) == 0 {
					app.Update(tea.BackgroundColorMsg{Color: color.White})
				} else {
					app.Update(tea.BackgroundColorMsg{Color: color.Black})
				}
			}
		}()
		tr.push(step, action)

		after := readChaosState(app)
		if after.top < 0 || after.top > after.maxTop() {
			tr.fail(t, step, action, "ScrollTop=%d outside [0,%d] (lines=%d viewport=%d)", after.top, after.maxTop(), after.lines, after.vh)
		}
		if anchorCheck && !before.follow && after.follow {
			tr.fail(t, step, action, "scroll anchor jumped to bottom (was scrolled up at top=%d, now FollowEnd)", before.top)
		}
		if anchorCheck && !before.follow && before.lines == after.lines && after.top != before.top {
			tr.fail(t, step, action, "scroll anchor moved %d -> %d with unchanged line count %d", before.top, after.top, after.lines)
		}

		// View must render within the terminal height at every step.
		func() {
			defer func() {
				if r := recover(); r != nil {
					tr.fail(t, step, action, "View panicked: %v", r)
				}
			}()
			content := app.View().Content
			if h := strings.Count(content, "\n") + 1; h > after.rows {
				tr.fail(t, step, action, "View height %d exceeds terminal rows %d", h, after.rows)
			}
		}()
	}
}

// TestAppChaos drives App.Update and App.View through seeded random
// interleavings of stream, resize, mouse, activity, picker, and theme events.
func TestAppChaos(t *testing.T) {
	seeds := chaosSeeds
	if env := os.Getenv("PI_CHAOS_SEED"); env != "" {
		s, err := strconv.ParseUint(env, 10, 64)
		if err != nil {
			t.Fatalf("PI_CHAOS_SEED=%q: %v", env, err)
		}
		seeds = []uint64{s}
	}
	for _, seed := range seeds {
		t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			runChaosSeed(t, seed, chaosSteps)
		})
	}
}
