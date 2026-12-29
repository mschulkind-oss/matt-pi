// Package feedback analyzes saved evidence without inspecting or changing a live process.
package feedback

import (
	"bufio"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/profile"
)

type Frame struct {
	Function         string  `json:"function"`
	URL              string  `json:"url"`
	Line             int     `json:"line"`
	Column           int     `json:"column"`
	SelfSamples      int     `json:"self_samples"`
	InclusiveSamples int     `json:"inclusive_samples"`
	SamplePercent    float64 `json:"sample_percent"`
}
type Stack struct {
	Frames  []string `json:"leaf_to_root"`
	Samples int      `json:"samples"`
}
type Gap struct {
	SampleIndex int      `json:"sample_index"`
	DeltaMS     float64  `json:"delta_ms"`
	Stack       []string `json:"leaf_to_root"`
}
type Capture struct {
	RecordVersion     int    `json:"record_version"`
	ProcessInstanceID string `json:"process_instance_id,omitempty"`
	ProcessStartedAt  string `json:"process_started_at,omitempty"`
	ProcessStartBasis string `json:"process_start_basis,omitempty"`
	PID               int    `json:"pid"`
	RequestedAt       string `json:"capture_requested_at"`
	StoppedAt         string `json:"capture_stopped_at"`
	WallClockBasis    string `json:"wall_clock_basis"`
}
type Recorder struct {
	Path             string         `json:"path"`
	Scope            string         `json:"scope"`
	Records          int            `json:"records"`
	Stalls           int            `json:"stalls"`
	WorstMS          float64        `json:"worst_ms"`
	Labels           map[string]int `json:"recorded_labels"`
	LegacyStalls     int            `json:"legacy_stalls"`
	UnmatchedWindows int            `json:"unmatched_scheduler_windows"`
	MalformedLines   int            `json:"malformed_lines"`
}
type Report struct {
	RecordVersion   int       `json:"record_version"`
	Kind            string    `json:"kind"`
	Sensitivity     string    `json:"sensitivity"`
	Trust           string    `json:"trust"`
	Provenance      string    `json:"provenance"`
	ProfilePath     string    `json:"profile_path"`
	PID             int       `json:"pid,omitempty"`
	Samples         int       `json:"samples"`
	DurationMS      *float64  `json:"duration_ms"`
	IdleSamples     int       `json:"idle_samples"`
	GCSamples       int       `json:"gc_samples"`
	Frames          []Frame   `json:"frames"`
	InclusiveFrames []Frame   `json:"inclusive_frames"`
	Stacks          []Stack   `json:"stacks"`
	Gaps            []Gap     `json:"gaps"`
	GapCount        int       `json:"gap_count"`
	Capture         *Capture  `json:"capture"`
	Recorder        *Recorder `json:"recorder"`
	Warnings        []string  `json:"warnings"`
}

// Analyze uses counts, not the interval-weighted percentages used by legacy reports.
// Inclusive counts count a canonical function once per sample, even during recursion.
func Analyze(raw []byte, path string, top int) (*Report, error) {
	p, err := profile.Parse(raw)
	if err != nil {
		return nil, err
	}
	var graph struct {
		Nodes []struct {
			ID       int   `json:"id"`
			Children []int `json:"children"`
		} `json:"nodes"`
		Start *float64 `json:"startTime"`
		End   *float64 `json:"endTime"`
	}
	if err := json.Unmarshal(raw, &graph); err != nil {
		return nil, err
	}
	if len(graph.Nodes) > 100000 {
		return nil, fmt.Errorf("profile exceeds 100000 nodes; use a shorter bounded recording")
	}
	parents := map[int]int{}
	ids := map[int]bool{}
	for _, n := range graph.Nodes {
		if n.ID <= 0 || ids[n.ID] {
			return nil, fmt.Errorf("duplicate or invalid profile node %d", n.ID)
		}
		ids[n.ID] = true
	}
	for _, n := range graph.Nodes {
		for _, c := range n.Children {
			if !ids[c] {
				return nil, fmt.Errorf("node %d references unknown child %d", n.ID, c)
			}
			if _, ok := parents[c]; ok {
				return nil, fmt.Errorf("node %d has duplicate or multiple parents", c)
			}
			parents[c] = n.ID
		}
	}
	frameKey := func(id int) profile.Frame {
		f := p.Nodes[id].CallNode
		if f.Function == "" {
			f.Function = "(anonymous)"
		}
		return f
	}
	for _, n := range p.Nodes {
		if len(n.CallNode.Function) > 4096 || len(n.CallNode.URL) > 4096 {
			return nil, fmt.Errorf("profile frame text exceeds 4096 bytes; retain the original and use a bounded recording")
		}
	}
	// Intern canonical call paths once. Materialize strings only for ranked output,
	// not every leaf in a large profile. Equal frame paths share one signature.
	type pathKey struct {
		parent int
		frame  profile.Frame
	}
	depths, signatures := map[int]int{}, map[int]int{}
	interned, representatives := map[pathKey]int{}, map[int]int{}
	for _, node := range graph.Nodes {
		trail, seen, cur := []int{}, map[int]bool{}, node.ID
		for cur != 0 && depths[cur] == 0 {
			if seen[cur] {
				return nil, fmt.Errorf("profile contains a cycle at node %d", cur)
			}
			if len(trail) >= 512 {
				return nil, fmt.Errorf("profile stack exceeds 512 frames; use a bounded recording")
			}
			seen[cur] = true
			trail = append(trail, cur)
			cur = parents[cur]
		}
		if len(trail)+depths[cur] > 512 {
			return nil, fmt.Errorf("profile stack exceeds 512 frames; use a bounded recording")
		}
		for i := len(trail) - 1; i >= 0; i-- {
			id := trail[i]
			parent := parents[id]
			depths[id] = depths[parent] + 1
			key := pathKey{signatures[parent], frameKey(id)}
			sig, ok := interned[key]
			if !ok {
				sig = len(interned) + 1
				interned[key] = sig
				representatives[sig] = id
			}
			signatures[id] = sig
		}
	}
	r := &Report{RecordVersion: 1, Kind: "pi.performance.report", Sensitivity: "private", Trust: "untrusted", Provenance: "saved-profile", ProfilePath: path, Samples: len(p.Samples), Warnings: []string{}, Gaps: []Gap{}}
	if graph.Start != nil && graph.End != nil {
		if *graph.End < *graph.Start {
			return nil, fmt.Errorf("profile end precedes start")
		}
		d := (*graph.End - *graph.Start) / 1000
		r.DurationMS = &d
	} else {
		r.Warnings = append(r.Warnings, "Profile duration is unavailable; sample counts are not CPU utilization.")
	}
	counts := map[int]int{}
	for _, id := range p.Samples {
		counts[id]++
	}
	stats := map[profile.Frame]*Frame{}
	ensure := func(f profile.Frame) *Frame {
		if s := stats[f]; s != nil {
			return s
		}
		s := &Frame{Function: f.Function, URL: f.URL, Line: f.Line + 1, Column: f.Column + 1}
		stats[f] = s
		return s
	}
	stackFor := func(id int) ([]string, error) {
		out := []string{}
		for cur := id; cur != 0; cur = parents[cur] {
			if len(out) >= 512 {
				return nil, fmt.Errorf("profile stack exceeds 512 frames")
			}
			f := frameKey(cur)
			loc := f.URL
			if loc == "" {
				loc = "(unresolved)"
			}
			if f.Line >= 0 {
				loc += fmt.Sprintf(":%d", f.Line+1)
			}
			out = append(out, fmt.Sprintf("%s (%s)", f.Function, loc))
		}
		return out, nil
	}
	stackCounts := map[int]int{}
	for id, count := range counts {
		stackCounts[signatures[id]] += count
		f := frameKey(id)
		ensure(f).SelfSamples += count
		if f.Function == "(idle)" {
			r.IdleSamples += count
		}
		if f.Function == "(garbage collector)" {
			r.GCSamples += count
		}
		seen := map[profile.Frame]bool{}
		for cur := id; cur != 0; cur = parents[cur] {
			f := frameKey(cur)
			if !seen[f] {
				ensure(f).InclusiveSamples += count
				seen[f] = true
			}
		}
	}
	if top < 1 {
		top = 20
	}
	if top > 50 {
		top = 50
	}
	order := func(a, b Frame) bool {
		if a.Function != b.Function {
			return a.Function < b.Function
		}
		if a.URL != b.URL {
			return a.URL < b.URL
		}
		if a.Line != b.Line {
			return a.Line < b.Line
		}
		return a.Column < b.Column
	}
	rankedPaths := []int{}
	for sig := range stackCounts {
		rankedPaths = append(rankedPaths, sig)
	}
	for _, sig := range rankedPaths {
		stack, e := stackFor(representatives[sig])
		if e != nil {
			return nil, e
		}
		r.Stacks = append(r.Stacks, Stack{Frames: stack, Samples: stackCounts[sig]})
	}
	sort.Slice(r.Stacks, func(i, j int) bool {
		a, b := r.Stacks[i], r.Stacks[j]
		if a.Samples != b.Samples {
			return a.Samples > b.Samples
		}
		for k := 0; k < len(a.Frames) && k < len(b.Frames); k++ {
			if a.Frames[k] != b.Frames[k] {
				return a.Frames[k] < b.Frames[k]
			}
		}
		return len(a.Frames) < len(b.Frames)
	})
	if len(r.Stacks) > top {
		r.Stacks = r.Stacks[:top]
	}
	for _, s := range stats {
		s.SamplePercent = float64(s.SelfSamples) * 100 / float64(r.Samples)
		r.Frames = append(r.Frames, *s)
	}
	sort.Slice(r.Frames, func(i, j int) bool {
		a, b := r.Frames[i], r.Frames[j]
		if a.SelfSamples != b.SelfSamples {
			return a.SelfSamples > b.SelfSamples
		}
		return order(a, b)
	})
	r.InclusiveFrames = append([]Frame{}, r.Frames...)
	sort.Slice(r.InclusiveFrames, func(i, j int) bool {
		a, b := r.InclusiveFrames[i], r.InclusiveFrames[j]
		if a.InclusiveSamples != b.InclusiveSamples {
			return a.InclusiveSamples > b.InclusiveSamples
		}
		return order(a, b)
	})
	sort.Slice(r.Stacks, func(i, j int) bool {
		a, b := r.Stacks[i], r.Stacks[j]
		if a.Samples != b.Samples {
			return a.Samples > b.Samples
		}
		return strings.Join(a.Frames, "\n") < strings.Join(b.Frames, "\n")
	})
	if top < 1 {
		top = 20
	}
	if top > 50 {
		top = 50
	}
	if len(r.Frames) > top {
		r.Frames = r.Frames[:top]
	}
	if len(r.InclusiveFrames) > top {
		r.InclusiveFrames = r.InclusiveFrames[:top]
	}
	if len(r.Stacks) > top {
		r.Stacks = r.Stacks[:top]
	}
	if !p.UsedDeltas {
		r.Warnings = append(r.Warnings, "Sample intervals are missing or unusable; interval-based conclusions are unavailable.")
	} else {
		deltas := append([]int64{}, p.TimeDeltas...)
		sort.Slice(deltas, func(i, j int) bool { return deltas[i] < deltas[j] })
		threshold := int64(100000)
		if median := deltas[len(deltas)/2]; median > threshold/10 {
			if median > (1<<63-1)/10 {
				threshold = 1<<63 - 1
			} else {
				threshold = median * 10
			}
			if median > 100000 {
				r.Warnings = append(r.Warnings, "Median sample interval exceeds 100ms: this is a coarse recording, not evidence of smooth execution.")
			}
		}
		for i, delta := range p.TimeDeltas {
			if delta > threshold {
				r.Gaps = append(r.Gaps, Gap{SampleIndex: i, DeltaMS: float64(delta) / 1000})
			}
		}
		r.GapCount = len(r.Gaps)
		sort.Slice(r.Gaps, func(i, j int) bool {
			if r.Gaps[i].DeltaMS != r.Gaps[j].DeltaMS {
				return r.Gaps[i].DeltaMS > r.Gaps[j].DeltaMS
			}
			return r.Gaps[i].SampleIndex < r.Gaps[j].SampleIndex
		})
		if len(r.Gaps) > 20 {
			r.Gaps = r.Gaps[:20]
		}
		for i := range r.Gaps {
			stack, e := stackFor(p.Samples[r.Gaps[i].SampleIndex])
			if e != nil {
				return nil, e
			}
			r.Gaps[i].Stack = stack
		}
		if r.GapCount > 0 {
			r.Warnings = append(r.Warnings, "Long sampling intervals do not prove CPU work in their attributed frame; initial inspector intervals may include startup or scheduling delay.")
		}
	}
	return r, nil
}

// AddRecorder returns only selected evidence lines for an optional private bundle.
// Legacy cause labels remain recorded hints, never a verified causal census.
func (r *Report) AddRecorder(raw []byte, path string) ([]byte, error) {
	if r.PID <= 0 {
		return nil, fmt.Errorf("recorder correlation needs --pid or capture metadata; no process identity is inferred from content")
	}
	rec := &Recorder{Path: path, Scope: "pid-only-no-wall-window", Labels: map[string]int{}}
	var start, end time.Time
	if r.Capture != nil {
		start, _ = time.Parse(time.RFC3339Nano, r.Capture.RequestedAt)
		end, _ = time.Parse(time.RFC3339Nano, r.Capture.StoppedAt)
	}
	bounded := !start.IsZero() && !end.IsZero() && !end.Before(start)
	if bounded {
		rec.Scope = "pid-and-capture-request-window"
	} else {
		r.Warnings = append(r.Warnings, "Capture UTC bounds are unavailable: recorder records match PID only, not the recording's exact window.")
	}
	selected := []byte{}
	scanner := bufio.NewScanner(strings.NewReader(string(raw)))
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		var row struct {
			PID        int      `json:"pid"`
			TS         string   `json:"ts"`
			Kind       string   `json:"kind"`
			Delay      *float64 `json:"delayMs"`
			Cause      string   `json:"cause"`
			Version    int      `json:"schemaVersion"`
			Comparable *bool    `json:"schedulerComparable"`
		}
		if err := json.Unmarshal(line, &row); err != nil {
			rec.MalformedLines++
			continue
		}
		if row.PID != r.PID {
			continue
		}
		if bounded {
			ts, e := time.Parse(time.RFC3339Nano, row.TS)
			if e != nil {
				rec.MalformedLines++
				continue
			}
			if ts.Before(start) || ts.After(end) {
				continue
			}
		}
		rec.Records++
		selected = append(selected, line...)
		selected = append(selected, '\n')
		if row.Delay != nil {
			rec.Stalls++
			if *row.Delay > rec.WorstMS {
				rec.WorstMS = *row.Delay
			}
			rec.Labels[row.Cause]++
			if row.Version != 2 || row.Comparable == nil {
				rec.LegacyStalls++
			}
			if row.Version != 2 || row.Comparable == nil || !*row.Comparable {
				rec.UnmatchedWindows++
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("recorder line exceeds 1 MiB or could not be read: %w", err)
	}
	if rec.LegacyStalls > 0 {
		r.Warnings = append(r.Warnings, "Legacy or unrecognized recorder scheduler windows are not known to align; recorded cause labels are not verified per-stall attribution.")
	}
	if rec.MalformedLines > 0 {
		r.Warnings = append(r.Warnings, fmt.Sprintf("Recorder has %d malformed or unusable lines; these were not counted.", rec.MalformedLines))
	}
	r.Recorder = rec
	return selected, nil
}

func displayText(s string) string {
	q := strconv.QuoteToGraphic(s)
	return q[1 : len(q)-1]
}
func displayStack(frames []string) string {
	out := make([]string, len(frames))
	for i, f := range frames {
		out[i] = displayText(f)
	}
	return strings.Join(out, " <- ")
}

func (r *Report) Human() string {
	var b strings.Builder
	fmt.Fprintf(&b, "Pi performance report [private, saved evidence; no live attachment]\nProfile: %s\n", displayText(r.ProfilePath))
	if r.PID > 0 {
		fmt.Fprintf(&b, "Recorded PID: %d (recorded label, not live verification)\n", r.PID)
	}
	if r.Capture != nil {
		fmt.Fprintf(&b, "Capture request window: %s to %s (%s)\n", displayText(r.Capture.RequestedAt), displayText(r.Capture.StoppedAt), displayText(r.Capture.WallClockBasis))
		if r.Capture.ProcessInstanceID != "" {
			fmt.Fprintf(&b, "Process instance: %s\n", displayText(r.Capture.ProcessInstanceID))
		}
		if r.Capture.ProcessStartedAt != "" {
			fmt.Fprintf(&b, "Recorded process start: %s (%s)\n", displayText(r.Capture.ProcessStartedAt), displayText(r.Capture.ProcessStartBasis))
		}
	} else {
		b.WriteString("Capture identity/window: unavailable (legacy recording)\n")
	}
	fmt.Fprintf(&b, "Samples: %d (idle %d; garbage collection %d)\n", r.Samples, r.IdleSamples, r.GCSamples)
	if r.DurationMS != nil {
		fmt.Fprintf(&b, "Recorded duration: %.3fs\n", *r.DurationMS/1000)
	}
	b.WriteString("Self samples (share of samples, NOT CPU utilization):\n")
	for _, f := range r.Frames {
		fmt.Fprintf(&b, "  %5d %5.1f%%  %s (%s:%d)\n", f.SelfSamples, f.SamplePercent, displayText(f.Function), displayText(f.URL), f.Line)
	}
	b.WriteString("Inclusive samples (unique per function per sample, NOT CPU utilization):\n")
	for _, f := range r.InclusiveFrames {
		fmt.Fprintf(&b, "  %5d  %s (%s:%d)\n", f.InclusiveSamples, displayText(f.Function), displayText(f.URL), f.Line)
	}
	b.WriteString("Caller stacks (leaf -> root):\n")
	for _, s := range r.Stacks {
		fmt.Fprintf(&b, "  %d samples: %s\n", s.Samples, displayStack(s.Frames))
	}
	for _, g := range r.Gaps {
		fmt.Fprintf(&b, "Sampling gap: sample %d, %.3fms, %s\n", g.SampleIndex, g.DeltaMS, displayStack(g.Stack))
	}
	if r.Recorder != nil {
		fmt.Fprintf(&b, "Recorder: %d stalls, worst %.1fms; scope=%s\n", r.Recorder.Stalls, r.Recorder.WorstMS, r.Recorder.Scope)
	}
	for _, w := range r.Warnings {
		fmt.Fprintf(&b, "Warning: %s\n", w)
	}
	return b.String()
}
