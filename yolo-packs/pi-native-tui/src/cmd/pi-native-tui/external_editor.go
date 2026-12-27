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
	// toDialog is true when the handoff came from an editor dialog; its result
	// goes to the dialog with dialogID and never to the main prompt.
	toDialog bool
	dialogID string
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
	return startEditorHandoff(text, argv, func(path string, err error) externalEditorDoneMsg {
		return externalEditorDoneMsg{path: path, err: err}
	})
}

// startDialogExternalEdit is startExternalEdit for an editor dialog: its
// result is tagged with the dialog's request id.
func startDialogExternalEdit(dialogID, text string, argv []string) tea.Cmd {
	return startEditorHandoff(text, argv, func(path string, err error) externalEditorDoneMsg {
		return externalEditorDoneMsg{path: path, err: err, toDialog: true, dialogID: dialogID}
	})
}

// startEditorHandoff prepares the temp file and runs the editor. done builds
// the result message from the temp file path and the editor's error.
func startEditorHandoff(text string, argv []string, done func(path string, err error) externalEditorDoneMsg) tea.Cmd {
	cmd, path, err := prepareExternalEdit(text, argv)
	if err != nil {
		return func() tea.Msg { return done("", err) }
	}
	return execEditorProcess(cmd, func(err error) tea.Msg {
		return done(path, err)
	})
}

// finishDialogExternalEditLocked applies an editor result to the editor
// dialog it was started from. Caller must hold a.mu. A result for a dialog that
// has since closed is dropped. A success replaces the dialog's text and leaves
// the dialog open; a failure keeps the text and records the reason. The temp
// file is always removed.
func (a *App) finishDialogExternalEditLocked(m externalEditorDoneMsg) {
	if m.path != "" {
		defer func() { _ = os.Remove(m.path) }()
	}
	idx := -1
	for i := range a.dialogs {
		if a.dialogs[i].Request.ID == m.dialogID {
			idx = i
		}
	}
	if idx < 0 || a.dialogs[idx].Editor == nil {
		return
	}
	d := &a.dialogs[idx]
	if m.err != nil {
		d.EditErr = "External editor failed; editor text unchanged: " + m.err.Error()
		a.syncViewportHeightLocked()
		return
	}
	data, err := os.ReadFile(m.path)
	if err != nil {
		d.EditErr = "External editor: could not read saved file; editor text unchanged"
		a.syncViewportHeightLocked()
		return
	}
	d.Editor.SetText(strings.TrimSuffix(string(data), "\n"))
	d.EditErr = ""
	a.syncViewportHeightLocked()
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
