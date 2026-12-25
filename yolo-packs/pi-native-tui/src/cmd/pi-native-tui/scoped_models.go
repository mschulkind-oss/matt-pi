package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// enabledModelsKey is the settings.json key holding the model scope used by
// Ctrl+P / Ctrl+Shift+P cycling and the /scoped-models picker. Entries are
// "provider/modelId". An empty or absent list means every model is enabled.
const enabledModelsKey = "enabledModels"

// enabledModelKey returns the settings.json identity of a model.
func enabledModelKey(m rpc.ModelInfo) string {
	return m.Provider + "/" + m.ID
}

// readEnabledModels returns the enabledModels entries from <agentDir>/settings.json.
// A missing, invalid or non-array value reads as empty (unscoped).
func readEnabledModels(agentDir string) []string {
	if agentDir == "" {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	var list []string
	if err := json.Unmarshal(m[enabledModelsKey], &list); err != nil {
		return nil
	}
	out := make([]string, 0, len(list))
	for _, s := range list {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// writeEnabledModels persists the enabledModels list, keeping every other key.
// An empty list is written as [] so that every model is enabled again.
func writeEnabledModels(agentDir string, ids []string) error {
	if ids == nil {
		ids = []string{}
	}
	return writeSettingValue(agentDir, enabledModelsKey, ids)
}

// isScopeEnabled reports whether key is in the scope; an empty scope enables all.
func isScopeEnabled(enabled []string, key string) bool {
	if len(enabled) == 0 {
		return true
	}
	for _, e := range enabled {
		if e == key {
			return true
		}
	}
	return false
}

// scopedModels returns the models in enabled, keeping their order. An empty
// scope returns models unchanged.
func scopedModels(models []rpc.ModelInfo, enabled []string) []rpc.ModelInfo {
	if len(enabled) == 0 {
		return models
	}
	out := make([]rpc.ModelInfo, 0, len(models))
	for _, m := range models {
		if isScopeEnabled(enabled, enabledModelKey(m)) {
			out = append(out, m)
		}
	}
	return out
}

// stepModel returns the model delta steps from cur in models, wrapping around.
// When cur is not in models, forward (delta > 0) yields the first model and
// backward yields the last. It reports false when fewer than two models exist.
func stepModel(models []rpc.ModelInfo, cur *rpc.ModelInfo, delta int) (rpc.ModelInfo, bool) {
	n := len(models)
	if n < 2 {
		return rpc.ModelInfo{}, false
	}
	idx := -1
	if cur != nil {
		for i, m := range models {
			if m.Provider == cur.Provider && m.ID == cur.ID {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		if delta > 0 {
			return models[0], true
		}
		return models[n-1], true
	}
	return models[((idx+delta)%n+n)%n], true
}

// buildScopedModelPickerItems lists every model with its enabled state. The
// rows carry the model so the picker can rebuild itself after a toggle.
func buildScopedModelPickerItems(models []rpc.ModelInfo, enabled []string) []pickerItem {
	items := make([]pickerItem, 0, len(models))
	for i := range models {
		m := models[i]
		key := enabledModelKey(m)
		mark := "[ ] "
		if isScopeEnabled(enabled, key) {
			mark = "[x] "
		}
		var descParts []string
		if m.Name != "" && m.Name != m.ID {
			descParts = append(descParts, m.Name)
		}
		if m.ContextWindow > 0 {
			descParts = append(descParts, fmt.Sprintf("%dk ctx", m.ContextWindow/1000))
		}
		modelCopy := m
		items = append(items, pickerItem{
			id:        key,
			title:     mark + key,
			desc:      strings.Join(descParts, " · "),
			filterVal: m.Provider + " " + m.ID + " " + m.Name,
			model:     &modelCopy,
		})
	}
	return items
}

// toggleScopedModelOrder returns the enabled keys after toggling id, ordered as
// models. The bool is false when the toggle would leave no model enabled.
func toggleScopedModelOrder(models []rpc.ModelInfo, enabled []string, id string) ([]string, bool) {
	var ordered []string
	for _, m := range models {
		key := enabledModelKey(m)
		on := isScopeEnabled(enabled, key)
		if key == id {
			on = !on
		}
		if on {
			ordered = append(ordered, key)
		}
	}
	return ordered, len(ordered) > 0
}
