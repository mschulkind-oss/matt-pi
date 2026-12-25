// background_running.go calls the background_running_tool RPC and reports its outcome in the transcript.
package main

import (
	"context"
	"encoding/json"
)

// backgroundRunningTool asks the backend to move the running foreground bash command to a
// background task. It runs off the UI lock, so it takes the lock itself to write the result.
// It returns true only when the command was backgrounded.
func (a *App) backgroundRunningTool(ctx context.Context) bool {
	client := a.cfg.Client
	if client == nil {
		return false
	}
	resp, err := client.Call(ctx, "background_running_tool", nil)
	if err != nil || !resp.Success {
		return false
	}
	var result struct {
		Backgrounded bool   `json:"backgrounded"`
		TaskID       string `json:"taskId"`
		Reason       string `json:"reason"`
	}
	if err := json.Unmarshal(resp.Data, &result); err != nil {
		return false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !result.Backgrounded {
		if result.Reason != "" {
			a.appendTranscriptNoticeLocked("Could not move bash command to background: "+result.Reason, "warning")
		}
		return false
	}
	a.appendTranscriptNoticeLocked("Moved bash command to background task "+result.TaskID, "info")
	return true
}
