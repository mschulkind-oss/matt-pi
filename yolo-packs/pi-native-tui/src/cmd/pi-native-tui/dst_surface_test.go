package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// dstAction is the single unified action vocabulary shared by BOTH
// TestDSTSimulation (seeded stateful simulation) and FuzzFullSurface
// (coverage-guided Go fuzzing). Every user-facing action and backend/environment
// event maps to a stable dstAction ID decoded from a byte stream.
type dstAction uint8

const (
	// --- Built-in slash commands & pickers ---
	dstActSlashModel dstAction = iota
	dstActSlashResume
	dstActSlashSettings
	dstActSlashTree
	dstActSlashFork
	dstActSlashScopedModels
	dstActSlashTheme
	dstActSlashThinking
	dstActSlashHotkeys
	dstActSlashSession
	dstActSlashInfo
	dstActSlashHistory
	dstActSlashCompact
	dstActSlashNew
	dstActSlashName
	dstActSlashCopy
	dstActSlashExport
	dstActSlashClone
	dstActSlashReload
	dstActSlashSearch
	dstActSlashAbort
	dstActSlashClear
	dstActSlashQuit
	dstActSlashRemoteForward
	dstActTogglePickerStyle

	// --- Picker / modal navigation & filtering ---
	dstActPickerFilterType
	dstActKeyUp
	dstActKeyDown
	dstActKeyEnter
	dstActKeyEsc
	dstActKeyTab
	dstActKeyBackspace
	dstActKeySpace
	dstActPickerHotkeys
	dstActCleanEscUnwind

	// --- Autocomplete ---
	dstActAutocompleteSlash
	dstActAutocompleteAt

	// --- Extension dialogs & overlays ---
	dstActDialogSelect
	dstActDialogConfirm
	dstActDialogInput
	dstActDialogEditor
	dstActDialogDigitOrConfirmKey
	dstActDialogCountdownTick
	dstActDialogQueueConcurrent
	dstActRawOverlay
	dstActSemanticOverlay

	// --- Editor, bash & search keys ---
	dstActTypeChars
	dstActPasteMultiline
	dstActInsertNewline
	dstActKeyDelete
	dstActEditorLineEdits
	dstActKeyCopy
	dstActSubmitPrompt
	dstActBashExec
	dstActBashDone
	dstActKeyBackgroundBash
	dstActKeyTranscriptSearch
	dstActKeyEditorShortcuts

	// --- Activity, thinking & scroll keys ---
	dstActKeyToolsExpand
	dstActKeyToolsInspect
	dstActKeyToolsCollapseAll
	dstActKeyToolsExpandAll
	dstActKeyThinkingToggle
	dstActKeyScrollNav

	// --- Mouse events ---
	dstActMouseClick
	dstActMouseDoubleClick
	dstActMouseTripleClick
	dstActMouseModClick
	dstActMouseDrag
	dstActMouseDragAwayAndBack
	dstActMouseWheel
	dstActMouseHover
	dstActMouseScrollbar
	dstActMouseJumpPill
	dstActMouseTargetItem

	// --- Backend / lifecycle events & adversarial faults ---
	dstActHydrateSession
	dstActAgentStart
	dstActTextDelta
	dstActThinkingEvents
	dstActToolStart
	dstActToolUpdateEnd
	dstActAgentEnd
	dstActCompactionEvents
	dstActRetryEvents
	dstActEntryAndSessionEvents
	dstActWidgetAndSemanticSurface
	dstActActivityTick
	dstActResize
	dstActToggleRestingAndTheme

	dstActionCount
)

type dstActionSpec struct {
	name        string
	slashCmds   []string
	keybindings []string
	pickerKinds []pickerKind
	dialogKinds []string
	semKinds    []string
}

// dstActionTable declares every action in the unified vocabulary and records
// which slash commands, keybinding IDs, pickers, dialogs, and semantic node
// kinds it covers. TestDSTCoversFullActionSurface mechanically verifies that
// every interactive builtinSlashCommands() entry and default keybinding action
// appears here so new features cannot silently bypass DST/fuzzing.
var dstActionTable = map[dstAction]dstActionSpec{
	dstActSlashModel:        {name: "slash:/model", slashCmds: []string{"model"}, pickerKinds: []pickerKind{pickerModel}},
	dstActSlashResume:       {name: "slash:/resume", slashCmds: []string{"resume"}, pickerKinds: []pickerKind{pickerResume}, keybindings: []string{kbSessionResume}},
	dstActSlashSettings:     {name: "slash:/settings", slashCmds: []string{"settings"}, pickerKinds: []pickerKind{pickerSettings}},
	dstActSlashTree:         {name: "slash:/tree", slashCmds: []string{"tree"}, pickerKinds: []pickerKind{pickerTree}, keybindings: []string{kbSessionTree}},
	dstActSlashFork:         {name: "slash:/fork", slashCmds: []string{"fork"}, pickerKinds: []pickerKind{pickerFork}, keybindings: []string{kbSessionFork}},
	dstActSlashScopedModels: {name: "slash:/scoped-models", slashCmds: []string{"scoped-models"}, pickerKinds: []pickerKind{pickerScopedModels}},
	dstActSlashTheme:        {name: "slash:/theme", slashCmds: []string{"theme"}, pickerKinds: []pickerKind{pickerTheme}},
	dstActSlashThinking:     {name: "slash:/thinking", slashCmds: []string{"thinking"}, pickerKinds: []pickerKind{pickerThinking}},
	dstActSlashHotkeys:      {name: "slash:/hotkeys", slashCmds: []string{"hotkeys"}},
	dstActSlashSession:      {name: "slash:/session", slashCmds: []string{"session"}},
	dstActSlashInfo:         {name: "slash:/info", slashCmds: []string{"info"}},
	dstActSlashHistory:      {name: "slash:/history", slashCmds: []string{"history"}},
	dstActSlashCompact:      {name: "slash:/compact", slashCmds: []string{"compact"}},
	dstActSlashNew:          {name: "slash:/new", slashCmds: []string{"new"}, keybindings: []string{kbSessionNew}},
	dstActSlashName:         {name: "slash:/name", slashCmds: []string{"name"}},
	dstActSlashCopy:         {name: "slash:/copy", slashCmds: []string{"copy"}},
	dstActSlashExport:       {name: "slash:/export", slashCmds: []string{"export"}},
	dstActSlashClone:        {name: "slash:/clone", slashCmds: []string{"clone"}},
	dstActSlashReload:       {name: "slash:/reload", slashCmds: []string{"reload"}},
	dstActSlashSearch:       {name: "slash:/search", slashCmds: []string{"search"}},
	dstActSlashAbort:        {name: "slash:/abort", slashCmds: []string{"abort"}},
	dstActSlashClear:        {name: "slash:/clear", slashCmds: []string{"clear"}},
	dstActSlashQuit:         {name: "slash:/quit", slashCmds: []string{"quit"}},
	dstActSlashRemoteForward: {
		name: "slash:remote",
		slashCmds: []string{
			"context-limit", "import", "share", "bug", "changelog", "trust", "login", "logout",
		},
	},
	dstActTogglePickerStyle: {name: "toggle_picker_style"},

	dstActPickerFilterType: {name: "picker_filter_type"},
	dstActKeyUp:            {name: "key:up", keybindings: []string{kbEditorCursorUp, kbSelectUp}},
	dstActKeyDown:          {name: "key:down", keybindings: []string{kbEditorCursorDown, kbSelectDown}},
	dstActKeyEnter:         {name: "key:enter", keybindings: []string{kbInputSubmit, kbSelectConfirm}},
	dstActKeyEsc:           {name: "key:esc", keybindings: []string{kbInterrupt, kbAltSearchClose, kbSelectCancel}},
	dstActKeyTab:           {name: "key:tab", keybindings: []string{kbInputTab}},
	dstActKeyBackspace:     {name: "key:backspace", keybindings: []string{kbEditorDeleteCharBackward}},
	dstActKeySpace:         {name: "key:space"},
	dstActPickerHotkeys: {
		name: "picker_hotkeys",
		keybindings: []string{
			kbSelectPageUp,
			kbSelectPageDown,
			"app.thinking.save",
			"app.session.toggleNamedFilter",
			"app.session.togglePath",
			"app.session.toggleSort",
			"app.session.rename",
			"app.session.delete",
			"app.session.deleteNoninvasive",
			"app.models.save",
			"app.models.enableAll",
			"app.models.clearAll",
			"app.models.toggleProvider",
			"app.models.reorderUp",
			"app.models.reorderDown",
			"app.tree.foldOrUp",
			"app.tree.unfoldOrDown",
			"app.tree.editLabel",
			"app.tree.toggleLabelTimestamp",
			"app.tree.filter.default",
			"app.tree.filter.noTools",
			"app.tree.filter.userOnly",
			"app.tree.filter.labeledOnly",
			"app.tree.filter.all",
			"app.tree.filter.cycleForward",
			"app.tree.filter.cycleBackward",
		},
	},
	dstActCleanEscUnwind: {name: "clean_esc_unwind"},

	dstActAutocompleteSlash: {name: "autocomplete:/"},
	dstActAutocompleteAt:    {name: "autocomplete:@"},

	dstActDialogSelect:            {name: "dialog:select", dialogKinds: []string{"select"}},
	dstActDialogConfirm:           {name: "dialog:confirm", dialogKinds: []string{"confirm"}},
	dstActDialogInput:             {name: "dialog:input", dialogKinds: []string{"input"}},
	dstActDialogEditor:            {name: "dialog:editor", dialogKinds: []string{"editor"}},
	dstActDialogDigitOrConfirmKey: {name: "dialog:digit_or_yn"},
	dstActDialogCountdownTick:     {name: "dialog:countdown_tick"},
	dstActDialogQueueConcurrent:   {name: "dialog:queue_concurrent"},
	dstActRawOverlay:              {name: "overlay:raw"},
	dstActSemanticOverlay: {
		name:     "overlay:semantic",
		semKinds: []string{"tree", "list", "panel", "log", "table", "diff", "form", "picker", "actions", "input", "text"},
	},

	dstActTypeChars:      {name: "editor:type_chars"},
	dstActPasteMultiline: {name: "editor:paste_multiline"},
	dstActInsertNewline:  {name: "editor:insert_newline", keybindings: []string{kbInputNewLine}},
	dstActKeyDelete:      {name: "key:delete", keybindings: []string{kbEditorDeleteCharForward}},
	dstActEditorLineEdits: {
		name: "editor:line_edits",
		keybindings: []string{
			kbEditorCursorLeft, kbEditorCursorRight,
			kbEditorCursorWordLeft, kbEditorCursorWordRight,
			kbEditorCursorLineStart, kbEditorCursorLineEnd,
			kbEditorJumpForward, kbEditorJumpBackward,
			kbEditorPageUp, kbEditorPageDown,
			kbEditorDeleteWordBackward, kbEditorDeleteWordForward,
			kbEditorDeleteToLineStart, kbEditorDeleteToLineEnd,
			kbEditorYank, kbEditorYankPop, kbEditorUndo,
		},
	},
	dstActKeyCopy:           {name: "key:copy", keybindings: []string{kbMessageCopy, kbInputCopy}},
	dstActSubmitPrompt:      {name: "submit_prompt", keybindings: []string{kbMessageFollowUp, kbMessageSendNow}},
	dstActBashExec:          {name: "bash:exec"},
	dstActBashDone:          {name: "bash:done"},
	dstActKeyBackgroundBash: {name: "key:background_bash", keybindings: []string{kbToolsBackground}},
	dstActKeyTranscriptSearch: {
		name:        "key:search",
		keybindings: []string{kbAltSearch, kbAltSearchNext, kbAltSearchPrevious},
	},
	dstActKeyEditorShortcuts: {
		name: "key:editor_shortcuts",
		keybindings: []string{
			kbClear, kbExit, kbMessageDequeue, kbEditorExternal, kbClipboardPasteImage,
			kbModelSelect, kbModelCycleForward, kbModelCycleBackward, kbThinkingCycle,
		},
	},

	dstActKeyToolsExpand:      {name: "key:ctrl+o", keybindings: []string{kbToolsExpand}},
	dstActKeyToolsInspect:     {name: "key:ctrl+i", keybindings: []string{kbToolsInspect}},
	dstActKeyToolsCollapseAll: {name: "key:ctrl+shift+i", keybindings: []string{kbToolsCollapseAll}},
	dstActKeyToolsExpandAll:   {name: "key:ctrl+shift+o", keybindings: []string{kbToolsExpandAll}},
	dstActKeyThinkingToggle:   {name: "key:ctrl+t", keybindings: []string{kbThinkingToggle}},
	dstActKeyScrollNav: {
		name: "key:scroll_nav",
		keybindings: []string{
			kbAltPageUp, kbAltPageDown, kbAltHalfPageUp, kbAltHalfPageDown,
			kbAltLineUp, kbAltLineDown, kbAltTop, kbAltBottom, kbAltPreviousPrompt, kbAltNextPrompt,
		},
	},

	dstActMouseClick:           {name: "mouse:click"},
	dstActMouseDoubleClick:     {name: "mouse:double_click"},
	dstActMouseTripleClick:     {name: "mouse:triple_click"},
	dstActMouseModClick:        {name: "mouse:mod_click"},
	dstActMouseDrag:            {name: "mouse:drag"},
	dstActMouseDragAwayAndBack: {name: "mouse:drag_away_and_back"},
	dstActMouseWheel:           {name: "mouse:wheel"},
	dstActMouseHover:           {name: "mouse:hover"},
	dstActMouseScrollbar:       {name: "mouse:scrollbar"},
	dstActMouseJumpPill:        {name: "mouse:jump_pill"},
	dstActMouseTargetItem:      {name: "mouse:target_item"},

	dstActHydrateSession:        {name: "rpc:hydrate_session"},
	dstActAgentStart:            {name: "rpc:agent_start"},
	dstActTextDelta:             {name: "rpc:text_delta"},
	dstActThinkingEvents:        {name: "rpc:thinking"},
	dstActToolStart:             {name: "rpc:tool_start"},
	dstActToolUpdateEnd:         {name: "rpc:tool_update_end"},
	dstActAgentEnd:              {name: "rpc:agent_end"},
	dstActCompactionEvents:      {name: "rpc:compaction"},
	dstActRetryEvents:           {name: "rpc:retry"},
	dstActEntryAndSessionEvents: {name: "rpc:entry_and_session"},
	dstActWidgetAndSemanticSurface: {
		name:     "rpc:widget_and_semantic_surface",
		semKinds: []string{"metricsBar", "text"},
	},
	dstActActivityTick:          {name: "tick:activity"},
	dstActResize:                {name: "env:resize"},
	dstActToggleRestingAndTheme: {name: "env:resting_and_theme"},
}

// dstNonInteractiveKeybindings lists default keybinding specs that cannot be
// driven inside an in-process TUI test harness (OS-level process signals).
var dstNonInteractiveKeybindings = map[string]string{
	"app.suspend": "OS SIGTSTP terminal suspend",
}

type dstStep struct {
	action dstAction
	p0     byte
	p1     byte
	p2     byte
}

// decodeDSTSteps decodes an arbitrary byte slice into a sequence of dstSteps.
// Both FuzzFullSurface and TestDSTSimulation execute the exact same dstStep
// vocabulary via dstHarness.
func decodeDSTSteps(data []byte, maxSteps int) []dstStep {
	if len(data) == 0 || maxSteps <= 0 {
		return nil
	}
	steps := make([]dstStep, 0, minInt(maxSteps, (len(data)+3)/4))
	for i := 0; i < len(data) && len(steps) < maxSteps; i += 4 {
		act := dstAction(int(data[i]) % int(dstActionCount))
		var p0, p1, p2 byte
		if i+1 < len(data) {
			p0 = data[i+1]
		}
		if i+2 < len(data) {
			p1 = data[i+2]
		}
		if i+3 < len(data) {
			p2 = data[i+3]
		}
		steps = append(steps, dstStep{action: act, p0: p0, p1: p1, p2: p2})
	}
	return steps
}

// encodeDSTSteps serializes a dstStep slice into the byte-stream format
// accepted by decodeDSTSteps (useful for generating FuzzFullSurface seed corpus).
func encodeDSTSteps(steps []dstStep) []byte {
	out := make([]byte, 0, len(steps)*4)
	for _, s := range steps {
		out = append(out, byte(s.action), s.p0, s.p1, s.p2)
	}
	return out
}

// generateSeededDSTBytes produces a deterministic full-surface byte stream from
// a PRNG seed so TestDSTSimulation covers every action in dstActionTable while
// staying 100% reproducible via PI_DST_SEED.
func generateSeededDSTBytes(seed uint64, numSteps int) []byte {
	rng := rand.New(rand.NewPCG(seed, seed^0xa5a5a5a55a5a5a5a))
	out := make([]byte, 0, numSteps*4)
	for i := 0; i < numSteps; i++ {
		act := byte(rng.IntN(int(dstActionCount)))
		out = append(out, act, byte(rng.IntN(256)), byte(rng.IntN(256)), byte(rng.IntN(256)))
	}
	return out
}

type dstTrace struct {
	seed    uint64
	isFuzz  bool
	actions []string
}

func (d *dstTrace) push(step int, action string) {
	d.actions = append(d.actions, fmt.Sprintf("%d:%s", step, action))
	if len(d.actions) > 24 {
		d.actions = d.actions[len(d.actions)-24:]
	}
}

func (d *dstTrace) fail(t *testing.T, step int, action, format string, args ...any) {
	t.Helper()
	if d.isFuzz {
		t.Fatalf(
			"Fuzz invariant violated: %s\nstep=%d action=%s\nrecent trace: %s",
			fmt.Sprintf(format, args...), step, action, strings.Join(d.actions, " -> "),
		)
	}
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
	mu               sync.Mutex
	rejectMode       dstRejectMode
	delivered        []string // message payloads accepted with success:true
	frames           []map[string]any
	thinkingLevel    string
	sessionName      string
	currentModel     map[string]any
	overlayEscs      int
	semDialogCancels int
	semDismisses     int
}

func newDSTBackend() *dstBackend {
	return &dstBackend{
		thinkingLevel: "medium",
		sessionName:   "DST Initial Session",
		currentModel: map[string]any{
			"id":            "claude-sonnet-4",
			"name":          "Claude Sonnet 4",
			"provider":      "anthropic",
			"reasoning":     true,
			"contextWindow": 200000,
		},
	}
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

func (b *dstBackend) counts() (overlayEscs, semDialogCancels, semDismisses int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.overlayEscs, b.semDialogCancels, b.semDismisses
}

func (b *dstBackend) handle(msg map[string]any, writeResp func(any)) {
	typ, _ := msg["type"].(string)
	if typ == "editor_state" {
		return
	}
	b.mu.Lock()
	mode := b.rejectMode
	b.frames = append(b.frames, msg)
	switch typ {
	case "overlay_input":
		if d, _ := msg["data"].(string); d == "\x1b" {
			b.overlayEscs++
		}
	case "semantic_dialog_result":
		if c, _ := msg["cancelled"].(bool); c {
			b.semDialogCancels++
		}
	case "semantic_action":
		if a, _ := msg["actionId"].(string); a == "dismiss" {
			b.semDismisses++
		}
	}
	curModel := b.currentModel
	curThinking := b.thinkingLevel
	curName := b.sessionName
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

	case "get_available_models":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"models": []map[string]any{
					{"id": "claude-sonnet-4", "name": "Claude Sonnet 4", "provider": "anthropic", "reasoning": true, "contextWindow": 200000},
					{"id": "gpt-4o", "name": "GPT-4o", "provider": "openai", "reasoning": false, "contextWindow": 128000},
					{"id": "gemini-2.5-pro", "name": "Gemini 2.5 Pro", "provider": "google", "reasoning": true, "contextWindow": 1000000},
				},
			},
		})

	case "get_state":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"sessionId":             "dst-sess-1",
				"sessionName":           curName,
				"thinkingLevel":         curThinking,
				"steeringMode":          "one-at-a-time",
				"followUpMode":          "one-at-a-time",
				"autoCompactionEnabled": true,
				"autoRetryEnabled":      true,
				"model":                 curModel,
			},
		})

	case "get_available_thinking_levels":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"levels": []string{"off", "minimal", "low", "medium", "high"}},
		})

	case "set_thinking_level":
		lvl, _ := msg["level"].(string)
		if lvl == "" {
			lvl = "medium"
		}
		b.mu.Lock()
		b.thinkingLevel = lvl
		b.mu.Unlock()
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"level": lvl},
		})

	case "cycle_thinking_level":
		levels := []string{"off", "low", "medium", "high"}
		next := "medium"
		for i, l := range levels {
			if l == curThinking {
				next = levels[(i+1)%len(levels)]
				break
			}
		}
		b.mu.Lock()
		b.thinkingLevel = next
		b.mu.Unlock()
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"level": next},
		})

	case "set_model":
		prov, _ := msg["provider"].(string)
		mid, _ := msg["modelId"].(string)
		b.mu.Lock()
		b.currentModel = map[string]any{
			"id": mid, "name": mid, "provider": prov, "reasoning": true, "contextWindow": 200000,
		}
		b.mu.Unlock()
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"model": b.currentModel},
		})

	case "cycle_model":
		next := map[string]any{
			"id": "gpt-4o", "name": "GPT-4o", "provider": "openai", "reasoning": false, "contextWindow": 128000,
		}
		if curModel["id"] == "gpt-4o" {
			next = map[string]any{
				"id": "claude-sonnet-4", "name": "Claude Sonnet 4", "provider": "anthropic", "reasoning": true, "contextWindow": 200000,
			}
		}
		b.mu.Lock()
		b.currentModel = next
		b.mu.Unlock()
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"model": next, "thinkingLevel": curThinking, "isScoped": false},
		})

	case "get_commands":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"commands": []map[string]any{
					{"name": "ext-cmd", "description": "Extension command", "source": "extension"},
					{"name": "skill:review", "description": "Review skill", "source": "skill"},
				},
			},
		})

	case "get_tree":
		p1 := "e1"
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"leafId": "e3",
				"tree": []map[string]any{
					{
						"entry": map[string]any{
							"type": "message", "id": "e1", "timestamp": "2026-01-01T00:00:00Z",
							"message": map[string]any{"role": "user", "content": "root user question"},
						},
						"label": "root",
						"children": []map[string]any{
							{
								"entry": map[string]any{
									"type": "message", "id": "e2", "parentId": p1, "timestamp": "2026-01-01T00:00:01Z",
									"message": map[string]any{"role": "assistant", "content": "branch A reply"},
								},
								"children": []map[string]any{
									{
										"entry": map[string]any{
											"type": "message", "id": "e3", "parentId": "e2", "timestamp": "2026-01-01T00:00:02Z",
											"message": map[string]any{"role": "user", "content": "follow up leaf"},
										},
									},
								},
							},
							{
								"entry": map[string]any{
									"type": "message", "id": "e4", "parentId": p1, "timestamp": "2026-01-01T00:00:03Z",
									"message": map[string]any{"role": "assistant", "content": "branch B reply"},
								},
							},
						},
					},
				},
			},
		})

	case "get_fork_messages":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"messages": []map[string]any{
					{"entryId": "e1", "text": "root user question"},
					{"entryId": "e3", "text": "follow up leaf"},
				},
			},
		})

	case "fork":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"text": "forked prompt draft", "cancelled": false},
		})

	case "clone":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"cancelled": false},
		})

	case "get_messages":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"messages": []map[string]any{
					{"role": "user", "content": "hydrated user prompt"},
					{"role": "assistant", "content": "hydrated assistant answer"},
				},
			},
		})

	case "get_last_assistant_text":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"text": "last assistant answer"},
		})

	case "set_session_name":
		if n, _ := msg["name"].(string); n != "" {
			b.mu.Lock()
			b.sessionName = n
			b.mu.Unlock()
		}
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{},
		})

	case "get_session_stats":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{
				"sessionFile":       "/tmp/dst-sess-1.jsonl",
				"sessionId":         "dst-sess-1",
				"userMessages":      3,
				"assistantMessages": 3,
				"toolCalls":         2,
				"toolResults":       2,
				"totalMessages":     8,
				"tokens": map[string]any{
					"input": 1200, "output": 400, "cacheRead": 200, "cacheWrite": 50, "total": 1850,
				},
				"cost": 0.0123,
			},
		})

	case "export_html":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"path": "/tmp/dst-export.html"},
		})

	case "bash":
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{"output": "ok\n", "exitCode": 0},
		})

	case "compact":
		if mode == dstRejectAllPromptsAndQueues {
			writeResp(map[string]any{
				"id": id, "type": "response", "command": typ, "success": false,
				"error": "Nothing to compact",
			})
			return
		}
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{},
		})

	default:
		writeResp(map[string]any{
			"id": id, "type": "response", "command": typ, "success": true,
			"data": map[string]any{},
		})
	}
}

type dstStubClipboard struct {
	toggle bool
}

func (c *dstStubClipboard) ReadImage(_ context.Context) (clipboardImage, error) {
	c.toggle = !c.toggle
	if c.toggle {
		// Minimal valid-looking PNG header bytes; encodePendingImage base64-encodes it.
		return clipboardImage{MimeType: "image/png", Data: []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}}, nil
	}
	return clipboardImage{}, errNoClipboardImage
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

type markdownCardCheck struct {
	name    string
	running bool
	ended   bool
	group   *activityGroup
	hdrLine int
}

type dstHarness struct {
	t        *testing.T
	app      *App
	backend  *dstBackend
	tr       *dstTrace
	wsDir    string
	agentDir string
	cleanup  func()

	wsSeeded       bool
	sessionsSeeded bool
	openTools      []string
	openToolNames  []string
	toolSeq        int
	msgSeq         int
	dialogSeq      int
	overlaySeq     int
	semOverlayKeys []string
	rawOverlayIDs  []string
	submittedTags  []string
}

// withDSTStubEditor installs a subprocess-free external editor stub for the
// lifetime of a test or fuzz target so parallel DST workers never race on
// execEditorProcess and never spawn vi/nano.
func withDSTStubEditor(tb testing.TB) {
	tb.Helper()
	prev := execEditorProcess
	execEditorProcess = func(cmd *exec.Cmd, fn tea.ExecCallback) tea.Cmd {
		if len(cmd.Args) > 0 {
			path := cmd.Args[len(cmd.Args)-1]
			_ = os.WriteFile(path, []byte("edited externally\n"), 0o600)
		}
		return func() tea.Msg { return fn(nil) }
	}
	tb.Cleanup(func() { execEditorProcess = prev })
}

func newDSTHarness(t *testing.T, seed uint64, isFuzz bool, initCols, initRows int) *dstHarness {
	t.Helper()
	wsDir := t.TempDir()
	agentDir := t.TempDir()
	backend := newDSTBackend()
	app, rpcCleanup := newTestRPCApp(t, wsDir, agentDir, backend.handle)
	app.clipboard = &dstStubClipboard{}

	app.Update(tea.WindowSizeMsg{Width: initCols, Height: initRows})

	return &dstHarness{
		t:        t,
		app:      app,
		backend:  backend,
		tr:       &dstTrace{seed: seed, isFuzz: isFuzz},
		wsDir:    wsDir,
		agentDir: agentDir,
		cleanup: func() {
			drainSendCh(app)
			rpcCleanup()
		},
	}
}

func (h *dstHarness) close() {
	if h.cleanup != nil {
		h.cleanup()
		h.cleanup = nil
	}
}

func (h *dstHarness) seedWorkspace() {
	if h.wsSeeded {
		return
	}
	h.wsSeeded = true
	_ = os.MkdirAll(filepath.Join(h.wsDir, "src"), 0o755)
	_ = os.WriteFile(filepath.Join(h.wsDir, "src", "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(h.wsDir, "src", "app.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(h.wsDir, "README.md"), []byte("# DST\n"), 0o644)
}

func (h *dstHarness) seedSessions() {
	if h.sessionsSeeded {
		return
	}
	h.sessionsSeeded = true
	dir, err := rpc.DefaultSessionDir(h.wsDir, h.agentDir)
	if err != nil {
		return
	}
	_ = os.MkdirAll(dir, 0o755)
	s1 := `{"type":"session","id":"dst-s1","timestamp":"2026-01-01T10:00:00Z","cwd":"` + filepath.ToSlash(h.wsDir) + `"}` + "\n" +
		`{"type":"session_info","name":"Alpha Session","timestamp":"2026-01-01T10:00:01Z"}` + "\n" +
		`{"type":"message","id":"m1","timestamp":"2026-01-01T10:00:02Z","message":{"role":"user","content":"first session prompt"}}` + "\n"
	s2 := `{"type":"session","id":"dst-s2","timestamp":"2026-01-02T10:00:00Z","cwd":"` + filepath.ToSlash(h.wsDir) + `"}` + "\n" +
		`{"type":"message","id":"m2","timestamp":"2026-01-02T10:00:02Z","message":{"role":"user","content":"second session prompt"}}` + "\n"
	_ = os.WriteFile(filepath.Join(dir, "2026-01-01_dst-s1.jsonl"), []byte(s1), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "2026-01-02_dst-s2.jsonl"), []byte(s2), 0o644)
}

// runSafeCmd executes a known synchronous RPC/picker/dialog tea.Cmd returned by
// Update and feeds the resulting message back into Update (bounded depth so
// follow-up cmds like fork -> reloadSessionTranscript also complete).
// Never call this on commands that may contain tea.Tick.
func (h *dstHarness) runSafeCmd(cmd tea.Cmd) {
	for depth := 0; cmd != nil && depth < 3; depth++ {
		msg := cmd()
		if msg == nil {
			return
		}
		if _, isQuit := msg.(tea.QuitMsg); isQuit {
			return
		}
		if _, isBatch := msg.(tea.BatchMsg); isBatch {
			return
		}
		_, next := h.app.Update(msg)
		switch msg.(type) {
		case forkDoneMsg, resumeActionMsg:
			cmd = next
		default:
			cmd = nil
		}
	}
}

func (h *dstHarness) syncBackend() {
	drainSendCh(h.app)
	if h.app.cfg.Client != nil {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_, _ = h.app.cfg.Client.Call(ctx, "dst_sync", nil)
	}
}

func (h *dstHarness) hasBlocker() bool {
	h.app.mu.Lock()
	defer h.app.mu.Unlock()
	return h.app.picker != nil ||
		len(h.app.dialogs) > 0 ||
		len(h.app.overlays) > 0 ||
		h.app.activeSemanticOverlayLocked() != nil ||
		h.app.infoPanel != nil ||
		h.app.search.active
}

func (h *dstHarness) submitSlashCommand(line string, runReturnedCmd bool) {
	if h.hasBlocker() {
		h.app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
		return
	}
	h.app.mu.Lock()
	h.app.editor.SetText(line)
	h.app.autocomplete = autocompleteState{}
	h.app.mu.Unlock()
	_, cmd := h.app.Update(keySpecial(tea.KeyEnter))
	drainSendCh(h.app)
	if runReturnedCmd && cmd != nil {
		h.runSafeCmd(cmd)
		drainSendCh(h.app)
	}
}

var dstSampleWords = []string{
	"alpha", "**bold**", "`code`", "- bullet", "日本語テスト",
	"🚀emoji", "long wrapped sentence that crosses terminal boundaries cleanly",
	"```go\nreturn nil\n```",
}

func dstTextFromBytes(p0, p1 byte) string {
	n := 1 + int(p0%3)
	parts := make([]string, n)
	for i := range parts {
		parts[i] = dstSampleWords[(int(p1)+i*3)%len(dstSampleWords)]
	}
	return strings.Join(parts, " ")
}

func dstSemanticOverlayNode(kindIdx byte) (string, *rpc.SemanticNode) {
	tTrue := true
	tFalse := false
	switch kindIdx % 9 {
	case 0:
		return "tree", &rpc.SemanticNode{
			Kind:  "tree",
			Title: "Task Tree",
			Nodes: []rpc.SemanticTreeNode{
				{
					ID: "n1", Label: "Root Task", Status: "running", Expanded: &tTrue,
					Children: []rpc.SemanticTreeNode{
						{ID: "n1a", Label: "Child A", Status: "done", Meta: "12ms"},
						{ID: "n1b", Label: "Child B 日本語", Status: "pending"},
					},
				},
				{ID: "n2", Label: "Second Task", Status: "done", Expanded: &tFalse},
			},
			Actions: []rpc.SemanticAction{{ID: "retry", Label: "Retry", Shortcut: "r"}},
		}
	case 1:
		return "list", &rpc.SemanticNode{
			Kind:  "list",
			Title: "Item List",
			ListItems: []rpc.SemanticListItem{
				{ID: "l1", Label: "First item", Detail: "detail one", Checked: &tTrue, Badge: "ok"},
				{ID: "l2", Label: "Second item", Detail: "detail two", Checked: &tFalse},
				{ID: "l3", Label: "Third item 🚀", Tone: "warning"},
			},
		}
	case 2:
		return "panel", &rpc.SemanticNode{
			Kind:  "panel",
			Title: "Composite Panel",
			Children: []rpc.SemanticNode{
				{Kind: "text", Title: "Overview", Lines: []rpc.SemanticTextLine{{Text: "Summary line", Tone: "dim"}}},
				{Kind: "actions", ActionItems: []rpc.SemanticAction{{ID: "confirm", Label: "Apply", Shortcut: "a"}, {ID: "cancel", Label: "Cancel"}}},
			},
		}
	case 3:
		return "log", &rpc.SemanticNode{
			Kind: "log", Title: "Live Log", MaxHeight: 5, FollowEnd: &tTrue,
			Lines: []rpc.SemanticTextLine{
				{Text: "line 1: boot", Tone: "dim"},
				{Text: "line 2: connected", Tone: "success"},
				{Text: "line 3: warning", Tone: "warning"},
				{Text: "line 4: 日本語ログ", Tone: "accent"},
				{Text: "line 5: detail"},
				{Text: "line 6: tail"},
			},
		}
	case 4:
		return "table", &rpc.SemanticNode{
			Kind: "table", Title: "Metrics Table",
			Columns: []string{"Name", "Count", "Status"},
			Rows: []rpc.SemanticTableRow{
				{ID: "r1", Cells: []string{"read", "12", "ok"}},
				{ID: "r2", Cells: []string{"bash", "3", "warn"}},
			},
		}
	case 5:
		return "diff", &rpc.SemanticNode{
			Kind:  "diff",
			Title: "Patch Preview",
			Hunks: []string{"@@ -1,3 +1,3 @@\n-old line\n+new line\n context"},
		}
	case 6:
		return "form", &rpc.SemanticNode{
			Kind: "form", Title: "Config Form", SubmitLabel: "Save", CancelLabel: "Cancel",
			Fields: []rpc.SemanticFormField{
				{ID: "name", Label: "Name", InputType: "text", Value: "dst", Required: true},
				{ID: "mode", Label: "Mode", InputType: "select", Value: "fast", Options: []rpc.SemanticOption{
					{ID: "fast", Label: "Fast"}, {ID: "safe", Label: "Safe"},
				}},
				{ID: "flag", Label: "Enable", InputType: "toggle", Value: "true"},
			},
		}
	case 7:
		return "picker", &rpc.SemanticNode{
			Kind: "picker", Title: "Semantic Picker", Placeholder: "Filter...",
			ListItems: []rpc.SemanticListItem{
				{ID: "p1", Label: "Option Alpha", Detail: "first"},
				{ID: "p2", Label: "Option Beta", Detail: "second"},
			},
		}
	default:
		return "actions", &rpc.SemanticNode{
			Kind: "actions", Title: "Quick Actions",
			ActionItems: []rpc.SemanticAction{
				{ID: "run", Label: "Run", Shortcut: "r"},
				{ID: "delete", Label: "Delete", Shortcut: "d", Destructive: true},
			},
		}
	}
}

type dstStepOutcome struct {
	label                string
	submittedTag         string
	checkWheelHover      bool
	expectEditorExpanded bool
	checkEscTransition   bool
	escBefore            dstEscSnapshot
}

type dstEscSnapshot struct {
	dialogs          int
	hasInfoPanel     bool
	overlays         int
	hasSemOverlay    bool
	hasPicker        bool
	pickerSubMode    bool
	pickerQuery      string
	searchActive     bool
	autocomplete     bool
	overlayEscs      int
	semDialogCancels int
	semDismisses     int
}

func (h *dstHarness) takeEscSnapshot() dstEscSnapshot {
	oEsc, sCan, sDis := h.backend.counts()
	h.app.mu.Lock()
	defer h.app.mu.Unlock()
	snap := dstEscSnapshot{
		dialogs:          len(h.app.dialogs),
		hasInfoPanel:     h.app.infoPanel != nil,
		overlays:         len(h.app.overlays),
		hasSemOverlay:    h.app.activeSemanticOverlayLocked() != nil,
		hasPicker:        h.app.picker != nil,
		searchActive:     h.app.search.active,
		autocomplete:     h.app.autocomplete.Active,
		overlayEscs:      oEsc,
		semDialogCancels: sCan,
		semDismisses:     sDis,
	}
	if h.app.picker != nil {
		snap.pickerQuery = h.app.picker.query
		snap.pickerSubMode = h.app.picker.renaming || h.app.picker.confirmDelete != "" || h.app.picker.labelEditing
	}
	return snap
}

func (h *dstHarness) execStep(stepIdx int, s dstStep) dstStepOutcome {
	out := dstStepOutcome{label: dstActionTable[s.action].name}
	p0, p1, p2 := s.p0, s.p1, s.p2
	app := h.app

	switch s.action {
	// ================= Built-in slash commands & pickers =================
	case dstActSlashModel:
		h.submitSlashCommand("/model", true)
	case dstActSlashResume:
		h.seedSessions()
		h.submitSlashCommand("/resume", true)
	case dstActSlashSettings:
		h.submitSlashCommand("/settings", true)
	case dstActSlashTree:
		h.submitSlashCommand("/tree", true)
	case dstActSlashFork:
		h.submitSlashCommand("/fork", true)
	case dstActSlashScopedModels:
		h.submitSlashCommand("/scoped-models", true)
	case dstActSlashTheme:
		h.submitSlashCommand("/theme", true)
	case dstActSlashThinking:
		cmds := []string{"/thinking", "/thinking low", "/thinking medium", "/thinking high", "/thinking off"}
		h.submitSlashCommand(cmds[int(p0)%len(cmds)], true)
	case dstActSlashHotkeys:
		h.submitSlashCommand("/hotkeys", false)
	case dstActSlashSession:
		h.submitSlashCommand("/session", true)
	case dstActSlashInfo:
		if p0%2 == 0 {
			app.mu.Lock()
			if p1%2 == 0 {
				app.infoPanel = newSessionStatsPanel("DST Info", rpc.SessionStats{
					SessionID: "dst-sess-1", UserMessages: 3, AssistantMessages: 3, ToolCalls: 2, TotalMessages: 8,
				})
			} else {
				app.infoPanel = newHotkeysPanel(app.kb)
			}
			app.mu.Unlock()
			out.label = "info_panel_open"
		} else {
			h.submitSlashCommand("/info", false)
		}
	case dstActSlashHistory:
		cmds := []string{"/history", "/history more", "/history all", "/history reset", "/history 10", "/history nope"}
		h.submitSlashCommand(cmds[int(p0)%len(cmds)], false)
	case dstActSlashCompact:
		h.submitSlashCommand("/compact", false)
	case dstActSlashNew:
		h.submitSlashCommand("/new", false)
	case dstActSlashName:
		if p0%2 == 0 {
			h.submitSlashCommand("/name", false)
		} else {
			h.submitSlashCommand(fmt.Sprintf("/name Session %d", p1), true)
		}
	case dstActSlashCopy:
		h.submitSlashCommand("/copy", true)
	case dstActSlashExport:
		h.submitSlashCommand("/export", true)
	case dstActSlashClone:
		h.submitSlashCommand("/clone", true)
	case dstActSlashReload:
		h.submitSlashCommand("/reload", true)
	case dstActSlashSearch:
		if p0%2 == 0 {
			h.submitSlashCommand("/search", false)
		} else {
			h.submitSlashCommand("/search alpha", false)
		}
	case dstActSlashAbort:
		h.submitSlashCommand("/abort", false)
	case dstActSlashClear:
		h.submitSlashCommand("/clear", false)
	case dstActSlashQuit:
		h.submitSlashCommand("/quit", false)
	case dstActSlashRemoteForward:
		cmds := []string{
			"/context-limit 100000", "/import /tmp/s.jsonl", "/share", "/bug test",
			"/changelog", "/trust", "/login anthropic", "/logout", "/ext-cmd arg",
		}
		h.submitSlashCommand(cmds[int(p0)%len(cmds)], false)
	case dstActTogglePickerStyle:
		app.mu.Lock()
		if app.prefs.PickerStyle == pickerStyleModal {
			app.prefs.PickerStyle = pickerStyleInline
			out.label = "picker_style:inline"
		} else {
			app.prefs.PickerStyle = pickerStyleModal
			out.label = "picker_style:modal"
		}
		app.syncViewportHeightLocked()
		app.mu.Unlock()

	// ================= Picker / modal navigation & filtering =================
	case dstActPickerFilterType:
		filterRunes := []rune{'a', 'm', 's', 'o', 'g', '1', 'r', 'd', 'e', 't'}
		r := filterRunes[int(p0)%len(filterRunes)]
		app.Update(keyRune(r))
		drainSendCh(app)
	case dstActKeyUp:
		app.Update(keySpecial(tea.KeyUp))
	case dstActKeyDown:
		app.Update(keySpecial(tea.KeyDown))
	case dstActKeyEnter:
		app.mu.Lock()
		var pKind pickerKind
		var pSetting string
		var pSub bool
		if app.picker != nil {
			pKind = app.picker.kind
			pSub = app.picker.renaming || app.picker.confirmDelete != ""
			if app.picker.cursor >= 0 && app.picker.cursor < len(app.picker.filtered) {
				pSetting = app.picker.filtered[app.picker.cursor].setting
			}
		}
		app.mu.Unlock()
		_, cmd := app.Update(keySpecial(tea.KeyEnter))
		drainSendCh(app)
		if cmd != nil && (pSub || pKind == pickerResume || pKind == pickerFork || pKind == pickerThinking || (pKind == pickerSettings && pSetting == "theme")) {
			h.runSafeCmd(cmd)
			drainSendCh(app)
		}
	case dstActKeyEsc:
		out.escBefore = h.takeEscSnapshot()
		out.checkEscTransition = true
		app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
		h.syncBackend()
	case dstActKeyTab:
		app.mu.Lock()
		isResume := app.picker != nil && app.picker.kind == pickerResume
		app.mu.Unlock()
		_, cmd := app.Update(keySpecial(tea.KeyTab))
		drainSendCh(app)
		if isResume && cmd != nil {
			h.runSafeCmd(cmd)
			drainSendCh(app)
		}
	case dstActKeyBackspace:
		app.Update(keySpecial(tea.KeyBackspace))
		drainSendCh(app)
	case dstActKeySpace:
		app.Update(tea.KeyPressMsg{Code: tea.KeySpace, Text: " "})
		drainSendCh(app)
	case dstActPickerHotkeys:
		h.execPickerHotkeys(p0)
	case dstActCleanEscUnwind:
		h.execCleanEscUnwind(stepIdx)

	// ================= Autocomplete =================
	case dstActAutocompleteSlash:
		if h.hasBlocker() {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			break
		}
		prefixes := []string{"/", "/mo", "/se", "/th", "/re", "/tr", "/fo", "/sc"}
		pref := prefixes[int(p0)%len(prefixes)]
		app.mu.Lock()
		app.editor.Clear()
		app.mu.Unlock()
		for _, r := range pref {
			app.Update(keyRune(r))
		}
		if p1%2 == 0 {
			h.runSafeCmd(app.fetchRemoteCommandsCmd())
		}
		drainSendCh(app)
	case dstActAutocompleteAt:
		if h.hasBlocker() {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			break
		}
		h.seedWorkspace()
		prefixes := []string{"@", "check @src", "read @README"}
		pref := prefixes[int(p0)%len(prefixes)]
		app.mu.Lock()
		app.editor.Clear()
		app.mu.Unlock()
		for _, r := range pref {
			app.Update(keyRune(r))
		}
		drainSendCh(app)

	// ================= Extension dialogs & overlays =================
	case dstActDialogSelect:
		h.dialogSeq++
		timeout := 0
		if p0%2 == 0 {
			timeout = 5000
		}
		app.Update(dstUIRequest(rpc.UIRequest{
			ID:      fmt.Sprintf("dst-sel-%d", h.dialogSeq),
			Method:  "select",
			Title:   "Choose option",
			Options: []string{"Alpha", "Beta", "Gamma\nwrapped line", "Delta 日本語", "Epsilon"},
			Timeout: timeout,
		}))
	case dstActDialogConfirm:
		h.dialogSeq++
		timeout := 0
		if p0%2 == 0 {
			timeout = 5000
		}
		app.Update(dstUIRequest(rpc.UIRequest{
			ID:      fmt.Sprintf("dst-cfm-%d", h.dialogSeq),
			Method:  "confirm",
			Title:   "Proceed?",
			Message: "Confirm destructive action?",
			Timeout: timeout,
		}))
	case dstActDialogInput:
		h.dialogSeq++
		timeout := 0
		if p0%2 == 0 {
			timeout = 5000
		}
		app.Update(dstUIRequest(rpc.UIRequest{
			ID:          fmt.Sprintf("dst-inp-%d", h.dialogSeq),
			Method:      "input",
			Title:       "Enter label",
			Placeholder: "label...",
			Prefill:     "init",
			Timeout:     timeout,
		}))
	case dstActDialogEditor:
		h.dialogSeq++
		app.Update(dstUIRequest(rpc.UIRequest{
			ID:      fmt.Sprintf("dst-ed-%d", h.dialogSeq),
			Method:  "editor",
			Title:   "Edit multi-line notes",
			Prefill: "line 1\nline 2",
		}))
	case dstActDialogDigitOrConfirmKey:
		keys := []rune{'1', '2', '3', '4', '5', '9', 'y', 'n'}
		r := keys[int(p0)%len(keys)]
		app.Update(keyRune(r))
		drainSendCh(app)
	case dstActDialogCountdownTick:
		if p0%2 == 0 {
			// Force at least one timed dialog's deadline into the past so expiry is exercised.
			app.mu.Lock()
			for i := range app.dialogs {
				if !app.dialogs[i].Deadline.IsZero() {
					app.dialogs[i].Deadline = time.Now().Add(-time.Second)
					break
				}
			}
			app.mu.Unlock()
		}
		app.Update(dialogCountdownTickMsg{})
		drainSendCh(app)
	case dstActDialogQueueConcurrent:
		h.dialogSeq++
		id1 := fmt.Sprintf("dst-q1-%d", h.dialogSeq)
		h.dialogSeq++
		id2 := fmt.Sprintf("dst-q2-%d", h.dialogSeq)
		app.Update(dstUIRequest(rpc.UIRequest{
			ID: id1, Method: "confirm", Title: "Queued 1", Message: "First", Timeout: 5000,
		}))
		app.Update(dstUIRequest(rpc.UIRequest{
			ID: id2, Method: "select", Title: "Queued 2", Options: []string{"One", "Two", "Three"},
		}))
	case dstActRawOverlay:
		switch p0 % 3 {
		case 0:
			h.overlaySeq++
			id := fmt.Sprintf("dst-ov-%d", h.overlaySeq)
			h.rawOverlayIDs = append(h.rawOverlayIDs, id)
			app.Update(dstUIRequest(rpc.UIRequest{
				ID:     id,
				Method: "custom_overlay_open",
				Lines:  []string{"╭── Raw Overlay ──╮", "│ hello world     │", "╰─────────────────╯"},
			}))
		case 1:
			if len(h.rawOverlayIDs) > 0 {
				id := h.rawOverlayIDs[len(h.rawOverlayIDs)-1]
				app.Update(dstUIRequest(rpc.UIRequest{
					ID:     id,
					Method: "custom_overlay_update",
					Lines:  []string{"╭── Updated ──╮", "│ " + dstTextFromBytes(p1, p2) + " │", "╰─────────────╯"},
				}))
			}
		default:
			if len(h.rawOverlayIDs) > 0 {
				id := h.rawOverlayIDs[len(h.rawOverlayIDs)-1]
				h.rawOverlayIDs = h.rawOverlayIDs[:len(h.rawOverlayIDs)-1]
				app.Update(dstUIRequest(rpc.UIRequest{ID: id, Method: "custom_overlay_close"}))
			}
		}
	case dstActSemanticOverlay:
		switch p0 % 4 {
		case 0:
			kindName, node := dstSemanticOverlayNode(p1)
			key := fmt.Sprintf("dst-sem-ov-%d", p1%3)
			out.label = "overlay:semantic:" + kindName
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setSemanticSurface", SurfaceKey: key, Slot: "overlay", Node: node,
			}))
			h.semOverlayKeys = append(h.semOverlayKeys, key)
		case 1:
			// Semantic dialog open (blocking modal dialog via semantic_dialog_open)
			kindName, node := dstSemanticOverlayNode(p1)
			h.dialogSeq++
			id := fmt.Sprintf("sdlg-%d", h.dialogSeq)
			out.label = "semantic_dialog:" + kindName
			app.handleSemanticDialogFrame("semantic_dialog_open", rpc.SemanticDialogFrame{
				ID: id, Key: "dst-sem-dlg", Node: node,
			})
			h.semOverlayKeys = append(h.semOverlayKeys, "dialog:"+id)
		case 2:
			// Navigate/interact inside active semantic overlay (j/k/enter/shortcut/pgup/pgdn)
			keys := []tea.KeyPressMsg{
				keyRune('j'), keyRune('k'), keyRune('r'), keyRune('a'),
				keySpecial(tea.KeyDown), keySpecial(tea.KeyUp), keySpecial(tea.KeyEnter),
				keySpecial(tea.KeyPgUp), keySpecial(tea.KeyPgDown),
			}
			app.Update(keys[int(p1)%len(keys)])
			drainSendCh(app)
		default:
			// Close top semantic overlay or dialog
			if len(h.semOverlayKeys) > 0 {
				key := h.semOverlayKeys[len(h.semOverlayKeys)-1]
				h.semOverlayKeys = h.semOverlayKeys[:len(h.semOverlayKeys)-1]
				if strings.HasPrefix(key, "dialog:") {
					app.handleSemanticDialogFrame("semantic_dialog_close", rpc.SemanticDialogFrame{
						ID: strings.TrimPrefix(key, "dialog:"),
					})
				} else {
					app.Update(dstUIRequest(rpc.UIRequest{
						Method: "setSemanticSurface", SurfaceKey: key, Slot: "overlay", Node: nil,
					}))
				}
			}
		}

	default:
		h.execStepPart2(stepIdx, s, &out)
	}
	return out
}

func (h *dstHarness) execPickerHotkeys(p0 byte) {
	app := h.app
	app.mu.Lock()
	var kind pickerKind
	if app.picker != nil {
		kind = app.picker.kind
	}
	app.mu.Unlock()

	var msg tea.KeyPressMsg
	switch kind {
	case pickerResume:
		keys := []tea.KeyPressMsg{
			{Code: 'n', Mod: tea.ModCtrl},
			{Code: 'p', Mod: tea.ModCtrl},
			{Code: 's', Mod: tea.ModCtrl},
			{Code: 'r', Mod: tea.ModCtrl},
			{Code: 'd', Mod: tea.ModCtrl},
			{Code: tea.KeyBackspace, Mod: tea.ModCtrl},
		}
		msg = keys[int(p0)%len(keys)]
	case pickerScopedModels:
		keys := []tea.KeyPressMsg{
			{Code: 's', Mod: tea.ModCtrl},
			{Code: 'a', Mod: tea.ModCtrl},
			{Code: 'x', Mod: tea.ModCtrl},
			{Code: 'p', Mod: tea.ModCtrl},
			{Code: tea.KeyUp, Mod: tea.ModAlt},
			{Code: tea.KeyDown, Mod: tea.ModAlt},
			{Code: tea.KeySpace, Text: " "},
		}
		msg = keys[int(p0)%len(keys)]
	case pickerTree:
		keys := []tea.KeyPressMsg{
			{Code: tea.KeyLeft, Mod: tea.ModCtrl},
			{Code: tea.KeyRight, Mod: tea.ModCtrl},
			{Code: 'L', Text: "L", Mod: tea.ModShift},
			{Code: 'T', Text: "T", Mod: tea.ModShift},
			{Code: 'd', Mod: tea.ModCtrl},
			{Code: 't', Mod: tea.ModCtrl},
			{Code: 'u', Mod: tea.ModCtrl},
			{Code: 'l', Mod: tea.ModCtrl},
			{Code: 'a', Mod: tea.ModCtrl},
			{Code: 'o', Mod: tea.ModCtrl},
			{Code: 'o', Mod: tea.ModCtrl | tea.ModShift},
			{Code: 'x', Mod: tea.ModCtrl},
		}
		msg = keys[int(p0)%len(keys)]
	case pickerThinking:
		msg = tea.KeyPressMsg{Code: 's', Mod: tea.ModCtrl}
	default:
		return
	}
	_, cmd := app.Update(msg)
	drainSendCh(app)
	if kind == pickerResume && cmd != nil {
		h.runSafeCmd(cmd)
		drainSendCh(app)
	}
}

func (h *dstHarness) execCleanEscUnwind(stepIdx int) {
	app := h.app
	// Press Esc iteratively to unwind every open dialog, infoPanel, raw overlay,
	// semantic overlay, picker (including query/rename/delete/label sub-modes),
	// search bar, and autocomplete. Backend-owned raw/semantic overlays are
	// closed by the simulated backend once Esc emits overlay_input / cancel / dismiss.
	for i := 0; i < 20; i++ {
		app.mu.Lock()
		hasDialog := len(app.dialogs) > 0
		hasInfo := app.infoPanel != nil
		var topRawOv string
		if len(app.overlays) > 0 {
			topRawOv = app.overlays[len(app.overlays)-1].ID
		}
		var topSemKey string
		var topSemIsDialog bool
		if sem := app.activeSemanticOverlayLocked(); sem != nil {
			topSemKey = sem.SurfaceKey
			_, topSemIsDialog = app.semanticDialogs[topSemKey]
		}
		hasPicker := app.picker != nil
		hasSearch := app.search.active
		hasAC := app.autocomplete.Active
		hasJump := app.editor.InJumpMode()
		app.mu.Unlock()

		if !hasDialog && !hasInfo && topRawOv == "" && topSemKey == "" && !hasPicker && !hasSearch && !hasAC && !hasJump {
			break
		}

		oBefore, scBefore, sdBefore := h.backend.counts()
		app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
		h.syncBackend()
		oAfter, scAfter, sdAfter := h.backend.counts()

		if !hasDialog && !hasInfo && topRawOv != "" {
			if oAfter <= oBefore {
				h.tr.fail(h.t, stepIdx, "clean_esc_unwind", "Esc on raw overlay %q did not send overlay_input \\x1b", topRawOv)
			}
			app.Update(dstUIRequest(rpc.UIRequest{ID: topRawOv, Method: "custom_overlay_close"}))
		} else if !hasDialog && !hasInfo && topRawOv == "" && topSemKey != "" {
			if topSemIsDialog {
				if scAfter <= scBefore {
					h.tr.fail(h.t, stepIdx, "clean_esc_unwind", "Esc on semantic dialog %q did not send cancelled response", topSemKey)
				}
				app.handleSemanticDialogFrame("semantic_dialog_close", rpc.SemanticDialogFrame{
					ID: strings.TrimPrefix(topSemKey, "dialog:"),
				})
			} else {
				if sdAfter <= sdBefore {
					h.tr.fail(h.t, stepIdx, "clean_esc_unwind", "Esc on semantic overlay %q did not send dismiss action", topSemKey)
				}
				app.Update(dstUIRequest(rpc.UIRequest{
					Method: "setSemanticSurface", SurfaceKey: topSemKey, Slot: "overlay", Node: nil,
				}))
			}
		}
	}

	app.mu.Lock()
	stillBlocked := app.picker != nil || len(app.dialogs) > 0 || len(app.overlays) > 0 ||
		app.activeSemanticOverlayLocked() != nil || app.infoPanel != nil || app.search.active || app.autocomplete.Active || app.editor.InJumpMode()
	beforeText := app.editor.Text()
	app.mu.Unlock()
	if stillBlocked {
		h.tr.fail(h.t, stepIdx, "clean_esc_unwind", "Esc unwind left modal layer wedged open")
	}

	// Verify the editor is NOT wedged: typing a probe rune reaches editor.Text().
	app.Update(keyRune('z'))
	app.mu.Lock()
	afterText := app.editor.Text()
	app.mu.Unlock()
	if len(afterText) != len(beforeText)+1 {
		h.tr.fail(h.t, stepIdx, "clean_esc_unwind", "editor wedged after Esc unwind: before=%q after=%q", beforeText, afterText)
	}
	app.Update(keySpecial(tea.KeyBackspace))
	drainSendCh(app)
}

func (h *dstHarness) execStepPart2(stepIdx int, s dstStep, out *dstStepOutcome) {
	p0, p1, p2 := s.p0, s.p1, s.p2
	app := h.app

	switch s.action {
	// ================= Editor, bash & search keys =================
	case dstActTypeChars:
		samples := []string{"a", "hello", "日本語", "🚀", "foo_bar", "123"}
		chunk := samples[int(p0)%len(samples)]
		for _, r := range chunk {
			app.Update(keyRune(r))
		}
		drainSendCh(app)

	case dstActPasteMultiline:
		app.mu.Lock()
		inEditorDialog := len(app.dialogs) > 0 && app.dialogs[len(app.dialogs)-1].Editor != nil
		hasNonDialogBlocker := app.picker != nil || len(app.overlays) > 0 ||
			app.activeSemanticOverlayLocked() != nil || app.infoPanel != nil || app.search.active ||
			(len(app.dialogs) > 0 && !inEditorDialog)
		curCols := maxInt(1, app.cols)
		app.mu.Unlock()
		if hasNonDialogBlocker {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			drainSendCh(app)
			break
		}
		var payload string
		switch p0 % 5 {
		case 0:
			nLines := 2 + int(p1%5)
			parts := make([]string, nLines)
			for i := range parts {
				parts[i] = fmt.Sprintf("lf-line-%d", i+1)
			}
			payload = strings.Join(parts, "\n")
			out.label = fmt.Sprintf("paste_lf(%d)", nLines)
		case 1:
			nLines := 2 + int(p1%5)
			parts := make([]string, nLines)
			for i := range parts {
				parts[i] = fmt.Sprintf("crlf-line-%d", i+1)
			}
			payload = strings.Join(parts, "\r\n")
			out.label = fmt.Sprintf("paste_crlf(%d)", nLines)
		case 2:
			nLines := 2 + int(p1%5)
			parts := make([]string, nLines)
			for i := range parts {
				parts[i] = fmt.Sprintf("cr-line-%d", i+1)
			}
			payload = strings.Join(parts, "\r")
			out.label = fmt.Sprintf("paste_cr(%d)", nLines)
		case 3:
			// >10-line paste (tests maxVisibleLines cap + scrolling).
			parts := make([]string, 13)
			for i := range parts {
				parts[i] = fmt.Sprintf("many-line-%d", i+1)
			}
			payload = strings.Join(parts, "\n")
			out.label = "paste_gt10_lines"
		default:
			repeats := (curCols / 9) + 3
			payload = strings.TrimSpace(strings.Repeat("wordwrap ", repeats))
			out.label = fmt.Sprintf("paste_wrap(cols=%d)", curCols)
		}
		if !inEditorDialog {
			app.mu.Lock()
			app.editor.Clear()
			app.mu.Unlock()
			out.expectEditorExpanded = true
		}
		app.Update(tea.PasteMsg{Content: payload})
		drainSendCh(app)

	case dstActInsertNewline:
		if p0%2 == 0 {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
		} else {
			app.Update(tea.KeyPressMsg{Code: 'j', Mod: tea.ModCtrl})
		}
		drainSendCh(app)

	case dstActKeyDelete:
		app.Update(keySpecial(tea.KeyDelete))
		drainSendCh(app)

	case dstActEditorLineEdits:
		keys := []tea.KeyPressMsg{
			{Code: 'a', Mod: tea.ModCtrl},
			{Code: 'e', Mod: tea.ModCtrl},
			{Code: 'k', Mod: tea.ModCtrl},
			{Code: 'u', Mod: tea.ModCtrl},
			{Code: 'w', Mod: tea.ModCtrl},
			{Code: 'd', Mod: tea.ModAlt},
			{Code: 'y', Mod: tea.ModCtrl},
			{Code: 'y', Mod: tea.ModAlt},
			{Code: '-', Mod: tea.ModCtrl},
			{Code: ']', Mod: tea.ModCtrl},
			{Code: ']', Mod: tea.ModCtrl | tea.ModAlt},
			{Code: tea.KeyLeft, Mod: tea.ModCtrl},
			{Code: tea.KeyRight, Mod: tea.ModCtrl},
			{Code: tea.KeyPgUp, Mod: tea.ModCtrl},
			{Code: tea.KeyPgDown, Mod: tea.ModCtrl},
			keySpecial(tea.KeyLeft),
			keySpecial(tea.KeyRight),
		}
		app.Update(keys[int(p0)%len(keys)])
		drainSendCh(app)

	case dstActKeyCopy:
		app.mu.Lock()
		hasSel := app.hasSelection
		app.mu.Unlock()
		_, cmd := app.Update(tea.KeyPressMsg{Code: 'x', Mod: tea.ModCtrl})
		drainSendCh(app)
		// When no selection is active and no blocker intercepts, Ctrl+X runs /copy RPC (safe cmd, no tick).
		if !hasSel && !h.hasBlocker() && cmd != nil {
			h.runSafeCmd(cmd)
		}

	case dstActSubmitPrompt:
		if h.hasBlocker() {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			drainSendCh(app)
			break
		}
		modes := []dstRejectMode{dstAcceptAll, dstAcceptAll, dstRejectPromptAlreadyProcessing, dstRejectAllPromptsAndQueues}
		mode := modes[int(p0)%len(modes)]
		h.backend.setRejectMode(mode)

		h.msgSeq++
		tag := fmt.Sprintf("dst-msg-%d-%d", h.tr.seed, h.msgSeq)
		app.mu.Lock()
		app.editor.SetText(tag)
		app.autocomplete = autocompleteState{}
		isCompacting := app.isCompacting
		app.mu.Unlock()

		switch p1 % 3 {
		case 0:
			out.label = fmt.Sprintf("submit_enter(mode=%d)", mode)
			app.Update(keySpecial(tea.KeyEnter))
			out.submittedTag = tag
		case 1:
			out.label = fmt.Sprintf("submit_alt_enter(mode=%d)", mode)
			app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModAlt})
			out.submittedTag = tag
		default:
			out.label = fmt.Sprintf("submit_ctrl_enter(mode=%d)", mode)
			app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModCtrl})
			if !isCompacting {
				out.submittedTag = tag
			}
		}
		drainSendCh(app)
		h.backend.setRejectMode(dstAcceptAll)
		if out.submittedTag != "" {
			h.submittedTags = append(h.submittedTags, out.submittedTag)
		}

	case dstActBashExec:
		if h.hasBlocker() {
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
			drainSendCh(app)
			break
		}
		cmds := []string{"!echo hello", "!!git status", "!", "!ls -la"}
		line := cmds[int(p0)%len(cmds)]
		app.mu.Lock()
		app.editor.SetText(line)
		app.autocomplete = autocompleteState{}
		app.mu.Unlock()
		app.Update(keySpecial(tea.KeyEnter))
		drainSendCh(app)

	case dstActBashDone:
		app.mu.Lock()
		entry := app.bashActive
		app.mu.Unlock()
		if entry != nil {
			switch p0 % 3 {
			case 0:
				// >20 lines so the bash block is collapsed and clickable!
				var b strings.Builder
				for i := 1; i <= 25; i++ {
					fmt.Fprintf(&b, "bash output line %d\n", i)
				}
				raw, _ := json.Marshal(map[string]any{"output": b.String(), "exitCode": 0})
				app.Update(bashDoneMsg{entry: entry, resp: rpc.Response{Success: true, Data: raw}})
			case 1:
				raw, _ := json.Marshal(map[string]any{"output": "command failed\n", "exitCode": 1})
				app.Update(bashDoneMsg{entry: entry, resp: rpc.Response{Success: true, Data: raw}})
			default:
				raw, _ := json.Marshal(map[string]any{"output": "partial\n", "cancelled": true})
				app.Update(bashDoneMsg{entry: entry, resp: rpc.Response{Success: true, Data: raw}})
			}
		}

	case dstActKeyBackgroundBash:
		app.Update(tea.KeyPressMsg{Code: 'b', Mod: tea.ModCtrl})
		drainSendCh(app)

	case dstActKeyTranscriptSearch:
		switch p0 % 8 {
		case 0:
			app.Update(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
		case 1:
			app.Update(keyRune('a'))
		case 2:
			app.Update(keySpecial(tea.KeyEnter))
		case 3:
			app.Update(tea.KeyPressMsg{Code: tea.KeyEnter, Mod: tea.ModShift})
		case 4:
			if p1%2 == 0 {
				app.Update(keyRune('n'))
			} else {
				app.Update(keyRune('N'))
			}
		case 5:
			app.Update(keySpecial(tea.KeyBackspace))
		case 6:
			if p1%2 == 0 {
				app.Update(tea.KeyPressMsg{Code: 'n', Mod: tea.ModCtrl})
			} else {
				app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
			}
		default:
			app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
		}
		drainSendCh(app)

	case dstActKeyEditorShortcuts:
		switch p0 % 10 {
		case 0:
			// Ctrl+C clear editor (avoid accidental quit by resetting lastCtrlCAt)
			app.mu.Lock()
			app.lastCtrlCAt = time.Time{}
			app.mu.Unlock()
			app.Update(tea.KeyPressMsg{Code: 'c', Mod: tea.ModCtrl})
			drainSendCh(app)
		case 1:
			// Ctrl+D exit (ignore tea.Quit cmd)
			app.Update(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})
		case 2:
			// Alt+Up dequeue
			app.Update(tea.KeyPressMsg{Code: tea.KeyUp, Mod: tea.ModAlt})
			drainSendCh(app)
		case 3:
			// Ctrl+G external editor (stubbed execEditorProcess)
			app.mu.Lock()
			inEditorDialog := len(app.dialogs) > 0 && app.dialogs[len(app.dialogs)-1].Editor != nil
			app.mu.Unlock()
			canEdit := !h.hasBlocker() || inEditorDialog
			_, cmd := app.Update(tea.KeyPressMsg{Code: 'g', Mod: tea.ModCtrl})
			if canEdit && cmd != nil {
				h.runSafeCmd(cmd)
			}
			drainSendCh(app)
		case 4:
			// Ctrl+V paste image (stubbed clipboard)
			canPaste := !h.hasBlocker()
			_, cmd := app.Update(tea.KeyPressMsg{Code: 'v', Mod: tea.ModCtrl})
			if canPaste && cmd != nil {
				h.runSafeCmd(cmd)
			}
		case 5:
			// Ctrl+L model picker
			_, cmd := app.Update(tea.KeyPressMsg{Code: 'l', Mod: tea.ModCtrl})
			if cmd != nil && !h.hasBlocker() {
				h.runSafeCmd(cmd)
			}
		case 6:
			// Ctrl+P cycle model forward
			_, cmd := app.Update(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
			if cmd != nil && !h.hasBlocker() {
				h.runSafeCmd(cmd)
			}
		case 7:
			// Ctrl+Shift+P / Alt+P cycle model backward
			k := tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl | tea.ModShift}
			if p1%2 == 1 {
				k = tea.KeyPressMsg{Code: 'p', Mod: tea.ModAlt}
			}
			_, cmd := app.Update(k)
			if cmd != nil && !h.hasBlocker() {
				h.runSafeCmd(cmd)
			}
		case 8:
			// Shift+Tab cycle thinking
			_, cmd := app.Update(tea.KeyPressMsg{Code: tea.KeyTab, Mod: tea.ModShift})
			if cmd != nil && !h.hasBlocker() {
				h.runSafeCmd(cmd)
			}
		default:
			// Alt+M toggle mouse capture
			app.Update(tea.KeyPressMsg{Code: 'm', Mod: tea.ModAlt})
		}

	// ================= Activity, thinking & scroll keys =================
	case dstActKeyToolsExpand:
		app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl})
	case dstActKeyToolsInspect:
		if p0%2 == 0 {
			app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl})
		} else {
			app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModAlt})
		}
	case dstActKeyToolsCollapseAll:
		app.Update(tea.KeyPressMsg{Code: 'i', Mod: tea.ModCtrl | tea.ModShift})
	case dstActKeyToolsExpandAll:
		app.Update(tea.KeyPressMsg{Code: 'o', Mod: tea.ModCtrl | tea.ModShift})
	case dstActKeyThinkingToggle:
		app.Update(tea.KeyPressMsg{Code: 't', Mod: tea.ModCtrl})
	case dstActKeyScrollNav:
		keys := []tea.KeyPressMsg{
			{Code: tea.KeyPgUp},
			{Code: tea.KeyPgDown},
			{Code: tea.KeyHome, Mod: tea.ModCtrl},
			{Code: tea.KeyEnd, Mod: tea.ModCtrl},
			{Code: tea.KeyPgUp, Mod: tea.ModAlt},
			{Code: tea.KeyPgDown, Mod: tea.ModAlt},
			{Code: tea.KeyEnd},
		}
		app.Update(keys[int(p0)%len(keys)])

	// ================= Mouse events =================
	case dstActMouseClick:
		mx, my := h.randCoords(p0, p1)
		app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
		app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})

	case dstActMouseDoubleClick:
		mx, my := h.randCoords(p0, p1)
		for i := 0; i < 2; i++ {
			app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
			app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})
		}

	case dstActMouseTripleClick:
		mx, my := h.randCoords(p0, p1)
		for i := 0; i < 3; i++ {
			app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
			app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})
		}

	case dstActMouseModClick:
		mx, my := h.randCoords(p0, p1)
		mods := []tea.KeyMod{tea.ModShift, tea.ModAlt, tea.ModCtrl}
		mod := mods[int(p2)%len(mods)]
		app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft, Mod: mod})
		app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft, Mod: mod})

	case dstActMouseDrag:
		mx, my := h.randCoords(p0, p1)
		mx2, my2 := h.randCoords(p1, p2)
		app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
		app.Update(tea.MouseMotionMsg{X: mx2, Y: my2, Button: tea.MouseLeft})
		app.Update(tea.MouseReleaseMsg{X: mx2, Y: my2, Button: tea.MouseLeft})

	case dstActMouseDragAwayAndBack:
		mx, my := h.randCoords(p0, p1)
		mx2, my2 := h.randCoords(p0+7, p1+3)
		app.Update(tea.MouseClickMsg{X: mx, Y: my, Button: tea.MouseLeft})
		app.Update(tea.MouseMotionMsg{X: mx2, Y: my2, Button: tea.MouseLeft})
		app.Update(tea.MouseMotionMsg{X: mx, Y: my, Button: tea.MouseLeft})
		app.Update(tea.MouseReleaseMsg{X: mx, Y: my, Button: tea.MouseLeft})

	case dstActMouseWheel:
		mx, my := h.randCoords(p0, p1)
		btn := tea.MouseWheelUp
		if p2%2 == 1 {
			btn = tea.MouseWheelDown
		}
		var mod tea.KeyMod
		if (p2/2)%2 == 1 {
			mod = tea.ModAlt
		}
		app.Update(tea.MouseWheelMsg{X: mx, Y: my, Button: btn, Mod: mod})
		out.checkWheelHover = true

	case dstActMouseHover:
		mx, my := h.randCoords(p0, p1)
		app.Update(tea.MouseMotionMsg{X: mx, Y: my})

	case dstActMouseScrollbar:
		app.mu.Lock()
		cols, rows := maxInt(1, app.cols), maxInt(1, app.rows)
		app.mu.Unlock()
		my1 := int(p0) % rows
		my2 := int(p1) % rows
		app.Update(tea.MouseClickMsg{X: cols - 1, Y: my1, Button: tea.MouseLeft})
		app.Update(tea.MouseMotionMsg{X: cols - 1, Y: my2, Button: tea.MouseLeft})
		app.Update(tea.MouseReleaseMsg{X: cols - 1, Y: my2, Button: tea.MouseLeft})

	case dstActMouseJumpPill:
		app.mu.Lock()
		pill := app.scrollToEndPill
		app.mu.Unlock()
		if pill.active {
			px := pill.col + pill.width/2
			app.Update(tea.MouseClickMsg{X: px, Y: pill.row, Button: tea.MouseLeft})
			app.Update(tea.MouseReleaseMsg{X: px, Y: pill.row, Button: tea.MouseLeft})
		}

	case dstActMouseTargetItem:
		h.execMouseTargetTranscriptItem(p0)

	// ================= Backend / lifecycle events & adversarial faults =================
	case dstActHydrateSession:
		reset := p0%2 == 0
		isStreaming := p1%3 == 0
		sessID := "dst-sess-1"
		if reset && p2%2 == 0 {
			sessID = fmt.Sprintf("dst-sess-%d", stepIdx)
		}
		app.handleSessionHydrated(sessionHydratedMsg{
			state: rpc.SessionState{
				SessionID:   sessID,
				SessionName: fmt.Sprintf("Session %d", p2%4),
				IsStreaming: isStreaming,
			},
			messages: []rpc.TranscriptMessage{
				{Role: "user", Text: "hydrated prior prompt"},
				{Role: "assistant", Text: "hydrated prior reply"},
			},
			notice: "Session switched",
			reset:  reset,
		})
		if reset {
			h.openTools = nil
			h.openToolNames = nil
		}

	case dstActAgentStart:
		app.Update(dstEvent("agent_start", map[string]any{"type": "agent_start"}))
		if p0%2 == 0 {
			app.Update(dstEvent("turn_start", map[string]any{"type": "turn_start"}))
		}
		if p1%2 == 0 {
			app.Update(dstEvent("message_start", map[string]any{
				"type":    "message_start",
				"message": map[string]any{"role": "assistant"},
			}))
		}

	case dstActTextDelta:
		app.Update(dstEvent("message_update", map[string]any{
			"type":                  "message_update",
			"assistantMessageEvent": map[string]any{"type": "text_delta", "delta": dstTextFromBytes(p0, p1) + " "},
		}))

	case dstActThinkingEvents:
		switch p0 % 3 {
		case 0:
			app.Update(dstEvent("message_update", map[string]any{
				"type":                  "message_update",
				"assistantMessageEvent": map[string]any{"type": "thinking_start"},
			}))
		case 1:
			app.Update(dstEvent("message_update", map[string]any{
				"type":                  "message_update",
				"assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": dstTextFromBytes(p1, p2)},
			}))
		default:
			app.Update(dstEvent("message_update", map[string]any{
				"type":                  "message_update",
				"assistantMessageEvent": map[string]any{"type": "thinking_end"},
			}))
		}

	case dstActToolStart:
		toolNames := []string{"read", "edit", "write", "bash"}
		h.toolSeq++
		id := fmt.Sprintf("dst-t%d", h.toolSeq)
		name := toolNames[int(p0)%len(toolNames)]
		if p1%3 == 0 {
			app.Update(dstEvent("message_update", map[string]any{
				"type":                  "message_update",
				"assistantMessageEvent": map[string]any{"type": "toolcall_start", "id": id, "toolName": name},
			}))
		} else {
			app.Update(dstEvent("tool_execution_start", map[string]any{
				"type": "tool_execution_start", "toolCallId": id, "toolName": name,
				"args": map[string]any{"path": "src/main.go", "command": "sleep 5"},
			}))
			h.openTools = append(h.openTools, id)
			h.openToolNames = append(h.openToolNames, name)
		}

	case dstActToolUpdateEnd:
		if len(h.openTools) == 0 {
			break
		}
		idx := int(p0) % len(h.openTools)
		id := h.openTools[idx]
		name := h.openToolNames[idx]
		if p1%3 == 0 {
			app.Update(dstEvent("tool_execution_update", map[string]any{
				"type": "tool_execution_update", "toolCallId": id, "toolName": name,
				"partialResult": map[string]any{"content": []map[string]any{{"type": "text", "text": dstTextFromBytes(p1, p2)}}},
			}))
		} else {
			h.openTools = append(h.openTools[:idx], h.openTools[idx+1:]...)
			h.openToolNames = append(h.openToolNames[:idx], h.openToolNames[idx+1:]...)
			app.Update(dstEvent("tool_execution_end", map[string]any{
				"type": "tool_execution_end", "toolCallId": id, "toolName": name,
				"isError": p2%5 == 0, "durationMs": int64(1 + int(p2)),
				"result": map[string]any{"content": []map[string]any{{"type": "text", "text": "done\nline2\nline3"}}},
			}))
		}

	case dstActAgentEnd:
		h.openTools = nil
		h.openToolNames = nil
		switch p0 % 3 {
		case 0:
			app.Update(dstEvent("message_end", map[string]any{
				"type": "message_end", "message": map[string]any{"role": "assistant", "stopReason": "stop"},
			}))
		case 1:
			app.Update(dstEvent("message_end", map[string]any{
				"type": "message_end", "message": map[string]any{"role": "assistant", "stopReason": "aborted"},
			}))
		default:
			// Fatal API error message_end
			app.Update(dstEvent("message_end", map[string]any{
				"type": "message_end",
				"message": map[string]any{
					"role": "assistant", "stopReason": "error", "errorMessage": "HTTP 500: upstream model error",
				},
			}))
		}
		app.Update(dstEvent("turn_end", map[string]any{"type": "turn_end"}))
		app.Update(dstEvent("agent_end", map[string]any{"type": "agent_end", "willRetry": false}))

	case dstActCompactionEvents:
		switch p0 % 4 {
		case 0:
			app.Update(dstEvent("compaction_start", map[string]any{"type": "compaction_start", "reason": "threshold"}))
		case 1:
			app.Update(dstEvent("compaction_end", map[string]any{
				"type": "compaction_end", "reason": "threshold", "aborted": p1%4 == 0,
				"result": map[string]any{"summary": "compacted summary", "tokensBefore": 120000},
			}))
			waitCompactionFlush(app)
		case 2:
			app.Update(dstEvent("auto_compaction_start", map[string]any{"type": "auto_compaction_start"}))
		default:
			app.Update(dstEvent("auto_compaction_end", map[string]any{"type": "auto_compaction_end", "aborted": false}))
			waitCompactionFlush(app)
		}

	case dstActRetryEvents:
		switch p0 % 5 {
		case 0:
			app.Update(dstEvent("auto_retry_start", map[string]any{
				"type": "auto_retry_start", "attempt": 1 + int(p1%3), "maxAttempts": 3, "delayMs": 2000,
			}))
		case 1:
			app.Update(dstEvent("auto_retry_end", map[string]any{
				"type": "auto_retry_end", "success": p1%2 == 0,
			}))
		case 2:
			app.Update(dstEvent("summarization_retry_scheduled", map[string]any{
				"type": "summarization_retry_scheduled", "attempt": 1, "maxAttempts": 3, "delayMs": 1500, "errorMessage": "429",
			}))
		case 3:
			app.Update(dstEvent("summarization_retry_attempt_start", map[string]any{
				"type": "summarization_retry_attempt_start", "attempt": 1, "maxAttempts": 3,
			}))
		default:
			app.Update(dstEvent("summarization_retry_finished", map[string]any{
				"type": "summarization_retry_finished", "success": true,
			}))
		}

	case dstActEntryAndSessionEvents:
		switch p0 % 6 {
		case 0:
			app.Update(dstEvent("entry_appended", map[string]any{
				"type": "entry_appended",
				"entry": map[string]any{
					"type": "custom", "customType": "session-lifecycle-v1",
					"data": map[string]any{"version": 1, "action": "resumed", "at": time.Now().UnixMilli()},
				},
			}))
		case 1:
			// Semantic custom_message with expandable detail so mouse target clicks can toggle it!
			app.Update(dstEvent("entry_appended", map[string]any{
				"type": "entry_appended",
				"entry": map[string]any{
					"type": "custom_message", "customType": "dst-sem",
					"timestamp": time.Now().UTC().Format(time.RFC3339Nano),
					"display":   true,
					"content":   "semantic summary",
					"details": map[string]any{
						"semantic": map[string]any{
							"summary": "Semantic check passed",
							"tone":    "success",
							"detail": map[string]any{
								"kind":  "text",
								"title": "Detail",
								"lines": []map[string]any{{"text": "expanded detail line 1"}, {"text": "expanded detail line 2"}},
							},
						},
					},
				},
			}))
		case 2:
			app.Update(dstEvent("session_info_changed", map[string]any{"type": "session_info_changed", "name": "Renamed Live"}))
		case 3:
			app.Update(dstEvent("thinking_level_changed", map[string]any{"type": "thinking_level_changed", "level": "high"}))
		case 4:
			app.Update(dstEvent("model_fallback", map[string]any{
				"type": "model_fallback", "fromModel": "a", "toModel": "b", "reason": "rate limit",
			}))
		default:
			app.Update(dstEvent("loop_detected", map[string]any{"type": "loop_detected", "message": "repeated tool call"}))
		}

	case dstActWidgetAndSemanticSurface:
		switch p0 % 6 {
		case 0:
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setSemanticSurface", SurfaceKey: "working-stopwatch", Slot: "aboveEditor",
				Node: &rpc.SemanticNode{
					Kind: "metricsBar",
					Metrics: []rpc.SemanticMetricItem{
						{ID: "working-stopwatch", Value: fmt.Sprintf("Working · %ds", 1+int(p1%90)), Tone: "dim"},
					},
				},
			}))
		case 1:
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setSemanticSurface", SurfaceKey: "working-stopwatch", Slot: "aboveEditor", Node: nil,
			}))
		case 2:
			slot := []string{"aboveEditor", "belowEditor", "header"}[int(p1)%3]
			var node *rpc.SemanticNode
			if p2%2 == 0 {
				node = &rpc.SemanticNode{Kind: "text", Title: "Notice: " + dstTextFromBytes(p1, p2)}
			}
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setSemanticSurface", SurfaceKey: "dst-widget", Slot: slot, Node: node,
			}))
		case 3:
			var lines []string
			if p1%2 == 0 {
				lines = []string{"widget line: " + dstTextFromBytes(p1, p2)}
			}
			placement := "aboveEditor"
			if p2%2 == 1 {
				placement = "belowEditor"
			}
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setWidget", WidgetKey: "dst-w1", WidgetLines: lines, WidgetPlacement: placement,
			}))
		case 4:
			status := "ok"
			if p1%2 == 0 {
				status = ""
			}
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "setStatus", StatusKey: "dst-st", StatusText: &status,
			}))
		default:
			app.Update(dstUIRequest(rpc.UIRequest{
				Method: "notify", Message: "extension notice: " + dstTextFromBytes(p1, p2), NotifyType: "info",
			}))
		}

	case dstActActivityTick:
		app.Update(activityTickMsg{})

	case dstActResize:
		newCols := 40 + int(p0)*181/256
		newRows := 12 + int(p1)*49/256
		out.label = fmt.Sprintf("resize:%dx%d", newCols, newRows)
		app.Update(tea.WindowSizeMsg{Width: newCols, Height: newRows})

	case dstActToggleRestingAndTheme:
		if p0%2 == 0 {
			app.mu.Lock()
			if app.prefs.RestingMode == restingHeadTail {
				app.applyRestingViewLocked(restingSummary)
			} else {
				app.applyRestingViewLocked(restingHeadTail)
			}
			app.mu.Unlock()
		} else {
			app.mu.Lock()
			app.applyThemeLocked(!app.palette.IsDark)
			app.redrawWelcomeHeaderLocked()
			app.mu.Unlock()
		}
	}
}

func (h *dstHarness) randCoords(p0, p1 byte) (int, int) {
	h.app.mu.Lock()
	cols, rows := maxInt(1, h.app.cols), maxInt(1, h.app.rows)
	h.app.mu.Unlock()
	return int(p0) % cols, int(p1) % rows
}

// execMouseTargetTranscriptItem finds a real visible card header, [collapse]
// line, semantic entry, or collapsed !cmd bash block in the viewport and clicks it.
func waitCompactionFlush(app *App) {
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		app.mu.Lock()
		sending := app.compactionQueueSending
		app.mu.Unlock()
		if !sending {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

func (h *dstHarness) execMouseTargetTranscriptItem(p0 byte) {
	app := h.app
	app.mu.Lock()
	topY := app.viewportTopYLocked()
	vh := app.computeViewportHeightLocked()
	scrollTop := app.vp.ScrollTop
	cols := maxInt(1, app.cols)

	var candidates []int
	for _, g := range app.activityGroups {
		if g.collapseLine >= 0 {
			candidates = append(candidates, g.startLine+g.collapseLine)
		}
		if g.moreLine >= 0 {
			candidates = append(candidates, g.startLine+g.moreLine)
		}
		for _, c := range g.cards {
			if c.headerLine >= 0 {
				candidates = append(candidates, g.startLine+c.headerLine)
			}
		}
	}
	for _, e := range app.semanticEntries {
		candidates = append(candidates, e.startLine)
	}
	for _, b := range app.bashEntries {
		if b.tb != nil {
			candidates = append(candidates, b.tb.startLine)
		}
	}
	var visible []int
	for _, docLine := range candidates {
		if docLine >= scrollTop && docLine < scrollTop+vh {
			visible = append(visible, topY+(docLine-scrollTop))
		}
	}
	app.mu.Unlock()

	if len(visible) == 0 {
		return
	}
	y := visible[int(p0)%len(visible)]
	x := minInt(2, cols-1)
	app.Update(tea.MouseClickMsg{X: x, Y: y, Button: tea.MouseLeft})
	app.Update(tea.MouseReleaseMsg{X: x, Y: y, Button: tea.MouseLeft})
}

func (h *dstHarness) checkInvariants(step int, out dstStepOutcome) {
	t := h.t
	app := h.app
	tr := h.tr
	action := out.label

	var viewContent string
	func() {
		defer func() {
			if r := recover(); r != nil {
				tr.fail(t, step, action, "View() panic: %v", r)
			}
		}()
		viewContent = app.View().Content
	}()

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
	mouseDisabled := app.mouseDisabled
	isStreaming := app.isStreaming
	agentTurnActive := app.agentTurnActive
	isCompacting := app.isCompacting
	isRetrying := app.isRetrying
	opKind := app.opKind
	workingVisible := app.workingVisible
	hasStopwatch := app.hasWorkingStopwatchSurfaceLocked()
	bashRunning := app.bashActive != nil && app.bashActive.running
	waitingSince := app.waitingModelSince
	hasRunning := app.hasRunningActivityLocked()
	showWaiting := app.showWaitingModelRowLocked()
	topSt, hasTopSt := app.topStatusLocked(time.Now())
	hasModalOverlay := len(app.overlays) > 0 || app.activeSemanticOverlayLocked() != nil ||
		app.infoPanel != nil || (app.picker != nil && app.prefs.PickerStyle == pickerStyleModal)
	hasAnyModal := len(app.dialogs) > 0 || len(app.overlays) > 0 ||
		app.activeSemanticOverlayLocked() != nil || app.infoPanel != nil || app.picker != nil
	editorCur := app.editor.Text()
	editorHeight := app.editor.Height()
	var compactionQueuedTexts []string
	for _, cm := range app.compactionQueue {
		compactionQueuedTexts = append(compactionQueuedTexts, cm.text)
	}
	var renderedUserMsgs []string
	for _, um := range app.userMessages {
		renderedUserMsgs = append(renderedUserMsgs, um.text)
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
	type bashCheck struct {
		cmd       string
		running   bool
		startLine int
	}
	var bashSnapshot []bashCheck
	for _, b := range app.bashEntries {
		sl := -1
		if b.tb != nil {
			sl = b.tb.startLine
		}
		bashSnapshot = append(bashSnapshot, bashCheck{cmd: b.command, running: b.running, startLine: sl})
	}
	vpLines := append([]string(nil), app.vp.Lines()...)
	app.mu.Unlock()

	// ---- INVARIANT 1: Rendered View() fits cols width and equals rows height ----
	if len(viewLines) != rows {
		tr.fail(t, step, action, "rendered height=%d != rows=%d (cols=%d)", len(viewLines), rows, cols)
	}
	for i, l := range viewLines {
		if w := ansi.StringWidth(l); w > cols {
			tr.fail(t, step, action, "rendered line %d width=%d > cols=%d: %q", i, w, cols, ansi.Strip(l))
		}
	}

	// ---- INVARIANT 2: Zero dropped user prompts ----
	hasAnyErrNotice := strings.Contains(plainView, "Failed to send message:") ||
		strings.Contains(ansi.Strip(strings.Join(vpLines, "\n")), "Failed to send message:")
	if out.submittedTag != "" {
		delivered := h.backend.hasDelivered(out.submittedTag)
		queuedCompaction := false
		for _, qt := range compactionQueuedTexts {
			if strings.Contains(qt, out.submittedTag) {
				queuedCompaction = true
				break
			}
		}
		recoveredInEditor := strings.Contains(editorCur, out.submittedTag)
		if !delivered && !queuedCompaction && !(recoveredInEditor && hasAnyErrNotice) {
			tr.fail(t, step, action, "dropped user message %q: delivered=%v queuedCompaction=%v recoveredInEditor=%v hasErrNotice=%v",
				out.submittedTag, delivered, queuedCompaction, recoveredInEditor, hasAnyErrNotice)
		}
	}
	for _, um := range renderedUserMsgs {
		if !strings.HasPrefix(um, "dst-msg-") {
			continue
		}
		if h.backend.hasDelivered(um) || hasAnyErrNotice {
			continue
		}
		queuedCompaction := false
		for _, qt := range compactionQueuedTexts {
			if strings.Contains(qt, um) {
				queuedCompaction = true
				break
			}
		}
		if !queuedCompaction {
			tr.fail(t, step, action, "rendered user prompt %q has no matching RPC delivery, compaction queue entry, or error recovery", um)
		}
	}

	// ---- INVARIANT 3: Zero mystery Working ----
	if hasTopSt && strings.Contains(topSt.text, "Working") {
		if !isStreaming && !isCompacting && !isRetrying && !workingVisible && !bashRunning && opKind == opNone && !hasStopwatch {
			tr.fail(t, step, action, "mystery Working status %q with no active operation", topSt.text)
		}
	}
	if waitingSince > 0 && isStreaming && !isCompacting && !isRetrying && !hasRunning && !hasModalOverlay {
		hasWait := strings.Contains(plainView, "waiting on model")
		if cols < 60 {
			hasWait = hasWait || (strings.Contains(plainView, "model") && containsBrailleSpinner(plainView))
		}
		if !showWaiting || (vh >= 3 && !hasWait) {
			tr.fail(t, step, action, "waiting-on-model state active (since=%d, cols=%d, vh=%d) without rendered waiting row", waitingSince, cols, vh)
		}
	}
	if isStreaming && agentTurnActive && !isCompacting && !isRetrying && !hasAnyModal && strings.Contains(plainView, "Working") {
		hasSpinner := containsBrailleSpinner(plainView)
		hasTimer := strings.Contains(plainView, "Working ·")
		if !hasSpinner && !hasTimer {
			tr.fail(t, step, action, "Working shown with neither spinner nor live timer")
		}
	}

	// ---- INVARIANT 4: Zero stuck Braille spinners on completed (endedAt > 0) rows ----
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
	for _, b := range bashSnapshot {
		if !b.running && b.startLine >= 0 && b.startLine < len(vpLines) {
			if containsBrailleSpinner(ansi.Strip(vpLines[b.startLine])) {
				tr.fail(t, step, action, "completed bash %q has stuck Braille spinner on line %d", b.cmd, b.startLine)
			}
		}
	}

	// ---- INVARIANT 5: Scroll bounds, pill consistency, wheel never leaves stale hover ----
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
	if out.checkWheelHover && hoverActive {
		if hoverLine < 0 || hoverLine >= lineCount {
			tr.fail(t, step, action, "wheel left out-of-bounds hoverLine=%d (lineCount=%d)", hoverLine, lineCount)
		}
		if hasAnyModal || mouseDisabled {
			tr.fail(t, step, action, "wheel left stale hoverActive=true while modal=%v mouseDisabled=%v", hasAnyModal, mouseDisabled)
		}
	}

	// ---- INVARIANT 6: Multi-line paste always expands editor height > 1 ----
	if out.expectEditorExpanded && editorHeight <= 1 {
		tr.fail(t, step, action, "multi-line paste left editor.Height()=%d <= 1 (cols=%d text=%q)", editorHeight, cols, editorCur)
	}

	// ---- INVARIANT 7: Clean single-step Esc transition ----
	if out.checkEscTransition {
		after := h.takeEscSnapshot()
		b := out.escBefore
		switch {
		case b.dialogs > 0:
			if after.dialogs >= b.dialogs {
				tr.fail(t, step, action, "Esc failed to close top dialog (before=%d after=%d)", b.dialogs, after.dialogs)
			}
		case b.hasInfoPanel:
			if after.hasInfoPanel {
				tr.fail(t, step, action, "Esc failed to close infoPanel")
			}
		case b.overlays > 0:
			if after.overlayEscs <= b.overlayEscs {
				tr.fail(t, step, action, "Esc failed to forward \\x1b to raw overlay")
			}
		case b.hasSemOverlay:
			if after.semDialogCancels <= b.semDialogCancels && after.semDismisses <= b.semDismisses {
				tr.fail(t, step, action, "Esc failed to emit cancel/dismiss for semantic overlay")
			}
		case b.hasPicker:
			progressed := !after.hasPicker ||
				(b.pickerSubMode && !after.pickerSubMode) ||
				(b.pickerQuery != "" && after.pickerQuery == "")
			if !progressed {
				tr.fail(t, step, action, "Esc made no progress on open picker (subMode=%v query=%q)", b.pickerSubMode, b.pickerQuery)
			}
		case b.searchActive:
			if after.searchActive {
				tr.fail(t, step, action, "Esc failed to close transcript search bar")
			}
		case b.autocomplete:
			if after.autocomplete {
				tr.fail(t, step, action, "Esc failed to close autocomplete")
			}
		}
	}
}

// runDSTByteStream is the single shared execution engine used by BOTH
// TestDSTSimulation (seeded) and FuzzFullSurface (coverage-guided fuzzing).
func runDSTByteStream(t *testing.T, seed uint64, isFuzz bool, data []byte, maxSteps int) {
	t.Helper()
	initCols, initRows := 100, 30
	if len(data) >= 2 {
		initCols = 40 + int(data[0])*181/256
		initRows = 12 + int(data[1])*49/256
	}
	h := newDSTHarness(t, seed, isFuzz, initCols, initRows)
	defer h.close()

	// Configure initial resting mode, picker style, and thinking visibility from header bytes.
	if len(data) >= 3 {
		cfg := data[2]
		h.app.mu.Lock()
		if cfg&1 != 0 {
			h.app.prefs.RestingMode = restingSummary
		} else {
			h.app.prefs.RestingMode = restingHeadTail
		}
		if cfg&2 != 0 {
			h.app.prefs.PickerStyle = pickerStyleModal
		} else {
			h.app.prefs.PickerStyle = pickerStyleInline
		}
		h.app.showThinking = cfg&4 == 0
		h.app.prefs.HideThinking = !h.app.showThinking
		h.app.mu.Unlock()
	}

	stepBytes := data
	if len(data) > 3 {
		stepBytes = data[3:]
	}
	steps := decodeDSTSteps(stepBytes, maxSteps)
	for i, s := range steps {
		var out dstStepOutcome
		func() {
			defer func() {
				if r := recover(); r != nil {
					h.tr.fail(t, i, dstActionTable[s.action].name, "panic: %v", r)
				}
			}()
			out = h.execStep(i, s)
		}()
		h.tr.push(i, out.label)
		h.checkInvariants(i, out)
	}
}

// TestDSTCoversFullActionSurface mechanically verifies that EVERY built-in
// slash command in builtinSlashCommands(), EVERY dispatched/default interactive
// keybinding action in keybindings.go, EVERY pickerKind, EVERY extension dialog
// method, and EVERY semantic node kind is explicitly covered by dstActionTable,
// and executes every dstAction once without panic or invariant failure.
func TestDSTCoversFullActionSurface(t *testing.T) {
	withDSTStubEditor(t)
	// 1. Every dstAction in [0, dstActionCount) must have a spec in dstActionTable.
	if len(dstActionTable) != int(dstActionCount) {
		t.Fatalf("dstActionTable has %d entries, want dstActionCount=%d", len(dstActionTable), dstActionCount)
	}
	coveredSlash := make(map[string]bool)
	coveredKB := make(map[string]bool)
	coveredPickers := make(map[pickerKind]bool)
	coveredDialogs := make(map[string]bool)
	coveredSem := make(map[string]bool)

	for a := dstAction(0); a < dstActionCount; a++ {
		spec, ok := dstActionTable[a]
		if !ok || spec.name == "" {
			t.Fatalf("dstAction(%d) missing or unnamed in dstActionTable", a)
		}
		for _, c := range spec.slashCmds {
			coveredSlash[c] = true
		}
		for _, kb := range spec.keybindings {
			coveredKB[kb] = true
		}
		for _, pk := range spec.pickerKinds {
			coveredPickers[pk] = true
		}
		for _, dk := range spec.dialogKinds {
			coveredDialogs[dk] = true
		}
		for _, sk := range spec.semKinds {
			coveredSem[sk] = true
		}
	}

	// 2. Every builtinSlashCommands() entry must be covered.
	var missingSlash []string
	for _, cmd := range builtinSlashCommands() {
		if !coveredSlash[cmd.Name] {
			missingSlash = append(missingSlash, "/"+cmd.Name)
		}
	}
	if len(missingSlash) > 0 {
		t.Fatalf("interactive builtinSlashCommands missing from DST/Fuzz action table: %v", missingSlash)
	}

	// 3. Every kbDispatchedActions entry AND every non-empty kbDefaultSpecs() entry
	//    (excluding OS signal allowlist dstNonInteractiveKeybindings) must be covered.
	var missingKB []string
	for _, id := range kbDispatchedActions {
		if _, nonInteractive := dstNonInteractiveKeybindings[id]; nonInteractive {
			continue
		}
		if !coveredKB[id] {
			missingKB = append(missingKB, id)
		}
	}
	for id, specs := range kbDefaultSpecs() {
		if len(specs) == 0 {
			continue
		}
		if _, nonInteractive := dstNonInteractiveKeybindings[id]; nonInteractive {
			continue
		}
		if !coveredKB[id] {
			missingKB = append(missingKB, id)
		}
	}
	if len(missingKB) > 0 {
		t.Fatalf("interactive defaultKeybindings missing from DST/Fuzz action table: %v", missingKB)
	}

	// 4. Every interactive pickerKind, dialog kind, and semantic overlay kind must be covered.
	for _, pk := range []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerResume, pickerTheme, pickerTree, pickerFork} {
		if !coveredPickers[pk] {
			t.Fatalf("pickerKind %q missing from DST/Fuzz action table", pk)
		}
	}
	for _, dk := range []string{"select", "confirm", "input", "editor"} {
		if !coveredDialogs[dk] {
			t.Fatalf("extension dialog method %q missing from DST/Fuzz action table", dk)
		}
	}
	for _, sk := range []string{"tree", "list", "panel", "log", "table", "diff", "form", "picker", "actions", "metricsBar", "text", "input"} {
		if !coveredSem[sk] {
			t.Fatalf("semantic node kind %q missing from DST/Fuzz action table", sk)
		}
	}

	// 5. Smoke-run every single dstAction in order through the real harness & invariants!
	allSteps := make([]dstStep, 0, int(dstActionCount))
	for a := dstAction(0); a < dstActionCount; a++ {
		allSteps = append(allSteps, dstStep{action: a, p0: byte(a), p1: byte(a * 3), p2: byte(a * 7)})
	}
	payload := append([]byte{100, 30, 0}, encodeDSTSteps(allSteps)...)
	runDSTByteStream(t, 0, false, payload, len(allSteps))
}

// TestDSTRegressionNotifyAndAutocompleteFrameHeight guards Bug #1 found by
// DST: when notifyText is non-empty and inline autocomplete opens, View()
// suppresses notifyText so chromeHeightLocked() must not count it.
func TestDSTRegressionNotifyAndAutocompleteFrameHeight(t *testing.T) {
	app := NewApp(AppConfig{Columns: 100, Rows: 20, AgentDir: t.TempDir()})
	app.Update(tea.WindowSizeMsg{Width: 100, Height: 20})
	app.mu.Lock()
	app.notifyText = "Session named: Demo"
	app.syncViewportHeightLocked()
	app.mu.Unlock()

	app.Update(keyRune('/'))
	lines := strings.Split(app.View().Content, "\n")
	if len(lines) != 20 {
		t.Fatalf("View() height=%d, want 20 when notifyText and autocomplete coexist", len(lines))
	}
}

// TestDSTRegressionTranscriptSearchRepeatCtrlFAndEmptyBackspace guards Bug #2:
// pressing Ctrl+F or Backspace on an empty query while the transcript search
// bar is open must release a.mu instead of deadlocking the next Update/View.
func TestDSTRegressionTranscriptSearchRepeatCtrlFAndEmptyBackspace(t *testing.T) {
	app := NewApp(AppConfig{Columns: 80, Rows: 24, AgentDir: t.TempDir()})
	app.Update(tea.WindowSizeMsg{Width: 80, Height: 24})
	app.Update(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	// Repeat Ctrl+F while already open (previously leaked a.mu).
	app.Update(tea.KeyPressMsg{Code: 'f', Mod: tea.ModCtrl})
	// Backspace on empty query (previously leaked a.mu).
	app.Update(keySpecial(tea.KeyBackspace))
	// Must not deadlock on View() or Esc close.
	_ = app.View()
	app.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	app.mu.Lock()
	active := app.search.active
	app.mu.Unlock()
	if active {
		t.Fatalf("expected Esc to close search bar cleanly")
	}
}
