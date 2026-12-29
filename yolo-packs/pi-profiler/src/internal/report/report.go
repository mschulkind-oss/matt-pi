// Package report renders the profiler's two artifacts: a ranked text report a human
// reads, and a JSONL sidecar a machine reads.
//
// The text is ranked by sampled cost and says, for each hotspot, what share of the
// window it is and where it lives. It never names a function as ours when the profile
// did not resolve it: source-map resolution is deferred (OQ-PP2 option D), so a frame
// in a built chunk is reported as that raw location, marked not resolved to source.
package report

import (
	"fmt"
	"strings"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/perf"
	"github.com/mschulkind-oss/pi-profiler/internal/profile"
)

// TargetInfo is the resolved target as the report names it.
type TargetInfo struct {
	PID     int
	Cmdline string
	Kind    string
	Session string
}

// InspectorInfo is what the capture did to the target, reported as the perturbation
// conditions downside (a) requires: a stall that vanished under measurement must be
// visible as one that vanished.
type InspectorInfo struct {
	Port         int
	AlreadyOpen  bool
	SignalSent   bool
	IntervalUS   int
	WindowSec    int
	AttachedAt   time.Time
	ClosedByTool bool
}

// PerfInfo is the perf-log read.
type PerfInfo struct {
	Dir       string
	Path      string
	NotFound  bool
	Truncated bool
	Skipped   int
}

// ArmInfo records an `--on-stall` armed run: the threshold it waited for, whether a
// qualifying `event_loop_stall` was seen, and the trigger stall's details when one was.
type ArmInfo struct {
	ThresholdMs   int
	ArmedAt       time.Time
	Triggered     bool
	TriggerGapMs  float64
	TriggerAt     string
	TriggerMonoMs float64
}

// Input is everything the two artifacts are rendered from.
type Input struct {
	Target      TargetInfo
	Arm         *ArmInfo
	Inspector   *InspectorInfo
	Profile     *profile.Profile
	Perf        PerfInfo
	PerfSummary perf.Summary
	TopStacks   int
	MaxFrames   int
	Truncations []artifact.Truncation
	Warnings    []string
	Now         time.Time
}

// DefaultTopStacks and DefaultMaxFrames bound the text report. The sidecar is bounded
// by the artifact store's byte cap.
const (
	DefaultTopStacks = 10
	DefaultMaxFrames = 15
)

// Render is the ranked text report.
func Render(in Input) []string {
	if in.TopStacks <= 0 {
		in.TopStacks = DefaultTopStacks
	}
	if in.MaxFrames <= 0 {
		in.MaxFrames = DefaultMaxFrames
	}
	var lines []string
	add := func(format string, args ...any) { lines = append(lines, fmt.Sprintf(format, args...)) }

	add("pi-profiler report — %s", in.Now.UTC().Format(time.RFC3339))
	add("")
	add("TARGET")
	add("  pid %d, kind %s, cmdline: %s", in.Target.PID, in.Target.Kind, orUnknown(in.Target.Cmdline))
	if in.Target.Session != "" {
		add("  session: %s", in.Target.Session)
	}
	add("")

	if in.Arm != nil {
		add("STALL ARM")
		add("  threshold: %d ms (armed at %s)", in.Arm.ThresholdMs, in.Arm.ArmedAt.UTC().Format(time.RFC3339))
		if in.Arm.Triggered {
			if in.Arm.TriggerAt != "" {
				add("  trigger: event_loop_stall of %.1f ms at %s", in.Arm.TriggerGapMs, in.Arm.TriggerAt)
			} else {
				add("  trigger: event_loop_stall of %.1f ms", in.Arm.TriggerGapMs)
			}
			add("  note: pi core writes event_loop_stall on the first tick after the gap, so this")
			add("        trigger stall had already ended when the capture window began; the profile")
			add("        captures the window after the stall, not the stall's own stack")
		} else {
			add("  no stall at or above %d ms was seen before the run ended; no signal was sent and no capture ran",
				in.Arm.ThresholdMs)
		}
		add("")
	}

	add("PERTURBATION")
	if in.Inspector == nil {
		add("  no JS capture ran; the target was never attached")
	} else {
		origin := "opened by this run (SIGUSR1)"
		if in.Inspector.AlreadyOpen {
			origin = "already open; no signal was sent"
		}
		add("  inspector: port %d, %s", in.Inspector.Port, origin)
		add("  window: %d s, sampling interval %d µs, attached %s",
			in.Inspector.WindowSec, in.Inspector.IntervalUS, in.Inspector.AttachedAt.UTC().Format(time.RFC3339))
		if in.Inspector.ClosedByTool {
			add("  after capture the inspector was closed (process._debugEnd()); it is not left armed")
		} else if in.Inspector.SignalSent {
			add("  WARNING: the inspector this run opened was not confirmed closed; a jail has one port")
		}
		add("  an attached inspector disables some V8 optimizations; a stall that vanishes here may be that")
	}
	add("")

	add("PERF SPANS")
	if in.Perf.NotFound {
		add("  no perf log for this pid under %s", orUnknown(in.Perf.Dir))
		add("  (the target may have opted out with PI_PERF_LOG=0, or not have started yet)")
	} else {
		add("  log: %s", in.Perf.Path)
		if in.Perf.Truncated {
			add("  WARNING: the log read hit the %s cap; older marks are not in this report",
				artifact.HumanBytes(perf.ReadCap))
		}
		if in.Perf.Skipped > 0 {
			add("  %d unreadable line(s) skipped (an append-only log's torn tail is normal)", in.Perf.Skipped)
		}
		for _, key := range []string{"version", "yoloVersion", "forkBuilds"} {
			if value := in.PerfSummary.Identity[key]; value != "" {
				add("  build identity %s: %s", key, value)
			}
		}
		add("  %d event(s)", in.PerfSummary.Total)
		if len(in.PerfSummary.Stalls) == 0 {
			add("  event_loop_stall: none in this log")
		} else {
			add("  event_loop_stall: %d, worst %.1f ms, %.1f ms total",
				len(in.PerfSummary.Stalls), in.PerfSummary.StallMsMax, in.PerfSummary.StallMsSum)
			for index, stall := range in.PerfSummary.Stalls {
				if index >= 5 {
					add("    ... and %d more", len(in.PerfSummary.Stalls)-5)
					break
				}
				add("    %.1f ms at %s", stallGapMs(stall), stall.Time)
			}
		}
		for _, span := range in.PerfSummary.Spans {
			add("  %s", span.Describe())
		}
	}
	add("")

	if in.Profile == nil {
		add("CPU SAMPLES")
		if in.Arm != nil && !in.Arm.Triggered {
			add("  none: no stall was seen before the run ended")
		} else {
			add("  none: this run collected perf spans only")
		}
	} else {
		add("CPU SAMPLES")
		denominator := "summed sample intervals (timeDeltas)"
		if !in.Profile.UsedDeltas {
			denominator = "sample count (the profile carried no usable timeDeltas)"
		}
		if in.Profile.UsedDeltas {
			add("  %d samples, %s of CPU time sampled, denominator: %s",
				len(in.Profile.Samples), humanMillis(in.Profile.TotalMicros), denominator)
		} else {
			add("  %d samples, denominator: %s",
				len(in.Profile.Samples), denominator)
		}
		if unresolved := in.Profile.UnresolvedFrames(); unresolved > 0 {
			add("  %d frame(s) are unresolved (no url, or no function name); they keep their raw location",
				unresolved)
		}
		add("  source maps are not resolved in this cut (deferred: OQ-PP2 option D); a frame in a built")
		add("  chunk is reported as that raw location, never as a guess at our source")
		add("")

		stats := in.Profile.FrameStats()
		add("TOP HOTSPOTS (by self time)")
		if len(stats) == 0 {
			add("  no frames to rank")
		}
		for index, stat := range stats {
			if index >= in.MaxFrames {
				add("  ... and %d more frame(s)", len(stats)-in.MaxFrames)
				break
			}
			add("  %2d. %5.1f%% self, %5.1f%% inclusive — %s", index+1,
				stat.SelfShare*100, stat.InclusiveShare*100, stat.Frame.Display())
			add("      %s", plainLanguage(stat))
		}
		add("")

		stacks := in.Profile.TopStacks(in.TopStacks)
		add("TOP STACKS (leaf first)")
		if len(stacks) == 0 {
			add("  no stacks to rank")
		}
		for index, stack := range stacks {
			add("  %2d. %5.1f%% — %s", index+1, stack.Share*100, stackLabel(stack.Frames))
			if in.Profile.UsedDeltas {
				add("      %d sample(s), %.1f ms", stack.Samples, float64(stack.Micros)/1000)
			} else {
				add("      %d sample(s)", stack.Samples)
			}
		}
		add("")
	}

	if len(in.Truncations) > 0 {
		add("TRUNCATION")
		for _, one := range in.Truncations {
			add("  %s", one.String())
		}
		add("")
	}
	for _, warning := range in.Warnings {
		add("WARNING: %s", warning)
	}
	if len(in.Warnings) > 0 {
		add("")
	}
	add("DEFERRED, and not decided here: heap snapshots, source-map resolution,")
	add("the artifact-retention policy, the CDP library choice, and delivery to other jails (OQ-PP1..OQ-PP4).")
	return lines
}

// plainLanguage is the one-sentence reading of a hotspot: how much of the window it
// is, and where the work sits. It stops at what the profile can support.
func plainLanguage(stat profile.FrameStat) string {
	where := stat.Frame.URL
	if where == "" {
		return fmt.Sprintf("unnamed work: %.1f%% of the window in %d sample(s), and the profile cannot name it",
			stat.SelfShare*100, stat.Samples)
	}
	if stat.Frame.Unresolved() {
		return fmt.Sprintf("work inside %s: %.1f%% of the window in %d sample(s); no function name resolved",
			where, stat.SelfShare*100, stat.Samples)
	}
	verbAge := ""
	if stat.SelfShare < 0.05 {
		verbAge = "barely "
	}
	return fmt.Sprintf("%s is %s%.1f%% of the window on its own work (%d sample(s)), %.1f%% including what it calls",
		stat.Frame.Function, verbAge, stat.SelfShare*100, stat.Samples, stat.InclusiveShare*100)
}

func stackLabel(frames []profile.Frame) string {
	if len(frames) == 0 {
		return "(empty)"
	}
	names := make([]string, len(frames))
	for i, frame := range frames {
		names[i] = frame.Function
		if names[i] == "" {
			names[i] = "(anonymous)"
		}
	}
	return strings.Join(names, " <- ")
}

func stallGapMs(event perf.Event) float64 {
	if value, ok := event.Fields["gapMs"].(float64); ok {
		return value
	}
	return event.DurMs
}

// humanMillis renders a microsecond total as the report's own unit. The artifact
// package's HumanBytes is for bytes; time keeps its own spelling.
func humanMillis(micros int64) string {
	millis := float64(micros) / 1000
	if millis >= 1000 {
		return fmt.Sprintf("%.1f s", millis/1000)
	}
	return fmt.Sprintf("%.1f ms", millis)
}

func orUnknown(value string) string {
	if value == "" {
		return "(unresolved)"
	}
	return value
}

// Attribution names how far a frame was resolved. It is always "raw-bundle" or
// "unresolved" in this cut; "source" arrives only when OQ-PP2 option D is ruled in.
func Attribution(frame profile.Frame) string {
	switch {
	case frame.Unresolved():
		return "unresolved"
	case frame.BundlePath():
		return "raw-bundle"
	default:
		return "raw"
	}
}
