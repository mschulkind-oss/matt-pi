// retry_status.go formats the live auto-retry countdown shown in the editor's top border.
package main

import (
	"fmt"
	"time"
)

// retryStatusTextLocked returns the retry countdown at now, rounded up to whole seconds,
// for example "Retrying (2/3) in 4s..." or "Retrying (#4) in 32s..." when unlimited.
func (a *App) retryStatusTextLocked(now time.Time) string {
	remaining := a.retryEndsAt.Sub(now)
	if remaining < 0 {
		remaining = 0
	}
	secs := int((remaining + time.Second - time.Millisecond) / time.Second)
	if a.retryMax > 0 {
		return fmt.Sprintf("Retrying (%d/%d) in %ds...", a.retryAttempt, a.retryMax, secs)
	}
	return fmt.Sprintf("Retrying (#%d) in %ds...", a.retryAttempt, secs)
}
