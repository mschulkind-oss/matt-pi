// wire_notices.go builds the transcript text for RPC notice events, using the same wording as Pi Core.
package main

import (
	"encoding/json"
	"fmt"
)

// wireModelRef is the provider, id and display name of a model as Core sends it in model_fallback.
type wireModelRef struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
}

// displayName returns the name Core shows for a model: its display name, else its id.
func (m wireModelRef) displayName() string {
	name := m.Name
	if name == "" {
		name = m.ID
	}
	return m.Provider + "/" + name
}

// formatModelFallbackNotice returns Core's warning text for a model_fallback event.
func formatModelFallbackNotice(from, to wireModelRef, reason string) string {
	if reason == "content-policy-refusal" {
		return fmt.Sprintf("Model fallback: %s refused content policy; switched to %s for this session.", from.displayName(), to.displayName())
	}
	return fmt.Sprintf("Model fallback: %s failed (%s); switched to %s for this session.", from.displayName(), reason, to.displayName())
}

// repeatedCallDescriptionLimit is the longest argument text Core shows in a loop notice, in runes.
const repeatedCallDescriptionLimit = 300

// describeRepeatedCall returns "tool args" with the arguments as sorted-key JSON, cut to the Core limit.
func describeRepeatedCall(toolName string, args json.RawMessage) string {
	text := ""
	if len(args) > 0 {
		var decoded any
		if err := json.Unmarshal(args, &decoded); err == nil {
			if canonical, err := json.Marshal(decoded); err == nil {
				text = string(canonical)
			}
		}
	}
	runes := []rune(text)
	if len(runes) > repeatedCallDescriptionLimit {
		text = string(runes[:repeatedCallDescriptionLimit]) + "…"
	}
	return toolName + " " + text
}

// loopEvent is the subset of a loop_detected event that the notice text needs.
type loopEvent struct {
	Shape        string
	Action       string
	ToolName     string
	Args         json.RawMessage
	Streak       int
	TokensBefore *int
	TokensAfter  *int
}

// formatLoopDetectedNotice returns Core's text for a loop_detected event.
func formatLoopDetectedNotice(ev loopEvent) string {
	if ev.Action == "recovered" {
		tokenDelta := ""
		if ev.TokensBefore != nil && ev.TokensAfter != nil {
			tokenDelta = fmt.Sprintf(" (%s -> %s tokens)", formatIntWithCommas(*ev.TokensBefore), formatIntWithCommas(*ev.TokensAfter))
		}
		switch ev.Shape {
		case "rotation":
			return fmt.Sprintf("Recovered from loop: backed up before %d repeated rotation calls, compacted context%s, and resumed.", ev.Streak, tokenDelta)
		case "no-tool":
			return fmt.Sprintf("Recovered from loop: backed up before %d repeated tool-less turns, compacted context%s, and resumed.", ev.Streak, tokenDelta)
		default:
			return fmt.Sprintf("Recovered from loop: backed up before %d identical %s calls, compacted context%s, and resumed.", ev.Streak, ev.ToolName, tokenDelta)
		}
	}
	switch ev.Shape {
	case "rotation":
		return fmt.Sprintf("Stopped: the model repeated a small set of tool calls %d times with unchanged results (%s). The session is still open; send a message to continue.", ev.Streak, describeRepeatedCall(ev.ToolName, ev.Args))
	case "no-tool":
		return fmt.Sprintf("Stopped: the model answered %d turns in a row with the same text and no tool calls. The session is still open; send a message to continue.", ev.Streak)
	default:
		return fmt.Sprintf("Stopped: the model made the same tool call %d times in a row with an unchanged result (%s). The session is still open; send a message to continue.", ev.Streak, describeRepeatedCall(ev.ToolName, ev.Args))
	}
}
