package main

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"

	"github.com/mschulkind-oss/pi-native-tui/internal/rpc"
)

// A trailer is the line under an assistant message that says why it ended
// early. The wording and the compact provider error form follow Core's
// assistant-message.ts and interactive-mode.ts (formatCompactProviderError).

const (
	trailerTruncated    = "Response was truncated before completion."
	trailerAbortedNone  = "Operation aborted"
	trailerAbortDefault = "Request was aborted"
	trailerUnknownError = "Unknown error"
)

var leadingStatusCode = regexp.MustCompile(`^(\d{3})\b`)

// messageTrailerText returns the trailer for an assistant message, or "" when
// its stopReason draws none. An error during an automatic retry draws none:
// the retry either succeeds or ends with a "Retry failed" notice.
func messageTrailerText(msg rpc.TranscriptMessage, retrying bool) string {
	switch msg.StopReason {
	case "length":
		return trailerTruncated
	case "aborted":
		if msg.ErrorMessage != "" && msg.ErrorMessage != trailerAbortDefault {
			return msg.ErrorMessage
		}
		return trailerAbortedNone
	case "error":
		if retrying {
			return ""
		}
		if strings.TrimSpace(msg.ErrorMessage) == "" {
			return "Error: " + trailerUnknownError
		}
		return "Error: " + formatCompactProviderError(msg.ErrorMessage)
	}
	return ""
}

// formatCompactProviderError turns a JSON provider error into one line: status,
// message, then provider details in parentheses. Text without a recognizable
// JSON error comes back unchanged.
func formatCompactProviderError(errorMessage string) string {
	text := strings.TrimSpace(errorMessage)
	if text == "" {
		return errorMessage
	}
	start := strings.Index(text, "{")
	end := strings.LastIndex(text, "}")
	if start < 0 || end <= start {
		return errorMessage
	}
	var outer map[string]any
	if err := json.Unmarshal([]byte(text[start:end+1]), &outer); err != nil || outer == nil {
		return errorMessage
	}
	errorObj := outer
	if inner, ok := outer["error"].(map[string]any); ok {
		errorObj = inner
	}
	metadata, _ := errorObj["metadata"].(map[string]any)
	if metadata == nil {
		metadata, _ = outer["metadata"].(map[string]any)
	}
	// pick mirrors the `a ?? b` lookups in Core: the first non-null value wins.
	pick := func(obj, fallback map[string]any, key string) any {
		if obj != nil && obj[key] != nil {
			return obj[key]
		}
		if fallback != nil {
			return fallback[key]
		}
		return nil
	}
	str := func(v any) string {
		s, _ := v.(string)
		return strings.TrimSpace(s)
	}

	var status string
	if m := leadingStatusCode.FindStringSubmatch(text); m != nil {
		status = m[1]
	} else {
		switch code := pick(errorObj, outer, "code").(type) {
		case float64:
			status = strconv.FormatFloat(code, 'f', -1, 64)
		case string:
			status = strings.TrimSpace(code)
		}
	}

	message := str(pick(errorObj, outer, "message"))
	providerName := str(pick(metadata, outer, "provider_name"))
	providerErrorCode := str(pick(metadata, outer, "provider_error_code"))
	limitSource := str(pick(metadata, outer, "limit_source"))

	retryAfter := ""
	switch v := pick(metadata, outer, "retry_after_seconds").(type) {
	case float64:
		if v >= 0 && !math.IsNaN(v) && !math.IsInf(v, 0) {
			retryAfter = "retry after " + strconv.FormatFloat(v, 'f', -1, 64) + "s"
		}
	case string:
		if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && n >= 0 && !math.IsNaN(n) && !math.IsInf(n, 0) {
			retryAfter = "retry after " + strconv.FormatFloat(n, 'f', -1, 64) + "s"
		}
	}

	if status == "" && message == "" && providerName == "" && providerErrorCode == "" && limitSource == "" && retryAfter == "" {
		return errorMessage
	}

	var head []string
	if status != "" {
		head = append(head, status)
	}
	if message != "" {
		head = append(head, message)
	} else if providerErrorCode != "" {
		head = append(head, providerErrorCode)
	}

	var detail []string
	if providerName != "" {
		detail = append(detail, providerName)
	}
	if providerErrorCode != "" && providerErrorCode != message {
		detail = append(detail, providerErrorCode)
	}
	if limitSource != "" {
		detail = append(detail, limitSource)
	}
	if retryAfter != "" {
		detail = append(detail, retryAfter)
	}

	summary := strings.Join(head, " ")
	if len(detail) > 0 {
		if len(head) > 0 {
			summary += " "
		}
		summary += "(" + strings.Join(detail, ", ") + ")"
	}
	collapsed := strings.Join(strings.Fields(summary), " ")
	if collapsed == "" {
		return errorMessage
	}
	return collapsed
}

// appendTrailerLocked adds a trailer under the message that just ended. It is a
// text block, so a width or theme change draws it again. A leading blank line is
// inserted only when the previous transcript line is non-empty, matching Pi Core.
func (a *App) appendTrailerLocked(text string) *textBlock {
	return a.appendTextBlockLocked(true, &textBlock{text: text, draw: a.drawTrailerLocked})
}

// drawTrailerLocked draws the trailer in the error color, wrapped to cols - 2
// with a 1-column left margin (dropped below 3 columns). Escape sequences and
// control characters are dropped; line breaks are kept.
func (a *App) drawTrailerLocked(tb *textBlock, cols int) []string {
	cols = maxInt(1, cols)
	wrapW, pad := cols, ""
	if cols >= 3 {
		wrapW, pad = cols-2, " "
	}
	style := lipgloss.NewStyle().Foreground(a.palette.ErrorFg)
	var out []string
	for _, line := range strings.Split(sanitizeTrailerText(tb.text), "\n") {
		if strings.TrimSpace(line) == "" {
			out = append(out, "")
			continue
		}
		for _, wrapped := range wrapNotifyLines(line, wrapW, 1000) {
			out = append(out, pad+style.Render(wrapped))
		}
	}
	return out
}

func sanitizeTrailerText(text string) string {
	var b strings.Builder
	for _, r := range ansi.Strip(text) {
		switch {
		case r == '\n':
			b.WriteRune(r)
		case r == '\t':
			b.WriteByte(' ')
		case unicode.IsControl(r):
			// Dropped: carriage returns, bells, and any other control character.
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// hiddenThinkingMarkerLocked is the one row that stands in for a hidden
// thinking card. It names no reasoning, so hiding thinking hides it entirely.
func (a *App) hiddenThinkingMarkerLocked() []string {
	pad := ""
	if a.cols >= 3 {
		pad = " "
	}
	mark := lipgloss.NewStyle().Foreground(a.palette.AccentFg).Render("✦")
	label := lipgloss.NewStyle().Foreground(a.palette.ThinkingFg).Italic(true).Render(" Thinking...")
	return []string{pad + mark + label}
}

// redactedReasoningLabel is the description of a redacted thinking row.
const redactedReasoningLabel = "Reasoning redacted"

const minElapsedMsForRate = 1000.0

func responseMetricsElapsedSpan(ms float64) string {
	if ms < 0 || math.IsNaN(ms) || math.IsInf(ms, 0) {
		ms = 0
	}
	if ms >= 60000 {
		seconds := int64(math.Floor(ms / 1000.0))
		return fmt.Sprintf("%dm%ds", seconds/60, seconds%60)
	}
	return fmt.Sprintf("%.1fs", ms/1000.0)
}

func compactMetricTokens(n int) string {
	if n >= 1_000_000 {
		return fmt.Sprintf("%.1fM", float64(n)/1e6)
	}
	if n >= 1_000 {
		return fmt.Sprintf("%.1fk", float64(n)/1e3)
	}
	return strconv.Itoa(n)
}

// formatResponseMetricsLabel formats a completed response's metrics identically
// to Pi Core's responseMetricsView(facts).label ("<elapsed> ↓ <output> <rate>").
func formatResponseMetricsLabel(m rpc.ResponseMetrics) string {
	prefix := ""
	if m.Basis == "sdk-estimate" {
		prefix = "~"
	}
	output := "?"
	if m.OutputTokens != nil && *m.OutputTokens >= 0 {
		output = prefix + compactMetricTokens(*m.OutputTokens)
	}
	rate := "? tok/s"
	if m.OutputTokens != nil && *m.OutputTokens >= 0 && m.ElapsedMs >= minElapsedMsForRate {
		rate = fmt.Sprintf("%s%.1f tok/s", prefix, (float64(*m.OutputTokens)*1000.0)/m.ElapsedMs)
	}
	elapsed := responseMetricsElapsedSpan(m.ElapsedMs)
	return fmt.Sprintf("%s ↓ %s %s", elapsed, output, rate)
}

// appendMetricsTrailerLocked adds the dim per-answer metrics line immediately
// below a completed text-only assistant reply (no blank line before it),
// matching Pi Core's AssistantMessageComponent.
func (a *App) appendMetricsTrailerLocked(label string) *textBlock {
	return a.appendTextBlockLocked(false, &textBlock{text: label, draw: a.drawMetricsTrailerLocked})
}

func (a *App) drawMetricsTrailerLocked(tb *textBlock, cols int) []string {
	cols = maxInt(1, cols)
	wrapW, pad := cols, ""
	if cols >= 3 {
		wrapW, pad = cols-2, " "
	}
	style := lipgloss.NewStyle().Foreground(footerDimFg(a.palette))
	var out []string
	for _, line := range strings.Split(sanitizeTrailerText(tb.text), "\n") {
		if strings.TrimSpace(line) == "" {
			out = append(out, "")
			continue
		}
		for _, wrapped := range wrapNotifyLines(line, wrapW, 1000) {
			out = append(out, pad+style.Render(wrapped))
		}
	}
	return out
}
