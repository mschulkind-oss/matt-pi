package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// Double-escape actions accepted in settings.json "doubleEscapeAction".
const (
	doubleEscapeTree = "tree"
	doubleEscapeFork = "fork"
	doubleEscapeNone = "none"
)

// doubleEscapeWindow is how close two Esc presses on an empty editor must be
// to count as a double-escape.
const doubleEscapeWindow = 500 * time.Millisecond

// ctrlCDoublePressWindow is how soon a second Ctrl+C must follow the first to exit (Core handleCtrlC: 500ms).
const ctrlCDoublePressWindow = 500 * time.Millisecond

// Resting activity views accepted in settings.json "activityView.restingMode".
const (
	restingHeadTail = "head-tail" // Core Parity: the first and last rows of each group.
	restingSummary  = "summary"   // Collapse-Everything: one count row per group.
)

// Picker styles accepted in settings.json "pickerStyle".
const (
	pickerStyleInline = "inline" // Core Parity: the picker takes the editor's place.
	pickerStyleModal  = "modal"  // A centered box over the transcript.
)

// localSettings are the settings.json keys the native TUI reads and toggles
// from /settings. They use the same keys as Pi Core so both front ends share a file.
type localSettings struct {
	HideThinking       bool   // "hideThinkingBlock"
	DoubleEscapeAction string // "doubleEscapeAction": tree | fork | none
	QuietStartup       bool   // "quietStartup"
	RestingMode        string // "activityView.restingMode": head-tail | summary
	PickerStyle        string // "pickerStyle": inline | modal
	PickerStyleInvalid bool   // settings.json holds a pickerStyle that is neither value
	CacheWarmingMode   string // "cacheWarming": off | idle | always
}

// defaultLocalSettings are used when settings.json is absent or lacks a key.
func defaultLocalSettings() localSettings {
	return localSettings{
		DoubleEscapeAction: doubleEscapeTree,
		RestingMode:        restingSummary,
		PickerStyle:        pickerStyleInline,
		CacheWarmingMode:   "idle",
	}
}

// restingModeLabel is the /settings value for a resting mode.
func restingModeLabel(mode string) string {
	if mode == restingSummary {
		return "summary (Collapse-Everything)"
	}
	return "head-tail (Core Parity)"
}

// readLocalSettings loads the native-TUI keys from <agentDir>/settings.json.
// Missing or malformed values fall back to defaults.
func readLocalSettings(agentDir string) localSettings {
	s := defaultLocalSettings()
	if agentDir == "" {
		return s
	}
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		return s
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return s
	}
	var b bool
	if v, ok := m["hideThinkingBlock"]; ok && json.Unmarshal(v, &b) == nil {
		s.HideThinking = b
	}
	if v, ok := m["quietStartup"]; ok && json.Unmarshal(v, &b) == nil {
		s.QuietStartup = b
	}
	var str string
	if v, ok := m["doubleEscapeAction"]; ok && json.Unmarshal(v, &str) == nil {
		switch strings.TrimSpace(str) {
		case doubleEscapeTree, doubleEscapeFork, doubleEscapeNone:
			s.DoubleEscapeAction = strings.TrimSpace(str)
		}
	}
	if v, ok := m["cacheWarming"]; ok && json.Unmarshal(v, &str) == nil {
		switch strings.TrimSpace(str) {
		case "off", "idle", "always":
			s.CacheWarmingMode = strings.TrimSpace(str)
		}
	}
	if v, ok := m["activityView"]; ok {
		var view map[string]json.RawMessage
		if json.Unmarshal(v, &view) == nil {
			if rv, ok := view["restingMode"]; ok && json.Unmarshal(rv, &str) == nil && str == restingHeadTail {
				s.RestingMode = restingHeadTail
			}
		}
	}
	if v, ok := m["pickerStyle"]; ok {
		// Decode into any: null decodes into a string without an error.
		var style any
		_ = json.Unmarshal(v, &style)
		switch style {
		case pickerStyleInline, pickerStyleModal:
			s.PickerStyle = style.(string)
		default:
			s.PickerStyleInvalid = true
		}
	}
	return s
}

// nextPickerStyle switches inline <-> modal.
func nextPickerStyle(cur string) string {
	if cur == pickerStyleModal {
		return pickerStyleInline
	}
	return pickerStyleModal
}

// nextDoubleEscapeAction cycles tree -> fork -> none -> tree.
func nextDoubleEscapeAction(cur string) string {
	switch cur {
	case doubleEscapeTree:
		return doubleEscapeFork
	case doubleEscapeFork:
		return doubleEscapeNone
	default:
		return doubleEscapeTree
	}
}

// writeSettingValue sets one key in <agentDir>/settings.json and keeps every
// other key. An existing file that is not a JSON object is left untouched.
func writeSettingValue(agentDir, key string, value any) error {
	return updateSettingsFile(agentDir, func(m map[string]json.RawMessage) error {
		val, err := json.Marshal(value)
		if err != nil {
			return err
		}
		m[key] = val
		return nil
	})
}

// writeDefaultModel persists defaultProvider and defaultModel to settings.json,
// matching Pi Core's SettingsManager.setDefaultModelAndProvider.
func writeDefaultModel(agentDir, provider, modelID string) error {
	return updateSettingsFile(agentDir, func(m map[string]json.RawMessage) error {
		pVal, err := json.Marshal(provider)
		if err != nil {
			return err
		}
		mVal, err := json.Marshal(modelID)
		if err != nil {
			return err
		}
		m["defaultProvider"] = pVal
		m["defaultModel"] = mVal
		return nil
	})
}

// writeDefaultThinkingLevel persists defaultThinkingLevel (and, when model is
// non-nil, modelThinkingLevels["provider/modelId"]) to settings.json.
func writeDefaultThinkingLevel(agentDir, level string, model *rpc.ModelInfo) error {
	return updateSettingsFile(agentDir, func(m map[string]json.RawMessage) error {
		val, err := json.Marshal(level)
		if err != nil {
			return err
		}
		m["defaultThinkingLevel"] = val
		if model != nil && model.Provider != "" && model.ID != "" {
			perModel := map[string]json.RawMessage{}
			if raw, ok := m["modelThinkingLevels"]; ok && len(bytes.TrimSpace(raw)) > 0 && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
				if err := json.Unmarshal(raw, &perModel); err != nil {
					return fmt.Errorf("modelThinkingLevels in settings.json is not an object: %w", err)
				}
				if perModel == nil {
					perModel = map[string]json.RawMessage{}
				}
			}
			perModel[model.Provider+"/"+model.ID] = val
			encoded, err := json.Marshal(perModel)
			if err != nil {
				return err
			}
			m["modelThinkingLevels"] = encoded
		}
		return nil
	})
}

// writeActivityRestingMode sets activityView.restingMode in <agentDir>/settings.json.
// Only that field changes: headRows, tailRows and unknown fields survive. An
// activityView that is not a JSON object is an error, and the file is left untouched.
func writeActivityRestingMode(agentDir, mode string) error {
	return updateSettingsFile(agentDir, func(m map[string]json.RawMessage) error {
		view := map[string]json.RawMessage{}
		if raw, ok := m["activityView"]; ok && len(bytes.TrimSpace(raw)) > 0 && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			if err := json.Unmarshal(raw, &view); err != nil {
				return fmt.Errorf("activityView in settings.json is not an object: %w", err)
			}
			if view == nil {
				view = map[string]json.RawMessage{}
			}
		}
		val, err := json.Marshal(mode)
		if err != nil {
			return err
		}
		view["restingMode"] = val
		encoded, err := json.Marshal(view)
		if err != nil {
			return err
		}
		m["activityView"] = encoded
		return nil
	})
}

// updateSettingsFile reads <agentDir>/settings.json as a JSON object, applies
// mutate, and writes the result back atomically. A file that is not a JSON
// object is never rewritten.
func updateSettingsFile(agentDir string, mutate func(m map[string]json.RawMessage) error) error {
	if agentDir == "" {
		return errors.New("no agent directory")
	}
	path := filepath.Join(agentDir, "settings.json")
	m := map[string]json.RawMessage{}
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		if len(bytes.TrimSpace(raw)) > 0 {
			if err := json.Unmarshal(raw, &m); err != nil {
				return fmt.Errorf("refusing to rewrite %s: %w", path, err)
			}
		}
		if m == nil {
			m = map[string]json.RawMessage{}
		}
	case !errors.Is(err, fs.ErrNotExist):
		return err
	}
	if err := mutate(m); err != nil {
		return err
	}
	out, err := json.MarshalIndent(m, "", "\t")
	if err != nil {
		return err
	}
	mode := fs.FileMode(0o644)
	if st, err := os.Stat(path); err == nil {
		mode = st.Mode().Perm()
	}
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(agentDir, "settings.json.*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()
	if _, err := f.Write(append(out, '\n')); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(mode); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
