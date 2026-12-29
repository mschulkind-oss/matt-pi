package report

import (
	"math"
	"time"
)

// SummarySchema is the version of the summary artifact's shape. A consumer that diffs
// two runs compares the schema first: a shape change is not a performance change.
const SummarySchema = 1

// SummaryTopFrames is how many hotspots the summary names. It is a constant and not a
// flag: the comparison this artifact exists for is the top fifteen functions, and a
// depth the caller could change would make two runs' summaries incomparable.
const SummaryTopFrames = 15

// Summary is the machine-readable comparison artifact (`summary.json`): the sample
// count and, for the top fifteen frames, self and inclusive percent in rank order.
//
// It exists because the ranked text report is read and the JSONL sidecar is
// event-shaped: neither answers "what moved between these two captures" without a
// reader that knows the profiler's record kinds. This file is one object with a stable
// key order, so a before/after pair diffs mechanically — `diff a/summary.json
// b/summary.json` names the functions whose share moved and nothing else.
type Summary struct {
	Schema       int               `json:"schema"`
	Tool         string            `json:"tool"`
	GeneratedAt  string            `json:"generated_at"`
	Target       SummaryTarget     `json:"target"`
	Inspector    *SummaryInspector `json:"inspector"`
	Captured     bool              `json:"captured"`
	Samples      int               `json:"samples"`
	Denominator  string            `json:"denominator"`
	TotalMs      float64           `json:"total_ms,omitempty"`
	HotspotCount int               `json:"hotspot_count"`
	Hotspots     []SummaryHotspot  `json:"hotspots"`
}

// SummaryTarget identifies what was profiled, so two summaries can be compared only
// when they are about the same kind of target.
type SummaryTarget struct {
	PID     int    `json:"pid"`
	Kind    string `json:"kind"`
	Session string `json:"session,omitempty"`
}

// SummaryInspector is the perturbation the numbers were taken under: a share measured
// through a signalled inspector and one measured through an already-open listener are
// not the same measurement.
type SummaryInspector struct {
	Port             int  `json:"port"`
	WindowSeconds    int  `json:"window_seconds"`
	SamplingInterval int  `json:"sampling_interval_us"`
	SignalSent       bool `json:"signal_sent"`
	AlreadyOpen      bool `json:"already_open"`
}

// SummaryHotspot is one ranked frame: what it is, where it lives, and the two shares
// the comparison reads.
type SummaryHotspot struct {
	Rank             int     `json:"rank"`
	Function         string  `json:"function"`
	File             string  `json:"file"`
	Line             int     `json:"line"`
	Attribution      string  `json:"attribution"`
	SelfPercent      float64 `json:"self_percent"`
	InclusivePercent float64 `json:"inclusive_percent"`
	Samples          int     `json:"samples"`
}

// BuildSummary renders the comparison artifact from the same Input the report reads.
// A run that collected no profile still gets a summary — with captured false and no
// hotspots — so a consumer reads one artifact name and never has to guess whether the
// absence of the file means "no capture" or "an older tool".
func BuildSummary(in Input) Summary {
	summary := Summary{
		Schema:      SummarySchema,
		Tool:        "pi-profiler",
		GeneratedAt: in.Now.UTC().Format(time.RFC3339),
		Target:      SummaryTarget{PID: in.Target.PID, Kind: in.Target.Kind, Session: in.Target.Session},
		Denominator: "none",
		Hotspots:    []SummaryHotspot{},
	}
	if in.Inspector != nil {
		summary.Inspector = &SummaryInspector{
			Port:             in.Inspector.Port,
			WindowSeconds:    in.Inspector.WindowSec,
			SamplingInterval: in.Inspector.IntervalUS,
			SignalSent:       in.Inspector.SignalSent,
			AlreadyOpen:      in.Inspector.AlreadyOpen,
		}
	}
	if in.Profile == nil {
		return summary
	}
	summary.Captured = true
	summary.Samples = len(in.Profile.Samples)
	summary.Denominator = "samples"
	if in.Profile.UsedDeltas {
		summary.Denominator = "time_deltas"
		summary.TotalMs = millis(in.Profile.TotalMicros)
	}
	stats := in.Profile.FrameStats()
	summary.HotspotCount = len(stats)
	for index, stat := range stats {
		if index >= SummaryTopFrames {
			break
		}
		summary.Hotspots = append(summary.Hotspots, SummaryHotspot{
			Rank:             index + 1,
			Function:         stat.Frame.Function,
			File:             stat.Frame.URL,
			Line:             stat.Frame.Line,
			Attribution:      Attribution(stat.Frame),
			SelfPercent:      percent(stat.SelfShare),
			InclusivePercent: percent(stat.InclusiveShare),
			Samples:          stat.Samples,
		})
	}
	return summary
}

// percent turns a share of the window into a two-decimal percentage. The rounding is
// what makes two runs diff cleanly: an unrounded float prints its full binary
// expansion, and a share that did not move would still print differently.
func percent(share float64) float64 {
	return math.Round(share*100*100) / 100
}

func millis(micros int64) float64 {
	return math.Round(float64(micros)/1000*1000) / 1000
}
