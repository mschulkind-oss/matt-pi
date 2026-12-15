package uistat

import (
	"fmt"
	"time"
)

// Stalls is the event-loop stall evidence, already reduced from the perf log by the
// caller: this package stays free of the log's shape. The window figures are the stalls
// recorded DURING the measured interval; the log figures are the whole session, so the
// report can show a rate rising even when one window looks calm.
type Stalls struct {
	WindowCount int
	WindowMsSum float64
	WindowMsMax float64

	LogPath  string
	NotFound bool
	LogCount int
	LogMsSum float64
	LogMsMax float64
	LogSpan  time.Duration

	RecentCount int
	RecentMsSum float64
	RecentSpan  time.Duration
}

// RecentRate and SessionRate are stalls per minute over their own spans.
func (s Stalls) RecentRate() float64  { return perMinute(s.RecentCount, s.RecentSpan) }
func (s Stalls) SessionRate() float64 { return perMinute(s.LogCount, s.LogSpan) }

func perMinute(count int, span time.Duration) float64 {
	if span <= 0 {
		return 0
	}
	return float64(count) / span.Minutes()
}

// StalledShare is how much of the whole log's span the main thread spent stalled. It is
// the fraction of the session in which the interface could not draw at all.
func (s Stalls) StalledShare() float64 {
	if s.LogSpan <= 0 {
		return 0
	}
	return s.LogMsSum / 1000 / s.LogSpan.Seconds()
}

// Lines renders the text report. Every line states a measured number and what it was
// measured from; the verdict is Decide's, not this function's.
func Lines(w Window, stalls Stalls, top int) []string {
	if top <= 0 {
		top = 8
	}
	verdict := Decide(w)
	var lines []string
	add := func(format string, args ...any) { lines = append(lines, fmt.Sprintf(format, args...)) }

	add("UI RESPONSIVENESS — pid %d, %.1f s window (%s → %s)", w.PID, w.Wall.Seconds(),
		w.Start.UTC().Format("15:04:05"), w.End.UTC().Format("15:04:05"))
	add("")
	add("MAIN THREAD (tid %d)", w.MainTID)
	add("  on a CPU        %7.0f ms  (%4.1f%% of one core)", nsMs(w.Main.CPUNs), w.CPUShare()*100)
	add("  runnable, waiting %5.0f ms  (%4.1f%% of the window)  <- the scheduler, not the code", nsMs(w.Main.WaitNs), w.WaitShare()*100)
	add("  timeslices      %7d     (%.0f wakeups/s)", w.Main.Slices, w.WakeupsPerSecond())
	add("  whole process   %7.0f ms CPU over %d thread(s), %d task(s)", float64(w.Process.CPU().Milliseconds()), w.Threads, w.TaskCount)
	add("  writes          %7.0f /s, %.1f MiB over the window (all fds: a proxy, never a frame count)",
		w.WritesPerSecond(), float64(w.IO.Wchar)/(1<<20))
	add("")
	add("MACHINE")
	add("  machine busy    %7.1f cores of %d (idle %.1f%%) — the aggregate /proc/stat line", w.MachineCores(),
		w.Cores, w.MachineIdle()*100)
	add("  jail's own CPU  %7.1f cores (%.0f%% of what the machine used) — cgroup cpu.stat", w.JailCores(),
		share(w.JailCores(), w.MachineCores())*100)
	add("  CPU pressure    %7.1f%% some avg10, %.1f%% avg60, %.1f%% avg300 (host-wide, not this jail)",
		w.Pressure.Some10, w.Pressure.Some60, w.Pressure.Some300)
	add("  jail loadavg    %7.2f %.2f %.2f  (%d runnable / %d threads)", w.Load.One, w.Load.Five, w.Load.Fifteen,
		w.Load.Running, w.Load.Total)
	if w.Cgroup.Periods > 0 {
		add("  cgroup throttle %7d / %d periods, %.0f ms throttled", w.Cgroup.Throttled, w.Cgroup.Periods,
			float64(w.Cgroup.ThrottledUS)/1000)
	}
	add("")
	add("VERDICT: %s", verdict.Dominant)
	add("  %s", verdict.Reason)
	add("  rule: machine-load when runnable-wait >= %.0f%% of the window; session-cost when on-CPU >= %.0f%%",
		StarvedWaitShare*100, BusyCPUShare*100)
	add("")
	add("EVENT-LOOP STALLS (the target's own perf log)")
	if stalls.NotFound {
		add("  no perf log names this pid: the target opted out (PI_PERF_LOG=0) or has not started")
	} else {
		add("  in this window  %3d stall(s), %.0f ms total, worst %.0f ms", stalls.WindowCount, stalls.WindowMsSum, stalls.WindowMsMax)
		add("  last 5 minutes  %3d stall(s), %.0f ms total (%.1f per minute)", stalls.RecentCount, stalls.RecentMsSum, stalls.RecentRate())
		add("  whole session   %3d stall(s), %.0f ms total, worst %.0f ms over %s (%.1f per minute, %.1f%% of the session stalled)",
			stalls.LogCount, stalls.LogMsSum, stalls.LogMsMax, stalls.LogSpan.Round(time.Second), stalls.SessionRate(), stalls.StalledShare()*100)
	}
	add("")
	add("COMPETING PROCESSES (CPU over the same window)")
	if len(w.Competitors) == 0 {
		add("  none: no other process used CPU during the window")
	}
	for index, competitor := range w.Competitors {
		if index >= top {
			add("  ... %d more with measurable CPU", len(w.Competitors)-top)
			break
		}
		add("  pid %-7d %5.0f ms  %4.0f%% of a core  %s", competitor.PID,
			float64(competitor.CPU.Milliseconds()), competitor.Share*100, competitor.Label())
	}
	if len(w.ReadErrors) > 0 {
		add("")
		add("UNMEASURED")
		for _, reason := range w.ReadErrors {
			add("  %s", reason)
		}
	}
	add("")
	add("WHAT THIS CANNOT MEASURE")
	add("  - a frame: there is no frame counter outside the TUI, so per-frame wall time is not here;")
	add("    `tools/pi-ui-frame.mjs` times the board widget's own render function instead.")
	add("  - which function the main thread was in while it ran: that needs the CPU sampler (no --ui).")
	add("  - why a stall began: a stall is a gap in the event loop, and the log records the gap, not the cause.")
	add("  - anything inside a child process: a subagent runner's own cost is one competitor row, not a breakdown.")
	return lines
}

// Records is the machine-readable sidecar: one record per fact, so another agent can
// answer a follow-up without re-running the window.
func Records(w Window, stalls Stalls) []any {
	verdict := Decide(w)
	records := []any{
		map[string]any{"kind": "window", "pid": w.PID, "wallMs": w.Wall.Milliseconds(),
			"start": w.Start.UTC().Format(time.RFC3339Nano), "end": w.End.UTC().Format(time.RFC3339Nano),
			"cores": w.Cores, "threads": w.Threads, "tasks": w.TaskCount},
		map[string]any{"kind": "main-thread", "tid": w.MainTID, "cpuMs": nsMs(w.Main.CPUNs),
			"waitMs": nsMs(w.Main.WaitNs), "slices": w.Main.Slices, "cpuShare": w.CPUShare(),
			"waitShare": w.WaitShare(), "wakeupsPerSecond": w.WakeupsPerSecond()},
		map[string]any{"kind": "process", "cpuMs": w.Process.CPU().Milliseconds(),
			"writesPerSecond": w.WritesPerSecond(), "writeBytes": w.IO.Wchar},
		map[string]any{"kind": "machine", "jailCores": w.JailCores(), "machineCores": w.MachineCores(),
			"machineIdle":    w.MachineIdle(),
			"pressureSome10": w.Pressure.Some10, "pressureSome60": w.Pressure.Some60,
			"pressureSome300": w.Pressure.Some300, "load1": w.Load.One, "load5": w.Load.Five,
			"load15": w.Load.Fifteen, "running": w.Load.Running, "throttled": w.Cgroup.Throttled,
			"throttledMs": float64(w.Cgroup.ThrottledUS) / 1000},
		map[string]any{"kind": "verdict", "dominant": verdict.Dominant, "reason": verdict.Reason,
			"starvedWaitShare": StarvedWaitShare, "busyCPUShare": BusyCPUShare},
		map[string]any{"kind": "stalls", "inWindow": stalls.WindowCount, "inWindowMs": stalls.WindowMsSum,
			"inWindowWorstMs": stalls.WindowMsMax, "recentCount": stalls.RecentCount, "recentMs": stalls.RecentMsSum,
			"logCount": stalls.LogCount, "logMs": stalls.LogMsSum, "logWorstMs": stalls.LogMsMax,
			"logSpanSeconds": stalls.LogSpan.Seconds(), "stalledShare": stalls.StalledShare(),
			"path": stalls.LogPath, "notFound": stalls.NotFound},
	}
	for _, competitor := range w.Competitors {
		records = append(records, map[string]any{"kind": "competitor", "pid": competitor.PID,
			"name": competitor.Name, "cmd": competitor.Label(), "cpuMs": competitor.CPU.Milliseconds(),
			"share": competitor.Share})
	}
	for _, reason := range w.ReadErrors {
		records = append(records, map[string]any{"kind": "unmeasured", "reason": reason})
	}
	return records
}

func nsMs(ns uint64) float64 { return float64(ns) / 1e6 }

func share(part, whole float64) float64 {
	if whole <= 0 {
		return 0
	}
	return part / whole
}
