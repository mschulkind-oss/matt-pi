package main

import (
	"context"
	"errors"
	"fmt"
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/mschulkind-oss/pi-native-tui/internal/viewport"
)

// compactionQueuedMessage is kept only by the front end. Unlike Pi's normal
// steer/follow-up queues, it is never populated or replaced by queue_update.
type compactionQueuedMessage struct {
	text       string
	mode       string
	images     []pendingImage
	transcript bool
}

func (a *App) invalidateCompactionQueueForSessionChange() {
	a.mu.Lock()
	a.invalidateCompactionQueueForSessionChangeLocked()
	a.mu.Unlock()
}

func (a *App) invalidateCompactionQueueForSessionChangeLocked() {
	a.sessionGeneration++
	if a.compactionQueueCancel != nil {
		a.compactionQueueCancel()
		a.compactionQueueCancel = nil
	}
	a.compactionQueue = nil
	a.compactionQueueSending = false
	a.compactionQueueRetryPending = false
}

func (a *App) queueCompactionMessageLocked(text, mode string) tea.Cmd {
	images := append([]pendingImage(nil), a.pendingImages...)
	a.pendingImages = nil
	a.compactionQueue = append(a.compactionQueue, compactionQueuedMessage{text: text, mode: mode, images: images})
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	return nil
}

func (a *App) isExtensionSlashCommandLocked(text string) bool {
	if !strings.HasPrefix(text, "/") {
		return false
	}
	name := strings.Fields(text)[0][1:]
	for _, command := range a.remoteCommands {
		if command.Name == name && command.Source == "extension" {
			return true
		}
	}
	return false
}

func (a *App) flushCompactionQueue(willRetry, retry bool) {
	a.mu.Lock()
	if a.compactionQueueSending || len(a.compactionQueue) == 0 {
		a.mu.Unlock()
		return
	}
	a.compactionQueueSending = true
	queued := append([]compactionQueuedMessage(nil), a.compactionQueue...)
	a.compactionQueue = nil
	a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
	client := a.cfg.Client
	generation := a.sessionGeneration
	sessionID := a.sessionState.SessionID
	ctx, cancel := context.WithCancel(a.callCtxLocked())
	a.compactionQueueCancel = cancel
	a.mu.Unlock()

	go func() {
		defer cancel()
		failedAt := -1
		reason := ""
		abandoned := false
		for i, msg := range queued {
			a.mu.Lock()
			current := a.sessionGeneration == generation && a.sessionState.SessionID == sessionID
			a.mu.Unlock()
			if !current {
				abandoned = true
				break
			}
			if client == nil {
				failedAt, reason = i, "no RPC backend"
				break
			}
			method := msg.mode
			params := map[string]any{"message": msg.text}
			if len(msg.images) > 0 {
				images := make([]map[string]any, 0, len(msg.images))
				for _, image := range msg.images {
					images = append(images, map[string]any{"type": "image", "mimeType": image.MimeType, "data": image.Data})
				}
				params["images"] = images
			}
			if !willRetry && i == 0 {
				method = "prompt"
				behavior := "steer"
				if msg.mode == "follow_up" {
					behavior = "followUp"
				}
				params["streamingBehavior"] = behavior
				if !msg.transcript {
					a.mu.Lock()
					if a.sessionGeneration != generation || a.sessionState.SessionID != sessionID {
						a.mu.Unlock()
						abandoned = true
						break
					}
					a.appendUserPromptLocked(msg.text)
					prog := a.prog
					a.mu.Unlock()
					if prog != nil {
						prog.Send(refreshMsg{})
					}
					msg.transcript = true
					queued[i] = msg
				}
			}
			resp, err := client.Call(ctx, method, params)
			if err == nil && !resp.Success {
				err = errors.New(resp.Error)
				if resp.Error == "" {
					err = errors.New("command failed")
				}
			}
			if err != nil {
				failedAt, reason = i, err.Error()
				break
			}
		}

		a.mu.Lock()
		// Session hydration invalidates and clears the old flush while cancelling
		// its in-flight RPC. The old goroutine must not restore any unsent messages
		// or clear the state of a flush belonging to the new session.
		if abandoned || a.sessionGeneration != generation || a.sessionState.SessionID != sessionID {
			a.mu.Unlock()
			return
		}
		a.compactionQueueSending = false
		a.compactionQueueCancel = nil
		if failedAt >= 0 {
			a.compactionQueue = append(queued[failedAt:], a.compactionQueue...)
			a.compactionQueueRetryPending = !retry
			a.appendTranscriptNoticeLocked("Failed to send queued message: "+reason, "error")
		}
		a.vp.ApplyMutation(viewport.MutationSetChromeHeight{ViewportHeight: a.computeViewportHeightLocked()})
		prog := a.prog
		a.mu.Unlock()
		if prog != nil {
			prog.Send(refreshMsg{})
		}
	}()
}

func (a *App) retryCompactionQueue() {
	a.mu.Lock()
	shouldRetry := a.compactionQueueRetryPending && !a.compactionQueueSending
	if shouldRetry {
		a.compactionQueueRetryPending = false
	}
	a.mu.Unlock()
	if shouldRetry {
		a.flushCompactionQueue(false, true)
	}
}

func (a *App) submitCompact(ctx context.Context) {
	client := a.cfg.Client
	reason := ""
	if client == nil {
		reason = "no RPC backend"
	} else {
		_ = client.SendEditorState("")
		resp, err := client.Call(ctx, "compact", nil)
		if err != nil {
			reason = err.Error()
		} else if !resp.Success {
			reason = resp.Error
			if reason == "" {
				reason = "command failed"
			}
		}
	}
	if reason != "" {
		a.mu.Lock()
		a.appendTranscriptNoticeLocked(fmt.Sprintf("Compaction failed: %s", reason), "error")
		prog := a.prog
		a.mu.Unlock()
		if prog != nil {
			prog.Send(refreshMsg{})
		}
	}
}
