package rpc

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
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

// GetMessages queries Pi RPC for the current session's conversation messages.
func (c *Client) GetMessages(ctx context.Context) ([]TranscriptMessage, error) {
	resp, err := c.Call(ctx, "get_messages", nil)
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
	trimmed := strings.TrimLeft(absCwd, `/\`)
	replacer := strings.NewReplacer("/", "-", `\`, "-", ":", "-")
	safe := "--" + replacer.Replace(trimmed) + "--"
	return filepath.Join(agentDir, "sessions", safe), nil
}

// ListSessions discovers saved Pi JSONL sessions for cwd under agentDir,
// sorted newest-first by timestamp.
func ListSessions(cwd, agentDir string) ([]SessionInfo, error) {
	dir, err := DefaultSessionDir(cwd, agentDir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	var sessions []SessionInfo
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".jsonl") {
			continue
		}
		fullPath := filepath.Join(dir, entry.Name())
		info, ok := parseSessionFileSummary(fullPath)
		if ok {
			sessions = append(sessions, info)
		}
	}

	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].Timestamp != sessions[j].Timestamp {
			return sessions[i].Timestamp > sessions[j].Timestamp
		}
		return sessions[i].Path > sessions[j].Path
	})
	return sessions, nil
}

func parseSessionFileSummary(path string) (SessionInfo, bool) {
	f, err := os.Open(path)
	if err != nil {
		return SessionInfo{}, false
	}
	defer func() { _ = f.Close() }()

	info := SessionInfo{Path: path}
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 16*1024), 1024*1024)

	const maxLinesToInspect = 64
	for lineNum := 0; lineNum < maxLinesToInspect && scanner.Scan(); lineNum++ {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var header struct {
			Type      string `json:"type"`
			ID        string `json:"id"`
			Timestamp string `json:"timestamp"`
			Name      string `json:"name"`
			Message   struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal([]byte(line), &header); err != nil {
			continue
		}
		switch header.Type {
		case "session":
			if header.ID != "" {
				info.ID = header.ID
			}
			if header.Timestamp != "" {
				info.Timestamp = header.Timestamp
			}
		case "session_info":
			if header.Name != "" {
				info.Name = header.Name
			}
		case "message":
			if info.FirstMessage == "" && header.Message.Role == "user" {
				info.FirstMessage = extractUserMessagePreview(header.Message.Content)
			}
		}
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
