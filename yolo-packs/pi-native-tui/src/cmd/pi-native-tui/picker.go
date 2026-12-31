package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	tea "charm.land/bubbletea/v2"
	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

type pickerKind string

const (
	pickerModel        pickerKind = "model"
	pickerScopedModels pickerKind = "scoped-models"
	pickerSettings     pickerKind = "settings"
	pickerThinking     pickerKind = "thinking"
	pickerResume       pickerKind = "resume"
	pickerTheme        pickerKind = "theme"
	pickerTree         pickerKind = "tree"
	pickerFork         pickerKind = "fork"
	pickerHistory      pickerKind = "history"
)

type pickerItem struct {
	id         string
	title      string
	desc       string
	detail     string // optional description shown below the list when selected (e.g. /settings)
	filterVal  string
	model      *rpc.ModelInfo
	session    *rpc.SessionInfo
	setting    string
	searchOnly bool // hidden when query is empty (e.g. native-only pickerStyle in /settings)
	// anchorCol is the display column where a /tree row's entry text starts,
	// after its tree markers; the /tree list pans to keep it readable.
	anchorCol int
}

func (i pickerItem) FilterValue() string {
	if i.filterVal != "" {
		return i.filterVal
	}
	return i.title + " " + i.desc
}

// pickerOverlay is a Pi-style type-to-search, vertically scrolling modal picker.
// Typing immediately filters items (no '/' prefix needed), Up/Down/PgUp/PgDn
// scroll vertically through a single compact list, Enter selects, and Esc
// clears the query or closes the picker.
type pickerOverlay struct {
	kind            pickerKind
	title           string
	allItems        []pickerItem
	filtered        []pickerItem
	query           string
	queryCursorBack int
	cursor          int
	scrollOffset    int
	width           int
	height          int
	isDark          bool
	state           rpc.SessionState
	levels          []string
	// tree is set for the /tree overlay; nil for other pickers.
	tree *sessionTreeState
	// treeAction is the last /tree request the app acts on (Enter branch or Ctrl+X copy).
	treeAction treeAction
	// treeCopyText is the full text of the entry Ctrl+X copies.
	treeCopyText string
	// labelEditing is true while the Shift+L label input replaces the /tree list.
	labelEditing    bool
	labelInput      string
	labelCursorBack int
	// The fields below are used only by the /resume picker.
	// resumeScope is the folder scope the listed sessions came from.
	resumeScope resumeScope
	// namedOnly (Ctrl+N) hides sessions without a name.
	namedOnly bool
	// showPath (Ctrl+P) displays each session's shortened file path in the row.
	showPath bool
	// sortMode (Ctrl+S) cycles Threaded -> Recent -> Fuzzy (relevance).
	sortMode resumeSortMode
	// activePath is the session file the app has open; it cannot be deleted.
	activePath string
	// renaming is true while the inline Rename Session prompt (Ctrl+R) is open.
	renaming         bool
	renameInput      string
	renameCursorBack int
	renamePath       string
	// confirmDelete is the path awaiting a Ctrl+D / Ctrl+Backspace confirmation.
	confirmDelete string
	// notice is an inline message shown in the footer.
	notice string
	// request is an action the app must perform; the app takes and clears it.
	request *resumeRequest
	// saveAsDefault is set when Ctrl+S selects a model (/model) or thinking level (/thinking) as default.
	saveAsDefault bool
	// catalogRefreshed is true when /model or /scoped-models was populated from a live RPC catalog load.
	catalogRefreshed bool
	// The fields below are used only by the /scoped-models picker.
	scopedInit     bool
	scopedCatalog  []rpc.ModelInfo
	scopedEnabled  []string
	scopedExplicit bool
	scopedDirty    bool
	scopedAction   scopedActionKind
	// kb holds the user's keybindings for hint text; nil means Core's defaults.
	kb *keybindingTable
	// inlineRows is the row count of the last inline layout, set by the app. Zero means the picker draws as a box.
	inlineRows int
}

// resumeSortMode controls /resume ordering (Pi Core session-selector-search.ts).
type resumeSortMode int

const (
	resumeSortThreaded resumeSortMode = iota
	resumeSortRecent
	resumeSortRelevance
)

func (m resumeSortMode) Label() string {
	switch m {
	case resumeSortRecent:
		return "Recent"
	case resumeSortRelevance:
		return "Fuzzy"
	default:
		return "Threaded"
	}
}

func (m resumeSortMode) Next() resumeSortMode {
	switch m {
	case resumeSortThreaded:
		return resumeSortRecent
	case resumeSortRecent:
		return resumeSortRelevance
	default:
		return resumeSortThreaded
	}
}

type scopedActionKind int

const (
	scopedActNone scopedActionKind = iota
	scopedActChange
	scopedActSave
)

// resumeScope says which session folders /resume lists.
type resumeScope int

const (
	resumeScopeCurrent resumeScope = iota // the current workspace folder
	resumeScopeAll                        // every project folder
)

func (s resumeScope) String() string {
	if s == resumeScopeAll {
		return "All folders"
	}
	return "Current folder"
}

type resumeRequestKind int

const (
	resumeReqRename resumeRequestKind = iota + 1
	resumeReqDelete
	resumeReqScope
)

// resumeRequest is one side effect the picker asks the app to perform. The
// picker only edits its own state; the app owns RPC and file access.
type resumeRequest struct {
	kind  resumeRequestKind
	path  string
	name  string
	scope resumeScope
}

func newPickerOverlay(kind pickerKind, title string, items []pickerItem, cols, rows int, isDark bool) *pickerOverlay {
	pw, ph := pickerDimensions(cols, rows)
	p := &pickerOverlay{
		kind:     kind,
		title:    title,
		allItems: items,
		width:    pw,
		height:   ph,
		isDark:   isDark,
	}
	p.applyFilter()
	return p
}

func pickerDimensions(cols, rows int) (int, int) {
	pw := minInt(maxInt(44, cols-6), 140)
	ph := minInt(maxInt(12, rows-4), 36)
	if cols > 0 && pw > cols {
		pw = cols
	}
	if rows > 0 && ph > rows {
		ph = rows
	}
	return pw, ph
}

func (p *pickerOverlay) SetSize(cols, rows int) {
	p.width, p.height = pickerDimensions(cols, rows)
	p.ensureVisible()
}

func (p *pickerOverlay) SetDark(isDark bool) {
	p.isDark = isDark
}

// SetItems replaces the underlying items while preserving the current query.
func (p *pickerOverlay) SetItems(items []pickerItem) {
	p.allItems = items
	p.applyFilter()
}

// listHeight is the number of rows the list shows, which PgUp and PgDn move by.
func (p *pickerOverlay) listHeight() int {
	if p.inlineRows > 0 {
		return p.inlineRows
	}
	// Outer border (2) + title (1) + search bar (1) + divider (1) + footer hint (1) = 6 lines of chrome.
	h := p.height - 6
	if h < 3 {
		h = 3
	}
	return h
}

func (p *pickerOverlay) applyFilter() {
	q := strings.TrimSpace(p.query)
	if p.kind == pickerResume {
		p.filtered = filterAndSortResumeItems(p.allItems, q, p.sortMode, p.namedOnly)
	} else if q == "" && !p.namedOnly {
		p.filtered = p.filtered[:0]
		for _, item := range p.allItems {
			if item.searchOnly {
				continue
			}
			p.filtered = append(p.filtered, item)
		}
	} else if p.kind == pickerModel || p.kind == pickerScopedModels {
		p.filtered = coreFuzzyFilterPickerItems(p.allItems, q, p.kind == pickerModel)
	} else {
		tokens := strings.Fields(strings.ToLower(q))
		p.filtered = p.filtered[:0]
		for _, item := range p.allItems {
			if q == "" && item.searchOnly {
				continue
			}
			if p.namedOnly && (item.session == nil || strings.TrimSpace(item.session.Name) == "") {
				continue
			}
			hay := strings.ToLower(item.FilterValue())
			matched := true
			for _, tok := range tokens {
				if !strings.Contains(hay, tok) {
					matched = false
					break
				}
			}
			if matched {
				p.filtered = append(p.filtered, item)
			}
		}
	}
	if p.cursor >= len(p.filtered) {
		p.cursor = maxInt(0, len(p.filtered)-1)
	}
	if p.cursor < 0 {
		p.cursor = 0
	}
	p.ensureVisible()
}

func (p *pickerOverlay) ensureVisible() {
	lh := p.listHeight()
	if p.cursor < p.scrollOffset {
		p.scrollOffset = p.cursor
	}
	if p.cursor >= p.scrollOffset+lh {
		p.scrollOffset = p.cursor - lh + 1
	}
	maxOff := maxInt(0, len(p.filtered)-lh)
	if p.scrollOffset > maxOff {
		p.scrollOffset = maxOff
	}
	if p.scrollOffset < 0 {
		p.scrollOffset = 0
	}
}

func (p *pickerOverlay) moveCursor(delta int) {
	if len(p.filtered) == 0 {
		return
	}
	p.cursor += delta
	if p.cursor < 0 {
		p.cursor = 0
	}
	if p.cursor >= len(p.filtered) {
		p.cursor = len(p.filtered) - 1
	}
	p.ensureVisible()
}

// Update processes a Bubble Tea message for the picker.
// Returns (selectedItem, closed, cmd).
func (p *pickerOverlay) Update(msg tea.Msg) (*pickerItem, bool, tea.Cmd) {
	switch m := msg.(type) {
	case tea.MouseWheelMsg:
		if p.renaming || p.confirmDelete != "" || p.labelEditing {
			return nil, false, nil
		}
		mouse := m.Mouse()
		switch mouse.Button {
		case tea.MouseWheelUp:
			p.moveCursor(-3)
		case tea.MouseWheelDown:
			p.moveCursor(3)
		}
		return nil, false, nil

	case tea.KeyPressMsg:
		key := m.String()
		if p.tree != nil && p.labelEditing {
			p.handleTreeLabelKey(m)
			return nil, false, nil
		}
		if p.kind == pickerResume {
			if p.handleResumeKey(m) {
				return nil, false, nil
			}
		}
		if p.kind == pickerScopedModels {
			if p.handleScopedModelsKey(m) {
				return nil, false, nil
			}
		}
		if p.kind == pickerModel && pickerHit(p.kb, key, "app.models.save", "ctrl+s") {
			if len(p.filtered) > 0 && p.cursor >= 0 && p.cursor < len(p.filtered) {
				sel := p.filtered[p.cursor]
				p.saveAsDefault = true
				return &sel, false, nil
			}
			return nil, false, nil
		}
		if p.kind == pickerThinking && pickerHit(p.kb, key, "app.thinking.save", "ctrl+s") {
			if len(p.filtered) > 0 && p.cursor >= 0 && p.cursor < len(p.filtered) {
				sel := p.filtered[p.cursor]
				p.saveAsDefault = true
				return &sel, false, nil
			}
			return nil, false, nil
		}
		if p.kind == pickerSettings && key == "space" && p.query == "" {
			if len(p.filtered) > 0 && p.cursor >= 0 && p.cursor < len(p.filtered) {
				sel := p.filtered[p.cursor]
				return &sel, false, nil
			}
			return nil, false, nil
		}
		if p.tree != nil {
			p.notice = ""
			if sel, handled := p.handleTreeKey(key); handled {
				return sel, false, nil
			}
			if pickerHit(p.kb, key, "app.tree.filter.cycleForward", "ctrl+o") {
				p.cycleTreeFilter(true)
				return nil, false, nil
			}
			if pickerHit(p.kb, key, "app.tree.filter.cycleBackward", "shift+ctrl+o", "ctrl+shift+o") {
				p.cycleTreeFilter(false)
				return nil, false, nil
			}
		}
		switch {
		case pickerHit(p.kb, key, kbSelectCancel, "esc", "ctrl+c"):
			if key == "esc" && p.query != "" {
				p.query = ""
				p.queryCursorBack = 0
				p.cursor = 0
				p.scrollOffset = 0
				p.applyFilter()
				return nil, false, nil
			}
			return nil, true, nil
		case pickerHit(p.kb, key, kbSelectConfirm, "enter"):
			if len(p.filtered) > 0 && p.cursor >= 0 && p.cursor < len(p.filtered) {
				sel := p.filtered[p.cursor]
				if p.tree != nil {
					p.treeAction = treeActionBranch
				}
				return &sel, false, nil
			}
			return nil, true, nil
		case pickerHit(p.kb, key, kbSelectUp, "up") || key == "ctrl+p":
			p.moveCursor(-1)
			return nil, false, nil
		case pickerHit(p.kb, key, kbSelectDown, "down") || key == "ctrl+n":
			p.moveCursor(1)
			return nil, false, nil
		case pickerHit(p.kb, key, kbSelectPageUp, "pgup"):
			p.moveCursor(-maxInt(1, p.listHeight()-1))
			return nil, false, nil
		case pickerHit(p.kb, key, kbSelectPageDown, "pgdown"):
			p.moveCursor(maxInt(1, p.listHeight()-1))
			return nil, false, nil
		case key == "ctrl+b":
			if p.query == "" {
				p.moveCursor(-maxInt(1, p.listHeight()-1))
				return nil, false, nil
			}
		case key == "ctrl+f":
			if p.query == "" {
				p.moveCursor(maxInt(1, p.listHeight()-1))
				return nil, false, nil
			}
		case key == "home":
			if p.query == "" {
				p.cursor = 0
				p.ensureVisible()
				return nil, false, nil
			}
		case key == "end":
			if p.query == "" {
				if len(p.filtered) > 0 {
					p.cursor = len(p.filtered) - 1
					p.ensureVisible()
				}
				return nil, false, nil
			}
		}
		if handled, changed := editSingleLineInput(&p.query, &p.queryCursorBack, m, p.kb); handled {
			if changed {
				p.cursor = 0
				p.scrollOffset = 0
				p.applyFilter()
			}
			return nil, false, nil
		}
	}
	return nil, false, nil
}

// handleTreeLabelKey edits the /tree label input. Enter saves through the
// graceful fallback: Pi RPC has no set-label command, so the label is not
// saved and the notice says so. Esc cancels. Either way /tree stays open.
func (p *pickerOverlay) handleTreeLabelKey(m tea.KeyPressMsg) {
	key := m.String()
	switch {
	case pickerHit(p.kb, key, kbSelectCancel, "esc", "ctrl+c"):
		p.labelEditing = false
		p.labelInput = ""
		p.labelCursorBack = 0
	case pickerHit(p.kb, key, kbSelectConfirm, "enter") || pickerHit(p.kb, key, kbInputSubmit, "enter"):
		p.labelEditing = false
		p.labelInput = ""
		p.labelCursorBack = 0
		p.notice = treeLabelNotice
	default:
		editSingleLineInput(&p.labelInput, &p.labelCursorBack, m, p.kb)
	}
}

// handleResumeKey runs the /resume-only hotkeys and reports whether it
// consumed the key. While the rename prompt or delete confirmation is open,
// every key is consumed so typing cannot reach the search query.
func (p *pickerOverlay) handleResumeKey(m tea.KeyPressMsg) bool {
	key := m.String()
	switch {
	case p.renaming:
		switch {
		case pickerHit(p.kb, key, kbSelectCancel, "esc", "ctrl+c"):
			p.renaming = false
			p.renameInput = ""
			p.renameCursorBack = 0
			p.renamePath = ""
		case pickerHit(p.kb, key, kbInputSubmit, "enter") || pickerHit(p.kb, key, kbSelectConfirm, "enter"):
			p.renaming = false
			name := strings.TrimSpace(p.renameInput)
			path := p.renamePath
			p.renameInput = ""
			p.renameCursorBack = 0
			p.renamePath = ""
			if path == "" {
				if item, ok := p.highlightedSession(); ok {
					path = item.session.Path
				}
			}
			if path != "" && name != "" {
				p.request = &resumeRequest{kind: resumeReqRename, path: path, name: name}
			}
		default:
			editSingleLineInput(&p.renameInput, &p.renameCursorBack, m, p.kb)
		}
		return true
	case p.confirmDelete != "":
		switch {
		case pickerHit(p.kb, key, kbSelectConfirm, "enter"):
			p.request = &resumeRequest{kind: resumeReqDelete, path: p.confirmDelete}
			p.confirmDelete = ""
		case pickerHit(p.kb, key, kbSelectCancel, "esc", "ctrl+c"):
			p.confirmDelete = ""
		}
		return true
	}

	switch {
	case pickerHit(p.kb, key, "app.session.rename", "ctrl+r"):
		if item, ok := p.highlightedSession(); ok {
			p.renaming = true
			p.renameInput = item.session.Name
			p.renamePath = item.session.Path
			p.notice = ""
		}
		return true
	case pickerHit(p.kb, key, "app.session.delete", "ctrl+d"):
		p.startResumeDeleteConfirmation()
		return true
	case pickerHit(p.kb, key, "app.session.deleteNoninvasive", "ctrl+backspace"):
		if p.query != "" {
			// Forward to search input so Ctrl+Backspace deletes the previous word.
			return false
		}
		p.startResumeDeleteConfirmation()
		return true
	case pickerHit(p.kb, key, "app.session.togglePath", "ctrl+p"):
		p.showPath = !p.showPath
		return true
	case pickerHit(p.kb, key, "app.session.toggleSort", "ctrl+s"):
		prev := p.highlightedID()
		p.sortMode = p.sortMode.Next()
		p.applyFilter()
		p.selectID(prev)
		return true
	case pickerHit(p.kb, key, "app.session.toggleNamedFilter", "ctrl+n"):
		prev := p.highlightedID()
		p.namedOnly = !p.namedOnly
		p.applyFilter()
		p.selectID(prev)
		return true
	case pickerHit(p.kb, key, "tui.input.tab", "tab"):
		next := resumeScopeAll
		if p.resumeScope == resumeScopeAll {
			next = resumeScopeCurrent
		}
		p.notice = ""
		p.request = &resumeRequest{kind: resumeReqScope, scope: next}
		return true
	}
	return false
}

func (p *pickerOverlay) startResumeDeleteConfirmation() {
	item, ok := p.highlightedSession()
	if !ok {
		return
	}
	p.notice = ""
	if sameSessionPath(item.session.Path, p.activePath) {
		p.notice = "Cannot delete the currently active session"
		return
	}
	p.confirmDelete = item.session.Path
}

// initScopedModels sets the scoped-models catalog and initial enabled state.
func (p *pickerOverlay) initScopedModels(models []rpc.ModelInfo, enabled []string, explicit bool) {
	p.scopedInit = true
	p.scopedCatalog = make([]rpc.ModelInfo, len(models))
	copy(p.scopedCatalog, models)
	if explicit {
		p.scopedEnabled = make([]string, len(enabled))
		copy(p.scopedEnabled, enabled)
		p.scopedExplicit = true
	} else {
		p.scopedEnabled = nil
		p.scopedExplicit = false
	}
	p.scopedDirty = false
}

// ensureScopedInit lazily extracts scopedCatalog/scopedEnabled from allItems
// when a scoped-models picker was constructed directly without initScopedModels.
func (p *pickerOverlay) ensureScopedInit() {
	if p.scopedInit {
		return
	}
	p.scopedInit = true
	p.scopedCatalog = make([]rpc.ModelInfo, 0, len(p.allItems))
	var enabled []string
	allOn := true
	for _, it := range p.allItems {
		if it.model != nil {
			p.scopedCatalog = append(p.scopedCatalog, *it.model)
		}
		if strings.HasPrefix(it.title, "[x] ") {
			enabled = append(enabled, it.id)
		} else {
			allOn = false
		}
	}
	if allOn {
		p.scopedEnabled = nil
		p.scopedExplicit = false
	} else {
		p.scopedEnabled = enabled
		p.scopedExplicit = true
	}
}

func (p *pickerOverlay) rebuildScopedItems(preserveCursor int) {
	p.allItems = buildScopedModelPickerItemsWithState(p.scopedCatalog, p.scopedEnabled, p.scopedExplicit)
	p.applyFilter()
	if preserveCursor >= 0 && len(p.filtered) > 0 {
		p.cursor = minInt(preserveCursor, len(p.filtered)-1)
		p.ensureVisible()
	}
}

func (p *pickerOverlay) takeScopedAction() scopedActionKind {
	act := p.scopedAction
	p.scopedAction = scopedActNone
	return act
}

// handleScopedModelsKey runs the /scoped-models hotkeys matching Pi Core's
// ScopedModelsSelectorComponent.handleInput.
func (p *pickerOverlay) handleScopedModelsKey(m tea.KeyPressMsg) bool {
	key := m.String()
	p.ensureScopedInit()

	switch {
	case pickerHit(p.kb, key, "app.models.reorderUp", "alt+up"),
		pickerHit(p.kb, key, "app.models.reorderDown", "alt+down"):
		if !p.scopedExplicit || p.cursor < 0 || p.cursor >= len(p.filtered) {
			return true
		}
		item := p.filtered[p.cursor]
		if !scopedIsEnabled(p.scopedEnabled, p.scopedExplicit, item.id) {
			return true
		}
		delta := 1
		if pickerHit(p.kb, key, "app.models.reorderUp", "alt+up") {
			delta = -1
		}
		if next, moved := scopedReorder(p.scopedEnabled, p.scopedExplicit, item.id, delta); moved {
			p.scopedEnabled = next
			p.scopedDirty = true
			p.scopedAction = scopedActChange
			p.rebuildScopedItems(p.cursor + delta)
		}
		return true

	case pickerHit(p.kb, key, kbSelectConfirm, "enter"):
		if p.cursor < 0 || p.cursor >= len(p.filtered) {
			return true
		}
		id := p.filtered[p.cursor].id
		cur := p.cursor
		p.scopedEnabled, p.scopedExplicit = scopedToggle(p.scopedCatalog, p.scopedEnabled, p.scopedExplicit, id)
		p.scopedDirty = true
		p.scopedAction = scopedActChange
		p.rebuildScopedItems(cur)
		return true

	case pickerHit(p.kb, key, "app.models.enableAll", "ctrl+a"):
		var targets []string
		if strings.TrimSpace(p.query) != "" {
			targets = make([]string, len(p.filtered))
			for i, it := range p.filtered {
				targets[i] = it.id
			}
		}
		cur := p.cursor
		p.scopedEnabled, p.scopedExplicit = scopedEnableAll(p.scopedCatalog, p.scopedEnabled, p.scopedExplicit, targets)
		p.scopedDirty = true
		p.scopedAction = scopedActChange
		p.rebuildScopedItems(cur)
		return true

	case pickerHit(p.kb, key, "app.models.clearAll", "ctrl+x"):
		var targets []string
		if strings.TrimSpace(p.query) != "" {
			targets = make([]string, len(p.filtered))
			for i, it := range p.filtered {
				targets[i] = it.id
			}
		}
		cur := p.cursor
		p.scopedEnabled, p.scopedExplicit = scopedClearAll(p.scopedCatalog, p.scopedEnabled, p.scopedExplicit, targets)
		p.scopedDirty = true
		p.scopedAction = scopedActChange
		p.rebuildScopedItems(cur)
		return true

	case pickerHit(p.kb, key, "app.models.toggleProvider", "ctrl+p"):
		if p.cursor < 0 || p.cursor >= len(p.filtered) || p.filtered[p.cursor].model == nil {
			return true
		}
		provider := p.filtered[p.cursor].model.Provider
		cur := p.cursor
		p.scopedEnabled, p.scopedExplicit = scopedToggleProvider(p.scopedCatalog, p.scopedEnabled, p.scopedExplicit, provider)
		p.scopedDirty = true
		p.scopedAction = scopedActChange
		p.rebuildScopedItems(cur)
		return true

	case pickerHit(p.kb, key, "app.models.save", "ctrl+s"):
		p.scopedAction = scopedActSave
		return true
	}
	return false
}

// sameSessionPath reports whether two session file paths name the same file.
func sameSessionPath(a, b string) bool {
	return a != "" && b != "" && filepath.Clean(a) == filepath.Clean(b)
}

// highlightedSession returns the highlighted /resume row, if one is listed.
func (p *pickerOverlay) highlightedSession() (pickerItem, bool) {
	if p.cursor < 0 || p.cursor >= len(p.filtered) || p.filtered[p.cursor].session == nil {
		return pickerItem{}, false
	}
	return p.filtered[p.cursor], true
}

// takeRequest returns and clears the pending /resume request, if any.
func (p *pickerOverlay) takeRequest() *resumeRequest {
	req := p.request
	p.request = nil
	return req
}

func (p *pickerOverlay) View(pal ThemePalette) string {
	// lipgloss v2 Width(p.width) includes border (2) + horizontal padding (2),
	// so inner content width is p.width - 4.
	innerW := maxInt(20, p.width-4)
	lh := p.listHeight()

	bgStyle := lipgloss.NewStyle()
	titleStyle := lipgloss.NewStyle().Foreground(pal.AccentFg).Bold(true)
	mutedStyle := lipgloss.NewStyle().Foreground(pal.MutedFg)
	borderStyle := lipgloss.NewStyle().Foreground(pal.BorderFg)
	errorStyle := lipgloss.NewStyle().Foreground(pal.ErrorFg).Bold(true)
	selRowStyle := lipgloss.NewStyle().
		Foreground(pal.SelectionFg).
		Background(pal.SelectionBg).
		Bold(true)
	normalStyle := lipgloss.NewStyle()

	title := p.title
	if p.kind == pickerResume {
		title += " · " + p.resumeScope.String()
		if p.namedOnly {
			title += " · named only"
		}
	}
	countStr := fmt.Sprintf("%d/%d", len(p.filtered), len(p.allItems))
	header := titleStyle.Render(title) + bgStyle.Render("  ") + mutedStyle.Render(countStr)

	var searchLine string
	switch {
	case p.renaming:
		searchLine = titleStyle.Render("Rename: ") + bgStyle.Render(truncateToWidth(p.renameInput, maxInt(1, innerW-8))+"█")
	case p.tree != nil && p.labelEditing:
		searchLine = titleStyle.Render("Label: ") + bgStyle.Render(truncateToWidth(p.labelInput, maxInt(1, innerW-8))+"█")
	case p.query == "":
		searchLine = titleStyle.Render("> ") + mutedStyle.Render("Type to search...")
	default:
		searchLine = titleStyle.Render("> ") + bgStyle.Render(truncateToWidth(p.query, maxInt(1, innerW-3))+"█")
	}

	divider := borderStyle.Render(strings.Repeat("─", innerW))

	var rows []string
	if p.tree != nil && p.labelEditing {
		rows = append(rows, mutedStyle.Render("  Branch label · empty removes it · the label input replaces the list"))
	} else if len(p.filtered) == 0 {
		empty := "  No matches"
		if p.kind == pickerResume && len(p.allItems) == 0 {
			empty = "  No saved sessions here · press Tab for all folders"
			if p.resumeScope == resumeScopeAll {
				empty = "  No saved sessions"
			}
		}
		rows = append(rows, mutedStyle.Render(empty))
	} else {
		end := minInt(len(p.filtered), p.scrollOffset+lh)
		pan := 0
		if p.tree != nil {
			pan = p.treeHorizontalScroll(p.scrollOffset, end, innerW)
		}
		for i := p.scrollOffset; i < end; i++ {
			item := p.filtered[i]
			selected := i == p.cursor
			prefix := "  "
			if selected {
				prefix = "▸ "
			}
			var lineText string
			if pan > 0 {
				lineText = prefix + ansi.Cut(treeRowBody(item), pan, pan+maxInt(0, innerW-2))
			} else {
				desc := item.desc
				if p.kind == pickerResume && p.showPath && item.session != nil && item.session.Path != "" {
					sp := shortenHomePath(item.session.Path)
					if desc != "" {
						desc = sp + " · " + desc
					} else {
						desc = sp
					}
				}
				lineText = formatPickerRow(prefix, item.title, desc, innerW)
			}
			pad := innerW - lipgloss.Width(lineText)
			if pad > 0 {
				lineText += strings.Repeat(" ", pad)
			}
			if selected {
				rows = append(rows, selRowStyle.Render(lineText))
			} else {
				rows = append(rows, normalStyle.Render(lineText))
			}
		}
	}
	for len(rows) < lh {
		rows = append(rows, bgStyle.Render(strings.Repeat(" ", innerW)))
	}

	rangeHint := ""
	if len(p.filtered) > 0 {
		first := p.scrollOffset + 1
		last := minInt(len(p.filtered), p.scrollOffset+lh)
		rangeHint = fmt.Sprintf(" · %d–%d of %d", first, last, len(p.filtered))
	}
	hint := "↑↓ scroll · type to filter · enter select · esc close"
	if p.tree != nil {
		hint = "↑↓ scroll · type to search · ←→ fold · ctrl+d/t/u/l/a filter · ctrl+x copy · shift+t label time · enter notice · shift+l label · esc clear/close"
	}
	var footer string
	switch {
	case p.tree != nil && p.labelEditing:
		footer = mutedStyle.Render(truncateToWidth("enter save · esc cancel", innerW))
	case p.tree != nil && p.notice != "":
		footer = mutedStyle.Render(truncateToWidth(p.notice, innerW))
	case p.kind == pickerResume && p.renaming:
		footer = mutedStyle.Render(truncateToWidth("enter save name · esc cancel", innerW))
	case p.kind == pickerResume && p.confirmDelete != "":
		footer = errorStyle.Render(truncateToWidth("Delete session? Enter confirm · Esc cancel", innerW))
	case p.kind == pickerResume && p.notice != "":
		footer = errorStyle.Render(truncateToWidth(p.notice, innerW))
	case p.kind == pickerResume:
		hint = "↑↓ scroll · enter select · ^S sort · ^P path · ^R rename · ^D delete · ^N named · tab scope · esc close"
		footer = mutedStyle.Render(truncateToWidth(hint+rangeHint, innerW))
	default:
		footer = mutedStyle.Render(truncateToWidth(hint+rangeHint, innerW))
	}

	body := make([]string, 0, lh+4)
	body = append(body, truncateToWidth(header, innerW))
	body = append(body, searchLine)
	body = append(body, divider)
	body = append(body, rows...)
	body = append(body, footer)

	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(pal.BorderFg).
		Padding(0, 1).
		Width(p.width).
		Render(strings.Join(body, "\n"))
}

// treeRowBody is a /tree row's unclipped text: title, then description.
func treeRowBody(it pickerItem) string {
	if it.desc == "" {
		return it.title
	}
	return it.title + "  " + it.desc
}

// treeHorizontalScroll is Pi Core's renderHorizontalViewport rule for the /tree
// list. Rows from..to-1 are the rows being rendered; rowW is the row width, and
// the two-column cursor gutter is excluded. It returns how many columns every
// rendered row shifts left: zero unless the selected row's entry text would
// start too far right, and never past the widest rendered row.
func (p *pickerOverlay) treeHorizontalScroll(from, to, rowW int) int {
	if p.cursor < from || p.cursor >= to || to > len(p.filtered) {
		return 0
	}
	bodies := make([]string, to-from)
	anchorCols := make([]int, to-from)
	for i := from; i < to; i++ {
		bodies[i-from] = treeRowBody(p.filtered[i])
		anchorCols[i-from] = p.filtered[i].anchorCol
	}
	return treeHorizontalScrollFrom(bodies, anchorCols, p.cursor-from, rowW)
}

func treeHorizontalScrollFrom(bodies []string, anchorCols []int, selIdx, rowW int) int {
	if selIdx < 0 || selIdx >= len(bodies) || selIdx >= len(anchorCols) {
		return 0
	}
	viewportW := maxInt(0, rowW-2)
	maxBody := 0
	for _, b := range bodies {
		maxBody = maxInt(maxBody, lipgloss.Width(b))
	}
	maxScroll := maxInt(0, maxBody-viewportW)
	anchorCol := anchorCols[selIdx]
	minAnchorContent := minInt(20, maxInt(4, viewportW/3))
	if maxScroll == 0 || anchorCol <= viewportW-minAnchorContent {
		return 0
	}
	anchorContext := minInt(12, maxInt(2, viewportW/4))
	return minInt(maxScroll, anchorCol-anchorContext)
}

func pickerHit(kb *keybindingTable, key, action string, fallbacks ...string) bool {
	if kb != nil {
		if _, ok := kb.keys[action]; ok {
			if kb.hit(key, action) {
				return true
			}
			if len(key) == 1 && key[0] >= 'A' && key[0] <= 'Z' {
				return kb.hit("shift+"+strings.ToLower(key), action)
			}
			return false
		}
	}
	for _, f := range fallbacks {
		if key == f {
			return true
		}
	}
	return false
}

func formatPickerRow(prefix, title, desc string, innerW int) string {
	if desc == "" {
		return truncateToWidth(prefix+title, innerW)
	}
	base := prefix + title
	baseW := lipgloss.Width(base)
	descW := lipgloss.Width(desc)
	if baseW+2+descW <= innerW {
		gap := innerW - baseW - descW
		if gap < 2 {
			gap = 2
		}
		return base + strings.Repeat(" ", gap) + desc
	}
	// Allocate at least half the width to title and the remainder to desc.
	maxTitleW := maxInt(16, (innerW*3)/5)
	if baseW > maxTitleW {
		base = truncateToWidth(base, maxTitleW)
		baseW = lipgloss.Width(base)
	}
	rem := innerW - baseW - 2
	if rem < 4 {
		return truncateToWidth(base, innerW)
	}
	return base + "  " + truncateToWidth(desc, rem)
}

func buildModelPickerItems(models []rpc.ModelInfo, current *rpc.ModelInfo) []pickerItem {
	sorted := make([]rpc.ModelInfo, len(models))
	copy(sorted, models)
	sort.SliceStable(sorted, func(i, j int) bool {
		aCur := current != nil && current.Provider == sorted[i].Provider && current.ID == sorted[i].ID
		bCur := current != nil && current.Provider == sorted[j].Provider && current.ID == sorted[j].ID
		if aCur != bCur {
			return aCur
		}
		return sorted[i].Provider < sorted[j].Provider
	})
	items := make([]pickerItem, 0, len(sorted))
	for i := range sorted {
		m := sorted[i]
		prefix := ""
		if current != nil && current.Provider == m.Provider && current.ID == m.ID {
			prefix = "● "
		}
		title := prefix + m.Provider + "/" + m.ID
		var descParts []string
		if m.Name != "" && m.Name != m.ID {
			descParts = append(descParts, m.Name)
		}
		if m.ContextWindow > 0 {
			descParts = append(descParts, fmt.Sprintf("%dk ctx", m.ContextWindow/1000))
		}
		if m.Reasoning {
			descParts = append(descParts, "reasoning")
		}
		modelCopy := m
		items = append(items, pickerItem{
			id:        m.Provider + "/" + m.ID,
			title:     title,
			desc:      strings.Join(descParts, " · "),
			filterVal: modelSelectorSearchText(m),
			model:     &modelCopy,
		})
	}
	return items
}

// modelSelectorSearchText mirrors Pi Core's getModelSelectorSearchText.
func modelSelectorSearchText(m rpc.ModelInfo) string {
	s := m.Provider + " " + m.Provider + "/" + m.ID + " " + m.Provider + " " + m.ID
	if m.Name != "" {
		s += " " + m.Name
	}
	if m.Label != "" {
		s += " " + m.Label
	}
	return s
}

// modelScopedSearchText mirrors Pi Core's getModelSearchText.
func modelScopedSearchText(m rpc.ModelInfo) string {
	s := m.ID + " " + m.Provider + " " + m.Provider + "/" + m.ID + " " + m.Provider + " " + m.ID
	if m.Name != "" {
		s += " " + m.Name
	}
	if m.Label != "" {
		s += " " + m.Label
	}
	return s
}

// coreFuzzyFilterPickerItems ports Pi Core's fuzzyFilter (packages/tui/src/fuzzy.ts).
func coreFuzzyFilterPickerItems(items []pickerItem, query string, isModelSelector bool) []pickerItem {
	q := strings.TrimSpace(query)
	if q == "" {
		out := make([]pickerItem, len(items))
		copy(out, items)
		return out
	}
	tokens := strings.FieldsFunc(q, func(r rune) bool { return unicode.IsSpace(r) || r == '/' })
	if len(tokens) == 0 {
		out := make([]pickerItem, len(items))
		copy(out, items)
		return out
	}
	type scored struct {
		item  pickerItem
		score float64
	}
	var results []scored
	for _, it := range items {
		text := it.FilterValue()
		penalty := 0.0
		if it.model != nil {
			if isModelSelector {
				text = modelSelectorSearchText(*it.model)
			} else {
				text = modelScopedSearchText(*it.model)
			}
			penalty = float64(it.model.Rank) * 5.0
		}
		total := 0.0
		ok := true
		for _, tok := range tokens {
			m, sc := coreFuzzyMatch(tok, text)
			if !m {
				ok = false
				break
			}
			total += sc
		}
		if ok {
			results = append(results, scored{item: it, score: total + penalty})
		}
	}
	sort.SliceStable(results, func(i, j int) bool {
		return results[i].score < results[j].score
	})
	out := make([]pickerItem, len(results))
	for i, r := range results {
		out[i] = r.item
	}
	return out
}

func coreFuzzyMatch(query, text string) (bool, float64) {
	ql := strings.ToLower(query)
	tl := strings.ToLower(text)
	ok1, s1 := coreMatchQuery(ql, tl)
	a, b, swapped := splitAlphaNumericSwap(ql)
	if !swapped {
		return ok1, s1
	}
	ok2, s2 := coreMatchQuery(b+a, tl)
	if !ok2 {
		return ok1, s1
	}
	s2 += 5
	if ok1 && s1 <= s2 {
		return true, s1
	}
	return true, s2
}

func splitAlphaNumericSwap(s string) (string, string, bool) {
	if len(s) < 2 {
		return "", "", false
	}
	isLetter := func(c byte) bool { return c >= 'a' && c <= 'z' }
	isDigit := func(c byte) bool { return c >= '0' && c <= '9' }
	firstLetter := isLetter(s[0])
	firstDigit := isDigit(s[0])
	if !firstLetter && !firstDigit {
		return "", "", false
	}
	split := 0
	for split < len(s) && ((firstLetter && isLetter(s[split])) || (firstDigit && isDigit(s[split]))) {
		split++
	}
	if split == 0 || split == len(s) {
		return "", "", false
	}
	for i := split; i < len(s); i++ {
		if (firstLetter && !isDigit(s[i])) || (firstDigit && !isLetter(s[i])) {
			return "", "", false
		}
	}
	return s[:split], s[split:], true
}

func coreMatchQuery(ql, tl string) (bool, float64) {
	if len(ql) == 0 {
		return true, 0
	}
	if len(ql) > len(tl) {
		return false, 0
	}
	var pos []int
	if !coreAlignFrom(ql, tl, 0, &pos) {
		return false, 0
	}
	score := coreScorePositions(tl, pos)
	anchor := coreQueryAnchor(ql)
	for start := indexFrom(tl, anchor, pos[0]+1); start != -1; start = indexFrom(tl, anchor, start+1) {
		pos = pos[:0]
		if !coreAlignFrom(ql, tl, start, &pos) {
			break
		}
		if s := coreScorePositions(tl, pos); s < score {
			score = s
		}
	}
	if ql == tl {
		score -= 100
	}
	return true, score
}

func coreQueryAnchor(ql string) string {
	isLetter := func(c byte) bool { return c >= 'a' && c <= 'z' }
	isDigit := func(c byte) bool { return c >= '0' && c <= '9' }
	if len(ql) >= 2 && isLetter(ql[0]) && isLetter(ql[1]) {
		i := 2
		for i < len(ql) && isLetter(ql[i]) {
			i++
		}
		return ql[:i]
	}
	if len(ql) >= 2 && isDigit(ql[0]) && isDigit(ql[1]) {
		i := 2
		for i < len(ql) && isDigit(ql[i]) {
			i++
		}
		return ql[:i]
	}
	return ql
}

func indexFrom(s, sub string, from int) int {
	if from >= len(s) {
		return -1
	}
	idx := strings.Index(s[from:], sub)
	if idx < 0 {
		return -1
	}
	return from + idx
}

func coreAlignFrom(ql, tl string, start int, pos *[]int) bool {
	next := start
	for i := 0; i < len(ql); i++ {
		idx := strings.IndexByte(tl[next:], ql[i])
		if idx < 0 {
			return false
		}
		*pos = append(*pos, next+idx)
		next = next + idx + 1
	}
	return true
}

func coreScorePositions(tl string, pos []int) float64 {
	score := 0.0
	last := -1
	consec := 0
	for _, i := range pos {
		if last == i-1 {
			consec++
			score -= float64(consec * 5)
		} else {
			consec = 0
			if last >= 0 {
				score += float64((i - last - 1) * 2)
			}
		}
		if i == 0 || strings.ContainsRune(" \t\r\n-_./:", rune(tl[i-1])) {
			score -= 10
		}
		score += float64(i) * 0.1
		last = i
	}
	return score
}

func boolLabel(b bool) string {
	if b {
		return "true"
	}
	return "false"
}

func buildSettingsPickerItems(st rpc.SessionState, prefs localSettings) []pickerItem {
	steering := st.SteeringMode
	if steering == "" {
		steering = "one-at-a-time"
	}
	followUp := st.FollowUpMode
	if followUp == "" {
		followUp = "one-at-a-time"
	}
	resting := prefs.RestingMode
	if resting == "" {
		resting = restingSummary
	}
	dblEsc := prefs.DoubleEscapeAction
	if dblEsc == "" {
		dblEsc = doubleEscapeTree
	}
	cacheWarming := prefs.CacheWarmingMode
	if cacheWarming == "" {
		cacheWarming = "idle"
	}
	thinking := st.ThinkingLevel
	if thinking == "" {
		thinking = "none"
	}
	// Match Pi Core's SettingsSelectorComponent 35-item catalog and order.
	items := []pickerItem{
		{
			id:        "transcript-presentation",
			title:     "Transcript presentation",
			desc:      "compact",
			detail:    "Core-owned compact rows or renderer-owned legacy detail; exact exceptions stay in settings",
			filterVal: "transcript presentation compact legacy",
		},
		{
			id:        "auto-resize-images",
			title:     "Auto-resize images",
			desc:      "true",
			detail:    "Resize large images to 2000x2000 max for better model compatibility",
			filterVal: "auto-resize images",
		},
		{
			id:        "block-images",
			title:     "Block images",
			desc:      "false",
			detail:    "Prevent images from being sent to LLM providers",
			filterVal: "block images",
		},
		{
			id:        "skill-commands",
			title:     "Skill commands",
			desc:      "true",
			detail:    "Register skills as /skill:name commands",
			filterVal: "skill commands",
		},
		{
			id:        "show-hardware-cursor",
			title:     "Show hardware cursor",
			desc:      "false",
			detail:    "Use the terminal cursor instead of Pi's drawn cursor",
			filterVal: "show hardware cursor",
		},
		{
			id:        "editor-padding",
			title:     "Editor padding",
			desc:      "0",
			detail:    "Horizontal padding for input editor (0-3)",
			filterVal: "editor padding",
		},
		{
			id:        "output-padding",
			title:     "Output padding",
			desc:      "1",
			detail:    "Horizontal padding for messages, tool output, and command output",
			filterVal: "output padding",
		},
		{
			id:        "autocomplete-max-visible",
			title:     "Autocomplete max items",
			desc:      "5",
			detail:    "Max visible items in autocomplete dropdown (3-20)",
			filterVal: "autocomplete max items",
		},
		{
			id:        "clear-on-shrink",
			title:     "Clear on shrink",
			desc:      "false",
			detail:    "Clear empty rows when content shrinks (may cause flicker)",
			filterVal: "clear on shrink",
		},
		{
			id:        "terminal-progress",
			title:     "Terminal progress",
			desc:      "false",
			detail:    "Show OSC 9;4 progress indicators in the terminal tab bar",
			filterVal: "terminal progress",
		},
		{
			id:        "autoCompaction",
			title:     "Auto-compact",
			desc:      boolLabel(st.AutoCompactionEnabled),
			detail:    "Automatically compact context when it gets too large",
			filterVal: "auto-compact auto compaction",
			setting:   "autoCompaction",
		},
		{
			id:         "autoRetry",
			title:      "Auto-retry",
			desc:       boolLabel(st.AutoRetryEnabled),
			detail:     "Automatically retry failed requests with exponential backoff",
			filterVal:  "auto-retry auto retry",
			setting:    "autoRetry",
			searchOnly: true,
		},
		{
			id:        "steeringMode",
			title:     "Steering mode",
			desc:      steering,
			detail:    "Enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
			filterVal: "steering mode " + steering,
			setting:   "steeringMode",
		},
		{
			id:        "followUpMode",
			title:     "Follow-up mode",
			desc:      followUp,
			detail:    "Alt+Enter queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
			filterVal: "follow-up mode " + followUp,
			setting:   "followUpMode",
		},
		{
			id:        "transport",
			title:     "Transport",
			desc:      "sse",
			detail:    "Preferred transport for providers that support multiple transports",
			filterVal: "transport sse websocket",
		},
		{
			id:        "share-destination",
			title:     "Session share destination",
			desc:      "auto",
			detail:    "Where to upload sessions with /share (auto prefers Radius when authenticated, otherwise GitHub Gist)",
			filterVal: "session share destination",
		},
		{
			id:        "http-idle-timeout",
			title:     "HTTP idle timeout",
			desc:      "5 min",
			detail:    "Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
			filterVal: "http idle timeout",
		},
		{
			id:        "cache-warming-mode",
			title:     "Cache warming",
			desc:      cacheWarming,
			detail:    "off; streaming while the agent runs; idle also between runs while continuation stays profitable",
			filterVal: "cache warming " + cacheWarming,
		},
		{
			id:        "hideThinking",
			title:     "Hide thinking",
			desc:      boolLabel(prefs.HideThinking),
			detail:    "Hide thinking blocks in assistant responses",
			filterVal: "hide thinking block reasoning",
			setting:   "hideThinking",
		},
		{
			id:        "activityView",
			title:     "Activity view",
			desc:      resting,
			detail:    "Resting view for activity blocks: count summary, or first/last rows with an omitted count",
			filterVal: "activity view resting collapse everything core parity summary head tail",
			setting:   "activityView",
		},
		{
			id:        "mermaid-rendering",
			title:     "Mermaid diagrams",
			desc:      "final",
			detail:    "Render Mermaid code blocks as Unicode diagrams",
			filterVal: "mermaid diagrams",
		},
		{
			id:        "show-link-urls",
			title:     "Show link URLs",
			desc:      "false",
			detail:    "Print link targets after link text, also when the terminal makes links clickable",
			filterVal: "show link urls",
		},
		{
			id:        "collapse-changelog",
			title:     "Collapse changelog",
			desc:      "false",
			detail:    "Show condensed changelog after updates",
			filterVal: "collapse changelog",
		},
		{
			id:        "quietStartup",
			title:     "Quiet startup",
			desc:      boolLabel(prefs.QuietStartup),
			detail:    "Disable verbose printing at startup (header: keep only the startup header)",
			filterVal: "quiet startup welcome header",
			setting:   "quietStartup",
		},
		{
			id:        "default-project-trust",
			title:     "Default project trust",
			desc:      "Ask",
			detail:    "Fallback behavior when no extension or saved trust decision decides project trust",
			filterVal: "default project trust",
		},
		{
			id:        "doubleEscapeAction",
			title:     "Double-escape action",
			desc:      dblEsc,
			detail:    "Action when pressing Escape twice with empty editor",
			filterVal: "double-escape action double escape esc tree fork none",
			setting:   "doubleEscapeAction",
		},
		{
			id:        "tree-filter-mode",
			title:     "Tree filter mode",
			desc:      "default",
			detail:    "Default filter when opening /tree",
			filterVal: "tree filter mode",
		},
		{
			id:        "warnings",
			title:     "Warnings",
			desc:      "configure",
			detail:    "Enable or disable individual warnings",
			filterVal: "warnings",
		},
		{
			id:        "notices",
			title:     "Notices",
			desc:      "configure",
			detail:    "Notices about cache misses, cache warming, compaction costs and dropped reasoning",
			filterVal: "notices",
		},
		{
			id:        "model-thinking",
			title:     "Default thinking level per model",
			desc:      thinking,
			detail:    "Override the default thinking level for specific models. Shift+Tab cycles in-session.",
			filterVal: "default thinking level per model " + thinking,
			setting:   "thinkingLevel",
		},
		{
			id:        "tui-mode",
			title:     "TUI mode",
			desc:      "regular",
			detail:    "Interface layout; regular mode uses the terminal's normal scrollback",
			filterVal: "tui mode regular fullscreen",
		},
		{
			id:        "fullscreen-exit-output",
			title:     "Fullscreen exit output",
			desc:      "transcript",
			detail:    "Print the transcript or only a session resume hint when exiting fullscreen mode",
			filterVal: "fullscreen exit output",
		},
		{
			id:        "fullscreen-scrollbar",
			title:     "Fullscreen scrollbar",
			desc:      "auto",
			detail:    "Scrollbar behavior in fullscreen mode; has no effect in regular mode",
			filterVal: "fullscreen scrollbar",
		},
		{
			id:        "fullscreen-copy-on-select",
			title:     "Fullscreen copy on select",
			desc:      "true",
			detail:    "Automatically copy selected text in fullscreen mode; disable to copy selections with Ctrl+X",
			filterVal: "fullscreen copy on select",
		},
		{
			id:        "fullscreen-wheel-scroll-lines",
			title:     "Fullscreen wheel scrolling",
			desc:      "auto",
			detail:    "Lines per mouse-wheel event in fullscreen mode; 'auto' speeds up fast wheel spins where the terminal does not",
			filterVal: "fullscreen wheel scrolling",
		},
		{
			id:        "theme",
			title:     "Theme",
			desc:      "select...",
			detail:    "Color theme for the interface",
			filterVal: "theme colors appearance",
			setting:   "theme",
		},
		// Native-only opt-in setting: hidden from the unfiltered 35-item Core list
		// when using the default inline style, immediately surfaced when searched
		// or when modal mode is active.
		{
			id:         "pickerStyle",
			title:      "Picker style",
			desc:       prefs.PickerStyle,
			detail:     "Inline pickers replace the editor (Core default); modal draws a centered box",
			filterVal:  "picker style inline modal box",
			setting:    "pickerStyle",
			searchOnly: prefs.PickerStyle != pickerStyleModal,
		},
	}
	return items
}

func buildHistoryPickerItems(history []string) []pickerItem {
	items := make([]pickerItem, 0, len(history))
	for i := len(history) - 1; i >= 0; i-- {
		p := history[i]
		items = append(items, pickerItem{
			id:        fmt.Sprintf("h-%d", i),
			title:     firstLine(p),
			desc:      fmt.Sprintf("#%d", i+1),
			filterVal: p,
		})
	}
	return items
}

func formatSessionModified(t time.Time, fallback string) string {
	if t.IsZero() {
		return fallback
	}
	d := time.Since(t)
	switch {
	case d < time.Minute:
		return "just now"
	case d < time.Hour:
		return fmt.Sprintf("%dm ago", int(d.Minutes()))
	case d < 24*time.Hour:
		return fmt.Sprintf("%dh ago", int(d.Hours()))
	default:
		return t.Local().Format("Jan 02 15:04")
	}
}

// buildResumePickerItems lists sessions for /resume. In the all-folders scope
// each row also carries its project folder (home shown as ~), in both the
// visible description and the filter text.
func buildResumePickerItems(sessions []rpc.SessionInfo, scope resumeScope) []pickerItem {
	items := make([]pickerItem, 0, len(sessions))
	for i := range sessions {
		s := sessions[i]
		title := s.Name
		if title == "" {
			title = s.FirstMessage
		}
		if title == "" {
			title = s.LastMessage
		}
		if title == "" {
			title = s.ID
		}
		when := formatSessionModified(s.Modified, s.Timestamp)
		preview := s.LastMessage
		if preview == "" || preview == title {
			preview = s.FirstMessage
		}
		desc := when
		if preview != "" && preview != title {
			if desc != "" {
				desc += " · " + preview
			} else {
				desc = preview
			}
		}
		if desc == "" {
			desc = s.ID
		}
		filterVal := strings.Join([]string{s.Name, s.FirstMessage, s.LastMessage, s.ID, s.Timestamp}, " ")
		if scope == resumeScopeAll && s.Cwd != "" {
			cwd := shortenHomePath(s.Cwd)
			desc = cwd + " · " + desc
			filterVal += " " + cwd
		}
		sessCopy := s
		items = append(items, pickerItem{
			id:        s.Path,
			title:     title,
			desc:      desc,
			filterVal: filterVal,
			session:   &sessCopy,
		})
	}
	return items
}

// shortenHomePath replaces the user's home directory prefix with ~.
func shortenHomePath(path string) string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return path
	}
	if path == home {
		return "~"
	}
	if strings.HasPrefix(path, home+string(filepath.Separator)) {
		return "~" + path[len(home):]
	}
	return path
}

// buildThemePickerItems matches Pi Core's singleModeThemeItems: system, automatic,
// built-in themes (dark, light), discovered <agentDir>/themes/*.json themes, and
// any configured light/dark pair. The item id is the value stored in settings.json as "theme".
func buildThemePickerItems(agentDir, current string) []pickerItem {
	mark := func(id, desc string) string {
		if id == current {
			if desc == "" {
				return " · current"
			}
			return desc + " · current"
		}
		return desc
	}
	userNames := listUserThemeNames(agentDir)
	items := []pickerItem{
		{
			id:    "system",
			title: "system",
			desc:  mark("system", "Theme created from your terminal's colors"),
		},
		{
			id:    "light/dark",
			title: "automatic",
			desc:  mark("light/dark", "Use separate themes for light and dark terminal appearance"),
		},
	}
	for _, name := range builtinThemeNames {
		items = append(items, pickerItem{id: name, title: name, desc: mark(name, "")})
	}
	for _, name := range userNames {
		if isBuiltinThemeName(name) || name == "system" {
			continue
		}
		items = append(items, pickerItem{id: name, title: name, desc: mark(name, "")})
	}
	if _, _, ok := parseThemePair(current); ok && current != "light/dark" {
		items = append(items, pickerItem{id: current, title: current, desc: mark(current, "light/dark pair")})
	}
	return items
}

// highlightedID returns the id of the highlighted item, or "" when none is.
func (p *pickerOverlay) highlightedID() string {
	if p == nil || p.cursor < 0 || p.cursor >= len(p.filtered) {
		return ""
	}
	return p.filtered[p.cursor].id
}

// selectID moves the cursor onto the item with id, if it is listed.
func (p *pickerOverlay) selectID(id string) {
	for i, it := range p.filtered {
		if it.id == id {
			p.cursor = i
			p.ensureVisible()
			return
		}
	}
}

type resumeQueryToken struct {
	phrase bool
	value  string
}

type parsedResumeQuery struct {
	regexMode bool
	regex     *regexp.Regexp
	tokens    []resumeQueryToken
	invalid   bool
}

func parseResumeSearchQuery(query string) parsedResumeQuery {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return parsedResumeQuery{}
	}
	if strings.HasPrefix(trimmed, "re:") {
		pat := strings.TrimSpace(trimmed[3:])
		if pat == "" {
			return parsedResumeQuery{regexMode: true, invalid: true}
		}
		re, err := regexp.Compile("(?i)" + pat)
		if err != nil {
			return parsedResumeQuery{regexMode: true, invalid: true}
		}
		return parsedResumeQuery{regexMode: true, regex: re}
	}
	var tokens []resumeQueryToken
	var buf strings.Builder
	inQuote := false
	flush := func(phrase bool) {
		v := strings.TrimSpace(buf.String())
		buf.Reset()
		if v != "" {
			tokens = append(tokens, resumeQueryToken{phrase: phrase, value: v})
		}
	}
	for _, r := range trimmed {
		switch {
		case r == '"':
			if inQuote {
				flush(true)
				inQuote = false
			} else {
				flush(false)
				inQuote = true
			}
		case !inQuote && unicode.IsSpace(r):
			flush(false)
		default:
			buf.WriteRune(r)
		}
	}
	if inQuote {
		// Unbalanced quotes fall back to plain whitespace tokenization.
		fields := strings.Fields(trimmed)
		tokens = make([]resumeQueryToken, len(fields))
		for i, f := range fields {
			tokens[i] = resumeQueryToken{value: f}
		}
		return parsedResumeQuery{tokens: tokens}
	}
	flush(false)
	return parsedResumeQuery{tokens: tokens}
}

func normalizeResumeSpaceLower(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

func matchResumeItem(it pickerItem, parsed parsedResumeQuery) (bool, float64) {
	const (
		tierName  = 0.0
		tierText  = 1_000_000.0
		tierFuzzy = 2_000_000.0
	)
	var name, id, first, last, cwd, unreadable string
	if it.session != nil {
		name = it.session.Name
		id = it.session.ID
		first = it.session.FirstMessage
		last = it.session.LastMessage
		cwd = it.session.Cwd
		unreadable = it.session.Unreadable
	} else {
		name = it.title
		first = it.desc
	}
	if parsed.regexMode {
		if parsed.regex == nil {
			return false, 0
		}
		if name != "" && parsed.regex.MatchString(name) {
			return true, tierName
		}
		for _, field := range []string{id, first, last, cwd, unreadable, it.FilterValue()} {
			if field != "" && parsed.regex.MatchString(field) {
				return true, tierText
			}
		}
		return false, 0
	}
	total := 0.0
	for _, tok := range parsed.tokens {
		if tok.phrase {
			p := normalizeResumeSpaceLower(tok.value)
			if p == "" {
				continue
			}
			nLower := normalizeResumeSpaceLower(name)
			if strings.Contains(nLower, p) {
				_, sc := coreFuzzyMatch(p, nLower)
				total += tierName + sc
				continue
			}
			matched := false
			for _, field := range []string{id, first, last, cwd, unreadable, it.FilterValue()} {
				if strings.Contains(normalizeResumeSpaceLower(field), p) {
					matched = true
					break
				}
			}
			if !matched {
				return false, 0
			}
			total += tierText
			continue
		}
		vLower := strings.ToLower(tok.value)
		nLower := strings.ToLower(name)
		if nLower != "" && strings.Contains(nLower, vLower) {
			_, sc := coreFuzzyMatch(vLower, nLower)
			total += tierName + sc
			continue
		}
		lit := false
		for _, field := range []string{id, first, last, cwd, unreadable, it.FilterValue()} {
			if field != "" && strings.Contains(strings.ToLower(field), vLower) {
				lit = true
				break
			}
		}
		if lit {
			total += tierText
			continue
		}
		bestOK := false
		bestScore := 0.0
		for _, field := range []string{name, cwd} {
			if field == "" {
				continue
			}
			if ok, sc := coreFuzzyMatch(tok.value, field); ok && (!bestOK || sc < bestScore) {
				bestOK = true
				bestScore = sc
			}
		}
		if !bestOK {
			return false, 0
		}
		total += tierFuzzy + bestScore
	}
	return true, total
}

func resumeItemModified(it pickerItem) time.Time {
	if it.session != nil {
		return it.session.Modified
	}
	return time.Time{}
}

func filterAndSortResumeItems(items []pickerItem, query string, mode resumeSortMode, namedOnly bool) []pickerItem {
	var base []pickerItem
	for _, it := range items {
		if namedOnly && (it.session == nil || strings.TrimSpace(it.session.Name) == "") {
			continue
		}
		base = append(base, it)
	}
	if query == "" {
		out := make([]pickerItem, len(base))
		copy(out, base)
		if mode == resumeSortRecent || mode == resumeSortRelevance {
			sort.SliceStable(out, func(i, j int) bool {
				ti, tj := resumeItemModified(out[i]), resumeItemModified(out[j])
				return ti.After(tj)
			})
		}
		return out
	}
	parsed := parseResumeSearchQuery(query)
	if parsed.invalid {
		return nil
	}
	type scored struct {
		item  pickerItem
		score float64
	}
	var matches []scored
	for _, it := range base {
		if ok, sc := matchResumeItem(it, parsed); ok {
			matches = append(matches, scored{item: it, score: sc})
		}
	}
	if mode == resumeSortRecent {
		sort.SliceStable(matches, func(i, j int) bool {
			return resumeItemModified(matches[i].item).After(resumeItemModified(matches[j].item))
		})
	} else {
		// Both threaded (with query) and relevance sort by match score, tie-breaking by modified desc.
		sort.SliceStable(matches, func(i, j int) bool {
			if matches[i].score != matches[j].score {
				return matches[i].score < matches[j].score
			}
			return resumeItemModified(matches[i].item).After(resumeItemModified(matches[j].item))
		})
	}
	out := make([]pickerItem, len(matches))
	for i, m := range matches {
		out[i] = m.item
	}
	return out
}
