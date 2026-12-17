package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mschulkind-oss/pi-native-tui/internal/grid"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

const (
	termEnterSeq = "\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[>1u\x1b[?25l"
	termExitSeq  = "\x1b[<u\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l"
)

// AppConfig configures the native TUI application loop.
type AppConfig struct {
	Client      *rpc.Client
	In          io.Reader
	Out         io.Writer
	Columns     int
	Rows        int
	PerfLogPath string
	FrameTick   time.Duration
	ResizeCh    <-chan [2]int
}

type widgetEntry struct {
	Key       string
	Lines     []string
	Placement string
}

type overlayEntry struct {
	ID      string
	Lines   []string
	Options json.RawMessage
	Blocked *rpc.BlockedInfo
}

type dialogEntry struct {
	Request  rpc.UIRequest
	Selected int
	Input    string
}

type perfLogRecord struct {
	TimestampMs int64   `json:"ts"`
	FrameMs     float64 `json:"frameMs"`
	Bytes       int     `json:"bytes"`
}

// App owns the terminal render loop, local editor, viewport, and RPC UI host.
type App struct {
	cfg AppConfig

	mu             sync.Mutex
	cols           int
	rows           int
	vp             *viewport.State
	editor         *Editor
	headerLines    []string
	footerLines    []string
	widgets        map[string]widgetEntry
	statuses       map[string]string
	workingVisible bool
	workingMessage string
	notifyText     string
	overlays       []overlayEntry
	dialogs        []dialogEntry
	streamingText  string
	streamingStart int
	isStreaming    bool
	dirty          bool

	prevBuf         *grid.Buffer
	nextBuf         *grid.Buffer
	lastCursorValid bool
	lastCursorRow   int
	lastCursorCol   int
	lastShowCursor  bool

	sendCh  chan func()
	perfOut *os.File
}

// NewApp creates an App with the given configuration.
func NewApp(cfg AppConfig) *App {
	if cfg.Columns <= 0 {
		cfg.Columns = 80
	}
	if cfg.Rows <= 0 {
		cfg.Rows = 24
	}
	if cfg.FrameTick <= 0 {
		cfg.FrameTick = 16 * time.Millisecond
	}
	return &App{
		cfg:            cfg,
		cols:           cfg.Columns,
		rows:           cfg.Rows,
		vp:             viewport.NewState(cfg.Columns, maxInt(1, cfg.Rows-4)),
		editor:         NewEditor(),
		widgets:        make(map[string]widgetEntry),
		statuses:       make(map[string]string),
		streamingStart: -1,
		dirty:          true,
		prevBuf:        nil,
		nextBuf:        grid.NewBuffer(cfg.Columns, cfg.Rows),
		sendCh:         make(chan func(), 512),
	}
}

// AppendTranscriptLines appends lines to the transcript viewport safely.
func (a *App) AppendTranscriptLines(lines []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: lines})
	a.dirty = true
}

// ScrollViewport scrolls the transcript viewport by delta lines safely.
func (a *App) ScrollViewport(delta int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	vh := a.computeViewportHeightLocked()
	a.vp.ScrollBy(delta, vh)
	a.dirty = true
}

// ViewportSnapshot returns the current (width, scrollTop, followEnd) of the viewport.
func (a *App) ViewportSnapshot() (int, int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.vp.Width, a.vp.ScrollTop, a.vp.FollowEnd
}

// Run executes the interactive TUI loop until ctx is cancelled, input closes, or
// the user exits.
func (a *App) Run(ctx context.Context) error {
	if a.cfg.PerfLogPath != "" {
		f, err := os.OpenFile(a.cfg.PerfLogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err == nil {
			a.perfOut = f
			defer func() {
				_ = f.Close()
			}()
		}
	}

	_, _ = io.WriteString(a.cfg.Out, termEnterSeq)
	defer func() {
		_, _ = io.WriteString(a.cfg.Out, termExitSeq)
	}()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Dedicated async outbound RPC sender so backend backpressure never blocks UI frames.
	sendDone := make(chan struct{})
	go func() {
		defer close(sendDone)
		for {
			select {
			case <-runCtx.Done():
				return
			case fn := <-a.sendCh:
				if fn != nil {
					fn()
				}
			}
		}
	}()
	defer func() {
		cancel()
		<-sendDone
	}()

	// Startup handshake: viewport_resize with capabilities: { components: true, overlays: true }.
	a.mu.Lock()
	initCols, initRows := a.cols, a.rows
	a.mu.Unlock()
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendViewportResize(initCols, initRows, &rpc.UICapabilities{
				Components: true,
				Overlays:   true,
			})
		}
	})

	// Input reader goroutine.
	inCh := make(chan []byte, 64)
	go func() {
		buf := make([]byte, 4096)
		for {
			n, err := a.cfg.In.Read(buf)
			if n > 0 {
				chunk := make([]byte, n)
				copy(chunk, buf[:n])
				select {
				case inCh <- chunk:
				case <-runCtx.Done():
					return
				}
			}
			if err != nil {
				close(inCh)
				return
			}
		}
	}()

	var rpcEvents <-chan rpc.Event
	if a.cfg.Client != nil {
		rpcEvents = a.cfg.Client.Events()
	}

	ticker := time.NewTicker(a.cfg.FrameTick)
	defer ticker.Stop()

	inPaste := false
	a.renderIfDirty()

	for {
		select {
		case <-runCtx.Done():
			return nil

		case chunk, ok := <-inCh:
			if !ok {
				return nil
			}
			if quit := a.handleInputChunk(runCtx, chunk, &inPaste); quit {
				return nil
			}
			a.renderIfDirty()

		case ev, ok := <-rpcEvents:
			if !ok {
				rpcEvents = nil
				a.mu.Lock()
				a.notifyText = "Pi RPC backend disconnected"
				a.dirty = true
				a.mu.Unlock()
				continue
			}
			a.handleRPCEvent(ev)

		case sz, ok := <-a.cfg.ResizeCh:
			if ok {
				a.handleResize(sz[0], sz[1])
			}

		case <-ticker.C:
			a.renderIfDirty()
		}
	}
}

func (a *App) enqueueSend(fn func()) {
	select {
	case a.sendCh <- fn:
	default:
		// Drop if outbound queue is saturated to preserve 60 FPS UI responsiveness.
	}
}

func (a *App) handleResize(cols, rows int) {
	if cols <= 0 || rows <= 0 {
		return
	}
	a.mu.Lock()
	a.cols = cols
	a.rows = rows
	a.prevBuf = nil
	a.nextBuf.Resize(cols, rows)
	vh := a.computeViewportHeightLocked()
	a.vp.ApplyMutation(viewport.MutationResize{
		Width:          cols,
		ViewportHeight: vh,
	})
	a.dirty = true
	a.mu.Unlock()

	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendViewportResize(cols, rows, nil)
		}
	})
}

func (a *App) handleRPCEvent(ev rpc.Event) {
	if ev.Type == "extension_ui_request" && ev.UIRequest != nil {
		a.handleUIRequest(*ev.UIRequest)
		return
	}

	switch ev.Type {
	case "agent_start":
		a.mu.Lock()
		a.isStreaming = true
		a.streamingText = ""
		a.streamingStart = -1
		a.dirty = true
		a.mu.Unlock()

	case "agent_end":
		a.mu.Lock()
		a.isStreaming = false
		a.streamingText = ""
		a.streamingStart = -1
		a.dirty = true
		a.mu.Unlock()

	case "message_update":
		var payload struct {
			AssistantMessageEvent struct {
				Type  string `json:"type"`
				Delta string `json:"delta"`
			} `json:"assistantMessageEvent"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.AssistantMessageEvent.Type == "text_delta" {
			a.mu.Lock()
			if a.streamingStart < 0 {
				a.streamingStart = a.vp.LineCount()
			}
			a.streamingText += payload.AssistantMessageEvent.Delta
			wrapped := wrapLines(strings.Split(a.streamingText, "\n"), maxInt(1, a.cols))
			a.vp.ApplyMutation(viewport.MutationUpdateTail{
				ReplaceFrom: a.streamingStart,
				Lines:       wrapped,
			})
			a.dirty = true
			a.mu.Unlock()
		}

	case "tool_execution_start":
		var payload struct {
			ToolName string `json:"toolName"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ToolName != "" {
			a.AppendTranscriptLines([]string{"\x1b[2m▶ tool: " + payload.ToolName + "\x1b[0m"})
		}

	case "tool_execution_end":
		var payload struct {
			ToolName string `json:"toolName"`
			IsError  bool   `json:"isError"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ToolName != "" {
			status := "✓"
			if payload.IsError {
				status = "✗"
			}
			a.AppendTranscriptLines([]string{"\x1b[2m" + status + " tool: " + payload.ToolName + "\x1b[0m"})
		}
	}
}

func (a *App) handleUIRequest(req rpc.UIRequest) {
	a.mu.Lock()
	defer a.mu.Unlock()

	switch req.Method {
	case "setFooter":
		a.footerLines = copyStrings(req.Lines)
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.dirty = true

	case "setHeader":
		a.headerLines = copyStrings(req.Lines)
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.dirty = true

	case "setWidget":
		if len(req.WidgetLines) == 0 {
			delete(a.widgets, req.WidgetKey)
		} else {
			placement := req.WidgetPlacement
			if placement == "" {
				placement = "aboveEditor"
			}
			a.widgets[req.WidgetKey] = widgetEntry{
				Key:       req.WidgetKey,
				Lines:     copyStrings(req.WidgetLines),
				Placement: placement,
			}
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.dirty = true

	case "setStatus":
		if req.StatusText == nil || *req.StatusText == "" {
			delete(a.statuses, req.StatusKey)
		} else {
			a.statuses[req.StatusKey] = *req.StatusText
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.dirty = true

	case "setWorkingState":
		a.workingVisible = req.Visible
		a.workingMessage = req.Message
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.dirty = true

	case "set_editor_text":
		a.editor.SetText(req.Text)
		text := a.editor.Text()
		a.dirty = true
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})

	case "notify":
		a.notifyText = req.Message
		a.dirty = true

	case "custom_overlay_open":
		entry := overlayEntry{
			ID:      req.ID,
			Lines:   copyStrings(req.Lines),
			Options: req.OverlayOptions,
			Blocked: req.Blocked,
		}
		replaced := false
		for i := range a.overlays {
			if a.overlays[i].ID == req.ID {
				a.overlays[i] = entry
				replaced = true
				break
			}
		}
		if !replaced {
			a.overlays = append(a.overlays, entry)
		}
		a.dirty = true

	case "custom_overlay_update":
		for i := range a.overlays {
			if a.overlays[i].ID == req.ID {
				a.overlays[i].Lines = copyStrings(req.Lines)
				if len(req.OverlayOptions) > 0 {
					a.overlays[i].Options = req.OverlayOptions
				}
				a.overlays[i].Blocked = req.Blocked
				break
			}
		}
		a.dirty = true

	case "custom_overlay_close":
		if req.ID == "" && len(a.overlays) > 0 {
			a.overlays = a.overlays[:len(a.overlays)-1]
		} else {
			filtered := a.overlays[:0]
			for _, ov := range a.overlays {
				if ov.ID != req.ID {
					filtered = append(filtered, ov)
				}
			}
			a.overlays = filtered
		}
		a.dirty = true

	case "select", "confirm", "input", "editor":
		a.dialogs = append(a.dialogs, dialogEntry{
			Request: req,
			Input:   req.Prefill,
		})
		a.dirty = true
	}
}

func (a *App) handleInputChunk(ctx context.Context, chunk []byte, inPaste *bool) bool {
	tokens := parseInputTokens(chunk, inPaste)
	for _, tok := range tokens {
		a.mu.Lock()
		hasDialog := len(a.dialogs) > 0
		hasOverlay := len(a.overlays) > 0
		var activeOverlayID string
		if hasOverlay {
			activeOverlayID = a.overlays[len(a.overlays)-1].ID
		}
		a.mu.Unlock()

		if hasDialog {
			a.handleDialogToken(tok)
			continue
		}

		if hasOverlay {
			raw := tok.raw
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendOverlayInput(activeOverlayID, raw)
				}
			})
			continue
		}

		if quit := a.handleEditorToken(ctx, tok); quit {
			return true
		}
	}
	return false
}

func (a *App) handleDialogToken(tok inputToken) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.dialogs) == 0 {
		return
	}
	d := &a.dialogs[len(a.dialogs)-1]
	req := d.Request

	closeDialog := func(send func()) {
		a.dialogs = a.dialogs[:len(a.dialogs)-1]
		a.dirty = true
		a.enqueueSend(send)
	}

	if tok.kind == tokEsc || tok.kind == tokCtrlC {
		id := req.ID
		closeDialog(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendUIResponseCancelled(id)
			}
		})
		return
	}

	switch req.Method {
	case "confirm":
		switch tok.kind {
		case tokEnter:
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, true)
				}
			})
		case tokText:
			lower := strings.ToLower(tok.text)
			if lower == "y" || lower == "n" {
				id := req.ID
				confirmed := lower == "y"
				closeDialog(func() {
					if a.cfg.Client != nil {
						_ = a.cfg.Client.SendUIResponseConfirmed(id, confirmed)
					}
				})
			}
		}

	case "select":
		switch tok.kind {
		case tokUp:
			if d.Selected > 0 {
				d.Selected--
				a.dirty = true
			}
		case tokDown:
			if d.Selected+1 < len(req.Options) {
				d.Selected++
				a.dirty = true
			}
		case tokEnter:
			if len(req.Options) > 0 {
				val := req.Options[d.Selected]
				id := req.ID
				closeDialog(func() {
					if a.cfg.Client != nil {
						_ = a.cfg.Client.SendUIResponseValue(id, val)
					}
				})
			}
		}

	case "input", "editor":
		switch tok.kind {
		case tokEnter:
			val := d.Input
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseValue(id, val)
				}
			})
		case tokBackspace:
			if len(d.Input) > 0 {
				_, size := utf8.DecodeLastRuneInString(d.Input)
				d.Input = d.Input[:len(d.Input)-size]
				a.dirty = true
			}
		case tokText:
			d.Input += tok.text
			a.dirty = true
		}
	}
}

func (a *App) handleEditorToken(ctx context.Context, tok inputToken) bool {
	a.mu.Lock()
	editorChanged := false

	switch tok.kind {
	case tokCtrlC:
		if !a.editor.IsEmpty() {
			a.editor.Clear()
			editorChanged = true
		} else if a.isStreaming {
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_, _ = a.cfg.Client.Call(ctx, "abort", nil)
				}
			})
			return false
		} else {
			a.mu.Unlock()
			return true
		}

	case tokCtrlD:
		if a.editor.IsEmpty() {
			a.mu.Unlock()
			return true
		}

	case tokWheelUp:
		a.vp.ScrollBy(-3, a.computeViewportHeightLocked())
		a.dirty = true

	case tokWheelDown:
		a.vp.ScrollBy(3, a.computeViewportHeightLocked())
		a.dirty = true

	case tokPageUp:
		step := maxInt(1, a.computeViewportHeightLocked()-2)
		a.vp.ScrollBy(-step, a.computeViewportHeightLocked())
		a.dirty = true

	case tokPageDown:
		step := maxInt(1, a.computeViewportHeightLocked()-2)
		a.vp.ScrollBy(step, a.computeViewportHeightLocked())
		a.dirty = true

	case tokEnter:
		if !a.editor.IsEmpty() {
			msg := a.editor.Text()
			a.editor.Clear()
			editorChanged = true
			a.appendUserPromptLocked(msg)
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_, _ = a.cfg.Client.Call(ctx, "prompt", map[string]any{"message": msg})
				}
			})
		}

	case tokNewline:
		a.editor.InsertNewline()
		editorChanged = true

	case tokBackspace:
		a.editor.Backspace()
		editorChanged = true

	case tokDelete:
		a.editor.Delete()
		editorChanged = true

	case tokLeft:
		a.editor.MoveLeft()
		a.dirty = true

	case tokRight:
		a.editor.MoveRight()
		a.dirty = true

	case tokUp:
		a.editor.MoveUp()
		a.dirty = true

	case tokDown:
		a.editor.MoveDown()
		a.dirty = true

	case tokHome:
		a.editor.MoveHome()
		a.dirty = true

	case tokEnd:
		if !a.vp.FollowEnd && a.editor.IsEmpty() {
			a.vp.ScrollToEnd(a.computeViewportHeightLocked())
			a.dirty = true
		} else {
			a.editor.MoveEnd()
			a.dirty = true
		}

	case tokText:
		a.editor.InsertText(tok.text)
		editorChanged = true
	}

	if editorChanged {
		a.dirty = true
		text := a.editor.Text()
		a.mu.Unlock()
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})
		return false
	}

	a.mu.Unlock()
	return false
}

// helper on viewport to keep App clean
func (a *App) appendUserPromptLocked(msg string) {
	lines := strings.Split(msg, "\n")
	out := make([]string, len(lines))
	for i, l := range lines {
		if i == 0 {
			out[i] = "\x1b[1m> " + l + "\x1b[0m"
		} else {
			out[i] = "\x1b[1m  " + l + "\x1b[0m"
		}
	}
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
}

func (a *App) renderIfDirty() {
	a.mu.Lock()
	if !a.dirty {
		a.mu.Unlock()
		return
	}
	a.dirty = false

	start := time.Now()
	cursorRow, cursorCol, showCursor := a.composeFrameLocked()
	ansi := grid.RenderANSI(a.prevBuf, a.nextBuf)
	if a.prevBuf == nil || a.prevBuf.Width != a.nextBuf.Width || a.prevBuf.Height != a.nextBuf.Height {
		a.prevBuf = grid.NewBuffer(a.nextBuf.Width, a.nextBuf.Height)
	}
	copy(a.prevBuf.Cells, a.nextBuf.Cells)
	cursorChanged := !a.lastCursorValid ||
		a.lastCursorRow != cursorRow ||
		a.lastCursorCol != cursorCol ||
		a.lastShowCursor != showCursor
	a.lastCursorValid = true
	a.lastCursorRow = cursorRow
	a.lastCursorCol = cursorCol
	a.lastShowCursor = showCursor
	a.mu.Unlock()

	if len(ansi) == 0 && !cursorChanged {
		return
	}

	var frameBuf []byte
	frameBuf = append(frameBuf, ansi...)
	if showCursor {
		frameBuf = append(frameBuf, fmt.Sprintf("\x1b[%d;%dH\x1b[?25h", cursorRow+1, cursorCol+1)...)
	} else {
		frameBuf = append(frameBuf, "\x1b[?25l"...)
	}

	_, _ = a.cfg.Out.Write(frameBuf)

	if a.perfOut != nil {
		rec := perfLogRecord{
			TimestampMs: time.Now().UnixMilli(),
			FrameMs:     float64(time.Since(start).Microseconds()) / 1000.0,
			Bytes:       len(frameBuf),
		}
		if line, err := json.Marshal(rec); err == nil {
			line = append(line, '\n')
			_, _ = a.perfOut.Write(line)
		}
	}
}

func (a *App) computeViewportHeightLocked() int {
	above, below := a.collectWidgetsLocked()
	editorLines := a.visibleEditorLinesLocked()
	used := len(a.headerLines) + len(above) + len(below) + len(a.footerLines) + len(editorLines) + 1 // +1 for separator
	if a.workingVisible {
		used++
	}
	if len(a.statuses) > 0 {
		used++
	}
	if a.notifyText != "" {
		used++
	}
	return maxInt(1, a.rows-used)
}

func (a *App) visibleEditorLinesLocked() []string {
	lines := a.editor.Lines()
	if len(lines) > 5 {
		lines = lines[len(lines)-5:]
	}
	return lines
}

func (a *App) collectWidgetsLocked() (above []string, below []string) {
	keys := make([]string, 0, len(a.widgets))
	for k := range a.widgets {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		w := a.widgets[k]
		if w.Placement == "belowEditor" {
			below = append(below, w.Lines...)
		} else {
			above = append(above, w.Lines...)
		}
	}
	return above, below
}

func (a *App) composeFrameLocked() (cursorRow int, cursorCol int, showCursor bool) {
	a.nextBuf.Clear()
	y := 0
	drawRow := func(text string, style grid.Style) {
		if y >= a.rows {
			return
		}
		a.nextBuf.DrawText(0, y, text, style)
		y++
	}

	// 1. Header
	for _, l := range a.headerLines {
		drawRow(l, grid.Style{})
	}

	// 2. Transcript viewport
	vh := a.computeViewportHeightLocked()
	for _, l := range a.vp.VisibleSlice(vh) {
		drawRow(l, grid.Style{})
	}
	// Pad remaining viewport rows if transcript is shorter than vh.
	for y < len(a.headerLines)+vh && y < a.rows {
		y++
	}

	// 3. Above-editor widgets
	above, below := a.collectWidgetsLocked()
	for _, l := range above {
		drawRow(l, grid.Style{})
	}

	// 4. Working state / notification
	if a.workingVisible {
		msg := a.workingMessage
		if msg == "" {
			msg = "Working..."
		}
		drawRow("⠋ "+msg, grid.Style{Attrs: grid.AttrDim})
	}
	if a.notifyText != "" {
		drawRow(a.notifyText, grid.Style{Attrs: grid.AttrBold})
	}

	// 5. Separator + local editor
	drawRow(strings.Repeat("─", a.cols), grid.Style{Attrs: grid.AttrDim})
	edLines := a.editor.Lines()
	startIdx := 0
	if len(edLines) > 5 {
		startIdx = len(edLines) - 5
	}
	edTopY := y
	for i := startIdx; i < len(edLines); i++ {
		prefix := "  "
		if i == 0 {
			prefix = "> "
		}
		drawRow(prefix+edLines[i], grid.Style{})
	}
	edRow, edCol := a.editor.Cursor()
	cursorRow = edTopY + (edRow - startIdx)
	if cursorRow >= a.rows {
		cursorRow = a.rows - 1
	}
	cursorCol = minInt(a.cols-1, 2+edCol)
	showCursor = len(a.overlays) == 0 && len(a.dialogs) == 0

	// 6. Below-editor widgets + statuses
	for _, l := range below {
		drawRow(l, grid.Style{})
	}
	if len(a.statuses) > 0 {
		keys := make([]string, 0, len(a.statuses))
		for k := range a.statuses {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, a.statuses[k])
		}
		drawRow(strings.Join(parts, " | "), grid.Style{Attrs: grid.AttrDim})
	}

	// 7. Footer
	for _, l := range a.footerLines {
		drawRow(l, grid.Style{})
	}

	// 8. Remote overlays, with dialogs rendered on top (matches handleInputChunk precedence).
	if len(a.overlays) > 0 {
		ov := a.overlays[len(a.overlays)-1]
		a.drawBoxLocked(ov.Lines, ov.Blocked)
	}
	if len(a.dialogs) > 0 {
		d := a.dialogs[len(a.dialogs)-1]
		a.drawDialogLocked(d)
	}

	return cursorRow, cursorCol, showCursor
}

func (a *App) drawBoxLocked(lines []string, blocked *rpc.BlockedInfo) {
	content := make([]string, 0, len(lines)+2)
	if blocked != nil && blocked.Message != "" {
		content = append(content, "["+blocked.Kind+"] "+blocked.Message)
	}
	content = append(content, lines...)
	if len(content) == 0 {
		content = []string{""}
	}

	maxW := 20
	for _, l := range content {
		if w := grid.VisibleWidth(l); w > maxW {
			maxW = w
		}
	}
	boxW := minInt(a.cols-2, maxW+4)
	if boxW < 4 {
		return
	}
	boxH := minInt(a.rows-2, len(content)+2)
	if boxH < 3 {
		return
	}
	startX := maxInt(0, (a.cols-boxW)/2)
	startY := maxInt(0, (a.rows-boxH)/2)

	style := grid.Style{}
	a.nextBuf.DrawText(startX, startY, "┌"+strings.Repeat("─", boxW-2)+"┐", style)
	for i := 0; i < boxH-2; i++ {
		rowY := startY + 1 + i
		a.nextBuf.DrawText(startX, rowY, "│"+strings.Repeat(" ", boxW-2)+"│", style)
		if i < len(content) {
			a.nextBuf.DrawText(startX+2, rowY, content[i], style)
		}
	}
	a.nextBuf.DrawText(startX, startY+boxH-1, "└"+strings.Repeat("─", boxW-2)+"┘", style)
}

func (a *App) drawDialogLocked(d dialogEntry) {
	var lines []string
	if d.Request.Title != "" {
		lines = append(lines, d.Request.Title)
	}
	if d.Request.Message != "" {
		lines = append(lines, d.Request.Message)
	}
	switch d.Request.Method {
	case "select":
		for i, opt := range d.Request.Options {
			prefix := "  "
			if i == d.Selected {
				prefix = "> "
			}
			lines = append(lines, prefix+opt)
		}
	case "confirm":
		lines = append(lines, "[y] Yes  [n] No  (Enter=Yes, Esc=Cancel)")
	case "input", "editor":
		lines = append(lines, "> "+d.Input)
	}
	a.drawBoxLocked(lines, nil)
}

// --- Input token parser ---

type tokenKind int

const (
	tokText tokenKind = iota
	tokEnter
	tokNewline
	tokBackspace
	tokDelete
	tokUp
	tokDown
	tokLeft
	tokRight
	tokHome
	tokEnd
	tokPageUp
	tokPageDown
	tokWheelUp
	tokWheelDown
	tokCtrlC
	tokCtrlD
	tokEsc
)

type inputToken struct {
	kind tokenKind
	text string
	raw  string
}

func parseInputTokens(data []byte, inPaste *bool) []inputToken {
	var out []inputToken
	i := 0
	for i < len(data) {
		if data[i] == '\x1b' {
			// Bracketed paste start/end
			if strings.HasPrefix(string(data[i:]), "\x1b[200~") {
				*inPaste = true
				i += 6
				continue
			}
			if strings.HasPrefix(string(data[i:]), "\x1b[201~") {
				*inPaste = false
				i += 6
				continue
			}
			if i+1 < len(data) && data[i+1] == '[' {
				end := -1
				for j := i + 2; j < len(data); j++ {
					if data[j] >= 0x40 && data[j] <= 0x7e {
						end = j
						break
					}
				}
				if end != -1 {
					seq := string(data[i : end+1])
					out = append(out, parseCSIToken(seq))
					i = end + 1
					continue
				}
			}
			if i+1 < len(data) && data[i+1] == '\r' {
				out = append(out, inputToken{kind: tokNewline, raw: "\x1b\r"})
				i += 2
				continue
			}
			out = append(out, inputToken{kind: tokEsc, raw: "\x1b"})
			i++
			continue
		}

		b := data[i]
		switch b {
		case 0x03:
			out = append(out, inputToken{kind: tokCtrlC, raw: string(b)})
			i++
		case 0x04:
			out = append(out, inputToken{kind: tokCtrlD, raw: string(b)})
			i++
		case '\r', '\n':
			if *inPaste {
				out = append(out, inputToken{kind: tokNewline, raw: string(b)})
			} else {
				out = append(out, inputToken{kind: tokEnter, raw: string(b)})
			}
			i++
		case 0x7f, 0x08:
			out = append(out, inputToken{kind: tokBackspace, raw: string(b)})
			i++
		default:
			r, size := utf8.DecodeRune(data[i:])
			if r == utf8.RuneError && size == 1 {
				i++
				continue
			}
			s := string(data[i : i+size])
			out = append(out, inputToken{kind: tokText, text: s, raw: s})
			i += size
		}
	}
	return out
}

func parseCSIToken(seq string) inputToken {
	body := seq[2 : len(seq)-1]
	final := seq[len(seq)-1]

	// SGR mouse wheel: \x1b[<64;col;rowM or \x1b[<65;col;rowM
	if strings.HasPrefix(body, "<") && (final == 'M' || final == 'm') {
		parts := strings.Split(body[1:], ";")
		if len(parts) >= 1 {
			btn, _ := strconv.Atoi(parts[0])
			if btn == 64 {
				return inputToken{kind: tokWheelUp, raw: seq}
			}
			if btn == 65 {
				return inputToken{kind: tokWheelDown, raw: seq}
			}
		}
	}

	// Kitty CSI-u: \x1b[13u (Enter) or \x1b[13;2u (Shift+Enter)
	if final == 'u' {
		parts := strings.Split(body, ";")
		cp, _ := strconv.Atoi(parts[0])
		mods := 1
		if len(parts) > 1 {
			if m, err := strconv.Atoi(parts[1]); err == nil {
				mods = m
			}
		}
		if cp == 13 {
			if mods > 1 {
				return inputToken{kind: tokNewline, raw: seq}
			}
			return inputToken{kind: tokEnter, raw: seq}
		}
		if cp == 27 {
			return inputToken{kind: tokEsc, raw: seq}
		}
		if cp == 127 {
			return inputToken{kind: tokBackspace, raw: seq}
		}
		if cp >= 32 {
			r := rune(cp)
			return inputToken{kind: tokText, text: string(r), raw: seq}
		}
	}

	switch seq {
	case "\x1b[A":
		return inputToken{kind: tokUp, raw: seq}
	case "\x1b[B":
		return inputToken{kind: tokDown, raw: seq}
	case "\x1b[C":
		return inputToken{kind: tokRight, raw: seq}
	case "\x1b[D":
		return inputToken{kind: tokLeft, raw: seq}
	case "\x1b[H", "\x1b[1~":
		return inputToken{kind: tokHome, raw: seq}
	case "\x1b[F", "\x1b[4~":
		return inputToken{kind: tokEnd, raw: seq}
	case "\x1b[3~":
		return inputToken{kind: tokDelete, raw: seq}
	case "\x1b[5~":
		return inputToken{kind: tokPageUp, raw: seq}
	case "\x1b[6~":
		return inputToken{kind: tokPageDown, raw: seq}
	default:
		return inputToken{kind: tokText, raw: seq}
	}
}

func wrapLines(lines []string, width int) []string {
	if width <= 0 {
		return lines
	}
	var out []string
	for _, l := range lines {
		if grid.VisibleWidth(l) <= width {
			out = append(out, l)
			continue
		}
		// Simple rune-level wrap for long plain text lines.
		var cur strings.Builder
		w := 0
		for _, r := range l {
			rw := grid.GraphemeWidth(string(r))
			if w+rw > width && cur.Len() > 0 {
				out = append(out, cur.String())
				cur.Reset()
				w = 0
			}
			cur.WriteRune(r)
			w += rw
		}
		if cur.Len() > 0 {
			out = append(out, cur.String())
		}
	}
	return out
}

func copyStrings(src []string) []string {
	if src == nil {
		return nil
	}
	out := make([]string, len(src))
	copy(out, src)
	return out
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
