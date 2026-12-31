package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/color"
	"io"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/colorprofile"
	"github.com/charmbracelet/x/ansi"
	"github.com/charmbracelet/x/term"
	"github.com/mschulkind-oss/pi-native-tui/internal/markdown"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
	"github.com/mschulkind-oss/pi-native-tui/internal/semantic"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// AppConfig configures the native TUI application loop.
type AppConfig struct {
	Client                *rpc.Client
	In                    io.Reader
	Out                   io.Writer
	Columns               int
	Rows                  int
	PerfLogPath           string
	PerfSlowOnly          bool
	DebugLogPath          string
	StartWithResumePicker bool
	InitialPrompt         string
	FrameTick             time.Duration
	ResizeCh              <-chan [2]int
	WorkspaceDir          string
	AgentDir              string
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
	Request         rpc.UIRequest
	Selected        int
	Input           string
	InputCursorBack int
	// Deadline is when a timed select, confirm or input gives up; the zero
	// time means no timeout.
	Deadline time.Time
	// Editor is the multi-line field of an editor dialog; nil for other methods.
	Editor *Editor
	// EditErr is the last external-editor failure, shown until the next
	// successful edit.
	EditErr string
}

type semanticSurfaceEntry struct {
	SurfaceKey string
	Slot       string
	Node       *rpc.SemanticNode
	Expanded   map[string]bool
	SelectedID string
	Filter     string
	// FocusedInputID is the form/input field receiving typed text.
	FocusedInputID string
	// InputValues holds unsaved edits keyed by field ID.
	InputValues map[string]string
	// LogOffset is a manual log scroll offset; nil means follow the end.
	LogOffset *int
}

type semanticScreenHit struct {
	SurfaceKey string
	ScreenY    int
	XStart     int
	XEnd       int
	ActionID   string
	TargetID   string
}

type toolCardEntry struct {
	card  markdown.ToolCard
	group *activityGroup
	// redacted marks a thinking row for reasoning the provider withheld. It
	// stays visible while thinking is hidden, since it reveals no reasoning.
	redacted bool
	// deferredFlush holds back a live thinking card's summary row until
	// narration, a tool call, or message_end flushes it (matching Pi Core's
	// streaming AssistantMessageComponent flush timing).
	deferredFlush bool
	// expanded is a per-card detail override set by clicking the card header;
	// nil follows the group/mode default.
	expanded *bool
	// headerLine is the header row offset relative to the group's first line,
	// valid while the group renders one row per card. lineCount is the total
	// number of lines this card occupies in its group (header + expanded detail).
	headerLine int
	lineCount  int
}

// activityPresentation mirrors Pi core's activity presentation modes.
type activityPresentation int

const (
	// activityHeadTail is the resting view: the first and last rows of each group, with an omitted-count line between them.
	activityHeadTail activityPresentation = iota
	// activityInspect shows every activity row as a compact header with details closed.
	activityInspect
	// activityFull shows every activity row and its tool details expanded.
	activityFull
)

// Pi's resting head-tail view keeps this many rows from each end of a group.
const (
	activityHeadRows = 2
	activityTailRows = 2
)

type activityGroup struct {
	startLine int
	lineCount int
	cards     []*toolCardEntry
	expanded  *bool
	// inspect is set by clicking the omitted-count line; it lists one header row per card.
	inspect bool
	// collapsed is set by clicking the [collapse] header; it returns the group to the head-tail view.
	collapsed bool
	// collapseLine and moreLine are the [collapse] header and the omitted-count line offsets relative to startLine, or -1 when not drawn.
	collapseLine int
	moreLine     int
	// hasHiddenMiddle is true when head-tail resting mode omitted middle cards.
	hasHiddenMiddle bool
	geometry        markdown.ActivitySummaryGeometry
}

// semanticEntry is a semantic custom message rendered as a transcript block.
// It tracks its own line range so Ctrl+O detail toggles and non-tail updates
// keep viewport offsets correct, like activity groups do.
type semanticEntry struct {
	item      *rpc.SemanticTranscriptItem
	startLine int
	lineCount int
	// expanded is a per-entry override set by clicking the row; nil follows Ctrl+O mode.
	expanded *bool
}

type scrollPillRect struct {
	active bool
	row    int
	col    int
	width  int
}

func (r scrollPillRect) hit(x, y int) bool {
	return r.active && y == r.row && x >= r.col && x < r.col+r.width
}

const doubleClickInterval = 500 * time.Millisecond

type mouseClickRecord struct {
	at         time.Time
	count      int
	line       int
	col        int
	wordStart  int
	wordEnd    int
	hasWord    bool
	screenMode bool
}

// transcriptBlock is a tracked transcript region: an activity group, a semantic
// entry, or a user message. Activity groups and semantic entries are toggled
// together by Ctrl+O; every kind is re-rendered on theme and width changes.
type transcriptBlock struct {
	start, count *int
	reset        func()
	render       func(cols int, nowMs int64) []string
}

type perfLogRecord struct {
	TimestampMs int64   `json:"ts"`
	PID         int     `json:"pid,omitempty"`
	Kind        string  `json:"kind,omitempty"`
	FrameMs     float64 `json:"frameMs"`
	MaxFrameMs  float64 `json:"maxFrameMs,omitempty"`
	Frames      int     `json:"frames,omitempty"`
	Bytes       int     `json:"bytes"`
}

type rpcEventMsg struct {
	ev rpc.Event
}

type rpcDisconnectedMsg struct{}
type stdinEOFMsg struct{}
type refreshMsg struct{}
type activityTickMsg struct{}

type atFilesLoadedMsg struct {
	dir   string
	files []string
}

type reloadDoneMsg struct {
	hydrated  sessionHydratedMsg
	commands  []rpc.SlashCommandInfo
	cmdErr    error
	reloadErr string
}

type remoteCommandsMsg struct {
	commands []rpc.SlashCommandInfo
}

// resumeActionMsg reports the result of a /resume rename or delete. The app
// then reloads the list in scope and keeps selectPath highlighted.
type resumeActionMsg struct {
	kind   resumeRequestKind
	path   string
	name   string
	scope  resumeScope
	active bool
	err    error
}

type pickerLoadedMsg struct {
	kind     pickerKind
	models   []rpc.ModelInfo
	state    rpc.SessionState
	levels   []string
	sessions []rpc.SessionInfo
	// resumeScope is the folder scope sessions was listed in (/resume).
	resumeScope resumeScope
	// selectPath, when set, is the /resume row to keep highlighted.
	selectPath string
	// treeNodes and treeLeaf come from get_tree for /tree.
	treeNodes []rpc.SessionTreeNode
	treeLeaf  string
	// forkMessages come from get_fork_messages for /fork.
	forkMessages []rpc.ForkMessage
	err          error
}

type sessionHydratedMsg struct {
	state    rpc.SessionState
	messages []rpc.TranscriptMessage
	notice   string
	err      error
	// reset rebuilds the transcript from scratch (/new and /resume). Startup
	// hydration leaves it false so it cannot erase an initial prompt on screen.
	reset bool
}

// App owns the Bubble Tea v2 program, O(1) transcript viewport, soft-wrapping
// local editor, and RPC UI host.
// spinnerGlyphs are the braille frames of every running indicator; a.spinnerFrame picks one.
var spinnerGlyphs = []string{"⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"}

type App struct {
	cfg AppConfig

	mu           sync.Mutex
	cols         int
	rows         int
	vp           *viewport.State
	editor       *Editor
	palette      ThemePalette
	workspaceDir string
	headerLines  []string
	footerLines  []string
	// footerStats is the last get_session_stats result for the Core-style
	// footer; footerFetching and footerPending gate refresh calls.
	footerStats    *rpc.SessionStats
	footerFetching bool
	footerPending  bool
	widgets        map[string]widgetEntry
	statuses       map[string]string
	workingVisible bool
	workingMessage string
	notifyText     string
	notifySeq      uint64
	flashes        []flashEntry
	nextFlashID    int
	spinnerFrame   int

	// bashOutputExpanded shows every output line of direct "!" command blocks;
	// off, each block shows its newest bashPreviewLines lines. Set by the tools expand keys.
	bashOutputExpanded bool
	pendingImages      []pendingImage
	editorArgv         func() []string
	clipboard          clipboardImageReader
	// bellWriter, when set, receives terminal bell bytes ("\x07") for deterministic tests.
	bellWriter  io.Writer
	pendingBell bool
	overlays    []overlayEntry
	dialogs     []dialogEntry
	// dialogTickOn is true while a dialog countdown tick is pending.
	dialogTickOn     bool
	semanticSurfaces map[string]*semanticSurfaceEntry
	semanticOrder    []string
	// ui_attach state: uiAttached is set after a successful handshake; legacyUI
	// is set when the server lacks ui_attach and the viewport_resize fallback is used.
	uiAttached bool
	legacyUI   bool
	// handshakePending is set before the ui_attach request is queued so replay
	// frames that race the handshake response are staged, not applied early.
	handshakePending bool
	pendingUI        []func()
	lastFlushSeq     int64
	lastDropped      int64
	resyncing        bool
	// resyncAcked is set once Pi answers ui_resync; only then does the next
	// ui_flush terminate the snapshot.
	resyncAcked   bool
	resetOnCommit bool
	// semanticDialogs maps a dialog surface key to its open frame (ID/Key).
	semanticDialogs map[string]rpc.SemanticDialogFrame
	semanticHits    []semanticScreenHit
	picker          *pickerOverlay
	// loadingPicker records the picker kind currently being fetched over RPC so
	// search characters typed during the brief load transfer into the picker.
	loadingPicker pickerKind
	// sessionScopedModels holds in-session /scoped-models changes before Ctrl+S saves to settings.json.
	sessionScopedModels    []string
	hasSessionScopedModels bool
	// infoPanel is the open /session or /hotkeys overlay, if any.
	infoPanel       *infoPanel
	agentDir        string
	kb              *keybindingTable
	themeSetting    string
	autocomplete    autocompleteState
	remoteCommands  []rpc.SlashCommandInfo
	commandsFetched bool
	selecting       bool
	hoverActive     bool
	hoverLine       int
	hoverSpanStart  int
	hoverSpanEnd    int
	hasSelection    bool
	selScreenMode   bool
	selStart        textPos
	selEnd          textPos
	selPressPos     textPos
	selPressMod     tea.KeyMod
	selDragged      bool
	selClickCount   int
	selInitialStart textPos
	selInitialEnd   textPos
	lastClick       mouseClickRecord
	scrollToEndPill scrollPillRect
	lastFrameLines  []string
	mouseDisabled   bool
	streamingText   string
	streamingBlock  *textBlock
	// textBlocks lists assistant markdown and marker blocks (transcript_blocks.go).
	textBlocks []*textBlock
	// search is the in-transcript search bar state (transcript_search.go).
	search transcriptSearch
	// bashActive is the direct ! or !! command still running, if any (bash_execution.go).
	bashActive  *bashExecEntry
	bashEntries []*bashExecEntry
	// previewTheme is the theme the /theme picker is previewing; empty when none.
	previewTheme string
	// welcomeLines is the height of the welcome header at the top of vp (rule 3
	// of the native-tui parity design); 0 until the header is first written.
	welcomeLines        int
	startupHydrated     bool
	lastEchoedPrompt    string
	isStreaming         bool
	isCompacting        bool
	compactionStartedAt int64
	liveCompactionCard  *toolCardEntry
	// isRetrying is true from auto_retry_start until auto_retry_end. retryEndsAt
	// drives the live countdown in the top border (Core's RetryStatusIndicator).
	isRetrying             bool
	retryAttempt           int
	retryMax               int
	retryEndsAt            time.Time
	liveRetryCard          *toolCardEntry
	retryBaseSummary       string
	retryRawError          string
	pendingRetryErrorBlock *textBlock
	// opKind is the operation status the most recent event set (Core's one status
	// slot: the newest replaces the old). opNone defers to isCompacting and isRetrying.
	opKind opStatusKind
	// lastCtrlCAt is when Ctrl+C last landed; a second press within
	// ctrlCDoublePressWindow exits, as Core's handleCtrlC does.
	lastCtrlCAt      time.Time
	compactionReason string
	// queuedSteer and queuedFollowUp mirror messages sent with RPC steer and
	// follow_up while streaming. They feed the queued strip above the editor and
	// are cleared on agent_end, clear_queue, and Alt+Up dequeue.
	queuedSteer                 []string
	queuedFollowUp              []string
	compactionQueue             []compactionQueuedMessage
	compactionQueueSending      bool
	compactionQueueRetryPending bool
	sendNowPending              bool
	sendNowSeq                  uint64
	compactionQueueCancel       context.CancelFunc
	sessionGeneration           uint64
	activeThinkingIdx           int
	agentTurnActive             bool
	waitingModelSince           int64
	// requestStartMs is the timestamp of the pending request_start; the next
	// thinking or tool row takes it as its start time, then it is cleared.
	requestStartMs      int64
	currentMsgCardIdxs  []int
	lastResponseMetrics *rpc.ResponseMetrics
	toolCards           []*toolCardEntry
	toolCardIdx         map[string]int
	activityGroups      []*activityGroup
	semanticEntries     []*semanticEntry
	// customMessageSeen keys custom messages already drawn, by type and timestamp.
	customMessageSeen map[string]bool
	userMessages      []*userMessageEntry
	activityMode      activityPresentation
	showThinking      bool
	// prefs holds the settings.json keys toggled from /settings.
	prefs localSettings
	// lastEscAt is when an Esc last landed on an empty idle editor; a second
	// Esc within doubleEscapeWindow runs the doubleEscapeAction.
	lastEscAt              time.Time
	activityTickOn         bool
	sessionState           rpc.SessionState
	piVersion              string
	loadedExtensions       []string
	resumedMarkerShown     bool
	resumedMarkerSessionID string
	scrollbarVisibleUntil  time.Time
	scrollbarHideGen       uint64
	scrollbarDragging      bool
	scrollbarGrabOffset    int
	atFiles                []string
	atFilesDir             string
	atFilesLoading         bool
	runCtx                 context.Context

	sendCh chan func()
	prog   *tea.Program

	perfMu         sync.Mutex
	perfOut        *rotatingLogFile
	perfFrameCount int
	perfMaxFrameMs float64
	perfTotalBytes int
	lastViewDur    time.Duration

	debugMu  sync.Mutex
	debugOut *rotatingLogFile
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
	wsDir := cfg.WorkspaceDir
	if wsDir == "" {
		if wd, err := os.Getwd(); err == nil {
			wsDir = wd
		}
	}
	app := &App{
		cfg:               cfg,
		workingVisible:    true,
		cols:              cfg.Columns,
		rows:              cfg.Rows,
		vp:                viewport.NewState(cfg.Columns, maxInt(1, cfg.Rows-4)),
		editor:            NewEditor(cfg.Columns),
		palette:           DefaultPalette(true),
		workspaceDir:      wsDir,
		widgets:           make(map[string]widgetEntry),
		statuses:          make(map[string]string),
		semanticSurfaces:  make(map[string]*semanticSurfaceEntry),
		toolCardIdx:       make(map[string]int),
		activeThinkingIdx: -1,
		showThinking:      true,
		sendCh:            make(chan func(), 512),
		agentDir:          resolveAgentDir(cfg.AgentDir),
		editorArgv:        func() []string { return resolveEditorArgv(os.Getenv) },
		clipboard:         newSystemClipboard(),
	}
	app.editor.SetMaxVisibleLines(editorMaxVisibleForRows(cfg.Rows))
	app.themeSetting = readThemeSetting(app.agentDir)
	app.kb = loadKeybindingTable(app.agentDir)
	app.editor.ApplyKeybindings(app.kb)
	app.prefs = readLocalSettings(app.agentDir)
	app.showThinking = !app.prefs.HideThinking
	app.applyThemeLocked(true)
	if app.prefs.PickerStyleInvalid {
		app.appendTranscriptNoticeLocked(`settings.json: pickerStyle must be "inline" or "modal"; using "inline"`, "warning")
	}
	return app
}

// applyThemeLocked sets the palette for the terminal background. A "light/dark"
// pair selects the matching half. Caller must hold a.mu.
func (a *App) applyThemeLocked(isDark bool) {
	setting := a.themeSetting
	if a.previewTheme != "" {
		setting = a.previewTheme
	}
	pal := DefaultPalette(isDark)
	if setting != "" {
		if p, ok := loadThemeByName(themeNameForAppearance(setting, isDark), a.agentDir, isDark); ok {
			pal = p
		}
	}
	a.palette = pal
	a.editor.SetDark(isDark)
	if a.picker != nil {
		a.picker.SetDark(isDark)
	}
	a.rerenderTranscriptLocked(false)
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

const scrollbarAutoHideDelay = 1000 * time.Millisecond

type scrollbarHideMsg struct {
	gen uint64
}

// wheelScrollLines is the base line count scrolled per mouse wheel notch.
// altWheelScrollMult matches Pi Core's ALT_WHEEL_SCROLL_MULTIPLIER (tui-alt-screen.ts).
const (
	wheelScrollLines   = 3
	altWheelScrollMult = 5
)

// scrollbarVisibleLocked reports whether the right-edge transcript scrollbar is
// currently rendered and interactive. Caller must hold a.mu.
func (a *App) scrollbarVisibleLocked(vh int) bool {
	if a.cols <= 1 || vh <= 0 || a.vp == nil || a.vp.LineCount() <= vh {
		return false
	}
	if a.scrollbarDragging {
		return true
	}
	return !a.scrollbarVisibleUntil.IsZero() && time.Now().Before(a.scrollbarVisibleUntil)
}

// scrollScrollbarToPointerLocked maps a screen Y coordinate onto the transcript
// scrollbar track and updates ScrollTop/FollowEnd proportionally. Caller must hold a.mu.
func (a *App) scrollScrollbarToPointerLocked(screenY, vh int) {
	topY := a.viewportTopYLocked()
	_, thumbSize, maxScroll, ok := scrollbarThumbGeometry(a.vp.LineCount(), vh, a.vp.ScrollTop)
	if !ok {
		return
	}
	maxThumbOffset := vh - thumbSize
	var scrollTop int
	if maxThumbOffset <= 0 {
		if screenY >= topY+vh-1 {
			scrollTop = maxScroll
		}
	} else {
		thumbOffset := minInt(maxInt(0, screenY-topY-a.scrollbarGrabOffset), maxThumbOffset)
		scrollTop = (thumbOffset*maxScroll + maxThumbOffset/2) / maxThumbOffset
	}
	if scrollTop >= maxScroll {
		a.vp.ScrollToEnd(vh)
	} else {
		a.vp.ScrollTo(scrollTop, vh, true)
	}
}

// markScrollbarActivityLocked shows the auto-hiding scrollbar for 1000ms when
// the transcript overflows the viewport, matching Pi Core's ScrollView ("auto").
func (a *App) markScrollbarActivityLocked(vh int) (uint64, tea.Cmd) {
	if a.vp.LineCount() <= vh {
		a.scrollbarVisibleUntil = time.Time{}
		return 0, nil
	}
	a.scrollbarHideGen++
	gen := a.scrollbarHideGen
	a.scrollbarVisibleUntil = time.Now().Add(scrollbarAutoHideDelay)
	return gen, tea.Tick(scrollbarAutoHideDelay, func(time.Time) tea.Msg {
		return scrollbarHideMsg{gen: gen}
	})
}

// ScrollViewport scrolls the transcript viewport by delta lines safely.
func (a *App) ScrollViewport(delta int) {
	a.mu.Lock()
	vh := a.computeViewportHeightLocked()
	oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
	a.vp.ScrollBy(delta, vh)
	var hideGen uint64
	if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
		hideGen, _ = a.markScrollbarActivityLocked(vh)
	}
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(refreshMsg{})
		if hideGen > 0 {
			time.AfterFunc(scrollbarAutoHideDelay, func() {
				prog.Send(scrollbarHideMsg{gen: hideGen})
			})
		}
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
		f, err := openRotatingLog(a.cfg.PerfLogPath, defaultLogMaxBytes)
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

	if a.cfg.DebugLogPath != "" {
		f, err := openRotatingLog(a.cfg.DebugLogPath, defaultLogMaxBytes)
		if err == nil {
			a.debugMu.Lock()
			a.debugOut = f
			a.debugMu.Unlock()
			if a.cfg.Client != nil {
				a.cfg.Client.SetDebugLogger(a.logDebug)
			}
			a.logDebug("app_start", map[string]any{"cols": a.cols, "rows": a.rows, "workspace": a.workspaceDir})
			for _, w := range a.kb.warnings {
				a.logDebug("keybindings_warning", map[string]any{"message": w})
			}
			defer func() {
				a.logDebug("app_exit", nil)
				if a.cfg.Client != nil {
					a.cfg.Client.SetDebugLogger(nil)
				}
				a.debugMu.Lock()
				a.debugOut = nil
				a.debugMu.Unlock()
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

	// Startup handshake: viewport_resize with capabilities: { components: true, overlays: true, semantic: true }.
	if a.cfg.Client != nil {
		a.mu.Lock()
		a.handshakePending = true
		a.mu.Unlock()
	}
	a.mu.Lock()
	baseCtx := a.callCtxLocked()
	a.mu.Unlock()
	a.enqueueSend(func() {
		if a.cfg.Client == nil {
			return
		}
		caps := rpc.UICapabilities{Components: true, Overlays: true, Semantic: true}
		attachCtx, cancelAttach := context.WithTimeout(baseCtx, 30*time.Second)
		res, err := a.cfg.Client.UIAttach(attachCtx, initCols, initRows, caps)
		cancelAttach()
		if err == nil && res.ProtocolVersion != rpc.ProtocolVersionUI {
			// An ack without the v1 protocolVersion is a legacy server; it never emits ui_flush.
			err = fmt.Errorf("ui_attach: unsupported protocolVersion %d", res.ProtocolVersion)
		}
		for _, fn := range a.completeAttach(err == nil) {
			fn()
		}
		if err == nil {
			a.mu.Lock()
			headerChanged := false
			if res.Version != "" && a.piVersion != res.Version {
				a.piVersion = res.Version
				headerChanged = true
			}
			if len(res.LoadedExtensions) > 0 && !slices.Equal(a.loadedExtensions, res.LoadedExtensions) {
				a.loadedExtensions = append([]string(nil), res.LoadedExtensions...)
				headerChanged = true
			}
			if headerChanged {
				a.redrawWelcomeHeaderLocked()
			}
			a.appendStartupDiagnosticsLocked(res)
			a.mu.Unlock()
			a.sendAppMsg(footerStatsMsg{})
		}
		if err != nil {
			// Legacy server without ui_attach: fall back to viewport_resize.
			_ = a.cfg.Client.SendViewportResize(initCols, initRows, &rpc.UICapabilities{
				Components: true,
				Overlays:   true,
				Semantic:   true,
			})
			a.sendAppMsg(refreshMsg{})
		}
	})

	inReader := a.cfg.In
	var eofWrap *eofNotifyReader
	if inReader != nil && !isTerminalReader(inReader) {
		eofWrap = &eofNotifyReader{r: inReader}
		inReader = eofWrap
	}

	rawOut := a.cfg.Out
	outWriter := rawOut
	if outWriter != nil && a.cfg.PerfLogPath != "" {
		outWriter = newPerfWriter(a, outWriter)
	}

	fps := 60
	if a.cfg.FrameTick > 0 {
		fps = maxInt(1, minInt(120, int(time.Second/a.cfg.FrameTick)))
	}

	opts := []tea.ProgramOption{
		tea.WithInput(inReader),
		tea.WithOutput(outWriter),
		tea.WithWindowSize(initCols, initRows),
		tea.WithContext(runCtx),
		tea.WithFPS(fps),
		tea.WithoutSignalHandler(),
	}
	if rawOut != nil {
		// Detect color profile on the real underlying TTY before perfWriter wraps it,
		// so enabling default perf logging never downgrades 24-bit TrueColor to ASCII.
		profile := colorprofile.Detect(rawOut, os.Environ())
		if profile == colorprofile.Ascii {
			if os.Getenv("COLORTERM") == "truecolor" || os.Getenv("COLORTERM") == "24bit" {
				profile = colorprofile.TrueColor
			}
		}
		opts = append(opts, tea.WithColorProfile(profile))
	}

	prog := tea.NewProgram(a, opts...)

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
	a.mu.Lock()
	a.writeWelcomeHeaderLocked()
	a.mu.Unlock()
	cmds := []tea.Cmd{
		tea.RequestBackgroundColor,
	}
	if a.cfg.Client != nil {
		cmds = append(cmds, a.hydrateSessionCmd(""))
	}
	if a.cfg.StartWithResumePicker {
		cmds = append(cmds, a.loadPickerCmd(pickerResume))
	}
	if a.cfg.InitialPrompt != "" && a.cfg.Client != nil {
		prompt := a.cfg.InitialPrompt
		cmds = append(cmds, func() tea.Msg {
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					if err := a.cfg.Client.Send(map[string]any{
						"type":    "prompt",
						"message": prompt,
					}); err != nil {
						a.logDebug("initial_prompt_error", map[string]any{"error": err.Error()})
					}
				}
			})
			return refreshMsg{}
		})
	}
	return tea.Batch(cmds...)
}

// Update implements tea.Model.
func (a *App) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch m := msg.(type) {
	case stdinEOFMsg:
		return a, tea.Quit

	case refreshMsg:
		return a, nil

	case scrollbarHideMsg:
		a.mu.Lock()
		if !a.scrollbarDragging && m.gen == a.scrollbarHideGen {
			a.scrollbarVisibleUntil = time.Time{}
		}
		a.mu.Unlock()
		return a, nil

	case atFilesLoadedMsg:
		a.mu.Lock()
		a.atFilesLoading = false
		if m.dir == a.workspaceDir {
			a.atFiles = m.files
			a.atFilesDir = m.dir
			if _, ok := trailingAtToken(a.editor.Text()); ok {
				prevAC := autocompleteInlineRowCount(a.autocomplete)
				a.autocomplete = a.computeAutocompleteOnlyLocked(a.editor.Text())
				if autocompleteInlineRowCount(a.autocomplete) != prevAC {
					a.syncViewportHeightLocked()
				}
			}
		}
		a.mu.Unlock()
		return a, nil

	case reloadDoneMsg:
		a.mu.Lock()
		if m.reloadErr != "" {
			a.appendTranscriptNoticeLocked("Reload failed: "+m.reloadErr, "error")
			a.mu.Unlock()
			return a, nil
		}
		if m.cmdErr == nil {
			a.remoteCommands = m.commands
			a.commandsFetched = true
			a.autocomplete, _ = a.computeAutocompleteLocked(a.editor.Text())
		}
		a.appendTranscriptNoticeLocked("Reloaded theme, keybindings, settings, and session state", "info")
		a.mu.Unlock()
		return a, a.handleSessionHydrated(m.hydrated)

	case tea.BackgroundColorMsg:
		isDark := m.IsDark()
		a.mu.Lock()
		a.applyThemeLocked(isDark)
		a.redrawWelcomeHeaderLocked()
		a.mu.Unlock()
		return a, nil

	case remoteCommandsMsg:
		a.mu.Lock()
		a.remoteCommands = m.commands
		if len(m.commands) > 0 {
			a.commandsFetched = true
		}
		var acCmd tea.Cmd
		if a.autocomplete.Active || strings.HasPrefix(a.editor.Text(), "/") {
			a.autocomplete, acCmd = a.computeAutocompleteLocked(a.editor.Text())
			a.syncViewportHeightLocked()
		}
		a.mu.Unlock()
		return a, acCmd

	case pickerLoadedMsg:
		a.handlePickerLoaded(m)
		return a, nil

	case thinkingChangedMsg:
		a.handleThinkingChanged(m)
		return a, nil

	case modelCycledMsg:
		a.handleModelCycled(m)
		return a, nil

	case sessionHydratedMsg:
		return a, a.handleSessionHydrated(m)

	case footerStatsMsg:
		return a, nil

	case quickSessionMsg:
		return a, a.handleQuickSessionMsg(m)

	case forkDoneMsg:
		return a, a.handleForkDone(m)

	case cloneDoneMsg:
		a.handleCloneDone(m)
		return a, nil

	case bashDoneMsg:
		a.handleBashDone(m)
		return a, nil

	case activityTickMsg:
		a.mu.Lock()
		a.spinnerFrame++
		a.refreshRunningActivityLocked(time.Now().UnixMilli())
		if a.bashActive != nil {
			a.refreshTextBlockLocked(a.bashActive.tb)
		}
		if a.hasRunningActivityLocked() || a.waitingModelSince > 0 || a.showWorkingRowLocked() || a.hasLiveStatusIndicatorLocked() || a.bashActive != nil {
			a.mu.Unlock()
			return a, tea.Tick(250*time.Millisecond, func(time.Time) tea.Msg { return activityTickMsg{} })
		}
		a.activityTickOn = false
		a.mu.Unlock()
		return a, nil

	case tea.WindowSizeMsg:
		a.handleResize(m.Width, m.Height)
		return a, nil

	case notifyClearMsg:
		a.mu.Lock()
		if m.seq == a.notifySeq && a.notifyText != "" {
			a.notifyText = ""
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()
		return a, nil

	case flashExpireMsg:
		a.mu.Lock()
		for i, entry := range a.flashes {
			if entry.id == m.id {
				a.flashes = append(a.flashes[:i], a.flashes[i+1:]...)
				break
			}
		}
		a.mu.Unlock()
		return a, nil

	case rpcEventMsg:
		a.handleRPCEvent(m.ev)
		a.mu.Lock()
		cmd := a.maybeStartActivityTickLocked()
		dialogCmd := a.maybeStartDialogTickLocked()
		var bellCmd tea.Cmd
		if a.pendingBell {
			a.pendingBell = false
			bellCmd = tea.Raw("\x07")
		}
		a.mu.Unlock()
		return a, tea.Batch(cmd, dialogCmd, bellCmd)

	case dialogCountdownTickMsg:
		a.mu.Lock()
		a.dialogTickOn = false
		a.expireDialogsLocked(time.Now())
		cmd := a.maybeStartDialogTickLocked()
		a.mu.Unlock()
		return a, cmd

	case resumeActionMsg:
		return a, a.handleResumeActionMsg(m)

	case rpcDisconnectedMsg:
		a.mu.Lock()
		a.notifyText = "Pi RPC backend disconnected"
		a.isStreaming = false
		a.isCompacting = false
		a.isRetrying = false
		a.waitingModelSince = 0
		a.agentTurnActive = false
		a.sendNowPending = false
		a.activityTickOn = false
		if a.bashActive != nil && a.bashActive.running {
			a.bashActive.running = false
		}
		updatedGroups := map[*activityGroup]bool{}
		for _, c := range a.toolCards {
			if c.card.Running || c.card.Spinner != "" {
				c.card.Running = false
				c.card.Spinner = ""
				if c.group != nil && !updatedGroups[c.group] {
					updatedGroups[c.group] = true
					a.updateActivityGroupLocked(c.group)
				}
			}
		}
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, nil

	case tea.MouseWheelMsg:
		return a.handleMouseWheel(m)

	case tea.MouseClickMsg:
		return a.handleMouseClick(m.Mouse())

	case tea.MouseMotionMsg:
		a.handleMouseMotion(m.Mouse())
		return a, nil

	case tea.MouseReleaseMsg:
		return a, a.handleMouseRelease(m.Mouse())
	case externalEditorDoneMsg:
		var cmd tea.Cmd
		a.mu.Lock()
		if m.toDialog {
			a.finishDialogExternalEditLocked(m)
		} else {
			cmd = a.finishExternalEditLocked(m)
		}
		a.mu.Unlock()
		return a, cmd

	case clipboardImageMsg:
		a.mu.Lock()
		if m.err != nil {
			a.notifyText = clipboardNotice(m.err)
		} else {
			a.pendingImages = append(a.pendingImages, encodePendingImage(m.img))
			a.notifyText = ""
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return a, nil

	case tea.KeyPressMsg:
		return a.handleKeyPress(m)

	case tea.PasteMsg:
		m.Content = normalizePasteLineEndings(m.Content)
		a.mu.Lock()
		if n := len(a.dialogs); n > 0 {
			d := &a.dialogs[n-1]
			if d.Editor != nil {
				// A paste into a top editor dialog keeps its line breaks.
				d.Editor.SetWidth(maxInt(1, a.cols))
				prevH := d.Editor.Height()
				cmd := d.Editor.Update(m)
				if d.Editor.Height() != prevH {
					a.syncViewportHeightLocked()
				}
				a.mu.Unlock()
				return a, cmd
			}
			if d.Request.Method == "input" {
				pasted := strings.ReplaceAll(m.Content, "\n", " ")
				insertSingleLineText(&d.Input, &d.InputCursorBack, pasted)
				a.syncViewportHeightLocked()
				a.mu.Unlock()
				return a, nil
			}
			a.mu.Unlock()
			return a, nil
		}
		hasInfo := a.infoPanel != nil
		hasOverlay := len(a.overlays) > 0
		hasSemOverlay := a.activeSemanticOverlayLocked() != nil
		hasPicker := a.picker != nil
		if hasInfo || hasOverlay || hasSemOverlay || hasPicker {
			a.mu.Unlock()
			return a, nil
		}
		if a.search.active {
			pasted := strings.ReplaceAll(m.Content, "\n", " ")
			if insertSingleLineText(&a.search.query, &a.search.cursorBack, pasted) {
				a.refreshTranscriptSearchLocked(true)
			}
			a.mu.Unlock()
			return a, nil
		}
		prevHeight := a.editor.Height()
		prevAC := autocompleteInlineRowCount(a.autocomplete)
		cmd := a.editor.Update(m)
		text := a.editor.Text()
		var acCmd tea.Cmd
		a.autocomplete, acCmd = a.computeAutocompleteLocked(text)
		if a.editor.Height() != prevHeight || autocompleteInlineRowCount(a.autocomplete) != prevAC {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()

		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})
		if acCmd != nil {
			return a, tea.Batch(cmd, acCmd)
		}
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
	pal := a.palette

	a.semanticHits = a.semanticHits[:0]
	var lines []string
	for _, l := range a.headerLines {
		lines = append(lines, truncateToWidth(l, cols))
	}
	semHeaderLines, semHeaderHits := a.renderSemanticSlotLocked("header", cols, len(lines))
	lines = append(lines, semHeaderLines...)
	a.semanticHits = append(a.semanticHits, semHeaderHits...)

	vh, inlineSlotLines, inlineCur := a.frameLayoutLocked()
	var scrollbar []string
	if a.scrollbarVisibleLocked(vh) {
		scrollbar = renderScrollbar(a.vp.LineCount(), vh, a.vp.ScrollTop, pal)
	}
	lineW := cols
	if scrollbar != nil && cols > 1 {
		lineW = cols - 1
	}

	var selA, selB textPos
	if a.hasSelection {
		selA, selB = normalizeSelection(a.selStart, a.selEnd)
	}

	vpTopY := len(lines)
	visible := a.vp.VisibleSlice(vh)
	searchHL := a.transcriptSearchHighlights()
	for i, l := range visible {
		docLine := a.vp.ScrollTop + i
		if spans := searchHL[docLine]; len(spans) > 0 {
			l = highlightSearchLine(l, spans, pal)
		}
		if a.hasSelection && !a.selScreenMode && docLine >= selA.Line && docLine <= selB.Line {
			c0 := 0
			c1 := maxInt(0, lineW-1)
			if docLine == selA.Line {
				c0 = selA.Col
			}
			if docLine == selB.Line {
				c1 = selB.Col
			}
			l = highlightLineSelection(l, c0, c1, pal)
		} else if a.isDocLineHoveredLocked(docLine) {
			l = highlightLineHover(l, lineW, pal)
		}
		l = truncateToWidth(l, lineW)
		if scrollbar != nil && cols > 1 && i < len(scrollbar) {
			pad := maxInt(0, lineW-ansi.StringWidth(l))
			l = l + strings.Repeat(" ", pad) + scrollbar[i]
		}
		lines = append(lines, l)
	}
	waitLines := a.liveWaitingActivityLinesLocked(cols)
	for _, l := range waitLines {
		lines = append(lines, truncateToWidth(l, cols))
	}
	for i := len(visible); i < vh && len(lines) < rows; i++ {
		if scrollbar != nil && cols > 1 && i < len(scrollbar) {
			lines = append(lines, strings.Repeat(" ", lineW)+scrollbar[i])
		} else {
			lines = append(lines, "")
		}
	}

	// Overlay Pi Core's centered clickable scroll-to-end pill on the bottom
	// viewport row whenever the user is scrolled up (!FollowEnd).
	a.scrollToEndPill = scrollPillRect{}
	if !a.vp.FollowEnd && a.vp.LineCount() > vh && vh > 0 {
		pillRow := vpTopY + vh - 1
		if pillRow >= 0 && pillRow < len(lines) {
			pill := a.renderScrollToEndPillLocked(cols, pal)
			labelWidth := ansi.StringWidth(pill)
			col := maxInt(0, (cols-labelWidth)/2)
			avail := maxInt(0, lineW-col)
			text := ansi.Truncate(pill, avail, "")
			textW := ansi.StringWidth(text)
			if textW > 0 {
				lines[pillRow] = compositeOverlayLine(lines[pillRow], text, col, textW, cols)
				a.scrollToEndPill = scrollPillRect{active: true, row: pillRow, col: col, width: textW}
			}
		}
	}

	above, below := a.collectWidgetsLocked()
	// Match Pi Core's widgetContainerAbove (interactive-mode.ts renderWidgets):
	// always keep a 1-row blank spacer between the transcript and the editor/widgets.
	lines = append(lines, "")
	for _, l := range above {
		lines = append(lines, truncateToWidth(l, cols))
	}
	semAboveLines, semAboveHits := a.renderSemanticSlotLocked("aboveEditor", cols, len(lines))
	lines = append(lines, semAboveLines...)
	a.semanticHits = append(a.semanticHits, semAboveHits...)

	hasOverlay := len(a.overlays) > 0
	hasDialog := len(a.dialogs) > 0
	hasPicker := a.picker != nil
	inlinePicker := a.inlinePickerOpenLocked()
	semOverlay := a.activeSemanticOverlayLocked()
	hasSemOverlay := semOverlay != nil
	hasInfo := a.infoPanel != nil
	hasAC := a.autocompleteVisibleLocked()

	if a.notifyText != "" && !hasAC {
		notifyStyle := lipgloss.NewStyle().Foreground(pal.NotifyFg).Bold(true)
		for _, nl := range wrapNotifyLines(a.notifyText, cols, 4) {
			lines = append(lines, notifyStyle.Render(nl))
		}
	}

	strip := a.queuedStripLinesLocked(cols)
	for i, l := range strip {
		style := lipgloss.NewStyle().Foreground(pal.MutedFg)
		if a.sendNowPending && i == len(strip)-1 {
			style = lipgloss.NewStyle().Foreground(pal.WarningFg)
		}
		lines = append(lines, style.Render(l))
	}
	for _, l := range a.pendingImageStripLines(cols) {
		lines = append(lines, lipgloss.NewStyle().Foreground(pal.MutedFg).Render(l))
	}
	for _, l := range a.backgroundHintLinesLocked(cols) {
		lines = append(lines, lipgloss.NewStyle().Foreground(pal.MutedFg).Render(l))
	}

	sepY := len(lines)
	if a.search.active {
		lines = append(lines, a.renderSearchBarLocked(cols))
		sepY = len(lines)
	}
	edTopY := sepY + 1
	var dialogCur *tea.Cursor
	if hasDialog {
		// As in Core, an active extension dialog takes the place of the editor and its borders.
		lines = append(lines, inlineSlotLines...)
		if inlineCur != nil {
			c := *inlineCur
			c.Y = minInt(maxInt(0, rows-1), sepY+c.Y)
			c.X = minInt(maxInt(0, cols-1), maxInt(0, c.X))
			dialogCur = &c
		}
	} else if inlinePicker {
		// As in Core, the picker takes the place of the editor, its borders and the status they carry.
		lines = append(lines, inlineSlotLines...)
	} else {
		sepFg := a.editorBorderColorLocked(pal)
		var sep string
		if st, ok := a.topStatusLocked(time.Now()); ok {
			sep = renderStatusTopBorder(cols, pal, sepFg, st, "")
		} else {
			sep = renderTopEditorBorder(cols, sepFg, pal.AccentFg, "")
		}
		lines = append(lines, sep)
		editorFocused := !hasOverlay && !hasDialog && !hasPicker && !hasSemOverlay && !hasInfo && !a.search.active
		lines = append(lines, strings.Split(a.editor.ViewWithCursor(editorFocused), "\n")...)
		lines = append(lines, renderBottomEditorBorder(cols, sepFg, pal.AccentFg))
		if hasAC {
			lines = append(lines, renderInlineAutocompleteLines(a.autocomplete, cols, pal)...)
		}
	}

	for _, l := range below {
		lines = append(lines, truncateToWidth(l, cols))
	}
	semBelowLines, semBelowHits := a.renderSemanticSlotLocked("belowEditor", cols, len(lines))
	lines = append(lines, semBelowLines...)
	a.semanticHits = append(a.semanticHits, semBelowHits...)

	// The Core-style footer shows statuses in its right half, so the status
	// row appears only when an extension footer or no default footer is shown.
	if a.showStatusesRowLocked() && !a.defaultFooterShownLocked(cols, pal) {
		keys := make([]string, 0, len(a.statuses))
		for k := range a.statuses {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, a.statuses[k])
		}
		statusLine := lipgloss.NewStyle().Foreground(pal.MutedFg).Render(truncateToWidth(strings.Join(parts, " | "), cols))
		lines = append(lines, statusLine)
	}

	if len(a.footerLines) > 0 {
		for _, l := range a.footerLines {
			lines = append(lines, truncateToWidth(l, cols))
		}
	}
	semFooterLines, semFooterHits := a.renderSemanticSlotLocked("footer", cols, len(lines))
	lines = append(lines, semFooterLines...)
	a.semanticHits = append(a.semanticHits, semFooterHits...)
	if len(a.footerLines) == 0 && len(semFooterLines) == 0 {
		lines = append(lines, a.defaultFooterLinesLocked(cols, pal)...)
	}

	if len(lines) > rows {
		lines = lines[:rows]
	}

	a.lastFrameLines = append(a.lastFrameLines[:0], lines...)

	if a.hasSelection && a.selScreenMode {
		for y := range lines {
			if y >= selA.Line && y <= selB.Line {
				c0 := 0
				c1 := maxInt(0, cols-1)
				if y == selA.Line {
					c0 = selA.Col
				}
				if y == selB.Line {
					c1 = selB.Col
				}
				lines[y] = highlightLineSelection(lines[y], c0, c1, pal)
			}
		}
	}

	content := strings.Join(lines, "\n")

	boxedPicker := hasPicker && !inlinePicker && !hasDialog
	if hasOverlay || boxedPicker || hasSemOverlay || hasInfo {
		layers := []*lipgloss.Layer{
			lipgloss.NewLayer(content).X(0).Y(0).Z(0),
		}
		if boxedPicker {
			box := a.picker.View(pal)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			px := maxInt(0, (cols-bw)/2)
			py := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(px).Y(py).Z(2))
		}
		if hasInfo {
			box := a.infoPanel.View(pal, cols, rows)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			px := maxInt(0, (cols-bw)/2)
			py := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(px).Y(py).Z(4))
		}
		if hasSemOverlay {
			dlgOpts := a.semanticDialogOptionsLocked(semOverlay.SurfaceKey)
			width := maxInt(20, minInt(cols-4, 84))
			if dlgOpts != nil && dlgOpts.Width > 0 {
				width = maxInt(20, minInt(cols-4, dlgOpts.Width))
			}
			surf := semantic.Render(semOverlay.Node, semantic.Options{
				Width:       width,
				IsDark:      pal.IsDark,
				Tokens:      pal.Tokens,
				Expanded:    semOverlay.Expanded,
				SelectedID:  semOverlay.SelectedID,
				Filter:      semOverlay.Filter,
				FocusedID:   semOverlay.FocusedInputID,
				InputValues: semOverlay.InputValues,
				LogOffset:   semOverlay.LogOffset,
			})
			if dlgOpts != nil && dlgOpts.Title != "" {
				surf.Lines = append([]string{lipgloss.NewStyle().Bold(true).Render(dlgOpts.Title)}, surf.Lines...)
				for i := range surf.Targets {
					surf.Targets[i].Line++
				}
			}
			if dlgOpts != nil && dlgOpts.MaxHeight > 0 && len(surf.Lines) > dlgOpts.MaxHeight {
				surf.Lines = surf.Lines[:dlgOpts.MaxHeight]
				kept := surf.Targets[:0]
				for _, t := range surf.Targets {
					if t.Line < dlgOpts.MaxHeight {
						kept = append(kept, t)
					}
				}
				surf.Targets = kept
			}
			box := renderBox(surf.Lines, nil, cols, rows)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			ox := maxInt(0, (cols-bw)/2)
			oy := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(ox).Y(oy).Z(3))
			// renderBox adds a 1-cell border and 1-cell padding around the content.
			for _, t := range surf.Targets {
				y := oy + 1 + t.Line
				if t.Line < 0 || y >= oy+bh-1 {
					continue
				}
				a.semanticHits = append(a.semanticHits, semanticScreenHit{
					SurfaceKey: semOverlay.SurfaceKey,
					ScreenY:    y,
					XStart:     ox + 2 + t.XStart,
					XEnd:       ox + 2 + t.XEnd,
					ActionID:   t.ActionID,
					TargetID:   t.TargetID,
				})
			}
		}
		if hasOverlay {
			ov := a.overlays[len(a.overlays)-1]
			box := renderBox(ov.Lines, ov.Blocked, cols, rows)
			bw := lipgloss.Width(box)
			bh := lipgloss.Height(box)
			ox := maxInt(0, (cols-bw)/2)
			oy := maxInt(0, (rows-bh)/2)
			layers = append(layers, lipgloss.NewLayer(box).X(ox).Y(oy).Z(3))
		}
		content = lipgloss.NewCompositor(layers...).Render()
	}

	if len(a.flashes) > 0 && cols > 0 && rows > 0 {
		finalLines := strings.Split(content, "\n")
		finalLines = compositeFlashes(finalLines, a.flashes, cols, rows)
		content = strings.Join(finalLines, "\n")
	}

	var cur *tea.Cursor
	if dialogCur != nil {
		cur = dialogCur
	} else if !hasOverlay && !hasDialog && !hasPicker && !hasSemOverlay && !hasInfo && !a.search.active {
		if c := a.editor.Cursor(); c != nil {
			c.Y = minInt(maxInt(0, rows-1), edTopY+c.Y)
			c.X = minInt(maxInt(0, cols-1), maxInt(0, c.X))
			cur = c
		}
	}
	mouseDisabled := a.mouseDisabled
	a.mu.Unlock()

	v := tea.NewView(content)
	v.AltScreen = true
	if mouseDisabled {
		v.MouseMode = tea.MouseModeNone
	} else {
		v.MouseMode = tea.MouseModeAllMotion
	}
	v.Cursor = cur

	a.perfMu.Lock()
	a.lastViewDur = time.Since(start)
	a.perfMu.Unlock()

	return v
}

func (a *App) handleKeyPress(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	if msg.String() == "alt+m" {
		a.mu.Lock()
		a.mouseDisabled = !a.mouseDisabled
		a.selecting = false
		a.hasSelection = false
		a.hoverActive = false
		if a.mouseDisabled {
			a.notifyText = "Mouse capture off — native terminal selection enabled (Alt+M to re-enable)"
		} else {
			a.notifyText = "Mouse capture on — drag to copy, Alt+M for native terminal selection"
		}
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, nil
	}
	a.mu.Lock()
	hasDialog := len(a.dialogs) > 0
	hasOverlay := len(a.overlays) > 0
	hasPicker := a.picker != nil
	hasSemOverlay := a.activeSemanticOverlayLocked() != nil
	var activeOverlayID string
	if hasOverlay {
		activeOverlayID = a.overlays[len(a.overlays)-1].ID
	}
	a.mu.Unlock()

	if hasDialog {
		return a, a.handleDialogKey(msg)
	}

	a.mu.Lock()
	hasInfo := a.infoPanel != nil
	a.mu.Unlock()
	if hasInfo {
		a.handleInfoPanelKey(msg)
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

	if hasSemOverlay {
		a.handleSemanticOverlayKey(msg)
		return a, nil
	}

	if hasPicker {
		return a, a.handlePickerKey(msg)
	}

	return a.handleEditorKey(msg)
}

// handleDialogKey routes a key to the top dialog. It returns a command when the
// key starts an external editor handoff.
func (a *App) handleDialogKey(msg tea.KeyPressMsg) tea.Cmd {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.dialogs) == 0 {
		return nil
	}
	d := &a.dialogs[len(a.dialogs)-1]
	req := d.Request

	closeDialog := func(send func()) {
		a.dialogs = a.dialogs[:len(a.dialogs)-1]
		a.syncViewportHeightLocked()
		a.enqueueSend(send)
	}

	keyStr := msg.String()
	if pickerHit(a.kb, keyStr, kbSelectCancel, "esc", "ctrl+c") {
		id := req.ID
		closeDialog(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendUIResponseCancelled(id)
			}
		})
		return nil
	}

	if req.Method == "editor" && d.Editor != nil {
		return a.handleEditorDialogKey(d, msg, closeDialog)
	}

	switch req.Method {
	case "confirm":
		switch {
		case keyStr == "1":
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, true)
				}
			})
		case keyStr == "2":
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, false)
				}
			})
		case pickerHit(a.kb, keyStr, kbSelectUp, "up") || keyStr == "k":
			if d.Selected > 0 {
				d.Selected--
			}
		case pickerHit(a.kb, keyStr, kbSelectDown, "down") || keyStr == "j":
			if d.Selected < 1 {
				d.Selected++
			}
		case pickerHit(a.kb, keyStr, kbSelectPageUp, "pgup"):
			d.Selected = 0
		case pickerHit(a.kb, keyStr, kbSelectPageDown, "pgdown"):
			d.Selected = 1
		case pickerHit(a.kb, keyStr, kbSelectConfirm, "enter"):
			id := req.ID
			confirmed := d.Selected == 0
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, confirmed)
				}
			})
		case keyStr == "y" || keyStr == "Y" || keyStr == "n" || keyStr == "N":
			id := req.ID
			confirmed := keyStr == "y" || keyStr == "Y"
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseConfirmed(id, confirmed)
				}
			})
		}

	case "select":
		if n := len(keyStr); n == 1 && keyStr[0] >= '1' && keyStr[0] <= '9' {
			// A digit answers at once with that option; a digit past the last
			// option does nothing.
			if idx := int(keyStr[0] - '1'); idx < len(req.Options) {
				val := req.Options[idx]
				id := req.ID
				closeDialog(func() {
					if a.cfg.Client != nil {
						_ = a.cfg.Client.SendUIResponseValue(id, val)
					}
				})
			}
			return nil
		}
		switch {
		case pickerHit(a.kb, keyStr, kbSelectUp, "up") || keyStr == "k":
			if d.Selected > 0 {
				d.Selected--
				a.syncViewportHeightLocked()
			}
		case pickerHit(a.kb, keyStr, kbSelectDown, "down") || keyStr == "j":
			if d.Selected+1 < len(req.Options) {
				d.Selected++
				a.syncViewportHeightLocked()
			}
		case pickerHit(a.kb, keyStr, kbSelectPageUp, "pgup"):
			if d.Selected > 0 {
				d.Selected = maxInt(0, d.Selected-dialogMaxOptions)
				a.syncViewportHeightLocked()
			}
		case pickerHit(a.kb, keyStr, kbSelectPageDown, "pgdown"):
			if len(req.Options) > 0 && d.Selected+1 < len(req.Options) {
				d.Selected = minInt(len(req.Options)-1, d.Selected+dialogMaxOptions)
				a.syncViewportHeightLocked()
			}
		case pickerHit(a.kb, keyStr, kbSelectConfirm, "enter"):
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

	case "input":
		if pickerHit(a.kb, keyStr, kbSelectConfirm, "enter") || a.kb.hit(keyStr, kbInputSubmit) {
			val := d.Input
			id := req.ID
			closeDialog(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendUIResponseValue(id, val)
				}
			})
			return nil
		}
		if _, changed := editSingleLineInput(&d.Input, &d.InputCursorBack, msg, a.kb); changed {
			a.syncViewportHeightLocked()
		}
	}
	return nil
}

// handleEditorDialogKey edits an editor dialog's text. Enter sends the whole
// text, including when it is empty; the external-editor key starts a handoff
// tagged with the dialog's request id; every other key goes to the field.
// Caller holds a.mu.
func (a *App) handleEditorDialogKey(d *dialogEntry, msg tea.KeyPressMsg, closeDialog func(func())) tea.Cmd {
	req := d.Request
	keyStr := msg.String()
	if d.Editor.InJumpMode() {
		if a.kb.hit(keyStr, kbEditorJumpForward) || a.kb.hit(keyStr, kbEditorJumpBackward) {
			d.Editor.CancelJumpMode()
			return nil
		}
		if _, ok := printableJumpRune(msg); ok {
			return d.Editor.Update(msg)
		}
		d.Editor.CancelJumpMode()
	}
	switch {
	case a.kb.hit(keyStr, kbInputSubmit) || keyStr == "enter":
		val := d.Editor.Text()
		id := req.ID
		closeDialog(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendUIResponseValue(id, val)
			}
		})
		return nil
	case a.kb.hit(keyStr, kbEditorExternal):
		argv := a.editorArgv()
		return startDialogExternalEdit(req.ID, d.Editor.Text(), argv)
	default:
		d.Editor.SetWidth(maxInt(1, a.cols))
		prevH := d.Editor.Height()
		cmd := d.Editor.Update(msg)
		if d.Editor.Height() != prevH {
			a.syncViewportHeightLocked()
		}
		return cmd
	}
}

func (a *App) handleEditorKey(msg tea.KeyPressMsg) (tea.Model, tea.Cmd) {
	a.mu.Lock()
	keyStr := msg.String()
	vh := a.computeViewportHeightLocked()

	if a.search.active && a.handleTranscriptSearchKeyLocked(msg) {
		return a, nil
	}

	// Character jump mode intercepts the next printable rune or a repeat of the
	// jump trigger; any other control key cancels jump mode and falls through.
	if a.editor.InJumpMode() {
		if a.kb.hit(keyStr, kbEditorJumpForward) || a.kb.hit(keyStr, kbEditorJumpBackward) {
			a.editor.CancelJumpMode()
			a.mu.Unlock()
			return a, nil
		}
		if _, ok := printableJumpRune(msg); ok {
			cmd := a.editor.Update(msg)
			a.mu.Unlock()
			return a, cmd
		}
		a.editor.CancelJumpMode()
	}

	switch {
	case a.kb.hit(keyStr, kbClear):
		// Core's Ctrl+C: a second press within 500ms exits; the first clears the editor.
		// It never aborts a running turn (Esc does that).
		now := time.Now()
		if !a.lastCtrlCAt.IsZero() && now.Sub(a.lastCtrlCAt) < ctrlCDoublePressWindow {
			a.mu.Unlock()
			return a, tea.Quit
		}
		a.lastCtrlCAt = now
		prevH := a.editor.Height()
		prevAC := autocompleteInlineRowCount(a.autocomplete)
		a.editor.Clear()
		a.autocomplete = autocompleteState{}
		if a.editor.Height() != prevH || prevAC != 0 {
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

	case a.kb.hit(keyStr, kbExit):
		if a.editor.IsEmpty() {
			a.mu.Unlock()
			return a, tea.Quit
		}

	case a.kb.hit(keyStr, kbSuspend):
		a.mu.Unlock()
		return a, tea.Suspend

	case a.kb.hit(keyStr, kbEditorExternal):
		text := a.editor.Text()
		argv := a.editorArgv()
		a.mu.Unlock()
		return a, startExternalEdit(text, argv)

	case a.kb.hit(keyStr, kbClipboardPasteImage):
		reader := a.clipboard
		a.mu.Unlock()
		return a, readClipboardImageCmd(reader)

	case keyStr == "backspace":
		if a.editor.IsEmpty() && len(a.pendingImages) > 0 {
			a.pendingImages = a.pendingImages[:len(a.pendingImages)-1]
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			return a, nil
		}
	case a.kb.hit(keyStr, kbAltSearch):
		a.openTranscriptSearchLocked("")
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbToolsExpand):
		next := activityFull
		if a.activityMode == activityFull {
			next = activityHeadTail
		}
		a.toggleAllActivityLocked(next)
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbToolsInspect):
		next := activityInspect
		if a.activityMode == activityInspect {
			next = activityHeadTail
		}
		a.toggleAllActivityLocked(next)
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbToolsCollapseAll):
		a.toggleAllActivityLocked(activityHeadTail)
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbToolsExpandAll):
		a.toggleAllActivityLocked(activityFull)
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbThinkingToggle):
		a.toggleThinkingVisibilityLocked()
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbThinkingCycle):
		cmd := a.cycleThinkingCmdLocked()
		a.mu.Unlock()
		return a, cmd

	case a.kb.hit(keyStr, kbThinkingSave):
		level := strings.TrimSpace(a.sessionState.ThinkingLevel)
		if level == "" {
			toastCmd := a.setTransientNotifyLocked("No active thinking level to save", 4*time.Second)
			a.mu.Unlock()
			return a, toastCmd
		}
		var modelCopy *rpc.ModelInfo
		if a.sessionState.Model != nil {
			m := *a.sessionState.Model
			modelCopy = &m
		}
		agentDir := a.agentDir
		err := writeDefaultThinkingLevel(agentDir, level, modelCopy)
		var toastCmd tea.Cmd
		if err != nil {
			a.logDebug("thinking_save_error", map[string]any{"error": err.Error()})
			toastCmd = a.setTransientNotifyLocked("Thinking level not saved: "+err.Error(), 6*time.Second)
		} else {
			toastCmd = a.setTransientNotifyLocked("Default thinking level: "+level, 4*time.Second)
		}
		a.mu.Unlock()
		return a, toastCmd

	case a.kb.hit(keyStr, kbModelCycleBackward):
		cmd := a.cycleModelBackwardCmdLocked()
		a.mu.Unlock()
		return a, cmd

	case a.kb.hit(keyStr, kbModelSelect):
		a.notifyText = "Loading models..."
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, a.loadPickerCmd(pickerModel)

	case a.kb.hit(keyStr, kbInterrupt):
		a.loadingPicker = ""
		if a.autocomplete.Active {
			a.autocomplete = autocompleteState{}
			a.syncViewportHeightLocked()
			a.mu.Unlock()
			return a, nil
		}
		if e := a.bashActive; e != nil && e.running && !e.cancelled {
			return a.abortBashLocked()
		}
		if a.isStreaming || a.opStatusLocked() != opNone {
			// Esc aborts whatever the top border is showing: the turn, compaction, a
			// retry countdown, or a branch summary. Pi's abort cancels all of them. A
			// streaming abort also puts queued messages back in the editor so they are
			// not lost.
			streaming := a.isStreaming
			restored := 0
			if streaming {
				restored = a.restoreQueuedToEditorLocked()
			}
			text := a.editor.Text()
			ctx := a.callCtxLocked()
			a.mu.Unlock()
			send := func() {
				if client := a.cfg.Client; client != nil {
					if restored > 0 {
						_ = client.SendEditorState(text)
						_, _ = client.Call(ctx, "clear_queue", nil)
					}
					_, _ = client.Call(ctx, "abort", nil)
				}
			}
			if streaming {
				a.enqueueSend(send)
			} else {
				// Off the serial queue: an extension command's prompt holds that queue until
				// it finishes, so an abort queued behind it would arrive too late.
				go send()
			}
			return a, nil
		}
		if strings.TrimSpace(a.editor.Text()) == "" {
			now := time.Now()
			if !a.lastEscAt.IsZero() && now.Sub(a.lastEscAt) <= doubleEscapeWindow {
				a.lastEscAt = time.Time{}
				kind, ok := a.doubleEscapePickerLocked()
				a.mu.Unlock()
				if ok {
					return a, a.loadPickerCmd(kind)
				}
				return a, nil
			}
			a.lastEscAt = now
		}

	case a.kb.hit(keyStr, kbMessageCopy):
		if a.hasSelection {
			sourceLines := a.vp.Lines()
			if a.selScreenMode {
				sourceLines = a.lastFrameLines
			}
			selected := extractSelectedText(sourceLines, a.selStart, a.selEnd)
			if selected != "" {
				a.hasSelection = false
				flashCmd := a.flashLocked("Copied!", defaultFlashDuration)
				a.mu.Unlock()
				return a, tea.Batch(tea.SetClipboard(selected), flashCmd)
			}
		}
		a.mu.Unlock()
		return a, a.runQuickSessionCommand("copy", "")

	case a.kb.hit(keyStr, kbMessageDequeue):
		if len(a.queuedSteer)+len(a.queuedFollowUp)+len(a.compactionQueue) > 0 {
			a.restoreQueuedToEditorLocked()
			text := a.editor.Text()
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			ctx := a.callCtxLocked()
			a.mu.Unlock()
			a.enqueueSend(func() {
				if client := a.cfg.Client; client != nil {
					_ = client.SendEditorState(text)
					_, _ = client.Call(ctx, "clear_queue", nil)
				}
			})
			return a, nil
		}

	case a.kb.hit(keyStr, kbEditorHistoryPrevious):
		a.autocomplete = autocompleteState{}
		if a.editor.HistoryUp() {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()
		return a, nil

	case a.kb.hit(keyStr, kbEditorHistoryNext):
		a.autocomplete = autocompleteState{}
		if a.editor.HistoryDown() {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()
		return a, nil

	case keyStr == "up":
		if a.autocomplete.Active && len(a.autocomplete.Items) > 0 {
			if a.autocomplete.Selected > 0 {
				a.autocomplete.Selected--
			} else {
				a.autocomplete.Selected = len(a.autocomplete.Items) - 1
			}
			a.mu.Unlock()
			return a, nil
		}
		if a.editor.HistoryUp() {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			return a, nil
		}

	case a.kb.hit(keyStr, kbModelCycleForward):
		cmd := a.cycleModelCmdLocked()
		a.mu.Unlock()
		return a, cmd

	case keyStr == "down" || keyStr == "ctrl+n":
		if a.autocomplete.Active && len(a.autocomplete.Items) > 0 {
			a.autocomplete.Selected = (a.autocomplete.Selected + 1) % len(a.autocomplete.Items)
			a.mu.Unlock()
			return a, nil
		}
		if keyStr == "down" && a.editor.HistoryDown() {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			return a, nil
		}

	case keyStr == "tab":
		if a.autocomplete.Active && len(a.autocomplete.Items) > 0 {
			prevH := a.editor.Height()
			completed := applyCompletion(a.editor.Text(), a.autocomplete)
			a.editor.SetText(completed)
			a.autocomplete = autocompleteState{}
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			_ = prevH
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendEditorState(completed)
				}
			})
			return a, nil
		}
	case a.kb.hit(keyStr, kbAltPageUp):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		step := maxInt(1, vh-2)
		if a.vp.LineCount() > vh {
			a.vp.ScrollBy(-step, vh)
		}
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltPageDown):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		step := maxInt(1, vh-2)
		a.vp.ScrollBy(step, vh)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltHalfPageUp):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		step := maxInt(1, vh/2)
		a.vp.ScrollBy(-step, vh)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltHalfPageDown):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		step := maxInt(1, vh/2)
		a.vp.ScrollBy(step, vh)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltLineUp):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		a.vp.ScrollBy(-1, vh)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltLineDown):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		a.vp.ScrollBy(1, vh)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbSessionNew):
		ctx := a.callCtxLocked()
		a.mu.Unlock()
		a.enqueueSend(func() {
			if client := a.cfg.Client; client != nil {
				_ = client.SendEditorState("")
				resp, err := client.Call(ctx, "new_session", nil)
				a.finishNewSession(ctx, client, resp, err)
			}
		})
		return a, nil

	case a.kb.hit(keyStr, kbSessionTree):
		a.notifyText = "Loading session tree..."
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, a.loadPickerCmd(pickerTree)

	case a.kb.hit(keyStr, kbSessionFork):
		a.notifyText = "Loading fork points..."
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, a.loadPickerCmd(pickerFork)

	case a.kb.hit(keyStr, kbSessionResume):
		a.notifyText = "Loading sessions..."
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, a.loadPickerCmd(pickerResume)

	case a.kb.hit(keyStr, kbAltPreviousPrompt):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		a.jumpPromptLocked(-1)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltNextPrompt):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		a.jumpPromptLocked(1)
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltTop):
		oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
		if a.vp.LineCount() > vh {
			a.vp.ScrollTo(0, vh, true)
		} else {
			a.vp.ScrollToEnd(vh)
		}
		var hideCmd tea.Cmd
		if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
			_, hideCmd = a.markScrollbarActivityLocked(vh)
		}
		a.mu.Unlock()
		return a, hideCmd

	case a.kb.hit(keyStr, kbAltBottom):
		if !a.vp.FollowEnd {
			a.vp.ScrollToEnd(vh)
			_, hideCmd := a.markScrollbarActivityLocked(vh)
			a.mu.Unlock()
			return a, hideCmd
		}
		a.mu.Unlock()
		return a, nil

	case keyStr == "end":
		if !a.vp.FollowEnd && a.editor.IsEmpty() {
			a.vp.ScrollToEnd(vh)
			_, hideCmd := a.markScrollbarActivityLocked(vh)
			a.mu.Unlock()
			return a, hideCmd
		}

	case a.kb.hit(keyStr, kbToolsBackground) && a.isStreaming && a.runningBashLocked():
		// Ctrl+B: move the running foreground bash command to a background task
		// without killing it. Outside a running bash command the key is not ours.
		ctx := a.callCtxLocked()
		a.mu.Unlock()
		a.enqueueSend(func() { a.backgroundRunningTool(ctx) })
		return a, nil

	case a.kb.hit(keyStr, kbMessageSendNow):
		// Ctrl+Enter: interrupt and send immediately (or flush queued prompts
		// when the editor is empty), matching Pi Core's app.message.sendNow.
		// Never abort an active compaction with Ctrl+Enter; queued messages
		// will flush automatically once compaction completes.
		if a.isCompacting {
			a.mu.Unlock()
			return a, nil
		}
		if a.isStreaming {
			// Core's Ctrl+Enter: the queued messages and the draft become one prompt. The
			// backend queue is cleared first so they are not delivered twice. A running
			// foreground bash command is backgrounded, not killed; when that fails, the
			// turn is aborted and the prompt sent instead.
			backgroundBash := a.runningBashLocked()
			parts := a.takeQueuedLocked()
			if !a.editor.IsEmpty() {
				text := a.editor.Text()
				a.editor.AddToHistory(text)
				a.editor.Clear()
				a.autocomplete = autocompleteState{}
				parts = append(parts, text)
			}
			combined := strings.TrimSpace(strings.Join(parts, "\n"))
			if combined == "" && len(a.pendingImages) == 0 {
				ctx := a.callCtxLocked()
				a.mu.Unlock()
				if backgroundBash {
					a.enqueueSend(func() { a.backgroundRunningTool(ctx) })
				}
				return a, nil
			}
			if combined != "" {
				a.appendUserPromptLocked(combined)
			}
			seq := a.beginSendNowLocked()
			steerParams := map[string]any{"message": combined}
			attached := a.attachPendingImagesLocked(steerParams)
			promptParams := map[string]any{"message": combined, "streamingBehavior": "steer"}
			if imgs, ok := steerParams["images"]; ok {
				promptParams["images"] = imgs
			}
			// A plain draft steers the turn after the command moves to background; slash commands
			// and bash input keep the abort-and-send path.
			steerAfterBackground := backgroundBash && !strings.HasPrefix(combined, "/") && !strings.HasPrefix(combined, "!")
			ctx := a.callCtxLocked()
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			a.enqueueSend(func() {
				client := a.cfg.Client
				if client == nil {
					a.endSendNow(seq)
					return
				}
				_ = client.SendEditorState("")
				_, _ = client.Call(ctx, "clear_queue", nil)
				backgrounded := backgroundBash && a.backgroundRunningTool(ctx)
				if backgrounded && steerAfterBackground {
					a.dispatchPromptRPC(ctx, "steer", steerParams, combined, attached...)
					a.endSendNow(seq)
					return
				}
				_, _ = client.Call(ctx, "abort", nil)
				a.dispatchPromptRPC(ctx, "prompt", promptParams, combined, attached...)
				a.endSendNow(seq)
			})
			return a, nil
		}
		if !a.editor.IsEmpty() || len(a.pendingImages) > 0 {
			promptText := a.editor.Text()
			a.editor.AddToHistory(promptText)
			a.editor.Clear()
			a.autocomplete = autocompleteState{}
			trimmed := strings.TrimSpace(promptText)
			if trimmed != "" && !a.isExtensionSlashCommandLocked(trimmed) && !(strings.HasPrefix(trimmed, "/") && !a.commandsFetched && a.cfg.Client != nil) {
				a.appendUserPromptLocked(promptText)
			}
			params := map[string]any{"message": promptText, "streamingBehavior": "steer"}
			attached := a.attachPendingImagesLocked(params)
			ctx := a.callCtxLocked()
			seq := a.beginSendNowLocked()
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendEditorState("")
					a.dispatchPromptRPC(ctx, "prompt", params, promptText, attached...)
				}
				a.endSendNow(seq)
			})
			return a, nil
		}
		a.mu.Unlock()
		return a, nil

	case keyStr == "enter" || a.kb.hit(keyStr, kbMessageFollowUp):
		if !a.editor.IsEmpty() || len(a.pendingImages) > 0 {
			promptText := a.editor.Text()
			if a.autocomplete.Active && a.autocomplete.Mode == completionSlash && len(a.autocomplete.Items) > 0 {
				sel := a.autocomplete.Items[minInt(maxInt(0, a.autocomplete.Selected), len(a.autocomplete.Items)-1)]
				if strings.TrimSpace(promptText) != sel.InsertText {
					promptText = sel.InsertText
				}
			}
			prevH := a.editor.Height()
			prevAC := autocompleteInlineRowCount(a.autocomplete)
			a.editor.AddToHistory(promptText)
			a.editor.Clear()
			a.autocomplete = autocompleteState{}
			if a.editor.Height() != prevH || prevAC != 0 {
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			}
			trimmed := strings.TrimSpace(promptText)
			if name, arg, ok := parseQuickSessionCommand(trimmed); ok {
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.runQuickSessionCommand(name, arg)
			}
			if query, ok := parseSearchCommand(trimmed); ok {
				a.openTranscriptSearchLocked(query)
				a.mu.Unlock()
				return a, nil
			}
			if arg, ok := parseThinkingCommand(trimmed); ok {
				if arg == "" {
					a.notifyText = "Loading thinking levels..."
					a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
					a.mu.Unlock()
					a.enqueueSendEditorEmpty()
					return a, a.loadPickerCmd(pickerThinking)
				}
				cmd := a.setThinkingCmdLocked(arg)
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, cmd
			}
			if trimmed == "/history" || strings.HasPrefix(trimmed, "/history ") {
				arg := ""
				if strings.HasPrefix(trimmed, "/history ") {
					arg = strings.TrimSpace(trimmed[len("/history "):])
				}
				switch strings.ToLower(arg) {
				case "all":
					a.appendTranscriptNoticeLocked("Full transcript history is already visible.", "info")
				case "reset":
					a.appendTranscriptNoticeLocked("Transcript view reset to recent window.", "info")
				case "", "more":
					a.appendTranscriptNoticeLocked("All transcript history is already visible.", "info")
				default:
					if n, err := strconv.Atoi(arg); err != nil || n <= 0 {
						a.appendTranscriptNoticeLocked("Usage: /history [more|all|reset|<count>]", "warning")
					} else {
						a.appendTranscriptNoticeLocked("All transcript history is already visible.", "info")
					}
				}
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, nil
			}
			switch trimmed {
			case "/model":
				a.notifyText = "Loading models..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerModel)
			case "/scoped-models":
				a.notifyText = "Loading scoped models..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerScopedModels)
			case "/theme":
				a.notifyText = "Loading themes..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerTheme)
			case "/settings":
				a.notifyText = "Loading settings..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerSettings)
			case "/tree":
				a.notifyText = "Loading session tree..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerTree)
			case "/fork":
				a.notifyText = "Loading fork points..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerFork)
			case "/clone":
				a.notifyText = "Cloning session..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.cloneCmd()
			case "/resume":
				a.notifyText = "Loading sessions..."
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, a.loadPickerCmd(pickerResume)
			case "/reload":
				a.themeSetting = readThemeSetting(a.agentDir)
				a.kb = loadKeybindingTable(a.agentDir)
				a.editor.ApplyKeybindings(a.kb)
				a.prefs = readLocalSettings(a.agentDir)
				a.hasSessionScopedModels = false
				a.sessionScopedModels = nil
				a.showThinking = !a.prefs.HideThinking
				a.applyThemeLocked(a.palette.IsDark)
				a.redrawWelcomeHeaderLocked()
				ctx := a.callCtxLocked()
				client := a.cfg.Client
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				if client == nil {
					return a, nil
				}
				return a, func() tea.Msg {
					cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
					defer cancel()
					resp, err := client.Call(cctx, "reload", nil)
					if reason := rpcCallFailureReason("reload", resp, err); reason != "" {
						return reloadDoneMsg{reloadErr: reason}
					}
					state, err := client.GetState(cctx)
					if err != nil {
						return reloadDoneMsg{reloadErr: err.Error()}
					}
					msgs, err := client.GetTranscriptMessages(cctx)
					if err != nil {
						return reloadDoneMsg{reloadErr: err.Error()}
					}
					cmds, cmdErr := client.GetCommands(cctx)
					return reloadDoneMsg{
						hydrated: sessionHydratedMsg{state: state, messages: msgs},
						commands: cmds,
						cmdErr:   cmdErr,
					}
				}
			case "/clear":
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, nil
			case "/abort":
				ctx := a.callCtxLocked()
				a.mu.Unlock()
				a.enqueueSend(func() {
					if a.cfg.Client != nil {
						_ = a.cfg.Client.SendEditorState("")
						_, _ = a.cfg.Client.Call(ctx, "abort", nil)
					}
				})
				return a, nil
			case "/new":
				ctx := a.callCtxLocked()
				a.mu.Unlock()
				// The call stays on the outbound queue so a prompt typed afterwards
				// cannot overtake it.
				a.enqueueSend(func() {
					if client := a.cfg.Client; client != nil {
						_ = client.SendEditorState("")
						resp, err := client.Call(ctx, "new_session", nil)
						a.finishNewSession(ctx, client, resp, err)
					}
				})
				return a, nil
			case "/compact":
				ctx := a.callCtxLocked()
				a.mu.Unlock()
				go a.submitCompact(ctx)
				return a, nil
			}
			if command, excluded, ok := parseBashInput(trimmed); ok {
				return a.submitBashLocked(command, excluded, promptText)
			}
			if a.isCompacting && !a.isExtensionSlashCommandLocked(trimmed) {
				if trimmed == "" && len(a.pendingImages) == 0 {
					a.mu.Unlock()
					return a, nil
				}
				mode := "steer"
				if a.kb.hit(keyStr, kbMessageFollowUp) {
					mode = "follow_up"
				}
				cmd := a.queueCompactionMessageLocked(promptText, mode)
				a.mu.Unlock()
				a.enqueueSendEditorEmpty()
				return a, cmd
			}
			if a.isStreaming && !strings.HasPrefix(trimmed, "/") {
				if trimmed == "" && len(a.pendingImages) == 0 {
					a.mu.Unlock()
					return a, nil
				}
				// Enter steers the active turn; the configured follow-up key queues a follow-up.
				method := "steer"
				if a.kb.hit(keyStr, kbMessageFollowUp) {
					method = "follow_up"
					a.queuedFollowUp = append(a.queuedFollowUp, promptText)
				} else {
					a.queuedSteer = append(a.queuedSteer, promptText)
				}
				params := map[string]any{"message": promptText}
				attached := a.attachPendingImagesLocked(params)
				ctx := a.callCtxLocked()
				a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
				a.mu.Unlock()
				a.enqueueSend(func() {
					if client := a.cfg.Client; client != nil {
						_ = client.SendEditorState("")
						a.dispatchPromptRPC(ctx, method, params, promptText, attached...)
					}
				})
				return a, nil
			}
			if trimmed != "" && !a.isExtensionSlashCommandLocked(trimmed) && !(strings.HasPrefix(trimmed, "/") && !a.commandsFetched && a.cfg.Client != nil) {
				a.appendUserPromptLocked(promptText)
			}
			behavior := "steer"
			if a.kb.hit(keyStr, kbMessageFollowUp) {
				behavior = "followUp"
			}
			params := map[string]any{"message": promptText, "streamingBehavior": behavior}
			attached := a.attachPendingImagesLocked(params)
			ctx := a.callCtxLocked()
			a.mu.Unlock()
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					_ = a.cfg.Client.SendEditorState("")
					a.dispatchPromptRPC(ctx, "prompt", params, promptText, attached...)
				}
			})
			return a, nil
		}
		a.mu.Unlock()
		return a, nil
	}

	prevText := a.editor.Text()
	prevH := a.editor.Height()
	prevAC := autocompleteInlineRowCount(a.autocomplete)
	cmd := a.editor.Update(msg)
	newText := a.editor.Text()
	var fetchCmd tea.Cmd
	var acCmd tea.Cmd
	if newText != prevText {
		a.autocomplete, acCmd = a.computeAutocompleteLocked(newText)
		if strings.HasPrefix(newText, "/") && !a.commandsFetched && a.cfg.Client != nil {
			fetchCmd = a.fetchRemoteCommandsCmd()
		}
	}
	if a.editor.Height() != prevH || autocompleteInlineRowCount(a.autocomplete) != prevAC {
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}
	a.mu.Unlock()

	if newText != prevText {
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(newText)
			}
		})
	}
	if fetchCmd != nil || acCmd != nil {
		return a, tea.Batch(cmd, fetchCmd, acCmd)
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

func (a *App) computeAutocompleteOnlyLocked(text string) autocompleteState {
	if text == "" {
		return autocompleteState{}
	}
	if strings.HasPrefix(text, "/") && !strings.ContainsAny(text, " \t\r\n") {
		items := matchSlashCommands(text[1:], a.remoteCommands)
		if len(items) == 0 {
			return autocompleteState{}
		}
		return autocompleteState{
			Active: true,
			Mode:   completionSlash,
			Prefix: text,
			Items:  items,
		}
	}
	if token, ok := trailingAtToken(text); ok && a.workspaceDir != "" && a.atFilesDir == a.workspaceDir && a.atFiles != nil {
		items := filterFilePaths(a.atFiles, token[1:], 50)
		if len(items) == 0 {
			return autocompleteState{}
		}
		return autocompleteState{
			Active: true,
			Mode:   completionAt,
			Prefix: token,
			Items:  items,
		}
	}
	return autocompleteState{}
}

func (a *App) computeAutocompleteLocked(text string) (autocompleteState, tea.Cmd) {
	ac := a.computeAutocompleteOnlyLocked(text)
	if token, ok := trailingAtToken(text); ok && a.workspaceDir != "" && (a.atFilesDir != a.workspaceDir || a.atFiles == nil) && !a.atFilesLoading {
		_ = token
		a.atFilesLoading = true
		wsDir := a.workspaceDir
		return ac, func() tea.Msg {
			return atFilesLoadedMsg{dir: wsDir, files: walkWorkspaceFiles(wsDir)}
		}
	}
	return ac, nil
}

// dispatchPromptRPC sends a prompt, steer, or follow_up RPC call and inspects
// both transport errors and resp.Success == false so user input is never
// silently dropped. When a prompt is rejected because the backend is already
// streaming, it retries via steer (or follow_up) and heals a.isStreaming. If
// delivery still fails, it removes any optimistic local queue entry, surfaces
// an error notice in the transcript, and restores fallbackText into the editor.
func (a *App) dispatchPromptRPC(ctx context.Context, method string, params map[string]any, fallbackText string, fallbackImages ...pendingImage) {
	client := a.cfg.Client
	if client == nil {
		return
	}
	resp, err := client.Call(ctx, method, params)
	reason := rpcCallFailureReason(method, resp, err)
	if reason == "" {
		return
	}
	if method == "prompt" {
		alreadyProcessing := strings.Contains(strings.ToLower(reason), "already processing")
		a.mu.Lock()
		streamingNow := a.isStreaming
		a.mu.Unlock()
		if alreadyProcessing || streamingNow {
			retryMethod := "steer"
			if b, ok := params["streamingBehavior"].(string); ok && b == "followUp" {
				retryMethod = "follow_up"
			}
			retryParams := make(map[string]any, len(params))
			for k, v := range params {
				if k == "streamingBehavior" {
					continue
				}
				retryParams[k] = v
			}
			resp2, err2 := client.Call(ctx, retryMethod, retryParams)
			reason2 := rpcCallFailureReason(retryMethod, resp2, err2)
			if reason2 == "" {
				if alreadyProcessing {
					a.mu.Lock()
					a.isStreaming = true
					a.mu.Unlock()
				}
				return
			}
			reason = reason2
		}
	}
	a.mu.Lock()
	switch method {
	case "steer":
		a.queuedSteer = removeLastMatchingString(a.queuedSteer, fallbackText)
	case "follow_up":
		a.queuedFollowUp = removeLastMatchingString(a.queuedFollowUp, fallbackText)
	}
	a.appendTranscriptNoticeLocked("Failed to send message: "+reason, "error")
	if fallbackText != "" {
		if cur := a.editor.Text(); strings.TrimSpace(cur) == "" {
			a.editor.SetText(fallbackText)
		} else {
			a.editor.SetText(fallbackText + "\n" + cur)
		}
	}
	if len(fallbackImages) > 0 {
		a.pendingImages = append(fallbackImages, a.pendingImages...)
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(refreshMsg{})
	}
}

func rpcCallFailureReason(method string, resp rpc.Response, err error) string {
	if err != nil {
		return err.Error()
	}
	if !resp.Success {
		if resp.Error != "" {
			return resp.Error
		}
		return method + " failed"
	}
	return ""
}

func removeLastMatchingString(items []string, target string) []string {
	for i := len(items) - 1; i >= 0; i-- {
		if items[i] == target {
			return append(items[:i], items[i+1:]...)
		}
	}
	return items
}

func (a *App) callCtxLocked() context.Context {
	if a.runCtx != nil {
		return a.runCtx
	}
	return context.Background()
}

func (a *App) enqueueSendEditorEmpty() {
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendEditorState("")
		}
	})
}

func (a *App) fetchRemoteCommandsCmd() tea.Cmd {
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	return func() tea.Msg {
		if client == nil {
			return nil
		}
		if ctx == nil {
			ctx = context.Background()
		}
		cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		cmds, err := client.GetCommands(cctx)
		if err != nil {
			return nil
		}
		return remoteCommandsMsg{commands: cmds}
	}
}

func (a *App) loadPickerCmd(kind pickerKind) tea.Cmd {
	return a.loadPickerScopedCmd(kind, resumeScopeCurrent, "")
}

// loadPickerScopedCmd loads a picker's items. scope picks the /resume folders
// and selectPath is the /resume row to keep highlighted after the load.
func (a *App) loadPickerScopedCmd(kind pickerKind, scope resumeScope, selectPath string) tea.Cmd {
	a.mu.Lock()
	a.loadingPicker = kind
	client := a.cfg.Client
	ctx := a.callCtxLocked()
	wsDir := a.workspaceDir
	agentDir := a.cfg.AgentDir
	a.mu.Unlock()
	return func() tea.Msg {
		if ctx == nil {
			ctx = context.Background()
		}
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()

		msg := pickerLoadedMsg{kind: kind, resumeScope: scope, selectPath: selectPath}
		switch kind {
		case pickerModel, pickerScopedModels:
			if client == nil {
				return msg
			}
			models, err := client.GetAvailableModels(cctx)
			if err != nil {
				msg.err = err
				return msg
			}
			state, _ := client.GetState(cctx)
			msg.models = models
			msg.state = state

		case pickerSettings, pickerThinking:
			if client == nil {
				return msg
			}
			state, err := client.GetState(cctx)
			if err != nil {
				msg.err = err
				return msg
			}
			levels, _ := client.GetAvailableThinkingLevels(cctx)
			msg.state = state
			msg.levels = levels

		case pickerResume:
			var sessions []rpc.SessionInfo
			var err error
			if scope == resumeScopeAll {
				sessions, err = rpc.ListAllSessions(agentDir)
			} else {
				sessions, err = rpc.ListSessions(wsDir, agentDir)
			}
			if err != nil {
				msg.err = err
				return msg
			}
			msg.sessions = sessions

		case pickerTree:
			if client == nil {
				return msg
			}
			tree, err := client.GetTree(cctx)
			if err != nil {
				msg.err = err
				return msg
			}
			msg.treeNodes = tree.Tree
			msg.treeLeaf = tree.LeafID

		case pickerFork:
			if client == nil {
				return msg
			}
			fork, err := client.GetForkMessages(cctx)
			if err != nil {
				msg.err = err
				return msg
			}
			msg.forkMessages = fork
		}
		return msg
	}
}

func (a *App) handlePickerLoaded(m pickerLoadedMsg) {
	a.mu.Lock()
	defer a.mu.Unlock()
	// A picker replacing the theme picker closes it, so its preview ends too.
	if a.picker != nil && a.picker.kind == pickerTheme {
		a.endThemePreviewLocked()
	}
	a.notifyText = ""
	pendingQuery := ""
	if a.loadingPicker == m.kind && a.picker == nil {
		if q := a.editor.Text(); q != "" && !strings.ContainsAny(q, "\r\n") {
			pendingQuery = q
			a.editor.Clear()
			a.autocomplete = autocompleteState{}
		}
	}
	if a.loadingPicker == m.kind {
		a.loadingPicker = ""
	}
	if m.err != nil {
		a.notifyText = m.err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return
	}

	switch m.kind {
	case pickerModel:
		items := buildModelPickerItems(m.models, m.state.Model)
		if len(items) == 0 {
			a.notifyText = "No models available"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		p := a.withKeys(newPickerOverlay(pickerModel, "Select Model", items, a.cols, a.rows, a.palette.IsDark))
		p.catalogRefreshed = true
		a.picker = p

	case pickerSettings:
		items := buildSettingsPickerItems(m.state, a.prefs)
		p := a.withKeys(newPickerOverlay(pickerSettings, "Settings", items, a.cols, a.rows, a.palette.IsDark))
		p.state = m.state
		p.levels = m.levels
		a.picker = p

	case pickerScopedModels:
		enabled, explicit := resolveScopedEnabledIDs(m.models, a.activeEnabledModelsLocked())
		items := buildScopedModelPickerItemsWithState(m.models, enabled, explicit)
		if len(items) == 0 {
			a.notifyText = "No models available"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		p := a.withKeys(newPickerOverlay(pickerScopedModels, "Scoped Models", items, a.cols, a.rows, a.palette.IsDark))
		p.initScopedModels(m.models, enabled, explicit)
		p.catalogRefreshed = true
		a.picker = p

	case pickerThinking:
		items := buildThinkingPickerItems(m.levels, m.state.ThinkingLevel)
		if len(items) == 0 {
			a.notifyText = "No thinking levels available"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		a.picker = a.withKeys(newPickerOverlay(pickerThinking, "Thinking Level", items, a.cols, a.rows, a.palette.IsDark))
		a.picker.selectID(m.state.ThinkingLevel)

	case pickerTheme:
		items := buildThemePickerItems(a.agentDir, a.themeSetting)
		a.picker = a.withKeys(newPickerOverlay(pickerTheme, "Select Theme", items, a.cols, a.rows, a.palette.IsDark))
		a.picker.selectID(a.themeSetting)

	case pickerResume:
		items := buildResumePickerItems(m.sessions, m.resumeScope)
		if a.picker != nil && a.picker.kind == pickerResume {
			// A reload (scope switch, rename, or delete) keeps the query,
			// named filter, and highlighted row.
			sel := m.selectPath
			if sel == "" {
				sel = a.picker.highlightedID()
			}
			a.picker.resumeScope = m.resumeScope
			a.picker.activePath = a.sessionState.SessionFile
			a.picker.SetItems(items)
			a.picker.selectID(sel)
			break
		}
		// An empty current folder still opens /resume so Tab can widen the scope.
		if len(items) == 0 && m.resumeScope == resumeScopeAll {
			a.notifyText = "No saved sessions found"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		p := a.withKeys(newPickerOverlay(pickerResume, "Resume Session", items, a.cols, a.rows, a.palette.IsDark))
		p.resumeScope = m.resumeScope
		p.activePath = a.sessionState.SessionFile
		a.picker = p

	case pickerTree:
		if len(m.treeNodes) == 0 {
			a.notifyText = "No session entries yet"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		st := &sessionTreeState{nodes: m.treeNodes, leafID: m.treeLeaf, mode: treeFilterDefault}
		p := a.withKeys(newPickerOverlay(pickerTree, treeOverlayTitle(st.mode), buildTreePickerItems(st), a.cols, a.rows, a.palette.IsDark))
		p.tree = st
		if leafKey := treeNearestVisibleKey(st, ""); leafKey != "" {
			p.selectID(treeItemID(leafKey))
		}
		a.picker = p

	case pickerFork:
		items := buildForkPickerItems(m.forkMessages)
		if len(items) == 0 {
			a.notifyText = "No user messages to fork from"
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return
		}
		p := a.withKeys(newPickerOverlay(pickerFork, "Fork from Message", items, a.cols, a.rows, a.palette.IsDark))
		if len(p.filtered) > 0 {
			p.cursor = len(p.filtered) - 1
		}
		a.picker = p
	}
	if pendingQuery != "" && a.picker != nil && a.picker.kind != pickerTheme {
		a.picker.query = pendingQuery
		a.picker.cursor = 0
		a.picker.scrollOffset = 0
		a.picker.applyFilter()
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// pickerUpdateLocked forwards msg to the open picker. For the /theme picker it
// previews the highlighted theme, or ends the preview when the picker closes
// without a selection. A selection is left to the caller, which commits it.
// handleResumeRequestLocked carries out one /resume request the picker
// raised. Rename of the open session goes through RPC so the live Pi process
// stays the only writer of that file; other sessions are edited on disk.
// The caller holds a.mu, which this releases.
func (a *App) handleResumeRequestLocked(req *resumeRequest) tea.Cmd {
	scope := a.picker.resumeScope
	switch req.kind {
	case resumeReqScope:
		a.mu.Unlock()
		return a.loadPickerScopedCmd(pickerResume, req.scope, "")

	case resumeReqRename:
		active := sameSessionPath(req.path, a.picker.activePath)
		client := a.cfg.Client
		ctx := a.callCtxLocked()
		if ctx == nil {
			ctx = context.Background()
		}
		a.mu.Unlock()
		return func() tea.Msg {
			var err error
			if active && client != nil {
				err = client.SetSessionName(ctx, req.name)
			} else {
				err = rpc.RenameSession(req.path, req.name)
			}
			return resumeActionMsg{kind: req.kind, path: req.path, name: req.name, scope: scope, active: active, err: err}
		}

	case resumeReqDelete:
		a.mu.Unlock()
		return func() tea.Msg {
			err := rpc.DeleteSession(req.path)
			return resumeActionMsg{kind: req.kind, path: req.path, scope: scope, err: err}
		}
	}
	a.mu.Unlock()
	return nil
}

// handleResumeActionMsg shows the outcome of a rename or delete inline in the
// /resume picker and, on success, reloads the list in the same scope.
func (a *App) handleResumeActionMsg(m resumeActionMsg) tea.Cmd {
	a.mu.Lock()
	var notice, selectPath string
	switch {
	case m.err != nil && m.kind == resumeReqRename:
		notice = "Rename failed: " + m.err.Error()
	case m.err != nil:
		notice = "Delete failed: " + m.err.Error()
	case m.kind == resumeReqRename:
		notice = "Session renamed"
		selectPath = m.path
		if m.active {
			a.sessionState.SessionName = m.name
		}
	default:
		notice = "Session deleted"
	}
	if a.picker == nil || a.picker.kind != pickerResume {
		a.notifyText = notice
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return nil
	}
	a.picker.notice = notice
	a.syncViewportHeightLocked()
	a.mu.Unlock()
	if m.err != nil {
		return nil
	}
	return a.loadPickerScopedCmd(pickerResume, m.scope, selectPath)
}

func (a *App) pickerUpdateLocked(msg tea.Msg) (*pickerItem, bool, tea.Cmd) {
	isTheme := a.picker.kind == pickerTheme
	before := a.picker.highlightedID()
	sel, closed, cmd := a.picker.Update(msg)
	if isTheme && sel == nil {
		if closed {
			a.endThemePreviewLocked()
		} else {
			a.previewHighlightedThemeLocked(before)
		}
	}
	return sel, closed, cmd
}

// previewHighlightedThemeLocked previews the highlighted theme when it differs
// from before. Nothing highlighted clears the preview. Previews never write settings.
func (a *App) previewHighlightedThemeLocked(before string) {
	id := a.picker.highlightedID()
	if id == before {
		return
	}
	a.previewTheme = id
	a.applyThemeLocked(a.palette.IsDark)
}

// endThemePreviewLocked drops any preview and reapplies the active theme.
func (a *App) endThemePreviewLocked() {
	if a.previewTheme == "" {
		return
	}
	a.previewTheme = ""
	a.applyThemeLocked(a.palette.IsDark)
}

// toggleScopedModelLocked flips one model in the enabledModels scope, persists
// it, and rebuilds the open scoped-models picker in place. Enabling every model
// persists an empty list (unscoped). Disabling the last enabled model is refused.
// The caller holds a.mu.
func (a *App) toggleScopedModelLocked(id string) tea.Cmd {
	p := a.picker
	var models []rpc.ModelInfo
	for _, it := range p.allItems {
		if it.model != nil {
			models = append(models, *it.model)
		}
	}
	enabled := readEnabledModels(a.agentDir)
	ordered, ok := toggleScopedModelOrder(models, enabled, id)
	if !ok {
		a.notifyText = "Keep at least one model enabled"
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return nil
	}
	persist := ordered
	if len(ordered) == len(models) {
		persist = nil
	}
	if err := writeEnabledModels(a.agentDir, persist); err != nil {
		a.logDebug("scoped_models_persist_error", map[string]any{"error": err.Error()})
		a.notifyText = "Scoped models not saved: " + err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return nil
	}
	p.allItems = buildScopedModelPickerItems(models, persist)
	p.applyFilter()
	if len(persist) == 0 {
		a.notifyText = "Scoped models: all models enabled"
	} else {
		a.notifyText = fmt.Sprintf("Scoped models: %d of %d enabled", len(ordered), len(models))
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	return nil
}

// handleScopedModelsActionLocked applies an in-session /scoped-models mutation
// (scopedActChange) or persists the current selection to settings.json on Ctrl+S
// (scopedActSave), matching Pi Core's showModelsSelector callbacks.
// The caller holds a.mu.
func (a *App) handleScopedModelsActionLocked(act scopedActionKind) tea.Cmd {
	p := a.picker
	if p == nil || p.kind != pickerScopedModels {
		return nil
	}
	var nextSession []string
	if p.scopedExplicit && len(p.scopedEnabled) > 0 && len(p.scopedEnabled) < len(p.scopedCatalog) {
		nextSession = make([]string, len(p.scopedEnabled))
		copy(nextSession, p.scopedEnabled)
	}
	a.sessionScopedModels = nextSession
	a.hasSessionScopedModels = true

	if act == scopedActSave {
		var persist []string
		if p.scopedExplicit && len(p.scopedEnabled) < len(p.scopedCatalog) {
			persist = make([]string, len(p.scopedEnabled))
			copy(persist, p.scopedEnabled)
		}
		if err := writeEnabledModels(a.agentDir, persist); err != nil {
			a.logDebug("scoped_models_persist_error", map[string]any{"error": err.Error()})
			toastCmd := a.setTransientNotifyLocked("Scoped models not saved: "+err.Error(), 6*time.Second)
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			return toastCmd
		}
		p.scopedDirty = false
		toastCmd := a.setTransientNotifyLocked("Model selection saved to settings", 4*time.Second)
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return toastCmd
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	return nil
}

// handlePickerKey routes a key to the open picker. Any key can change an inline
// picker's line count or close it, so the transcript height is recomputed after each.
func (a *App) handlePickerKey(msg tea.KeyPressMsg) tea.Cmd {
	cmd := a.routePickerKey(msg)
	a.mu.Lock()
	a.syncViewportHeightLocked()
	a.mu.Unlock()
	return cmd
}

func (a *App) routePickerKey(msg tea.KeyPressMsg) tea.Cmd {
	a.mu.Lock()
	if a.picker == nil {
		a.mu.Unlock()
		return nil
	}
	sel, closed, cmd := a.pickerUpdateLocked(msg)
	if req := a.picker.takeRequest(); req != nil && !closed {
		return a.handleResumeRequestLocked(req)
	}
	if !closed && a.picker != nil && a.picker.kind == pickerScopedModels {
		if act := a.picker.takeScopedAction(); act != scopedActNone {
			scopedCmd := a.handleScopedModelsActionLocked(act)
			a.mu.Unlock()
			if cmd != nil && scopedCmd != nil {
				return tea.Batch(cmd, scopedCmd)
			}
			if scopedCmd != nil {
				return scopedCmd
			}
			return cmd
		}
	}
	if closed {
		a.picker = nil
		a.mu.Unlock()
		return cmd
	}
	if sel == nil {
		a.mu.Unlock()
		return cmd
	}

	switch a.picker.kind {
	case pickerScopedModels:
		// Enter toggles the highlighted model and keeps the picker open.
		cmd := a.toggleScopedModelLocked(sel.id)
		a.mu.Unlock()
		return cmd

	case pickerModel:
		persist := a.picker.saveAsDefault
		a.picker = nil
		if sel.model != nil {
			provider := sel.model.Provider
			modelID := sel.model.ID
			modelCopy := *sel.model
			a.sessionState.Model = &modelCopy
			a.redrawWelcomeHeaderLocked()
			var notifyCmd tea.Cmd
			if persist {
				if err := writeDefaultModel(a.agentDir, provider, modelID); err != nil {
					a.logDebug("default_model_persist_error", map[string]any{"error": err.Error()})
					notifyCmd = a.setTransientNotifyLocked("Model applied but default not saved: "+err.Error(), 6*time.Second)
				} else {
					notifyCmd = a.setTransientNotifyLocked("Default model: "+provider+"/"+modelID, 4*time.Second)
				}
			} else {
				notifyCmd = a.setTransientNotifyLocked("Model: "+provider+"/"+modelID, 4*time.Second)
			}
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			ctx := a.callCtxLocked()
			a.mu.Unlock()
			a.logDebug("picker_select_model", map[string]any{"provider": provider, "modelId": modelID, "persist": persist})
			a.enqueueSend(func() {
				if a.cfg.Client != nil {
					if err := a.cfg.Client.SetModel(ctx, provider, modelID); err != nil {
						a.logDebug("set_model_error", map[string]any{"error": err.Error()})
					}
					// The context window and routing follow the new model.
					a.mu.Lock()
					a.refreshFooterStatsLocked()
					a.mu.Unlock()
				}
			})
			return tea.Batch(cmd, notifyCmd)
		}
		a.mu.Unlock()
		return cmd

	case pickerThinking:
		persist := a.picker.saveAsDefault
		a.picker = nil
		setCmd := a.setThinkingCmdLocked(sel.id)
		var toastCmd tea.Cmd
		if persist {
			if err := writeDefaultThinkingLevel(a.agentDir, sel.id, nil); err != nil {
				a.logDebug("thinking_default_persist_error", map[string]any{"error": err.Error()})
				toastCmd = a.setTransientNotifyLocked("Thinking applied but default not saved: "+err.Error(), 6*time.Second)
			} else {
				toastCmd = a.setTransientNotifyLocked("Default thinking level: "+sel.id, 4*time.Second)
			}
		}
		a.mu.Unlock()
		return tea.Batch(cmd, setCmd, toastCmd)

	case pickerResume:
		a.picker = nil
		if sel.session != nil {
			sessPath := sel.session.Path
			title := sel.title
			a.notifyText = "Resuming: " + title + "..."
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			ctx := a.callCtxLocked()
			a.mu.Unlock()
			a.logDebug("picker_select_resume", map[string]any{"path": sessPath, "title": title})
			return func() tea.Msg {
				if a.cfg.Client == nil {
					return sessionHydratedMsg{err: errors.New("RPC client not connected")}
				}
				if err := a.cfg.Client.SwitchSession(ctx, sessPath); err != nil {
					a.logDebug("switch_session_error", map[string]any{"path": sessPath, "error": err.Error()})
					return sessionHydratedMsg{err: err}
				}
				// SwitchSession changes the backend immediately. Stop an old
				// compaction flush before fetching the replacement transcript, so
				// it cannot leak a later held message into this session if the read
				// is slow or fails.
				a.invalidateCompactionQueueForSessionChange()
				st, _ := a.cfg.Client.GetState(ctx)
				msgs, err := a.cfg.Client.GetTranscriptMessages(ctx)
				if err != nil {
					a.logDebug("get_messages_error", map[string]any{"error": err.Error()})
					// Keep the current transcript when the new one cannot be read.
					return sessionHydratedMsg{err: err}
				}
				a.logDebug("session_hydrated", map[string]any{"path": sessPath, "messages": len(msgs)})
				return sessionHydratedMsg{
					state:    st,
					messages: msgs,
					notice:   fmt.Sprintf("Resumed: %s (%d messages)", title, len(msgs)),
					reset:    true,
				}
			}
		}
		a.mu.Unlock()
		return cmd

	case pickerTree:
		if a.picker.treeAction == treeActionCopy {
			// Ctrl+X copies and keeps /tree open.
			text := a.picker.treeCopyText
			a.picker.treeCopyText = ""
			a.picker.notice = treeCopiedNotice
			a.mu.Unlock()
			return tea.Batch(cmd, tea.SetClipboard(text))
		}
		// /tree branch navigation is read-only: Enter explains how to branch.
		notice := treeReadOnlyNotice
		a.picker = nil
		a.notifyText = notice
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return cmd

	case pickerFork:
		a.picker = nil
		if sel.id == "" {
			a.mu.Unlock()
			return cmd
		}
		entryID := sel.id
		a.notifyText = "Forking session..."
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		a.mu.Unlock()
		return a.forkCmd(entryID)

	case pickerHistory:
		a.picker = nil
		if sel.filterVal != "" {
			a.editor.SetText(sel.filterVal)
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()
		return cmd

	case pickerTheme:
		a.picker = nil
		setting := sel.id
		a.previewTheme = ""
		a.themeSetting = setting
		a.applyThemeLocked(a.palette.IsDark)
		a.redrawWelcomeHeaderLocked()
		toastCmd := a.setTransientNotifyLocked("Theme: "+setting, 4*time.Second)
		agentDir := a.agentDir
		a.mu.Unlock()
		if err := writeThemeSetting(agentDir, setting); err != nil {
			a.logDebug("theme_persist_error", map[string]any{"error": err.Error()})
			a.mu.Lock()
			toastCmd = a.setTransientNotifyLocked("Theme applied but not saved: "+err.Error(), 6*time.Second)
			a.mu.Unlock()
		}
		if cmd != nil && toastCmd != nil {
			return tea.Batch(cmd, toastCmd)
		}
		if toastCmd != nil {
			return toastCmd
		}
		return cmd

	case pickerSettings:
		if sel.setting == "theme" {
			a.picker = nil
			a.notifyText = "Loading themes..."
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
			return a.loadPickerCmd(pickerTheme)
		}
		sendFn := a.handleSettingSelectionLocked(sel.setting)
		a.mu.Unlock()
		if sendFn != nil {
			a.enqueueSend(sendFn)
		}
		return cmd
	}

	a.mu.Unlock()
	return cmd
}

func (a *App) handleSettingSelectionLocked(setting string) func() {
	if a.picker == nil {
		return nil
	}
	ctx := a.callCtxLocked()
	st := &a.picker.state
	var sendFn func()

	switch setting {
	case "thinkingLevel":
		levels := a.picker.levels
		if len(levels) == 0 {
			levels = []string{"off", "minimal", "low", "medium", "high"}
		}
		next := levels[0]
		for i, lv := range levels {
			if lv == st.ThinkingLevel {
				next = levels[(i+1)%len(levels)]
				break
			}
		}
		st.ThinkingLevel = next
		sendFn = func() {
			if a.cfg.Client != nil {
				_, _ = a.cfg.Client.Call(ctx, "set_thinking_level", map[string]any{"level": next})
			}
		}

	case "steeringMode":
		if st.SteeringMode == "all" {
			st.SteeringMode = "one-at-a-time"
		} else {
			st.SteeringMode = "all"
		}
		mode := st.SteeringMode
		sendFn = func() {
			if a.cfg.Client != nil {
				_, _ = a.cfg.Client.Call(ctx, "set_steering_mode", map[string]any{"mode": mode})
			}
		}

	case "followUpMode":
		if st.FollowUpMode == "all" {
			st.FollowUpMode = "one-at-a-time"
		} else {
			st.FollowUpMode = "all"
		}
		mode := st.FollowUpMode
		sendFn = func() {
			if a.cfg.Client != nil {
				_, _ = a.cfg.Client.Call(ctx, "set_follow_up_mode", map[string]any{"mode": mode})
			}
		}

	case "autoCompaction":
		st.AutoCompactionEnabled = !st.AutoCompactionEnabled
		enabled := st.AutoCompactionEnabled
		sendFn = func() {
			if a.cfg.Client != nil {
				_, _ = a.cfg.Client.Call(ctx, "set_auto_compaction", map[string]any{"enabled": enabled})
			}
		}

	case "autoRetry":
		st.AutoRetryEnabled = !st.AutoRetryEnabled
		enabled := st.AutoRetryEnabled
		sendFn = func() {
			if a.cfg.Client != nil {
				_, _ = a.cfg.Client.Call(ctx, "set_auto_retry", map[string]any{"enabled": enabled})
			}
		}

	case "hideThinking":
		a.prefs.HideThinking = !a.prefs.HideThinking
		a.showThinking = !a.prefs.HideThinking
		a.persistSettingLocked("hideThinkingBlock", a.prefs.HideThinking)

	case "doubleEscapeAction":
		a.prefs.DoubleEscapeAction = nextDoubleEscapeAction(a.prefs.DoubleEscapeAction)
		a.persistSettingLocked("doubleEscapeAction", a.prefs.DoubleEscapeAction)

	case "quietStartup":
		a.prefs.QuietStartup = !a.prefs.QuietStartup
		a.redrawWelcomeHeaderLocked()
		a.persistSettingLocked("quietStartup", a.prefs.QuietStartup)

	case "activityView":
		next := restingSummary
		if a.prefs.RestingMode == restingSummary {
			next = restingHeadTail
		}
		a.prefs.RestingMode = next
		a.applyRestingViewLocked(next)

	case "pickerStyle":
		a.prefs.PickerStyle = nextPickerStyle(a.prefs.PickerStyle)
		a.persistSettingLocked("pickerStyle", a.prefs.PickerStyle)
		// Before SetItems, so the list scrolls by the new style's row count.
		a.syncViewportHeightLocked()
	}

	a.picker.SetItems(buildSettingsPickerItems(*st, a.prefs))
	return sendFn
}

// applyRestingViewLocked redraws the transcript in the new resting view and
// persists it as activityView.restingMode. At rest, every group's click
// overrides are cleared. In inspect or full mode the mode and overrides stay,
// and the new view shows when a group next returns to rest. A failed save keeps
// the view for this session and shows the notice. Caller holds a.mu.
func (a *App) applyRestingViewLocked(mode string) {
	if a.activityMode == activityHeadTail {
		for _, g := range a.activityGroups {
			g.collapsed = false
			g.inspect = false
			g.expanded = nil
			for _, entry := range g.cards {
				entry.expanded = nil
			}
		}
	}
	if err := writeActivityRestingMode(a.agentDir, mode); err != nil {
		a.logDebug("settings_persist_error", map[string]any{"key": "activityView.restingMode", "error": err.Error()})
		a.notifyText = "Setting applied but not saved: " + err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}
	a.rerenderTranscriptLocked(true)
}

// persistSettingLocked writes one settings.json key and reports a failure in
// the notify line. The in-memory value has already changed.
func (a *App) persistSettingLocked(key string, value any) {
	if err := writeSettingValue(a.agentDir, key, value); err != nil {
		a.logDebug("settings_persist_error", map[string]any{"key": key, "error": err.Error()})
		a.notifyText = "Setting applied but not saved: " + err.Error()
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}
}

// doubleEscapePickerLocked maps the doubleEscapeAction setting to the picker it
// opens: tree -> /tree, fork -> /fork, none -> nothing. Caller holds a.mu.
func (a *App) doubleEscapePickerLocked() (pickerKind, bool) {
	var kind pickerKind
	var notice string
	switch a.prefs.DoubleEscapeAction {
	case doubleEscapeTree:
		kind, notice = pickerTree, "Loading session tree..."
	case doubleEscapeFork:
		kind, notice = pickerFork, "Loading fork points..."
	default:
		return "", false
	}
	a.notifyText = notice
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	return kind, true
}

type notifyClearMsg struct {
	seq uint64
}

const defaultFlashDuration = time.Second

type flashEntry struct {
	id      int
	message string
}

type flashExpireMsg struct {
	id int
}

// flashLocked appends a transient top-right reverse-video flash pill matching
// Pi Core's AltScreenFlashContainer (default duration 1000ms).
func (a *App) flashLocked(message string, duration time.Duration) tea.Cmd {
	if duration <= 0 {
		duration = defaultFlashDuration
	}
	id := a.nextFlashID
	a.nextFlashID++
	a.flashes = append(a.flashes, flashEntry{id: id, message: message})
	return tea.Tick(duration, func(time.Time) tea.Msg {
		return flashExpireMsg{id: id}
	})
}

func renderFlashLine(message string, width int) string {
	if width <= 0 {
		return ""
	}
	msg := ansi.Truncate(" "+message+" ", width, "")
	if ansi.StringWidth(msg) == 0 {
		return ""
	}
	return "\x1b[7m" + msg + "\x1b[27m"
}

func compositeFlashes(lines []string, flashes []flashEntry, width, height int) []string {
	if len(flashes) == 0 || width <= 0 || height <= 0 {
		return lines
	}
	start := maxInt(0, len(flashes)-height)
	active := flashes[start:]
	for len(lines) < len(active) {
		lines = append(lines, "")
	}
	for row, entry := range active {
		flashLine := renderFlashLine(entry.message, width)
		flashW := ansi.StringWidth(flashLine)
		if flashW == 0 {
			continue
		}
		lines[row] = compositeOverlayLine(lines[row], flashLine, width-flashW, flashW, width)
	}
	return lines
}

func (a *App) setTransientNotifyLocked(text string, d time.Duration) tea.Cmd {
	a.notifySeq++
	seq := a.notifySeq
	a.notifyText = text
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	if d <= 0 {
		return nil
	}
	return tea.Tick(d, func(time.Time) tea.Msg {
		return notifyClearMsg{seq: seq}
	})
}

func (a *App) editorBorderColorLocked(pal ThemePalette) color.Color {
	if isBashModeText(a.editor.Text()) {
		return pal.BashModeFg
	}
	level := "medium"
	if a.sessionState.ThinkingLevel != "" {
		level = a.sessionState.ThinkingLevel
	}
	if pal.ThinkingBorders != nil {
		if c, ok := pal.ThinkingBorders[level]; ok && c != nil {
			return c
		}
	}
	if pal.EditorBorderFg != nil {
		return pal.EditorBorderFg
	}
	return pal.BorderFg
}

func (a *App) hasWorkingStopwatchSurfaceLocked() bool {
	for _, key := range a.semanticOrder {
		e := a.semanticSurfaces[key]
		if e != nil && e.Slot == "aboveEditor" && strings.Contains(strings.ToLower(key), "stopwatch") {
			return true
		}
	}
	return false
}

func (a *App) showWorkingRowLocked() bool {
	return a.isStreaming && a.workingVisible && !a.hasWorkingStopwatchSurfaceLocked()
}

// opStatusKind is the one operation status the editor's top border can show.
// The working status is not an operation: it shows only when no operation does.
type opStatusKind int

const (
	opNone opStatusKind = iota
	opWorking
	opCompaction
	opRetry
	opBranchSummary
)

// topStatus is what the top border shows after its spinner.
type topStatus struct {
	kind    opStatusKind
	spinner string
	text    string
}

// opStatusLocked returns the operation status to show: the last event's kind if one
// was set, otherwise compaction or retry from the flags, otherwise opNone.
func (a *App) opStatusLocked() opStatusKind {
	if a.opKind != opNone {
		return a.opKind
	}
	if a.isCompacting {
		return opCompaction
	}
	if a.isRetrying {
		return opRetry
	}
	return opNone
}

// hasLiveStatusIndicatorLocked reports whether the top border shows an operation
// status that needs the spinner tick.
func (a *App) hasLiveStatusIndicatorLocked() bool {
	return a.opStatusLocked() != opNone
}

// interruptKeyLabel names the keys bound to app.interrupt the way Core writes them in
// hints: lowercase, "escape" for esc, several joined with "/". It is empty when unbound.
func (a *App) interruptKeyLabel() string {
	specs := a.kb.specsFor(kbInterrupt)
	labels := make([]string, 0, len(specs))
	for _, spec := range specs {
		parts := strings.Split(strings.ToLower(spec), "+")
		for i, p := range parts {
			if p == "esc" {
				parts[i] = "escape"
			}
		}
		labels = append(labels, strings.Join(parts, "+"))
	}
	return strings.Join(labels, "/")
}

// topStatusLocked returns the status the top border shows now, if any.
func (a *App) topStatusLocked(now time.Time) (topStatus, bool) {
	glyph := spinnerGlyphs[a.spinnerFrame%len(spinnerGlyphs)]
	withHint := func(text string) string {
		if key := a.interruptKeyLabel(); key != "" {
			return text + " (" + key + " to cancel)"
		}
		return text
	}
	switch a.opStatusLocked() {
	case opCompaction:
		text := "Auto-compacting..."
		switch a.compactionReason {
		case "manual":
			text = "Compacting context..."
		case "overflow":
			text = "Context overflow detected, Auto-compacting..."
		}
		return topStatus{kind: opCompaction, spinner: glyph, text: withHint(text)}, true
	case opRetry:
		return topStatus{kind: opRetry, spinner: glyph, text: withHint(a.retryStatusTextLocked(now))}, true
	case opBranchSummary:
		return topStatus{kind: opBranchSummary, spinner: glyph, text: withHint("Summarizing branch...")}, true
	}
	if a.showWorkingRowLocked() {
		text := strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(a.workingMessage)
		if text == "" {
			text = "Working"
		}
		return topStatus{kind: opWorking, spinner: glyph, text: text}, true
	}
	return topStatus{}, false
}

// renderStatusTopBorder draws the editor's top border with st embedded, following the
// width rules in the H1 status indicator decisions. A non-empty hint (the scrolled-up
// notice) shares the border at the right when it fits.
func renderStatusTopBorder(cols int, pal ThemePalette, borderFg color.Color, st topStatus, hint string) string {
	if cols < 1 {
		return ""
	}
	rule := lipgloss.NewStyle().Foreground(borderFg)
	spinnerStyle, textStyle := rule, rule
	switch st.kind {
	case opRetry:
		spinnerStyle = lipgloss.NewStyle().Foreground(pal.WarningFg)
		textStyle = lipgloss.NewStyle().Foreground(pal.MutedFg)
	case opBranchSummary:
		spinnerStyle = lipgloss.NewStyle().Foreground(pal.AccentFg)
		textStyle = lipgloss.NewStyle().Foreground(pal.MutedFg)
	}
	spinner := spinnerStyle.Render(st.spinner)
	statusText := textStyle.Render(st.text)
	statusWidth := lipgloss.Width(st.spinner) + 1 + lipgloss.Width(st.text)
	// joinRules places left and right with rules between them, if at least one fits.
	joinRules := func(left, right string) (string, bool) {
		fill := cols - lipgloss.Width(left) - lipgloss.Width(right)
		if fill < 1 {
			return "", false
		}
		return left + rule.Render(strings.Repeat("═", fill)) + right, true
	}
	if hint != "" {
		hintStyle := lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true)
		hintPart := rule.Render(" ") + hintStyle.Render(hint) + rule.Render(" ══")
		if line, ok := joinRules(rule.Render("══ ")+spinner+rule.Render(" ")+statusText+rule.Render(" "), hintPart); ok {
			return line
		}
		if line, ok := joinRules(rule.Render("══ ")+spinner+rule.Render(" "), hintPart); ok {
			return line
		}
	}
	if cols >= statusWidth+5 {
		fill := cols - 3 - statusWidth - 1
		return rule.Render("══ ") + spinner + rule.Render(" ") + statusText + rule.Render(" "+strings.Repeat("═", fill))
	}
	// Spinner alone: up to three rules, the spinner, then rules to the edge.
	lead := minInt(3, cols-1)
	return rule.Render(strings.Repeat("═", lead)) + spinner + rule.Render(strings.Repeat("═", cols-lead-1))
}

func (a *App) hasSemanticFooterLocked() bool {
	for _, key := range a.semanticOrder {
		e := a.semanticSurfaces[key]
		if e != nil && e.Slot == "footer" && e.Node != nil {
			return true
		}
	}
	return false
}

func (a *App) showStatusesRowLocked() bool {
	return len(a.statuses) > 0 && !a.hasSemanticFooterLocked()
}

func (a *App) viewportTopYLocked() int {
	return len(a.headerLines) + a.semanticSlotHeightLocked("header")
}

func (a *App) isDocLineHoveredLocked(docLine int) bool {
	if !a.hoverActive {
		return false
	}
	if a.hoverSpanEnd > a.hoverSpanStart {
		return docLine >= a.hoverSpanStart && docLine < a.hoverSpanEnd
	}
	return docLine == a.hoverLine
}

func (a *App) renderScrollToEndPillLocked(cols int, pal ThemePalette) string {
	shortcut := a.kb.shortcutHint(kbAltBottom)
	label := " ↓ Jump to latest message "
	if shortcut != "" {
		label = " ↓ Jump to latest message · " + shortcut + " "
	}
	bg := pal.Tokens.SelectedBg
	if bg == nil {
		bg = pal.HoverBg
	}
	fg := pal.Tokens.Text
	if fg == nil {
		fg = pal.NotifyFg
	}
	style := lipgloss.NewStyle().Background(bg)
	if fg != nil {
		style = style.Foreground(fg)
	}
	return ansi.Truncate(style.Render(label), cols, "")
}

func compositeOverlayLine(baseLine, overlay string, startCol, overlayWidth, totalWidth int) string {
	before := ansi.Cut(baseLine, 0, startCol)
	beforeW := ansi.StringWidth(before)
	beforePad := maxInt(0, startCol-beforeW)
	afterStart := startCol + overlayWidth
	after := ansi.Cut(baseLine, afterStart, totalWidth)
	var b strings.Builder
	b.WriteString(before)
	b.WriteString("\x1b[0m")
	if beforePad > 0 {
		b.WriteString(strings.Repeat(" ", beforePad))
	}
	b.WriteString(overlay)
	b.WriteString("\x1b[0m")
	if ansi.StringWidth(after) > 0 {
		b.WriteString(after)
		b.WriteString("\x1b[0m")
	}
	return b.String()
}

func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

func isWordJoiner(r rune) bool {
	switch r {
	case '-', '.', '/', ':', '@', '~', '+':
		return true
	}
	return false
}

type colCluster struct {
	firstRune rune
	startCol  int
	endCol    int
}

func wordRangeAt(line string, col int) (int, int, bool) {
	plain := ansi.Strip(line)
	if col < 0 || plain == "" {
		return 0, 0, false
	}
	var clusters []colCluster
	curCol := 0
	targetIdx := -1
	for i := 0; i < len(plain); {
		cluster, w := ansi.FirstGraphemeCluster(plain[i:], ansi.GraphemeWidth)
		if cluster == "" {
			i++
			continue
		}
		var first rune
		for _, r := range cluster {
			first = r
			break
		}
		width := maxInt(1, w)
		if w == 0 {
			width = 0
		}
		endCol := curCol
		if width > 0 {
			endCol = curCol + width - 1
		}
		idx := len(clusters)
		clusters = append(clusters, colCluster{firstRune: first, startCol: curCol, endCol: endCol})
		if width > 0 && col >= curCol && col <= endCol {
			targetIdx = idx
		}
		curCol += w
		i += len(cluster)
	}
	if targetIdx < 0 {
		return 0, 0, false
	}
	if !isWordRune(clusters[targetIdx].firstRune) && !isWordJoiner(clusters[targetIdx].firstRune) {
		return 0, 0, false
	}
	start := targetIdx
	for start > 0 && (isWordRune(clusters[start-1].firstRune) || isWordJoiner(clusters[start-1].firstRune)) {
		start--
	}
	end := targetIdx
	for end+1 < len(clusters) && (isWordRune(clusters[end+1].firstRune) || isWordJoiner(clusters[end+1].firstRune)) {
		end++
	}
	for start < end && isWordJoiner(clusters[start].firstRune) && clusters[start].firstRune != '/' && clusters[start].firstRune != '.' && clusters[start].firstRune != '~' {
		start++
	}
	for end > start && isWordJoiner(clusters[end].firstRune) {
		end--
	}
	hasWord := false
	for i := start; i <= end; i++ {
		if isWordRune(clusters[i].firstRune) {
			hasWord = true
			break
		}
	}
	if !hasWord {
		return 0, 0, false
	}
	return clusters[start].startCol, clusters[end].endCol, true
}

func lineRangeAt(line string) (int, int, bool) {
	trimmed := strings.TrimRight(ansi.Strip(line), " ")
	w := ansi.StringWidth(trimmed)
	if w == 0 {
		return 0, 0, false
	}
	return 0, w - 1, true
}

func (a *App) selectionSourceLineLocked(screenMode bool, lineIdx int) string {
	var src []string
	if screenMode {
		src = a.lastFrameLines
	} else {
		src = a.vp.Lines()
	}
	if lineIdx < 0 || lineIdx >= len(src) {
		return ""
	}
	return src[lineIdx]
}

func (a *App) updateSelectionFocusLocked(pos textPos) {
	if a.selClickCount <= 1 {
		a.selEnd = pos
		return
	}
	line := a.selectionSourceLineLocked(a.selScreenMode, pos.Line)
	var rStart, rEnd textPos
	if a.selClickCount == 2 {
		if ws, we, ok := wordRangeAt(line, pos.Col); ok {
			rStart, rEnd = textPos{Line: pos.Line, Col: ws}, textPos{Line: pos.Line, Col: we}
		} else {
			rStart, rEnd = pos, pos
		}
	} else {
		if ls, le, ok := lineRangeAt(line); ok {
			rStart, rEnd = textPos{Line: pos.Line, Col: ls}, textPos{Line: pos.Line, Col: le}
		} else {
			rStart, rEnd = textPos{Line: pos.Line, Col: 0}, pos
		}
	}
	beforeInitial := rStart.Line < a.selInitialStart.Line ||
		(rStart.Line == a.selInitialStart.Line && rStart.Col < a.selInitialStart.Col)
	if beforeInitial {
		a.selStart = a.selInitialEnd
		a.selEnd = rStart
	} else {
		a.selStart = a.selInitialStart
		a.selEnd = rEnd
	}
}

func (a *App) handleMouseWheel(m tea.MouseWheelMsg) (*App, tea.Cmd) {
	mouse := m.Mouse()
	dir := 0
	switch mouse.Button {
	case tea.MouseWheelUp:
		dir = -1
	case tea.MouseWheelDown:
		dir = 1
	default:
		return a, nil
	}
	step := wheelScrollLines
	itemStep := 1
	if mouse.Mod&tea.ModAlt != 0 {
		step *= altWheelScrollMult
		itemStep = altWheelScrollMult
	}

	a.mu.Lock()
	if len(a.dialogs) > 0 {
		a.clearHoverLocked()
		d := &a.dialogs[len(a.dialogs)-1]
		switch d.Request.Method {
		case "select":
			if n := len(d.Request.Options); n > 0 {
				next := minInt(maxInt(0, d.Selected+dir*itemStep), n-1)
				if next != d.Selected {
					d.Selected = next
					a.syncViewportHeightLocked()
				}
			}
		case "confirm":
			if dir < 0 {
				d.Selected = 0
			} else {
				d.Selected = 1
			}
		case "editor":
			if d.Editor != nil {
				keyCode := tea.KeyDown
				if dir < 0 {
					keyCode = tea.KeyUp
				}
				d.Editor.Update(tea.KeyPressMsg{Code: keyCode})
			}
		}
		a.mu.Unlock()
		return a, nil
	}
	if a.infoPanel != nil {
		a.clearHoverLocked()
		a.infoPanel.scrollBy(dir*step, a.rows)
		a.mu.Unlock()
		return a, nil
	}
	if len(a.overlays) > 0 {
		a.clearHoverLocked()
		activeID := a.overlays[len(a.overlays)-1].ID
		raw := "\x1b[B"
		if dir < 0 {
			raw = "\x1b[A"
		}
		a.mu.Unlock()
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendOverlayInput(activeID, raw)
			}
		})
		return a, nil
	}
	if sem := a.activeSemanticOverlayLocked(); sem != nil {
		a.clearHoverLocked()
		if sem.Node != nil {
			log := semanticLogLocked(sem.Node)
			ids := collectSelectableIDs(sem.Node, sem.Filter)
			if log != nil && len(ids) == 0 {
				scrollLogLocked(sem, log, dir*step)
			} else if len(ids) > 0 {
				idx := indexOfString(ids, sem.SelectedID)
				if idx < 0 {
					idx = 0
				}
				next := minInt(maxInt(0, idx+dir*itemStep), len(ids)-1)
				sem.SelectedID = ids[next]
			}
		}
		a.mu.Unlock()
		return a, nil
	}
	if a.picker != nil {
		a.clearHoverLocked()
		_, _, cmd := a.pickerUpdateLocked(m)
		a.syncViewportHeightLocked()
		a.mu.Unlock()
		return a, cmd
	}

	vh := a.computeViewportHeightLocked()
	oldTop, oldFollow := a.vp.ScrollTop, a.vp.FollowEnd
	a.vp.ScrollBy(dir*step, vh)
	var hideCmd tea.Cmd
	if a.vp.ScrollTop != oldTop || a.vp.FollowEnd != oldFollow {
		_, hideCmd = a.markScrollbarActivityLocked(vh)
	}
	if !a.selecting && !a.scrollbarDragging {
		a.updateHoverLocked(mouse)
	} else {
		a.clearHoverLocked()
	}
	a.mu.Unlock()
	return a, hideCmd
}

func (a *App) handleMouseClick(m tea.Mouse) (*App, tea.Cmd) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if m.Button != tea.MouseLeft || a.picker != nil || len(a.overlays) > 0 || len(a.dialogs) > 0 || a.infoPanel != nil {
		return a, nil
	}
	if m.Mod == 0 && a.triggerSemanticHitLocked(m.X, m.Y) {
		a.selecting = false
		a.hasSelection = false
		a.selDragged = false
		return a, nil
	}
	if a.activeSemanticOverlayLocked() != nil {
		// Background clicks stay blocked while a semantic overlay has focus.
		return a, nil
	}
	if m.Mod == 0 && a.scrollToEndPill.hit(m.X, m.Y) {
		vh := a.computeViewportHeightLocked()
		a.vp.ScrollToEnd(vh)
		a.scrollToEndPill = scrollPillRect{}
		a.selecting = false
		a.hasSelection = false
		a.selDragged = false
		a.clearHoverLocked()
		a.lastClick = mouseClickRecord{}
		return a, nil
	}
	topY := a.viewportTopYLocked()
	vh := a.computeViewportHeightLocked()
	if a.scrollbarVisibleLocked(vh) && m.X == a.cols-1 && m.Y >= topY && m.Y < topY+vh {
		thumbTop, thumbSize, _, ok := scrollbarThumbGeometry(a.vp.LineCount(), vh, a.vp.ScrollTop)
		if ok {
			relY := m.Y - topY
			onThumb := relY >= thumbTop && relY < thumbTop+thumbSize
			grabOffset := thumbSize / 2
			if onThumb {
				grabOffset = relY - thumbTop
			}
			a.scrollbarDragging = true
			a.scrollbarGrabOffset = grabOffset
			a.selecting = false
			a.hasSelection = false
			a.selDragged = false
			a.clearHoverLocked()
			a.lastClick = mouseClickRecord{}
			if !onThumb {
				a.scrollScrollbarToPointerLocked(m.Y, vh)
			}
			_, hideCmd := a.markScrollbarActivityLocked(vh)
			return a, hideCmd
		}
	}
	var pos textPos
	var screenMode bool
	if a.vp.LineCount() > 0 && m.Y >= topY && m.Y < topY+vh {
		pos = textPos{Line: a.vp.ScrollTop + (m.Y - topY), Col: maxInt(0, m.X)}
		screenMode = false
	} else if len(a.lastFrameLines) > 0 {
		clampedY := minInt(maxInt(0, m.Y), len(a.lastFrameLines)-1)
		pos = textPos{Line: clampedY, Col: maxInt(0, m.X)}
		screenMode = true
	} else {
		a.selecting = false
		a.hasSelection = false
		a.selDragged = false
		return a, nil
	}

	line := a.selectionSourceLineLocked(screenMode, pos.Line)
	ws, we, hasWord := wordRangeAt(line, pos.Col)
	now := time.Now()
	clickCount := 1
	if m.Mod == 0 && hasWord {
		prev := a.lastClick
		sameTarget := prev.hasWord && prev.screenMode == screenMode && prev.line == pos.Line &&
			((prev.wordStart == ws && prev.wordEnd == we) || prev.col == pos.Col)
		if !prev.at.IsZero() && now.Sub(prev.at) <= doubleClickInterval && sameTarget {
			clickCount = (prev.count % 3) + 1
		}
		a.lastClick = mouseClickRecord{
			at:         now,
			count:      clickCount,
			line:       pos.Line,
			col:        pos.Col,
			wordStart:  ws,
			wordEnd:    we,
			hasWord:    true,
			screenMode: screenMode,
		}
	} else {
		a.lastClick = mouseClickRecord{}
	}

	a.selecting = true
	a.hasSelection = true
	a.selScreenMode = screenMode
	a.selPressPos = pos
	a.selPressMod = m.Mod
	a.selDragged = false
	a.selClickCount = clickCount
	switch clickCount {
	case 2:
		a.selStart = textPos{Line: pos.Line, Col: ws}
		a.selEnd = textPos{Line: pos.Line, Col: we}
		a.selInitialStart = a.selStart
		a.selInitialEnd = a.selEnd
	case 3:
		if ls, le, ok := lineRangeAt(line); ok {
			a.selStart = textPos{Line: pos.Line, Col: ls}
			a.selEnd = textPos{Line: pos.Line, Col: le}
		} else {
			a.selStart = pos
			a.selEnd = pos
		}
		a.selInitialStart = a.selStart
		a.selInitialEnd = a.selEnd
	default:
		a.selStart = pos
		a.selEnd = pos
	}
	return a, nil
}

func (a *App) handleMouseMotion(m tea.Mouse) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.scrollbarDragging {
		a.clearHoverLocked()
		a.scrollScrollbarToPointerLocked(m.Y, a.computeViewportHeightLocked())
		return
	}
	if !a.selecting {
		a.updateHoverLocked(m)
		return
	}
	a.clearHoverLocked()
	var pos textPos
	if a.selScreenMode {
		if len(a.lastFrameLines) == 0 {
			return
		}
		clampedY := minInt(maxInt(0, m.Y), len(a.lastFrameLines)-1)
		pos = textPos{Line: clampedY, Col: maxInt(0, m.X)}
	} else {
		topY := a.viewportTopYLocked()
		vh := a.computeViewportHeightLocked()
		clampedY := minInt(maxInt(topY, m.Y), topY+vh-1)
		pos = textPos{
			Line: a.vp.ScrollTop + (clampedY - topY),
			Col:  maxInt(0, m.X),
		}
	}
	if pos != a.selPressPos {
		a.selDragged = true
		a.lastClick = mouseClickRecord{}
	}
	a.updateSelectionFocusLocked(pos)
}

func (a *App) handleMouseRelease(m tea.Mouse) tea.Cmd {
	a.mu.Lock()
	if a.scrollbarDragging {
		a.scrollbarDragging = false
		_, hideCmd := a.markScrollbarActivityLocked(a.computeViewportHeightLocked())
		a.mu.Unlock()
		return hideCmd
	}
	if !a.selecting {
		a.mu.Unlock()
		return nil
	}
	a.selecting = false
	var sourceLines []string
	var pos textPos
	if a.selScreenMode {
		if len(a.lastFrameLines) == 0 {
			a.hasSelection = false
			a.mu.Unlock()
			return nil
		}
		clampedY := minInt(maxInt(0, m.Y), len(a.lastFrameLines)-1)
		pos = textPos{Line: clampedY, Col: maxInt(0, m.X)}
		sourceLines = a.lastFrameLines
	} else {
		topY := a.viewportTopYLocked()
		vh := a.computeViewportHeightLocked()
		clampedY := minInt(maxInt(topY, m.Y), topY+vh-1)
		pos = textPos{
			Line: a.vp.ScrollTop + (clampedY - topY),
			Col:  maxInt(0, m.X),
		}
		sourceLines = a.vp.Lines()
	}
	if pos != a.selPressPos {
		a.selDragged = true
		a.lastClick = mouseClickRecord{}
	}
	if a.selClickCount <= 1 || a.selDragged {
		a.updateSelectionFocusLocked(pos)
	}
	if a.selClickCount <= 1 && a.selStart == a.selEnd {
		a.hasSelection = false
		if !a.selScreenMode && !a.selDragged && a.selPressMod == 0 && m.Mod == 0 {
			a.activateRowLocked(a.selStart.Line)
		}
		a.mu.Unlock()
		return nil
	}
	selected := extractSelectedText(sourceLines, a.selStart, a.selEnd)
	var flashCmd tea.Cmd
	if selected != "" {
		flashCmd = a.flashLocked("Copied!", defaultFlashDuration)
	}
	a.mu.Unlock()
	if selected == "" {
		return nil
	}
	if flashCmd != nil {
		return tea.Batch(tea.SetClipboard(selected), flashCmd)
	}
	return tea.SetClipboard(selected)
}

func (a *App) handleResize(cols, rows int) {
	if cols <= 0 || rows <= 0 {
		return
	}
	a.mu.Lock()
	unchanged := a.cols == cols && a.rows == rows
	widthChanged := a.cols != cols
	a.cols = cols
	a.rows = rows
	a.editor.SetMaxVisibleLines(editorMaxVisibleForRows(rows))
	a.editor.SetWidth(cols)
	for i := range a.dialogs {
		if a.dialogs[i].Editor != nil {
			a.dialogs[i].Editor.SetMaxVisibleLines(editorMaxVisibleForRows(rows))
			a.dialogs[i].Editor.SetWidth(cols)
		}
	}
	if a.picker != nil {
		a.picker.SetSize(cols, rows)
	}
	vh := a.computeViewportHeightLocked()
	if widthChanged && len(a.transcriptBlocksLocked()) > 0 {
		// Build the rewrapped lines first so the scroll position is never
		// clamped against the old lines.
		oldTop, wasFollow := a.vp.ScrollTop, a.vp.FollowEnd
		lines, r := a.rebuildTranscriptLocked(false)
		a.vp.ApplyMutation(viewport.MutationResize{Width: cols, ViewportHeight: vh, Lines: lines})
		a.settleRebuildLocked(r, oldTop, wasFollow)
	} else {
		a.vp.ApplyMutation(viewport.MutationResize{
			Width:          cols,
			ViewportHeight: vh,
		})
	}
	a.redrawWelcomeHeaderLocked()
	if a.search.active {
		a.refreshTranscriptSearchLocked(false)
	}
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
	if ev.Type == "bash_execution_update" {
		a.handleBashDelta(ev.Raw)
		return
	}
	if ev.Type == "ui_flush" && ev.Flush != nil {
		a.commitUIFlush(*ev.Flush)
		return
	}
	if ev.Type == "response" {
		var resp rpc.Response
		if json.Unmarshal(ev.Raw, &resp) == nil && resp.Command == "ui_resync" {
			a.handleResyncAck(resp)
		}
	}
	if strings.HasPrefix(ev.Type, "semantic_dialog_") && ev.Dialog != nil {
		kind, d := ev.Type, *ev.Dialog
		if a.stageFn(func() { a.handleSemanticDialogFrame(kind, d) }) {
			return
		}
		a.handleSemanticDialogFrame(kind, d)
		return
	}
	if ev.Type == "extension_ui_request" && ev.UIRequest != nil {
		if a.stageUIRequest(*ev.UIRequest) {
			return
		}
		a.handleUIRequest(*ev.UIRequest)
		return
	}

	switch ev.Type {
	case "agent_start":
		a.mu.Lock()
		a.isStreaming = true
		a.agentTurnActive = true
		a.clearWaitingModelLocked()
		a.streamingText = ""
		a.streamingBlock = nil
		a.activeThinkingIdx = -1
		a.currentMsgCardIdxs = nil
		a.lastResponseMetrics = nil
		a.mu.Unlock()

	case "agent_settled":
		a.mu.Lock()
		if !a.isRetrying {
			a.liveRetryCard = nil
			a.retryBaseSummary = ""
			a.retryRawError = ""
			a.pendingRetryErrorBlock = nil
		}
		a.mu.Unlock()
		a.retryCompactionQueue()

	case "agent_end":
		var payload struct {
			WillRetry bool `json:"willRetry"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		a.isStreaming = false
		a.agentTurnActive = false
		a.clearWaitingModelLocked()
		a.finalizeThinkingLocked()
		a.finalizeOrphanedCardsLocked()
		a.flushDeferredThinkingLocked()
		a.finalizeStreamingLocked()
		// A run that will retry keeps its queued messages; they are still waiting to be delivered.
		if !payload.WillRetry && len(a.queuedSteer)+len(a.queuedFollowUp) > 0 {
			a.queuedSteer = nil
			a.queuedFollowUp = nil
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.mu.Unlock()

	case "message_start":
		var payload struct {
			Message struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.Message.Role != "" && payload.Message.Role != "custom" {
			a.mu.Lock()
			a.isStreaming = true
			if payload.Message.Role == "user" {
				a.pendingRetryErrorBlock = nil
				text := extractRawMessageText(payload.Message.Content)
				if text != "" {
					if a.lastEchoedPrompt != "" && strings.TrimSpace(a.lastEchoedPrompt) == strings.TrimSpace(text) {
						a.lastEchoedPrompt = ""
					} else {
						a.appendUserMessageLocked(text)
					}
				}
			}
			a.mu.Unlock()
		}

	case "message_end":
		var payload struct {
			Message         rpc.TranscriptMessage `json:"message"`
			ResponseMetrics *rpc.ResponseMetrics  `json:"responseMetrics"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		if payload.Message.Role == "assistant" {
			a.clearWaitingModelLocked()
		}
		a.finalizeThinkingLocked()
		a.flushDeferredThinkingLocked()
		a.finalizeStreamingLocked()
		if payload.Message.Role == "custom" {
			a.appendCustomMessageOnceLocked(payload.Message)
		}
		if sr := payload.Message.StopReason; sr == "aborted" || sr == "error" {
			// Calls that never reached tool_execution_start end as failed.
			for i, e := range a.toolCards {
				if e.card.Status == "pending" {
					e.card.Status = "error"
					e.card.IsError = true
					e.card.Running = false
					a.updateToolCardLocked(i)
				}
			}
		}
		if payload.Message.Role == "assistant" {
			metrics := payload.ResponseMetrics
			if metrics == nil {
				metrics = payload.Message.ResponseMetrics
			}
			if metrics == nil {
				metrics = a.lastResponseMetrics
			}
			if metrics != nil {
				a.lastResponseMetrics = metrics
				a.applyResponseMetricsToCurrentCardsLocked(metrics)
			}
			isEmptyErr := isEmptyAssistantErrorMessage(payload.Message)
			suppressEmptyRetryErr := isEmptyErr && (a.isRetrying || a.liveRetryCard != nil)
			if !suppressEmptyRetryErr {
				if text := messageTrailerText(payload.Message, a.isRetrying); text != "" {
					tb := a.appendTrailerLocked(text)
					if isEmptyErr {
						a.pendingRetryErrorBlock = tb
					} else {
						a.pendingRetryErrorBlock = nil
					}
				} else {
					a.pendingRetryErrorBlock = nil
				}
				hasVisibleText := strings.TrimSpace(extractTranscriptText(payload.Message)) != ""
				if metrics != nil && metrics.EndedAt != nil && hasVisibleText && !messageHasToolCalls(payload.Message) {
					a.appendMetricsTrailerLocked(formatResponseMetricsLabel(*metrics))
				}
			}
		}
		// Pi saves the message before it emits message_end, so the refreshed
		// totals include it.
		a.refreshFooterStatsLocked()
		a.mu.Unlock()

	case "message_update":
		var payload struct {
			ResponseMetrics *rpc.ResponseMetrics `json:"responseMetrics"`
			Message         struct {
				Content []struct {
					Type string `json:"type"`
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"content"`
			} `json:"message"`
			AssistantMessageEvent struct {
				Type         string `json:"type"`
				Delta        string `json:"delta"`
				ContentIndex int    `json:"contentIndex"`
				ID           string `json:"id"`
				ToolName     string `json:"toolName"`
				ToolCall     *struct {
					ID   string `json:"id"`
					Name string `json:"name"`
				} `json:"toolCall"`
			} `json:"assistantMessageEvent"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil {
			switch payload.AssistantMessageEvent.Type {
			case "thinking_start":
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
				}
				a.clearWaitingModelLocked()
				a.finalizeStreamingLocked()
				a.startThinkingLocked()
				if payload.ResponseMetrics != nil {
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.mu.Unlock()
			case "thinking_delta":
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
				}
				a.clearWaitingModelLocked()
				a.finalizeStreamingLocked()
				if a.activeThinkingIdx < 0 || a.activeThinkingIdx >= len(a.toolCards) {
					a.startThinkingLocked()
				}
				entry := a.toolCards[a.activeThinkingIdx]
				entry.card.Output += payload.AssistantMessageEvent.Delta
				entry.card.Summary = thinkingSummary(entry.card.Output)
				if entry.card.StartedAt != nil {
					d := time.Now().UnixMilli() - *entry.card.StartedAt
					if d < 0 {
						d = 0
					}
					entry.card.ElapsedMs = &d
				}
				if payload.ResponseMetrics != nil {
					applyResponseMetricsToCard(&entry.card, payload.ResponseMetrics)
				}
				if strings.TrimSpace(entry.card.Output) != "" {
					a.flushDeferredThinkingLocked()
				}
				a.updateToolCardLocked(a.activeThinkingIdx)
				if payload.ResponseMetrics != nil {
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.mu.Unlock()
			case "thinking_end":
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
				}
				a.finalizeThinkingLocked()
				a.flushDeferredThinkingLocked()
				if payload.ResponseMetrics != nil {
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.mu.Unlock()
			case "toolcall_start", "toolcall_delta", "toolcall_end":
				// Streaming arguments get a pending row so the call is visible before
				// tool_execution_start; a later start promotes the same row.
				ev := payload.AssistantMessageEvent
				id, name := "", ""
				if ev.ContentIndex >= 0 && ev.ContentIndex < len(payload.Message.Content) {
					block := payload.Message.Content[ev.ContentIndex]
					id, name = block.ID, block.Name
				}
				if id == "" {
					id, name = ev.ID, ev.ToolName
					if ev.ToolCall != nil {
						id, name = ev.ToolCall.ID, ev.ToolCall.Name
					}
				}
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
				}
				if id != "" && name != "" {
					a.clearWaitingModelLocked()
					if _, ok := a.toolCardIdx[id]; !ok {
						a.finalizeThinkingLocked()
						a.flushDeferredThinkingLocked()
						a.finalizeStreamingLocked()
						started := a.takeRequestStartLocked()
						card := markdown.ToolCard{ID: id, Name: name, Summary: toolCardDescription(name, nil), Status: "pending", StartedAt: &started}
						applyResponseMetricsToCard(&card, a.lastResponseMetrics)
						idx := a.appendToolCardLocked(card)
						a.currentMsgCardIdxs = append(a.currentMsgCardIdxs, idx)
					}
				}
				if payload.ResponseMetrics != nil {
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.mu.Unlock()
			case "text_delta":
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.clearWaitingModelLocked()
				a.finalizeThinkingLocked()
				a.flushDeferredThinkingLocked()
				if a.streamingBlock == nil {
					a.takeRequestStartLocked()
					a.streamingBlock = a.appendTextBlockLocked(a.needsLeadingBlankLineLocked(), &textBlock{streaming: true, draw: a.drawMarkdownLocked})
				}
				a.streamingText += payload.AssistantMessageEvent.Delta
				a.streamingBlock.text = a.streamingText
				a.refreshTextBlockLocked(a.streamingBlock)
				a.mu.Unlock()
			default:
				a.mu.Lock()
				a.isStreaming = true
				if payload.ResponseMetrics != nil {
					a.lastResponseMetrics = payload.ResponseMetrics
					a.applyResponseMetricsToCurrentCardsLocked(payload.ResponseMetrics)
				}
				a.mu.Unlock()
			}
		}

	case "tool_execution_start":
		var payload struct {
			ToolCallID       string         `json:"toolCallId"`
			ToolName         string         `json:"toolName"`
			Args             map[string]any `json:"args"`
			ParentToolCallID string         `json:"parentToolCallId"`
		}
		// Nested calls belong to their parent's output; they never get a row of their own.
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ToolName != "" && payload.ParentToolCallID == "" {
			a.mu.Lock()
			a.isStreaming = true
			a.clearWaitingModelLocked()
			a.finalizeThinkingLocked()
			a.flushDeferredThinkingLocked()
			a.finalizeStreamingLocked()
			if idx, ok := a.toolCardIdx[payload.ToolCallID]; ok && a.toolCards[idx].card.Status == "pending" {
				c := &a.toolCards[idx].card
				c.Summary = toolCardDescription(payload.ToolName, payload.Args)
				c.Path = stringArg(payload.Args, "path", "file_path")
				c.Status = "running"
				if c.StartedAt == nil {
					now := a.takeRequestStartLocked()
					c.StartedAt = &now
				}
				c.Running = true
				a.updateToolCardLocked(idx)
			} else {
				now := a.takeRequestStartLocked()
				card := markdown.ToolCard{
					ID:        payload.ToolCallID,
					Name:      payload.ToolName,
					Summary:   toolCardDescription(payload.ToolName, payload.Args),
					Path:      stringArg(payload.Args, "path", "file_path"),
					Status:    "running",
					StartedAt: &now,
					Running:   true,
				}
				applyResponseMetricsToCard(&card, a.lastResponseMetrics)
				idx := a.appendToolCardLocked(card)
				a.currentMsgCardIdxs = append(a.currentMsgCardIdxs, idx)
			}
			a.mu.Unlock()
		}

	case "tool_execution_update":
		var payload struct {
			ToolCallID       string          `json:"toolCallId"`
			ToolName         string          `json:"toolName"`
			PartialResult    toolResultShape `json:"partialResult"`
			ParentToolCallID string          `json:"parentToolCallId"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ParentToolCallID == "" {
			a.mu.Lock()
			a.isStreaming = true
			if idx, ok := a.findToolCardLocked(payload.ToolCallID, payload.ToolName); ok {
				if out := extractToolOutput(payload.PartialResult); out != "" {
					a.toolCards[idx].card.Output = out
					a.updateToolCardLocked(idx)
				}
			}
			a.mu.Unlock()
		}

	case "queue_update":
		var payload struct {
			Steering []string `json:"steering"`
			FollowUp []string `json:"followUp"`
			Notice   string   `json:"notice"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil {
			a.mu.Lock()
			a.queuedSteer = payload.Steering
			a.queuedFollowUp = payload.FollowUp
			if payload.Notice != "" {
				a.appendTranscriptNoticeLocked(payload.Notice, "info")
			}
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
			a.mu.Unlock()
		}

	case "session_info_changed":
		var payload struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.Name != "" {
			a.mu.Lock()
			a.sessionState.SessionName = payload.Name
			a.redrawWelcomeHeaderLocked()
			a.mu.Unlock()
		}

	case "thinking_level_changed":
		var payload struct {
			ThinkingLevel string `json:"thinkingLevel"`
			Level         string `json:"level"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil {
			lvl := payload.ThinkingLevel
			if lvl == "" {
				lvl = payload.Level
			}
			if lvl != "" {
				a.mu.Lock()
				a.sessionState.ThinkingLevel = lvl
				a.mu.Unlock()
			}
		}

	case "compaction_start", "auto_compaction_start":
		var payload struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		reason := payload.Reason
		if reason == "" && ev.Type == "auto_compaction_start" {
			reason = "threshold"
		}
		a.mu.Lock()
		a.clearWaitingModelLocked()
		a.isCompacting = true
		a.compactionReason = reason
		nowMs := time.Now().UnixMilli()
		a.compactionStartedAt = nowMs
		a.opKind = opCompaction
		summary := "Auto-compacting..."
		if reason == "manual" {
			summary = "Compacting..."
		}
		if a.liveCompactionCard != nil && a.liveCompactionCard.card.Running {
			entry := a.liveCompactionCard
			startCopy := nowMs
			zero := int64(0)
			entry.card.Summary = summary
			entry.card.Status = "running"
			entry.card.IsError = false
			entry.card.Running = true
			entry.card.EndedAt = nil
			entry.card.StartedAt = &startCopy
			entry.card.ElapsedMs = &zero
			a.updateActivityGroupLocked(entry.group)
		} else {
			startCopy := nowMs
			zero := int64(0)
			entry := &toolCardEntry{
				card: markdown.ToolCard{
					Name:      "compaction",
					Summary:   summary,
					Status:    "running",
					Running:   true,
					StartedAt: &startCopy,
					ElapsedMs: &zero,
				},
			}
			a.appendToolCardEntryLocked(entry)
			a.liveCompactionCard = entry
		}
		a.mu.Unlock()

	case "turn_start":
		// A turn starting ends any retry countdown, so a retried turn shows Working... again.
		a.mu.Lock()
		a.isStreaming = true
		a.agentTurnActive = true
		a.opKind = opNone
		a.isRetrying = false
		a.mu.Unlock()

	case "summarization_retry_scheduled":
		var payload struct {
			Attempt      int    `json:"attempt"`
			MaxAttempts  int    `json:"maxAttempts"`
			DelayMs      int    `json:"delayMs"`
			ErrorMessage string `json:"errorMessage"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		a.isRetrying = true
		a.opKind = opRetry
		a.retryAttempt = payload.Attempt
		a.retryMax = payload.MaxAttempts
		a.retryEndsAt = time.Now().Add(time.Duration(payload.DelayMs) * time.Millisecond)
		if payload.ErrorMessage != "" {
			a.appendTranscriptNoticeLocked(payload.ErrorMessage, "error")
		}
		a.mu.Unlock()

	case "summarization_retry_attempt_start":
		var payload struct {
			Source string `json:"source"`
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		// The attempt replaces the retry countdown, as Core clears it here.
		a.isRetrying = false
		if payload.Source == "branchSummary" {
			a.opKind = opBranchSummary
		} else {
			a.isCompacting = true
			a.compactionReason = payload.Reason
			a.opKind = opCompaction
		}
		a.mu.Unlock()

	case "summarization_retry_finished":
		// Back to the compaction still running, if any, otherwise to none.
		a.mu.Lock()
		a.isRetrying = false
		a.opKind = opNone
		a.mu.Unlock()

	case "compaction_end", "auto_compaction_end":
		var payload struct {
			Reason       string `json:"reason"`
			Aborted      bool   `json:"aborted"`
			WillRetry    bool   `json:"willRetry"`
			ErrorMessage string `json:"errorMessage"`
			Result       *struct {
				Summary           string `json:"summary"`
				TokensBefore      int    `json:"tokensBefore"`
				ContextTokenFacts *struct {
					Before struct {
						Tokens    int  `json:"tokens"`
						Estimated bool `json:"estimated"`
					} `json:"before"`
					After struct {
						Tokens    int  `json:"tokens"`
						Estimated bool `json:"estimated"`
					} `json:"after"`
				} `json:"contextTokenFacts"`
			} `json:"result"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		reason := payload.Reason
		if reason == "" && ev.Type == "auto_compaction_end" {
			reason = "threshold"
		}
		a.mu.Lock()
		a.isCompacting = false
		if reason == "" {
			reason = a.compactionReason
		}
		a.compactionReason = ""
		a.opKind = opNone
		nowMs := time.Now().UnixMilli()
		startedMs := a.compactionStartedAt
		a.compactionStartedAt = 0
		if startedMs <= 0 || startedMs > nowMs {
			if a.liveCompactionCard != nil && a.liveCompactionCard.card.StartedAt != nil && *a.liveCompactionCard.card.StartedAt > 0 && *a.liveCompactionCard.card.StartedAt <= nowMs {
				startedMs = *a.liveCompactionCard.card.StartedAt
			} else {
				startedMs = nowMs
			}
		}
		elapsedMs := nowMs - startedMs
		live := a.liveCompactionCard
		switch {
		case payload.ErrorMessage != "":
			errText := "Compaction failed: " + strings.TrimPrefix(payload.ErrorMessage, "Compaction failed: ")
			if live != nil {
				a.liveCompactionCard = nil
				live.card.Summary = errText
				live.card.Status = "error"
				live.card.IsError = true
				live.card.Running = false
				live.card.Spinner = ""
				live.card.StartedAt = &startedMs
				live.card.EndedAt = &nowMs
				live.card.ElapsedMs = &elapsedMs
				a.updateActivityGroupLocked(live.group)
			} else {
				a.appendTranscriptNoticeLocked(errText, "error")
			}
		case payload.Aborted:
			cancelText := "Auto-compaction cancelled"
			if reason == "manual" {
				cancelText = "Compaction cancelled"
			}
			if live != nil {
				a.liveCompactionCard = nil
				live.card.Summary = cancelText
				live.card.Status = "cancelled"
				live.card.IsError = false
				live.card.Running = false
				live.card.Spinner = ""
				live.card.StartedAt = &startedMs
				live.card.EndedAt = &nowMs
				live.card.ElapsedMs = &elapsedMs
				a.updateActivityGroupLocked(live.group)
			} else if reason == "manual" {
				a.appendTranscriptNoticeLocked(cancelText, "error")
			} else {
				a.appendTranscriptNoticeLocked(cancelText, "warning")
			}
		default:
			if payload.Result == nil {
				// No result and no error: nothing was compacted, remove any live placeholder.
				a.removeLiveCompactionLocked()
				break
			}
			summary := "Context compacted"
			output := payload.Result.Summary
			if f := payload.Result.ContextTokenFacts; f != nil && f.Before.Tokens > 0 && f.After.Tokens > 0 {
				summary = fmt.Sprintf("Compacted %s → %s tokens", formatCompactTokens(f.Before.Tokens, f.Before.Estimated), formatCompactTokens(f.After.Tokens, f.After.Estimated))
			} else if payload.Result.TokensBefore > 0 {
				summary = fmt.Sprintf("Context compacted · from %s tokens", formatIntWithCommas(payload.Result.TokensBefore))
			}
			if live != nil {
				a.liveCompactionCard = nil
				live.card.Summary = summary
				live.card.Output = output
				live.card.Status = "done"
				live.card.IsError = false
				live.card.Running = false
				live.card.Spinner = ""
				live.card.StartedAt = &startedMs
				live.card.EndedAt = &nowMs
				live.card.ElapsedMs = &elapsedMs
				a.updateActivityGroupLocked(live.group)
			} else {
				a.appendToolCardLocked(markdown.ToolCard{
					Name:      "compaction",
					Summary:   summary,
					Output:    output,
					Status:    "done",
					Running:   false,
					StartedAt: &startedMs,
					EndedAt:   &nowMs,
					ElapsedMs: &elapsedMs,
				})
			}
		}
		// Refresh the footer after every compaction outcome, including failed
		// and cancelled ones. Until the next response, context shows as "?".
		a.refreshFooterStatsLocked()
		a.mu.Unlock()
		a.flushCompactionQueue(payload.WillRetry, false)

	case "auto_retry_start":
		var payload struct {
			Attempt      int    `json:"attempt"`
			MaxAttempts  int    `json:"maxAttempts"`
			DelayMs      int    `json:"delayMs"`
			ErrorMessage string `json:"errorMessage"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		a.clearWaitingModelLocked()
		a.isRetrying = true
		a.opKind = opRetry
		attempt := payload.Attempt
		if attempt <= 0 {
			attempt = maxInt(1, a.retryAttempt)
		}
		a.retryAttempt = attempt
		if payload.MaxAttempts > 0 {
			a.retryMax = payload.MaxAttempts
		} else {
			a.retryMax = 0
		}
		a.retryEndsAt = time.Now().Add(time.Duration(payload.DelayMs) * time.Millisecond)
		if a.pendingRetryErrorBlock != nil {
			a.removeTextBlockLocked(a.pendingRetryErrorBlock)
			a.pendingRetryErrorBlock = nil
		}
		if strings.TrimSpace(payload.ErrorMessage) != "" {
			a.retryRawError = payload.ErrorMessage
			a.retryBaseSummary = formatCompactRetryError(payload.ErrorMessage)
		} else if a.retryBaseSummary == "" {
			a.retryBaseSummary = "Transient provider error"
		}
		summary := fmt.Sprintf("%s · retry #%d", a.retryBaseSummary, attempt)
		if a.retryMax > 0 {
			summary = fmt.Sprintf("%s · retry %d/%d", a.retryBaseSummary, attempt, a.retryMax)
		}
		nowMs := time.Now().UnixMilli()
		if a.liveRetryCard != nil {
			entry := a.liveRetryCard
			if entry.card.StartedAt == nil || *entry.card.StartedAt <= 0 {
				s := nowMs
				entry.card.StartedAt = &s
			}
			elapsed := nowMs - *entry.card.StartedAt
			if elapsed < 0 {
				elapsed = 0
			}
			entry.card.Summary = summary
			entry.card.Output = a.retryRawError
			entry.card.Status = "running"
			entry.card.IsError = false
			entry.card.Running = true
			entry.card.EndedAt = nil
			entry.card.ElapsedMs = &elapsed
			a.updateActivityGroupLocked(entry.group)
		} else {
			startCopy := nowMs
			zero := int64(0)
			entry := &toolCardEntry{
				card: markdown.ToolCard{
					Name:      "retry",
					Summary:   summary,
					Output:    a.retryRawError,
					Status:    "running",
					Running:   true,
					StartedAt: &startCopy,
					ElapsedMs: &zero,
				},
			}
			a.appendToolCardEntryLocked(entry)
			a.liveRetryCard = entry
		}
		a.mu.Unlock()

	case "auto_retry_end":
		var payload struct {
			Success    bool   `json:"success"`
			Attempt    int    `json:"attempt"`
			FinalError string `json:"finalError"`
		}
		_ = json.Unmarshal(ev.Raw, &payload)
		a.mu.Lock()
		a.isRetrying = false
		a.retryMax = 0
		if a.opKind == opRetry {
			a.opKind = opNone
		}
		a.pendingRetryErrorBlock = nil
		attempts := payload.Attempt
		if attempts <= 0 {
			attempts = a.retryAttempt
		}
		if attempts <= 0 {
			attempts = 1
		}
		live := a.liveRetryCard
		a.liveRetryCard = nil
		if live != nil {
			nowMs := time.Now().UnixMilli()
			startedMs := nowMs
			if live.card.StartedAt != nil && *live.card.StartedAt > 0 && *live.card.StartedAt <= nowMs {
				startedMs = *live.card.StartedAt
			}
			elapsedMs := nowMs - startedMs
			if elapsedMs < 0 {
				elapsedMs = 0
			}
			baseSummary := a.retryBaseSummary
			if baseSummary == "" {
				baseSummary = "Transient provider error"
			}
			rawErr := a.retryRawError
			if payload.Success {
				live.card.Summary = fmt.Sprintf("%s ×%d · recovered", baseSummary, attempts)
				live.card.Status = "done"
				live.card.IsError = false
			} else {
				if trimmed := strings.TrimSpace(payload.FinalError); trimmed != "" {
					rawErr = payload.FinalError
					if trimmed != "Retry cancelled" || a.retryBaseSummary == "" {
						baseSummary = formatCompactRetryError(payload.FinalError)
					}
				}
				live.card.Summary = fmt.Sprintf("%s ×%d · failed", baseSummary, attempts)
				live.card.Output = rawErr
				live.card.Status = "failed"
				live.card.IsError = true
			}
			live.card.Running = false
			live.card.Spinner = ""
			live.card.StartedAt = &startedMs
			live.card.EndedAt = &nowMs
			live.card.ElapsedMs = &elapsedMs
			a.updateActivityGroupLocked(live.group)
			a.retryBaseSummary = ""
			a.retryRawError = ""
		} else if !payload.Success && payload.FinalError != "" {
			a.appendTranscriptNoticeLocked("Retry failed: "+formatCompactProviderError(payload.FinalError), "error")
		}
		a.mu.Unlock()

	case "model_fallback":
		var payload struct {
			FromModel wireModelRef `json:"fromModel"`
			ToModel   wireModelRef `json:"toModel"`
			Reason    string       `json:"reason"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ToModel.ID != "" {
			a.mu.Lock()
			a.appendTranscriptNoticeLocked(formatModelFallbackNotice(payload.FromModel, payload.ToModel, payload.Reason), "warning")
			// Core switches the session model for the rest of the session; the footer must show it too.
			model := rpc.ModelInfo{}
			if a.sessionState.Model != nil {
				model = *a.sessionState.Model
			}
			model.ID = payload.ToModel.ID
			model.Name = payload.ToModel.Name
			model.Provider = payload.ToModel.Provider
			a.sessionState.Model = &model
			a.mu.Unlock()
		}

	case "model_context_shrink_warning":
		var payload struct {
			Warning string `json:"warning"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.Warning != "" {
			a.mu.Lock()
			a.appendTranscriptNoticeLocked(payload.Warning, "warning")
			a.mu.Unlock()
		}

	case "hook_stall", "tool_call_stall":
		var payload struct {
			Notice string `json:"notice"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.Notice != "" {
			a.mu.Lock()
			a.appendTranscriptNoticeLocked(payload.Notice, "warning")
			a.mu.Unlock()
		}

	case "loop_detected":
		var payload struct {
			Shape        string          `json:"shape"`
			Action       string          `json:"action"`
			ToolName     string          `json:"toolName"`
			Args         json.RawMessage `json:"args"`
			Streak       int             `json:"streak"`
			TokensBefore *int            `json:"tokensBefore"`
			TokensAfter  *int            `json:"tokensAfter"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil {
			level := "error"
			if payload.Action == "recovered" {
				level = "info"
			}
			text := formatLoopDetectedNotice(loopEvent{
				Shape: payload.Shape, Action: payload.Action, ToolName: payload.ToolName, Args: payload.Args,
				Streak: payload.Streak, TokensBefore: payload.TokensBefore, TokensAfter: payload.TokensAfter,
			})
			a.mu.Lock()
			a.appendTranscriptNoticeLocked(text, level)
			a.mu.Unlock()
		}

	case "entry_appended":
		var payload struct {
			Entry struct {
				Type       string          `json:"type"`
				CustomType string          `json:"customType"`
				Data       json.RawMessage `json:"data"`
			} `json:"entry"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil {
			switch payload.Entry.Type {
			case "usage":
				a.mu.Lock()
				a.refreshFooterStatsLocked()
				a.mu.Unlock()
			case "custom_message":
				if msg, ok := customMessageFromEntry(ev.Raw); ok {
					a.mu.Lock()
					a.appendCustomMessageOnceLocked(msg)
					a.mu.Unlock()
				}
			case "custom":
				if line, action := formatSessionLifecycleEntryWithAction(payload.Entry.CustomType, payload.Entry.Data); line != "" {
					a.mu.Lock()
					a.appendLifecycleMarkerLocked(line, action)
					a.mu.Unlock()
				}
			}
		}
	case "context_limit_changed", "request_start":
		if ev.Type == "request_start" {
			var payload struct {
				Timestamp int64 `json:"timestamp"`
			}
			_ = json.Unmarshal(ev.Raw, &payload)
			a.mu.Lock()
			a.requestStartMs = payload.Timestamp
			a.currentMsgCardIdxs = nil
			a.lastResponseMetrics = nil
			if a.isStreaming && !a.isCompacting && !a.isRetrying && !a.hasRunningActivityLocked() {
				a.showWaitingModelAtLocked(payload.Timestamp)
			}
			a.mu.Unlock()
		} else {
			a.mu.Lock()
			a.refreshFooterStatsLocked()
			a.mu.Unlock()
		}

	case "tool_execution_end":
		var payload struct {
			ToolCallID       string          `json:"toolCallId"`
			ToolName         string          `json:"toolName"`
			IsError          bool            `json:"isError"`
			Result           toolResultShape `json:"result"`
			DurationMs       *int64          `json:"durationMs"`
			ParentToolCallID string          `json:"parentToolCallId"`
		}
		if err := json.Unmarshal(ev.Raw, &payload); err == nil && payload.ParentToolCallID == "" && (payload.ToolName != "" || payload.ToolCallID != "") {
			a.mu.Lock()
			a.isStreaming = true
			now := time.Now().UnixMilli()
			status := "ok"
			if payload.IsError {
				status = "error"
			}
			if idx, ok := a.findToolCardLocked(payload.ToolCallID, payload.ToolName); ok {
				entry := a.toolCards[idx]
				entry.card.Running = false
				entry.card.IsError = payload.IsError
				entry.card.Status = status
				entry.card.EndedAt = &now
				if payload.DurationMs != nil {
					d := *payload.DurationMs
					entry.card.ElapsedMs = &d
				} else if entry.card.StartedAt != nil {
					d := now - *entry.card.StartedAt
					if d < 0 {
						d = 0
					}
					entry.card.ElapsedMs = &d
				}
				if out := extractToolOutput(payload.Result); out != "" {
					entry.card.Output = out
				}
				a.updateToolCardLocked(idx)
			} else if payload.ToolName != "" {
				a.finalizeStreamingLocked()
				card := markdown.ToolCard{
					ID:      payload.ToolCallID,
					Name:    payload.ToolName,
					Output:  extractToolOutput(payload.Result),
					Status:  status,
					EndedAt: &now,
					IsError: payload.IsError,
					Running: false,
				}
				a.appendToolCardLocked(card)
			}
			if a.agentTurnActive && a.isStreaming && !a.isCompacting && !a.isRetrying && !a.hasRunningActivityLocked() {
				a.showWaitingModelLocked()
			}
			a.mu.Unlock()
		}
	}
}

// isStagedUIMethod reports whether a surface mutation is batched until ui_flush.
// notify is not staged: Pi frames only surface emissions into ui_flush batches, so a notice raised
// after attach would wait for a flush that never comes. Startup notices still land in the
// transcript through the pre-hydration path in handleSessionHydrated.
func isStagedUIMethod(method string) bool {
	switch method {
	case "setFooter", "setHeader", "setWidget", "setStatus", "setWorkingState",
		"custom_overlay_open", "custom_overlay_update", "custom_overlay_close",
		"setSemanticSurface":
		return true
	}
	return false
}

// stageUIRequest queues a surface mutation while attached to ui_attach; it
// returns false when the request must be applied immediately (legacy or unattached).
func (a *App) stageUIRequest(req rpc.UIRequest) bool {
	if !isStagedUIMethod(req.Method) {
		return false
	}
	return a.stageFn(func() { a.handleUIRequest(req) })
}

// stageFn queues fn for the next ui_flush commit while attached or while the
// ui_attach handshake is in flight. It returns false when fn must run now.
func (a *App) stageFn(fn func()) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if (!a.uiAttached && !a.handshakePending) || a.legacyUI {
		return false
	}
	a.pendingUI = append(a.pendingUI, fn)
	return true
}

// completeAttach records the ui_attach outcome and returns the staged batch
// to run now. Attached servers keep replay staged until their ui_flush commits
// it; only the legacy viewport_resize fallback has no ui_flush and drains now.
func (a *App) completeAttach(attached bool) []func() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.uiAttached = attached
	a.legacyUI = !attached
	a.handshakePending = false
	if attached {
		return nil
	}
	batch := a.pendingUI
	a.pendingUI = nil
	return batch
}

// appendStartupDiagnosticsLocked shows the pre-attach startup diagnostics in the
// transcript at their own levels, then notes how many earlier notices were dropped.
// Lines are appended below the welcome header, so a later resumed transcript keeps them.
func (a *App) appendStartupDiagnosticsLocked(res rpc.UIAttachResult) {
	for _, d := range res.PreAttachDiagnostics {
		msg := d.Message
		if d.Level == "warning" && !strings.HasPrefix(msg, "Warning:") {
			msg = "Warning: " + msg
		}
		a.appendTranscriptNoticeLocked(msg, d.Level)
	}
	switch {
	case res.DroppedDiagnostics == 1:
		a.appendTranscriptNoticeLocked("1 earlier startup notice was dropped", "warning")
	case res.DroppedDiagnostics > 1:
		a.appendTranscriptNoticeLocked(fmt.Sprintf("%d earlier startup notices were dropped", res.DroppedDiagnostics), "warning")
	}
}

// commitUIFlush applies the staged batch atomically. A sequence gap or dropped
// inbound event requests one ui_resync. Until Pi acknowledges it, staged
// batches are superseded by the snapshot and discarded. The first ui_flush
// after the acknowledgement is the snapshot terminator.
func (a *App) commitUIFlush(f rpc.UIFlush) {
	var dropped int64
	if a.cfg.Client != nil {
		dropped = a.cfg.Client.DroppedEvents()
	}
	a.mu.Lock()
	if a.resyncing && !a.resyncAcked {
		a.pendingUI = nil
		a.lastFlushSeq = f.Seq
		a.lastDropped = dropped
		a.mu.Unlock()
		return
	}
	gap := a.lastFlushSeq != 0 && f.Seq != a.lastFlushSeq+1
	if !a.resyncing && (gap || dropped > a.lastDropped) {
		a.pendingUI = nil
		a.resyncing = true
		a.resyncAcked = false
		a.resetOnCommit = true
		a.lastFlushSeq = f.Seq
		a.lastDropped = dropped
		client := a.cfg.Client
		a.mu.Unlock()
		if client == nil {
			a.mu.Lock()
			if !a.uiAttached {
				a.resyncing = false
				a.resetOnCommit = false
			}
			a.mu.Unlock()
			return
		}
		select {
		case a.sendCh <- func() {
			if err := client.UIResync(); err != nil {
				a.mu.Lock()
				a.resyncing = false
				a.resetOnCommit = false
				a.mu.Unlock()
			}
		}:
		default:
			a.mu.Lock()
			a.resyncing = false
			a.resetOnCommit = false
			a.mu.Unlock()
		}
		return
	}
	batch := a.pendingUI
	a.pendingUI = nil
	reset := a.resetOnCommit
	a.resetOnCommit = false
	a.resyncing = false
	a.resyncAcked = false
	a.lastFlushSeq = f.Seq
	a.lastDropped = dropped
	if reset {
		// The resync snapshot replaces all surface, legacy, and remote overlay
		// state, so a lost close or removal cannot survive the replay.
		a.semanticSurfaces = make(map[string]*semanticSurfaceEntry)
		a.semanticOrder = nil
		a.semanticDialogs = make(map[string]rpc.SemanticDialogFrame)
		a.headerLines = nil
		a.footerLines = nil
		a.widgets = make(map[string]widgetEntry)
		a.statuses = make(map[string]string)
		a.overlays = nil
	}
	a.mu.Unlock()
	for _, fn := range batch {
		fn()
	}
}

// handleResyncAck records Pi's answer to ui_resync. Pi writes it before the
// snapshot, so the next ui_flush after it is the snapshot terminator.
func (a *App) handleResyncAck(resp rpc.Response) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.resyncing || a.resyncAcked {
		return
	}
	if !resp.Success {
		// Pi cannot replay (for example, not attached): no snapshot follows.
		a.resyncing = false
		a.resetOnCommit = false
		return
	}
	a.resyncAcked = true
}

// handleSemanticDialogFrame maps a blocking semantic dialog onto an overlay
// surface, which captures keyboard focus until Pi closes it.
func (a *App) handleSemanticDialogFrame(kind string, d rpc.SemanticDialogFrame) {
	key := "dialog:" + d.ID
	a.mu.Lock()
	if a.semanticDialogs == nil {
		a.semanticDialogs = make(map[string]rpc.SemanticDialogFrame)
	}
	switch kind {
	case "semantic_dialog_open", "semantic_dialog_update":
		if cur, ok := a.semanticDialogs[key]; ok && kind == "semantic_dialog_update" {
			if d.Node != nil {
				cur.Node = d.Node
			}
			d = cur
		}
		a.semanticDialogs[key] = d
		a.mu.Unlock()
		if d.Node != nil {
			a.handleUIRequest(rpc.UIRequest{Method: "setSemanticSurface", SurfaceKey: key, Slot: "overlay", Node: d.Node})
		}
	case "semantic_dialog_close":
		delete(a.semanticDialogs, key)
		a.mu.Unlock()
		a.handleUIRequest(rpc.UIRequest{Method: "setSemanticSurface", SurfaceKey: key})
	default:
		a.mu.Unlock()
	}
}

func (a *App) sendSemanticDialogResult(d rpc.SemanticDialogFrame, cancelled bool, value any) {
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendSemanticDialogResult(d.ID, d.Key, cancelled, value)
		}
	})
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
		prevAC := autocompleteInlineRowCount(a.autocomplete)
		a.editor.SetText(req.Text)
		text := a.editor.Text()
		a.autocomplete = a.computeAutocompleteOnlyLocked(text)
		if a.editor.Height() != prevH || autocompleteInlineRowCount(a.autocomplete) != prevAC {
			a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		}
		a.enqueueSend(func() {
			if a.cfg.Client != nil {
				_ = a.cfg.Client.SendEditorState(text)
			}
		})

	case "notify":
		// Append extension notifications (warnings, errors, info) directly into
		// the scrollable transcript so they scroll naturally like Pi Core instead
		// of staying glued above the input bar.
		a.appendTranscriptNoticeLocked(req.Message, req.NotifyType)

	case "ring_bell":
		// Route terminal bell (BEL / \x07) to the real terminal output cleanly outside
		// frame rendering (via Bubble Tea Raw when running, or bellWriter in unit tests).
		if a.bellWriter != nil {
			_, _ = io.WriteString(a.bellWriter, "\x07")
		} else if a.prog != nil {
			a.pendingBell = true
		} else if a.cfg.Out != nil {
			_, _ = io.WriteString(a.cfg.Out, "\x07")
		}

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
		now := time.Now()
		entry := dialogEntry{
			Request:  req,
			Input:    req.Prefill,
			Deadline: dialogDeadline(req, now),
		}
		if req.Method == "editor" {
			entry.Editor = newDialogEditor(maxInt(1, a.cols), req.Prefill)
			entry.Editor.ApplyKeybindings(a.kb)
			entry.Editor.SetMaxVisibleLines(editorMaxVisibleForRows(a.rows))
			entry.Editor.SetDark(a.palette.IsDark)
		}
		a.dialogs = append(a.dialogs, entry)
		a.syncViewportHeightLocked()

	case "setSemanticSurface":
		if req.SurfaceKey == "" {
			return
		}
		if req.Node == nil {
			delete(a.semanticSurfaces, req.SurfaceKey)
			filtered := a.semanticOrder[:0]
			for _, k := range a.semanticOrder {
				if k != req.SurfaceKey {
					filtered = append(filtered, k)
				}
			}
			a.semanticOrder = filtered
		} else {
			slot := req.Slot
			if slot == "" {
				slot = "aboveEditor"
			}
			if existing, ok := a.semanticSurfaces[req.SurfaceKey]; ok {
				existing.Slot = slot
				existing.Node = req.Node
			} else {
				a.semanticSurfaces[req.SurfaceKey] = &semanticSurfaceEntry{
					SurfaceKey: req.SurfaceKey,
					Slot:       slot,
					Node:       req.Node,
					Expanded:   make(map[string]bool),
				}
				a.semanticOrder = append(a.semanticOrder, req.SurfaceKey)
			}
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}
}

// inlinePickerOpenLocked reports whether an open picker takes the editor's place
// rather than drawing as a centered box. Caller holds a.mu.
func (a *App) inlinePickerOpenLocked() bool {
	return a.picker != nil && a.prefs.PickerStyle != pickerStyleModal
}

// syncViewportHeightLocked gives the viewport the current transcript height.
// Caller holds a.mu.
func (a *App) syncViewportHeightLocked() {
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

func (a *App) computeViewportHeightLocked() int {
	vh, _, _ := a.frameLayoutLocked()
	return vh
}

// autocompleteVisibleLocked reports whether the inline autocomplete list is
// drawn beneath the editor (and suppresses transient notifyText). Caller holds a.mu.
func (a *App) autocompleteVisibleLocked() bool {
	return a.autocomplete.Active && len(a.overlays) == 0 && len(a.dialogs) == 0 &&
		a.picker == nil && a.activeSemanticOverlayLocked() == nil && a.infoPanel == nil
}

// frameLayoutLocked splits the terminal height. It returns the transcript height
// and, when an extension dialog or inline picker is open, the lines drawn in the
// editor's place (plus any cursor position relative to row 0 of those lines).
// The dialog or picker may use every row the other chrome leaves except one,
// which the transcript keeps. It also records the picker's row count for paging.
// Caller holds a.mu.
func (a *App) frameLayoutLocked() (int, []string, *tea.Cursor) {
	free := a.rows - a.chromeHeightLocked()
	if len(a.dialogs) > 0 {
		if a.picker != nil {
			a.picker.inlineRows = 0
		}
		lines, cur := a.layoutDialogLines(a.dialogs[len(a.dialogs)-1], a.cols, maxInt(1, free-1))
		return maxInt(1, free-len(lines)), lines, cur
	}
	if !a.inlinePickerOpenLocked() {
		if a.picker != nil {
			a.picker.inlineRows = 0
		}
		acRows := 0
		if a.autocompleteVisibleLocked() {
			acRows = autocompleteInlineRowCount(a.autocomplete)
		}
		return maxInt(1, free-a.editor.Height()-2-acRows), nil, nil // -2 for the top and bottom editor borders
	}
	lines, shown := a.picker.inlineLayout(a.palette, a.cols, a.rows, maxInt(1, free-1))
	a.picker.inlineRows = maxInt(1, shown)
	return maxInt(1, free-len(lines)), lines, nil
}

// chromeHeightLocked counts the rows used by everything except the transcript and
// the editor or the inline picker in its place. Caller holds a.mu.
func (a *App) chromeHeightLocked() int {
	above, below := a.collectWidgetsLocked()
	semFooterCount := a.semanticSlotHeightLocked("footer")
	footerCount := len(a.footerLines) + semFooterCount
	if footerCount == 0 {
		footerCount = len(a.defaultFooterLinesLocked(a.cols, a.palette))
	}
	semAboveCount := a.semanticSlotHeightLocked("aboveEditor")
	const aboveSpacer = 1
	used := len(a.headerLines) + a.semanticSlotHeightLocked("header") +
		aboveSpacer + len(above) + semAboveCount +
		len(below) + a.semanticSlotHeightLocked("belowEditor") +
		footerCount
	if a.showStatusesRowLocked() && !a.defaultFooterShownLocked(a.cols, a.palette) {
		used++
	}
	if a.notifyText != "" && !a.autocompleteVisibleLocked() {
		used += len(wrapNotifyLines(a.notifyText, a.cols, 4))
	}
	used += len(a.queuedStripLinesLocked(a.cols)) + len(a.pendingImageStripLines(a.cols)) + len(a.backgroundHintLinesLocked(a.cols))
	used += a.liveWaitingRowCountLocked()
	if a.search.active {
		used++
	}
	return used
}

// activeToolBlockerLocked reports the most recent active non-thinking tool card
// and its elapsed duration from StartedAt, so the running row, Steering blocker,
// and top border always share one single clock.
func (a *App) activeToolBlockerLocked() (string, time.Duration, bool) {
	for i := len(a.toolCards) - 1; i >= 0; i-- {
		card := a.toolCards[i].card
		if card.Running && card.Name != "" && card.Name != "thinking" {
			var elapsed time.Duration
			if card.StartedAt != nil && *card.StartedAt > 0 {
				elapsed = time.Since(time.UnixMilli(*card.StartedAt))
				if elapsed < 0 {
					elapsed = 0
				}
			}
			return card.Name, elapsed, true
		}
	}
	return "", 0, false
}

func (a *App) steerBlockerLabelLocked() string {
	if a.isCompacting {
		return "compaction"
	}
	if toolName, _, ok := a.activeToolBlockerLocked(); ok {
		return toolName
	}
	if a.isStreaming {
		return "model"
	}
	return ""
}

// queuedStripLinesLocked lists the queued steer and follow-up messages shown
// above the editor while streaming, one line per message plus an edit hint.
// It returns nil when nothing is queued.
func (a *App) queuedStripLinesLocked(cols int) []string {
	count := len(a.queuedSteer) + len(a.queuedFollowUp) + len(a.compactionQueue)
	if count == 0 && !a.sendNowPending {
		return nil
	}
	blocker := a.steerBlockerLabelLocked()
	steerPrefix := "↳ Steering: "
	if blocker != "" {
		steerPrefix = fmt.Sprintf("↳ Steering (waiting on %s): ", blocker)
	}
	lines := make([]string, 0, count+1)
	for _, m := range a.queuedSteer {
		lines = append(lines, truncateToWidth(steerPrefix+firstLine(m), cols))
	}
	for _, m := range a.queuedFollowUp {
		lines = append(lines, truncateToWidth("↳ Follow-up: "+firstLine(m), cols))
	}
	for _, m := range a.compactionQueue {
		prefix := steerPrefix
		if m.mode == "follow_up" {
			prefix = "↳ Follow-up: "
		}
		lines = append(lines, truncateToWidth(prefix+firstLine(m.text), cols))
	}
	if a.sendNowPending {
		return append(lines, a.sendNowStatusLineLocked(cols))
	}
	if a.isCompacting {
		return append(lines, truncateToWidth("Waiting for compaction · "+a.kb.label(kbMessageDequeue)+" to edit · "+a.kb.label(kbInterrupt)+" to cancel", cols))
	}
	return append(lines, truncateToWidth(a.kb.label(kbMessageSendNow)+" to send now · "+a.kb.label(kbMessageDequeue)+" to edit · "+a.kb.label(kbInterrupt)+" to abort", cols))
}

func formatCompactTokens(tokens int, estimated bool) string {
	prefix := ""
	if estimated {
		prefix = "~"
	}
	if tokens >= 1000 {
		return fmt.Sprintf("%s%dk", prefix, (tokens+500)/1000)
	}
	return prefix + formatIntWithCommas(tokens)
}

func formatIntWithCommas(n int) string {
	s := fmt.Sprintf("%d", n)
	if len(s) <= 3 {
		return s
	}
	var b strings.Builder
	rem := len(s) % 3
	if rem > 0 {
		b.WriteString(s[:rem])
		if len(s) > rem {
			b.WriteByte(',')
		}
	}
	for i := rem; i < len(s); i += 3 {
		if i > rem {
			b.WriteByte(',')
		}
		b.WriteString(s[i : i+3])
	}
	return b.String()
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i] + " …"
	}
	return s
}

// EmitSemanticAction sends a semantic_action event to the Pi backend.
func (a *App) EmitSemanticAction(surfaceKey, actionID, targetID string, payload any) {
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendSemanticAction("", surfaceKey, actionID, targetID, payload)
		}
	})
}

func (a *App) semanticSlotHeightLocked(slot string) int {
	lines, _ := a.renderSemanticSlotLocked(slot, a.cols, 0)
	return len(lines)
}

func (a *App) renderSemanticSlotLocked(slot string, cols, baseY int) ([]string, []semanticScreenHit) {
	var lines []string
	var hits []semanticScreenHit
	for _, key := range a.semanticOrder {
		entry := a.semanticSurfaces[key]
		if entry == nil || entry.Slot != slot || entry.Node == nil {
			continue
		}
		surf := semantic.Render(entry.Node, semantic.Options{
			Width:      maxInt(1, cols),
			IsDark:     a.palette.IsDark,
			Tokens:     a.palette.Tokens,
			Expanded:   entry.Expanded,
			SelectedID: entry.SelectedID,
			Filter:     entry.Filter,
		})
		startY := baseY + len(lines)
		for _, l := range surf.Lines {
			lines = append(lines, truncateToWidth(l, cols))
		}
		for _, t := range surf.Targets {
			hits = append(hits, semanticScreenHit{
				SurfaceKey: entry.SurfaceKey,
				ScreenY:    startY + t.Line,
				XStart:     t.XStart,
				XEnd:       t.XEnd,
				ActionID:   t.ActionID,
				TargetID:   t.TargetID,
			})
		}
	}
	return lines, hits
}

// semanticDialogOptionsLocked returns the typed open-time options of the
// semantic dialog bound to surfaceKey, or nil when there is none.
func (a *App) semanticDialogOptionsLocked(surfaceKey string) *rpc.SemanticDialogOptions {
	if d, ok := a.semanticDialogs[surfaceKey]; ok {
		return d.Options
	}
	return nil
}

// semanticInputIDsLocked lists the form/input field IDs of node in order.
func semanticInputIDsLocked(node *rpc.SemanticNode) []string {
	var ids []string
	var walk func(n *rpc.SemanticNode)
	walk = func(n *rpc.SemanticNode) {
		switch n.Kind {
		case "input":
			ids = append(ids, n.ID)
		case "form":
			for _, f := range n.Fields {
				ids = append(ids, f.ID)
			}
		case "panel":
			for i := range n.Children {
				walk(&n.Children[i])
			}
		}
	}
	walk(node)
	return ids
}

func (a *App) activeSemanticOverlayLocked() *semanticSurfaceEntry {
	for i := len(a.semanticOrder) - 1; i >= 0; i-- {
		if entry := a.semanticSurfaces[a.semanticOrder[i]]; entry != nil && entry.Slot == "overlay" && entry.Node != nil {
			return entry
		}
	}
	return nil
}

func (a *App) triggerSemanticHitLocked(x, y int) bool {
	// Prefer narrower targets (e.g. inline action chips) over full-row targets.
	var best *semanticScreenHit
	bestWidth := 1 << 30
	for i := range a.semanticHits {
		h := &a.semanticHits[i]
		if h.ScreenY == y && x >= h.XStart && x < h.XEnd {
			w := h.XEnd - h.XStart
			if w < bestWidth {
				best = h
				bestWidth = w
			}
		}
	}
	if best == nil {
		return false
	}
	if entry := a.semanticSurfaces[best.SurfaceKey]; entry != nil {
		if dlg, ok := a.semanticDialogs[best.SurfaceKey]; ok && best.ActionID != "toggle" {
			entry.SelectedID = best.TargetID
			a.settleDialogLocked(entry, dlg, best.ActionID, best.TargetID)
			return true
		}
		if best.ActionID == "toggle" && best.TargetID != "" {
			if entry.Expanded == nil {
				entry.Expanded = make(map[string]bool)
			}
			cur, ok := entry.Expanded[best.TargetID]
			if !ok {
				cur = true
			}
			entry.Expanded[best.TargetID] = !cur
		} else if best.ActionID == "select" && best.TargetID != "" {
			entry.SelectedID = best.TargetID
		}
	}
	surfaceKey := best.SurfaceKey
	actionID := best.ActionID
	targetID := best.TargetID
	a.enqueueSend(func() {
		if a.cfg.Client != nil {
			_ = a.cfg.Client.SendSemanticAction("", surfaceKey, actionID, targetID, nil)
		}
	})
	return true
}

func findSemanticShortcut(node *rpc.SemanticNode, key string) *rpc.SemanticAction {
	if node == nil || key == "" {
		return nil
	}
	for i := range node.Actions {
		if node.Actions[i].Shortcut == key {
			return &node.Actions[i]
		}
	}
	for i := range node.ActionItems {
		if node.ActionItems[i].Shortcut == key {
			return &node.ActionItems[i]
		}
	}
	return nil
}

func collectSelectableIDs(node *rpc.SemanticNode, filter string) []string {
	if node == nil {
		return nil
	}
	var ids []string
	switch node.Kind {
	case "list", "picker":
		for _, it := range node.ListItems {
			if node.Kind == "picker" && filter != "" {
				if !fuzzyMatchSubsequence(filter, it.Label+" "+it.Detail+" "+it.ID) {
					continue
				}
			}
			ids = append(ids, it.ID)
		}
	case "tree":
		var walk func([]rpc.SemanticTreeNode)
		walk = func(nodes []rpc.SemanticTreeNode) {
			for _, n := range nodes {
				ids = append(ids, n.ID)
				walk(n.Children)
			}
		}
		walk(node.Nodes)
	case "table":
		for _, r := range node.Rows {
			if r.ID != "" {
				ids = append(ids, r.ID)
			}
		}
	}
	return ids
}

func indexOfString(xs []string, target string) int {
	for i, x := range xs {
		if x == target {
			return i
		}
	}
	return -1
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
	if strings.ContainsAny(s, "\r\n") {
		s = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(s)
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

// terminalFile is what Bubble Tea needs from its output to read the terminal's size.
type terminalFile interface {
	io.ReadWriteCloser
	Fd() uintptr
}

// perfTerminal is a perfWriter over a terminal. It still exposes the terminal,
// because Bubble Tea ignores resizes when its output is not a file.
type perfTerminal struct {
	terminalFile
	w *perfWriter
}

func (t *perfTerminal) Write(p []byte) (int, error) { return t.w.Write(p) }

// newPerfWriter wraps out so each frame write is timed.
func newPerfWriter(a *App, out io.Writer) io.Writer {
	w := &perfWriter{app: a, out: out}
	if f, ok := out.(terminalFile); ok {
		return &perfTerminal{terminalFile: f, w: w}
	}
	return w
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
			frameMs := float64(totalDur.Microseconds()) / 1000.0
			w.app.perfFrameCount++
			w.app.perfTotalBytes += n
			if frameMs > w.app.perfMaxFrameMs {
				w.app.perfMaxFrameMs = frameMs
			}
			slowOnly := w.app.cfg.PerfSlowOnly
			if !slowOnly || frameMs >= defaultSlowFrameMs {
				rec := perfLogRecord{
					TimestampMs: time.Now().UnixMilli(),
					PID:         os.Getpid(),
					Kind:        "frame",
					FrameMs:     frameMs,
					Bytes:       n,
				}
				if slowOnly {
					rec.Kind = "slow_frame"
				}
				if line, mErr := json.Marshal(rec); mErr == nil {
					_ = perfOut.WriteLine(append(line, '\n'))
				}
			} else if w.app.perfFrameCount%100 == 0 {
				rec := perfLogRecord{
					TimestampMs: time.Now().UnixMilli(),
					PID:         os.Getpid(),
					Kind:        "summary",
					FrameMs:     frameMs,
					MaxFrameMs:  w.app.perfMaxFrameMs,
					Frames:      w.app.perfFrameCount,
					Bytes:       w.app.perfTotalBytes,
				}
				w.app.perfMaxFrameMs = 0
				if line, mErr := json.Marshal(rec); mErr == nil {
					_ = perfOut.WriteLine(append(line, '\n'))
				}
			}
		}
		w.app.perfMu.Unlock()
	}
	return n, err
}

func (a *App) finalizeStreamingLocked() {
	if tb := a.streamingBlock; tb != nil {
		tb.streaming = false
		tb.text = a.streamingText
		a.refreshTextBlockLocked(tb)
	}
	a.streamingText = ""
	a.streamingBlock = nil
}

func thinkingSummary(text string) string {
	s := markdown.SanitizeTranscriptText(text)
	if s == "" {
		return "thinking"
	}
	return s
}

// takeRequestStartLocked returns and clears the pending request_start timestamp,
// falling back to now when none is pending.
func (a *App) takeRequestStartLocked() int64 {
	if ts := a.requestStartMs; ts > 0 {
		a.requestStartMs = 0
		return ts
	}
	return time.Now().UnixMilli()
}

func (a *App) startThinkingLocked() {
	now := a.takeRequestStartLocked()
	card := markdown.ToolCard{
		Name:      "thinking",
		Summary:   "thinking",
		Status:    "running",
		StartedAt: &now,
		Running:   true,
	}
	applyResponseMetricsToCard(&card, a.lastResponseMetrics)
	entry := &toolCardEntry{
		card:          card,
		deferredFlush: a.prefs.RestingMode == restingSummary,
	}
	a.activeThinkingIdx = a.appendToolCardEntryLocked(entry)
	a.currentMsgCardIdxs = append(a.currentMsgCardIdxs, a.activeThinkingIdx)
}

func messageHasToolCalls(msg rpc.TranscriptMessage) bool {
	for _, b := range msg.Blocks {
		if b.Type == "toolCall" {
			return true
		}
	}
	return false
}

// applyResponseMetricsToCard stamps per-row owner output tokens (or provider
// reported reasoning tokens for thinking rows) identically to Pi Core's
// ThinkingActivityItem and ToolExecutionComponent.
func applyResponseMetricsToCard(card *markdown.ToolCard, m *rpc.ResponseMetrics) bool {
	if card == nil || m == nil {
		return false
	}
	var nextTokens *int
	var nextEstimated bool
	var nextReasoning bool
	if card.Name == "thinking" && m.ReasoningTokens != nil && *m.ReasoningTokens >= 0 {
		v := *m.ReasoningTokens
		nextTokens = &v
		nextEstimated = false
		nextReasoning = true
	} else if m.OutputTokens != nil && *m.OutputTokens >= 0 {
		v := *m.OutputTokens
		nextTokens = &v
		nextEstimated = m.Basis == "sdk-estimate"
		nextReasoning = false
	}
	sameTokens := (card.OutputTokens == nil && nextTokens == nil) ||
		(card.OutputTokens != nil && nextTokens != nil && *card.OutputTokens == *nextTokens)
	if sameTokens && card.OutputEstimated == nextEstimated && card.OutputReasoning == nextReasoning {
		return false
	}
	card.OutputTokens = nextTokens
	card.OutputEstimated = nextEstimated
	card.OutputReasoning = nextReasoning
	return true
}

func (a *App) applyResponseMetricsToCurrentCardsLocked(m *rpc.ResponseMetrics) {
	if m == nil || len(a.currentMsgCardIdxs) == 0 {
		return
	}
	dirty := make(map[*activityGroup]bool)
	for _, idx := range a.currentMsgCardIdxs {
		if idx < 0 || idx >= len(a.toolCards) {
			continue
		}
		entry := a.toolCards[idx]
		if applyResponseMetricsToCard(&entry.card, m) && entry.group != nil {
			dirty[entry.group] = true
		}
	}
	for g := range dirty {
		a.updateActivityGroupLocked(g)
	}
}

func (a *App) flushDeferredThinkingLocked() {
	var dirty []*activityGroup
	seen := make(map[*activityGroup]bool)
	for _, entry := range a.toolCards {
		if !entry.deferredFlush {
			continue
		}
		entry.deferredFlush = false
		if entry.group != nil && !seen[entry.group] {
			seen[entry.group] = true
			dirty = append(dirty, entry.group)
		}
	}
	for _, g := range dirty {
		a.updateActivityGroupLocked(g)
	}
}

func (a *App) finalizeThinkingLocked() {
	if a.activeThinkingIdx < 0 || a.activeThinkingIdx >= len(a.toolCards) {
		a.activeThinkingIdx = -1
		return
	}
	entry := a.toolCards[a.activeThinkingIdx]
	if entry.card.Running {
		now := time.Now().UnixMilli()
		entry.card.Running = false
		entry.card.Status = "info"
		entry.card.EndedAt = &now
		if entry.card.StartedAt != nil {
			d := now - *entry.card.StartedAt
			if d < 0 {
				d = 0
			}
			entry.card.ElapsedMs = &d
		}
		a.updateToolCardLocked(a.activeThinkingIdx)
	}
	a.activeThinkingIdx = -1
}

// showWaitingModelRowLocked reports whether the transient "waiting on model"
// live activity row should render below the transcript tail.
func (a *App) showWaitingModelRowLocked() bool {
	return a.waitingModelSince > 0 && a.isStreaming && !a.isCompacting && !a.isRetrying && !a.hasRunningActivityLocked()
}

// waitingNeedsBlankLineLocked reports whether a 1-row boundary spacer belongs
// above the transient "waiting on model" row (true after readable content like
// a user message; false immediately after an activity group, matching Core's
// RoutineToolTranscriptContainer).
func (a *App) waitingNeedsBlankLineLocked() bool {
	if n := len(a.activityGroups); n > 0 {
		last := a.activityGroups[n-1]
		if last.lineCount > 0 && last.startLine+last.lineCount == a.vp.LineCount() {
			return false
		}
	}
	return a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked()
}

func (a *App) liveWaitingRowCountLocked() int {
	if !a.showWaitingModelRowLocked() {
		return 0
	}
	if a.waitingNeedsBlankLineLocked() {
		return 2
	}
	return 1
}

// liveWaitingActivityLinesLocked renders the transient live "waiting on model"
// activity row (with live Braille spinner and ticking elapsed timer) without
// mutating a.toolCards or any activityGroup's card list.
func (a *App) liveWaitingActivityLinesLocked(cols int) []string {
	if !a.showWaitingModelRowLocked() {
		return nil
	}
	started := a.waitingModelSince
	elapsed := time.Now().UnixMilli() - started
	if elapsed < 0 {
		elapsed = 0
	}
	card := markdown.ToolCard{
		Name:      "model",
		Summary:   "waiting on model",
		Status:    "running",
		Spinner:   spinnerGlyphs[a.spinnerFrame%len(spinnerGlyphs)],
		StartedAt: &started,
		ElapsedMs: &elapsed,
		Running:   true,
	}
	rowLines := markdown.RenderToolCardThemed(card, maxInt(1, cols), !a.palette.IsDark, a.toolTones())
	if a.waitingNeedsBlankLineLocked() {
		return append([]string{""}, rowLines...)
	}
	return rowLines
}

// showWaitingModelLocked activates the transient live "waiting on model" row
// after tool_execution_end finishes the last running tool during an active
// turn, so "Working" is always backed by a visible live activity row with a
// ticking timer.
func (a *App) showWaitingModelLocked() {
	a.showWaitingModelAtLocked(0)
}

func (a *App) showWaitingModelAtLocked(startedAt int64) {
	if a.waitingModelSince > 0 {
		return
	}
	if startedAt <= 0 {
		startedAt = time.Now().UnixMilli()
	}
	a.waitingModelSince = startedAt
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// clearWaitingModelLocked clears the transient waiting-on-model row as soon as
// the next model output, tool call, or turn end arrives.
func (a *App) clearWaitingModelLocked() {
	if a.waitingModelSince == 0 {
		return
	}
	a.waitingModelSince = 0
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
}

// finalizeOrphanedCardsLocked ensures no running or pending activity row keeps
// a stuck Braille spinner or live timer after agent_end.
func (a *App) finalizeOrphanedCardsLocked() {
	now := time.Now().UnixMilli()
	dirty := make(map[*activityGroup]bool)
	for _, entry := range a.toolCards {
		if !entry.card.Running && entry.card.Status != "pending" {
			continue
		}
		if entry == a.liveCompactionCard && a.isCompacting {
			continue
		}
		if entry == a.liveRetryCard && a.isRetrying {
			continue
		}
		if entry == a.liveCompactionCard {
			a.liveCompactionCard = nil
			a.compactionStartedAt = 0
		}
		entry.card.Running = false
		entry.card.Spinner = ""
		if entry.card.Name == "thinking" {
			entry.card.Status = "info"
		} else if entry.card.Status == "running" || entry.card.Status == "pending" || entry.card.Status == "" {
			entry.card.Status = "unfinished"
		}
		if entry.card.EndedAt == nil {
			t := now
			entry.card.EndedAt = &t
		}
		if entry.card.StartedAt != nil {
			d := *entry.card.EndedAt - *entry.card.StartedAt
			if d < 0 {
				d = 0
			}
			entry.card.ElapsedMs = &d
		}
		if entry.group != nil {
			dirty[entry.group] = true
		}
	}
	for g := range dirty {
		a.updateActivityGroupLocked(g)
	}
}

// removeLiveCompactionLocked removes an unfinished live compaction placeholder
// when compaction_end completes without a result, cancellation, or error.
func (a *App) removeLiveCompactionLocked() {
	entry := a.liveCompactionCard
	a.liveCompactionCard = nil
	a.compactionStartedAt = 0
	if entry == nil {
		return
	}
	entry.card.Running = false
	entry.card.Spinner = ""
	removedIdx := -1
	for i, c := range a.toolCards {
		if c == entry {
			removedIdx = i
			a.toolCards = append(a.toolCards[:i], a.toolCards[i+1:]...)
			break
		}
	}
	if removedIdx >= 0 {
		if a.activeThinkingIdx == removedIdx {
			a.activeThinkingIdx = -1
		} else if a.activeThinkingIdx > removedIdx {
			a.activeThinkingIdx--
		}
		if len(a.currentMsgCardIdxs) > 0 {
			kept := a.currentMsgCardIdxs[:0]
			for _, idx := range a.currentMsgCardIdxs {
				switch {
				case idx == removedIdx:
					continue
				case idx > removedIdx:
					kept = append(kept, idx-1)
				default:
					kept = append(kept, idx)
				}
			}
			a.currentMsgCardIdxs = kept
		}
	}
	a.toolCardIdx = make(map[string]int, len(a.toolCards))
	for i, c := range a.toolCards {
		if c.card.ID != "" {
			a.toolCardIdx[c.card.ID] = i
		}
	}
	g := entry.group
	if g != nil {
		for i, c := range g.cards {
			if c == entry {
				g.cards = append(g.cards[:i], g.cards[i+1:]...)
				break
			}
		}
		a.updateActivityGroupLocked(g)
		if len(g.cards) == 0 {
			for i, ag := range a.activityGroups {
				if ag == g {
					a.activityGroups = append(a.activityGroups[:i], a.activityGroups[i+1:]...)
					break
				}
			}
		}
	}
}

const backgroundHintDelay = 5 * time.Second

// runningBashElapsedLocked reports how long the most recent active bash tool card
// has been running, along with whether any bash tool card is currently running.
func (a *App) runningBashElapsedLocked() (time.Duration, bool) {
	for i := len(a.toolCards) - 1; i >= 0; i-- {
		card := a.toolCards[i].card
		if card.Name == "bash" && card.Running {
			if card.StartedAt != nil && *card.StartedAt > 0 {
				elapsed := time.Since(time.UnixMilli(*card.StartedAt))
				if elapsed < 0 {
					elapsed = 0
				}
				return elapsed, true
			}
			return 0, true
		}
	}
	return 0, false
}

// runningBashLocked reports whether a bash tool card is still running, the state
// in which Ctrl+B and Ctrl+Enter background the command instead of killing it.
func (a *App) runningBashLocked() bool {
	_, ok := a.runningBashElapsedLocked()
	return ok
}

// formatHintElapsed formats an elapsed wait duration compactly (e.g. "5s", "1m5s").
func formatHintElapsed(d time.Duration) string {
	secs := int(d.Seconds())
	if secs < 0 {
		secs = 0
	}
	if secs < 60 {
		return fmt.Sprintf("%ds", secs)
	}
	return fmt.Sprintf("%dm%ds", secs/60, secs%60)
}

// backgroundHintLinesLocked offers Ctrl+B once a foreground bash command has been
// running for at least 5 seconds, along with a live counting-up timer.
func (a *App) backgroundHintLinesLocked(cols int) []string {
	if !a.isStreaming || a.isCompacting {
		return nil
	}
	elapsed, ok := a.runningBashElapsedLocked()
	if !ok || elapsed < backgroundHintDelay {
		return nil
	}
	return []string{truncateToWidth(
		fmt.Sprintf("↳ %s to background running command (%s)", a.kb.label(kbToolsBackground), formatHintElapsed(elapsed)),
		cols,
	)}
}

func (a *App) findToolCardLocked(callID, toolName string) (int, bool) {
	if callID != "" {
		if idx, ok := a.toolCardIdx[callID]; ok && idx >= 0 && idx < len(a.toolCards) {
			return idx, true
		}
	}
	for i := len(a.toolCards) - 1; i >= 0; i-- {
		if a.toolCards[i].card.Name == toolName && a.toolCards[i].card.Running {
			return i, true
		}
	}
	return -1, false
}

func toolKindForSummary(name string) string {
	switch name {
	case "bash", "powershell":
		return "shell"
	case "thinking", "read", "write", "edit", "shell", "code", "todo", "background", "memory", "agent", "tool",
		"taskResult", "backgroundWake", "observation", "receipt", "event", "compaction", "retry", "skill", "source":
		return name
	default:
		return "tool"
	}
}

// groupActivityTiming returns a group's clocks. As in Core's blockTiming, they
// come from tool calls only, so a group of thoughts or compactions has none.
func groupActivityTiming(cards []*toolCardEntry, nowMs int64) *markdown.ActivityTiming {
	var minStart *int64
	var maxEnd *int64
	allSettled := true
	anyUnsettled := false
	for _, entry := range cards {
		if !markdown.CountsAsCall(toolKindForSummary(entry.card.Name)) {
			continue
		}
		if entry.card.StartedAt != nil {
			if minStart == nil || *entry.card.StartedAt < *minStart {
				s := *entry.card.StartedAt
				minStart = &s
			}
		}
		if entry.card.Running || entry.card.Status == "pending" || entry.card.Status == "preparing" {
			allSettled = false
			anyUnsettled = true
		} else if entry.card.EndedAt != nil {
			if maxEnd == nil || *entry.card.EndedAt > *maxEnd {
				e := *entry.card.EndedAt
				maxEnd = &e
			}
		} else {
			allSettled = false
		}
	}
	if !allSettled {
		maxEnd = nil
	}
	var elapsed *int64
	if anyUnsettled && minStart != nil {
		d := nowMs - *minStart
		if d < 0 {
			d = 0
		}
		elapsed = &d
	}
	if minStart == nil && maxEnd == nil && elapsed == nil {
		return nil
	}
	return &markdown.ActivityTiming{
		StartedAt: minStart,
		EndedAt:   maxEnd,
		ElapsedMs: elapsed,
	}
}

func (a *App) isGroupExpandedLocked(g *activityGroup) bool {
	if g != nil && g.expanded != nil {
		return *g.expanded
	}
	return a.activityMode == activityFull
}

// toolTones returns the active theme's accent, muted, and thinking colors as SGR sequences for activity rows.
func (a *App) toolTones() markdown.Tones {
	return markdown.Tones{
		Tokens:   a.palette.Tokens,
		Accent:   sgrForeground(a.palette.AccentFg),
		Muted:    sgrForeground(a.palette.MutedFg),
		Thinking: sgrForeground(a.palette.ThinkingFg),
		Hover:    sgrBackground(a.palette.HoverBg),
	}
}

// renderActivityGroupLocked draws a group in its current view. The list view
// (inspect, full, or a group opened by its omitted-count line) draws a
// [collapse] header above one row per card; the resting head-tail view draws
// the first and last cards, with a count of the omitted middle between them.
func (a *App) renderActivityGroupLocked(g *activityGroup, cols int, nowMs int64) []string {
	if g == nil || len(g.cards) == 0 {
		return nil
	}
	g.collapseLine, g.moreLine = -1, -1
	g.hasHiddenMiddle = false
	for _, entry := range g.cards {
		entry.headerLine = -1
		entry.lineCount = 0
	}
	if !a.groupListLocked(g) && a.prefs.RestingMode == restingSummary {
		allDeferred := true
		for _, entry := range g.cards {
			if !entry.deferredFlush {
				allDeferred = false
				break
			}
		}
		if allDeferred {
			return nil
		}
		var settled, liveVisible []*toolCardEntry
		for _, entry := range g.cards {
			if (entry.card.Name == "compaction" && (entry.card.Running || entry.card.Status == "cancelled" || entry.card.Status == "error")) ||
				(entry.card.Name == "retry" && (entry.card.Running || entry.card.Status == "failed" || entry.card.Status == "error")) {
				liveVisible = append(liveVisible, entry)
			} else {
				settled = append(settled, entry)
			}
		}
		if len(liveVisible) > 0 {
			var out []string
			if len(settled) > 0 {
				timing := groupActivityTiming(settled, nowMs)
				line := markdown.FormatActivitySummary(groupActivities(settled), cols, &g.geometry, false, false, timing)
				g.moreLine = 0
				out = append(out, lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(line))
			}
			tones := a.toolTones()
			for _, entry := range liveVisible {
				c := entry.card
				c.Expanded = a.cardExpandedLocked(g, entry)
				rendered := a.renderCardRowLocked(entry, c, cols, tones)
				if len(rendered) > 0 {
					entry.headerLine = len(out)
					entry.lineCount = len(rendered)
					out = append(out, rendered...)
				}
			}
			return out
		}
		return a.renderSummaryRowLocked(g, cols, nowMs)
	}
	cards := a.visibleCardsLocked(g)
	if len(cards) == 0 {
		return nil
	}
	tones := a.toolTones()
	if a.groupListLocked(g) {
		var out []string
		// Core only draws the [collapse] count row when the global activity
		// mode is resting and this individual group was opened.
		if a.activityMode == activityHeadTail {
			out = append(out, a.collapseHeaderLine(g, cols, nowMs))
			g.collapseLine = 0
		}
		for _, entry := range cards {
			c := entry.card
			c.Expanded = a.cardExpandedLocked(g, entry)
			rendered := a.renderCardRowLocked(entry, c, cols, tones)
			if len(rendered) > 0 {
				entry.headerLine = len(out)
				entry.lineCount = len(rendered)
				out = append(out, rendered...)
			}
		}
		return out
	}
	return a.renderHeadTailLocked(g, cols, tones)
}

// renderSummaryRowLocked draws the Collapse-Everything resting view: one count
// row for the whole group, whatever its size. The row counts every card the
// [collapse] header counts, so opening the group never changes its counts. Its
// moreLine is set so a click opens the group's list, as the "… N more" line does.
func (a *App) renderSummaryRowLocked(g *activityGroup, cols int, nowMs int64) []string {
	timing := groupActivityTiming(g.cards, nowMs)
	line := markdown.FormatActivitySummary(groupActivities(g.cards), cols, &g.geometry, false, false, timing)
	g.moreLine = 0
	out := []string{lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(line)}
	if a.isStreaming && !a.isCompacting {
		for i := len(g.cards) - 1; i >= 0; i-- {
			c := g.cards[i].card
			if c.Name == "bash" && c.Running && c.StartedAt != nil && *c.StartedAt > 0 {
				if time.Since(time.UnixMilli(*c.StartedAt)) >= backgroundHintDelay {
					hint := truncateToWidth(fmt.Sprintf("  ↳ %s to background", a.kb.label(kbToolsBackground)), cols)
					out = append(out, lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(hint))
				}
				break
			}
		}
	}
	return out
}

// collapseHeaderLine is the [collapse] summary row above an expanded group, for example "10:16:56 PM [collapse] · 3 calls · ...".
func (a *App) collapseHeaderLine(g *activityGroup, cols int, nowMs int64) string {
	timing := groupActivityTiming(g.cards, nowMs)
	line := markdown.FormatActivitySummary(groupActivities(g.cards), cols, &g.geometry, true, false, timing)
	return lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(line)
}

// groupActivities turns a group's cards into the activity list the summary formatter counts.
func groupActivities(cards []*toolCardEntry) []markdown.RoutineActivity {
	activities := make([]markdown.RoutineActivity, len(cards))
	for i, entry := range cards {
		status := entry.card.Status
		if status == "pending" {
			status = "preparing"
		}
		if status == "failed" {
			status = "error"
		}
		if status == "" {
			if entry.card.Running {
				status = "running"
			} else if entry.card.IsError {
				status = "error"
			} else {
				status = "completed"
			}
		}
		activities[i] = markdown.RoutineActivity{
			Kind:   toolKindForSummary(entry.card.Name),
			Count:  1,
			Status: status,
		}
	}
	return activities
}

// renderHeadTailLocked draws the resting view. A group no longer than the head
// plus tail plus one row is drawn in full, since hiding a single row saves nothing.
func (a *App) renderHeadTailLocked(g *activityGroup, cols int, tones markdown.Tones) []string {
	cards := a.visibleCardsLocked(g)
	n := len(cards)
	headEnd, tailStart := activityHeadRows, n-activityTailRows
	if n <= activityHeadRows+activityTailRows+1 {
		headEnd, tailStart = n, n
	}
	g.hasHiddenMiddle = tailStart-headEnd > 0
	var out []string
	drawCard := func(i int) {
		entry := cards[i]
		c := entry.card
		// A card opened by clicking its row shows its detail; otherwise the row is a single header line.
		c.Expanded = entry.expanded != nil && *entry.expanded
		rendered := a.renderCardRowLocked(entry, c, cols, tones)
		if len(rendered) > 0 {
			entry.headerLine = len(out)
			entry.lineCount = len(rendered)
			out = append(out, rendered...)
		}
	}
	for i := 0; i < headEnd; i++ {
		drawCard(i)
	}
	if omitted := tailStart - headEnd; omitted > 0 {
		g.moreLine = len(out)
		line := fmt.Sprintf("  … %d more · %s", omitted, omittedBreakdown(cards[headEnd:tailStart]))
		out = append(out, lipgloss.NewStyle().Foreground(a.palette.MutedFg).Render(ansi.Truncate(line, cols, "…")))
	}
	for i := tailStart; i < n; i++ {
		drawCard(i)
	}
	return out
}

// omittedCategory is one row of Core's omitted-count breakdown. A card matches
// when its name is in names or starts with one of prefixes.
type omittedCategory struct {
	names            []string
	prefixes         []string
	singular, plural string
}

// omittedCategories lists the 19 Core routine-tool categories the omitted-count
// line reports, in Pi's display order (routine-tool-transcript.ts omittedCategories).
var omittedCategories = []omittedCategory{
	{names: []string{"read"}, singular: "read", plural: "reads"},
	{names: []string{"write"}, singular: "write", plural: "writes"},
	{names: []string{"edit"}, singular: "edit", plural: "edits"},
	{names: []string{"shell", "bash", "powershell"}, singular: "command", plural: "commands"},
	{names: []string{"code", "codemode"}, singular: "script", plural: "scripts"},
	{names: []string{"todo"}, singular: "todo update", plural: "todo updates"},
	{names: []string{"background", "background_task", "bg_wait"}, singular: "task control", plural: "task controls"},
	{names: []string{"memory"}, prefixes: []string{"memory_"}, singular: "memory operation", plural: "memory operations"},
	{names: []string{"agent", "subagent"}, singular: "agent call", plural: "agent calls"},
	{names: []string{"thinking"}, singular: "thought", plural: "thoughts"},
	{names: []string{"taskResult", "task"}, singular: "result update", plural: "result updates"},
	{names: []string{"backgroundWake"}, singular: "wake-up", plural: "wake-ups"},
	{names: []string{"watch"}, singular: "watch update", plural: "watch updates"},
	{names: []string{"observation"}, singular: "observation", plural: "observations"},
	{names: []string{"receipt"}, singular: "receipt", plural: "receipts"},
	{names: []string{"event"}, singular: "event", plural: "events"},
	{names: []string{"compaction"}, singular: "compaction", plural: "compactions"},
	{names: []string{"skill"}, singular: "skill", plural: "skills"},
	{names: []string{"source"}, singular: "source", plural: "sources"},
}

// matches reports whether a card name belongs to the category.
func (c omittedCategory) matches(name string) bool {
	for _, n := range c.names {
		if name == n {
			return true
		}
	}
	for _, p := range c.prefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// omittedBreakdown counts the omitted cards by category, such as "2 reads · 1 command · 1 other item".
// Categories appear in Core's order and empty ones are left out; names in no
// category are counted last as other items.
func omittedBreakdown(cards []*toolCardEntry) string {
	counts := make([]int, len(omittedCategories))
	other := 0
	for _, entry := range cards {
		idx := -1
		for i, cat := range omittedCategories {
			if cat.matches(entry.card.Name) {
				idx = i
				break
			}
		}
		if idx < 0 {
			other++
		} else {
			counts[idx]++
		}
	}
	var parts []string
	for i, cat := range omittedCategories {
		count := counts[i]
		if count == 0 {
			continue
		}
		label := cat.plural
		if count == 1 {
			label = cat.singular
		}
		parts = append(parts, fmt.Sprintf("%d %s", count, label))
	}
	if other > 0 {
		label := "items"
		if other == 1 {
			label = "item"
		}
		parts = append(parts, fmt.Sprintf("%d other %s", other, label))
	}
	return strings.Join(parts, " · ")
}

// sgrBackground converts a theme color to the 24-bit SGR background sequence.
func sgrBackground(c color.Color) string {
	if c == nil {
		return ""
	}
	r, g, b, _ := c.RGBA()
	return markdown.SGRBackground(uint8(r>>8), uint8(g>>8), uint8(b>>8))
}

// sgrForeground converts a theme color to the 24-bit SGR foreground sequence the markdown package draws with.
func sgrForeground(c color.Color) string {
	if c == nil {
		return ""
	}
	r, g, b, _ := c.RGBA()
	return markdown.SGRForeground(uint8(r>>8), uint8(g>>8), uint8(b>>8))
}

func (a *App) appendToolCardLocked(card markdown.ToolCard) int {
	return a.appendToolCardEntryLocked(&toolCardEntry{card: card})
}

// appendToolCardEntryLocked appends entry and draws it. Set entry's fields
// before the call: the group is drawn during the call.
func (a *App) appendToolCardEntryLocked(entry *toolCardEntry) int {
	cols := maxInt(1, a.cols)
	nowMs := time.Now().UnixMilli()
	card := entry.card
	idx := len(a.toolCards)
	a.toolCards = append(a.toolCards, entry)
	if card.ID != "" {
		a.toolCardIdx[card.ID] = idx
	}

	var g *activityGroup
	if n := len(a.activityGroups); n > 0 {
		last := a.activityGroups[n-1]
		if last.startLine+last.lineCount == a.vp.LineCount() {
			g = last
		}
	}
	if g == nil {
		g = &activityGroup{startLine: a.vp.LineCount()}
		a.activityGroups = append(a.activityGroups, g)
		entry.group = g
		g.cards = append(g.cards, entry)
		lines := a.renderActivityGroupLocked(g, cols, nowMs)
		if len(lines) == 0 {
			g.lineCount = 0
			return idx
		}
		if a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked() {
			a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: []string{""}})
			g.startLine = a.vp.LineCount()
		}
		g.lineCount = len(lines)
		a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: lines})
		return idx
	}

	entry.group = g
	g.cards = append(g.cards, entry)
	lines := a.renderActivityGroupLocked(g, cols, nowMs)
	if g.lineCount == 0 && len(lines) > 0 && a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked() {
		a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: []string{""}})
		g.startLine = a.vp.LineCount()
	}
	a.vp.ApplyMutation(viewport.MutationUpdateTail{
		ReplaceFrom: g.startLine,
		Lines:       lines,
	})
	g.lineCount = len(lines)
	return idx
}

func (a *App) updateToolCardLocked(idx int) {
	if idx < 0 || idx >= len(a.toolCards) {
		return
	}
	a.updateActivityGroupLocked(a.toolCards[idx].group)
}

func (a *App) updateActivityGroupLocked(g *activityGroup) {
	if g == nil {
		return
	}
	cols := maxInt(1, a.cols)
	nowMs := time.Now().UnixMilli()
	newLines := a.renderActivityGroupLocked(g, cols, nowMs)
	if g.startLine+g.lineCount == a.vp.LineCount() {
		if g.lineCount == 0 && len(newLines) > 0 && a.vp.LineCount() > a.welcomeLines && a.lastViewportLineNonEmptyLocked() {
			a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: []string{""}})
			g.startLine = a.vp.LineCount()
		}
		a.vp.ApplyMutation(viewport.MutationUpdateTail{
			ReplaceFrom: g.startLine,
			Lines:       newLines,
		})
		g.lineCount = len(newLines)
		return
	}

	all := a.vp.Lines()
	if g.startLine < 0 || g.startLine+g.lineCount > len(all) {
		return
	}
	oldTop := a.vp.ScrollTop
	wasFollow := a.vp.FollowEnd
	oldEnd := g.startLine + g.lineCount
	delta := len(newLines) - g.lineCount

	updated := make([]string, 0, len(all)-g.lineCount+len(newLines))
	updated = append(updated, all[:g.startLine]...)
	updated = append(updated, newLines...)
	updated = append(updated, all[oldEnd:]...)
	g.lineCount = len(newLines)

	found := false
	for _, og := range a.activityGroups {
		if found {
			og.startLine += delta
		}
		if og == g {
			found = true
		}
	}
	for _, e := range a.semanticEntries {
		if e.startLine >= oldEnd {
			e.startLine += delta
		}
	}
	for _, u := range a.userMessages {
		if u.startLine >= oldEnd {
			u.startLine += delta
		}
	}
	for _, tb := range a.textBlocks {
		if tb.startLine >= oldEnd {
			tb.startLine += delta
		}
	}
	if delta != 0 {
		if a.hoverActive {
			if a.hoverLine >= oldEnd {
				a.hoverLine += delta
			} else if a.hoverLine >= g.startLine {
				a.clearHoverLocked()
			}
			if a.hoverSpanEnd > a.hoverSpanStart {
				if a.hoverSpanStart >= oldEnd {
					a.hoverSpanStart += delta
					a.hoverSpanEnd += delta
				} else if a.hoverSpanEnd > g.startLine {
					a.clearHoverLocked()
				}
			}
		}
		if a.hasSelection && !a.selScreenMode {
			selA, selB := normalizeSelection(a.selStart, a.selEnd)
			if selB.Line >= g.startLine && selA.Line < oldEnd {
				a.hasSelection = false
				a.selecting = false
			} else {
				if a.selStart.Line >= oldEnd {
					a.selStart.Line += delta
				}
				if a.selEnd.Line >= oldEnd {
					a.selEnd.Line += delta
				}
			}
		}
	}
	a.vp.ApplyMutation(viewport.MutationSetLines{Lines: updated})
	if a.search.active {
		a.refreshTranscriptSearchLocked(false)
	}
	if !wasFollow {
		newTop := oldTop
		if oldTop >= oldEnd {
			newTop += delta
		} else if oldTop >= g.startLine {
			rel := oldTop - g.startLine
			if rel >= g.lineCount {
				rel = maxInt(0, g.lineCount-1)
			}
			newTop = g.startLine + rel
		}
		a.vp.ScrollTo(newTop, a.computeViewportHeightLocked(), true)
	}
}

// appendCustomMessageOnceLocked draws a custom message unless it was already drawn. Pi can
// deliver one custom message as both message_end and entry_appended, keyed by type and timestamp.
func (a *App) appendCustomMessageOnceLocked(msg rpc.TranscriptMessage) {
	if msg.Timestamp > 0 {
		key := fmt.Sprintf("%s|%d", msg.CustomType, msg.Timestamp)
		if a.customMessageSeen[key] {
			return
		}
		if a.customMessageSeen == nil {
			a.customMessageSeen = make(map[string]bool)
		}
		a.customMessageSeen[key] = true
	}
	a.appendCustomMessageLocked(msg)
}

// customMessageFromEntry decodes a custom_message session entry into the transcript shape.
// Entry timestamps are ISO strings; the transcript shape wants Unix milliseconds.
func customMessageFromEntry(raw json.RawMessage) (rpc.TranscriptMessage, bool) {
	var payload struct {
		Entry struct {
			Timestamp  string          `json:"timestamp"`
			CustomType string          `json:"customType"`
			Content    json.RawMessage `json:"content"`
			Display    *bool           `json:"display"`
			Details    json.RawMessage `json:"details"`
		} `json:"entry"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return rpc.TranscriptMessage{}, false
	}
	ts, err := time.Parse(time.RFC3339Nano, payload.Entry.Timestamp)
	if err != nil {
		return rpc.TranscriptMessage{}, false
	}
	msgJSON, err := json.Marshal(map[string]any{
		"role":       "custom",
		"customType": payload.Entry.CustomType,
		"content":    payload.Entry.Content,
		"display":    payload.Entry.Display,
		"details":    payload.Entry.Details,
		"timestamp":  ts.UnixMilli(),
	})
	if err != nil {
		return rpc.TranscriptMessage{}, false
	}
	var msg rpc.TranscriptMessage
	if json.Unmarshal(msgJSON, &msg) != nil {
		return rpc.TranscriptMessage{}, false
	}
	return msg, true
}

// appendCustomMessageLocked ingests a semantic custom message as a one-line
// collapsed summary. Messages with display:false or without details.semantic are skipped.
func (a *App) appendCustomMessageLocked(msg rpc.TranscriptMessage) {
	if msg.Semantic == nil || !msg.ShowsDisplay() {
		return
	}
	e := &semanticEntry{item: msg.Semantic}
	lines := a.renderSemanticEntryLocked(e, maxInt(1, a.cols))
	var out []string
	if a.needsLeadingBlankLineLocked() {
		out = append(out, "")
	}
	e.startLine = a.vp.LineCount() + len(out)
	e.lineCount = len(lines)
	out = append(out, lines...)
	a.semanticEntries = append(a.semanticEntries, e)
	a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: out})
}

// highlightLineHover paints a full-width hover background behind a row while
// keeping its existing styling; the line is padded to width so layout is unchanged.
func highlightLineHover(line string, width int, p ThemePalette) string {
	bg := lipgloss.NewStyle().Background(p.HoverBg).Render("\x00")
	prefix, _, _ := strings.Cut(bg, "\x00")
	if prefix == "" {
		return line
	}
	body := strings.ReplaceAll(line, "\x1b[0m", "\x1b[0m"+prefix)
	body = strings.ReplaceAll(body, "\x1b[m", "\x1b[m"+prefix)
	pad := maxInt(0, width-ansi.StringWidth(ansi.Strip(line)))
	return prefix + body + strings.Repeat(" ", pad) + "\x1b[0m"
}

func (a *App) semanticEntryExpandedLocked(e *semanticEntry) bool {
	if e.expanded != nil {
		return *e.expanded
	}
	return a.activityMode == activityFull
}

func (a *App) renderSemanticEntryLocked(e *semanticEntry, cols int) []string {
	surf := semantic.RenderTranscriptItem(e.item, a.semanticEntryExpandedLocked(e), semantic.Options{
		Width:  cols,
		IsDark: a.palette.IsDark,
		Tokens: a.palette.Tokens,
	})
	return surf.Lines
}

// transcriptBlocksLocked returns activity groups and semantic entries in line order.
func (a *App) transcriptBlocksLocked() []transcriptBlock {
	var blocks []transcriptBlock
	for _, g := range a.activityGroups {
		g := g
		blocks = append(blocks, transcriptBlock{
			start: &g.startLine,
			count: &g.lineCount,
			reset: func() {
				g.expanded = nil
				g.inspect = false
				g.collapsed = false
				for _, entry := range g.cards {
					entry.expanded = nil
				}
			},
			render: func(cols int, nowMs int64) []string {
				return a.renderActivityGroupLocked(g, cols, nowMs)
			},
		})
	}
	for _, e := range a.semanticEntries {
		e := e
		blocks = append(blocks, transcriptBlock{
			start:  &e.startLine,
			count:  &e.lineCount,
			reset:  func() { e.expanded = nil },
			render: func(cols int, _ int64) []string { return a.renderSemanticEntryLocked(e, cols) },
		})
	}
	for _, u := range a.userMessages {
		u := u
		blocks = append(blocks, transcriptBlock{
			start: &u.startLine,
			count: &u.lineCount,
			reset: func() {},
			render: func(cols int, _ int64) []string {
				return a.renderUserMessageLocked(u.text, cols, a.userMessagesExpandedLocked())
			},
		})
	}
	for _, tb := range a.textBlocks {
		tb := tb
		blocks = append(blocks, transcriptBlock{
			start:  &tb.startLine,
			count:  &tb.lineCount,
			reset:  func() {},
			render: func(cols int, _ int64) []string { return tb.draw(tb, cols) },
		})
	}
	sort.SliceStable(blocks, func(i, j int) bool { return *blocks[i].start < *blocks[j].start })
	return blocks
}

func (a *App) toggleAllActivityLocked(next activityPresentation) {
	a.activityMode = next
	a.bashOutputExpanded = next == activityFull
	a.flushDeferredThinkingLocked()
	for _, e := range a.bashEntries {
		e.expanded = nil
	}
	a.rerenderTranscriptLocked(true)
}

// rebuildSegment records where one tracked block sat before and after a re-render.
type rebuildSegment struct {
	oldStart, oldCount int
	newStart, newCount int
}

// transcriptRebuild maps document lines from before a re-render to after it.
type transcriptRebuild struct {
	segments []rebuildSegment
	oldLines []string
	newLines []string
}

// rowTextOf is a row's text without styling or trailing spaces.
func rowTextOf(s string) string {
	return strings.TrimRight(ansi.Strip(s), " ")
}

// lineAfter maps an old document line to its new position. inBlock reports
// whether the line sat inside a tracked block. rowChanged reports whether that
// block's row text changed, so a selection on it no longer names the same text.
// Lines inside a block keep their row offset, limited to the block's last row.
func (r transcriptRebuild) lineAfter(old int) (line int, inBlock, rowChanged bool) {
	delta := 0
	for _, s := range r.segments {
		if old < s.oldStart {
			break
		}
		if old < s.oldStart+s.oldCount {
			rel := minInt(old-s.oldStart, maxInt(0, s.newCount-1))
			line = s.newStart + rel
			rowChanged = s.newCount == 0 ||
				(old < len(r.oldLines) && line < len(r.newLines) &&
					rowTextOf(r.oldLines[old]) != rowTextOf(r.newLines[line]))
			return line, true, rowChanged
		}
		delta += s.newCount - s.oldCount
	}
	return old + delta, false, false
}

// rebuildTranscriptLocked re-renders every tracked block at the current width
// and palette and keeps all other lines. Only the Ctrl+O toggle passes
// reset=true, which also clears expansion state. It returns the new lines,
// which the caller applies, then calls settleRebuildLocked.
func (a *App) rebuildTranscriptLocked(reset bool) ([]string, transcriptRebuild) {
	all := a.vp.Lines()
	cols := maxInt(1, a.cols)
	nowMs := time.Now().UnixMilli()
	updated := make([]string, 0, len(all))
	cursor := 0
	var segs []rebuildSegment
	for _, b := range a.transcriptBlocksLocked() {
		if reset {
			b.reset()
		}
		start, count := *b.start, *b.count
		if start < cursor || start+count > len(all) {
			continue
		}
		updated = append(updated, all[cursor:start]...)
		newStart := len(updated)
		newLines := b.render(cols, nowMs)
		updated = append(updated, newLines...)
		segs = append(segs, rebuildSegment{oldStart: start, oldCount: count, newStart: newStart, newCount: len(newLines)})
		*b.start = newStart
		*b.count = len(newLines)
		cursor = start + count
	}
	updated = append(updated, all[cursor:]...)
	return updated, transcriptRebuild{segments: segs, oldLines: all, newLines: updated}
}

// rerenderTranscriptLocked re-renders all tracked blocks in place. A theme
// change, a width change, or the Ctrl+O toggle calls it; a height-only resize
// does not. Caller must hold a.mu.
func (a *App) rerenderTranscriptLocked(reset bool) {
	if a.vp == nil || len(a.transcriptBlocksLocked()) == 0 {
		return
	}
	oldTop, wasFollow := a.vp.ScrollTop, a.vp.FollowEnd
	lines, r := a.rebuildTranscriptLocked(reset)
	a.vp.ApplyMutation(viewport.MutationSetLines{Lines: lines})
	a.settleRebuildLocked(r, oldTop, wasFollow)
}

// settleRebuildLocked moves the scroll anchor, streaming start, and selection
// onto the re-rendered lines, and clears the hover highlight. Call it after the
// new lines are applied to the viewport.
func (a *App) settleRebuildLocked(r transcriptRebuild, oldTop int, wasFollow bool) {
	if !wasFollow {
		newTop, _, _ := r.lineAfter(oldTop)
		a.vp.ScrollTo(newTop, a.computeViewportHeightLocked(), true)
	}
	if a.hasSelection && !a.selScreenMode {
		s, sIn, sChanged := r.lineAfter(a.selStart.Line)
		e, eIn, eChanged := r.lineAfter(a.selEnd.Line)
		if (sIn && sChanged) || (eIn && eChanged) {
			a.hasSelection = false
			a.selecting = false
		} else {
			a.selStart.Line = s
			a.selEnd.Line = e
		}
	}
	a.hoverActive = false
	if a.search.active {
		a.refreshTranscriptSearchLocked(false)
	}
}

// groupListLocked reports whether a group draws its list view (a [collapse]
// header and one row per card) rather than the resting head-tail view.
// Clicking the [collapse] header overrides the mode until the next mode change.
func (a *App) groupListLocked(g *activityGroup) bool {
	if g.collapsed {
		return false
	}
	return a.activityMode == activityInspect || a.isGroupExpandedLocked(g) || g.inspect
}

func (a *App) cardExpandedLocked(g *activityGroup, entry *toolCardEntry) bool {
	if entry.expanded != nil {
		return *entry.expanded
	}
	return a.isGroupExpandedLocked(g)
}

func (a *App) cardRenderedExpandedLocked(g *activityGroup, entry *toolCardEntry) bool {
	if a.groupListLocked(g) {
		return a.cardExpandedLocked(g, entry)
	}
	return entry.expanded != nil && *entry.expanded
}

func (a *App) cardHitsRelLineLocked(g *activityGroup, entry *toolCardEntry, rel int) bool {
	if entry.headerLine < 0 || entry.lineCount <= 0 {
		return false
	}
	if a.cardRenderedExpandedLocked(g, entry) {
		return rel >= entry.headerLine && rel < entry.headerLine+entry.lineCount
	}
	return rel == entry.headerLine
}

func (a *App) clearHoverLocked() {
	a.hoverActive = false
	a.hoverSpanStart = 0
	a.hoverSpanEnd = 0
}

// hoverSpanLocked returns the document-line half-open span [start, end) that
// should highlight when docLine is hovered, or ok=false if docLine is not interactive.
func (a *App) hoverSpanLocked(docLine int) (int, int, bool) {
	for _, g := range a.activityGroups {
		if docLine < g.startLine || docLine >= g.startLine+g.lineCount {
			continue
		}
		if !a.groupListLocked(g) && a.prefs.RestingMode == restingHeadTail && g.hasHiddenMiddle {
			return g.startLine, g.startLine + g.lineCount, true
		}
		rel := docLine - g.startLine
		if rel == g.collapseLine || rel == g.moreLine {
			return docLine, docLine + 1, true
		}
		for _, entry := range g.cards {
			if !a.cardHitsRelLineLocked(g, entry, rel) {
				continue
			}
			start := g.startLine + entry.headerLine
			if a.cardRenderedExpandedLocked(g, entry) {
				return start, start + entry.lineCount, true
			}
			return start, start + 1, true
		}
		return 0, 0, false
	}
	for _, e := range a.semanticEntries {
		if docLine >= e.startLine && docLine < e.startLine+e.lineCount {
			return e.startLine, e.startLine + e.lineCount, true
		}
	}
	for _, e := range a.bashEntries {
		if e.tb == nil || docLine < e.tb.startLine || docLine >= e.tb.startLine+e.tb.lineCount {
			continue
		}
		if !a.bashEntryExpandedLocked(e) && a.bashEntryHasHiddenLinesLocked(e) {
			return e.tb.startLine, e.tb.startLine + e.tb.lineCount, true
		}
		return 0, 0, false
	}
	return 0, 0, false
}

// updateHoverLocked tracks the hovered viewport document line/span for motion
// events without a button held. It never changes layout or scroll.
func (a *App) updateHoverLocked(m tea.Mouse) {
	a.clearHoverLocked()
	if a.mouseDisabled || a.picker != nil || len(a.overlays) > 0 || len(a.dialogs) > 0 || a.infoPanel != nil || a.activeSemanticOverlayLocked() != nil {
		return
	}
	if a.scrollToEndPill.hit(m.X, m.Y) {
		return
	}
	topY := a.viewportTopYLocked()
	vh := a.computeViewportHeightLocked()
	if a.vp.LineCount() == 0 || m.Y < topY || m.Y >= topY+vh {
		return
	}
	if a.scrollbarVisibleLocked(vh) && m.X == a.cols-1 {
		return
	}
	docLine := a.vp.ScrollTop + (m.Y - topY)
	if start, end, ok := a.hoverSpanLocked(docLine); ok {
		a.hoverActive = true
		a.hoverLine = docLine
		a.hoverSpanStart = start
		a.hoverSpanEnd = end
	}
}

// activateRowLocked handles a click-without-drag on a viewport document line.
// In head-tail resting mode with an omitted middle, clicking any row opens the
// group's list view with all card details closed; without an omitted middle,
// clicking a card enters list view with [collapse] and opens only that card.
// The [collapse] header returns its group to the resting view and clears
// per-card expansion overrides; the summary/omitted-count line opens its
// group's list view; clicking a card header or any line of an expanded card in
// list view toggles its detail; semantic entries toggle per-entry detail;
// collapsed bash blocks expand to full output. It reports whether the line was
// handled.
func (a *App) activateRowLocked(docLine int) bool {
	for _, g := range a.activityGroups {
		if docLine < g.startLine || docLine >= g.startLine+g.lineCount {
			continue
		}
		rel := docLine - g.startLine
		if !a.groupListLocked(g) && a.prefs.RestingMode == restingHeadTail {
			if g.hasHiddenMiddle {
				g.collapsed = false
				g.inspect = true
				for _, entry := range g.cards {
					entry.expanded = nil
				}
				a.clearHoverLocked()
				a.updateActivityGroupLocked(g)
				return true
			}
			for _, entry := range g.cards {
				if a.cardHitsRelLineLocked(g, entry, rel) {
					g.collapsed = false
					g.inspect = true
					for _, c := range g.cards {
						c.expanded = nil
					}
					expanded := true
					entry.expanded = &expanded
					a.clearHoverLocked()
					a.updateActivityGroupLocked(g)
					return true
				}
			}
			return false
		}
		if rel == g.collapseLine {
			g.collapsed = true
			g.inspect = false
			for _, entry := range g.cards {
				entry.expanded = nil
			}
			a.clearHoverLocked()
			a.updateActivityGroupLocked(g)
			return true
		}
		if rel == g.moreLine {
			g.collapsed = false
			g.inspect = true
			a.clearHoverLocked()
			a.updateActivityGroupLocked(g)
			return true
		}
		for _, entry := range g.cards {
			if a.cardHitsRelLineLocked(g, entry, rel) {
				next := !a.cardRenderedExpandedLocked(g, entry)
				entry.expanded = &next
				a.clearHoverLocked()
				a.updateActivityGroupLocked(g)
				return true
			}
		}
		return false
	}
	for _, e := range a.semanticEntries {
		if docLine >= e.startLine && docLine < e.startLine+e.lineCount {
			if e.item == nil || e.item.Detail == nil {
				return false
			}
			next := !a.semanticEntryExpandedLocked(e)
			e.expanded = &next
			a.clearHoverLocked()
			a.rerenderTranscriptLocked(false)
			return true
		}
	}
	for _, e := range a.bashEntries {
		if e.tb == nil || docLine < e.tb.startLine || docLine >= e.tb.startLine+e.tb.lineCount {
			continue
		}
		if !a.bashEntryExpandedLocked(e) && a.bashEntryHasHiddenLinesLocked(e) {
			expanded := true
			e.expanded = &expanded
			a.clearHoverLocked()
			a.refreshTextBlockLocked(e.tb)
			return true
		}
		return false
	}
	return false
}

func (a *App) hasRunningActivityLocked() bool {
	for i := len(a.toolCards) - 1; i >= 0; i-- {
		c := a.toolCards[i].card
		if c.Running || c.Status == "pending" {
			return true
		}
	}
	return false
}

func (a *App) maybeStartActivityTickLocked() tea.Cmd {
	if a.activityTickOn || !(a.hasRunningActivityLocked() || a.waitingModelSince > 0 || a.hasLiveStatusIndicatorLocked() || a.showWorkingRowLocked() || a.bashActive != nil) {
		return nil
	}
	a.activityTickOn = true
	return tea.Tick(250*time.Millisecond, func(time.Time) tea.Msg { return activityTickMsg{} })
}

func (a *App) refreshRunningActivityLocked(nowMs int64) {
	seen := make(map[*activityGroup]bool)
	for _, entry := range a.toolCards {
		if !entry.card.Running && entry.card.Status != "pending" {
			continue
		}
		if entry.card.StartedAt != nil {
			d := nowMs - *entry.card.StartedAt
			if d < 0 {
				d = 0
			}
			entry.card.ElapsedMs = &d
		}
		if entry.group != nil && !seen[entry.group] {
			seen[entry.group] = true
			a.updateActivityGroupLocked(entry.group)
		}
	}
}

func summarizeToolArgs(args map[string]any) string {
	for _, key := range []string{"path", "file_path", "command", "pattern", "query"} {
		if v, ok := args[key]; ok {
			if s, ok := v.(string); ok && s != "" {
				return s
			}
		}
	}
	return ""
}

// toolCardDescription is the description column of a tool's activity row,
// using Pi's per-tool labels: shell commands as "$ <command>", and file tools
// as "read|write|edit <path>", with read adding a line range such as ":1-60".
func toolCardDescription(name string, args map[string]any) string {
	switch name {
	case "bash", "powershell":
		if cmd := stringArg(args, "command"); cmd != "" {
			return "$ " + cmd
		}
		return "$"
	case "read":
		return strings.TrimSpace("read " + stringArg(args, "path", "file_path") + readLineRange(args))
	case "write", "edit":
		return strings.TrimSpace(name + " " + stringArg(args, "path", "file_path"))
	}
	return summarizeToolArgs(args)
}

// stringArg returns the first non-empty string value among keys.
func stringArg(args map[string]any, keys ...string) string {
	for _, key := range keys {
		if s, ok := args[key].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

// readLineRange formats the offset and limit of a read call the way Pi's
// formatReadLineRange does: ":start" alone, or ":start-end" with a limit.
func readLineRange(args map[string]any) string {
	offset, hasOffset := intArg(args, "offset")
	limit, hasLimit := intArg(args, "limit")
	if !hasOffset && !hasLimit {
		return ""
	}
	start := 1
	if hasOffset {
		start = offset
	}
	if !hasLimit {
		return fmt.Sprintf(":%d", start)
	}
	end := start + limit - 1
	if end == 0 {
		return fmt.Sprintf(":%d", start)
	}
	return fmt.Sprintf(":%d-%d", start, end)
}

// intArg reads a JSON number argument, which decodes as float64.
func intArg(args map[string]any, key string) (int, bool) {
	switch v := args[key].(type) {
	case float64:
		return int(v), true
	case int:
		return v, true
	}
	return 0, false
}

type toolResultShape struct {
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	Details struct {
		Diff string `json:"diff"`
	} `json:"details"`
}

func extractToolOutput(res toolResultShape) string {
	if res.Details.Diff != "" {
		return res.Details.Diff
	}
	var parts []string
	for _, c := range res.Content {
		if c.Type == "text" && c.Text != "" {
			parts = append(parts, c.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func (a *App) logDebug(event string, fields map[string]any) {
	a.debugMu.Lock()
	out := a.debugOut
	a.debugMu.Unlock()
	if out == nil {
		return
	}
	rec := make(map[string]any, len(fields)+3)
	for k, v := range fields {
		rec[k] = v
	}
	rec["ts"] = time.Now().UnixMilli()
	rec["pid"] = os.Getpid()
	rec["event"] = event
	line, err := json.Marshal(rec)
	if err != nil {
		return
	}
	a.debugMu.Lock()
	if a.debugOut != nil {
		_ = a.debugOut.WriteLine(append(line, '\n'))
	}
	a.debugMu.Unlock()
}

// finishNewSession runs on the outbound queue after new_session. A new session
// that started resets the transcript to the header; a cancelled one changes
// nothing; a failure is shown and the transcript stays.
func (a *App) finishNewSession(ctx context.Context, client *rpc.Client, resp rpc.Response, err error) {
	if err == nil && !resp.Success {
		err = errors.New("new session failed: " + resp.Error)
	}
	if err != nil {
		a.sendAppMsg(sessionHydratedMsg{err: err})
		return
	}
	if newSessionCancelled(resp) {
		return
	}
	a.invalidateCompactionQueueForSessionChange()
	st, _ := client.GetState(ctx)
	msgs, err := client.GetTranscriptMessages(ctx)
	if err != nil {
		a.sendAppMsg(sessionHydratedMsg{err: err})
		return
	}
	a.sendAppMsg(sessionHydratedMsg{state: st, messages: msgs, notice: "New session started", reset: true})
}

// newSessionCancelled reports whether Pi refused the new_session switch.
func newSessionCancelled(resp rpc.Response) bool {
	if len(resp.Data) == 0 {
		return false
	}
	var data struct {
		Cancelled bool `json:"cancelled"`
	}
	if err := json.Unmarshal(resp.Data, &data); err != nil {
		return false
	}
	return data.Cancelled
}

// sendAppMsg delivers a message to the Bubble Tea program from a background
// goroutine. It is a no-op before the program runs.
func (a *App) sendAppMsg(msg tea.Msg) {
	a.mu.Lock()
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(msg)
	}
}

func (a *App) hydrateSessionCmd(notice string) tea.Cmd {
	a.mu.Lock()
	ctx := a.callCtxLocked()
	client := a.cfg.Client
	a.mu.Unlock()
	return func() tea.Msg {
		if client == nil {
			return sessionHydratedMsg{}
		}
		st, stErr := client.GetState(ctx)
		if stErr != nil {
			a.logDebug("startup_get_state_error", map[string]any{"error": stErr.Error()})
		}
		msgs, msgErr := client.GetTranscriptMessages(ctx)
		if msgErr != nil {
			a.logDebug("startup_get_messages_error", map[string]any{"error": msgErr.Error()})
			// Fall back to active post-compaction messages so a failed full-branch
			// fetch never leaves the resumed screen completely blank.
			fallbackMsgs, fbErr := client.GetMessages(ctx)
			if fbErr != nil {
				a.logDebug("startup_get_messages_fallback_error", map[string]any{"error": fbErr.Error()})
				return sessionHydratedMsg{state: st, notice: notice}
			}
			msgs = fallbackMsgs
		}
		a.logDebug("startup_hydrated", map[string]any{"messages": len(msgs), "sessionId": st.SessionID})
		return sessionHydratedMsg{state: st, messages: msgs, notice: notice}
	}
}

func renderTopEditorBorder(cols int, borderFg, accentFg color.Color, embedded string) string {
	borderStyle := lipgloss.NewStyle().Foreground(borderFg)
	if embedded == "" || cols < 16 {
		return borderStyle.Render(strings.Repeat("═", maxInt(1, cols)))
	}
	const leftRule = 2
	text := embedded
	labelWidth := lipgloss.Width(" " + text + " ")
	rightRule := cols - leftRule - labelWidth
	if rightRule < 1 {
		text = truncateToWidth(embedded, maxInt(1, cols-leftRule-3))
		rightRule = maxInt(0, cols-leftRule-lipgloss.Width(" "+text+" "))
	}
	hintStyle := lipgloss.NewStyle().Foreground(accentFg).Bold(true)
	return borderStyle.Render(strings.Repeat("═", leftRule)+" ") +
		hintStyle.Render(text) +
		borderStyle.Render(" "+strings.Repeat("═", rightRule))
}

func renderBottomEditorBorder(cols int, borderFg, accentFg color.Color) string {
	borderStyle := lipgloss.NewStyle().Foreground(borderFg)
	const badge = " native "
	const edgeRule = 2
	if cols < edgeRule*2+len(badge)*2+2 {
		if cols < edgeRule*2+len(badge) {
			return borderStyle.Render(strings.Repeat("═", maxInt(1, cols)))
		}
		leftRule := cols - len(badge) - edgeRule
		badgeStyle := lipgloss.NewStyle().Foreground(accentFg).Bold(true)
		return borderStyle.Render(strings.Repeat("═", leftRule)) +
			badgeStyle.Render(badge) +
			borderStyle.Render(strings.Repeat("═", edgeRule))
	}
	midRule := cols - edgeRule*2 - len(badge)*2
	badgeStyle := lipgloss.NewStyle().Foreground(accentFg).Bold(true)
	return borderStyle.Render(strings.Repeat("═", edgeRule)) +
		badgeStyle.Render(badge) +
		borderStyle.Render(strings.Repeat("═", midRule)) +
		badgeStyle.Render(badge) +
		borderStyle.Render(strings.Repeat("═", edgeRule))
}

func (a *App) handleSessionHydrated(m sessionHydratedMsg) tea.Cmd {
	a.mu.Lock()
	defer a.mu.Unlock()
	// A session load (startup, resume, new, fork, clone) changes every footer figure.
	a.refreshFooterStatsLocked()
	if m.err != nil {
		cmd := a.setTransientNotifyLocked("Error: "+m.err.Error(), 6*time.Second)
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		return cmd
	}
	// A flush copied from the compaction queue must never outlive the session
	// that originated it. Cancel any pending call and invalidate its generation
	// before publishing the replacement session state.
	prevStreaming := a.isStreaming
	a.invalidateCompactionQueueForSessionChangeLocked()
	a.sessionState = m.state
	if m.state.Version != "" {
		a.piVersion = m.state.Version
	}
	if len(m.state.LoadedExtensions) > 0 {
		a.loadedExtensions = append([]string(nil), m.state.LoadedExtensions...)
	}
	var notifyCmd tea.Cmd
	if m.notice != "" {
		notifyCmd = a.setTransientNotifyLocked(m.notice, 4*time.Second)
	}
	switch {
	case m.reset:
		// A reset (/new, /resume) rebuilds the transcript, even when it is empty.
		a.startupHydrated = true
		a.resumedMarkerShown = false
		a.resumedMarkerSessionID = ""
		a.hasSelection = false
		a.hoverActive = false
		a.search = transcriptSearch{}
		a.activeThinkingIdx = -1
		a.hydrateMessagesLocked(m.messages)
		a.isStreaming = m.state.IsStreaming
		if len(m.messages) > 0 && strings.HasPrefix(m.notice, "Resumed:") {
			a.appendLifecycleMarkerLocked(formatLifecycleMarker("resumed", time.Now()), "resumed")
		}
	case len(m.messages) > 0 && !a.startupHydrated:
		// Startup hydration (e.g. `pi-dev -c` or `--session`) must hydrate even
		// if extension startup warnings already appended lines below welcomeLines.
		// Preserve any pre-hydration lines (such as yolo/MCP warnings) after the
		// resumed transcript so nothing is lost.
		a.startupHydrated = true
		var preLines []string
		if a.vp.LineCount() > a.welcomeLines {
			all := a.vp.Lines()
			if a.welcomeLines < len(all) {
				preLines = append(preLines, all[a.welcomeLines:]...)
			}
		}
		earlyResumeMarker, remainingPreLines := extractPreHydrationResumeMarker(preLines)
		a.resumedMarkerShown = false
		a.resumedMarkerSessionID = ""
		a.hydrateMessagesLocked(m.messages)
		a.isStreaming = prevStreaming || m.state.IsStreaming
		markerLine := earlyResumeMarker
		if markerLine == "" {
			markerLine = formatLifecycleMarker("resumed", time.Now())
		}
		a.appendLifecycleMarkerLocked(markerLine, "resumed")
		if len(remainingPreLines) > 0 {
			if a.needsLeadingBlankLineLocked() && strings.TrimSpace(ansi.Strip(remainingPreLines[0])) != "" {
				remainingPreLines = append([]string{""}, remainingPreLines...)
			}
			a.vp.ApplyMutation(viewport.MutationAppendLines{Lines: remainingPreLines})
		}
	default:
		a.startupHydrated = true
		a.isStreaming = prevStreaming || m.state.IsStreaming
		// Startup hydration never wipes lines already below the header, such as
		// an initial prompt; it only redraws the header with the new session state.
		a.redrawWelcomeHeaderLocked()
	}
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	if !a.commandsFetched && a.cfg.Client != nil {
		if notifyCmd != nil {
			return tea.Batch(notifyCmd, a.fetchRemoteCommandsCmd())
		}
		return a.fetchRemoteCommandsCmd()
	}
	return notifyCmd
}

func (a *App) hydrateMessagesLocked(messages []rpc.TranscriptMessage) {
	prevStreaming := a.isStreaming
	a.streamingText = ""
	a.streamingBlock = nil
	a.textBlocks = nil
	a.bashEntries = nil
	a.waitingModelSince = 0
	a.agentTurnActive = false
	a.currentMsgCardIdxs = nil
	a.lastResponseMetrics = nil
	a.isStreaming = prevStreaming || a.sessionState.IsStreaming
	// Another session's operations are not this session's: clear the top border status.
	a.isCompacting = false
	a.compactionReason = ""
	a.compactionStartedAt = 0
	a.liveCompactionCard = nil
	a.compactionQueue = nil
	a.compactionQueueSending = false
	a.compactionQueueRetryPending = false
	a.sendNowPending = false
	a.isRetrying = false
	a.retryAttempt = 0
	a.retryMax = 0
	a.liveRetryCard = nil
	a.retryBaseSummary = ""
	a.retryRawError = ""
	a.pendingRetryErrorBlock = nil
	a.opKind = opNone
	a.toolCards = nil
	a.toolCardIdx = make(map[string]int)
	a.activityGroups = nil
	a.semanticEntries = nil
	a.customMessageSeen = nil
	a.userMessages = nil
	a.bashActive = nil

	cols := maxInt(1, a.cols)
	vh := a.computeViewportHeightLocked()
	a.welcomeLines = 0
	a.vp = viewport.NewState(cols, vh)
	a.writeWelcomeHeaderLocked()

	for _, msg := range messages {
		switch msg.Role {
		case "custom":
			a.appendCustomMessageLocked(msg)

		case "bashExecution":
			a.appendBashEntryLocked(&bashExecEntry{
				command:   msg.BashCommand,
				excluded:  msg.BashExcluded,
				output:    msg.BashOutput,
				exitCode:  msg.BashExitCode,
				cancelled: msg.BashCancelled,
			})

		case "user":
			if !msg.ShowsDisplay() {
				continue
			}
			userText := extractTranscriptText(msg)
			a.editor.AddToHistory(userText)
			a.appendUserMessageLocked(userText)

		case "assistant":
			thinkingEnds := make(map[int]int64)
			activityStart := msg.RequestStartedAt
			if activityStart <= 0 {
				activityStart = msg.Timestamp
			}
			if msg.ThinkingTimings != nil && msg.ThinkingTimings.V == 1 {
				for _, part := range msg.ThinkingTimings.Parts {
					if part.EndedAt != nil && *part.EndedAt > 0 {
						thinkingEnds[part.Index] = *part.EndedAt
					}
				}
				for _, part := range msg.ThinkingTimings.Parts {
					if part.StartedAt != nil && *part.StartedAt > 0 {
						activityStart = *part.StartedAt
						break
					}
				}
			}
			hasToolCalls := messageHasToolCalls(msg)
			for i := 0; i < len(msg.Blocks); i++ {
				b := msg.Blocks[i]
				if b.Type != "thinking" {
					continue
				}
				if b.Redacted {
					// Consecutive redacted blocks are one run of withheld reasoning: one row.
					for i+1 < len(msg.Blocks) && msg.Blocks[i+1].Type == "thinking" && msg.Blocks[i+1].Redacted {
						i++
					}
					var endPtr *int64
					if endTs, ok := thinkingEnds[i]; ok {
						v := endTs
						endPtr = &v
					}
					a.appendRedactedThinkingWithTimingLocked(activityStart, endPtr, msg.ResponseMetrics)
					continue
				}
				card := markdown.ToolCard{
					Name:    "thinking",
					Summary: thinkingSummary(b.Thinking),
					Output:  b.Thinking,
					Status:  "info",
					Running: false,
				}
				if activityStart > 0 {
					ts := activityStart
					card.StartedAt = &ts
				}
				if endTs, ok := thinkingEnds[i]; ok {
					end := endTs
					card.EndedAt = &end
					if card.StartedAt != nil {
						d := end - *card.StartedAt
						if d < 0 {
							d = 0
						}
						card.ElapsedMs = &d
					}
				}
				applyResponseMetricsToCard(&card, msg.ResponseMetrics)
				a.appendToolCardLocked(card)
			}
			text := strings.TrimSpace(extractTranscriptText(msg))
			if text != "" {
				a.appendTextBlockLocked(true, &textBlock{text: text, draw: a.drawMarkdownLocked})
			}
			if trailer := messageTrailerText(msg, false); trailer != "" {
				a.appendTrailerLocked(trailer)
			}
			if text != "" && !hasToolCalls && msg.ResponseMetrics != nil && msg.ResponseMetrics.EndedAt != nil {
				a.appendMetricsTrailerLocked(formatResponseMetricsLabel(*msg.ResponseMetrics))
			}
			for _, b := range msg.Blocks {
				if b.Type != "toolCall" || b.Name == "" {
					continue
				}
				card := markdown.ToolCard{
					ID:      b.ID,
					Name:    b.Name,
					Summary: toolCardDescription(b.Name, b.Arguments),
					Path:    stringArg(b.Arguments, "path", "file_path"),
					Running: false,
				}
				if activityStart > 0 {
					ts := activityStart
					card.StartedAt = &ts
				}
				applyResponseMetricsToCard(&card, msg.ResponseMetrics)
				a.appendToolCardLocked(card)
			}

		case "toolResult":
			outText := strings.TrimSpace(extractTranscriptText(msg))
			status := "ok"
			if msg.IsError {
				status = "error"
			}
			if idx, ok := a.findToolCardLocked(msg.ToolCallID, msg.ToolName); ok {
				entry := a.toolCards[idx]
				entry.card.IsError = msg.IsError
				entry.card.Status = status
				entry.card.Output = outText
				if msg.Timestamp > 0 {
					ts := msg.Timestamp
					entry.card.EndedAt = &ts
					if entry.card.StartedAt != nil {
						d := ts - *entry.card.StartedAt
						if d < 0 {
							d = 0
						}
						entry.card.ElapsedMs = &d
					}
				}
				a.updateToolCardLocked(idx)
			} else if msg.ToolName != "" {
				card := markdown.ToolCard{
					ID:      msg.ToolCallID,
					Name:    msg.ToolName,
					Output:  outText,
					Status:  status,
					IsError: msg.IsError,
					Running: false,
				}
				if msg.Timestamp > 0 {
					ts := msg.Timestamp
					card.EndedAt = &ts
				}
				a.appendToolCardLocked(card)
			}

		case "compactionSummary", "branchSummary":
			a.appendSummaryCardLocked(msg)
		}
	}
	a.vp.ScrollToEnd(vh)
}

// appendSummaryCardLocked renders a resumed compactionSummary or branchSummary
// as an expandable activity row that keeps the summary text, with token-reduction
// metadata in the row header when the transcript carries it. The row matches the
// live compaction_end card, so resumed and live summaries look the same.
func (a *App) appendSummaryCardLocked(msg rpc.TranscriptMessage) {
	text := strings.TrimSpace(msg.Summary)
	if text == "" {
		text = strings.TrimSpace(extractTranscriptText(msg))
	}
	if text == "" {
		return
	}
	card := markdown.ToolCard{
		Name:    "compaction",
		Summary: "Context compacted",
		Output:  text,
		Status:  "done",
	}
	if msg.Role == "branchSummary" {
		card.Name = "branch"
		card.Summary = "Branch summary"
	} else if f := msg.ContextTokenFacts; f != nil && f.Before.Tokens > 0 && f.After.Tokens >= 0 {
		card.Summary = fmt.Sprintf("Compacted %s → %s tokens", formatCompactTokens(f.Before.Tokens, f.Before.Estimated), formatCompactTokens(f.After.Tokens, f.After.Estimated))
	} else if msg.TokensBefore != nil && *msg.TokensBefore > 0 {
		card.Summary = fmt.Sprintf("Context compacted · from %s tokens", formatIntWithCommas(*msg.TokensBefore))
	}
	if msg.Timestamp > 0 {
		endTs := msg.Timestamp
		card.EndedAt = &endTs
		startTs := msg.StartedAt
		if startTs <= 0 {
			if msg.DurationMs != nil && *msg.DurationMs >= 0 && endTs >= *msg.DurationMs {
				startTs = endTs - *msg.DurationMs
			} else {
				startTs = endTs
			}
		}
		card.StartedAt = &startTs
		if msg.DurationMs != nil && *msg.DurationMs >= 0 {
			d := *msg.DurationMs
			card.ElapsedMs = &d
		} else if endTs >= startTs {
			d := endTs - startTs
			card.ElapsedMs = &d
		}
	}
	a.appendToolCardLocked(card)
}

func extractTranscriptText(msg rpc.TranscriptMessage) string {
	if msg.Text != "" {
		return msg.Text
	}
	var parts []string
	for _, b := range msg.Blocks {
		if b.Type == "text" && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// renderWelcomeHeaderLocked returns the compact Pi Core-aligned welcome header
// (plus the `[Extensions]` startup list when extensions are loaded) that sits
// at the top of the transcript.
func (a *App) renderWelcomeHeaderLocked(cols int, pal ThemePalette) []string {
	if a.prefs.QuietStartup {
		titleStyle := lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true)
		return []string{truncateToWidth(titleStyle.Render("pi"), cols), ""}
	}

	dimStyle := lipgloss.NewStyle().Foreground(footerDimFg(pal))
	mutedStyle := lipgloss.NewStyle().Foreground(pal.MutedFg)
	headingFg := pal.Tokens.MdHeading
	if headingFg == nil {
		headingFg = pal.WarningFg
	}
	headingStyle := lipgloss.NewStyle().Foreground(headingFg)

	// Pi Core's fixed-brand half-block logo (pi-logo.ts):
	// CORAL = rgb(228,138,122), BLUE = rgb(79,142,179), YELLOW = rgb(234,182,93).
	const (
		logoCoralFg  = "\x1b[38;2;228;138;122m"
		logoBlueBg   = "\x1b[48;2;79;142;179m"
		logoBlueFg   = "\x1b[38;2;79;142;179m"
		logoYellowFg = "\x1b[38;2;234;182;93m"
		logoReset    = "\x1b[0m"
	)
	logoTop := logoCoralFg + logoBlueBg + "▀" + logoReset + logoCoralFg + "▀█" + logoReset + " "
	logoBottom := logoBlueFg + "█▀" + logoReset + " " + logoYellowFg + "█" + logoReset

	versionLabel := "pi"
	if a.piVersion != "" {
		versionLabel = "v" + strings.TrimPrefix(a.piVersion, "v")
	}
	keyHint := func(key, desc string) string {
		return dimStyle.Render(key) + mutedStyle.Render(" "+desc)
	}
	sep := mutedStyle.Render(" · ")
	hints := strings.Join([]string{
		keyHint("escape", "interrupt"),
		keyHint("ctrl+c/ctrl+d", "clear/exit"),
		keyHint("/", "commands"),
		keyHint("!", "bash"),
		keyHint("ctrl+shift+o", "more"),
	}, sep)

	content := []string{
		"",
		" " + logoTop + " " + dimStyle.Render(versionLabel),
		" " + logoBottom + " " + hints,
		" " + dimStyle.Render("Press ctrl+shift+o to show full startup help and loaded resources."),
		"",
		" " + dimStyle.Render("Pi can explain its own features and look up its docs. Ask it how to use or extend Pi."),
		"",
	}
	if len(a.loadedExtensions) > 0 {
		content = append(content, headingStyle.Render("[Extensions]"))
		extText := "  " + strings.Join(a.loadedExtensions, ", ")
		for _, l := range strings.Split(ansi.Wrap(extText, maxInt(1, cols), ""), "\n") {
			content = append(content, dimStyle.Render(l))
		}
		content = append(content, "")
	}

	out := make([]string, len(content))
	for i, l := range content {
		out[i] = truncateToWidth(l, cols)
	}
	return out
}

// redrawWelcomeHeaderLocked redraws the header in place once Init or a hydration
// has inserted it. Before that there is no header to redraw.
func (a *App) redrawWelcomeHeaderLocked() {
	if a.welcomeLines > 0 {
		a.writeWelcomeHeaderLocked()
	}
}

// writeWelcomeHeaderLocked replaces the welcome header at the top of vp and
// shifts every position below it by the change in height, so activity groups,
// semantic entries, streaming, hover, selection, and the scroll anchor stay on
// their rows. Every header write (startup, resize, theme, session state, reset,
// and each animation frame) goes through here.
func (a *App) writeWelcomeHeaderLocked() {
	newLines := a.renderWelcomeHeaderLocked(maxInt(1, a.cols), a.palette)
	oldN := minInt(a.welcomeLines, a.vp.LineCount())
	newN := len(newLines)
	delta := newN - oldN

	all := a.vp.Lines()
	updated := make([]string, 0, newN+len(all)-oldN)
	updated = append(updated, newLines...)
	updated = append(updated, all[oldN:]...)

	oldTop := a.vp.ScrollTop
	wasFollow := a.vp.FollowEnd
	if delta != 0 {
		for _, g := range a.activityGroups {
			if g.startLine >= oldN {
				g.startLine += delta
			}
		}
		for _, e := range a.semanticEntries {
			if e.startLine >= oldN {
				e.startLine += delta
			}
		}
		for _, u := range a.userMessages {
			if u.startLine >= oldN {
				u.startLine += delta
			}
		}
		for _, tb := range a.textBlocks {
			if tb.startLine >= oldN {
				tb.startLine += delta
			}
		}
		if a.hoverLine >= oldN {
			a.hoverLine += delta
		} else if a.hoverLine >= newN {
			a.hoverLine = newN - 1
		}
		if a.hoverSpanEnd > a.hoverSpanStart {
			if a.hoverSpanStart >= oldN {
				a.hoverSpanStart += delta
				a.hoverSpanEnd += delta
			} else if a.hoverSpanEnd > newN {
				a.hoverSpanEnd = newN
			}
		}
		if !a.selScreenMode {
			a.selStart = shiftTextPos(a.selStart, oldN, newN, delta)
			a.selEnd = shiftTextPos(a.selEnd, oldN, newN, delta)
		}
	}

	a.vp.ApplyMutation(viewport.MutationSetLines{Lines: updated})
	a.welcomeLines = newN
	if a.search.active {
		a.refreshTranscriptSearchLocked(false)
	}
	if !wasFollow {
		newTop := oldTop + delta
		if oldTop < oldN {
			newTop = minInt(oldTop, newN-1)
		}
		a.vp.ScrollTo(newTop, a.computeViewportHeightLocked(), true)
	}
}

// shiftTextPos moves a transcript position below the old header by delta and
// clamps a position that sat inside the old header to the new header.
func shiftTextPos(p textPos, oldN, newN, delta int) textPos {
	switch {
	case p.Line >= oldN:
		p.Line += delta
	case p.Line >= newN:
		p.Line = newN - 1
	}
	return p
}

func wrapNotifyLines(text string, cols, maxLines int) []string {
	if text == "" || cols <= 0 {
		return nil
	}
	if maxLines <= 0 {
		maxLines = 4
	}
	var out []string
	for _, para := range strings.Split(text, "\n") {
		words := strings.Fields(para)
		if len(words) == 0 {
			continue
		}
		cur := words[0]
		for _, w := range words[1:] {
			if ansi.StringWidth(cur)+1+ansi.StringWidth(w) <= cols {
				cur += " " + w
			} else {
				out = append(out, truncateToWidth(cur, cols))
				cur = w
				if len(out) >= maxLines {
					return out
				}
			}
		}
		if cur != "" {
			out = append(out, truncateToWidth(cur, cols))
			if len(out) >= maxLines {
				return out
			}
		}
	}
	return out
}

// withKeys gives a picker the user's keybindings, so its hint lines name the keys they bound.
func (a *App) withKeys(p *pickerOverlay) *pickerOverlay {
	p.kb = a.kb
	return p
}
