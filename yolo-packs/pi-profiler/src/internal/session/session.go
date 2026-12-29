// Package session reads one Pi session transcript and answers the two questions the
// `--ui` window cannot: what a frame costs, and what the transcript is made of.
//
// The transcript is where pi core already records both. Every window of activity appends
// a `pi.core-responsiveness` record with the render count, the render time, the requests
// it coalesced and the full redraws; every entry carries its own type, so the bytes a
// whale adds can be counted against the bytes a conversation adds. Nothing here measures
// the live process — it reads a file that was written while it ran — so it is safe to run
// against a session in use and it reports what the file cannot say.
package session

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sort"
	"strings"
	"time"
)

// ReadCap bounds one transcript read. A long-lived session reaches tens of megabytes and
// grows; the cap is a disk guard, and a read that hits it says so rather than passing a
// partial transcript off as the whole.
const ReadCap int64 = 512 << 20

// The buckets a transcript's bytes are counted into. Every entry lands in exactly one, so
// the percentages add up and a reader can check the split against the file.
const (
	BucketConversation = "conversation"
	BucketToolOutput   = "tool-output"
	BucketWhale        = "whale"
	BucketCore         = "core"
	BucketSubagent     = "subagent"
	BucketCompaction   = "compaction"
	BucketOther        = "other"
)

// Bucket is one row of the composition: how many entries landed there and how many bytes
// they carried.
type Bucket struct {
	Name    string
	Entries int
	Bytes   int64
	// ModelVisible is the part of Bytes that is conversation the model is sent again:
	// `message` and `custom_message` entries. A `custom` entry is a session-log record the
	// TUI and the whale read back, and the model never sees it.
	ModelVisible int64
}

// Frames is the `pi.core-responsiveness` aggregate: what the TUI actually did over the
// stretch of the session that was active.
type Frames struct {
	Windows     int
	ActiveMs    float64
	Requests    int
	Coalesced   int
	Renders     int
	RenderMs    float64
	WaitMs      float64
	FullRedraws int
	// PerWindow is each window's mean render time in milliseconds: the window carries a
	// count and a total, so this is the only per-frame figure the log supports.
	PerWindow []float64
}

// MeanMs, P95Ms and MaxMs read PerWindow. The percentile is nearest-rank over the
// window means, so it says "a window's frames averaged this or slower", never a
// per-frame figure the log cannot support.
func (f Frames) MeanMs() float64 {
	if len(f.PerWindow) == 0 {
		return 0
	}
	var sum float64
	for _, value := range f.PerWindow {
		sum += value
	}
	return sum / float64(len(f.PerWindow))
}

func (f Frames) P95Ms() float64 {
	if len(f.PerWindow) == 0 {
		return 0
	}
	sorted := append([]float64(nil), f.PerWindow...)
	sort.Float64s(sorted)
	index := int(float64(len(sorted)) * 0.95)
	if index >= len(sorted) {
		index = len(sorted) - 1
	}
	return sorted[index]
}

func (f Frames) MaxMs() float64 {
	var worst float64
	for _, value := range f.PerWindow {
		if value > worst {
			worst = value
		}
	}
	return worst
}

// RendersPerSecond and RequestsPerSecond are over the measured active time, which is the
// only span the windows describe.
func (f Frames) RendersPerSecond() float64  { return perSecond(f.Renders, f.ActiveMs) }
func (f Frames) RequestsPerSecond() float64 { return perSecond(f.Requests, f.ActiveMs) }

// RenderShare is the fraction of the measured active time the TUI spent inside render.
// It is not a share of the whole session: an idle session records no windows at all.
func (f Frames) RenderShare() float64 {
	if f.ActiveMs <= 0 {
		return 0
	}
	return f.RenderMs / f.ActiveMs
}

// CoalescedShare is the fraction of render requests the throttle merged into another
// frame. A high share is the throttle working; it is not a saving in render cost.
func (f Frames) CoalescedShare() float64 {
	if f.Requests == 0 {
		return 0
	}
	return float64(f.Coalesced) / float64(f.Requests)
}

// Trend is one hour of the session, so a reader can see the cost move as the transcript
// grows instead of averaging a slow end together with a fast start.
type Trend struct {
	Hour     string
	ActiveMs float64
	Renders  int
	RenderMs float64
	Requests int
}

// MeanMs is that hour's mean render time.
func (t Trend) MeanMs() float64 {
	if t.Renders == 0 {
		return 0
	}
	return t.RenderMs / float64(t.Renders)
}

// TypeRow is one custom entry type's size and count. It is what turns "the whale wrote
// 4 MiB" into "this record was rewritten N times at M KiB each", which is the difference
// between one large record and a snapshot copied every turn.
type TypeRow struct {
	Type    string
	Entries int
	Bytes   int64
}

// MeanBytes is the average size of one such record.
func (r TypeRow) MeanBytes() float64 {
	if r.Entries == 0 {
		return 0
	}
	return float64(r.Bytes) / float64(r.Entries)
}

// Tool is one tool's calls: how many, how long in total, and the worst single call.
type Tool struct {
	Name  string
	Calls int
	Total time.Duration
	Max   time.Duration
}

// Stats is everything one transcript read produces.
type Stats struct {
	Path        string
	Entries     int
	Bytes       int64
	First       time.Time
	Last        time.Time
	Truncated   bool
	Unparseable int
	Buckets     []Bucket
	Frames      Frames
	Trend       []Trend
	Tools       []Tool
	Types       []TypeRow
}

// Wall is the stretch from the first entry to the last.
func (s Stats) Wall() time.Duration {
	if s.First.IsZero() || !s.Last.After(s.First) {
		return 0
	}
	return s.Last.Sub(s.First)
}

// Bucket returns the named row, or the zero row when the transcript held none.
func (s Stats) Bucket(name string) Bucket {
	for _, bucket := range s.Buckets {
		if bucket.Name == name {
			return bucket
		}
	}
	return Bucket{Name: name}
}

// WhaleShare is the whale's share of the transcript's bytes and of its entries. The two
// differ by an order of magnitude on a real session — a whale writes a few large records
// — so both are returned and neither is presented as "the" figure.
func (s Stats) WhaleShare() (bytes, entries float64) {
	if s.Bytes == 0 || s.Entries == 0 {
		return 0, 0
	}
	whale := s.Bucket(BucketWhale)
	return float64(whale.Bytes) / float64(s.Bytes), float64(whale.Entries) / float64(s.Entries)
}

// ToolTotal is every tool call's wall time summed, and its share of the session's wall.
func (s Stats) ToolTotal() (time.Duration, float64) {
	var total time.Duration
	for _, tool := range s.Tools {
		total += tool.Total
	}
	wall := s.Wall()
	if wall <= 0 {
		return total, 0
	}
	return total, total.Seconds() / wall.Seconds()
}

// entry is the part of one transcript line this package reads.
type entry struct {
	Type       string    `json:"type"`
	CustomType string    `json:"customType"`
	Timestamp  string    `json:"timestamp"`
	Message    *message  `json:"message"`
	Data       *respData `json:"data"`
}

type message struct {
	Role       string          `json:"role"`
	ToolCallID string          `json:"toolCallId"`
	ToolName   string          `json:"toolName"`
	Content    json.RawMessage `json:"content"`
}

type content struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type respData struct {
	WindowMs float64 `json:"windowMs"`
	Metrics  metrics `json:"metrics"`
}

type metrics struct {
	Render        span `json:"render"`
	RenderRequest span `json:"render_request"`
	Coalesced     span `json:"render_coalesced"`
	RenderWait    span `json:"render_wait"`
	FullRedraw    span `json:"full_redraw"`
}

type span struct {
	Count   int     `json:"count"`
	TotalMs float64 `json:"totalMs"`
	MaxMs   float64 `json:"maxMs"`
}

// Read streams one transcript. It never holds the file: a long session is tens of
// megabytes, and a reader that loaded it would be measuring the reader.
func Read(path string) (Stats, error) {
	file, err := os.Open(path)
	if err != nil {
		return Stats{}, err
	}
	defer file.Close()
	return ReadFrom(file, path, ReadCap)
}

// ReadFrom reads at most cap bytes from r. A cap of zero or less means ReadCap.
func ReadFrom(r io.Reader, path string, cap int64) (Stats, error) {
	if cap <= 0 {
		cap = ReadCap
	}
	stats := Stats{Path: path}
	buckets := map[string]*Bucket{}
	tools := map[string]*Tool{}
	pending := map[string]struct {
		name string
		at   time.Time
	}{}
	trend := map[string]*Trend{}
	types := map[string]*TypeRow{}

	reader := bufio.NewReaderSize(io.LimitReader(r, cap+1), 1<<20)
	var read int64
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			read += int64(len(line))
			if read > cap {
				stats.Truncated = true
				break
			}
			stats.Entries++
			stats.Bytes += int64(len(line))
			readLine(&stats, buckets, tools, pending, trend, types, line)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return Stats{}, err
		}
	}

	stats.Buckets = orderBuckets(buckets)
	stats.Tools = orderTools(tools)
	stats.Types = orderTypes(types)
	for _, row := range trend {
		stats.Trend = append(stats.Trend, *row)
	}
	sort.Slice(stats.Trend, func(i, j int) bool { return stats.Trend[i].Hour < stats.Trend[j].Hour })
	if stats.Frames.Windows > 0 {
		stats.Frames.PerWindow = append([]float64(nil), stats.Frames.PerWindow...)
	}
	return stats, nil
}

// readLine folds one line into the aggregates. A line that does not parse is counted and
// skipped: one torn write must not discard the rest of a session.
func readLine(stats *Stats, buckets map[string]*Bucket, tools map[string]*Tool,
	pending map[string]struct {
		name string
		at   time.Time
	}, trend map[string]*Trend, types map[string]*TypeRow, line []byte) {
	var parsed entry
	if err := json.Unmarshal(line, &parsed); err != nil {
		stats.Unparseable++
		addBucket(buckets, BucketOther, int64(len(line)), false)
		return
	}
	at, hasTime := parseTime(parsed.Timestamp)
	if hasTime {
		if stats.First.IsZero() || at.Before(stats.First) {
			stats.First = at
		}
		if stats.Last.IsZero() || at.After(stats.Last) {
			stats.Last = at
		}
	}

	if parsed.Type == "custom" && parsed.CustomType == "pi.core-responsiveness" && parsed.Data != nil {
		stats.addFrames(parsed.Data, at)
	}
	if parsed.Message != nil {
		switch parsed.Message.Role {
		case "assistant":
			if len(parsed.Message.Content) > 0 && parsed.Message.Content[0] == '[' {
				var calls []content
				if err := json.Unmarshal(parsed.Message.Content, &calls); err == nil {
					for _, call := range calls {
						if call.Type == "toolCall" && call.ID != "" {
							pending[call.ID] = struct {
								name string
								at   time.Time
							}{name: call.Name, at: at}
						}
					}
				}
			}
		case "toolResult":
			stats.addTool(tools, pending, parsed.Message, at)
		}
	}
	addBucket(buckets, classify(parsed), int64(len(line)), modelVisible(parsed))
	if parsed.Message == nil && parsed.CustomType != "" {
		row := types[parsed.CustomType]
		if row == nil {
			row = &TypeRow{Type: parsed.CustomType}
			types[parsed.CustomType] = row
		}
		row.Entries++
		row.Bytes += int64(len(line))
	}
	if parsed.Type == "custom" && parsed.CustomType == "pi.core-responsiveness" && parsed.Data != nil &&
		!at.IsZero() {
		hour := at.UTC().Format("2006-01-02T15")
		row := trend[hour]
		if row == nil {
			row = &Trend{Hour: hour}
			trend[hour] = row
		}
		row.ActiveMs += parsed.Data.WindowMs
		row.Renders += parsed.Data.Metrics.Render.Count
		row.RenderMs += parsed.Data.Metrics.Render.TotalMs
		row.Requests += parsed.Data.Metrics.RenderRequest.Count
	}
}

// addBucket folds one entry into its bucket. It is a method on the map's owner so the
// classification and the counting cannot drift apart.
func addBucket(buckets map[string]*Bucket, name string, bytes int64, visible bool) {
	bucket := buckets[name]
	if bucket == nil {
		bucket = &Bucket{Name: name}
		buckets[name] = bucket
	}
	bucket.Entries++
	bucket.Bytes += bytes
	if visible {
		bucket.ModelVisible += bytes
	}
}

func (s *Stats) addFrames(data *respData, at time.Time) {
	frames := &s.Frames
	frames.Windows++
	frames.ActiveMs += data.WindowMs
	frames.Requests += data.Metrics.RenderRequest.Count
	frames.Coalesced += data.Metrics.Coalesced.Count
	frames.Renders += data.Metrics.Render.Count
	frames.RenderMs += data.Metrics.Render.TotalMs
	frames.WaitMs += data.Metrics.RenderWait.TotalMs
	frames.FullRedraws += data.Metrics.FullRedraw.Count
	if data.Metrics.Render.Count > 0 {
		frames.PerWindow = append(frames.PerWindow, data.Metrics.Render.TotalMs/float64(data.Metrics.Render.Count))
	}
}

func (s *Stats) addTool(tools map[string]*Tool, pending map[string]struct {
	name string
	at   time.Time
}, result *message, at time.Time) {
	call, ok := pending[result.ToolCallID]
	if !ok {
		return
	}
	delete(pending, result.ToolCallID)
	name := call.name
	if name == "" {
		name = result.ToolName
	}
	if name == "" {
		name = "unknown"
	}
	var duration time.Duration
	if !at.IsZero() && !call.at.IsZero() {
		duration = at.Sub(call.at)
		if duration < 0 {
			return
		}
	}
	tool := tools[name]
	if tool == nil {
		tool = &Tool{Name: name}
		tools[name] = tool
	}
	tool.Calls++
	tool.Total += duration
	if duration > tool.Max {
		tool.Max = duration
	}
}

// classify names the bucket one entry belongs in. The order matters: a whale record is
// recognised by its custom type before the generic custom/core rules can claim it.
func classify(parsed entry) string {
	if parsed.Message != nil {
		if parsed.Message.Role == "toolResult" {
			return BucketToolOutput
		}
		return BucketConversation
	}
	switch {
	case strings.HasPrefix(parsed.CustomType, "work-control"):
		return BucketWhale
	case parsed.Type == "compaction":
		return BucketCompaction
	case strings.HasPrefix(parsed.CustomType, "subagent"):
		return BucketSubagent
	case strings.HasPrefix(parsed.CustomType, "pi."):
		return BucketCore
	default:
		return BucketOther
	}
}

// modelVisible is whether the entry is replayed to the model: a message, or a custom
// message the host injects into the conversation. A bare `custom` record is log-only.
func modelVisible(parsed entry) bool {
	return parsed.Message != nil || parsed.Type == "custom_message" || parsed.Type == "compaction"
}

func orderBuckets(buckets map[string]*Bucket) []Bucket {
	order := []string{BucketConversation, BucketToolOutput, BucketWhale, BucketCore,
		BucketSubagent, BucketCompaction, BucketOther}
	out := make([]Bucket, 0, len(order))
	for _, name := range order {
		if bucket := buckets[name]; bucket != nil {
			out = append(out, *bucket)
		}
	}
	return out
}

func orderTypes(types map[string]*TypeRow) []TypeRow {
	out := make([]TypeRow, 0, len(types))
	for _, row := range types {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Bytes != out[j].Bytes {
			return out[i].Bytes > out[j].Bytes
		}
		return out[i].Type < out[j].Type
	})
	return out
}

func orderTools(tools map[string]*Tool) []Tool {
	out := make([]Tool, 0, len(tools))
	for _, tool := range tools {
		out = append(out, *tool)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Total != out[j].Total {
			return out[i].Total > out[j].Total
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func parseTime(raw string) (time.Time, bool) {
	if raw == "" {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, false
	}
	return at, true
}

func perSecond(count int, activeMs float64) float64 {
	if activeMs <= 0 {
		return 0
	}
	return float64(count) / (activeMs / 1000)
}
