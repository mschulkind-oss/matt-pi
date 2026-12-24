package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"

	tea "charm.land/bubbletea/v2"

	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// externalEditorFallback is the editor used when neither $VISUAL nor $EDITOR is set.
const externalEditorFallback = "vi"

// externalEditorDoneMsg is delivered when the external editor process exits.
// path is the temp file the editor wrote; err is non-nil on a non-zero exit or
// when the editor could not be started.
type externalEditorDoneMsg struct {
	path string
	err  error
}

// resolveEditorArgv picks the editor command from $VISUAL, then $EDITOR, then
// vi. The value is split on whitespace so "code --wait" works.
func resolveEditorArgv(getenv func(string) string) []string {
	for _, key := range []string{"VISUAL", "EDITOR"} {
		if fields := strings.Fields(getenv(key)); len(fields) > 0 {
			return fields
		}
	}
	return []string{externalEditorFallback}
}

// execEditorProcess suspends the TUI while the editor runs. Tests replace it
// with a synchronous runner; production uses tea.ExecProcess.
var execEditorProcess = tea.ExecProcess

// prepareExternalEdit writes text to a temp .md file and builds the editor
// command that edits it. The caller owns removing the file.
func prepareExternalEdit(text string, argv []string) (*exec.Cmd, string, error) {
	f, err := os.CreateTemp("", "pi-native-tui-*.md")
	if err != nil {
		return nil, "", fmt.Errorf("create temp file: %w", err)
	}
	path := f.Name()
	if _, err := f.WriteString(text); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return nil, "", fmt.Errorf("write temp file: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return nil, "", fmt.Errorf("close temp file: %w", err)
	}
	cmd := exec.Command(argv[0], append(append([]string{}, argv[1:]...), path)...)
	return cmd, path, nil
}

// startExternalEdit returns a command that suspends the TUI (tea.ExecProcess
// releases raw mode and mouse capture) while the editor runs. Its completion
// arrives as an externalEditorDoneMsg.
func startExternalEdit(text string, argv []string) tea.Cmd {
	cmd, path, err := prepareExternalEdit(text, argv)
	if err != nil {
		return failedExternalEdit(err)
	}
	return execEditorProcess(cmd, func(err error) tea.Msg {
		return externalEditorDoneMsg{path: path, err: err}
	})
}

// failedExternalEdit reports a setup failure through the same message path as
// a finished editor, so the notice logic lives in one place.
func failedExternalEdit(err error) tea.Cmd {
	return func() tea.Msg { return externalEditorDoneMsg{err: err} }
}

// finishExternalEditLocked applies an editor result to the editor. Caller must
// hold a.mu. On success the saved file replaces the editor text (one trailing
// newline, which most editors add, is dropped). On failure the prior text is
// kept with a notice. The temp file is always removed.
func (a *App) finishExternalEditLocked(m externalEditorDoneMsg) {
	if m.path != "" {
		defer func() { _ = os.Remove(m.path) }()
	}
	defer func() {
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	}()
	if m.err != nil {
		a.notifyText = "External editor failed; editor text unchanged: " + m.err.Error()
		return
	}
	data, err := os.ReadFile(m.path)
	if err != nil {
		a.notifyText = "External editor: could not read saved file; editor text unchanged"
		return
	}
	text := strings.TrimSuffix(string(data), "\n")
	a.editor.SetText(text)
	a.autocomplete = computeAutocomplete(text, a.remoteCommands, a.workspaceDir)
	a.notifyText = ""
}
