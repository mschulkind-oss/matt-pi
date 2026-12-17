// Package rpc implements an NDJSON subprocess client for Pi's --mode rpc
// protocol, including the viewport_resize uiCapabilities handshake and
// declarative/overlay extension UI events.
package rpc

import "encoding/json"

// UICapabilities advertises optional frontend UI support to Pi RPC mode.
type UICapabilities struct {
	Components bool `json:"components"`
	Overlays   bool `json:"overlays"`
}

// BlockedInfo describes a blocked-state notice attached to a remote overlay.
type BlockedInfo struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

// Response represents a correlated command response emitted by Pi on stdout.
type Response struct {
	ID      string          `json:"id,omitempty"`
	Type    string          `json:"type"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Error   string          `json:"error,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// UIRequest represents an extension_ui_request frame emitted by Pi on stdout.
type UIRequest struct {
	Type            string          `json:"type"`
	ID              string          `json:"id,omitempty"`
	Method          string          `json:"method"`
	Title           string          `json:"title,omitempty"`
	Message         string          `json:"message,omitempty"`
	Options         []string        `json:"options,omitempty"`
	Placeholder     string          `json:"placeholder,omitempty"`
	Prefill         string          `json:"prefill,omitempty"`
	Timeout         int             `json:"timeout,omitempty"`
	NotifyType      string          `json:"notifyType,omitempty"`
	StatusKey       string          `json:"statusKey,omitempty"`
	StatusText      *string         `json:"statusText,omitempty"`
	WidgetKey       string          `json:"widgetKey,omitempty"`
	WidgetLines     []string        `json:"widgetLines,omitempty"`
	WidgetPlacement string          `json:"widgetPlacement,omitempty"`
	Text            string          `json:"text,omitempty"`
	Lines           []string        `json:"lines,omitempty"`
	Visible         bool            `json:"visible,omitempty"`
	Hidden          bool            `json:"hidden,omitempty"`
	OverlayOptions  json.RawMessage `json:"overlayOptions,omitempty"`
	Blocked         *BlockedInfo    `json:"blocked,omitempty"`
}

// Event wraps an asynchronous NDJSON frame from Pi stdout.
type Event struct {
	Type      string
	UIRequest *UIRequest
	Raw       json.RawMessage
}

// ModelInfo describes an available model returned by get_available_models.
type ModelInfo struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Provider      string `json:"provider"`
	Reasoning     bool   `json:"reasoning"`
	ContextWindow int    `json:"contextWindow"`
	MaxTokens     int    `json:"maxTokens"`
}

// SessionState describes the active session state returned by get_state.
type SessionState struct {
	Model                 *ModelInfo `json:"model,omitempty"`
	ThinkingLevel         string     `json:"thinkingLevel"`
	IsStreaming           bool       `json:"isStreaming"`
	IsCompacting          bool       `json:"isCompacting"`
	SteeringMode          string     `json:"steeringMode"`
	FollowUpMode          string     `json:"followUpMode"`
	SessionFile           string     `json:"sessionFile,omitempty"`
	SessionID             string     `json:"sessionId"`
	SessionName           string     `json:"sessionName,omitempty"`
	AutoCompactionEnabled bool       `json:"autoCompactionEnabled"`
	AutoRetryEnabled      bool       `json:"autoRetryEnabled,omitempty"`
	MessageCount          int        `json:"messageCount"`
}

// SlashCommandInfo describes a slash command returned by get_commands.
type SlashCommandInfo struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Source      string `json:"source"`
}

// SessionInfo describes a saved Pi session on disk for /resume.
type SessionInfo struct {
	Path         string `json:"path"`
	ID           string `json:"id"`
	Name         string `json:"name,omitempty"`
	FirstMessage string `json:"firstMessage,omitempty"`
	Timestamp    string `json:"timestamp"`
}
