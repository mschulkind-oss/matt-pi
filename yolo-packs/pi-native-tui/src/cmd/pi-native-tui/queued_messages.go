// queued_messages.go moves local queued messages into the editor, the way Core's restoreQueuedMessagesToEditor does.
package main

import "strings"

// takeQueuedLocked empties the local steer, follow-up, and compaction-held queues and
// returns their texts, preserving the order within each queue.
func (a *App) takeQueuedLocked() []string {
	queued := append(append([]string{}, a.queuedSteer...), a.queuedFollowUp...)
	for _, msg := range a.compactionQueue {
		queued = append(queued, msg.text)
	}
	a.queuedSteer = nil
	a.queuedFollowUp = nil
	a.compactionQueue = nil
	return queued
}

// restoreQueuedToEditorLocked puts all queued texts, joined by a blank line, in front of the
// current draft, also joined by a blank line. It also restores images held for compaction.
// It returns how many queued messages it took.
func (a *App) restoreQueuedToEditorLocked() int {
	for _, msg := range a.compactionQueue {
		a.pendingImages = append(a.pendingImages, msg.images...)
	}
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
