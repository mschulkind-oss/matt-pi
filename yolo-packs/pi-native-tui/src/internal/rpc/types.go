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
