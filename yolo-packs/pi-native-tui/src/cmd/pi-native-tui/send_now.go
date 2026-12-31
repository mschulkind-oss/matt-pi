package main

const (
	sendNowCancellingLine = "↳ Cancelling current turn to send queued messages…"
	sendNowSettlingLine   = "↳ Waiting for session to settle before sending queued messages…"
)

// beginSendNowLocked marks a Ctrl+Enter send as pending and returns its sequence
// number. Caller holds a.mu.
func (a *App) beginSendNowLocked() uint64 {
	a.sendNowSeq++
	a.sendNowPending = true
	return a.sendNowSeq
}

// endSendNow clears the pending state once the send that began with seq has
// answered. A newer press keeps its own pending state. It runs on the send
// goroutine, so it takes a.mu itself.
func (a *App) endSendNow(seq uint64) {
	a.mu.Lock()
	if a.sendNowPending && a.sendNowSeq == seq {
		a.sendNowPending = false
		a.syncViewportHeightLocked()
	}
	prog := a.prog
	a.mu.Unlock()
	if prog != nil {
		prog.Send(refreshMsg{})
	}
}

// sendNowStatusLineLocked is the strip line shown while a send-now is pending.
// It names the wait the user is in: a running turn is being cancelled, otherwise
// the session is settling. Caller holds a.mu.
func (a *App) sendNowStatusLineLocked(cols int) string {
	line := sendNowSettlingLine
	if a.isStreaming {
		line = sendNowCancellingLine
	}
	return truncateToWidth(line, cols)
}
