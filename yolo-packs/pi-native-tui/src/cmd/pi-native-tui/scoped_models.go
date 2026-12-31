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

// stripThinkingSuffix removes an optional ":thinkingLevel" suffix from an
// enabledModels pattern.
func stripThinkingSuffix(pat string) string {
	idx := strings.LastIndex(pat, ":")
	if idx < 0 {
		return pat
	}
	switch pat[idx+1:] {
	case "off", "minimal", "low", "medium", "high", "xhigh":
		return pat[:idx]
	default:
		return pat
	}
}

// matchScopeGlob matches '*' (any sequence) and '?' (any single rune) in s.
func matchScopeGlob(pattern, s string) bool {
	p := []rune(pattern)
	t := []rune(s)
	pi, ti := 0, 0
	star, match := -1, 0
	for ti < len(t) {
		switch {
		case pi < len(p) && (p[pi] == '?' || p[pi] == t[ti]):
			pi++
			ti++
		case pi < len(p) && p[pi] == '*':
			star = pi
			match = ti
			pi++
		case star >= 0:
			pi = star + 1
			match++
			ti = match
		default:
			return false
		}
	}
	for pi < len(p) && p[pi] == '*' {
		pi++
	}
	return pi == len(p)
}

func matchScopePattern(pat string, m rpc.ModelInfo) bool {
	p := stripThinkingSuffix(strings.TrimSpace(pat))
	if p == "" {
		return false
	}
	if strings.Contains(p, "/") {
		return matchScopeGlob(p, enabledModelKey(m))
	}
	return matchScopeGlob(p, m.ID)
}

// isScopeEnabled reports whether key ("provider/modelId") matches the scope;
// an empty scope enables all.
func isScopeEnabled(enabled []string, key string) bool {
	if len(enabled) == 0 {
		return true
	}
	provider, id, hasSlash := strings.Cut(key, "/")
	var m rpc.ModelInfo
	if hasSlash {
		m = rpc.ModelInfo{Provider: provider, ID: id}
	} else {
		m = rpc.ModelInfo{ID: key}
	}
	for _, e := range enabled {
		if matchScopePattern(e, m) {
			return true
		}
	}
	return false
}

// scopedModels returns the models matching enabled in enabled's pattern order,
// deduplicated. An empty scope returns models unchanged.
func scopedModels(models []rpc.ModelInfo, enabled []string) []rpc.ModelInfo {
	if len(enabled) == 0 {
		return models
	}
	out := make([]rpc.ModelInfo, 0, len(models))
	seen := make(map[string]bool, len(models))
	for _, pat := range enabled {
		for _, m := range models {
			key := enabledModelKey(m)
			if seen[key] {
				continue
			}
			if matchScopePattern(pat, m) {
				seen[key] = true
				out = append(out, m)
			}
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
	explicit := len(enabled) > 0
	if explicit {
		enabled, explicit = resolveScopedEnabledIDs(models, enabled)
	}
	return buildScopedModelPickerItemsWithState(models, enabled, explicit)
}

// resolveScopedEnabledIDs expands any glob / bare-ID / :thinking patterns in
// enabled against models into concrete "provider/id" keys, collapsing back to
// unscoped (nil, false) when every available model is covered.
func resolveScopedEnabledIDs(models []rpc.ModelInfo, patterns []string) ([]string, bool) {
	if len(patterns) == 0 {
		return nil, false
	}
	matched := scopedModels(models, patterns)
	ids := make([]string, 0, len(matched))
	for _, m := range matched {
		ids = append(ids, enabledModelKey(m))
	}
	return normalizeScopedEnabled(ids, models)
}

// normalizeScopedEnabled collapses an explicit enabled list back to unscoped
// (nil, false) when it covers every available model in models, matching Pi
// Core's normalizeEnabled in scoped-models-selector.ts.
func normalizeScopedEnabled(ids []string, models []rpc.ModelInfo) ([]string, bool) {
	if len(models) == 0 {
		return nil, false
	}
	allSet := make(map[string]bool, len(models))
	for _, m := range models {
		allSet[enabledModelKey(m)] = true
	}
	if len(ids) == len(models) {
		allPresent := true
		for _, id := range ids {
			if !allSet[id] {
				allPresent = false
				break
			}
		}
		if allPresent {
			return nil, false
		}
	}
	out := make([]string, len(ids))
	copy(out, ids)
	return out, true
}

func scopedIsEnabled(enabled []string, explicit bool, id string) bool {
	if !explicit {
		return true
	}
	for _, e := range enabled {
		if e == id {
			return true
		}
	}
	return false
}

// scopedAllIDs returns the "provider/id" keys for models in catalog order.
func scopedAllIDs(models []rpc.ModelInfo) []string {
	ids := make([]string, len(models))
	for i, m := range models {
		ids[i] = enabledModelKey(m)
	}
	return ids
}

// buildScopedModelPickerItemsWithState lists models ordered enabled-first (in
// explicit order) followed by disabled models, matching Pi Core's getSortedIds.
func buildScopedModelPickerItemsWithState(models []rpc.ModelInfo, enabled []string, explicit bool) []pickerItem {
	byID := make(map[string]rpc.ModelInfo, len(models))
	for _, m := range models {
		byID[enabledModelKey(m)] = m
	}
	var orderedIDs []string
	if !explicit {
		orderedIDs = scopedAllIDs(models)
	} else {
		enabledSet := make(map[string]bool, len(enabled))
		for _, id := range enabled {
			if _, ok := byID[id]; ok && !enabledSet[id] {
				enabledSet[id] = true
				orderedIDs = append(orderedIDs, id)
			}
		}
		for _, m := range models {
			key := enabledModelKey(m)
			if !enabledSet[key] {
				orderedIDs = append(orderedIDs, key)
			}
		}
	}
	items := make([]pickerItem, 0, len(orderedIDs))
	for _, key := range orderedIDs {
		m := byID[key]
		mark := "[ ] "
		if scopedIsEnabled(enabled, explicit, key) {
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

// scopedToggle flips id in the explicit/unscoped enabled set.
func scopedToggle(models []rpc.ModelInfo, enabled []string, explicit bool, id string) ([]string, bool) {
	if !explicit {
		var out []string
		for _, m := range models {
			if k := enabledModelKey(m); k != id {
				out = append(out, k)
			}
		}
		return out, true
	}
	for i, e := range enabled {
		if e == id {
			out := make([]string, 0, len(enabled)-1)
			out = append(out, enabled[:i]...)
			out = append(out, enabled[i+1:]...)
			return out, true
		}
	}
	next := make([]string, 0, len(enabled)+1)
	next = append(next, enabled...)
	next = append(next, id)
	return normalizeScopedEnabled(next, models)
}

// scopedEnableAll enables targetIDs (or all models if targetIDs is nil).
func scopedEnableAll(models []rpc.ModelInfo, enabled []string, explicit bool, targetIDs []string) ([]string, bool) {
	if !explicit {
		return nil, false
	}
	targets := targetIDs
	if targets == nil {
		targets = scopedAllIDs(models)
	}
	seen := make(map[string]bool, len(enabled))
	out := make([]string, 0, len(enabled)+len(targets))
	for _, id := range enabled {
		seen[id] = true
		out = append(out, id)
	}
	for _, id := range targets {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return normalizeScopedEnabled(out, models)
}

// scopedClearAll disables targetIDs (or all models if targetIDs is nil).
func scopedClearAll(models []rpc.ModelInfo, enabled []string, explicit bool, targetIDs []string) ([]string, bool) {
	if !explicit {
		if targetIDs == nil {
			return []string{}, true
		}
		drop := make(map[string]bool, len(targetIDs))
		for _, id := range targetIDs {
			drop[id] = true
		}
		var out []string
		for _, m := range models {
			if k := enabledModelKey(m); !drop[k] {
				out = append(out, k)
			}
		}
		return out, true
	}
	if targetIDs == nil {
		return []string{}, true
	}
	drop := make(map[string]bool, len(targetIDs))
	for _, id := range targetIDs {
		drop[id] = true
	}
	out := make([]string, 0, len(enabled))
	for _, id := range enabled {
		if !drop[id] {
			out = append(out, id)
		}
	}
	return out, true
}

// scopedToggleProvider enables or disables all models belonging to provider.
func scopedToggleProvider(models []rpc.ModelInfo, enabled []string, explicit bool, provider string) ([]string, bool) {
	var providerIDs []string
	allOn := true
	for _, m := range models {
		if m.Provider != provider {
			continue
		}
		k := enabledModelKey(m)
		providerIDs = append(providerIDs, k)
		if !scopedIsEnabled(enabled, explicit, k) {
			allOn = false
		}
	}
	if len(providerIDs) == 0 {
		return enabled, explicit
	}
	if allOn {
		return scopedClearAll(models, enabled, explicit, providerIDs)
	}
	return scopedEnableAll(models, enabled, explicit, providerIDs)
}

// scopedReorder moves an enabled model by delta (-1 up, +1 down) within the
// explicit enabled list. Returns (next, moved).
func scopedReorder(enabled []string, explicit bool, id string, delta int) ([]string, bool) {
	if !explicit || len(enabled) < 2 {
		return enabled, false
	}
	idx := -1
	for i, e := range enabled {
		if e == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return enabled, false
	}
	nextIdx := idx + delta
	if nextIdx < 0 || nextIdx >= len(enabled) {
		return enabled, false
	}
	out := make([]string, len(enabled))
	copy(out, enabled)
	out[idx], out[nextIdx] = out[nextIdx], out[idx]
	return out, true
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
