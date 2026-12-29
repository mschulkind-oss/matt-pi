package report

import (
	"github.com/mschulkind-oss/pi-profiler/internal/profile"
)

// Records is the JSONL sidecar: one line per record, so another agent can analyze the
// capture without re-running it. Nothing here needs more than a JSON parser.
func Records(in Input) []any {
	if in.TopStacks <= 0 {
		in.TopStacks = DefaultTopStacks
	}
	if in.MaxFrames <= 0 {
		in.MaxFrames = DefaultMaxFrames
	}
	records := []any{metaRecord(in)}
	for _, warning := range in.Warnings {
		records = append(records, map[string]any{"kind": "warning", "message": warning})
	}
	if in.Arm != nil {
		arm := map[string]any{
			"kind":         "arm",
			"threshold_ms": in.Arm.ThresholdMs,
			"armed_at":     in.Arm.ArmedAt.UTC().Format("2006-01-02T15:04:05Z"),
			"triggered":    in.Arm.Triggered,
		}
		if in.Arm.Triggered {
			arm["trigger_gap_ms"] = in.Arm.TriggerGapMs
			if in.Arm.TriggerAt != "" {
				arm["trigger_at"] = in.Arm.TriggerAt
			}
			if in.Arm.TriggerMonoMs > 0 {
				arm["trigger_mono_ms"] = in.Arm.TriggerMonoMs
			}
			arm["trigger_already_ended"] = true
			arm["window_timing"] = "post-stall: pi core writes event_loop_stall on the first tick after the gap, so the trigger stall had already ended when the capture window began"
		} else {
			arm["outcome"] = "no stall seen"
		}
		records = append(records, arm)
	}
	if in.Inspector != nil {
		records = append(records, map[string]any{
			"kind": "inspector", "port": in.Inspector.Port, "already_open": in.Inspector.AlreadyOpen,
			"signal_sent": in.Inspector.SignalSent, "sampling_interval_us": in.Inspector.IntervalUS,
			"window_seconds": in.Inspector.WindowSec, "attached_at": in.Inspector.AttachedAt.UTC().Format("2006-01-02T15:04:05Z"),
			"closed_by_tool": in.Inspector.ClosedByTool,
		})
	}
	for _, stall := range in.PerfSummary.Stalls {
		records = append(records, map[string]any{
			"kind": "stall", "event": "event_loop_stall", "gap_ms": stallGapMs(stall),
			"at": stall.Time, "mono_ms": stall.MonoMs, "pid": stall.PID,
		})
	}
	for _, span := range in.PerfSummary.Spans {
		records = append(records, map[string]any{
			"kind": "perf_span", "event": span.Event, "count": span.Count, "total_ms": span.TotalMs,
			"max_ms": span.MaxMs, "last_at": span.LastTime,
		})
	}
	if in.Profile != nil {
		for index, stat := range in.Profile.FrameStats() {
			if index >= in.MaxFrames {
				break
			}
			records = append(records, hotspotRecord(index+1, stat, in.Profile.UsedDeltas))
		}
		for index, stack := range in.Profile.TopStacks(in.TopStacks) {
			records = append(records, stackRecord(index+1, stack, in.Profile.UsedDeltas))
		}
	}
	for _, one := range in.Truncations {
		records = append(records, one.Map())
	}
	return records
}

func metaRecord(in Input) map[string]any {
	meta := map[string]any{
		"kind":           "meta",
		"tool":           "pi-profiler",
		"generated_at":   in.Now.UTC().Format("2006-01-02T15:04:05Z"),
		"target_pid":     in.Target.PID,
		"target_kind":    in.Target.Kind,
		"target_cmdline": in.Target.Cmdline,
		"perf_log":       in.Perf.Path,
		"perf_log_found": !in.Perf.NotFound,
		"perf_events":    in.PerfSummary.Total,
		"deferred": []string{"heap snapshots", "source-map resolution",
			"artifact-retention policy", "CDP library choice (OQ-PP4)", "delivery to other jails (OQ-PP1)"},
	}
	if in.Target.Session != "" {
		meta["target_session"] = in.Target.Session
	}
	if in.Profile != nil {
		denominator := "time_deltas"
		if !in.Profile.UsedDeltas {
			denominator = "samples"
		}
		meta["samples"] = len(in.Profile.Samples)
		meta["denominator"] = denominator
		if in.Profile.UsedDeltas {
			meta["total_micros"] = in.Profile.TotalMicros
		} else {
			meta["total_samples"] = in.Profile.TotalMicros
		}
		meta["unresolved_frames"] = in.Profile.UnresolvedFrames()
	}
	return meta
}

func hotspotRecord(rank int, stat profile.FrameStat, usedDeltas bool) map[string]any {
	rec := map[string]any{
		"kind": "hotspot", "rank": rank, "function": stat.Frame.Function, "file": stat.Frame.URL,
		"line": stat.Frame.Line, "column": stat.Frame.Column, "attribution": Attribution(stat.Frame),
		"samples": stat.Samples, "self_share": stat.SelfShare, "inclusive_share": stat.InclusiveShare,
		"denominator": denominatorName(usedDeltas),
	}
	if usedDeltas {
		rec["self_ms"] = float64(stat.SelfMicros) / 1000
		rec["inclusive_ms"] = float64(stat.InclusiveMicros) / 1000
	}
	return rec
}

func stackRecord(rank int, stack profile.StackStat, usedDeltas bool) map[string]any {
	frames := make([]map[string]any, len(stack.Frames))
	for i, frame := range stack.Frames {
		frames[i] = map[string]any{
			"function": frame.Function, "file": frame.URL, "line": frame.Line, "column": frame.Column,
			"attribution": Attribution(frame),
		}
	}
	rec := map[string]any{
		"kind": "stack", "rank": rank, "share": stack.Share, "samples": stack.Samples,
		"frames": frames,
	}
	if usedDeltas {
		rec["ms"] = float64(stack.Micros) / 1000
	}
	return rec
}

func denominatorName(usedDeltas bool) string {
	if usedDeltas {
		return "time_deltas"
	}
	return "samples"
}
