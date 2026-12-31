package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"reflect"
	"sync"
	"sync/atomic"
	"time"
)

// MaxLineBytes bounds a single NDJSON frame read from the backend (256 MiB) so
// multi-day full-branch transcript hydration responses are never dropped.
const MaxLineBytes = 256 << 20

const eventBufferSize = 1024

// ErrClosed is returned when an operation is attempted on a closed Client.
var ErrClosed = errors.New("rpc client closed")

// Client manages an NDJSON RPC stream with a Pi backend.
type Client struct {
	r io.Reader
	w io.Writer

	cmd       *exec.Cmd
	closers   []io.Closer
	closeOnce sync.Once
	stderrWG  sync.WaitGroup

	wLock sync.Mutex

	mu      sync.Mutex
	closed  bool
	nextID  uint64
	pending map[string]chan Response

	events chan Event
	done   chan struct{}

	droppedEvents  atomic.Int64
	malformedLines atomic.Int64
	oversizedLines atomic.Int64

	logMu sync.RWMutex
	logFn func(event string, fields map[string]any)
}

// SetDebugLogger registers an optional callback for RPC diagnostics (calls,
// responses, and child stderr lines). Passing nil disables logging.
func (c *Client) SetDebugLogger(fn func(event string, fields map[string]any)) {
	c.logMu.Lock()
	c.logFn = fn
	c.logMu.Unlock()
}

func (c *Client) logEvent(event string, fields map[string]any) {
	c.logMu.RLock()
	fn := c.logFn
	c.logMu.RUnlock()
	if fn != nil {
		fn(event, fields)
	}
}

// NewClient creates a Client over an existing reader/writer pair and starts its
// background read loop.
func NewClient(r io.Reader, w io.Writer) *Client {
	c := &Client{
		r:       r,
		w:       w,
		pending: make(map[string]chan Response),
		events:  make(chan Event, eventBufferSize),
		done:    make(chan struct{}),
	}
	var rc io.Closer
	if c1, ok := r.(io.Closer); ok {
		rc = c1
		c.closers = append(c.closers, rc)
	}
	if wc, ok := w.(io.Closer); ok {
		if rc == nil || !sameCloser(rc, wc) {
			c.closers = append(c.closers, wc)
		}
	}
	go c.readLoop()
	return c
}

func sameCloser(a, b io.Closer) bool {
	ta, tb := reflect.TypeOf(a), reflect.TypeOf(b)
	return ta == tb && ta.Comparable() && a == b
}

// StartProcess spawns a Pi subprocess and returns a connected Client.
func StartProcess(ctx context.Context, name string, args ...string) (*Client, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, fmt.Errorf("start process: %w", err)
	}
	t := &StdioProcessTransport{cmd: cmd, stdin: stdin, stdout: stdout, stderr: stderr}
	c := NewClientTransport(t)
	c.cmd = cmd
	c.stderrWG.Add(1)
	go func() {
		defer c.stderrWG.Done()
		defer stderr.Close()
		scanner := bufio.NewScanner(t.Stderr())
		scanner.Buffer(make([]byte, 0, 16*1024), 256*1024)
		for scanner.Scan() {
			line := scanner.Text()
			if line != "" {
				c.logEvent("rpc_stderr", map[string]any{"line": line})
			}
		}
	}()
	return c, nil
}

// Events returns the non-blocking channel of asynchronous backend events.
// The channel is closed when the backend stream reaches EOF or Close is called.
func (c *Client) Events() <-chan Event {
	return c.events
}

// Done is closed when the background read loop has exited.
func (c *Client) Done() <-chan struct{} {
	return c.done
}

// DroppedEvents returns the count of events dropped because the consumer
// channel was full.
func (c *Client) DroppedEvents() int64 {
	return c.droppedEvents.Load()
}

// MalformedLines returns the count of non-JSON lines skipped by the reader.
func (c *Client) MalformedLines() int64 {
	return c.malformedLines.Load()
}

// OversizedLines returns the count of lines exceeding MaxLineBytes that were skipped.
func (c *Client) OversizedLines() int64 {
	return c.oversizedLines.Load()
}

// Send serializes v as a single NDJSON line and writes it to the backend.
func (c *Client) Send(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	c.wLock.Lock()
	defer c.wLock.Unlock()

	c.mu.Lock()
	isClosed := c.closed
	c.mu.Unlock()
	if isClosed {
		return ErrClosed
	}

	_, err = c.w.Write(payload)
	return err
}

// Call sends an RPC command with a generated correlation ID and waits for its
// matching response or context cancellation.
func (c *Client) Call(ctx context.Context, command string, params map[string]any) (Response, error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return Response{}, ErrClosed
	}
	c.nextID++
	id := fmt.Sprintf("req-%d", c.nextID)
	ch := make(chan Response, 1)
	c.pending[id] = ch
	c.mu.Unlock()

	cleanup := func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}

	msg := make(map[string]any, len(params)+2)
	for k, v := range params {
		msg[k] = v
	}
	msg["id"] = id
	msg["type"] = command

	start := time.Now()
	c.logEvent("rpc_call", map[string]any{"id": id, "command": command})
	if err := c.Send(msg); err != nil {
		cleanup()
		c.logEvent("rpc_call_error", map[string]any{"id": id, "command": command, "error": err.Error()})
		return Response{}, err
	}

	select {
	case resp, ok := <-ch:
		if !ok {
			return Response{}, ErrClosed
		}
		fields := map[string]any{
			"id":          id,
			"command":     command,
			"success":     resp.Success,
			"duration_ms": time.Since(start).Milliseconds(),
		}
		if resp.Error != "" {
			fields["error"] = resp.Error
		}
		c.logEvent("rpc_response", fields)
		return resp, nil
	case <-ctx.Done():
		cleanup()
		c.logEvent("rpc_call_error", map[string]any{"id": id, "command": command, "error": ctx.Err().Error()})
		return Response{}, ctx.Err()
	case <-c.done:
		cleanup()
		return Response{}, ErrClosed
	}
}

// SendViewportResize sends a viewport_resize frontend event with optional
// uiCapabilities (required on startup, optional on subsequent resizes).
func (c *Client) SendViewportResize(cols, rows int, caps *UICapabilities) error {
	msg := struct {
		Type         string          `json:"type"`
		Columns      int             `json:"columns"`
		Rows         int             `json:"rows"`
		Capabilities *UICapabilities `json:"capabilities,omitempty"`
	}{
		Type:         "viewport_resize",
		Columns:      cols,
		Rows:         rows,
		Capabilities: caps,
	}
	return c.Send(msg)
}

// SendEditorState pushes the current local editor text snapshot to Pi.
func (c *Client) SendEditorState(text string) error {
	return c.Send(struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}{
		Type: "editor_state",
		Text: text,
	})
}

// SendOverlayInput forwards raw terminal input to an active remote overlay.
func (c *Client) SendOverlayInput(id, data string) error {
	return c.Send(struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		Data string `json:"data"`
	}{
		Type: "overlay_input",
		ID:   id,
		Data: data,
	})
}

// SendTerminalInput forwards raw terminal input to extension terminal listeners.
func (c *Client) SendTerminalInput(data string) error {
	return c.Send(struct {
		Type string `json:"type"`
		Data string `json:"data"`
	}{
		Type: "terminal_input",
		Data: data,
	})
}

// SendUIResponseValue answers a select/input/editor extension_ui_request.
func (c *Client) SendUIResponseValue(id, value string) error {
	return c.Send(struct {
		Type  string `json:"type"`
		ID    string `json:"id"`
		Value string `json:"value"`
	}{
		Type:  "extension_ui_response",
		ID:    id,
		Value: value,
	})
}

// SendUIResponseConfirmed answers a confirm extension_ui_request.
func (c *Client) SendUIResponseConfirmed(id string, confirmed bool) error {
	return c.Send(struct {
		Type      string `json:"type"`
		ID        string `json:"id"`
		Confirmed bool   `json:"confirmed"`
	}{
		Type:      "extension_ui_response",
		ID:        id,
		Confirmed: confirmed,
	})
}

// SendUIResponseCancelled cancels an active extension_ui_request.
func (c *Client) SendUIResponseCancelled(id string) error {
	return c.Send(struct {
		Type      string `json:"type"`
		ID        string `json:"id"`
		Cancelled bool   `json:"cancelled"`
	}{
		Type:      "extension_ui_response",
		ID:        id,
		Cancelled: true,
	})
}

// SendSemanticAction emits a semantic_action frontend event to Pi.
func (c *Client) SendSemanticAction(id, surfaceKey, actionID, targetID string, payload any) error {
	return c.Send(struct {
		Type       string `json:"type"`
		ID         string `json:"id,omitempty"`
		SurfaceKey string `json:"surfaceKey"`
		ActionID   string `json:"actionId"`
		TargetID   string `json:"targetId,omitempty"`
		Payload    any    `json:"payload,omitempty"`
	}{
		Type:       "semantic_action",
		ID:         id,
		SurfaceKey: surfaceKey,
		ActionID:   actionID,
		TargetID:   targetID,
		Payload:    payload,
	})
}

// Close shuts down the client, closes underlying streams, and waits for the
// read loop (and subprocess, if any) to finish.
func (c *Client) Close() error {
	var firstErr error
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.mu.Unlock()

		for _, cl := range c.closers {
			if err := cl.Close(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		<-c.done
		c.stderrWG.Wait()
		if c.cmd != nil {
			if err := c.cmd.Wait(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	})
	return firstErr
}

func (c *Client) readLoop() {
	defer func() {
		c.mu.Lock()
		c.closed = true
		for id, ch := range c.pending {
			close(ch)
			delete(c.pending, id)
		}
		c.mu.Unlock()
		close(c.events)
		close(c.done)
	}()

	br := bufio.NewReaderSize(c.r, 64*1024)
	for {
		line, oversized, err := readLineBounded(br, MaxLineBytes)
		if oversized {
			c.oversizedLines.Add(1)
			if err != nil {
				return
			}
			continue
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			c.dispatchLine(trimmed)
		}
		if err != nil {
			return
		}
	}
}

func (c *Client) dispatchLine(line []byte) {
	var header struct {
		Type string `json:"type"`
		ID   string `json:"id"`
	}
	if err := json.Unmarshal(line, &header); err != nil || header.Type == "" {
		c.malformedLines.Add(1)
		return
	}

	if header.Type == "response" && header.ID != "" {
		var resp Response
		if err := json.Unmarshal(line, &resp); err != nil {
			c.malformedLines.Add(1)
			return
		}
		c.mu.Lock()
		ch, ok := c.pending[header.ID]
		if ok {
			delete(c.pending, header.ID)
		}
		c.mu.Unlock()
		if ok {
			ch <- resp
			close(ch)
		}
		return
	}

	rawCopy := make([]byte, len(line))
	copy(rawCopy, line)
	ev := Event{
		Type: header.Type,
		Raw:  rawCopy,
	}
	switch header.Type {
	case "ui_flush":
		var f UIFlush
		if err := json.Unmarshal(line, &f); err != nil {
			c.malformedLines.Add(1)
			return
		}
		ev.Flush = &f
	case "semantic_dialog_open", "semantic_dialog_update", "semantic_dialog_close":
		var d SemanticDialogFrame
		if err := json.Unmarshal(line, &d); err != nil {
			c.malformedLines.Add(1)
			return
		}
		ev.Dialog = &d
	}
	if header.Type == "extension_ui_request" {
		var req UIRequest
		if err := json.Unmarshal(line, &req); err != nil {
			c.malformedLines.Add(1)
			return
		}
		ev.UIRequest = &req
	}

	select {
	case c.events <- ev:
	default:
		// Non-blocking send ensures a slow UI consumer never stalls backend reads.
		c.droppedEvents.Add(1)
	}
}

func readLineBounded(br *bufio.Reader, limit int) (line []byte, oversized bool, err error) {
	for {
		frag, readErr := br.ReadSlice('\n')
		if len(line)+len(frag) > limit {
			// Drain until newline or EOF so subsequent lines stay aligned.
			for readErr == bufio.ErrBufferFull {
				_, readErr = br.ReadSlice('\n')
			}
			return nil, true, readErr
		}
		line = append(line, frag...)
		if readErr != bufio.ErrBufferFull {
			return line, false, readErr
		}
	}
}

// UIAttach performs the ui_attach handshake (protocolVersion 1), reporting the
// viewport and frontend capabilities. It returns the server's attach result,
// including any pre-attach diagnostics. A server without ui_attach replies
// with an unknown-command error; callers fall back to viewport_resize.
func (c *Client) UIAttach(ctx context.Context, cols, rows int, caps UICapabilities) (UIAttachResult, error) {
	resp, err := c.Call(ctx, "ui_attach", map[string]any{
		"protocolVersion": ProtocolVersionUI,
		"columns":         cols,
		"rows":            rows,
		"capabilities":    caps,
	})
	if err != nil {
		return UIAttachResult{}, err
	}
	if !resp.Success {
		return UIAttachResult{}, fmt.Errorf("ui_attach failed: %s", resp.Error)
	}
	var out UIAttachResult
	if len(resp.Data) > 0 {
		if err := json.Unmarshal(resp.Data, &out); err != nil {
			return UIAttachResult{}, fmt.Errorf("decode ui_attach: %w", err)
		}
	}
	return out, nil
}

// UIDetach sends a clean ui_detach so Pi pauses UI emissions until re-attach.
func (c *Client) UIDetach() error {
	return c.Send(struct {
		Type string `json:"type"`
	}{Type: "ui_detach"})
}

// UIResync requests a full snapshot replay terminated by a ui_flush. It is
// sent on sequence gaps or dropped inbound events.
func (c *Client) UIResync() error {
	return c.Send(struct {
		Type string `json:"type"`
	}{Type: "ui_resync"})
}

// SendSemanticDialogResult resolves a blocking semantic dialog in Pi. When
// cancelled is true the value is omitted and Pi resolves the Promise to undefined.
func (c *Client) SendSemanticDialogResult(id, key string, cancelled bool, value any) error {
	if cancelled {
		value = nil
	}
	return c.Send(struct {
		Type string `json:"type"`
		SemanticDialogResult
	}{
		Type: "semantic_dialog_result",
		SemanticDialogResult: SemanticDialogResult{
			ID:        id,
			Key:       key,
			Cancelled: cancelled,
			Value:     value,
		},
	})
}
