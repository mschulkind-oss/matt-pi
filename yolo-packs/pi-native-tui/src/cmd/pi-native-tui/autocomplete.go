package main

import (
	"io/fs"
	"path/filepath"
	"sort"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

type completionMode byte

const (
	completionNone  completionMode = 0
	completionSlash completionMode = '/'
	completionAt    completionMode = '@'
)

type completionItem struct {
	Label      string
	Detail     string
	InsertText string
}

type autocompleteState struct {
	Active   bool
	Mode     completionMode
	Prefix   string
	Items    []completionItem
	Selected int
}

func builtinSlashCommands() []rpc.SlashCommandInfo {
	return []rpc.SlashCommandInfo{
		{Name: "model", Description: "Switch active model", Source: "builtin"},
		{Name: "settings", Description: "Toggle thinking, steering, compaction, retry", Source: "builtin"},
		{Name: "thinking", Description: "Set thinking level, or pick one", Source: "builtin"},
		{Name: "theme", Description: "Choose a color theme", Source: "builtin"},
		{Name: "scoped-models", Description: "Choose models for Ctrl+P cycling", Source: "builtin"},
		{Name: "resume", Description: "Resume a previous session", Source: "builtin"},
		{Name: "new", Description: "Start a new session", Source: "builtin"},
		{Name: "compact", Description: "Compact conversation context", Source: "builtin"},
		{Name: "search", Description: "Search the transcript", Source: "builtin"},
		{Name: "abort", Description: "Abort active turn", Source: "builtin"},
		{Name: "clear", Description: "Clear local editor", Source: "builtin"},
		{Name: "copy", Description: "Copy last assistant message to clipboard", Source: "builtin"},
		{Name: "name", Description: "Set the session name", Source: "builtin"},
		{Name: "session", Description: "Show session stats and token usage", Source: "builtin"},
		{Name: "export", Description: "Export session to HTML", Source: "builtin"},
		{Name: "tree", Description: "Browse the session tree (read-only)", Source: "builtin"},
		{Name: "fork", Description: "Fork a new session from a prior user message", Source: "builtin"},
		{Name: "clone", Description: "Clone the current session branch", Source: "builtin"},
		{Name: "quit", Description: "Quit pi-native-tui", Source: "builtin"},
		{Name: "hotkeys", Description: "Show keyboard shortcuts", Source: "builtin"},
		{Name: "history", Description: "Browse and recall prompt history", Source: "builtin"},
		{Name: "reload", Description: "Reload theme, keybindings, and session state", Source: "builtin"},
	}
}

func computeAutocomplete(text string, remoteCmds []rpc.SlashCommandInfo, workspaceDir string) autocompleteState {
	if text == "" {
		return autocompleteState{}
	}

	// '/' command completion when editor starts with '/' and has no whitespace/newlines yet.
	if strings.HasPrefix(text, "/") && !strings.ContainsAny(text, " \t\r\n") {
		query := text[1:]
		items := matchSlashCommands(query, remoteCmds)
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

	// '@' file path completion on the trailing whitespace-delimited token.
	if token, ok := trailingAtToken(text); ok {
		query := token[1:]
		items := matchFilePaths(query, workspaceDir, 50)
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

func trailingAtToken(text string) (string, bool) {
	lastSep := strings.LastIndexAny(text, " \t\r\n")
	token := text[lastSep+1:]
	if strings.HasPrefix(token, "@") {
		return token, true
	}
	return "", false
}

func matchSlashCommands(query string, remoteCmds []rpc.SlashCommandInfo) []completionItem {
	seen := make(map[string]struct{})
	var all []rpc.SlashCommandInfo
	for _, c := range builtinSlashCommands() {
		seen[c.Name] = struct{}{}
		all = append(all, c)
	}
	for _, c := range remoteCmds {
		if _, exists := seen[c.Name]; exists {
			continue
		}
		seen[c.Name] = struct{}{}
		all = append(all, c)
	}

	var matched []completionItem
	qLower := strings.ToLower(query)
	for _, c := range all {
		nameLower := strings.ToLower(c.Name)
		shortName := strings.TrimPrefix(nameLower, "skill:")
		if query == "" || fuzzyMatch(qLower, nameLower) || fuzzyMatch(qLower, shortName) {
			matched = append(matched, completionItem{
				Label:      "/" + c.Name,
				Detail:     c.Description,
				InsertText: "/" + c.Name,
			})
		}
	}
	sort.SliceStable(matched, func(i, j int) bool {
		li := strings.ToLower(strings.TrimPrefix(matched[i].Label, "/"))
		lj := strings.ToLower(strings.TrimPrefix(matched[j].Label, "/"))
		si := strings.TrimPrefix(li, "skill:")
		sj := strings.TrimPrefix(lj, "skill:")
		rank := func(full, short string) int {
			switch {
			case full == qLower || short == qLower:
				return 0
			case strings.HasPrefix(full, qLower) || strings.HasPrefix(short, qLower):
				return 1
			case strings.Contains(full, qLower) || strings.Contains(short, qLower):
				return 2
			default:
				return 3
			}
		}
		ri, rj := rank(li, si), rank(lj, sj)
		if ri != rj {
			return ri < rj
		}
		return matched[i].Label < matched[j].Label
	})
	return matched
}

func matchFilePaths(query, rootDir string, limit int) []completionItem {
	if rootDir == "" {
		return nil
	}
	const maxWalkEntries = 600
	walked := 0
	var paths []string
	_ = filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".git" || name == "node_modules" || name == "vendor" || name == ".tillr" || name == ".yolo" {
				return filepath.SkipDir
			}
			return nil
		}
		walked++
		if walked > maxWalkEntries {
			return fs.SkipAll
		}
		rel, err := filepath.Rel(rootDir, path)
		if err != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		if query == "" || fuzzyMatch(query, rel) {
			paths = append(paths, rel)
			if len(paths) >= limit {
				return fs.SkipAll
			}
		}
		return nil
	})
	sort.Strings(paths)
	items := make([]completionItem, 0, len(paths))
	for _, p := range paths {
		items = append(items, completionItem{
			Label:      "@" + p,
			InsertText: "@" + p + " ",
		})
	}
	return items
}

// fuzzyMatch reports whether all runes of query appear in order inside target (case-insensitive).
func fuzzyMatch(query, target string) bool {
	if query == "" {
		return true
	}
	qr := []rune(strings.ToLower(query))
	tr := []rune(strings.ToLower(target))
	qi := 0
	for _, r := range tr {
		if r == qr[qi] {
			qi++
			if qi == len(qr) {
				return true
			}
		}
	}
	return false
}

func applyCompletion(editorText string, ac autocompleteState) string {
	if !ac.Active || len(ac.Items) == 0 {
		return editorText
	}
	idx := minInt(maxInt(0, ac.Selected), len(ac.Items)-1)
	item := ac.Items[idx]
	switch ac.Mode {
	case completionSlash:
		return item.InsertText
	case completionAt:
		if strings.HasSuffix(editorText, ac.Prefix) {
			return strings.TrimSuffix(editorText, ac.Prefix) + item.InsertText
		}
		return editorText + item.InsertText
	default:
		return editorText
	}
}

func renderAutocompletePopup(ac autocompleteState, maxWidth int, pal ThemePalette) string {
	if !ac.Active || len(ac.Items) == 0 {
		return ""
	}
	const maxVisible = 6
	total := len(ac.Items)
	sel := minInt(maxInt(0, ac.Selected), total-1)

	start := 0
	if sel >= maxVisible {
		start = sel - maxVisible + 1
	}
	end := minInt(total, start+maxVisible)

	innerW := minInt(maxInt(24, maxWidth-4), 72)
	selStyle := lipgloss.NewStyle().Background(pal.SelectionBg).Foreground(pal.SelectionFg)
	labelStyle := lipgloss.NewStyle().Foreground(pal.AccentFg)
	detailStyle := lipgloss.NewStyle().Foreground(pal.MutedFg)

	rows := make([]string, 0, end-start)
	for i := start; i < end; i++ {
		it := ac.Items[i]
		line := it.Label
		if it.Detail != "" {
			line += "  " + it.Detail
		}
		line = truncateToWidth(line, innerW)
		if i == sel {
			rows = append(rows, selStyle.Render(line))
		} else if it.Detail != "" {
			lPart := labelStyle.Render(it.Label)
			dPart := detailStyle.Render("  " + it.Detail)
			rows = append(rows, truncateToWidth(lPart+dPart, innerW))
		} else {
			rows = append(rows, labelStyle.Render(line))
		}
	}

	return lipgloss.NewStyle().
		Border(lipgloss.RoundedBorder()).
		BorderForeground(pal.BorderFg).
		Padding(0, 1).
		Render(strings.Join(rows, "\n"))
}
