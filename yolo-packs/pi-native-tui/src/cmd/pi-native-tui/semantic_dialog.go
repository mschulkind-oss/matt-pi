package main

import (
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// semanticFieldRef is a form/input field flattened out of a semantic node.
type semanticFieldRef struct {
	ID        string
	Label     string
	InputType string
	Value     string
	Required  bool
	Options   []rpc.SemanticOption
}

// semanticFieldsLocked lists the form/input fields of node in display order,
// walking nested panels.
func semanticFieldsLocked(node *rpc.SemanticNode) []semanticFieldRef {
	var out []semanticFieldRef
	var walk func(n *rpc.SemanticNode)
	walk = func(n *rpc.SemanticNode) {
		switch n.Kind {
		case "input":
			out = append(out, semanticFieldRef{ID: n.ID, Label: n.Label, InputType: n.InputType, Value: n.Value, Required: n.Required, Options: n.Options})
		case "form":
			for _, f := range n.Fields {
				out = append(out, semanticFieldRef{ID: f.ID, Label: f.Label, InputType: f.InputType, Value: f.Value, Required: f.Required, Options: f.Options})
			}
		case "panel":
			for i := range n.Children {
				walk(&n.Children[i])
			}
		}
	}
	if node != nil {
		walk(node)
	}
	return out
}

// semanticLogLocked returns the first log node of node, walking nested panels.
func semanticLogLocked(node *rpc.SemanticNode) *rpc.SemanticNode {
	if node == nil {
		return nil
	}
	if node.Kind == "log" {
		return node
	}
	if node.Kind == "panel" {
		for i := range node.Children {
			if l := semanticLogLocked(&node.Children[i]); l != nil {
				return l
			}
		}
	}
	return nil
}

// fieldValueLocked returns the current (possibly edited) value of a field.
func fieldValueLocked(entry *semanticSurfaceEntry, f semanticFieldRef) string {
	if v, ok := entry.InputValues[f.ID]; ok {
		return v
	}
	return f.Value
}

// missingRequiredLocked returns the first required field that is still empty.
func missingRequiredLocked(entry *semanticSurfaceEntry, fields []semanticFieldRef) string {
	for _, f := range fields {
		if f.Required && fieldValueLocked(entry, f) == "" {
			return f.ID
		}
	}
	return ""
}

// formValuesLocked returns every field's current value keyed by field ID.
func formValuesLocked(entry *semanticSurfaceEntry, fields []semanticFieldRef) map[string]string {
	out := make(map[string]string, len(fields))
	for _, f := range fields {
		out[f.ID] = fieldValueLocked(entry, f)
	}
	return out
}

// settleDialogLocked resolves a one-shot dialog or dispatches a stayOpen
// action. Caller holds a.mu. It reports whether the dialog settled.
func (a *App) settleDialogLocked(entry *semanticSurfaceEntry, dlg rpc.SemanticDialogFrame, actionID, targetID string) bool {
	stayOpen := dlg.Options != nil && dlg.Options.StayOpen
	fields := semanticFieldsLocked(entry.Node)
	switch {
	case actionID == "cancel" || actionID == "close":
		a.sendSemanticDialogResult(dlg, true, nil)
		return true
	case stayOpen:
		if len(fields) > 0 && (actionID == "submit" || actionID == "") {
			if id := missingRequiredLocked(entry, fields); id != "" {
				entry.FocusedInputID = id
				return false
			}
		}
		var payload any
		if len(fields) > 0 && actionID != "cancel" && actionID != "close" && actionID != "dismiss" {
			payload = formValuesLocked(entry, fields)
		}
		a.EmitSemanticAction(entry.SurfaceKey, actionID, targetID, payload)
		return false
	case actionID == "submit" || (actionID == "" && len(fields) > 0):
		if id := missingRequiredLocked(entry, fields); id != "" {
			entry.FocusedInputID = id
			return false
		}
		a.sendSemanticDialogResult(dlg, false, formValuesLocked(entry, fields))
		return true
	case entry.Node.Kind == "picker" || actionID == "select":
		a.sendSemanticDialogResult(dlg, false, targetID)
		return true
	default:
		a.sendSemanticDialogResult(dlg, false, map[string]string{"actionId": actionID, "targetId": targetID})
		return true
	}
}

// scrollLogLocked moves a log node's manual offset by delta pages or lines.
func scrollLogLocked(entry *semanticSurfaceEntry, log *rpc.SemanticNode, delta int) {
	maxH := log.MaxHeight
	if maxH <= 0 {
		maxH = len(log.Lines)
	}
	maxStart := maxInt(0, len(log.Lines)-maxH)
	start := maxStart
	if log.FollowEnd != nil && !*log.FollowEnd {
		start = 0
	}
	cur := start
	if entry.LogOffset != nil {
		cur = *entry.LogOffset
	}
	cur = minInt(maxInt(cur, 0), maxStart) + delta
	cur = minInt(maxInt(cur, 0), maxStart)
	entry.LogOffset = &cur
}

func reconcileSemanticSelectionLocked(entry *semanticSurfaceEntry) []string {
	ids := collectSelectableIDs(entry.Node, entry.Filter)
	if len(ids) == 0 {
		entry.SelectedID = ""
		return ids
	}
	if entry.SelectedID == "" || indexOfString(ids, entry.SelectedID) < 0 {
		entry.SelectedID = ids[0]
	}
	return ids
}

// handleSemanticOverlayKey routes a key to the active semantic overlay.
func (a *App) handleSemanticOverlayKey(msg tea.KeyPressMsg) {
	a.mu.Lock()
	entry := a.activeSemanticOverlayLocked()
	if entry == nil || entry.Node == nil {
		a.mu.Unlock()
		return
	}
	keyStr := msg.String()
	surfaceKey := entry.SurfaceKey
	dlg, isDialog := a.semanticDialogs[surfaceKey]

	if keyStr == "esc" {
		selectedID := entry.SelectedID
		a.mu.Unlock()
		if isDialog {
			a.sendSemanticDialogResult(dlg, true, nil)
		} else {
			a.EmitSemanticAction(surfaceKey, "dismiss", selectedID, nil)
		}
		return
	}

	fields := semanticFieldsLocked(entry.Node)
	if len(fields) > 0 {
		if handled := a.handleSemanticInputKeyLocked(entry, fields, msg); handled {
			a.mu.Unlock()
			return
		}
	}

	if entry.Node.Kind == "picker" {
		if keyStr == "backspace" {
			if len(entry.Filter) > 0 {
				runes := []rune(entry.Filter)
				entry.Filter = string(runes[:len(runes)-1])
				reconcileSemanticSelectionLocked(entry)
			}
			a.mu.Unlock()
			return
		}
		if t := msg.Key().Text; t != "" && (msg.Key().Mod&^(tea.ModShift|tea.ModCapsLock)) == 0 {
			entry.Filter += t
			reconcileSemanticSelectionLocked(entry)
			a.mu.Unlock()
			return
		}
	}

	if act := findSemanticShortcut(entry.Node, keyStr); act != nil {
		targetID := entry.SelectedID
		if isDialog {
			a.settleDialogLocked(entry, dlg, act.ID, targetID)
			a.mu.Unlock()
			return
		}
		var payload any
		if len(fields) > 0 && act.ID != "cancel" && act.ID != "close" && act.ID != "dismiss" {
			if act.ID == "submit" {
				if id := missingRequiredLocked(entry, fields); id != "" {
					entry.FocusedInputID = id
					a.mu.Unlock()
					return
				}
			}
			payload = formValuesLocked(entry, fields)
		}
		a.mu.Unlock()
		a.EmitSemanticAction(surfaceKey, act.ID, targetID, payload)
		return
	}

	ids := collectSelectableIDs(entry.Node, entry.Filter)
	log := semanticLogLocked(entry.Node)

	switch keyStr {
	case "pgup", "pgdown":
		if log != nil {
			maxH := maxInt(1, log.MaxHeight)
			delta := maxH
			if keyStr == "pgup" {
				delta = -maxH
			}
			scrollLogLocked(entry, log, delta)
		}
		a.mu.Unlock()
		return
	case "up", "k":
		if keyStr == "k" && entry.Node.Kind == "picker" {
			if t := msg.Key().Text; t != "" {
				entry.Filter += t
			}
			a.mu.Unlock()
			return
		}
		if log != nil && len(ids) == 0 {
			scrollLogLocked(entry, log, -1)
		} else if len(ids) > 0 {
			idx := indexOfString(ids, entry.SelectedID)
			if idx <= 0 {
				entry.SelectedID = ids[len(ids)-1]
			} else {
				entry.SelectedID = ids[idx-1]
			}
		}
		a.mu.Unlock()
		return
	case "down", "j":
		if keyStr == "j" && entry.Node.Kind == "picker" {
			if t := msg.Key().Text; t != "" {
				entry.Filter += t
			}
			a.mu.Unlock()
			return
		}
		if log != nil && len(ids) == 0 {
			scrollLogLocked(entry, log, 1)
		} else if len(ids) > 0 {
			idx := indexOfString(ids, entry.SelectedID)
			if idx < 0 || idx+1 >= len(ids) {
				entry.SelectedID = ids[0]
			} else {
				entry.SelectedID = ids[idx+1]
			}
		}
		a.mu.Unlock()
		return
	case "enter":
		if len(fields) > 0 {
			if isDialog {
				a.settleDialogLocked(entry, dlg, "submit", entry.FocusedInputID)
				a.mu.Unlock()
				return
			}
			if id := missingRequiredLocked(entry, fields); id != "" {
				entry.FocusedInputID = id
				a.mu.Unlock()
				return
			}
			payload := formValuesLocked(entry, fields)
			focusedID := entry.FocusedInputID
			a.mu.Unlock()
			a.EmitSemanticAction(surfaceKey, "submit", focusedID, payload)
			return
		}
		if len(ids) == 0 {
			a.mu.Unlock()
			return
		}
		targetID := entry.SelectedID
		if targetID == "" || indexOfString(ids, targetID) < 0 {
			targetID = ids[0]
		}
		if isDialog {
			a.settleDialogLocked(entry, dlg, "select", targetID)
		} else {
			a.EmitSemanticAction(surfaceKey, "select", targetID, nil)
		}
		a.mu.Unlock()
		return
	case "backspace":
		if entry.Node.Kind == "picker" && len(entry.Filter) > 0 {
			runes := []rune(entry.Filter)
			entry.Filter = string(runes[:len(runes)-1])
		}
		a.mu.Unlock()
		return
	default:
		if entry.Node.Kind == "picker" {
			if t := msg.Key().Text; t != "" {
				entry.Filter += t
			}
		}
		a.mu.Unlock()
		return
	}
}

// handleSemanticInputKeyLocked edits form/input fields: Tab/Shift-Tab move
// focus, printable text and backspace edit the focused value (starting from
// its displayed value), and Left/Right cycle select options. It reports
// whether the key was consumed.
func (a *App) handleSemanticInputKeyLocked(entry *semanticSurfaceEntry, fields []semanticFieldRef, msg tea.KeyPressMsg) bool {
	keyStr := msg.String()
	ids := make([]string, len(fields))
	idx := -1
	for i, f := range fields {
		ids[i] = f.ID
		if f.ID == entry.FocusedInputID {
			idx = i
		}
	}
	if keyStr == "tab" || keyStr == "shift+tab" {
		switch {
		case idx < 0:
			idx = 0
		case keyStr == "tab":
			idx = (idx + 1) % len(ids)
		default:
			idx = (idx - 1 + len(ids)) % len(ids)
		}
		entry.FocusedInputID = ids[idx]
		return true
	}
	if idx < 0 {
		idx = 0
		entry.FocusedInputID = ids[0]
	}
	f := fields[idx]
	if entry.InputValues == nil {
		entry.InputValues = make(map[string]string)
	}
	if f.InputType == "select" {
		if keyStr != "left" && keyStr != "right" || len(f.Options) == 0 {
			return false
		}
		cur := indexOfOption(f.Options, fieldValueLocked(entry, f))
		if keyStr == "right" {
			cur = (cur + 1) % len(f.Options)
		} else {
			cur = (cur - 1 + len(f.Options)) % len(f.Options)
		}
		entry.InputValues[f.ID] = f.Options[cur].ID
		return true
	}
	if keyStr == "backspace" {
		runes := []rune(fieldValueLocked(entry, f))
		if len(runes) > 0 {
			entry.InputValues[f.ID] = string(runes[:len(runes)-1])
		}
		return true
	}
	if t := msg.Key().Text; t != "" && (msg.Key().Mod&^(tea.ModShift|tea.ModCapsLock)) == 0 {
		entry.InputValues[f.ID] = fieldValueLocked(entry, f) + t
		return true
	}
	return false
}

func indexOfOption(opts []rpc.SemanticOption, id string) int {
	for i, o := range opts {
		if o.ID == id {
			return i
		}
	}
	return 0
}

// fuzzyMatchSubsequence reports whether every rune of query appears in order
// in haystack, ignoring case (mirrors the classic Pi picker filter).
func fuzzyMatchSubsequence(query, haystack string) bool {
	needle := []rune(strings.ToLower(query))
	i := 0
	for _, ch := range strings.ToLower(haystack) {
		if i < len(needle) && ch == needle[i] {
			i++
		}
	}
	return i == len(needle)
}
