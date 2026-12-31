// Package rpc implements an NDJSON subprocess client for Pi's --mode rpc
// protocol, including the viewport_resize uiCapabilities handshake and
// declarative/overlay extension UI events.
package rpc

import (
	"encoding/json"
	"io"
	"time"
)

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
	ID       string         `json:"id,omitempty"`
	Label    string         `json:"label"`
	Value    string         `json:"value"`
	Tone     string         `json:"tone,omitempty"`
	Priority int            `json:"priority,omitempty"`
	Spans    []SemanticSpan `json:"spans,omitempty"`
	MinWidth int            `json:"minWidth,omitempty"`
}

// SemanticSpan is a toned text segment inside a metric or text line.
type SemanticSpan struct {
	Text string `json:"text"`
	Tone string `json:"tone,omitempty"`
}

// SemanticTextLine is one toned line of a text or log primitive.
type SemanticTextLine struct {
	Text string `json:"text"`
	Tone string `json:"tone,omitempty"`
}

// SemanticOption is one choice of a select input (SemanticInputNode.options).
type SemanticOption struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// SemanticFormField is one field of a form primitive (SemanticInputNode).
type SemanticFormField struct {
	ID          string           `json:"id"`
	Label       string           `json:"label"`
	InputType   string           `json:"inputType,omitempty"`
	Value       string           `json:"value,omitempty"`
	Placeholder string           `json:"placeholder,omitempty"`
	Options     []SemanticOption `json:"options,omitempty"`
	Required    bool             `json:"required,omitempty"`
	Description string           `json:"description,omitempty"`
	Multiline   bool             `json:"multiline,omitempty"`
}

// SemanticTranscriptItem is a transcript entry with a 1-line collapsed summary
// and an optional expanded detail node (toggled by Ctrl+O).
type SemanticTranscriptItem struct {
	Summary     string        `json:"summary"`
	Tone        string        `json:"tone,omitempty"`
	Disposition string        `json:"disposition,omitempty"`
	Detail      *SemanticNode `json:"detail,omitempty"`
}

// SemanticTreeNode describes a node in a semantic tree.
type SemanticTreeNode struct {
	ID       string             `json:"id"`
	Label    string             `json:"label"`
	Detail   string             `json:"detail,omitempty"`
	Status   string             `json:"status,omitempty"`
	Tone     string             `json:"tone,omitempty"`
	Meta     string             `json:"meta,omitempty"`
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
	Kind              string               `json:"kind"`
	Title             string               `json:"title,omitempty"`
	Placeholder       string               `json:"placeholder,omitempty"`
	Layout            string               `json:"layout,omitempty"`
	Metrics           []SemanticMetricItem `json:"-"`
	Right             []SemanticMetricItem `json:"right,omitempty"`
	Nodes             []SemanticTreeNode   `json:"nodes,omitempty"`
	ListItems         []SemanticListItem   `json:"-"`
	Columns           []string             `json:"columns,omitempty"`
	Rows              []SemanticTableRow   `json:"rows,omitempty"`
	Hunks             []string             `json:"hunks,omitempty"`
	Children          []SemanticNode       `json:"children,omitempty"`
	ActionItems       []SemanticAction     `json:"-"`
	Actions           []SemanticAction     `json:"actions,omitempty"`
	Tone              string               `json:"tone,omitempty"`
	NarrowMode        string               `json:"narrowMode,omitempty"`
	WideThresholdCols int                  `json:"wideThresholdCols,omitempty"`
	Lines             []SemanticTextLine   `json:"lines,omitempty"`
	Fields            []SemanticFormField  `json:"fields,omitempty"`
	Value             string               `json:"value,omitempty"`
	FollowEnd         *bool                `json:"followEnd,omitempty"`
	MaxHeight         int                  `json:"maxHeight,omitempty"`
	Wrap              *bool                `json:"wrap,omitempty"`
	ID                string               `json:"id,omitempty"`
	Label             string               `json:"label,omitempty"`
	InputType         string               `json:"inputType,omitempty"`
	Options           []SemanticOption     `json:"options,omitempty"`
	Required          bool                 `json:"required,omitempty"`
	Description       string               `json:"description,omitempty"`
	SubmitLabel       string               `json:"submitLabel,omitempty"`
	CancelLabel       string               `json:"cancelLabel,omitempty"`
}

// UnmarshalJSON decodes a SemanticNode. Fields are decoded by a method-free
// alias; the polymorphic "items" field is routed according to "kind".
func (n *SemanticNode) UnmarshalJSON(data []byte) error {
	type plain SemanticNode
	var p plain
	if err := json.Unmarshal(data, &p); err != nil {
		return err
	}
	var w struct {
		Items json.RawMessage `json:"items,omitempty"`
	}
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	*n = SemanticNode(p)
	n.Metrics = nil
	n.ListItems = nil
	n.ActionItems = nil

	if len(w.Items) == 0 || string(w.Items) == "null" {
		return nil
	}
	switch n.Kind {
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
	type plain SemanticNode
	out := struct {
		plain
		Items any `json:"items,omitempty"`
	}{plain: plain(n)}
	switch n.Kind {
	case "metricsBar":
		if n.Metrics != nil {
			out.Items = n.Metrics
		}
	case "list", "picker":
		if n.ListItems != nil {
			out.Items = n.ListItems
		}
	case "actions":
		if n.ActionItems != nil {
			out.Items = n.ActionItems
		}
	}
	return json.Marshal(out)
}

// Event wraps an asynchronous NDJSON frame from Pi stdout.
type Event struct {
	Type      string
	UIRequest *UIRequest
	Flush     *UIFlush
	Dialog    *SemanticDialogFrame
	Raw       json.RawMessage
}

// ModelInfo describes an available model returned by get_available_models.
type ModelInfo struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Provider      string `json:"provider"`
	Label         string `json:"label,omitempty"`
	Rank          int    `json:"rank,omitempty"`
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
	Version               string     `json:"version,omitempty"`
	LoadedExtensions      []string   `json:"loadedExtensions,omitempty"`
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
	Path         string    `json:"path"`
	ID           string    `json:"id"`
	Name         string    `json:"name,omitempty"`
	FirstMessage string    `json:"firstMessage,omitempty"`
	LastMessage  string    `json:"lastMessage,omitempty"`
	Timestamp    string    `json:"timestamp"`
	Modified     time.Time `json:"modified,omitempty"`
	// Cwd is the working directory recorded in the session header. It lets
	// the all-folders /resume scope label rows from other projects.
	Cwd string `json:"cwd,omitempty"`
	// MessageCount is the total number of message entries scanned in the file.
	MessageCount int `json:"messageCount,omitempty"`
	// Unreadable holds the parse-failure reason when the file could not be read as a session.
	Unreadable string `json:"unreadable,omitempty"`
}

// MessageContentBlock represents a structured content block in a Pi message
// (text, thinking, toolCall, etc.).
type MessageContentBlock struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Thinking string `json:"thinking,omitempty"`
	// Redacted is true on a thinking block whose reasoning the provider withheld.
	Redacted  bool           `json:"redacted,omitempty"`
	ID        string         `json:"id,omitempty"`
	Name      string         `json:"name,omitempty"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

// ResponseMetrics mirrors Pi Core's ResponseMetrics snapshot (version 1).
type ResponseMetrics struct {
	Version         int      `json:"version"`
	StartedAt       float64  `json:"startedAt"`
	ElapsedMs       float64  `json:"elapsedMs"`
	EndedAt         *float64 `json:"endedAt,omitempty"`
	OutputTokens    *int     `json:"outputTokens,omitempty"`
	ReasoningTokens *int     `json:"reasoningTokens,omitempty"`
	Basis           string   `json:"basis"`
	Phase           string   `json:"phase"`
}

// ThinkingPartTiming mirrors Pi Core's ThinkingPartTiming for one content index.
type ThinkingPartTiming struct {
	Index     int    `json:"index"`
	StartedAt *int64 `json:"startedAt,omitempty"`
	EndedAt   *int64 `json:"endedAt,omitempty"`
}

// RecordedThinkingTimings mirrors Pi Core's versioned persisted thinking clocks.
type RecordedThinkingTimings struct {
	V     int                  `json:"v"`
	Parts []ThinkingPartTiming `json:"parts"`
}

// CompactionTokenCount records a pre- or post-compaction context token count.
type CompactionTokenCount struct {
	Tokens    int  `json:"tokens"`
	Estimated bool `json:"estimated"`
}

// CompactionTokenFacts carries persisted before/after token counts for a
// compactionSummary message.
type CompactionTokenFacts struct {
	Version int                  `json:"version,omitempty"`
	Before  CompactionTokenCount `json:"before"`
	After   CompactionTokenCount `json:"after"`
}

// TranscriptMessage describes a single conversation message returned by get_messages.
type TranscriptMessage struct {
	Role             string                `json:"role"`
	Text             string                `json:"-"`
	Blocks           []MessageContentBlock `json:"-"`
	ToolCallID       string                `json:"toolCallId,omitempty"`
	ToolName         string                `json:"toolName,omitempty"`
	IsError          bool                  `json:"isError,omitempty"`
	Timestamp        int64                 `json:"timestamp,omitempty"`
	RequestStartedAt int64                 `json:"-"`
	// StopReason and ErrorMessage are set on role "assistant" messages. StopReason
	// is "stop", "toolUse", "length", "aborted" or "error".
	StopReason      string                   `json:"-"`
	ErrorMessage    string                   `json:"-"`
	ResponseMetrics *ResponseMetrics         `json:"-"`
	ThinkingTimings *RecordedThinkingTimings `json:"-"`
	// CustomType and Display are set on role "custom" messages. Display is nil
	// when absent; only an explicit false hides the message.
	CustomType string `json:"-"`
	Display    *bool  `json:"-"`
	// Semantic is details.semantic on a custom message, when the extension sent one.
	Semantic *SemanticTranscriptItem `json:"-"`
	// Bash fields are set on role "bashExecution" messages, one per direct ! or !! command.
	BashCommand   string `json:"-"`
	BashOutput    string `json:"-"`
	BashExitCode  *int   `json:"-"`
	BashCancelled bool   `json:"-"`
	BashExcluded  bool   `json:"-"`
	// Summary and TokensBefore are set on role "compactionSummary" and
	// "branchSummary" messages. TokensBefore is nil when absent.
	Summary           string                `json:"-"`
	TokensBefore      *int                  `json:"-"`
	ContextTokenFacts *CompactionTokenFacts `json:"-"`
	StartedAt         int64                 `json:"-"`
	DurationMs        *int64                `json:"-"`
}

// ShowsDisplay reports whether the message should be rendered (display is not false).
func (m TranscriptMessage) ShowsDisplay() bool {
	return m.Display == nil || *m.Display
}

// UnmarshalJSON decodes both string and block-array message content shapes.
func (m *TranscriptMessage) UnmarshalJSON(data []byte) error {
	var raw struct {
		Role         string          `json:"role"`
		Content      json.RawMessage `json:"content"`
		ToolCallID   string          `json:"toolCallId,omitempty"`
		ToolName         string                   `json:"toolName,omitempty"`
		IsError          bool                     `json:"isError,omitempty"`
		Timestamp        int64                    `json:"timestamp,omitempty"`
		RequestStartedAt int64                    `json:"requestStartedAt,omitempty"`
		StopReason       string                   `json:"stopReason,omitempty"`
		ErrorMessage     string                   `json:"errorMessage,omitempty"`
		ResponseMetrics  *ResponseMetrics         `json:"responseMetrics,omitempty"`
		ThinkingTimings  *RecordedThinkingTimings `json:"thinkingTimings,omitempty"`
		CustomType       string                   `json:"customType,omitempty"`
		Display      *bool           `json:"display,omitempty"`
		Details      json.RawMessage `json:"details,omitempty"`
		// Bash fields, present on role "bashExecution" messages.
		Command            string `json:"command,omitempty"`
		Output             string `json:"output,omitempty"`
		ExitCode           *int   `json:"exitCode,omitempty"`
		Cancelled          bool   `json:"cancelled,omitempty"`
		ExcludeFromContext bool   `json:"excludeFromContext,omitempty"`
		// Summary fields, present on role "compactionSummary" and "branchSummary".
		Summary           string                `json:"summary,omitempty"`
		TokensBefore      *int                  `json:"tokensBefore,omitempty"`
		ContextTokenFacts *CompactionTokenFacts `json:"contextTokenFacts,omitempty"`
		StartedAt         int64                 `json:"startedAt,omitempty"`
		DurationMs        *int64                `json:"durationMs,omitempty"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	m.Summary = raw.Summary
	m.TokensBefore = raw.TokensBefore
	m.ContextTokenFacts = raw.ContextTokenFacts
	m.StartedAt = raw.StartedAt
	m.DurationMs = raw.DurationMs
	m.BashCommand = raw.Command
	m.BashOutput = raw.Output
	m.BashExitCode = raw.ExitCode
	m.BashCancelled = raw.Cancelled
	m.BashExcluded = raw.ExcludeFromContext
	m.Role = raw.Role
	m.ToolCallID = raw.ToolCallID
	m.ToolName = raw.ToolName
	m.IsError = raw.IsError
	m.Timestamp = raw.Timestamp
	m.RequestStartedAt = raw.RequestStartedAt
	m.StopReason = raw.StopReason
	m.ErrorMessage = raw.ErrorMessage
	m.ResponseMetrics = raw.ResponseMetrics
	m.ThinkingTimings = raw.ThinkingTimings
	m.CustomType = raw.CustomType
	m.Display = raw.Display
	m.Semantic = nil
	if len(raw.Details) > 0 {
		var details struct {
			Semantic *SemanticTranscriptItem `json:"semantic"`
		}
		if err := json.Unmarshal(raw.Details, &details); err == nil {
			m.Semantic = details.Semantic
		}
	}
	m.Text = ""
	m.Blocks = nil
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

// UIFlush is an atomic ui_flush commit boundary emitted by Pi. Seq is monotonic
// per process; a gap means a dropped frame and requires ui_resync.
type UIFlush struct {
	Seq int64 `json:"seq"`
}

// SemanticDialogFrame carries a semantic_dialog_open / _update / _close frame
// from Pi. Node is set for open and update; Options is set for open only.
type SemanticDialogFrame struct {
	ID      string                 `json:"id"`
	Key     string                 `json:"key"`
	Node    *SemanticNode          `json:"node,omitempty"`
	Options *SemanticDialogOptions `json:"options,omitempty"`
}

// SemanticDialogOptions carries the typed open-time options of a semantic
// dialog (title, width, max height, and whether the dialog stays open after
// actions).
type SemanticDialogOptions struct {
	Title     string `json:"title,omitempty"`
	Width     int    `json:"width,omitempty"`
	MaxHeight int    `json:"maxHeight,omitempty"`
	StayOpen  bool   `json:"stayOpen,omitempty"`
}

// SemanticDialogResult is the semantic_dialog_result frame sent back to Pi.
// Value is omitted when Cancelled is true.
type SemanticDialogResult struct {
	ID        string `json:"id"`
	Key       string `json:"key"`
	Cancelled bool   `json:"cancelled"`
	Value     any    `json:"value,omitempty"`
}

// RpcDiagnostic is one pre-attach startup diagnostic buffered by Pi.
type RpcDiagnostic struct {
	Level   string `json:"level"`
	Source  string `json:"source,omitempty"`
	Message string `json:"message"`
}

// UIAttachResult is the data payload of a successful ui_attach response.
type UIAttachResult struct {
	ProtocolVersion      int             `json:"protocolVersion"`
	SessionID            string          `json:"sessionId,omitempty"`
	Version              string          `json:"version,omitempty"`
	LoadedExtensions     []string        `json:"loadedExtensions,omitempty"`
	Capabilities         UICapabilities  `json:"capabilities"`
	PreAttachDiagnostics []RpcDiagnostic `json:"preAttachDiagnostics,omitempty"`
	DroppedDiagnostics   int             `json:"droppedDiagnostics,omitempty"`
}

// ProtocolVersionUI is the ui_attach protocol version this frontend speaks.
const ProtocolVersionUI = 1

// Transport is the minimal byte-stream seam Client depends on. The sole v1
// implementation is StdioProcessTransport; Client never touches os/exec.
type Transport interface {
	io.ReadWriteCloser
}

// StderrTransport is an optional Transport capability exposing diagnostics.
type StderrTransport interface {
	Stderr() io.Reader
}

// SessionStats mirrors the get_session_stats payload: message counts, token
// totals, and accumulated cost for the active session.
type SessionStats struct {
	SessionFile       string `json:"sessionFile,omitempty"`
	SessionID         string `json:"sessionId"`
	UserMessages      int    `json:"userMessages"`
	AssistantMessages int    `json:"assistantMessages"`
	ToolCalls         int    `json:"toolCalls"`
	ToolResults       int    `json:"toolResults"`
	TotalMessages     int    `json:"totalMessages"`
	Tokens            struct {
		Input      int `json:"input"`
		Output     int `json:"output"`
		CacheRead  int `json:"cacheRead"`
		CacheWrite int `json:"cacheWrite"`
		Total      int `json:"total"`
	} `json:"tokens"`
	Cost float64 `json:"cost"`
	// ContextUsage is absent when Pi has no context figure to report.
	ContextUsage *ContextUsage `json:"contextUsage,omitempty"`
	// Footer carries footer-only facts that Pi alone knows. Absent on Pi
	// builds that predate the footer object.
	Footer *FooterStats `json:"footer,omitempty"`
}

// ContextUsage is the context-window figure for the active model. Percent is
// nil right after compaction, before the next response reports usage.
type ContextUsage struct {
	ContextWindow int      `json:"contextWindow"`
	Percent       *float64 `json:"percent"`
}

// FooterStats mirrors the footer object in the get_session_stats response.
type FooterStats struct {
	Cwd                    string           `json:"cwd"`
	GitBranch              *string          `json:"gitBranch"`
	LatestCacheHitRate     *float64         `json:"latestCacheHitRate,omitempty"`
	CompactionCount        int              `json:"compactionCount"`
	UsingSubscription      bool             `json:"usingSubscription"`
	AvailableProviderCount int              `json:"availableProviderCount"`
	RoutedModel            *RoutedModelInfo `json:"routedModel,omitempty"`
}

// RoutedModelInfo names the concrete model a virtual model routed the last
// response to.
type RoutedModelInfo struct {
	Name          string `json:"name"`
	ThinkingLevel string `json:"thinkingLevel,omitempty"`
}
