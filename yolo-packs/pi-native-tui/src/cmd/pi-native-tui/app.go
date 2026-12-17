package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/charmbracelet/x/term"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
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

type rpcEventMsg struct {
	ev rpc.Event
}

type rpcDisconnectedMsg struct{}
type stdinEOFMsg struct{}
type refreshMsg struct{}

// App owns the Bubble Tea v2 program, O(1) transcript viewport, soft-wrapping
// local editor, and RPC UI host.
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
	runCtx         context.Context

	sendCh chan func()
	prog   *tea.Program

	perfMu      sync.Mutex
	perfOut     *os.File
	lastViewDur time.Duration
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
		editor:         NewEditor(cfg.Columns),
		widgets:        make(map[string]widgetEntry),
		statuses:       make(map[string]string),
		streamingStart: -1,
		sendCh:         make(chan func(), 512),
	}
}

// AppendTranscriptLines appends lines to the transcript viewport safely.
func (a *App) AppendTranscriptLines(lines []string) {
	a.mu.Lock()
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: lines})
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(refreshMsg{})
	}
}

// ScrollViewport scrolls the transcript viewport by delta lines safely.
func (a *App) ScrollViewport(delta int) {
	a.mu.Lock()
	vh := a.computeViewportHeightLocked()
	a.vp.ScrollBy(delta, vh)
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(refreshMsg{})
	}
}

// ViewportSnapshot returns the current (width, scrollTop, followEnd) of the viewport.
func (a *App) ViewportSnapshot() (int, int, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.vp.Width, a.vp.ScrollTop, a.vp.FollowEnd
}

// Run executes the interactive Bubble Tea v2 TUI loop until ctx is cancelled,
// input closes, or the user exits.
func (a *App) Run(ctx context.Context) error {
	if a.cfg.PerfLogPath != "" {
		f, err := os.OpenFile(a.cfg.PerfLogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err == nil {
			a.perfMu.Lock()
			a.perfOut = f
			a.perfMu.Unlock()
			defer func() {
				a.perfMu.Lock()
				a.perfOut = nil
				a.perfMu.Unlock()
				_ = f.Close()
			}()
		}
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	a.mu.Lock()
	a.runCtx = runCtx
	initCols, initRows := a.cols, a.rows
	a.mu.Unlock()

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
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendViewportResize(initCols, initRows, &rpc.UICapabilities{
				Components: true,
				Overlays:   true,
			})
		}
	})

	inReader := a.cfg.In
	var eofWrap *eofNotifyReader
	if inReader != nil && !isTerminalReader(inReader) {
		eofWrap = &eofNotifyReader{r: inReader}
		inReader = eofWrap
	}

	outWriter := a.cfg.Out
	if outWriter != nil && a.cfg.PerfLogPath != "" {
		outWriter = &perfWriter{app: a, out: outWriter}
	}

	fps := 60
	if a.cfg.FrameTick > 0 {
		fps = maxInt(1, minInt(120, int(time.Second/a.cfg.FrameTick)))
	}

	prog := tea.NewProgram(
		a,
		tea.WithInput(inReader),
		tea.WithOutput(outWriter),
		tea.WithWindowSize(initCols, initRows),
		tea.WithContext(runCtx),
		tea.WithFPS(fps),
		tea.WithoutSignalHandler(),
	)

	a.mu.Lock()
	a.prog = prog
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.prog = nil
		a.mu.Unlock()
	}()

	if eofWrap != nil {
		eofWrap.setOnEOF(func() {
			prog.Send(stdinEOFMsg{})
		})
	}

	if a.cfg.Client != nil {
		rpcEvents := a.cfg.Client.Events()
		go func() {
			for {
				select {
				case <-runCtx.Done():
					return
				case ev, ok := <-rpcEvents:
					if !ok {
						prog.Send(rpcDisconnectedMsg{})
						return
					}
					prog.Send(rpcEventMsg{ev: ev})
				}
			}
		}()
	}

	if a.cfg.ResizeCh != nil {
		go func() {
			for {
				select {
				case <-runCtx.Done():
					return
				case sz, ok := <-a.cfg.ResizeCh:
					if !ok {
						return
					}
					prog.Send(tea.WindowSizeMsg{Width: sz[0], Height: sz[1]})
				}
			}
		}()
	}

	_, err := prog.Run()
	if errors.Is(err, tea.ErrProgramKilled) && ctx.Err() != nil {
		return nil
	}
	return err
}

// Init implements tea.Model.
func (a *App) Init() tea.Cmd {
	return nil
}

// Update implements tea.Model.
func (a *App) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch m := msg.(type) {
	case stdinEOFMsg:
		return a, tea.Quit

	case refreshMsg:
		return a, nil

	case tea.WindowSizeMsg:
		a.handleResize(m.Width, m.Height)
		return a, nil

	case rpcEventMsg:
		a.handleRPCEvent(m.ev)
		return a, nil

	case rpcDisconnectedMsg:
		a.mu.Lock()
		a.notifyText = "Pi RPC backend disconnected"
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return a, nil

	case tea.MouseWheelMsg:
		mouse := m.Mouse()
		a.mu.Lock()
		vh := a.computeViewportHeightLocked()
		switch mouse.Button {
		case tea.MouseWheelUp:
			a.vp.ScrollBy(-3, vh)
		case tea.MouseWheelDown:
			a.vp.ScrollBy(3, vh)
		}
		a.mu.Unlock()
		return a, nil

	case tea.KeyPressMsg:
		return a.handleKeyPress(m)

	case tea.PasteMsg:
		a.mu.Lock()
		hasDialog := len(a.dialogs) > 0
		hasOverlay := len(a.overlays) > 0
		if hasDialog || hasOverlay {
			a.mu.Unlock()
			return a, nil
		}
		prevHeight := a.editor.Height()
		cmd := a.editor.Update(m)
		if a.editor.Height() != prevHeight {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		text := a.editor.Text()
		a.mu.Unlock()

		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})
		return a, cmd
	}

	return a, nil
}

// View implements tea.Model.
func (a *App) View() tea.View {
	start := time.Now()

	a.mu.Lock()
	cols := a.cols
	rows := a.rows

	var lines []string
	for _, l := range a.headerLines {
		lines = append(lines, truncateToWidth(l, cols))
	}

	vh := a.computeViewportHeightLocked()
	for _, l := range a.vp.VisibleSlice(vh) {
		lines = append(lines, truncateToWidth(l, cols))
	}
	for len(lines) < len(a.headerLines)+vh && len(lines) < rows {
		lines = append(lines, "")
	}

	above, below := a.collectWidgetsLocked()
	for _, l := range above {
		lines = append(lines, truncateToWidth(l, cols))
	}

	if a.workingVisible {
		msg := a.workingMessage
		if msg == "" {
			msg = "Working..."
		}
		lines = append(lines, lipgloss.NewStyle().Faint(true).Render(truncateToWidth("⠋ "+msg, cols)))
	}
	if a.notifyText != "" {
		lines = append(lines, lipgloss.NewStyle().Bold(true).Render(truncateToWidth(a.notifyText, cols)))
	}

	sep := lipgloss.NewStyle().Faint(true).Render(strings.Repeat("─", maxInt(1, cols)))
	lines = append(lines, sep)

	edTopY := len(lines)
	edView := a.editor.View()
	edLines := strings.Split(edView, "\n")
	for _, l := range edLines {
		lines = append(lines, l)
	}

	for _, l := range below {
		lines = append(lines, truncateToWidth(l, cols))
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
		statusLine := lipgloss.NewStyle().Faint(true).Render(truncateToWidth(strings.Join(parts, " | "), cols))
		lines = append(lines, statusLine)
	}

	for _, l := range a.footerLines {
		lines = append(lines, truncateToWidth(l, cols))
	}

	if len(lines) > rows {
		lines = lines[:rows]
	}

	content := strings.Join(lines, "\n")

	hasOverlay := len(a.overlays) > 0
	hasDialog := len(a.dialogs) > 0
	if hasOverlay || hasDialog {
		layers := []*lipgloss.Layer{
			lipgloss.NewLayer(content).X(0).Y(0).Z(0),
		}
		if hasOverlay {
			ov := a.overlays[len(a.overlays)-1]
			box := renderBox(ov.Lines, ov.Blocked, cols, rows)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			ox := maxInt(0, (cols-bw)/2)
			oy := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(ox).Y(oy).Z(1))
		}
		if hasDialog {
			d := a.dialogs[len(a.dialogs)-1]
			box := renderDialog(d, cols, rows)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			dx := maxInt(0, (cols-bw)/2)
			dy := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(dx).Y(dy).Z(2))
		}
		content = lipgloss.NewCompositor(layers...).Render()
	}

	var cur *tea.Cursor
	if !hasOverlay && !hasDialog {
		if c := a.editor.Cursor(); c != nil {
			c.Y = minInt(maxInt(0, rows-1), edTopY+c.Y)
			c.X = minInt(maxInt(0, cols-1), maxInt(0, c.X))
			cur = c
		}
	}
	a.mu.Unlock()

	v := tea.NewView(content)
	v.AltScreen = true
	v.MouseMode = tea.MouseModeCellMotion
	v.Cursor = cur

	a.perfMu.Lock()
	a.lastViewDur = time.Since(start)
	a.perfMu.Unlock()

	return v
}

func (a *App) handleKeyPress(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	a.mu.Lock()
	hasDialog := len(a.dialogs) > 0
	hasOverlay := len(a.overlays) > 0
	var activeOverlayID string
	if hasOverlay {
		activeOverlayID = a.overlays[len(a.overlays)-1].ID
	}
	a.mu.Unlock()

	if hasDialog {
		a.handleDialogKey(msg)
		return a, nil
	}

	if hasOverlay {
		raw := keyPressToRaw(msg)
		if raw != "" {
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendOverlayInput(activeOverlayID, raw)
				}
			})
		}
		return a, nil
	}

	return a.handleEditorKey(msg)
}

func (a *App) handleDialogKey(msg tea.KeyPressMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.dialogs) == 0 {
		return
	}
	d := &a.dialogs[len(a.dialogs)-1]
	req := d.Request

	closeDialog := func(send func()) {
		a.dialogs = a.dialogs[:len(a.dialogs)-1]
		a.enqueueSend(send)
	}

	keyStr := msg.String()
	if keyStr == "esc" || keyStr == "ctrl+c" {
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
		switch keyStr {
		case "enter":
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, true)
				}
			})
		case "y", "Y", "n", "N":
			id := req.ID
			confirmed := keyStr == "y" || keyStr == "Y"
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, confirmed)
				}
			})
		}

	case "select":
		switch keyStr {
		case "up", "k":
			if d.Selected > 0 {
				d.Selected--
			}
		case "down", "j":
			if d.Selected+1 < len(req.Options) {
				d.Selected++
			}
		case "enter":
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
		switch keyStr {
		case "enter":
			val := d.Input
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseValue(id, val)
				}
			})
		case "backspace":
			if len(d.Input) > 0 {
				runes := []rune(d.Input)
				d.Input = string(runes[:len(runes)-1])
			}
		default:
			if t := msg.Key().Text; t != "" {
				d.Input += t
			}
		}
	}
}

func (a *App) handleEditorKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	a.mu.Lock()
	keyStr := msg.String()
	vh := a.computeViewportHeightLocked()

	switch keyStr {
	case "ctrl+c":
		if !a.editor.IsEmpty() {
			prevH := a.editor.Height()
			a.editor.Clear()
			if a.editor.Height() != prevH {
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			}
			text := a.editor.Text()
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendEditorState(text)
				}
			})
			return a, nil
		}
		if a.isStreaming {
			ctx := a.runCtx
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_, _ = a.cfg.Client.Call(ctx, "abort", nil)
				}
			})
			return a, nil
		}
		a.mu.Unlock()
		return a, tea.Quit

	case "ctrl+d":
		if a.editor.IsEmpty() {
			a.mu.Unlock()
			return a, tea.Quit
		}

	case "pgup":
		step := maxInt(1, vh-2)
		a.vp.ScrollBy(-step, vh)
		a.mu.Unlock()
		return a, nil

	case "pgdown":
		step := maxInt(1, vh-2)
		a.vp.ScrollBy(step, vh)
		a.mu.Unlock()
		return a, nil

	case "end":
		if !a.vp.FollowEnd && a.editor.IsEmpty() {
			a.vp.ScrollToEnd(vh)
			a.mu.Unlock()
			return a, nil
		}

	case "enter":
		if !a.editor.IsEmpty() {
			promptText := a.editor.Text()
			prevH := a.editor.Height()
			a.editor.Clear()
			if a.editor.Height() != prevH {
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			}
			a.appendUserPromptLocked(promptText)
			ctx := a.runCtx
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendEditorState("")
					_, _ = a.cfg.Client.Call(ctx, "prompt", map[string]any{"message": promptText})
				}
			})
			return a, nil
		}
		a.mu.Unlock()
		return a, nil
	}

	prevText := a.editor.Text()
	prevH := a.editor.Height()
	cmd := a.editor.Update(msg)
	if a.editor.Height() != prevH {
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}
	newText := a.editor.Text()
	a.mu.Unlock()

	if newText != prevText {
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(newText)
			}
		})
	}
	return a, cmd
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
	unchanged := a.cols == cols && a.rows == rows
	a.cols = cols
	a.rows = rows
	a.editor.SetWidth(cols)
	vh := a.computeViewportHeightLocked()
	a.vp.ApplyMutation(viewport.MutationResize{
		Width:          cols,
		ViewportHeight: vh,
	})
	a.mu.Unlock()

	if unchanged {
		return
	}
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
		a.mu.Unlock()

	case "agent_end":
		a.mu.Lock()
		a.isStreaming = false
		a.streamingText = ""
		a.streamingStart = -1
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
			a.mu.Unlock()
		}

	case "tool_execution_start":
		var payload struct {
			ToolName string `json:"toolName"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ToolName != "" {
			a.mu.Lock()
			a.vp.ApplyMutation(viewport.MutationAppendLines{
				Lines: []string{"\x1b[2m▶ tool: " + payload.ToolName + "\x1b[0m"},
			})
			a.mu.Unlock()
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
			a.mu.Lock()
			a.vp.ApplyMutation(viewport.MutationAppendLines{
				Lines: []string{"\x1b[2m" + status + " tool: " + payload.ToolName + "\x1b[0m"},
			})
			a.mu.Unlock()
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

	case "setHeader":
		a.headerLines = copyStrings(req.Lines)
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})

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

	case "setStatus":
		if req.StatusText == nil || *req.StatusText == "" {
			delete(a.statuses, req.StatusKey)
		} else {
			a.statuses[req.StatusKey] = *req.StatusText
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})

	case "setWorkingState":
		a.workingVisible = req.Visible
		a.workingMessage = req.Message
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})

	case "set_editor_text":
		prevH := a.editor.Height()
		a.editor.SetText(req.Text)
		if a.editor.Height() != prevH {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		text := a.editor.Text()
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})

	case "notify":
		a.notifyText = req.Message
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})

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

	case "select", "confirm", "input", "editor":
		a.dialogs = append(a.dialogs, dialogEntry{
			Request: req,
			Input:   req.Prefill,
		})
	}
}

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

func (a *App) computeViewportHeightLocked() int {
	above, below := a.collectWidgetsLocked()
	used := len(a.headerLines) + len(above) + len(below) + len(a.footerLines) + a.editor.Height() + 1 // +1 for separator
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

func renderBox(lines []string, blocked *rpc.BlockedInfo, cols, rows int) string {
	content := make([]string, 0, len(lines)+2)
	if blocked != nil && blocked.Message != "" {
		content = append(content, "["+blocked.Kind+"] "+blocked.Message)
	}
	content = append(content, lines...)
	if len(content) == 0 {
		content = []string{""}
	}
	maxInnerW := maxInt(10, cols-6)
	for i, l := range content {
		content[i] = truncateToWidth(l, maxInnerW)
	}
	maxInnerH := maxInt(1, rows-4)
	if len(content) > maxInnerH {
		content = content[:maxInnerH]
	}

	return lipgloss.NewStyle().
		Border(lipgloss.NormalBorder()).
		Padding(0, 1).
		Render(strings.Join(content, "\n"))
}

func renderDialog(d dialogEntry, cols, rows int) string {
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
	return renderBox(lines, nil, cols, rows)
}

func keyPressToRaw(msg tea.KeyPressMsg) string {
	if t := msg.Key().Text; t != "" {
		return t
	}
	switch msg.String() {
	case "enter":
		return "\r"
	case "esc":
		return "\x1b"
	case "backspace":
		return "\x7f"
	case "tab":
		return "\t"
	case "up":
		return "\x1b[A"
	case "down":
		return "\x1b[B"
	case "right":
		return "\x1b[C"
	case "left":
		return "\x1b[D"
	case "home":
		return "\x1b[H"
	case "end":
		return "\x1b[F"
	case "pgup":
		return "\x1b[5~"
	case "pgdown":
		return "\x1b[6~"
	case "delete":
		return "\x1b[3~"
	case "ctrl+c":
		return "\x03"
	case "ctrl+d":
		return "\x04"
	default:
		return ""
	}
}

func wrapLines(lines []string, width int) []string {
	if width <= 0 {
		return lines
	}
	var out []string
	for _, l := range lines {
		if ansi.StringWidth(l) <= width {
			out = append(out, l)
			continue
		}
		wrapped := ansi.Hardwrap(l, width, false)
		out = append(out, strings.Split(wrapped, "\n")...)
	}
	return out
}

func truncateToWidth(s string, width int) string {
	if width <= 0 {
		return ""
	}
	if ansi.StringWidth(s) <= width {
		return s
	}
	return ansi.Truncate(s, width, "")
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

func isTerminalReader(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	return term.IsTerminal(f.Fd())
}

type eofNotifyReader struct {
	r     io.Reader
	mu    sync.Mutex
	onEOF func()
	fired bool
}

func (e *eofNotifyReader) setOnEOF(fn func()) {
	e.mu.Lock()
	e.onEOF = fn
	shouldFire := e.fired && fn != nil
	e.mu.Unlock()
	if shouldFire {
		fn()
	}
}

func (e *eofNotifyReader) Read(p []byte) (int, error) {
	n, err := e.r.Read(p)
	if n == 0 && err != nil {
		e.mu.Lock()
		already := e.fired
		e.fired = true
		fn := e.onEOF
		e.mu.Unlock()
		if !already && fn != nil {
			fn()
		}
	}
	return n, err
}

type perfWriter struct {
	app *App
	out io.Writer
}

func (w *perfWriter) Write(p []byte) (int, error) {
	writeStart := time.Now()
	n, err := w.out.Write(p)
	if n > 0 {
		w.app.perfMu.Lock()
		perfOut := w.app.perfOut
		viewDur := w.app.lastViewDur
		w.app.lastViewDur = 0
		if perfOut != nil {
			totalDur := viewDur + time.Since(writeStart)
			rec := perfLogRecord{
				TimestampMs: time.Now().UnixMilli(),
				FrameMs:     float64(totalDur.Microseconds()) / 1000.0,
				Bytes:       n,
			}
			if line, mErr := json.Marshal(rec); mErr == nil {
				line = append(line, '\n')
				_, _ = perfOut.Write(line)
			}
		}
		w.app.perfMu.Unlock()
	}
	return n, err
}
