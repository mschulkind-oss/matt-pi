package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Action IDs matching Pi core's keybindings schema (forks/pi/packages/coding-agent/src/core/keybindings.ts
// and forks/pi/packages/tui/src/keybindings.ts). App.handleEditorKey dispatches the subset listed in
// kbDispatchedActions through the loaded table.
const (
	kbInterrupt           = "app.interrupt"
	kbClear               = "app.clear"
	kbExit                = "app.exit"
	kbSuspend             = "app.suspend"
	kbModelSelect         = "app.model.select"
	kbModelCycleForward   = "app.model.cycleForward"
	kbModelCycleBackward  = "app.model.cycleBackward"
	kbThinkingCycle       = "app.thinking.cycle"
	kbThinkingSave        = "app.thinking.save"
	kbThinkingToggle      = "app.thinking.toggle"
	kbToolsInspect        = "app.tools.inspect"
	kbToolsExpand         = "app.tools.expand"
	kbToolsCollapseAll    = "app.tools.collapseAll"
	kbToolsExpandAll      = "app.tools.expandAll"
	kbMessageCopy         = "app.message.copy"
	kbMessageFollowUp     = "app.message.followUp"
	kbMessageSendNow      = "app.message.sendNow"
	kbToolsBackground     = "app.tools.background"
	kbMessageDequeue      = "app.message.dequeue"
	kbEditorExternal      = "app.editor.external"
	kbClipboardPasteImage = "app.clipboard.pasteImage"
	kbAltSearch           = "tui.altScreen.search"
	kbAltPreviousPrompt   = "tui.altScreen.previousPrompt"
	kbAltNextPrompt       = "tui.altScreen.nextPrompt"
	kbAltPageUp           = "tui.altScreen.pageUp"
	kbAltPageDown         = "tui.altScreen.pageDown"
	kbAltHalfPageUp       = "tui.altScreen.halfPageUp"
	kbAltHalfPageDown     = "tui.altScreen.halfPageDown"
	kbAltLineUp           = "tui.altScreen.lineUp"
	kbAltLineDown         = "tui.altScreen.lineDown"
	kbAltTop              = "tui.altScreen.top"
	kbAltBottom           = "tui.altScreen.bottom"
	kbAltSearchNext       = "tui.altScreen.searchNext"
	kbAltSearchPrevious   = "tui.altScreen.searchPrevious"
	kbAltSearchClose      = "tui.altScreen.searchClose"
	kbSessionNew          = "app.session.new"
	kbSessionTree         = "app.session.tree"
	kbSessionFork         = "app.session.fork"
	kbSessionResume       = "app.session.resume"

	// Editor navigation and editing (Pi Core TUI_KEYBINDINGS)
	kbEditorCursorUp           = "tui.editor.cursorUp"
	kbEditorCursorDown         = "tui.editor.cursorDown"
	kbEditorHistoryPrevious    = "tui.editor.historyPrevious"
	kbEditorHistoryNext        = "tui.editor.historyNext"
	kbEditorCursorLeft         = "tui.editor.cursorLeft"
	kbEditorCursorRight        = "tui.editor.cursorRight"
	kbEditorCursorWordLeft     = "tui.editor.cursorWordLeft"
	kbEditorCursorWordRight    = "tui.editor.cursorWordRight"
	kbEditorCursorLineStart    = "tui.editor.cursorLineStart"
	kbEditorCursorLineEnd      = "tui.editor.cursorLineEnd"
	kbEditorJumpForward        = "tui.editor.jumpForward"
	kbEditorJumpBackward       = "tui.editor.jumpBackward"
	kbEditorPageUp             = "tui.editor.pageUp"
	kbEditorPageDown           = "tui.editor.pageDown"
	kbEditorDeleteCharBackward = "tui.editor.deleteCharBackward"
	kbEditorDeleteCharForward  = "tui.editor.deleteCharForward"
	kbEditorDeleteWordBackward = "tui.editor.deleteWordBackward"
	kbEditorDeleteWordForward  = "tui.editor.deleteWordForward"
	kbEditorDeleteToLineStart  = "tui.editor.deleteToLineStart"
	kbEditorDeleteToLineEnd    = "tui.editor.deleteToLineEnd"
	kbEditorYank               = "tui.editor.yank"
	kbEditorYankPop            = "tui.editor.yankPop"
	kbEditorUndo               = "tui.editor.undo"

	// Generic input actions (Pi Core TUI_KEYBINDINGS)
	kbInputNewLine = "tui.input.newLine"
	kbInputSubmit  = "tui.input.submit"
	kbInputTab     = "tui.input.tab"
	kbInputCopy    = "tui.input.copy"

	// Generic selection actions (Pi Core TUI_KEYBINDINGS)
	kbSelectUp       = "tui.select.up"
	kbSelectDown     = "tui.select.down"
	kbSelectPageUp   = "tui.select.pageUp"
	kbSelectPageDown = "tui.select.pageDown"
	kbSelectConfirm  = "tui.select.confirm"
	kbSelectCancel   = "tui.select.cancel"
)

// kbDispatchedActions are the actions App.handleEditorKey dispatches.
var kbDispatchedActions = []string{
	kbInterrupt, kbClear, kbExit, kbSuspend, kbModelSelect, kbModelCycleForward, kbModelCycleBackward,
	kbThinkingCycle, kbThinkingSave, kbThinkingToggle, kbToolsInspect, kbToolsExpand, kbToolsCollapseAll,
	kbToolsExpandAll, kbToolsBackground, kbMessageCopy, kbMessageFollowUp, kbMessageSendNow, kbMessageDequeue, kbEditorExternal, kbClipboardPasteImage,
	kbSessionNew, kbSessionTree, kbSessionFork, kbSessionResume,
	kbAltSearch, kbAltPreviousPrompt, kbAltNextPrompt, kbAltPageUp, kbAltPageDown,
	kbAltHalfPageUp, kbAltHalfPageDown, kbAltLineUp, kbAltLineDown, kbAltTop, kbAltBottom,
}

// kbDefaultSpecs returns the default key lists: Pi core's non-Windows KEYBINDINGS for app.* and
// tui.altScreen.*, with the six pi-native-tui compatibility overrides from the design doc.
func kbDefaultSpecs() map[string][]string {
	one := func(s string) []string { return []string{s} }
	none := []string{}
	return map[string][]string{
		"app.interrupt":                 one("escape"),
		"app.clear":                     one("ctrl+c"),
		"app.exit":                      one("ctrl+d"),
		"app.suspend":                   one("ctrl+z"),
		"app.thinking.cycle":            one("shift+tab"),
		"app.thinking.save":             one("ctrl+s"),
		"app.thinking.toggle":           one("ctrl+t"),
		"app.model.cycleForward":        one("ctrl+p"),
		"app.model.cycleBackward":       {"ctrl+shift+p", "alt+p"},
		"app.model.select":              one("ctrl+l"),
		"app.tools.expand":              one("ctrl+o"),
		"app.tools.inspect":             {"ctrl+i", "alt+i"},
		"app.tools.collapseAll":         {"ctrl+shift+i", "alt+shift+i"},
		"app.tools.expandAll":           one("ctrl+shift+o"),
		"app.tools.background":          one("ctrl+b"),
		"app.session.toggleNamedFilter": one("ctrl+n"),
		"app.editor.external":           one("ctrl+g"),
		"app.message.copy":              one("ctrl+x"),
		"app.message.followUp":          one("alt+enter"),
		"app.message.dequeue":           one("alt+up"),
		"app.message.sendNow":           one("ctrl+enter"),
		"app.clipboard.pasteImage":      one("ctrl+v"),
		"app.session.new":               none,
		"app.session.tree":              none,
		"app.session.fork":              none,
		"app.session.resume":            none,
		"app.tree.foldOrUp":             {"ctrl+left", "alt+left"},
		"app.tree.unfoldOrDown":         {"ctrl+right", "alt+right"},
		"app.tree.editLabel":            one("shift+l"),
		"app.tree.toggleLabelTimestamp": one("shift+t"),
		"app.session.togglePath":        one("ctrl+p"),
		"app.session.toggleSort":        one("ctrl+s"),
		"app.session.rename":            one("ctrl+r"),
		"app.session.delete":            one("ctrl+d"),
		"app.session.deleteNoninvasive": one("ctrl+backspace"),
		"app.models.save":               one("ctrl+s"),
		"app.models.enableAll":          one("ctrl+a"),
		"app.models.clearAll":           one("ctrl+x"),
		"app.models.toggleProvider":     one("ctrl+p"),
		"app.models.reorderUp":          one("alt+up"),
		"app.models.reorderDown":        one("alt+down"),
		"app.tree.filter.default":       one("ctrl+d"),
		"app.tree.filter.noTools":       one("ctrl+t"),
		"app.tree.filter.userOnly":      one("ctrl+u"),
		"app.tree.filter.labeledOnly":   one("ctrl+l"),
		"app.tree.filter.all":           one("ctrl+a"),
		"app.tree.filter.cycleForward":  one("ctrl+o"),
		"app.tree.filter.cycleBackward": one("shift+ctrl+o"),
		"tui.altScreen.pageUp":          one("pgup"),
		"tui.altScreen.pageDown":        one("pgdown"),
		"tui.altScreen.halfPageUp":      none,
		"tui.altScreen.halfPageDown":    none,
		"tui.altScreen.lineUp":          none,
		"tui.altScreen.lineDown":        none,
		"tui.altScreen.previousPrompt":  {"alt+pgup", "ctrl+shift+up", "ctrl+up"},
		"tui.altScreen.nextPrompt":      {"alt+pgdown", "ctrl+shift+down", "ctrl+down"},
		"tui.altScreen.search":          {"ctrl+f", "ctrl+shift+f"},
		"tui.altScreen.searchNext":      {"enter", "ctrl+g"},
		"tui.altScreen.searchPrevious":  {"shift+enter", "ctrl+shift+g"},
		"tui.altScreen.searchClose":     one("escape"),
		"tui.altScreen.top":             one("ctrl+home"),
		"tui.altScreen.bottom":          one("ctrl+end"),
		kbEditorCursorUp:                one("up"),
		kbEditorCursorDown:              one("down"),
		kbEditorHistoryPrevious:         none,
		kbEditorHistoryNext:             none,
		kbEditorCursorLeft:              {"left", "ctrl+b"},
		kbEditorCursorRight:             {"right", "ctrl+f"},
		kbEditorCursorWordLeft:          {"alt+left", "ctrl+left", "alt+b"},
		kbEditorCursorWordRight:         {"alt+right", "ctrl+right", "alt+f"},
		kbEditorCursorLineStart:         {"home", "ctrl+a"},
		kbEditorCursorLineEnd:           {"end", "ctrl+e"},
		kbEditorJumpForward:             one("ctrl+]"),
		kbEditorJumpBackward:            one("ctrl+alt+]"),
		kbEditorPageUp:                  {"pgup", "ctrl+pgup"},
		kbEditorPageDown:                {"pgdown", "ctrl+pgdown"},
		kbEditorDeleteCharBackward:      {"backspace", "shift+backspace", "ctrl+h"},
		kbEditorDeleteCharForward:       {"delete", "shift+delete", "ctrl+d"},
		kbEditorDeleteWordBackward:      {"ctrl+w", "alt+backspace", "ctrl+backspace"},
		kbEditorDeleteWordForward:       {"alt+d", "alt+delete", "ctrl+delete"},
		kbEditorDeleteToLineStart:       one("ctrl+u"),
		kbEditorDeleteToLineEnd:         one("ctrl+k"),
		kbEditorYank:                    one("ctrl+y"),
		kbEditorYankPop:                 one("alt+y"),
		kbEditorUndo:                    {"ctrl+-", "ctrl+_"},
		kbInputNewLine:                  {"shift+enter", "ctrl+j"},
		kbInputSubmit:                   one("enter"),
		kbInputTab:                      one("tab"),
		kbInputCopy:                     one("ctrl+c"),
		kbSelectUp:                      one("up"),
		kbSelectDown:                    one("down"),
		kbSelectPageUp:                  one("pgup"),
		kbSelectPageDown:                one("pgdown"),
		kbSelectConfirm:                 one("enter"),
		kbSelectCancel:                  {"escape", "ctrl+c"},
	}
}

// kbKnownKeyNames are the named (non-character) keys accepted in key specs.
var kbKnownKeyNames = map[string]bool{
	"enter": true, "tab": true, "esc": true, "backspace": true, "space": true,
	"up": true, "down": true, "left": true, "right": true, "home": true, "end": true,
	"pgup": true, "pgdown": true, "delete": true, "insert": true,
}

// kbKeyAliases maps Pi/DOM-style names onto the Bubble Tea v2 KeyPressMsg.String() names.
var kbKeyAliases = map[string]string{
	"escape": "esc", "return": "enter", "pageup": "pgup", "pagedown": "pgdown", "del": "delete",
}

// normalizeKeySpec converts a user key spec such as "shift+ctrl+p", "Escape", or "pageUp" into the
// canonical form produced by tea.KeyPressMsg.String(): lowercase, modifiers in ctrl+alt+shift order.
func normalizeKeySpec(spec string) (string, bool) {
	s := strings.ToLower(strings.TrimSpace(spec))
	if s == "" {
		return "", false
	}
	parts := strings.Split(s, "+")
	key := parts[len(parts)-1]
	if key == "" {
		return "", false // a bare "+" key cannot be expressed
	}
	mods := map[string]bool{}
	for _, m := range parts[:len(parts)-1] {
		switch m {
		case "ctrl", "control":
			mods["ctrl"] = true
		case "alt", "meta", "option":
			mods["alt"] = true
		case "shift":
			mods["shift"] = true
		default:
			return "", false
		}
	}
	if alias, ok := kbKeyAliases[key]; ok {
		key = alias
	}
	if !kbKnownKeyNames[key] && !isKbFunctionKey(key) && len([]rune(key)) != 1 {
		return "", false
	}
	var b strings.Builder
	if mods["ctrl"] {
		b.WriteString("ctrl+")
	}
	if mods["alt"] {
		b.WriteString("alt+")
	}
	if mods["shift"] {
		b.WriteString("shift+")
	}
	b.WriteString(key)
	return b.String(), true
}

func isKbFunctionKey(k string) bool {
	if len(k) < 2 || k[0] != 'f' {
		return false
	}
	n := 0
	for _, r := range k[1:] {
		if r < '0' || r > '9' {
			return false
		}
		n = n*10 + int(r-'0')
	}
	return n >= 1 && n <= 12
}

// keybindingTable holds the resolved key list for each action ID.
type keybindingTable struct {
	keys map[string][]string
	// spelled holds each action's keys as the user wrote them, lowercased, for
	// hint text: Core prints its binding's spelling, which normalizeKeySpec reorders.
	spelled  map[string][]string
	warnings []string
}

var kbFallbackTable = defaultKeybindingTable()

func defaultKeybindingTable() *keybindingTable {
	t := &keybindingTable{keys: map[string][]string{}, spelled: map[string][]string{}}
	for action, specs := range kbDefaultSpecs() {
		t.set(action, specs)
	}
	return t
}

// loadKeybindingTable reads <agentDir>/keybindings.json. A missing file yields the defaults silently.
// A malformed file, unknown action, or invalid entry is recorded as a warning and that part falls back
// to the default; startup never fails.
func loadKeybindingTable(agentDir string) *keybindingTable {
	t := defaultKeybindingTable()
	if agentDir == "" {
		return t
	}
	raw, err := os.ReadFile(filepath.Join(agentDir, "keybindings.json"))
	if err != nil {
		if !os.IsNotExist(err) {
			t.warn("keybindings.json unreadable, using defaults: %v", err)
		}
		return t
	}
	raw = bytes.TrimPrefix(raw, []byte("\uFEFF"))
	var overrides map[string]json.RawMessage
	if err := json.Unmarshal(raw, &overrides); err != nil {
		t.warn("keybindings.json malformed, using defaults: %v", err)
		return t
	}
	defs := kbDefaultSpecs()
	ids := make([]string, 0, len(overrides))
	for id := range overrides {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if id == "$schema" {
			continue
		}
		_, core := coreKeyDefaults[id]
		if _, known := defs[id]; !known && !core {
			t.warn("keybindings.json: unknown action %q ignored", id)
			continue
		}
		specs, ok := parseKbSpecs(overrides[id])
		if !ok {
			t.warn("keybindings.json: %q must be a string or array of strings; using default", id)
			continue
		}
		if bad, ok := firstInvalidSpec(specs); !ok {
			t.warn("keybindings.json: invalid key %q for %q; using default", bad, id)
		} else {
			t.set(id, specs)
		}
	}
	return t
}

// firstInvalidSpec returns the first spec that normalizeKeySpec rejects, if any.
func firstInvalidSpec(specs []string) (string, bool) {
	for _, s := range specs {
		if _, ok := normalizeKeySpec(s); !ok {
			return s, false
		}
	}
	return "", true
}

// set stores the valid specs of action, normalized for matching and as written for hint text.
func (t *keybindingTable) set(action string, specs []string) {
	keys := make([]string, 0, len(specs))
	written := make([]string, 0, len(specs))
	for _, s := range specs {
		if n, ok := normalizeKeySpec(s); ok {
			keys = append(keys, n)
			written = append(written, strings.ToLower(strings.TrimSpace(s)))
		}
	}
	t.keys[action] = keys
	t.spelled[action] = written
}

func parseKbSpecs(raw json.RawMessage) ([]string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if bytes.Equal(trimmed, []byte("null")) {
		return nil, false
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return []string{s}, true
	}
	var list []string
	if err := json.Unmarshal(trimmed, &list); err == nil {
		return list, true
	}
	return nil, false
}

func (t *keybindingTable) warn(format string, args ...any) {
	t.warnings = append(t.warnings, fmt.Sprintf(format, args...))
}

func (t *keybindingTable) specsFor(action string) []string {
	if t == nil {
		t = kbFallbackTable
	}
	return t.keys[action]
}

// hit reports whether the key (a tea.KeyPressMsg.String() value) is bound to action.
func (t *keybindingTable) hit(key, action string) bool {
	for _, k := range t.specsFor(action) {
		if k == key {
			return true
		}
	}
	return false
}

// label renders an action's keys for display, e.g. "Ctrl+I / Alt+I". Unbound actions read "(unbound)".
func (t *keybindingTable) label(action string) string {
	specs := t.specsFor(action)
	if len(specs) == 0 {
		return "(unbound)"
	}
	labels := make([]string, 0, len(specs))
	for _, s := range specs {
		labels = append(labels, kbDisplayKey(s))
	}
	return strings.Join(labels, " / ")
}

// shortcutHint renders an action's keys as Pi Core's keyDisplayText does
// ("Ctrl+End", "Ctrl+End/Alt+End"), returning "" when the action is unbound.
func (t *keybindingTable) shortcutHint(action string) string {
	specs := t.specsFor(action)
	if len(specs) == 0 {
		return ""
	}
	labels := make([]string, 0, len(specs))
	for _, s := range specs {
		labels = append(labels, kbDisplayKey(s))
	}
	return strings.Join(labels, "/")
}

var kbDisplayNames = map[string]string{
	"ctrl": "Ctrl", "alt": "Alt", "shift": "Shift",
	"esc": "Esc", "enter": "Enter", "tab": "Tab", "backspace": "Backspace", "space": "Space",
	"up": "↑", "down": "↓", "left": "←", "right": "→", "home": "Home", "end": "End",
	"pgup": "PgUp", "pgdown": "PgDn", "delete": "Delete", "insert": "Insert",
}

func kbDisplayKey(spec string) string {
	parts := strings.Split(spec, "+")
	for i, p := range parts {
		if d, ok := kbDisplayNames[p]; ok {
			parts[i] = d
		} else if isKbFunctionKey(p) {
			parts[i] = strings.ToUpper(p)
		} else {
			parts[i] = strings.ToUpper(p)
		}
	}
	return strings.Join(parts, "+")
}
