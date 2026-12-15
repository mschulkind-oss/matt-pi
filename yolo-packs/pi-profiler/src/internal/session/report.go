package session

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Lines renders the transcript report. Every line states a measured number and the file
// it came from; the judgement about what the number means is left to the reader, because
// the transcript records what happened, not why.
func Lines(s Stats, top int) []string {
	if top <= 0 {
		top = 8
	}
	var lines []string
	add := func(format string, args ...any) { lines = append(lines, fmt.Sprintf(format, args...)) }

	add("SESSION TRANSCRIPT — %s", s.Path)
	add("  %d entries, %s, %s → %s (%s)", s.Entries, bytes(s.Bytes),
		stamp(s.First), stamp(s.Last), s.Wall().Round(time.Second))
	if s.Truncated {
		add("  TRUNCATED at the read cap: the figures below cover the first %s only", bytes(ReadCap))
	}
	if s.Unparseable > 0 {
		add("  %d line(s) did not parse and are counted as %q", s.Unparseable, BucketOther)
	}
	add("")

	add("COMPOSITION (bytes, and the share of the file each bucket holds)")
	add("  %-14s %8s %10s %8s %8s %10s", "bucket", "entries", "bytes", "%bytes", "%entries", "model-visible")
	for _, bucket := range s.Buckets {
		add("  %-14s %8d %10s %7.1f%% %7.1f%% %10s", bucket.Name, bucket.Entries, bytes(bucket.Bytes),
			percent(int64(bucket.Bytes), s.Bytes), percent(int64(bucket.Entries), int64(s.Entries)),
			bytes(bucket.ModelVisible))
	}
	whaleBytes, whaleEntries := s.WhaleShare()
	whale := s.Bucket(BucketWhale)
	add("  whale (work-control*): %.1f%% of the bytes, %.1f%% of the entries; %s of it is model-visible",
		whaleBytes*100, whaleEntries*100, bytes(whale.ModelVisible))
	add("  a `custom` record is session-log only: the TUI and the whale read it back, the model is never sent it")
	add("")
	add("THE WHALE'S OWN RECORDS, BY TYPE (a repeated type is a snapshot written again)")
	printed := 0
	for _, row := range s.Types {
		if !strings.HasPrefix(row.Type, "work-control") {
			continue
		}
		add("  %-30s %5d record(s) %9s  %7.1f KiB each", row.Type, row.Entries, bytes(row.Bytes), row.MeanBytes()/1024)
		printed++
		if printed >= top {
			add("  ... more whale record types, smaller")
			break
		}
	}
	if printed == 0 {
		add("  none: this session recorded no work-control entry")
	}
	add("")

	add("FRAMES (the `pi.core-responsiveness` windows the session recorded)")
	if s.Frames.Windows == 0 {
		add("  none: this session recorded no responsiveness windows, so no frame figure exists")
	} else {
		add("  windows          %6d over %s of measured active time", s.Frames.Windows,
			(time.Duration(s.Frames.ActiveMs) * time.Millisecond).Round(time.Second))
		add("  render requests  %6d  (%.1f/s); %6d coalesced (%.0f%%)", s.Frames.Requests,
			s.Frames.RequestsPerSecond(), s.Frames.Coalesced, s.Frames.CoalescedShare()*100)
		add("  renders          %6d  (%.1f/s) — the frames that actually ran", s.Frames.Renders, s.Frames.RendersPerSecond())
		add("  render time      %6.1f s total; %.1f ms mean, %.1f ms p95, %.1f ms worst (per window's mean)",
			s.Frames.RenderMs/1000, s.Frames.MeanMs(), s.Frames.P95Ms(), s.Frames.MaxMs())
		add("  share of active  %6.1f%% of the measured active time was spent inside render()",
			s.Frames.RenderShare()*100)
		add("  throttle wait    %6.1f s total: time a request waited for the next frame slot", s.Frames.WaitMs/1000)
		add("  full redraws     %6d  (a full redraw is the clear-and-repaint path, not a diff)", s.Frames.FullRedraws)
	}
	add("")
	if len(s.Trend) > 1 {
		add("RENDER COST AS THE SESSION GREW (per hour, mean render time)")
		add("  %-14s %10s %8s %9s %8s", "hour", "active", "renders", "ms/render", "%active")
		for _, row := range s.Trend {
			if row.Renders == 0 {
				continue
			}
			add("  %-14s %9.0fs %8d %9.1f %7.0f%%", row.Hour, row.ActiveMs/1000, row.Renders, row.MeanMs(),
				shareOf(row.RenderMs, row.ActiveMs)*100)
		}
		add("")
	}
	add("TOOL CALLS (wall time from the call to its result, all tools)")
	if len(s.Tools) == 0 {
		add("  none: the transcript holds no completed tool call")
	}
	total, share := s.ToolTotal()
	for index, tool := range s.Tools {
		if index >= top {
			add("  ... %d more tool(s)", len(s.Tools)-top)
			break
		}
		add("  %-22s %5d call(s) %9s total  %8s mean  %9s worst", tool.Name, tool.Calls,
			tool.Total.Round(time.Millisecond), (tool.Total / time.Duration(max(tool.Calls, 1))).Round(time.Millisecond),
			tool.Max.Round(time.Millisecond))
	}
	add("  all tools: %s, %.1f%% of the session's wall clock", total.Round(time.Second), share*100)
	add("  a tool call that overlaps another (a fan-out of subagents) is counted in full in both, so the")
	add("  total is an upper bound on the time the session spent waiting on tools")
	add("")
	add("WHAT THIS CANNOT MEASURE")
	add("  - why a frame was slow: the record holds the time, not the component or the function.")
	add("  - which function the main thread was in: that needs the CPU sampler (`--pid N` without --ui).")
	add("  - frames in a session that recorded no windows: an older build, or one that opted out.")
	add("  - the host's own diff, ANSI assembly and terminal write cost beyond what `render` names.")
	add("  - a session still being written: the last line may be torn, and it is counted as unparseable.")
	return lines
}

// Records is the machine-readable sidecar: one record per fact, so another agent can
// answer a follow-up without re-reading the transcript.
func Records(s Stats) []any {
	out := []any{
		map[string]any{"kind": "transcript", "path": s.Path, "entries": s.Entries, "bytes": s.Bytes,
			"first": stamp(s.First), "last": stamp(s.Last), "wallSeconds": s.Wall().Seconds(),
			"truncated": s.Truncated, "unparseable": s.Unparseable},
	}
	for _, bucket := range s.Buckets {
		out = append(out, map[string]any{"kind": "bucket", "name": bucket.Name, "entries": bucket.Entries,
			"bytes": bucket.Bytes, "modelVisibleBytes": bucket.ModelVisible,
			"byteShare": percent(int64(bucket.Bytes), s.Bytes) / 100})
	}
	out = append(out, map[string]any{"kind": "frames", "windows": s.Frames.Windows,
		"activeMs": s.Frames.ActiveMs, "requests": s.Frames.Requests, "coalesced": s.Frames.Coalesced,
		"renders": s.Frames.Renders, "renderMs": s.Frames.RenderMs, "waitMs": s.Frames.WaitMs,
		"fullRedraws": s.Frames.FullRedraws, "meanMs": s.Frames.MeanMs(), "p95Ms": s.Frames.P95Ms(),
		"maxMs": s.Frames.MaxMs(), "rendersPerSecond": s.Frames.RendersPerSecond(),
		"requestsPerSecond": s.Frames.RequestsPerSecond(), "renderShare": s.Frames.RenderShare(),
		"coalescedShare": s.Frames.CoalescedShare()})
	for _, row := range s.Trend {
		out = append(out, map[string]any{"kind": "trend", "hour": row.Hour, "activeMs": row.ActiveMs,
			"renders": row.Renders, "renderMs": row.RenderMs, "requests": row.Requests, "meanMs": row.MeanMs()})
	}
	for _, tool := range s.Tools {
		out = append(out, map[string]any{"kind": "tool", "name": tool.Name, "calls": tool.Calls,
			"totalMs": tool.Total.Milliseconds(), "maxMs": tool.Max.Milliseconds()})
	}
	total, share := s.ToolTotal()
	out = append(out, map[string]any{"kind": "tool-total", "totalMs": total.Milliseconds(), "wallShare": share})
	return out
}

// OrderByTotal is the tool order the report prints: the longest total first.
func OrderByTotal(tools []Tool) []Tool {
	sorted := append([]Tool(nil), tools...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].Total > sorted[j].Total })
	return sorted
}

func stamp(at time.Time) string {
	if at.IsZero() {
		return "unknown"
	}
	return at.UTC().Format("2006-01-02 15:04:05")
}

func percent(part, whole int64) float64 {
	if whole == 0 {
		return 0
	}
	return float64(part) / float64(whole) * 100
}

func shareOf(part, whole float64) float64 {
	if whole <= 0 {
		return 0
	}
	return part / whole
}

func bytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MiB", float64(n)/float64(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KiB", float64(n)/float64(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}
