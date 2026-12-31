package rpc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// GetAvailableModels queries Pi RPC for the list of available models.
func (c *Client) GetAvailableModels(ctx context.Context) ([]ModelInfo, error) {
	resp, err := c.Call(ctx, "get_available_models", nil)
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("get_available_models: %s", resp.Error)
	}
	var data struct {
		Models []ModelInfo `json:"models"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return nil, fmt.Errorf("decode get_available_models: %w", err)
		}
	}
	return data.Models, nil
}

// GetState queries Pi RPC for the current session state.
func (c *Client) GetState(ctx context.Context) (SessionState, error) {
	resp, err := c.Call(ctx, "get_state", nil)
	if err != nil {
		return SessionState{}, err
	}
	if !resp.Success {
		return SessionState{}, fmt.Errorf("get_state: %s", resp.Error)
	}
	var state SessionState
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &state); err != nil {
			return SessionState{}, fmt.Errorf("decode get_state: %w", err)
		}
	}
	return state, nil
}

// GetAvailableThinkingLevels queries Pi RPC for valid thinking levels on the active model.
func (c *Client) GetAvailableThinkingLevels(ctx context.Context) ([]string, error) {
	resp, err := c.Call(ctx, "get_available_thinking_levels", nil)
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("get_available_thinking_levels: %s", resp.Error)
	}
	var data struct {
		Levels []string `json:"levels"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return nil, fmt.Errorf("decode get_available_thinking_levels: %w", err)
		}
	}
	return data.Levels, nil
}

// GetCommands queries Pi RPC for registered slash commands, prompt templates, and skills.
func (c *Client) GetCommands(ctx context.Context) ([]SlashCommandInfo, error) {
	resp, err := c.Call(ctx, "get_commands", nil)
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("get_commands: %s", resp.Error)
	}
	var data struct {
		Commands []SlashCommandInfo `json:"commands"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return nil, fmt.Errorf("decode get_commands: %w", err)
		}
	}
	return data.Commands, nil
}

// SetModel switches the active Pi session to provider/modelID.
func (c *Client) SetModel(ctx context.Context, provider, modelID string) error {
	resp, err := c.Call(ctx, "set_model", map[string]any{
		"provider": provider,
		"modelId":  modelID,
	})
	if err != nil {
		return err
	}
	if !resp.Success {
		return fmt.Errorf("set_model: %s", resp.Error)
	}
	return nil
}

// SwitchSession switches the active Pi session to the given session file path.
func (c *Client) SwitchSession(ctx context.Context, sessionPath string) error {
	resp, err := c.Call(ctx, "switch_session", map[string]any{
		"sessionPath": sessionPath,
	})
	if err != nil {
		return err
	}
	if !resp.Success {
		return fmt.Errorf("switch_session: %s", resp.Error)
	}
	return nil
}

// GetMessages queries Pi RPC for the current session's active context messages.
func (c *Client) GetMessages(ctx context.Context) ([]TranscriptMessage, error) {
	return c.getMessages(ctx, nil)
}

// GetTranscriptMessages queries Pi RPC for the full session branch transcript,
// including pre-compaction turns and compaction/branch summary entries in
// chronological order (matching Pi Core's renderInitialMessages).
func (c *Client) GetTranscriptMessages(ctx context.Context) ([]TranscriptMessage, error) {
	return c.getMessages(ctx, map[string]any{"includePreCompaction": true})
}

func (c *Client) getMessages(ctx context.Context, params map[string]any) ([]TranscriptMessage, error) {
	resp, err := c.Call(ctx, "get_messages", params)
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("get_messages: %s", resp.Error)
	}
	var data struct {
		Messages []TranscriptMessage `json:"messages"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return nil, fmt.Errorf("decode get_messages: %w", err)
		}
	}
	return data.Messages, nil
}

// DefaultSessionDir computes Pi's session directory for cwd under agentDir.
// If cwd or agentDir is empty, defaults are resolved from os.Getwd(),
// PI_CODING_AGENT_DIR, or ~/.pi/agent.
func DefaultSessionDir(cwd, agentDir string) (string, error) {
	if cwd == "" {
		var err error
		cwd, err = os.Getwd()
		if err != nil {
			return "", err
		}
	}
	absCwd, err := filepath.Abs(cwd)
	if err != nil {
		return "", err
	}
	root, err := sessionsRoot(agentDir)
	if err != nil {
		return "", err
	}
	trimmed := strings.TrimLeft(absCwd, `/\`)
	replacer := strings.NewReplacer("/", "-", `\`, "-", ":", "-")
	safe := "--" + replacer.Replace(trimmed) + "--"
	return filepath.Join(root, safe), nil
}

// sessionsRoot resolves <agentDir>/sessions. An empty agentDir falls back to
// PI_CODING_AGENT_DIR, then ~/.pi/agent.
func sessionsRoot(agentDir string) (string, error) {
	if agentDir == "" {
		agentDir = os.Getenv("PI_CODING_AGENT_DIR")
	}
	if agentDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		agentDir = filepath.Join(home, ".pi", "agent")
	}
	return filepath.Join(agentDir, "sessions"), nil
}

// ListSessions discovers saved Pi JSONL sessions for cwd under agentDir,
// sorted newest-first by timestamp.
func ListSessions(cwd, agentDir string) ([]SessionInfo, error) {
	dir, err := DefaultSessionDir(cwd, agentDir)
	if err != nil {
		return nil, err
	}
	sessions, err := listSessionFiles(dir)
	if err != nil {
		return nil, err
	}
	sortSessionsNewestFirst(sessions)
	return sessions, nil
}

// ListAllSessions discovers saved sessions in every project folder under
// <agentDir>/sessions, including folders reached through symlinks, sorted
// newest-first. A missing sessions root returns nil, nil.
func ListAllSessions(agentDir string) ([]SessionInfo, error) {
	root, err := sessionsRoot(agentDir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var all []SessionInfo
	for _, entry := range entries {
		folder := filepath.Join(root, entry.Name())
		st, err := os.Stat(folder)
		if err != nil || !st.IsDir() {
			continue
		}
		sessions, err := listSessionFiles(folder)
		if err != nil {
			continue
		}
		all = append(all, sessions...)
	}
	sortSessionsNewestFirst(all)
	return all, nil
}

// listSessionFiles parses every session file directly inside dir. A missing
// dir yields nil, nil; sidecar files such as x.jsonl.recap-usage.jsonl are skipped.
func listSessionFiles(dir string) ([]SessionInfo, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var sessions []SessionInfo
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !isSessionFileName(name) {
			continue
		}
		info, ok := parseSessionFileSummary(filepath.Join(dir, name))
		if ok {
			sessions = append(sessions, info)
		}
	}
	return sessions, nil
}

func isSessionFileName(name string) bool {
	return strings.HasSuffix(name, ".jsonl") && !strings.Contains(name, ".jsonl.")
}

func sortSessionsNewestFirst(sessions []SessionInfo) {
	sort.Slice(sessions, func(i, j int) bool {
		mi, mj := sessions[i].Modified, sessions[j].Modified
		if !mi.Equal(mj) {
			return mi.After(mj)
		}
		if sessions[i].Timestamp != sessions[j].Timestamp {
			return sessions[i].Timestamp > sessions[j].Timestamp
		}
		return sessions[i].Path > sessions[j].Path
	})
}

// sessionInfoEntry is one appended JSONL line that renames a session.
type sessionInfoEntry struct {
	Type      string  `json:"type"`
	ID        string  `json:"id"`
	ParentID  *string `json:"parentId"`
	Timestamp string  `json:"timestamp"`
	Name      string  `json:"name"`
}

// RenameSession appends a session_info entry to an inactive session file, so
// Pi Core reads the new name on resume. The entry chains onto the last
// non-header entry so the branch tree stays intact. Newlines in name become
// spaces; a blank name is an error and leaves the file untouched.
func RenameSession(sessionPath, name string) error {
	if !isSessionFileName(filepath.Base(sessionPath)) {
		return fmt.Errorf("not a session file: %s", sessionPath)
	}
	clean := strings.TrimSpace(strings.NewReplacer("\r", " ", "\n", " ").Replace(name))
	if clean == "" {
		return fmt.Errorf("session name is empty")
	}
	data, err := os.ReadFile(sessionPath)
	if err != nil {
		return err
	}
	id, err := newSessionEntryID()
	if err != nil {
		return err
	}
	entry := sessionInfoEntry{
		Type:      "session_info",
		ID:        id,
		ParentID:  lastSessionEntryID(data),
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		Name:      clean,
	}
	line, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	prefix := ""
	if len(data) > 0 && data[len(data)-1] != '\n' {
		prefix = "\n"
	}
	f, err := os.OpenFile(sessionPath, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	_, werr := f.WriteString(prefix + string(line) + "\n")
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	return cerr
}

// lastSessionEntryID returns the id of the last non-header entry in data, or
// nil when there is none.
func lastSessionEntryID(data []byte) *string {
	lines := bytes.Split(data, []byte{'\n'})
	for i := len(lines) - 1; i >= 0; i-- {
		line := bytes.TrimSpace(lines[i])
		if len(line) == 0 {
			continue
		}
		var entry struct {
			Type string `json:"type"`
			ID   string `json:"id"`
		}
		if err := json.Unmarshal(line, &entry); err != nil || entry.Type == "session" || entry.ID == "" {
			continue
		}
		return &entry.ID
	}
	return nil
}

func newSessionEntryID() (string, error) {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// DeleteSession permanently removes one session JSONL file. Directories and
// sidecar files (x.jsonl.*) are refused.
func DeleteSession(sessionPath string) error {
	if !isSessionFileName(filepath.Base(sessionPath)) {
		return fmt.Errorf("not a session file: %s", sessionPath)
	}
	st, err := os.Stat(sessionPath)
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("not a regular file: %s", sessionPath)
	}
	return os.Remove(sessionPath)
}

const (
	sessionPrefixScanBytes = 256 * 1024
	sessionTailScanBytes   = 256 * 1024
)

type sessionSummaryEntry struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Timestamp string `json:"timestamp"`
	Cwd       string `json:"cwd"`
	Name      string `json:"name"`
	Message   struct {
		Role      string          `json:"role"`
		Content   json.RawMessage `json:"content"`
		Timestamp *int64          `json:"timestamp,omitempty"`
	} `json:"message"`
}

func scanSessionChunk(chunk []byte, info *SessionInfo, hasHeader *bool, hasActivity *bool, lastActivity *time.Time, requireFirstHeader bool) bool {
	lines := bytes.Split(chunk, []byte{'\n'})
	checkedFirst := !requireFirstHeader
	for _, raw := range lines {
		line := bytes.TrimSpace(raw)
		if len(line) == 0 {
			continue
		}
		var entry sessionSummaryEntry
		if err := json.Unmarshal(line, &entry); err != nil {
			if !checkedFirst {
				return false
			}
			continue
		}
		if !checkedFirst {
			checkedFirst = true
			if entry.Type != "session" {
				return false
			}
		}
		switch entry.Type {
		case "session":
			*hasHeader = true
			if entry.ID != "" {
				info.ID = entry.ID
			}
			if entry.Timestamp != "" {
				info.Timestamp = entry.Timestamp
			}
			if entry.Cwd != "" {
				info.Cwd = entry.Cwd
			}
		case "session_info":
			if trimmed := strings.TrimSpace(entry.Name); trimmed != "" {
				info.Name = trimmed
				*hasActivity = true
			}
		case "message":
			info.MessageCount++
			if entry.Message.Role == "user" || entry.Message.Role == "assistant" {
				*hasActivity = true
				if act, ok := messageActivityTime(entry); ok && act.After(*lastActivity) {
					*lastActivity = act
				}
			}
			if entry.Message.Role == "user" {
				if preview := extractUserMessagePreview(entry.Message.Content); preview != "" {
					if info.FirstMessage == "" {
						info.FirstMessage = preview
					}
					info.LastMessage = preview
				}
			}
		}
	}
	return checkedFirst
}

func messageActivityTime(entry sessionSummaryEntry) (time.Time, bool) {
	if entry.Message.Timestamp != nil {
		return time.UnixMilli(*entry.Message.Timestamp).UTC(), true
	}
	if entry.Timestamp != "" {
		if t, err := time.Parse(time.RFC3339Nano, entry.Timestamp); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func unreadableSessionInfo(path, reason string, mod time.Time) SessionInfo {
	name := strings.TrimSuffix(filepath.Base(path), ".jsonl")
	return SessionInfo{
		Path:         path,
		ID:           name,
		Name:         name,
		Modified:     mod,
		FirstMessage: "(unreadable session file)",
		Unreadable:   reason,
	}
}

func parseSessionFileSummary(path string) (SessionInfo, bool) {
	f, err := os.Open(path)
	if err != nil {
		return unreadableSessionInfo(path, fmt.Sprintf("cannot enumerate session file: %v", err), time.Now().UTC()), true
	}
	defer func() { _ = f.Close() }()

	st, err := f.Stat()
	if err != nil {
		return unreadableSessionInfo(path, fmt.Sprintf("cannot enumerate session file: %v", err), time.Now().UTC()), true
	}
	if st.Size() == 0 {
		return unreadableSessionInfo(path, "empty session file", st.ModTime().UTC()), true
	}

	info := SessionInfo{
		Path:     path,
		Modified: st.ModTime().UTC(),
	}

	prefixLen := st.Size()
	if prefixLen > sessionPrefixScanBytes {
		prefixLen = sessionPrefixScanBytes
	}
	prefix := make([]byte, prefixLen)
	n, err := io.ReadFull(f, prefix)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return unreadableSessionInfo(path, fmt.Sprintf("cannot enumerate session file: %v", err), st.ModTime().UTC()), true
	}
	prefix = prefix[:n]
	if st.Size() > int64(n) {
		if idx := bytes.LastIndexByte(prefix, '\n'); idx >= 0 {
			prefix = prefix[:idx+1]
		}
	}

	var hasHeader, hasActivity bool
	var lastActivity time.Time
	if !scanSessionChunk(prefix, &info, &hasHeader, &hasActivity, &lastActivity, true) || !hasHeader {
		return unreadableSessionInfo(path, "does not start with a session header", st.ModTime().UTC()), true
	}

	// Scan the tail of larger files so late session_info renames and recent
	// prompts are always recovered without reading multi-megabyte middles.
	if st.Size() > int64(len(prefix)) {
		tailLen := st.Size() - int64(len(prefix))
		if tailLen > sessionTailScanBytes {
			tailLen = sessionTailScanBytes
		}
		tailStart := st.Size() - tailLen
		tail := make([]byte, tailLen)
		tn, terr := f.ReadAt(tail, tailStart)
		if terr == nil || terr == io.EOF {
			tail = tail[:tn]
			if tailStart > int64(len(prefix)) {
				if idx := bytes.IndexByte(tail, '\n'); idx >= 0 && idx+1 < len(tail) {
					tail = tail[idx+1:]
				}
			}
			scanSessionChunk(tail, &info, &hasHeader, &hasActivity, &lastActivity, false)
		}
	}

	if !hasActivity {
		return SessionInfo{}, false
	}
	if !lastActivity.IsZero() {
		info.Modified = lastActivity.UTC()
	}
	if info.ID == "" {
		info.ID = strings.TrimSuffix(filepath.Base(path), ".jsonl")
	}
	return info, true
}

func extractUserMessagePreview(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var asStr string
	if err := json.Unmarshal(raw, &asStr); err == nil {
		return firstLinePreview(asStr)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err == nil {
		for _, b := range blocks {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				return firstLinePreview(b.Text)
			}
		}
	}
	return ""
}

func firstLinePreview(s string) string {
	s = strings.TrimSpace(s)
	if idx := strings.IndexByte(s, '\n'); idx >= 0 {
		s = s[:idx]
	}
	runes := []rune(s)
	if len(runes) > 80 {
		return string(runes[:77]) + "..."
	}
	return s
}

// GetLastAssistantText returns the text of the last assistant message, or ""
// when the session has none yet.
func (c *Client) GetLastAssistantText(ctx context.Context) (string, error) {
	resp, err := c.Call(ctx, "get_last_assistant_text", nil)
	if err != nil {
		return "", err
	}
	if !resp.Success {
		return "", fmt.Errorf("get_last_assistant_text: %s", resp.Error)
	}
	var data struct {
		Text *string `json:"text"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return "", fmt.Errorf("decode get_last_assistant_text: %w", err)
		}
	}
	if data.Text == nil {
		return "", nil
	}
	return *data.Text, nil
}

// SetSessionName renames the active session.
func (c *Client) SetSessionName(ctx context.Context, name string) error {
	resp, err := c.Call(ctx, "set_session_name", map[string]any{"name": name})
	if err != nil {
		return err
	}
	if !resp.Success {
		return fmt.Errorf("set_session_name: %s", resp.Error)
	}
	return nil
}

// GetSessionStats queries Pi RPC for message, token, and cost totals.
func (c *Client) GetSessionStats(ctx context.Context) (SessionStats, error) {
	resp, err := c.Call(ctx, "get_session_stats", nil)
	if err != nil {
		return SessionStats{}, err
	}
	if !resp.Success {
		return SessionStats{}, fmt.Errorf("get_session_stats: %s", resp.Error)
	}
	var stats SessionStats
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &stats); err != nil {
			return SessionStats{}, fmt.Errorf("decode get_session_stats: %w", err)
		}
	}
	return stats, nil
}

// ExportHTML writes the session as HTML and returns the written path. An empty
// outputPath lets Pi choose its default location.
func (c *Client) ExportHTML(ctx context.Context, outputPath string) (string, error) {
	params := map[string]any{}
	if outputPath != "" {
		params["outputPath"] = outputPath
	}
	resp, err := c.Call(ctx, "export_html", params)
	if err != nil {
		return "", err
	}
	if !resp.Success {
		return "", fmt.Errorf("export_html: %s", resp.Error)
	}
	var data struct {
		Path string `json:"path"`
	}
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &data); err != nil {
			return "", fmt.Errorf("decode export_html: %w", err)
		}
	}
	return data.Path, nil
}
