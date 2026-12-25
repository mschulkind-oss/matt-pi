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

// localSettings are the settings.json keys the native TUI reads and toggles
// from /settings. They use the same keys as Pi Core so both front ends share a file.
type localSettings struct {
	HideThinking       bool   // "hideThinkingBlock"
	DoubleEscapeAction string // "doubleEscapeAction": tree | fork | none
	QuietStartup       bool   // "quietStartup"
}

// defaultLocalSettings are used when settings.json is absent or lacks a key.
func defaultLocalSettings() localSettings {
	return localSettings{DoubleEscapeAction: doubleEscapeTree}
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
	return s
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
	val, err := json.Marshal(value)
	if err != nil {
		return err
	}
	m[key] = val
	out, err := json.MarshalIndent(m, "", "\t")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(out, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
