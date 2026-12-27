package main

import (
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const (
	dstDefaultSeedCount = 200
	dstStepsPerSeed     = 150
)

type dstTrace struct {
	seed    uint64
	actions []string
}

func (d *dstTrace) push(step int, action string) {
	d.actions = append(d.actions, fmt.Sprintf("%d:%s", step, action))
	if len(d.actions) > 20 {
		d.actions = d.actions[len(d.actions)-20:]
	}
}

func (d *dstTrace) fail(t *testing.T, step int, action, format string, args ...any) {
	t.Helper()
	t.Fatalf(
		"DST invariant violated: %s\nseed=%d step=%d action=%s\nrecent trace: %s\nreproduce: PI_DST_SEED=%d go test -mod=vendor -race -run TestDSTSimulation ./cmd/pi-native-tui/",
		fmt.Sprintf(format, args...), d.seed, step, action, strings.Join(d.actions, " -> "), d.seed,
	)
}

type dstRejectMode int

const (
	dstAcceptAll dstRejectMode = iota
	dstRejectPromptAlreadyProcessing
	dstRejectAllPromptsAndQueues
)

type dstBackend struct {
	mu         sync.Mutex
	rejectMode dstRejectMode
	delivered  []string // message payloads accepted with success:true
	frames     []map[string]any
}

func (b *dstBackend) setRejectMode(m dstRejectMode) {
	b.mu.Lock()
	b.rejectMode = m
	b.mu.Unlock()
}

func (b *dstBackend) hasDelivered(needle string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, s := range b.delivered {
		if strings.Contains(s, needle) {
			return true
		}
	}
	return false
}

func (b *dstBackend) handle(msg map[string]any, writeResp func(any)) {
	typ, _ := msg["type"].(string)
	if typ == "editor_state" {
		return
	}
	b.mu.Lock()
	mode := b.rejectMode
	b.frames = append(b.frames, msg)
	b.mu.Unlock()

	id := msg["id"]
	if id == nil {
		return
	}

	switch typ {
	case "prompt":
		switch mode {
		case dstRejectPromptAlreadyProcessing:
			writeResp(map[string]any{
				"id": id, "type": "response", "command": "prompt", "success": false,
				"error": "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			})
			return
		case dstRejectAllPromptsAndQueues:
			writeResp(map[string]any{
				"id": id, "type": "response", "command": "prompt", "success": false,
				"error": "simulated backend overload",
			})
			return
		}
		if m, ok := msg["message"].(string); ok {
			b.mu.Lock()
			b.delivered = append(b.delivered, m)
			b.mu.Unlock()
		}
		writeResp(map[string]any{
			"id": id, "type": "response", "command": "prompt", "success": true,
			"data": map[string]any{"disposition": "started"},
		})

	case "steer", "follow_up":
		if mode == dstRejectAllPromptsAndQueues {
			writeResp(map[string]any{
				"id": id, "type": "response", "command": typ, "success": false,
				"error": "simulated queue rejection",
			})
			return
		}
		if m, ok := msg["message"].(string); ok {
			b.mu.Lock()
			b.delivered = append(b.delivered, m)
			b.mu.Unlock()
		}
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"disposition": "queued"},
		})

	case "clear_queue":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": "clear_queue", "success": true,
			"data": map[string]any{"steering": []string{}, "followUp": []string{}},
		})

	case "background_running_tool":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": "background_running_tool", "success": true,
			"data": map[string]any{"backgrounded": true, "taskId": "dst-task-1", "command": "sleep 1"},
		})

	default:
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{},
		})
	}
}

func containsBrailleSpinner(s string) bool {
	for _, r := range s {
		if r >= 0x2800 && r <= 0x28ff {
			return true
		}
	}
	return false
}

func dstEvent(typ string, payload any) rpcEventMsg {
	raw, _ := json.Marshal(payload)
	return rpcEventMsg{ev: rpc.Event{Type: typ, Raw: raw}}
}

func dstUIRequest(req rpc.UIRequest) rpcEventMsg {
	r := req
	return rpcEventMsg{ev: rpc.Event{Type: "extension_ui_request", UIRequest: &r}}
}

func runDSTSeed(t *testing.T, seed uint64, steps int) {
	t.Helper()
	rng := rand.New(rand.NewPCG(seed, seed^0xa5a5a5a55a5a5a5a))
	tr := &dstTrace{seed: seed}

	backend := &dstBackend{}
	app, cleanup := newTestRPCApp(t, t.TempDir(), t.TempDir(), backend.handle)
	defer cleanup()

	// Start at a random valid terminal size in [40x12, 240x60].
	initCols := 40 + rng.IntN(201)
	initRows := 12 + rng.IntN(49)
	app.Update(tea.WindowSizeMsg{Width: initCols, Height: initRows})

	// Randomize resting mode and thinking visibility per seed.
	app.mu.Lock()
	if rng.IntN(2) == 0 {
		app.prefs.RestingMode = restingHeadTail
	} else {
		app.prefs.RestingMode = restingSummary
	}
	app.showThinking = rng.IntN(3) != 0
	app.prefs.HideThinking = !app.showThinking
	app.mu.Unlock()

	var openTools []string
	var openToolNames []string
	toolSeq := 0
	msgSeq := 0
	hydratedLatePending := rng.IntN(2) == 0

	toolNames := []string{"read", "edit", "write", "bash"}
	words := []string{
		"alpha", "**bold**", "`code`", "- bullet", "日本語テスト",
		"long wrapped sentence that crosses terminal boundaries cleanly",
		"```go\nreturn nil\n```",
	}

	randText := func() string {
		n := 1 + rng.IntN(3)
		parts := make([]string, n)
		for i := range parts {
			parts[i] = words[rng.IntN(len(words))]
		}
		return strings.Join(parts, " ")
	}

	for step := 0; step < steps; step++ {
		var action string
		var submittedTag string
		var checkWheelHover bool
		var expectEditorExpanded bool

		func() {
			defer func() {
				if r := recover(); r != nil {
					tr.fail(t, step, action, "panic: %v", r)
				}
			}()

			// Pick an adversarial action across all categories.
			k := rng.IntN(100)
			switch {
			case hydratedLatePending && k < 6:
				// Out-of-order delayed startup hydration arriving mid-stream!
				hydratedLatePending = false
				action = "late_hydration"
				app.handleSessionHydrated(sessionHydratedMsg{
					state: rpc.SessionState{
						SessionID:   "dst-sess-1",
						IsStreaming: rng.IntN(2) == 0,
					},
					messages: []rpc.TranscriptMessage{
						{Role: "user", Text: "hydrated prior prompt"},
						{Role: "assistant", Text: "hydrated prior reply"},
					},
				})

			case k < 10:
				// Explicit session hydration (sometimes reset to new session, sometimes same).
				reset := rng.IntN(2) == 0
				sessID := "dst-sess-1"
				if reset && rng.IntN(2) == 0 {
					sessID = fmt.Sprintf("dst-sess-%d", step)
				}
				action = fmt.Sprintf("hydrate(reset=%v)", reset)
				app.handleSessionHydrated(sessionHydratedMsg{
					state: rpc.SessionState{
						SessionID:   sessID,
						IsStreaming: rng.IntN(3) == 0,
					},
					messages: []rpc.TranscriptMessage{
						{Role: "user", Text: "prior prompt"},
					},
					reset: reset,
				})
				if reset {
					openTools = nil
					openToolNames = nil
				}

			case k < 16:
				action = "agent_start"
				app.Update(dstEvent("agent_start", map[string]any{"type": "agent_start"}))
				if rng.IntN(2) == 0 {
					app.Update(dstEvent("turn_start", map[string]any{"type": "turn_start"}))
				}

			case k < 22:
				action = "text_delta"
				app.Update(dstEvent("message_update", map[string]any{
					"type":                  "message_update",
					"assistantMessageEvent": map[string]any{"type": "text_delta", "delta": randText() + " "},
				}))

			case k < 28:
				// Thinking start / delta / end
				switch rng.IntN(3) {
				case 0:
					action = "thinking_start"
					app.Update(dstEvent("message_update", map[string]any{
						"type":                  "message_update",
						"assistantMessageEvent": map[string]any{"type": "thinking_start"},
					}))
				case 1:
					action = "thinking_delta"
					app.Update(dstEvent("message_update", map[string]any{
						"type":                  "message_update",
						"assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": randText()},
					}))
				default:
					action = "thinking_end"
					app.Update(dstEvent("message_update", map[string]any{
						"type":                  "message_update",
						"assistantMessageEvent": map[string]any{"type": "thinking_end"},
					}))
				}

			case k < 34:
				// Toolcall pending or tool_execution_start
				toolSeq++
				id := fmt.Sprintf("dst-t%d", toolSeq)
				name := toolNames[rng.IntN(len(toolNames))]
				if rng.IntN(3) == 0 {
					action = "toolcall_start:" + name
					app.Update(dstEvent("message_update", map[string]any{
						"type":                  "message_update",
						"assistantMessageEvent": map[string]any{"type": "toolcall_start", "id": id, "toolName": name},
					}))
				} else {
					action = "tool_start:" + name
					app.Update(dstEvent("tool_execution_start", map[string]any{
						"type": "tool_execution_start", "toolCallId": id, "toolName": name,
						"args": map[string]any{"path": "src/main.go", "command": "echo ok"},
					}))
					openTools = append(openTools, id)
					openToolNames = append(openToolNames, name)
				}

			case k < 40 && len(openTools) > 0:
				// Tool update or tool_execution_end
				idx := rng.IntN(len(openTools))
				id := openTools[idx]
				name := openToolNames[idx]
				if rng.IntN(3) == 0 {
					action = "tool_update:" + name
					app.Update(dstEvent("tool_execution_update", map[string]any{
						"type": "tool_execution_update", "toolCallId": id, "toolName": name,
						"partialResult": map[string]any{"content": []map[string]any{{"type": "text", "text": randText()}}},
					}))
				} else {
					action = "tool_end:" + name
					openTools = append(openTools[:idx], openTools[idx+1:]...)
					openToolNames = append(openToolNames[:idx], openToolNames[idx+1:]...)
					app.Update(dstEvent("tool_execution_end", map[string]any{
						"type": "tool_execution_end", "toolCallId": id, "toolName": name,
						"isError": rng.IntN(5) == 0, "durationMs": int64(1 + rng.IntN(200)),
						"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "done"}}},
					}))
				}

			case k < 45:
				action = "agent_end"
				openTools = nil
				openToolNames = nil
				app.Update(dstEvent("message_end", map[string]any{
					"type": "message_end", "message": map[string]any{"role": "assistant", "stopReason": "stop"},
				}))
				app.Update(dstEvent("agent_end", map[string]any{"type": "agent_end", "willRetry": false}))

			case k < 50:
				// 429 retries or compaction lifecycle
				switch rng.IntN(4) {
				case 0:
					action = "auto_retry_start"
					app.Update(dstEvent("auto_retry_start", map[string]any{
						"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 2000,
					}))
				case 1:
					action = "auto_retry_end"
					app.Update(dstEvent("auto_retry_end", map[string]any{
						"type": "auto_retry_end", "success": true,
					}))
				case 2:
					action = "compaction_start"
					app.Update(dstEvent("compaction_start", map[string]any{
						"type": "compaction_start", "reason": "auto",
					}))
				default:
					action = "compaction_end"
					app.Update(dstEvent("compaction_end", map[string]any{
						"type": "compaction_end", "reason": "auto", "aborted": false,
						"result": map[string]any{"summary": "compacted", "tokensBefore": 50000},
					}))
				}

			case k < 64:
				// Mid-turn or idle user submit (Enter / Ctrl+Enter / Alt+Enter) with adversarial RPC mode!
				// Close any open overlay/picker first so the submit reaches the editor.
				app.mu.Lock()
				hasBlocker := app.picker != nil || len(app.dialogs) > 0 || len(app.overlays) > 0 || app.infoPanel != nil || app.search.active
				app.mu.Unlock()
				if hasBlocker {
					action = "esc_close_overlay"
					app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
					break
				}
				modes := []dstRejectMode{dstAcceptAll, dstAcceptAll, dstRejectPromptAlreadyProcessing, dstRejectAllPromptsAndQueues}
				mode := modes[rng.IntN(len(modes))]
				backend.setRejectMode(mode)

				msgSeq++
				tag := fmt.Sprintf("dst-msg-%d-%d", seed, msgSeq)
				app.mu.Lock()
				app.editor.SetText(tag)
				app.autocomplete = autocompleteState{}
				isCompacting := app.isCompacting
				app.mu.Unlock()

				switch rng.IntN(3) {
				case 0:
					action = fmt.Sprintf("submit_enter(mode=%d)", mode)
					app.Update(keySpecial(tea.KeyEnter))
					submittedTag = tag
				case 1:
					action = fmt.Sprintf("submit_alt_enter(mode=%d)", mode)
					app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModAlt})
					submittedTag = tag
				default:
					action = fmt.Sprintf("submit_ctrl_enter(mode=%d)", mode)
					app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
					// Ctrl+Enter intentionally ignores submit while compacting.
					if !isCompacting {
						submittedTag = tag
					}
				}
				drainSendCh(app)
				backend.setRejectMode(dstAcceptAll)

			case k < 66:
				// Multi-line bracketed paste (\n, \r\n, bare \r, or long word-wrapped paragraph).
				app.mu.Lock()
				hasBlocker := app.picker != nil || len(app.dialogs) > 0 || len(app.overlays) > 0 || app.infoPanel != nil || app.search.active
				curCols := maxInt(1, app.cols)
				app.mu.Unlock()
				if hasBlocker {
					action = "esc_close_overlay_for_paste"
					app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
					break
				}
				var payload string
				switch rng.IntN(4) {
				case 0:
					nLines := 2 + rng.IntN(10)
					parts := make([]string, nLines)
					for i := range parts {
						parts[i] = fmt.Sprintf("lf-line-%d", i+1)
					}
					payload = strings.Join(parts, "\n")
					action = fmt.Sprintf("paste_lf(%d)", nLines)
				case 1:
					nLines := 2 + rng.IntN(10)
					parts := make([]string, nLines)
					for i := range parts {
						parts[i] = fmt.Sprintf("crlf-line-%d", i+1)
					}
					payload = strings.Join(parts, "\r\n")
					action = fmt.Sprintf("paste_crlf(%d)", nLines)
				case 2:
					nLines := 2 + rng.IntN(10)
					parts := make([]string, nLines)
					for i := range parts {
						parts[i] = fmt.Sprintf("cr-line-%d", i+1)
					}
					payload = strings.Join(parts, "\r")
					action = fmt.Sprintf("paste_cr(%d)", nLines)
				default:
					// Paragraph guaranteed wider than curCols so word-wrapping spans > 1 row.
					repeats := (curCols / 9) + 3
					payload = strings.TrimSpace(strings.Repeat("wordwrap ", repeats))
					action = fmt.Sprintf("paste_paragraph(cols=%d)", curCols)
				}
				app.mu.Lock()
				app.editor.Clear()
				app.mu.Unlock()
				app.Update(tea.PasteMsg{Content: payload})
				expectEditorExpanded = true

			case k < 70:
				action = "key_escape"
				app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
				drainSendCh(app)

			case k < 78:
				// Keyboard toggles & scroll navigation
				keys := []struct {
					name string
					msg  tea.KeyPressMsg
				}{
					{"ctrl+o", tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl}},
					{"ctrl+i", tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl}},
					{"ctrl+shift+i", tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl | tea.ModShift}},
					{"ctrl+t", tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl}},
					{"pgup", tea.KeyPressMsg{Code: tea.KeyPgUp}},
					{"pgdn", tea.KeyPressMsg{Code: tea.KeyPgDown}},
					{"ctrl+home", tea.KeyPressMsg{Code: tea.KeyHome, Mod: tea.ModCtrl}},
					{"ctrl+end", tea.KeyPressMsg{Code: tea.KeyEnd, Mod: tea.ModCtrl}},
				}
				pick := keys[rng.IntN(len(keys))]
				action = "key:" + pick.name
				app.Update(pick.msg)

			case k < 90:
				// Mouse clicks, drags, double-clicks, wheel, scrollbar, jump pill clicks
				app.mu.Lock()
				cols, rows := maxInt(1, app.cols), maxInt(1, app.rows)
				pill := app.scrollToEndPill
				app.mu.Unlock()
				mx, my := rng.IntN(cols), rng.IntN(rows)
				switch rng.IntN(6) {
				case 0:
					action = "mouse_wheel_up"
					app.Update(tea.MouseWheelMsg{X: mx, Y: my, Button: tea.MouseWheelUp})
					checkWheelHover = true
				case 1:
					action = "mouse_wheel_down"
					app.Update(tea.MouseWheelMsg{X: mx, Y: my, Button: tea.MouseWheelDown})
					checkWheelHover = true
				case 2:
					action = "mouse_click"
					app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
					app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})
				case 3:
					action = "mouse_double_click"
					app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
					app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})
					app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
					app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})
				case 4:
					// Drag selection or scrollbar drag (x = cols-1 hits scrollbar).
					if rng.IntN(2) == 0 {
						mx = cols - 1
						action = "scrollbar_drag"
					} else {
						action = "mouse_drag"
					}
					my2 := rng.IntN(rows)
					app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
					app.Update(tea.MouseMotionMsg{X: mx, Y: my2, Button: tea.MouseLeft})
					app.Update(tea.MouseReleaseMsg{X: mx, Y: my2, Button: tea.MouseLeft})
				default:
					if pill.active {
						action = "pill_click"
						app.Update(tea.MouseClickMsg{X: pill.col + pill.width/2, Y: pill.row, Button: tea.MouseLeft})
						app.Update(tea.MouseReleaseMsg{X: pill.col + pill.width/2, Y: pill.row, Button: tea.MouseLeft})
					} else {
						action = "mouse_motion"
						app.Update(tea.MouseMotionMsg{X: mx, Y: my})
					}
				}

			case k < 95:
				// Terminal resize across 40x12 .. 240x60
				newCols := 40 + rng.IntN(201)
				newRows := 12 + rng.IntN(49)
				action = fmt.Sprintf("resize:%dx%d", newCols, newRows)
				app.Update(tea.WindowSizeMsg{Width: newCols, Height: newRows})

			default:
				// Semantic surface churn (including working-stopwatch) & activity tick & lifecycle marker
				switch rng.IntN(4) {
				case 0:
					action = "semantic_stopwatch_on"
					app.Update(dstUIRequest(rpc.UIRequest{
						Method:     "setSemanticSurface",
						SurfaceKey: "working-stopwatch",
						Slot:       "aboveEditor",
						Node: &rpc.SemanticNode{
							Kind: "metricsBar",
							Metrics: []rpc.SemanticMetricItem{
								{ID: "working-stopwatch", Value: fmt.Sprintf("Working · %ds", 1+rng.IntN(90)), Tone: "dim"},
							},
						},
					}))
				case 1:
					action = "semantic_stopwatch_off"
					app.Update(dstUIRequest(rpc.UIRequest{
						Method:     "setSemanticSurface",
						SurfaceKey: "working-stopwatch",
						Slot:       "aboveEditor",
						Node:       nil,
					}))
				case 2:
					action = "semantic_widget_churn"
					slot := []string{"aboveEditor", "belowEditor", "header"}[rng.IntN(3)]
					var node *rpc.SemanticNode
					if rng.IntN(2) == 0 {
						node = &rpc.SemanticNode{
							Kind:  "text",
							Title: "Status: " + randText(),
						}
					}
					app.Update(dstUIRequest(rpc.UIRequest{
						Method:     "setSemanticSurface",
						SurfaceKey: "dst-widget",
						Slot:       slot,
						Node:       node,
					}))
				default:
					action = "activity_tick_and_lifecycle"
					app.Update(activityTickMsg{})
					if rng.IntN(3) == 0 {
						app.Update(dstEvent("entry_appended", map[string]any{
							"type": "entry_appended",
							"entry": map[string]any{
								"type":       "custom",
								"customType": "session-lifecycle-v1",
								"data":       map[string]any{"version": 1, "action": "resumed", "at": time.Now().UnixMilli()},
							},
						}))
					}
				}
			}
		}()

		tr.push(step, action)

		// Render frame once per step and assert ALL 4 hard invariants!
		viewContent := app.View().Content
		viewLines := strings.Split(viewContent, "\n")
		plainView := ansi.Strip(viewContent)

		app.mu.Lock()
		cols := app.cols
		rows := app.rows
		scrollTop := app.vp.ScrollTop
		lineCount := app.vp.LineCount()
		vh := app.vp.ViewportHeight
		follow := app.vp.FollowEnd
		pillActive := app.scrollToEndPill.active
		hoverActive := app.hoverActive
		hoverLine := app.hoverLine
		isStreaming := app.isStreaming
		agentTurnActive := app.agentTurnActive
		isCompacting := app.isCompacting
		isRetrying := app.isRetrying
		opKind := app.opKind
		waitingSince := app.waitingModelSince
		hasRunning := app.hasRunningActivityLocked()
		showWaiting := app.showWaitingModelRowLocked()
		editorCur := app.editor.Text()
		editorHeight := app.editor.Height()
		var compactionQueuedTexts []string
		for _, cm := range app.compactionQueue {
			compactionQueuedTexts = append(compactionQueuedTexts, cm.text)
		}
		var cardsSnapshot []markdownCardCheck
		for _, e := range app.toolCards {
			cardsSnapshot = append(cardsSnapshot, markdownCardCheck{
				name:    e.card.Name,
				running: e.card.Running,
				ended:   e.card.EndedAt != nil && *e.card.EndedAt > 0,
				group:   e.group,
				hdrLine: e.headerLine,
			})
		}
		vpLines := append([]string(nil), app.vp.Lines()...)
		app.mu.Unlock()

		// ---- INVARIANT 1: Zero dropped user messages ----
		if submittedTag != "" {
			delivered := backend.hasDelivered(submittedTag)
			queuedCompaction := false
			for _, qt := range compactionQueuedTexts {
				if strings.Contains(qt, submittedTag) {
					queuedCompaction = true
					break
				}
			}
			recoveredInEditor := strings.Contains(editorCur, submittedTag)
			hasErrNotice := strings.Contains(plainView, "Failed to send message:") || strings.Contains(ansi.Strip(strings.Join(vpLines, "\n")), "Failed to send message:")
			if !delivered && !queuedCompaction && !(recoveredInEditor && hasErrNotice) {
				tr.fail(t, step, action, "dropped user message %q: delivered=%v queuedCompaction=%v recoveredInEditor=%v hasErrNotice=%v",
					submittedTag, delivered, queuedCompaction, recoveredInEditor, hasErrNotice)
			}
		}

		// ---- INVARIANT 2: Zero mystery Working ----
		// When waitingModelSince is active during a live turn after tool_execution_end,
		// the visible "waiting on model" row must be rendered on screen (truncated gracefully on narrow widths).
		if waitingSince > 0 && isStreaming && !isCompacting && !isRetrying && !hasRunning {
			hasWait := strings.Contains(plainView, "waiting on model")
			if cols < 60 {
				hasWait = hasWait || (strings.Contains(plainView, "model") && containsBrailleSpinner(plainView))
			}
			if !showWaiting || !hasWait {
				tr.fail(t, step, action, "waiting-on-model state active (since=%d, cols=%d) without rendered waiting row", waitingSince, cols)
			}
		}
		// Whenever the native top border renders Working (via streaming), an active spinner or timer must be visible.
		if isStreaming && agentTurnActive && !isCompacting && !isRetrying && strings.Contains(plainView, "Working") {
			hasSpinner := containsBrailleSpinner(plainView)
			hasTimer := strings.Contains(plainView, "Working ·")
			if !hasSpinner && !hasTimer {
				tr.fail(t, step, action, "Working shown with neither spinner nor live timer")
			}
		}

		// ---- INVARIANT 3: Zero stuck Braille spinners on completed (endedAt > 0) rows ----
		for _, c := range cardsSnapshot {
			if c.ended && c.running {
				tr.fail(t, step, action, "completed card %q (endedAt>0) still has Running=true", c.name)
			}
			if c.ended && c.group != nil && c.hdrLine >= 0 {
				docLine := c.group.startLine + c.hdrLine
				if docLine >= 0 && docLine < len(vpLines) {
					hdrPlain := ansi.Strip(vpLines[docLine])
					if containsBrailleSpinner(hdrPlain) {
						tr.fail(t, step, action, "completed card %q has stuck Braille spinner on line %d: %q", c.name, docLine, hdrPlain)
					}
				}
			}
		}
		if !isStreaming && !isCompacting && !isRetrying && opKind == opNone {
			for _, c := range cardsSnapshot {
				if c.running {
					tr.fail(t, step, action, "idle app still has running card %q", c.name)
				}
			}
		}

		// ---- INVARIANT 4: Zero scroll/hover/layout bugs ----
		maxTop := 0
		if vh > 0 && lineCount > vh {
			maxTop = lineCount - vh
		}
		if scrollTop < 0 || scrollTop > maxTop {
			tr.fail(t, step, action, "ScrollTop=%d out of [0, %d] (lines=%d vh=%d)", scrollTop, maxTop, lineCount, vh)
		}
		if follow && pillActive {
			tr.fail(t, step, action, "FollowEnd=true must never show scroll-to-end jump pill")
		}
		if checkWheelHover && hoverActive {
			if hoverLine < 0 || hoverLine >= lineCount {
				tr.fail(t, step, action, "wheel left out-of-bounds hoverLine=%d (lineCount=%d)", hoverLine, lineCount)
			}
		}
		if len(viewLines) != rows {
			tr.fail(t, step, action, "rendered height=%d != rows=%d (cols=%d)", len(viewLines), rows, cols)
		}
		for i, l := range viewLines {
			if w := ansi.StringWidth(l); w > cols {
				tr.fail(t, step, action, "rendered line %d width=%d > cols=%d: %q", i, w, cols, ansi.Strip(l))
			}
		}

		// ---- INVARIANT 5: Multi-line paste always expands editor height > 1 ----
		if expectEditorExpanded && editorHeight <= 1 {
			tr.fail(t, step, action, "multi-line paste left editor.Height()=%d <= 1 (cols=%d text=%q)", editorHeight, cols, editorCur)
		}
	}
}

type markdownCardCheck struct {
	name    string
	running bool
	ended   bool
	group   *activityGroup
	hdrLine int
}

func TestDSTSimulation(t *testing.T) {
	if env := os.Getenv("PI_DST_SEED"); env != "" {
		seed, err := strconv.ParseUint(env, 10, 64)
		if err != nil {
			t.Fatalf("invalid PI_DST_SEED=%q: %v", env, err)
		}
		runDSTSeed(t, seed, dstStepsPerSeed)
		return
	}
	for s := uint64(1); s <= dstDefaultSeedCount; s++ {
		runDSTSeed(t, s, dstStepsPerSeed)
	}
}
