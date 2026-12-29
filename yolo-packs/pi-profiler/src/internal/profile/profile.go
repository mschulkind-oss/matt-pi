// Package profile turns a V8 `.cpuprofile` into ranked frames and stacks.
//
// The percentage denominator is the sum of the profile's `timeDeltas` — the sample
// intervals in microseconds — which is the methodology the recovered live-UI profile
// and the shipped Node collector already use. When a profile carries no usable deltas
// the sample count is the denominator instead, and the report says which denominator
// it used rather than presenting two different quantities as one number.
package profile

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

// Frame is one call frame. Line and Column are 0-based as CDP reports them.
type Frame struct {
	Function string
	URL      string
	Line     int
	Column   int
}

// Key is the canonical identity of a frame. Two nodes in the same profile that name
// the same function in the same place are one hotspot, so the key is built from the
// fields that identify a function, not from a node id.
func (f Frame) Key() string {
	return f.displayFunction() + "@" + f.displayURL() + ":" + strconv.Itoa(f.Line)
}

// Unresolved reports a frame the profile does not attribute to code: no URL, or no
// function name. Downside (e) — refuse rather than guess — starts here: an
// unresolved frame keeps its raw location and is never named as if it were ours.
func (f Frame) Unresolved() bool { return f.URL == "" || f.Function == "" }

// BundlePath reports a frame whose URL is a built artifact rather than source. Source
// maps are deferred (OQ-PP2 option D), so such a frame is reported as the raw bundle
// location and marked not-resolved-to-source.
func (f Frame) BundlePath() bool {
	return strings.Contains(f.URL, "/dist/") || strings.Contains(f.URL, "/bundled/") ||
		strings.HasSuffix(f.URL, ".cjs") || strings.HasSuffix(f.URL, ".min.js")
}

func (f Frame) displayFunction() string {
	if f.Function == "" {
		return "(anonymous)"
	}
	return f.Function
}

func (f Frame) displayURL() string {
	if f.URL == "" {
		return "(unresolved)"
	}
	return f.URL
}

// Display is the frame as one report line names it.
func (f Frame) Display() string {
	location := f.displayURL()
	if f.Line > 0 || (f.Line == 0 && f.URL != "") {
		location += ":" + strconv.Itoa(f.Line+1)
	}
	return fmt.Sprintf("%s (%s)", f.displayFunction(), location)
}

// Node is one node of the CPU profile's call tree.
type Node struct {
	ID       int   `json:"id"`
	CallNode Frame `json:"callFrame"`
	Children []int `json:"children"`
	HitCount int   `json:"hitCount"`
}

// Profile is a parsed CPU profile.
type Profile struct {
	Nodes      map[int]Node
	Samples    []int
	TimeDeltas []int64
	StartTime  float64
	EndTime    float64
	// UsedDeltas is false when the timeDeltas could not supply the denominator and
	// the sample count was used instead.
	UsedDeltas bool
	// TotalMicros is the denominator in microseconds, or the sample count when
	// UsedDeltas is false.
	TotalMicros int64

	// parents is the tree's upward edge, rebuilt from the children-only JSON.
	parents map[int]int
}

// rawProfile mirrors the JSON CDP returns for `Profiler.stop`.
type rawProfile struct {
	Nodes []struct {
		ID        int `json:"id"`
		CallFrame struct {
			FunctionName string `json:"functionName"`
			URL          string `json:"url"`
			LineNumber   int    `json:"lineNumber"`
			ColumnNumber int    `json:"columnNumber"`
		} `json:"callFrame"`
		Children []int `json:"children"`
		HitCount int   `json:"hitCount"`
	} `json:"nodes"`
	Samples    []int   `json:"samples"`
	TimeDeltas []int64 `json:"timeDeltas"`
	StartTime  float64 `json:"startTime"`
	EndTime    float64 `json:"endTime"`
}

// Parse decodes a `.cpuprofile`.
func Parse(raw []byte) (*Profile, error) {
	var decoded rawProfile
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, fmt.Errorf("cpuprofile is not JSON: %w", err)
	}
	if len(decoded.Nodes) == 0 {
		return nil, fmt.Errorf("cpuprofile carries no nodes")
	}
	if len(decoded.Samples) == 0 {
		return nil, fmt.Errorf("cpuprofile carries no samples")
	}
	parsed := &Profile{Nodes: make(map[int]Node, len(decoded.Nodes)), Samples: decoded.Samples,
		TimeDeltas: decoded.TimeDeltas, StartTime: decoded.StartTime, EndTime: decoded.EndTime}
	for _, node := range decoded.Nodes {
		parsed.Nodes[node.ID] = Node{
			ID: node.ID,
			CallNode: Frame{
				Function: node.CallFrame.FunctionName,
				URL:      node.CallFrame.URL,
				Line:     node.CallFrame.LineNumber,
				Column:   node.CallFrame.ColumnNumber,
			},
			Children: node.Children,
			HitCount: node.HitCount,
		}
	}
	// A sample naming an unknown node cannot be attributed; dropping it would shrink
	// the denominator silently, so a profile with one is refused.
	for index, id := range parsed.Samples {
		if _, ok := parsed.Nodes[id]; !ok {
			return nil, fmt.Errorf("cpuprofile sample %d names unknown node %d", index, id)
		}
	}
	parsed.UsedDeltas = len(parsed.TimeDeltas) == len(parsed.Samples) && len(parsed.TimeDeltas) > 0
	if parsed.UsedDeltas {
		for _, delta := range parsed.TimeDeltas {
			if delta < 0 {
				parsed.UsedDeltas = false
				break
			}
			parsed.TotalMicros += delta
		}
		if parsed.UsedDeltas && parsed.TotalMicros == 0 {
			parsed.UsedDeltas = false
		}
	}
	if !parsed.UsedDeltas {
		parsed.TotalMicros = int64(len(parsed.Samples))
	}
	parsed.parents = make(map[int]int, len(parsed.Nodes))
	for id, node := range parsed.Nodes {
		for _, child := range node.Children {
			if _, exists := parsed.parents[child]; !exists {
				parsed.parents[child] = id
			}
		}
	}
	return parsed, nil
}

// SelfMicros is each node's own sampled time, keyed by node id.
func (p *Profile) SelfMicros() map[int]int64 {
	self := make(map[int]int64, len(p.Nodes))
	for index, id := range p.Samples {
		if p.UsedDeltas {
			self[id] += p.TimeDeltas[index]
		} else {
			self[id]++
		}
	}
	return self
}

// InclusiveMicros is each node's sampled time including its descendants.
func (p *Profile) InclusiveMicros() map[int]int64 {
	self := p.SelfMicros()
	inclusive := make(map[int]int64, len(p.Nodes))
	var walk func(id int) int64
	walk = func(id int) int64 {
		if value, done := inclusive[id]; done {
			return value
		}
		// Guard against a malformed tree where a node reaches itself.
		inclusive[id] = 0
		total := self[id]
		for _, child := range p.Nodes[id].Children {
			total += walk(child)
		}
		inclusive[id] = total
		return total
	}
	ids := make([]int, 0, len(p.Nodes))
	for id := range p.Nodes {
		ids = append(ids, id)
	}
	sort.Ints(ids)
	for _, id := range ids {
		walk(id)
	}
	return inclusive
}

// FrameStat is one aggregated hotspot, ranked by self time.
type FrameStat struct {
	Frame           Frame
	SelfMicros      int64
	InclusiveMicros int64
	Samples         int
	SelfShare       float64
	InclusiveShare  float64
}

// FrameStats aggregates node time by frame key. Self time sums over every node that
// names the frame; inclusive time walks each sample's ancestor chain to root and adds
// that sample's weight once per unique frame key so recursion is deduplicated while
// disjoint call sites sum properly.
func (p *Profile) FrameStats() []FrameStat {
	self := p.SelfMicros()
	byKey := map[string]*FrameStat{}
	sampleCount := map[string]int{}
	for _, id := range p.Samples {
		sampleCount[p.Nodes[id].CallNode.Key()]++
	}
	for id, node := range p.Nodes {
		key := node.CallNode.Key()
		stat, ok := byKey[key]
		if !ok {
			stat = &FrameStat{Frame: node.CallNode}
			byKey[key] = stat
		}
		stat.SelfMicros += self[id]
	}
	for index, id := range p.Samples {
		weight := int64(1)
		if p.UsedDeltas {
			weight = p.TimeDeltas[index]
		}
		seen := map[string]bool{}
		visited := map[int]bool{}
		for curr := id; !visited[curr]; {
			visited[curr] = true
			node, ok := p.Nodes[curr]
			if !ok {
				break
			}
			key := node.CallNode.Key()
			if !seen[key] {
				seen[key] = true
				byKey[key].InclusiveMicros += weight
			}
			parent, hasParent := p.parents[curr]
			if !hasParent {
				break
			}
			curr = parent
		}
	}
	out := make([]FrameStat, 0, len(byKey))
	for key, stat := range byKey {
		stat.Samples = sampleCount[key]
		if p.TotalMicros > 0 {
			stat.SelfShare = float64(stat.SelfMicros) / float64(p.TotalMicros)
			stat.InclusiveShare = float64(stat.InclusiveMicros) / float64(p.TotalMicros)
		}
		out = append(out, *stat)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SelfMicros != out[j].SelfMicros {
			return out[i].SelfMicros > out[j].SelfMicros
		}
		if out[i].InclusiveMicros != out[j].InclusiveMicros {
			return out[i].InclusiveMicros > out[j].InclusiveMicros
		}
		return out[i].Frame.Key() < out[j].Frame.Key()
	})
	return out
}

// StackStat is one distinct leaf-to-root stack path.
type StackStat struct {
	Frames  []Frame
	Micros  int64
	Samples int
	Share   float64
}

// StackKey is the canonical identity of a stack path.
func StackKey(frames []Frame) string {
	keys := make([]string, len(frames))
	for i, frame := range frames {
		keys[i] = frame.Key()
	}
	return strings.Join(keys, " <- ")
}

// TopStacks groups samples by their full leaf-to-root path. The grouping is limited
// so a pathological profile cannot grow an unbounded map.
func (p *Profile) TopStacks(limit int) []StackStat {
	if limit <= 0 {
		limit = 1
	}
	byKey := map[string]*StackStat{}
	for index, id := range p.Samples {
		path := p.pathToRoot(id, 128)
		key := StackKey(path)
		stat, ok := byKey[key]
		if !ok {
			if len(byKey) >= 4096 {
				continue
			}
			stat = &StackStat{Frames: path}
			byKey[key] = stat
		}
		stat.Samples++
		if p.UsedDeltas {
			stat.Micros += p.TimeDeltas[index]
		} else {
			stat.Micros++
		}
	}
	out := make([]StackStat, 0, len(byKey))
	for _, stat := range byKey {
		if p.TotalMicros > 0 {
			stat.Share = float64(stat.Micros) / float64(p.TotalMicros)
		}
		out = append(out, *stat)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Micros != out[j].Micros {
			return out[i].Micros > out[j].Micros
		}
		if out[i].Samples != out[j].Samples {
			return out[i].Samples > out[j].Samples
		}
		return StackKey(out[i].Frames) < StackKey(out[j].Frames)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (p *Profile) pathToRoot(id int, maxDepth int) []Frame {
	path := make([]Frame, 0, 16)
	for depth := 0; depth < maxDepth; depth++ {
		node, ok := p.Nodes[id]
		if !ok {
			break
		}
		path = append(path, node.CallNode)
		parent := p.parents[id]
		if parent == 0 || parent == id {
			break
		}
		id = parent
	}
	return path
}

// UnresolvedFrames counts the distinct frames the profile could not attribute.
func (p *Profile) UnresolvedFrames() int {
	seen := map[string]bool{}
	for _, node := range p.Nodes {
		if node.CallNode.Unresolved() {
			seen[node.CallNode.Key()] = true
		}
	}
	return len(seen)
}
