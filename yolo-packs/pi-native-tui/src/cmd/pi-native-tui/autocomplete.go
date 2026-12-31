package main

import (
	"fmt"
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
		{Name: "settings", Description: "Open settings menu", Source: "builtin"},
		{Name: "model", Description: "<provider/model> — Select model (opens selector UI)", Source: "builtin"},
		{Name: "tree", Description: "Navigate session tree (switch branches)", Source: "builtin"},
		{Name: "thinking", Description: "<level> — Set thinking level", Source: "builtin"},
		{Name: "context-limit", Description: "<tokens|model> — Set this session's context ceiling for auto-compaction", Source: "builtin"},
		{Name: "scoped-models", Description: "Enable/disable models for Ctrl+P cycling", Source: "builtin"},
		{Name: "export", Description: "Export session (HTML default, or specify path: .html/.jsonl)", Source: "builtin"},
		{Name: "import", Description: "Import a JSONL session, preserving its ID and working directory", Source: "builtin"},
		{Name: "share", Description: "Share session via a Radius artifact or a GitHub gist", Source: "builtin"},
		{Name: "bug", Description: "<description> — Report a bug to the Pi developers", Source: "builtin"},
		{Name: "copy", Description: "Copy last agent message to clipboard", Source: "builtin"},
		{Name: "name", Description: "Set session display name", Source: "builtin"},
		{Name: "session", Description: "Show session info and stats", Source: "builtin"},
		{Name: "changelog", Description: "Show changelog entries", Source: "builtin"},
		{Name: "hotkeys", Description: "Show all keyboard shortcuts", Source: "builtin"},
		{Name: "fork", Description: "Create a new fork from a previous user message", Source: "builtin"},
		{Name: "clone", Description: "Duplicate the current session at the current position", Source: "builtin"},
		{Name: "trust", Description: "Save project trust decision for future sessions", Source: "builtin"},
		{Name: "login", Description: "<provider> — Configure provider authentication", Source: "builtin"},
		{Name: "logout", Description: "Remove provider authentication", Source: "builtin"},
		{Name: "new", Description: "Start a new session", Source: "builtin"},
		{Name: "compact", Description: "Manually compact the session context", Source: "builtin"},
		{Name: "resume", Description: "Resume another session", Source: "builtin"},
		{Name: "history", Description: "[more|all|reset] — Load, expand, or reset older transcript history in the live view", Source: "builtin"},
		{Name: "reload", Description: "Reload keybindings, extensions, skills, prompts, themes, and context files", Source: "builtin"},
		{Name: "quit", Description: "Quit pi", Source: "builtin"},
		// Native-only commands kept searchable once the user types a prefix after "/".
		{Name: "theme", Description: "Choose a color theme", Source: "native"},
		{Name: "search", Description: "Search the transcript", Source: "native"},
		{Name: "abort", Description: "Abort active turn", Source: "native"},
		{Name: "clear", Description: "Clear local editor", Source: "native"},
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
		if query == "" && c.Source == "native" {
			continue
		}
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
				Label:      c.Name,
				Detail:     c.Description,
				InsertText: "/" + c.Name,
			})
		}
	}
	if query != "" {
		sort.SliceStable(matched, func(i, j int) bool {
			li := strings.ToLower(matched[i].Label)
			lj := strings.ToLower(matched[j].Label)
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
	}
	return matched
}

func walkWorkspaceFiles(rootDir string) []string {
	if rootDir == "" {
		return nil
	}
	const maxWalkEntries = 50000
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
		paths = append(paths, filepath.ToSlash(rel))
		return nil
	})
	sort.Strings(paths)
	return paths
}

func filterFilePaths(files []string, query string, limit int) []completionItem {
	var paths []string
	for _, rel := range files {
		if query == "" || fuzzyMatch(query, rel) {
			paths = append(paths, rel)
			if limit > 0 && len(paths) >= limit {
				break
			}
		}
	}
	items := make([]completionItem, 0, len(paths))
	for _, p := range paths {
		items = append(items, completionItem{
			Label:      filepath.Base(p),
			Detail:     p,
			InsertText: "@" + p + " ",
		})
	}
	return items
}

func matchFilePaths(query, rootDir string, limit int) []completionItem {
	return filterFilePaths(walkWorkspaceFiles(rootDir), query, limit)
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

const autocompleteMaxVisible = 5

func autocompleteInlineRowCount(ac autocompleteState) int {
	if !ac.Active || len(ac.Items) == 0 {
		return 0
	}
	shown := minInt(len(ac.Items), autocompleteMaxVisible)
	if len(ac.Items) > autocompleteMaxVisible {
		shown++
	}
	return shown
}

// renderInlineAutocompleteLines mirrors Pi Core's Editor + SelectList autocomplete
// rendered inline immediately below the bottom editor border.
func renderInlineAutocompleteLines(ac autocompleteState, cols int, pal ThemePalette) []string {
	if !ac.Active || len(ac.Items) == 0 {
		return nil
	}
	total := len(ac.Items)
	sel := minInt(maxInt(0, ac.Selected), total-1)
	start, end := inlineWindow(total, sel, autocompleteMaxVisible)

	minCol, maxCol := 32, 32
	if ac.Mode == completionSlash {
		minCol, maxCol = 12, 32
	}
	widest := 0
	for _, it := range ac.Items {
		if w := lipgloss.Width(it.Label) + 2; w > widest {
			widest = w
		}
	}
	primaryCol := minInt(maxCol, maxInt(minCol, widest))

	out := make([]string, 0, end-start+1)
	for i := start; i < end; i++ {
		it := ac.Items[i]
		selected := i == sel
		prefix := "  "
		if selected {
			prefix = "→ "
		}
		desc := strings.Join(strings.Fields(it.Detail), " ")
		var line string
		if desc != "" && cols > 40 {
			maxPrimary := maxInt(1, minInt(primaryCol-2, cols-4-2))
			truncLabel := truncateToWidth(it.Label, maxPrimary)
			pad := maxInt(1, primaryCol-lipgloss.Width(truncLabel))
			rem := cols - 2 - lipgloss.Width(truncLabel) - pad - 1
			if rem > 10 {
				truncDesc := truncateToWidth(desc, rem)
				if selected {
					line = inlineAccent(pal, prefix+truncLabel+strings.Repeat(" ", pad)+truncDesc)
				} else {
					line = prefix + truncLabel + inlineMuted(pal, strings.Repeat(" ", pad)+truncDesc)
				}
			}
		}
		if line == "" {
			truncLabel := truncateToWidth(it.Label, maxInt(1, cols-4))
			if selected {
				line = inlineAccent(pal, prefix+truncLabel)
			} else {
				line = prefix + truncLabel
			}
		}
		out = append(out, line)
	}
	if start > 0 || end < total {
		out = append(out, inlineMuted(pal, fmt.Sprintf("  (%d/%d)", sel+1, total)))
	}
	return out
}
