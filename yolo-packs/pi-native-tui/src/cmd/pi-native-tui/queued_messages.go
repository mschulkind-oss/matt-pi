// queued_messages.go moves the local steer and follow-up queues into the editor, the way Core's restoreQueuedMessagesToEditor does.
package main

import "strings"

// takeQueuedLocked empties the local steer and follow-up queues and returns their texts, steer first.
func (a *App) takeQueuedLocked() []string {
	queued := append(append([]string{}, a.queuedSteer...), a.queuedFollowUp...)
	a.queuedSteer = nil
	a.queuedFollowUp = nil
	return queued
}

// restoreQueuedToEditorLocked puts the queued texts, joined by a blank line, in front of the
// current draft, also joined by a blank line. A blank draft is dropped, as in Core. It returns
// how many queued messages it took.
func (a *App) restoreQueuedToEditorLocked() int {
	queued := a.takeQueuedLocked()
	if len(queued) == 0 {
		return 0
	}
	parts := []string{strings.Join(queued, "\n\n")}
	if draft := a.editor.Text(); strings.TrimSpace(draft) != "" {
		parts = append(parts, draft)
	}
	a.editor.SetText(strings.Join(parts, "\n\n"))
	return len(queued)
}
