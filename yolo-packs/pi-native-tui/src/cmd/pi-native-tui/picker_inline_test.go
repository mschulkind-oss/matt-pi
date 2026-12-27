package main

import (
	"fmt"
	"image/color"
	"strings"
	"testing"

	"charm.land/lipgloss/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

const (
	wantRule = "─" // a full-width rule
	wantRow  = "*" // a list row: any nonblank text
)

func inlineModels(n int) []rpc.ModelInfo {
	models := make([]rpc.ModelInfo, n)
	for i := range models {
		models[i] = rpc.ModelInfo{Provider: "prov", ID: fmt.Sprintf("model-%02d", i), Name: fmt.Sprintf("Model %02d", i)}
	}
	return models
}

// inlineTestPicker builds each picker the way app.go does, with n rows where the count is free.
func inlineTestPicker(t *testing.T, kind pickerKind, n int) *pickerOverlay {
	t.Helper()
	models := inlineModels(n)
	switch kind {
	case pickerModel:
		return newPickerOverlay(kind, "Select Model", buildModelPickerItems(models, &models[0]), 100, 40, true)
	case pickerScopedModels:
		return newPickerOverlay(kind, "Scoped Models", buildScopedModelPickerItems(models, []string{"prov/model-00"}), 100, 40, true)
	case pickerSettings:
		return newPickerOverlay(kind, "Settings", buildSettingsPickerItems(rpc.SessionState{}, defaultLocalSettings()), 100, 40, true)
	case pickerThinking:
		return newPickerOverlay(kind, "Thinking Level", buildThinkingPickerItems([]string{"off", "low", "high"}, "off"), 100, 40, true)
	case pickerTheme:
		return newPickerOverlay(kind, "Select Theme", []pickerItem{
			{id: "dark", title: "dark", desc: "built-in · current"}, {id: "light", title: "light", desc: "built-in"},
		}, 100, 40, true)
	case pickerResume:
		p := newResumeTestPicker("")
		p.SetSize(100, 40)
		return p
	case pickerTree:
		p := newTreePicker(&sessionTreeState{nodes: []rpc.SessionTreeNode{treeMsg("u1", "user", "only", "2024-05-01T10:00:00Z")}, leafID: "u1"})
		p.SetSize(100, 40)
		return p
	case pickerFork:
		msgs := make([]rpc.ForkMessage, n)
		for i := range msgs {
			msgs[i] = rpc.ForkMessage{EntryID: fmt.Sprintf("e%d", i), Text: fmt.Sprintf("message %02d", i)}
		}
		return newPickerOverlay(kind, "Fork from Message", buildForkPickerItems(msgs), 100, 40, true)
	case pickerHistory:
		hist := make([]string, n)
		for i := range hist {
			hist[i] = fmt.Sprintf("prompt %02d", i)
		}
		return newPickerOverlay(kind, "Prompt History", buildHistoryPickerItems(hist), 100, 40, true)
	}
	t.Fatalf("unknown picker kind %q", kind)
	return nil
}

func plainInline(p *pickerOverlay, cols, rows, maxLines int) []string {
	lines := p.InlineLines(DefaultPalette(true), cols, rows, maxLines)
	for i := range lines {
		lines[i] = strings.TrimRight(stripTestANSI(lines[i]), " ")
	}
	return lines
}

// TestInlinePickersCopyCoreLayout checks each picker's line order against its Core component at 100 by 40.
// The expected lines follow the Core source: a blank Spacer(1) sits between every block of the component.
func TestInlinePickersCopyCoreLayout(t *testing.T) {
	rule := strings.Repeat("─", 100)
	cases := []struct {
		kind pickerKind
		want []string
	}{
		{pickerModel, []string{wantRule, "", "Only showing models from configured providers.", "", "> ", "", "→ ✓ ", "    ", "", "  Model catalogs refreshed.", "", "  Enter", wantRule}},
		{pickerScopedModels, []string{wantRule, "", "Model Configuration", "Session-only.", "", "> ", "", "→ ✓ ", "    ", "", "  Model Name: Model 00", "", "  Model catalogs refreshed.", "  Enter", wantRule}},
		{pickerSettings, []string{wantRule, "> ", "", "→ Transcript presentation", wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, wantRow, "  (1/35)", "", "  Core-owned compact rows", "", "  Type to search", wantRule}},
		{pickerThinking, []string{wantRule, "", "Thinking Level", "", "Shift+Tab cycles thinking levels in-session", "", "> ", "", "→ ✓ off", "    low", "    high", "", "  Enter", wantRule}},
		{pickerTheme, []string{wantRule, "Theme", "", "Select a theme", "", "→ ✓ dark", "    light", "", "  enter", wantRule}},
		{pickerResume, []string{"", wantRule, "", "Resume Session (Current Folder)", "tab scope", "ctrl+s sort", "", "> ", "", "› Alpha work", wantRow, wantRow, "", wantRule}},
		{pickerTree, []string{"", wantRule, "   Session Tree", "  ↑/↓ move", "  filters", "  Type to search:", wantRule, "", "› ", "  (1/1)", "", wantRule}},
		{pickerFork, []string{"", " Fork from Message", " Select a user message to copy the active path up to that point into a new session", "", wantRule, "", "› message 00", "  Message 1 of 2", "", "  message 01", "  Message 2 of 2", "", "", wantRule}},
		{pickerHistory, []string{wantRule, "", "Prompt History", "", "> ", "", "→ prompt 01", "  prompt 00", "", "  Enter", wantRule}},
	}
	for _, tc := range cases {
		t.Run(string(tc.kind), func(t *testing.T) {
			got := plainInline(inlineTestPicker(t, tc.kind, 2), 100, 40, 38)
			ok := len(got) == len(tc.want)
			for i := 0; ok && i < len(got); i++ {
				switch tc.want[i] {
				case wantRule:
					ok = got[i] == rule
				case "":
					ok = got[i] == ""
				case wantRow:
					ok = got[i] != "" && got[i] != rule
				default:
					ok = strings.HasPrefix(got[i]+" ", tc.want[i])
				}
				if !ok {
					t.Errorf("line %d = %q, want %q", i, got[i], tc.want[i])
				}
			}
			if !ok {
				t.Fatalf("got %d lines, want %d:\n%s", len(got), len(tc.want), strings.Join(got, "\n"))
			}
		})
	}
}

func TestInlinePickerRuleColors(t *testing.T) {
	pal := DefaultPalette(true)
	pal.EditorBorderFg, pal.BorderFg, pal.AccentFg = lipgloss.Color("#010101"), lipgloss.Color("#020202"), lipgloss.Color("#030303")
	for kind, want := range map[pickerKind]color.Color{pickerModel: pal.EditorBorderFg, pickerTree: pal.EditorBorderFg, pickerResume: pal.AccentFg} {
		rule := lipgloss.NewStyle().Foreground(want).Render(strings.Repeat("─", 100))
		if got := inlineTestPicker(t, kind, 2).InlineLines(pal, 100, 40, 38); !strings.Contains(strings.Join(got, "\n"), rule) {
			t.Errorf("%s: no rule in the component's color", kind)
		}
	}
}

func TestInlinePickerRowLimits(t *testing.T) {
	for kind, limit := range map[pickerKind]int{pickerModel: 10, pickerScopedModels: 8, pickerFork: 10, pickerHistory: 10} {
		p := inlineTestPicker(t, kind, 30)
		p.cursor = 15
		joined := strings.Join(plainInline(p, 100, 60, 58), "\n")
		rows := 0
		for i := 0; i < 30; i++ {
			for _, name := range []string{"Model %02d ", "model-%02d [prov]", "message %02d", "prompt %02d"} {
				if kind == pickerModel && name == "model-%02d [prov]" {
					continue
				}
				if kind == pickerScopedModels && name == "Model %02d " {
					continue
				}
				if strings.Contains(joined, fmt.Sprintf(name, i)) {
					rows++
				}
			}
		}
		if rows != limit || !strings.Contains(joined, "  (16/30)") {
			t.Errorf("%s: %d rows shown, want %d with a (16/30) line:\n%s", kind, rows, limit, joined)
		}
	}
}

func TestInlinePickersShrinkRowsBeforeBlankLines(t *testing.T) {
	for _, kind := range []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerTheme, pickerResume, pickerTree, pickerFork, pickerHistory} {
		p := inlineTestPicker(t, kind, 30)
		p.cursor = len(p.filtered) - 1
		full := plainInline(p, 100, 40, 38)
		if len(full) < 9 {
			t.Fatalf("%s: only %d lines at full size", kind, len(full))
		}
		blanks := func(lines []string) (n int) {
			for _, l := range lines {
				if l == "" {
					n++
				}
			}
			return n
		}
		for budget := len(full); budget >= 9; budget-- {
			got := plainInline(p, 100, 40, budget)
			joined := strings.Join(got, "\n")
			if len(got) > budget {
				t.Fatalf("%s: %d lines for a budget of %d", kind, len(got), budget)
			}
			if !strings.Contains(joined, "→ ") && !strings.Contains(joined, "› ") {
				t.Fatalf("%s: selected row hidden at budget %d:\n%s", kind, budget, joined)
			}
			// One line below full size, a list with rows to spare gives up a row, not a blank line.
			if kind == pickerModel && budget == len(full)-1 && blanks(got) != blanks(full) {
				t.Fatalf("a blank line went before the row list shrank:\n%s", joined)
			}
		}
	}
}

// TestInlinePickerRenameAndLabelEdit checks that the two input modes replace the body where Core puts them.
func TestInlinePickerRenameAndLabelEdit(t *testing.T) {
	rename := newResumeTestPicker("")
	rename.renaming = true
	rename.renameInput = "New name"
	got := plainInline(rename, 100, 40, 38)
	full := strings.Repeat("─", 100)
	want := []string{"", full, "", " Rename Session", "", "> New name", "", " enter to save · escape/ctrl+c to cancel", "", full}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("rename body:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	label := inlineTestPicker(t, pickerTree, 1)
	label.labelEditing = true
	label.labelInput = "checkpoint"
	joined := strings.Join(plainInline(label, 100, 40, 38), "\n")
	for _, need := range []string{"  Label (empty to remove):", "  > checkpoint", "  enter save  escape/ctrl+c cancel"} {
		if !strings.Contains(joined, need) {
			t.Errorf("label editing lacks %q:\n%s", need, joined)
		}
	}
	if strings.Contains(joined, "(1/1)") {
		t.Errorf("label editing should replace the list, but the count line shows:\n%s", joined)
	}
}

// TestInlinePickerDeleteConfirmation checks that the delete prompt takes the first /resume key line.
func TestInlinePickerDeleteConfirmation(t *testing.T) {
	p := newResumeTestPicker("")
	p.confirmDelete = "/s/a.jsonl"
	joined := strings.Join(plainInline(p, 100, 40, 38), "\n")
	if !strings.Contains(joined, "Delete session? enter confirm · escape/ctrl+c cancel") {
		t.Errorf("no delete confirmation line:\n%s", joined)
	}
	if strings.Contains(joined, "tab scope") {
		t.Errorf("the delete prompt should replace the first key line:\n%s", joined)
	}
}

// TestInlinePickerEmptyLists checks the empty-list words of each Core component.
func TestInlinePickerEmptyLists(t *testing.T) {
	resume := newPickerOverlay(pickerResume, "Resume Session", nil, 100, 40, true)
	if joined := strings.Join(plainInline(resume, 100, 40, 38), "\n"); !strings.Contains(joined, "  No sessions in current folder. Press tab to view all.") {
		t.Errorf("empty /resume:\n%s", joined)
	}

	model := inlineTestPicker(t, pickerModel, 2)
	model.query = "no such model"
	model.applyFilter()
	if joined := strings.Join(plainInline(model, 100, 40, 38), "\n"); !strings.Contains(joined, "  No matching models") {
		t.Errorf("no-match /model:\n%s", joined)
	}

	tree := newTreePicker(&sessionTreeState{leafID: ""})
	tree.SetSize(100, 40)
	if joined := strings.Join(plainInline(tree, 100, 40, 38), "\n"); !strings.Contains(joined, "  No entries found") || !strings.Contains(joined, "  (0/0)") {
		t.Errorf("empty /tree:\n%s", joined)
	}
}

// TestInlineTreeStatusLabels checks that the filter mode shows in the count line, as Core shows it.
func TestInlineTreeStatusLabels(t *testing.T) {
	p := inlineTestPicker(t, pickerTree, 1)
	p.tree.mode = treeFilterNoTools
	p.tree.showLabelTimes = true
	joined := strings.Join(plainInline(p, 100, 40, 38), "\n")
	if !strings.Contains(joined, "  (1/1) [no-tools] [+label time]") {
		t.Errorf("count line lacks the filter labels:\n%s", joined)
	}
}

// TestInlineNeverExceedsBudget checks a budget below the Core layout's minimum, where the selected row must still show.
func TestInlineNeverExceedsBudget(t *testing.T) {
	for _, kind := range []pickerKind{pickerModel, pickerScopedModels, pickerSettings, pickerThinking, pickerTheme, pickerResume, pickerTree, pickerFork, pickerHistory} {
		p := inlineTestPicker(t, kind, 30)
		p.cursor = minInt(5, len(p.filtered)-1) // the /tree fixture holds one row
		for budget := 1; budget <= 8; budget++ {
			got := plainInline(p, 100, 40, budget)
			joined := strings.Join(got, "\n")
			if len(got) > budget {
				t.Fatalf("%s: %d lines for a budget of %d", kind, len(got), budget)
			}
			if !strings.Contains(joined, "→ ") && !strings.Contains(joined, "› ") {
				t.Fatalf("%s: selected row hidden at budget %d:\n%s", kind, budget, joined)
			}
		}
	}
}

// inlineBranchedTree is root, then branch A and branch B, with the leaf under B.
func inlineBranchedTree() *sessionTreeState {
	leaf := treeMsg("leaf", "user", "leaf", "2024-05-01T10:03:00Z")
	b := treeMsg("b", "assistant", "branch B", "2024-05-01T10:02:00Z")
	b.Children = []rpc.SessionTreeNode{leaf}
	a := treeMsg("a", "assistant", "branch A", "2024-05-01T10:01:00Z")
	root := treeMsg("root", "user", "root", "2024-05-01T10:00:00Z")
	root.Children = []rpc.SessionTreeNode{a, b}
	return &sessionTreeState{nodes: []rpc.SessionTreeNode{root}, leafID: "leaf"}
}

// TestInlineTreeMarksActivePath follows Core: "• " goes on every entry from root to leaf, after the connector and fold glyph, and off-path rows have no marker slot.
func TestInlineTreeMarksActivePath(t *testing.T) {
	p := newTreePicker(inlineBranchedTree())
	got := plainInline(p, 100, 40, 38)
	find := func(text string) string {
		for _, l := range got {
			if strings.Contains(l, text) {
				return l
			}
		}
		t.Fatalf("no row with %q:\n%s", text, strings.Join(got, "\n"))
		return ""
	}
	if row := find("root"); !strings.Contains(row, "• user: root") {
		t.Errorf("root is on the path but has no marker: %q", row)
	}
	if row := find("branch A"); strings.Contains(row, "•") {
		t.Errorf("off-path row has a marker: %q", row)
	}
	if row := find("branch B"); !strings.Contains(row, "└⊟ • ") {
		t.Errorf("branch B is on the path; want the marker after the connector: %q", row)
	}
	if row := find("leaf"); !strings.Contains(row, "• user: leaf") {
		t.Errorf("leaf is on the path; want the active-path marker: %q", row)
	}
}

// TestInlineTreeHelpUsesCoreSpelling asserts Core's default help words and key spellings, as the keybinding file writes them.
func TestInlineTreeHelpUsesCoreSpelling(t *testing.T) {
	p := inlineTestPicker(t, pickerTree, 1)
	joined := strings.Join(plainInline(p, 100, 40, 38), "\n")
	if !strings.Contains(joined, "cycle ctrl+o/shift+ctrl+o") {
		t.Errorf("help line does not spell the cycle keys as Core does:\n%s", joined)
	}
}

// TestInlineHintsFollowUserBindings checks that hint text reads the user's keybindings, including tui.* overrides.
func TestInlineHintsFollowUserBindings(t *testing.T) {
	dir := writeKeybindingsFile(t, `{"tui.select.confirm": "ctrl+y", "app.models.save": "ctrl+j"}`)
	tbl := loadKeybindingTable(dir)
	if len(tbl.warnings) != 0 {
		t.Fatalf("tui.* overrides should be accepted, got warnings %v", tbl.warnings)
	}
	p := inlineTestPicker(t, pickerModel, 2)
	p.kb = tbl
	joined := strings.Join(plainInline(p, 100, 40, 38), "\n")
	if !strings.Contains(joined, "Ctrl+Y to select · Ctrl+J to set as default") {
		t.Errorf("model hint ignores the user's bindings:\n%s", joined)
	}
}

// TestInlineResumeHeaderSortLabel checks the /resume header ends with Core's sort label.
func TestInlineResumeHeaderSortLabel(t *testing.T) {
	joined := strings.Join(plainInline(inlineTestPicker(t, pickerResume, 2), 100, 40, 38), "\n")
	if !strings.Contains(joined, "Name: All  Sort: Threaded") {
		t.Errorf("resume header lacks the sort label:\n%s", joined)
	}
}

// TestAppPickersCarryKeybindings checks that every picker the app opens gets the user's table.
func TestAppPickersCarryKeybindings(t *testing.T) {
	tbl := loadKeybindingTable("")
	a := &App{kb: tbl}
	if p := a.withKeys(newPickerOverlay(pickerModel, "Select Model", nil, 100, 40, true)); p.kb != tbl {
		t.Errorf("picker has kb %p, want the app's table %p", p.kb, tbl)
	}
}

// inlineCoreColors is the palette the chrome color tests use: the theme tokens Core's components read.
func inlineCoreColors() ThemePalette {
	pal := DefaultPalette(true)
	pal.Tokens.Dim = lipgloss.Color("#8a8a8a")
	pal.MutedFg = lipgloss.Color("#a0a0a0")
	pal.WarningFg = lipgloss.Color("#ffff00")
	pal.AccentFg = lipgloss.Color("#8abeb7")
	return pal
}

// inlineStyledLine returns the styled line that contains marker, and fails if none does.
func inlineStyledLine(t *testing.T, p *pickerOverlay, pal ThemePalette, cols int, marker string) string {
	t.Helper()
	for _, l := range p.InlineLines(pal, cols, 40, 38) {
		if strings.Contains(stripTestANSI(l), marker) {
			return l
		}
	}
	t.Fatalf("no picker line contains %q", marker)
	return ""
}

// TestInlineModelChromeColors checks that Core's model hint is warning-colored and its keys line is dim.
func TestInlineModelChromeColors(t *testing.T) {
	pal := inlineCoreColors()
	p := inlineTestPicker(t, pickerModel, 2)
	warn := inlineStyledLine(t, p, pal, 100, "Only showing models")
	if want := lipgloss.NewStyle().Foreground(pal.WarningFg).Render(stripTestANSI(warn)); warn != want {
		t.Errorf("model hint = %q, want Core's warning color %q", warn, want)
	}
	keys := inlineStyledLine(t, p, pal, 100, "to select")
	if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render(stripTestANSI(keys)); keys != want {
		t.Errorf("model keys = %q, want the dim token %q", keys, want)
	}
}

// TestInlineSettingsChromeColors checks that Core's settings hint and count take the dim token.
func TestInlineSettingsChromeColors(t *testing.T) {
	pal := inlineCoreColors()
	p := inlineTestPicker(t, pickerSettings, 2)
	for _, marker := range []string{"Type to search ·", "(1/"} {
		line := inlineStyledLine(t, p, pal, 100, marker)
		if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render(stripTestANSI(line)); line != want {
			t.Errorf("settings line %q = %q, want the dim token %q", marker, line, want)
		}
	}
}

// TestInlineScopedChromeColors checks the enabled marker takes the accent color and the footer keys are dim.
func TestInlineScopedChromeColors(t *testing.T) {
	pal := inlineCoreColors()
	models := inlineModels(3)
	p := newPickerOverlay(pickerScopedModels, "Scoped Models", buildScopedModelPickerItems(models, []string{"prov/model-00", "prov/model-01"}), 100, 40, true)
	if joined := strings.Join(p.InlineLines(pal, 100, 40, 38), "\n"); !strings.Contains(joined, lipgloss.NewStyle().Foreground(pal.AccentFg).Render("✓ ")) {
		t.Errorf("enabled marker is not in the accent color:\n%s", joined)
	}
	footer := inlineStyledLine(t, p, pal, 100, "reorder")
	if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render(stripTestANSI(footer)); footer != want {
		t.Errorf("scoped footer = %q, want the dim token %q", footer, want)
	}
}

// TestInlineThemeKeysAreDim checks that the theme submenu's keys line is dim, as Core's is.
func TestInlineThemeKeysAreDim(t *testing.T) {
	pal := inlineCoreColors()
	keys := inlineStyledLine(t, inlineTestPicker(t, pickerTheme, 2), pal, 100, "to go back")
	if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render(stripTestANSI(keys)); keys != want {
		t.Errorf("theme keys = %q, want the dim token %q", keys, want)
	}
}

// TestInlineTreeSearchLabelIsMuted checks that the /tree search label is muted and the query accent, as Core's is.
func TestInlineTreeSearchLabelIsMuted(t *testing.T) {
	pal := inlineCoreColors()
	p := inlineTestPicker(t, pickerTree, 1)
	p.query = "abc"
	line := inlineStyledLine(t, p, pal, 100, "Type to search:")
	if want := lipgloss.NewStyle().Foreground(pal.MutedFg).Render("  Type to search:") + " " + lipgloss.NewStyle().Foreground(pal.AccentFg).Render("abc"); !strings.HasPrefix(line, want) {
		t.Errorf("tree search line = %q, want it to start with %q", line, want)
	}
}

// TestInlineResumeChromeColors checks the resume header labels and values, and the key lines' dim keys.
func TestInlineResumeChromeColors(t *testing.T) {
	pal := inlineCoreColors()
	p := inlineTestPicker(t, pickerResume, 2)
	header := inlineStyledLine(t, p, pal, 100, "Resume Session")
	if want := lipgloss.NewStyle().Foreground(pal.MutedFg).Render("Name: ") + lipgloss.NewStyle().Foreground(pal.AccentFg).Render("All"); !strings.Contains(header, want) {
		t.Errorf("resume header lacks Core's name colors %q:\n%q", want, header)
	}
	if want := lipgloss.NewStyle().Foreground(pal.MutedFg).Render("Sort: ") + lipgloss.NewStyle().Foreground(pal.AccentFg).Render("Threaded"); !strings.Contains(header, want) {
		t.Errorf("resume header lacks Core's sort colors %q:\n%q", want, header)
	}
	first := inlineStyledLine(t, p, pal, 100, "tab scope")
	if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render("tab"); !strings.HasPrefix(first, want) {
		t.Errorf("resume first key line = %q, want the key dim %q", first, want)
	}
	second := inlineStyledLine(t, p, pal, 100, "ctrl+s sort")
	if want := lipgloss.NewStyle().Foreground(pal.Tokens.Dim).Render("ctrl+s"); !strings.Contains(second, want) {
		t.Errorf("resume second key line = %q, want the key dim %q", second, want)
	}
}
