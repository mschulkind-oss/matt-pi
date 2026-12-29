// Package perf reads the per-process performance log the pi core already writes
// (pi-fork patches 0120-0123).
//
// This is the cheap half of the capture: it needs no inspector, cannot perturb the
// target, and carries the `event_loop_stall` mark the stall arm is meant to trigger
// on. Which subset of the log the report surfaces is OQ-PP5; the MVP surfaces every
// event and ranks `event_loop_stall` and the `wc_*` extension spans.
package perf

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ReadCap bounds one log file's read. The pi core caps its logs by age; this is the
// reader's own bound, and a log longer than it is reported as truncated.
const ReadCap int64 = 16 << 20

// Event is one perf-log line. Unknown fields are kept in Fields so a mark this
// package does not know about still reaches the sidecar.
type Event struct {
	Event   string         `json:"event"`
	PID     int            `json:"pid"`
	Session string         `json:"session"`
	Mode    string         `json:"mode"`
	Time    string         `json:"t"`
	MonoMs  float64        `json:"monoMs"`
	DurMs   float64        `json:"durMs"`
	Fields  map[string]any `json:"-"`
}

// Known lists the columns Event reads directly, so Fields can hold the rest.
var knownColumns = map[string]bool{
	"event": true, "pid": true, "session": true, "mode": true, "t": true,
	"monoMs": true, "durMs": true,
}

// Parse decodes a perf log body. A torn last line is normal for an append-only log
// and is skipped; a malformed line in the middle is counted and reported.
func Parse(data []byte) ([]Event, int) {
	var events []Event
	skipped := 0
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var raw map[string]any
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			skipped++
			continue
		}
		event := Event{Fields: map[string]any{}}
		for key, value := range raw {
			if !knownColumns[key] {
				event.Fields[key] = value
			}
		}
		event.Event, _ = raw["event"].(string)
		event.Session, _ = raw["session"].(string)
		event.Mode, _ = raw["mode"].(string)
		event.Time, _ = raw["t"].(string)
		if value, ok := raw["pid"].(float64); ok {
			event.PID = int(value)
		}
		event.MonoMs, _ = raw["monoMs"].(float64)
		event.DurMs, _ = raw["durMs"].(float64)
		if event.Event == "" {
			skipped++
			continue
		}
		events = append(events, event)
	}
	return events, skipped
}

// Source is one log file's worth of events.
type Source struct {
	Path      string
	Events    []Event
	Skipped   int
	Bytes     int64
	Truncated bool
	// NotFound is true when no log names this pid: a target may have opted out with
	// PI_PERF_LOG=0, or simply not have started yet.
	NotFound bool
}

func newestLogPath(dir string, pid int) (string, error) {
	if dir == "" {
		return "", nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	candidates := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if !entry.Type().IsRegular() || !strings.HasPrefix(name, "perf-") || !strings.HasSuffix(name, ".jsonl") {
			continue
		}
		if logPID(name) == pid {
			candidates = append(candidates, name)
		}
	}
	if len(candidates) == 0 {
		return "", nil
	}
	sort.Sort(sort.Reverse(sort.StringSlice(candidates)))
	return filepath.Join(dir, candidates[0]), nil
}

// Find locates the newest `perf-*-<pid>.jsonl` under dir and reads it. A missing
// directory or file is not an error: a target may have opted out with PI_PERF_LOG=0,
// or simply not have started yet, and the report says which.
func Find(dir string, pid int) (Source, error) {
	path, err := newestLogPath(dir, pid)
	if err != nil {
		return Source{}, err
	}
	if path == "" {
		return Source{NotFound: true}, nil
	}
	data, truncated, err := readCapped(path, ReadCap)
	if err != nil {
		return Source{}, err
	}
	events, skipped := Parse(data)
	return Source{Path: path, Events: events, Skipped: skipped, Bytes: int64(len(data)),
		Truncated: truncated}, nil
}

func readCapped(path string, limit int64) ([]byte, bool, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, false, err
	}
	truncated := info.Size() > limit
	if limit <= 0 {
		return nil, truncated, nil
	}
	if truncated {
		if _, err := file.Seek(info.Size()-limit, io.SeekStart); err != nil {
			return nil, false, err
		}
	}
	buf := make([]byte, 0, min64(info.Size(), 1<<20))
	chunk := make([]byte, 64<<10)
	for int64(len(buf)) < limit {
		want := int64(len(chunk))
		if remaining := limit - int64(len(buf)); remaining < want {
			want = remaining
		}
		n, err := file.Read(chunk[:want])
		if n > 0 {
			buf = append(buf, chunk[:n]...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, false, err
		}
		if n == 0 {
			break
		}
	}
	if truncated {
		if idx := bytes.IndexByte(buf, '\n'); idx >= 0 {
			buf = buf[idx+1:]
		} else {
			buf = nil
		}
	}
	return buf, truncated, nil
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// logPID recovers the pid from a `perf-<stamp>-<pid>.jsonl` name, or 0.
func logPID(name string) int {
	trimmed := strings.TrimSuffix(strings.TrimPrefix(name, "perf-"), ".jsonl")
	dash := strings.LastIndex(trimmed, "-")
	if dash < 0 {
		return 0
	}
	pid, err := strconv.Atoi(trimmed[dash+1:])
	if err != nil || pid <= 0 {
		return 0
	}
	return pid
}

// Summary is the ranked view of one log's events.
type Summary struct {
	Total      int
	Skipped    int
	Counts     map[string]int
	Stalls     []Event
	StallMsMax float64
	StallMsSum float64
	Spans      []Span
	Identity   map[string]string
}

// Span is one timed extension or core span aggregated over the window.
type Span struct {
	Event    string
	Count    int
	TotalMs  float64
	MaxMs    float64
	LastTime string
}

// Summarize ranks what the log holds: every stall, every `wc_*` span, and the build
// identity `process_start` stamped.
func Summarize(events []Event) Summary {
	summary := Summary{Counts: map[string]int{}, Identity: map[string]string{}}
	spans := map[string]*Span{}
	for _, event := range events {
		summary.Total++
		summary.Counts[event.Event]++
		if event.Event == "event_loop_stall" {
			summary.Stalls = append(summary.Stalls, event)
			gap := event.DurMs
			if value, ok := event.Fields["gapMs"].(float64); ok {
				gap = value
			}
			summary.StallMsSum += gap
			if gap > summary.StallMsMax {
				summary.StallMsMax = gap
			}
			continue
		}
		if event.Event == "process_start" {
			if value, ok := event.Fields["version"].(string); ok && value != "" {
				summary.Identity["version"] = value
			}
			if value, ok := event.Fields["yoloVersion"].(string); ok && value != "" {
				summary.Identity["yoloVersion"] = value
			}
			if value, ok := event.Fields["forkBuilds"].(string); ok && value != "" {
				summary.Identity["forkBuilds"] = value
			}
			continue
		}
		if strings.HasPrefix(event.Event, "wc_") {
			span, ok := spans[event.Event]
			if !ok {
				span = &Span{Event: event.Event}
				spans[event.Event] = span
			}
			span.Count++
			span.TotalMs += event.DurMs
			if event.DurMs > span.MaxMs {
				span.MaxMs = event.DurMs
			}
			span.LastTime = event.Time
		}
	}
	summary.Spans = make([]Span, 0, len(spans))
	for _, span := range spans {
		summary.Spans = append(summary.Spans, *span)
	}
	sort.Slice(summary.Spans, func(i, j int) bool {
		if summary.Spans[i].TotalMs != summary.Spans[j].TotalMs {
			return summary.Spans[i].TotalMs > summary.Spans[j].TotalMs
		}
		return summary.Spans[i].Event < summary.Spans[j].Event
	})
	sort.Slice(summary.Stalls, func(i, j int) bool { return stallMs(summary.Stalls[i]) > stallMs(summary.Stalls[j]) })
	return summary
}

func stallMs(event Event) float64 {
	if value, ok := event.Fields["gapMs"].(float64); ok {
		return value
	}
	return event.DurMs
}

// Describe renders a span for the text report.
func (s Span) Describe() string {
	return fmt.Sprintf("%s: %d span(s), %.1f ms total, %.1f ms worst", s.Event, s.Count, s.TotalMs, s.MaxMs)
}

// MonoOffset maps the log's monotonic clock onto wall time: monoMs = unixMs + offset.
//
// The log stamps `monoMs` from the target's own monotonic clock and `t` from the wall
// clock, so one event that carries both anchors the pair. The newest such event is
// used, because a clock step makes an older anchor wrong; when no event carries both,
// the offset is unavailable and a caller must not guess one.
func MonoOffset(events []Event) (float64, bool) {
	for index := len(events) - 1; index >= 0; index-- {
		event := events[index]
		if event.Time == "" || event.MonoMs == 0 {
			continue
		}
		at, err := time.Parse(time.RFC3339Nano, event.Time)
		if err != nil {
			continue
		}
		return event.MonoMs - float64(at.UnixMilli()), true
	}
	return 0, false
}

// StallsBetween is every `event_loop_stall` the log recorded inside [from, to].
func StallsBetween(events []Event, from, to time.Time, offset float64) []Event {
	low := float64(from.UnixMilli()) + offset
	high := float64(to.UnixMilli()) + offset
	var out []Event
	for _, event := range events {
		if event.Event != "event_loop_stall" {
			continue
		}
		if event.MonoMs < low || event.MonoMs > high {
			continue
		}
		out = append(out, event)
	}
	return out
}

// StallsSince is every `event_loop_stall` the log recorded in the last `window` before
// `now`. It answers "how bad is it right now" without needing the whole session.
func StallsSince(events []Event, now time.Time, window time.Duration, offset float64) []Event {
	return StallsBetween(events, now.Add(-window), now, offset)
}

// StallMs is one stall's gap in milliseconds: the `gapMs` field when present, else the
// span's own duration.
func StallMs(event Event) float64 { return stallMs(event) }

const stallPollInterval = 25 * time.Millisecond

// WaitForStall polls the newest perf log for pid under dir until it sees an
// `event_loop_stall` event whose gap (StallMs) is at least minGapMs and which was
// logged after since.
//
// It returns (event, true, nil) on the first matching stall. When ctx's deadline
// passes with no matching stall, it returns (Event{}, false, nil). When ctx is
// cancelled (or ends for any reason other than its deadline), it returns
// (Event{}, false, ctx.Err()).
func WaitForStall(ctx context.Context, dir string, pid int, minGapMs float64, since time.Time) (Event, bool, error) {
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return Event{}, false, nil
		}
		return Event{}, false, err
	}

	ticker := time.NewTicker(stallPollInterval)
	defer ticker.Stop()

	var tail stallTail
	for {
		path, err := newestLogPath(dir, pid)
		if err != nil {
			return Event{}, false, err
		}
		if path != "" {
			events, err := tail.readNew(path)
			if err != nil {
				return Event{}, false, err
			}
			if len(events) > 0 {
				if !tail.haveMonoOffset {
					if off, ok := MonoOffset(events); ok {
						tail.monoOffset = off
						tail.haveMonoOffset = true
					}
				}
				if event, ok := firstMatchingStall(events, minGapMs, since, tail.monoOffset, tail.haveMonoOffset); ok {
					return event, true, nil
				}
			}
		}

		if err := ctx.Err(); err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return Event{}, false, nil
			}
			return Event{}, false, err
		}

		select {
		case <-ctx.Done():
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return Event{}, false, nil
			}
			return Event{}, false, ctx.Err()
		case <-ticker.C:
		}
	}
}

type stallTail struct {
	path           string
	offset         int64
	monoOffset     float64
	haveMonoOffset bool
}

func (t *stallTail) readNew(path string) ([]Event, error) {
	if path != t.path {
		t.path = path
		t.offset = 0
		t.monoOffset = 0
		t.haveMonoOffset = false
	}
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	size := info.Size()
	if size < t.offset {
		t.offset = 0
	}
	if size == t.offset {
		return nil, nil
	}
	dropFirst := false
	if t.offset == 0 && size > ReadCap {
		t.offset = size - ReadCap
		dropFirst = true
	}
	file, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer file.Close()
	if _, err := file.Seek(t.offset, io.SeekStart); err != nil {
		return nil, err
	}
	toRead := size - t.offset
	if toRead > ReadCap {
		toRead = ReadCap
	}
	buf := make([]byte, 0, min64(toRead, 1<<20))
	chunk := make([]byte, 64<<10)
	for int64(len(buf)) < toRead {
		want := int64(len(chunk))
		if rem := toRead - int64(len(buf)); rem < want {
			want = rem
		}
		n, err := file.Read(chunk[:want])
		if n > 0 {
			buf = append(buf, chunk[:n]...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
		if n == 0 {
			break
		}
	}
	lastNL := bytes.LastIndexByte(buf, '\n')
	if lastNL < 0 {
		return nil, nil
	}
	t.offset += int64(lastNL + 1)
	buf = buf[:lastNL+1]
	if dropFirst {
		if firstNL := bytes.IndexByte(buf, '\n'); firstNL >= 0 {
			buf = buf[firstNL+1:]
		} else {
			return nil, nil
		}
	}
	events, _ := Parse(buf)
	return events, nil
}

func firstMatchingStall(events []Event, minGapMs float64, since time.Time, offset float64, haveOffset bool) (Event, bool) {
	for _, event := range events {
		if event.Event != "event_loop_stall" {
			continue
		}
		if StallMs(event) < minGapMs {
			continue
		}
		if event.Time != "" {
			at, err := time.Parse(time.RFC3339Nano, event.Time)
			if err == nil {
				if at.After(since) {
					return event, true
				}
				continue
			}
		}
		if event.MonoMs > 0 && haveOffset && event.MonoMs > float64(since.UnixMilli())+offset {
			return event, true
		}
	}
	return Event{}, false
}

// Frame budget SLO thresholds (60 FPS target, 30 FPS floor) from docs/reference/interactive-frame-budget.md.
const (
	FrameBudget60FPSP95Ms = 16.6
	FrameBudget60FPSP99Ms = 33.3
	FrameBudget30FPSP95Ms = 33.3
	FrameBudget30FPSP99Ms = 50.0
	FrameBudgetJankMs     = 50.0
	FrameBudgetStallMs    = 150.0

	FrameBudgetPass60FPS  = "pass_60fps"
	FrameBudgetPass30FPS  = "pass_30fps"
	FrameBudgetFail       = "fail"
	FrameBudgetIncomplete = "incomplete"
)

// FrameBudgetInput holds aggregated interactive frame-time and stall counts for EvaluateFrameBudget.
type FrameBudgetInput struct {
	SampleCount int     `json:"sample_count"`
	P95Ms       float64 `json:"p95_ms"`
	P99Ms       float64 `json:"p99_ms"`
	JankWindows int     `json:"jank_windows"`
	Stalls      int     `json:"stalls"`
}

// FrameBudgetVerdict is the pure verdict returned by EvaluateFrameBudget.
type FrameBudgetVerdict struct {
	Status    string   `json:"status"`
	TargetFPS int      `json:"target_fps"`
	Pass60FPS bool     `json:"pass_60fps"`
	Pass30FPS bool     `json:"pass_30fps"`
	Reasons   []string `json:"reasons,omitempty"`
}

// EvaluateFrameBudget (evaluateFrameBudget) classifies interactive frame timings against the
// 60 FPS target (<=16.6ms p95, <=33.3ms p99, 0 jank >=50ms, 0 stalls >=150ms) and 30 FPS floor
// (<=33.3ms p95, <=50.0ms p99, 0 jank, 0 stalls). Missing or invalid frame timings fail closed
// with status "incomplete".
func EvaluateFrameBudget(in FrameBudgetInput) FrameBudgetVerdict {
	if in.SampleCount <= 0 ||
		math.IsNaN(in.P95Ms) || math.IsInf(in.P95Ms, 0) || in.P95Ms <= 0 ||
		math.IsNaN(in.P99Ms) || math.IsInf(in.P99Ms, 0) || in.P99Ms <= 0 ||
		in.JankWindows < 0 || in.Stalls < 0 {
		return FrameBudgetVerdict{
			Status:  FrameBudgetIncomplete,
			Reasons: []string{"missing or invalid frame timings"},
		}
	}

	var failReasons []string
	if in.JankWindows > 0 {
		failReasons = append(failReasons, fmt.Sprintf("jank windows (>=%.0fms): %d > 0", FrameBudgetJankMs, in.JankWindows))
	}
	if in.Stalls > 0 {
		failReasons = append(failReasons, fmt.Sprintf("event-loop stalls (>=%.0fms): %d > 0", FrameBudgetStallMs, in.Stalls))
	}
	if in.P95Ms > FrameBudget30FPSP95Ms {
		failReasons = append(failReasons, fmt.Sprintf("p95 %.1fms exceeds 30 FPS floor %.1fms", in.P95Ms, FrameBudget30FPSP95Ms))
	}
	if in.P99Ms > FrameBudget30FPSP99Ms {
		failReasons = append(failReasons, fmt.Sprintf("p99 %.1fms exceeds 30 FPS floor %.1fms", in.P99Ms, FrameBudget30FPSP99Ms))
	}
	if len(failReasons) > 0 {
		return FrameBudgetVerdict{
			Status:  FrameBudgetFail,
			Reasons: failReasons,
		}
	}

	var miss60 []string
	if in.P95Ms > FrameBudget60FPSP95Ms {
		miss60 = append(miss60, fmt.Sprintf("p95 %.1fms exceeds 60 FPS target %.1fms", in.P95Ms, FrameBudget60FPSP95Ms))
	}
	if in.P99Ms > FrameBudget60FPSP99Ms {
		miss60 = append(miss60, fmt.Sprintf("p99 %.1fms exceeds 60 FPS target %.1fms", in.P99Ms, FrameBudget60FPSP99Ms))
	}
	if len(miss60) > 0 {
		return FrameBudgetVerdict{
			Status:    FrameBudgetPass30FPS,
			TargetFPS: 30,
			Pass30FPS: true,
			Reasons:   miss60,
		}
	}

	return FrameBudgetVerdict{
		Status:    FrameBudgetPass60FPS,
		TargetFPS: 60,
		Pass60FPS: true,
		Pass30FPS: true,
	}
}
