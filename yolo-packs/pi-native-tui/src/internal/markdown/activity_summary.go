package markdown

import (
	"strconv"
	"strings"

	"github.com/charmbracelet/x/ansi"
)

// RoutineActivity describes one entry in a grouped activity summary.
type RoutineActivity struct {
	Kind   string
	Count  int
	Status string
}

// ActivityTiming holds block-level clocks and live elapsed time for a grouped
// activity summary.
type ActivityTiming struct {
	StartedAt *int64
	EndedAt   *int64
	ElapsedMs *int64
}

// ActivitySummaryGeometry caches column widths across renders of a summary
// block so counters and labels stay aligned as counts grow.
type ActivitySummaryGeometry struct {
	Widths map[string]int
}

var summaryCategoryOrder = []string{
	"file", "code", "todo", "shell", "background", "memory", "agent", "other",
}

var summaryTotals = [][2]string{
	{"call", "calls"},
	{"thought", "thoughts"},
	{"task result", "task results"},
	{"wake-up", "wake-ups"},
	{"observation", "observations"},
	{"receipt", "receipts"},
	{"event", "events"},
	{"compaction", "compactions"},
	{"retry", "retries"},
	{"skill", "skills"},
	{"source", "sources"},
}

var summaryTotalNames = map[string]string{
	"thinking":       "thought",
	"taskResult":     "task result",
	"backgroundWake": "wake-up",
	"observation":    "observation",
	"receipt":        "receipt",
	"event":          "event",
	"compaction":     "compaction",
	"retry":          "retry",
	"skill":          "skill",
	"source":         "source",
}

var summaryCategoryNames = map[string]string{
	"read":       "file",
	"write":      "file",
	"edit":       "file",
	"shell":      "shell",
	"code":       "code",
	"todo":       "todo",
	"background": "background",
	"memory":     "memory",
	"agent":      "agent",
	"tool":       "other",
}

// CountsAsCall reports whether the summary counts an activity kind as a tool
// call, rather than under its own total such as thoughts or compactions.
func CountsAsCall(kind string) bool {
	_, ok := summaryTotalNames[kind]
	return !ok
}

// FormatActivitySummary formats a grouped activity summary line matching Pi's
// activity-summary.ts: fixed left anchor, deterministic category ordering,
// singular/plural totals, and right-aligned lifecycle/timing slots.
func FormatActivitySummary(
	activity []RoutineActivity,
	width int,
	geometry *ActivitySummaryGeometry,
	collapse bool,
	incomplete bool,
	timing *ActivityTiming,
) string {
	if width < 1 {
		return ""
	}
	if geometry == nil {
		geometry = &ActivitySummaryGeometry{}
	}
	if geometry.Widths == nil {
		geometry.Widths = make(map[string]int)
	}

	counts := make(map[string]int)
	var calls []RoutineActivity
	for _, item := range activity {
		if total, ok := summaryTotalNames[item.Kind]; ok {
			c := item.Count
			if c <= 0 {
				c = 1
			}
			counts[total] += c
		} else {
			calls = append(calls, item)
			cat, ok := summaryCategoryNames[item.Kind]
			if !ok {
				cat = "other"
			}
			counts[cat]++
		}
	}
	counts["call"] = len(calls)

	cell := func(key, value string, minimum int) string {
		w := ansi.StringWidth(value)
		reserved := minimum
		if prev := geometry.Widths[key]; prev > reserved {
			reserved = prev
		}
		if w > reserved {
			reserved = w
		}
		geometry.Widths[key] = reserved
		if w < reserved {
			return value + strings.Repeat(" ", reserved-w)
		}
		return value
	}

	countCell := func(name, plural string, count int) string {
		numStr := strconv.Itoa(count)
		_ = cell(name+":number", numStr, 3)
		numW := geometry.Widths[name+":number"]
		paddedNum := numStr
		if w := ansi.StringWidth(numStr); w < numW {
			paddedNum = strings.Repeat(" ", numW-w) + numStr
		}
		label := plural
		if count == 1 {
			label = name
		}
		return paddedNum + " " + cell(name+":label", label, ansi.StringWidth(plural))
	}

	var parts []string
	for _, pair := range summaryTotals {
		name, plural := pair[0], pair[1]
		if c := counts[name]; c > 0 {
			parts = append(parts, countCell(name, plural, c))
		}
	}

	var categories []string
	for _, name := range summaryCategoryOrder {
		if counts[name] > 0 {
			categories = append(categories, name)
		}
	}
	limit := len(categories)
	if limit > 3 {
		limit = 3
	}
	for _, name := range categories[:limit] {
		plural := name
		if name == "file" || name == "todo" {
			plural = name + "s"
		}
		parts = append(parts, countCell(name, plural, counts[name]))
	}
	if len(categories) > 3 {
		remaining := 0
		for _, name := range categories[3:] {
			remaining += counts[name]
		}
		if remaining > 0 {
			parts = append(parts, countCell("more", "more", remaining))
		}
	}
	if incomplete {
		parts = append(parts, "nested record incomplete")
	}

	anchor := "· activity · "
	if collapse {
		anchor = "[collapse] · "
	}
	left := anchor + strings.Join(parts, " · ")

	pending := 0
	hasRunning := false
	for _, c := range calls {
		if c.Status == "preparing" || c.Status == "running" {
			pending++
		}
		if c.Status == "running" {
			hasRunning = true
		}
	}

	status := ""
	if len(calls) > 0 {
		if hasRunning {
			status = "running"
		} else if pending > 0 {
			status = "preparing"
		} else {
			status = "completed"
		}
	}

	state := status
	if status != "" && timing != nil && timing.ElapsedMs != nil {
		if elapsedStr := FormatActivityElapsed(*timing.ElapsedMs); elapsedStr != "" {
			state = status + " " + elapsedStr
		}
	}

	numCallsStr := strconv.Itoa(len(calls))
	numberWidth := 3
	if prev := geometry.Widths["progress:number"]; prev > numberWidth {
		numberWidth = prev
	}
	if len(numCallsStr) > numberWidth {
		numberWidth = len(numCallsStr)
	}
	geometry.Widths["progress:number"] = numberWidth

	progress := ""
	if pending > 0 {
		doneStr := strconv.Itoa(len(calls) - pending)
		if len(doneStr) < numberWidth {
			doneStr = strings.Repeat(" ", numberWidth-len(doneStr)) + doneStr
		}
		totalStr := numCallsStr
		if len(totalStr) < numberWidth {
			totalStr = strings.Repeat(" ", numberWidth-len(totalStr)) + totalStr
		}
		progress = doneStr + "/" + totalStr
	}

	suffix := cell("state", state, 9) + " " + cell("progress", progress, numberWidth*2+1)
	suffixWidth := ansi.StringWidth(suffix)

	if width < 32 {
		return ansi.Truncate(left, width, "…")
	}

	startPrefix := ""
	endReserve := 0
	endSuffix := ""
	if width >= 48 && timing != nil && timing.StartedAt != nil {
		startClock := FormatActivityClock(*timing.StartedAt)
		if w := ansi.StringWidth(startClock); w < ClockWidth {
			startClock += strings.Repeat(" ", ClockWidth-w)
		}
		startPrefix = startClock + " "
		endReserve = ClockWidth + 1
		if timing.EndedAt != nil {
			endSuffix = " " + FormatActivityClock(*timing.EndedAt)
		}
	}

	leftWidth := width - suffixWidth - 1 - ansi.StringWidth(startPrefix) - endReserve
	if leftWidth < 1 {
		leftWidth = 1
	}
	clipped := ansi.Truncate(left, leftWidth, "…")
	pad := leftWidth - ansi.StringWidth(clipped)
	if pad < 0 {
		pad = 0
	}
	return startPrefix + clipped + strings.Repeat(" ", pad) + " " + suffix + endSuffix
}
