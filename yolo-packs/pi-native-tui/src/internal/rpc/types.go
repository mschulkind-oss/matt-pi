// Package rpc implements an NDJSON subprocess client for Pi's --mode rpc
// protocol, including the viewport_resize uiCapabilities handshake and
// declarative/overlay extension UI events.
package rpc

import "encoding/json"

// UICapabilities advertises optional frontend UI support to Pi RPC mode.
type UICapabilities struct {
	Components bool `json:"components"`
	Overlays   bool `json:"overlays"`
	Semantic   bool `json:"semantic"`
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
	SurfaceKey      string          `json:"surfaceKey,omitempty"`
	Slot            string          `json:"slot,omitempty"`
	Node            *SemanticNode   `json:"node,omitempty"`
}

// SemanticAction describes an interactive action attached to a semantic node or item.
type SemanticAction struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Shortcut    string `json:"shortcut,omitempty"`
	Destructive bool   `json:"destructive,omitempty"`
}

// SemanticMetricItem describes a metric entry in a metricsBar node.
type SemanticMetricItem struct {
	ID    string `json:"id,omitempty"`
	Label string `json:"label"`
	Value string `json:"value"`
	Tone  string `json:"tone,omitempty"`
}

// SemanticTreeNode describes a node in a semantic tree.
type SemanticTreeNode struct {
	ID       string             `json:"id"`
	Label    string             `json:"label"`
	Detail   string             `json:"detail,omitempty"`
	Status   string             `json:"status,omitempty"`
	Expanded *bool              `json:"expanded,omitempty"`
	Children []SemanticTreeNode `json:"children,omitempty"`
	Actions  []SemanticAction   `json:"actions,omitempty"`
}

// SemanticListItem describes an item in a semantic list or picker.
type SemanticListItem struct {
	ID      string           `json:"id"`
	Label   string           `json:"label"`
	Icon    string           `json:"icon,omitempty"`
	Detail  string           `json:"detail,omitempty"`
	Checked *bool            `json:"checked,omitempty"`
	Badge   string           `json:"badge,omitempty"`
	Tone    string           `json:"tone,omitempty"`
	Actions []SemanticAction `json:"actions,omitempty"`
}

// SemanticTableRow describes a row in a semantic table.
type SemanticTableRow struct {
	ID      string           `json:"id,omitempty"`
	Cells   []string         `json:"cells"`
	Actions []SemanticAction `json:"actions,omitempty"`
}

// SemanticNode represents any of the 8 composable semantic UI primitives.
type SemanticNode struct {
	Kind        string               `json:"kind"`
	Title       string               `json:"title,omitempty"`
	Placeholder string               `json:"placeholder,omitempty"`
	Layout      string               `json:"layout,omitempty"`
	Metrics     []SemanticMetricItem `json:"-"`
	Right       []SemanticMetricItem `json:"right,omitempty"`
	Nodes       []SemanticTreeNode   `json:"nodes,omitempty"`
	ListItems   []SemanticListItem   `json:"-"`
	Columns     []string             `json:"columns,omitempty"`
	Rows        []SemanticTableRow   `json:"rows,omitempty"`
	Hunks       []string             `json:"hunks,omitempty"`
	Children    []SemanticNode       `json:"children,omitempty"`
	ActionItems []SemanticAction     `json:"-"`
	Actions     []SemanticAction     `json:"actions,omitempty"`
}

type semanticNodeWire struct {
	Kind        string               `json:"kind"`
	Title       string               `json:"title,omitempty"`
	Placeholder string               `json:"placeholder,omitempty"`
	Layout      string               `json:"layout,omitempty"`
	Items       json.RawMessage      `json:"items,omitempty"`
	Right       []SemanticMetricItem `json:"right,omitempty"`
	Nodes       []SemanticTreeNode   `json:"nodes,omitempty"`
	Columns     []string             `json:"columns,omitempty"`
	Rows        []SemanticTableRow   `json:"rows,omitempty"`
	Hunks       []string             `json:"hunks,omitempty"`
	Children    []SemanticNode       `json:"children,omitempty"`
	Actions     []SemanticAction     `json:"actions,omitempty"`
}

// UnmarshalJSON decodes a SemanticNode, routing the polymorphic "items" field
// according to "kind".
func (n *SemanticNode) UnmarshalJSON(data []byte) error {
	var w semanticNodeWire
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	n.Kind = w.Kind
	n.Title = w.Title
	n.Placeholder = w.Placeholder
	n.Layout = w.Layout
	n.Right = w.Right
	n.Nodes = w.Nodes
	n.Columns = w.Columns
	n.Rows = w.Rows
	n.Hunks = w.Hunks
	n.Children = w.Children
	n.Actions = w.Actions
	n.Metrics = nil
	n.ListItems = nil
	n.ActionItems = nil

	if len(w.Items) == 0 || string(w.Items) == "null" {
		return nil
	}
	switch w.Kind {
	case "metricsBar":
		return json.Unmarshal(w.Items, &n.Metrics)
	case "list", "picker":
		return json.Unmarshal(w.Items, &n.ListItems)
	case "actions":
		return json.Unmarshal(w.Items, &n.ActionItems)
	}
	return nil
}

// MarshalJSON encodes a SemanticNode, emitting the polymorphic "items" field
// according to "kind".
func (n SemanticNode) MarshalJSON() ([]byte, error) {
	w := semanticNodeWire{
		Kind:        n.Kind,
		Title:       n.Title,
		Placeholder: n.Placeholder,
		Layout:      n.Layout,
		Right:       n.Right,
		Nodes:       n.Nodes,
		Columns:     n.Columns,
		Rows:        n.Rows,
		Hunks:       n.Hunks,
		Children:    n.Children,
		Actions:     n.Actions,
	}
	var items any
	switch n.Kind {
	case "metricsBar":
		if n.Metrics != nil {
			items = n.Metrics
		}
	case "list", "picker":
		if n.ListItems != nil {
			items = n.ListItems
		}
	case "actions":
		if n.ActionItems != nil {
			items = n.ActionItems
		}
	}
	if items != nil {
		raw, err := json.Marshal(items)
		if err != nil {
			return nil, err
		}
		w.Items = raw
	}
	return json.Marshal(w)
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

// MessageContentBlock represents a structured content block in a Pi message
// (text, thinking, toolCall, etc.).
type MessageContentBlock struct {
	Type      string         `json:"type"`
	Text      string         `json:"text,omitempty"`
	Thinking  string         `json:"thinking,omitempty"`
	ID        string         `json:"id,omitempty"`
	Name      string         `json:"name,omitempty"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

// TranscriptMessage describes a single conversation message returned by get_messages.
type TranscriptMessage struct {
	Role       string                `json:"role"`
	Text       string                `json:"-"`
	Blocks     []MessageContentBlock `json:"-"`
	ToolCallID string                `json:"toolCallId,omitempty"`
	ToolName   string                `json:"toolName,omitempty"`
	IsError    bool                  `json:"isError,omitempty"`
	Timestamp  int64                 `json:"timestamp,omitempty"`
}

// UnmarshalJSON decodes both string and block-array message content shapes.
func (m *TranscriptMessage) UnmarshalJSON(data []byte) error {
	var raw struct {
		Role       string          `json:"role"`
		Content    json.RawMessage `json:"content"`
		ToolCallID string          `json:"toolCallId,omitempty"`
		ToolName   string          `json:"toolName,omitempty"`
		IsError    bool            `json:"isError,omitempty"`
		Timestamp  int64           `json:"timestamp,omitempty"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	m.Role = raw.Role
	m.ToolCallID = raw.ToolCallID
	m.ToolName = raw.ToolName
	m.IsError = raw.IsError
	m.Timestamp = raw.Timestamp
	if len(raw.Content) == 0 {
		return nil
	}
	var s string
	if err := json.Unmarshal(raw.Content, &s); err == nil {
		m.Text = s
		return nil
	}
	var blocks []MessageContentBlock
	if err := json.Unmarshal(raw.Content, &blocks); err == nil {
		m.Blocks = blocks
	}
	return nil
}
