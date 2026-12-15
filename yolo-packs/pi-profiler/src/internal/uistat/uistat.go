// Package uistat measures a live Pi's UI responsiveness from outside the process, with
// no inspector, no signal and no pause.
//
// The question it exists to answer is the owner's: the interface feels slow — is that
// this session's own work (per-turn cost that grows with context, render work on the
// main thread) or the machine refusing to run the main thread (other lanes, builds,
// tests)? Those two have the same symptom and opposite fixes, so the package measures
// both sides of the same interval:
//
//   - the target's MAIN THREAD scheduler accounting (`/proc/<pid>/task/<pid>/schedstat`),
//     which splits its wall time into "on a CPU" and "runnable, waiting for a CPU";
//   - the jail's own CPU consumption (`cpu.stat`) and its CPU pressure (`pressure/cpu`),
//     which say whether the machine is oversubscribed;
//   - every other process's CPU delta, ranked, which names the competitors;
//   - the target's write-syscall rate (`/proc/<pid>/io`), a proxy for repaints that is
//     never reported as a frame count.
//
// The split in the first bullet is the whole verdict. A main thread that burns CPU is
// doing work (session cost); a main thread that is runnable but not running is being
// denied a CPU (machine load). `Decide` states which, from those numbers alone.
package uistat

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// userHZ is the fixed clock-tick rate of `/proc/<pid>/stat`'s utime/stime fields.
// Linux fixes USER_HZ at 100 for every /proc consumer; it is not the kernel's HZ.
const userHZ = 100

// Sched is one thread's cumulative scheduler accounting (`schedstat(5)`): nanoseconds
// spent on a CPU, nanoseconds spent runnable but waiting for one, and the number of
// timeslices it ran. The middle number is the one that separates a slow program from a
// starved one.
type Sched struct {
	CPUNs  uint64
	WaitNs uint64
	Slices uint64
}

// ParseSchedstat reads the three fields of a schedstat line. A short line is an error:
// a kernel that reports two fields cannot answer the question this package asks.
func ParseSchedstat(body string) (Sched, error) {
	fields := strings.Fields(strings.TrimSpace(body))
	if len(fields) < 3 {
		return Sched{}, fmt.Errorf("schedstat needs 3 fields, got %d", len(fields))
	}
	values := make([]uint64, 3)
	for index := range values {
		parsed, err := strconv.ParseUint(fields[index], 10, 64)
		if err != nil {
			return Sched{}, fmt.Errorf("schedstat field %d: %w", index, err)
		}
		values[index] = parsed
	}
	return Sched{CPUNs: values[0], WaitNs: values[1], Slices: values[2]}, nil
}

// Since is the accounting between two readings of the same thread. A counter that went
// backwards (a recycled tid) reads as zero rather than as a negative or a huge number.
func (s Sched) Since(before Sched) Sched {
	return Sched{CPUNs: sub(s.CPUNs, before.CPUNs), WaitNs: sub(s.WaitNs, before.WaitNs),
		Slices: sub(s.Slices, before.Slices)}
}

// ProcStat is the part of `/proc/<pid>/stat` this package reads.
type ProcStat struct {
	Name       string
	UtimeTicks uint64
	StimeTicks uint64
	Threads    int
}

// ParseProcStat reads utime, stime and num_threads. The comm field is parenthesized and
// may itself contain spaces and parentheses, so the fields are counted from the LAST
// ')' — the only safe split for this file.
func ParseProcStat(body string) (ProcStat, error) {
	open := strings.IndexByte(body, '(')
	close := strings.LastIndexByte(body, ')')
	if open < 0 || close < open {
		return ProcStat{}, fmt.Errorf("/proc stat has no comm field")
	}
	stat := ProcStat{Name: body[open+1 : close]}
	rest := strings.Fields(body[close+1:])
	// rest[0] is field 3 (state), so field N is rest[N-3].
	field := func(n int) (string, error) {
		index := n - 3
		if index < 0 || index >= len(rest) {
			return "", fmt.Errorf("/proc stat is missing field %d", n)
		}
		return rest[index], nil
	}
	utime, err := field(14)
	if err != nil {
		return ProcStat{}, err
	}
	stime, err := field(15)
	if err != nil {
		return ProcStat{}, err
	}
	threads, err := field(20)
	if err != nil {
		return ProcStat{}, err
	}
	if stat.UtimeTicks, err = strconv.ParseUint(utime, 10, 64); err != nil {
		return ProcStat{}, fmt.Errorf("/proc stat utime: %w", err)
	}
	if stat.StimeTicks, err = strconv.ParseUint(stime, 10, 64); err != nil {
		return ProcStat{}, fmt.Errorf("/proc stat stime: %w", err)
	}
	parsed, err := strconv.Atoi(threads)
	if err != nil {
		return ProcStat{}, fmt.Errorf("/proc stat num_threads: %w", err)
	}
	stat.Threads = parsed
	return stat, nil
}

// CPU is this process's cumulative CPU time, from utime+stime.
func (p ProcStat) CPU() time.Duration {
	return time.Duration(p.UtimeTicks+p.StimeTicks) * time.Second / userHZ
}

// Since is the CPU time and thread count change between two readings.
func (p ProcStat) Since(before ProcStat) ProcStat {
	return ProcStat{Name: p.Name, UtimeTicks: sub(p.UtimeTicks, before.UtimeTicks),
		StimeTicks: sub(p.StimeTicks, before.StimeTicks), Threads: p.Threads}
}

// CgroupCPU is the cgroup's cumulative CPU use and throttling.
type CgroupCPU struct {
	UsageUS     uint64
	ThrottledUS uint64
	Periods     uint64
	Throttled   uint64
}

// ParseCPUStat reads the `cpu.stat` counters. Unknown keys are ignored, so a newer
// kernel's extra lines do not break the read.
func ParseCPUStat(body string) (CgroupCPU, error) {
	var out CgroupCPU
	seen := false
	for _, line := range strings.Split(body, "\n") {
		fields := strings.Fields(line)
		if len(fields) != 2 {
			continue
		}
		value, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			continue
		}
		switch fields[0] {
		case "usage_usec":
			out.UsageUS, seen = value, true
		case "throttled_usec":
			out.ThrottledUS = value
		case "nr_periods":
			out.Periods = value
		case "nr_throttled":
			out.Throttled = value
		}
	}
	if !seen {
		return CgroupCPU{}, fmt.Errorf("cpu.stat has no usage_usec")
	}
	return out, nil
}

// Since is the cgroup's usage change between two readings.
func (c CgroupCPU) Since(before CgroupCPU) CgroupCPU {
	return CgroupCPU{UsageUS: sub(c.UsageUS, before.UsageUS),
		ThrottledUS: sub(c.ThrottledUS, before.ThrottledUS),
		Periods:     sub(c.Periods, before.Periods), Throttled: sub(c.Throttled, before.Throttled)}
}

// Pressure is the "some" line of `/proc/pressure/cpu`: the share of time at least one
// task was stalled waiting for a CPU, as the kernel's own exponentially weighted
// averages.
type Pressure struct {
	Some10  float64
	Some60  float64
	Some300 float64
}

// ParsePressure reads the `some` line of a pressure file.
func ParsePressure(body string) (Pressure, error) {
	for _, line := range strings.Split(body, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != "some" {
			continue
		}
		var out Pressure
		for _, field := range fields[1:] {
			key, value, ok := strings.Cut(field, "=")
			if !ok {
				continue
			}
			parsed, err := strconv.ParseFloat(value, 64)
			if err != nil {
				continue
			}
			switch key {
			case "avg10":
				out.Some10 = parsed
			case "avg60":
				out.Some60 = parsed
			case "avg300":
				out.Some300 = parsed
			}
		}
		return out, nil
	}
	return Pressure{}, fmt.Errorf("pressure file has no `some` line")
}

// IO is the part of `/proc/<pid>/io` this package reads: write syscalls and the bytes
// they carried. It covers every descriptor, so it is a proxy for how much the process
// writes, never a count of rendered frames.
type IO struct {
	Syscw uint64
	Wchar uint64
}

// ParseIO reads syscw and wchar.
func ParseIO(body string) (IO, error) {
	var out IO
	seen := false
	for _, line := range strings.Split(body, "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok {
			continue
		}
		parsed, err := strconv.ParseUint(strings.TrimSpace(value), 10, 64)
		if err != nil {
			continue
		}
		switch key {
		case "syscw":
			out.Syscw, seen = parsed, true
		case "wchar":
			out.Wchar = parsed
		}
	}
	if !seen {
		return IO{}, fmt.Errorf("/proc io has no syscw")
	}
	return out, nil
}

// Since is the write change between two readings.
func (i IO) Since(before IO) IO {
	return IO{Syscw: sub(i.Syscw, before.Syscw), Wchar: sub(i.Wchar, before.Wchar)}
}

// MachineCPU is the aggregate `cpu` line of `/proc/stat`, as the kernel's own view of
// every CPU the jail can see. It is what says whether the machine is saturated: a
// container whose own cgroup counters read a few cores while this reads every core busy
// is sharing a loaded host, not slow in its own code.
type MachineCPU struct {
	User, Nice, System, Idle, Iowait, IRQ, SoftIRQ, Steal uint64
}

// ParseMachineCPU reads the first `cpu ` line of /proc/stat. Guest time is deliberately
// not added: the kernel already counts it in user and nice, and adding it again would
// inflate the busy figure.
func ParseMachineCPU(body string) (MachineCPU, error) {
	for _, line := range strings.Split(body, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 9 || fields[0] != "cpu" {
			continue
		}
		values := make([]uint64, 8)
		for index := range values {
			parsed, err := strconv.ParseUint(fields[index+1], 10, 64)
			if err != nil {
				return MachineCPU{}, fmt.Errorf("/proc/stat field %d: %w", index+1, err)
			}
			values[index] = parsed
		}
		return MachineCPU{User: values[0], Nice: values[1], System: values[2], Idle: values[3],
			Iowait: values[4], IRQ: values[5], SoftIRQ: values[6], Steal: values[7]}, nil
	}
	return MachineCPU{}, fmt.Errorf("/proc/stat has no aggregate cpu line")
}

// Total and Busy are the tick counts; IdleTicks is idle plus iowait.
func (m MachineCPU) Total() uint64 {
	return m.User + m.Nice + m.System + m.Idle + m.Iowait + m.IRQ + m.SoftIRQ + m.Steal
}

func (m MachineCPU) Busy() uint64 { return m.Total() - m.Idle - m.Iowait }

// Since is the tick change between two readings.
func (m MachineCPU) Since(before MachineCPU) MachineCPU {
	return MachineCPU{User: sub(m.User, before.User), Nice: sub(m.Nice, before.Nice),
		System: sub(m.System, before.System), Idle: sub(m.Idle, before.Idle),
		Iowait: sub(m.Iowait, before.Iowait), IRQ: sub(m.IRQ, before.IRQ),
		SoftIRQ: sub(m.SoftIRQ, before.SoftIRQ), Steal: sub(m.Steal, before.Steal)}
}

// Load is `/proc/loadavg`. Inside a jail it counts the jail's own processes only, so it
// is never the host's load.
type Load struct {
	One     float64
	Five    float64
	Fifteen float64
	Running int
	Total   int
}

// ParseLoadavg reads the three averages and the running/total pair.
func ParseLoadavg(body string) (Load, error) {
	fields := strings.Fields(strings.TrimSpace(body))
	if len(fields) < 4 {
		return Load{}, fmt.Errorf("loadavg needs 4 fields, got %d", len(fields))
	}
	var out Load
	for index, target := range []*float64{&out.One, &out.Five, &out.Fifteen} {
		parsed, err := strconv.ParseFloat(fields[index], 64)
		if err != nil {
			return Load{}, fmt.Errorf("loadavg field %d: %w", index, err)
		}
		*target = parsed
	}
	if running, total, ok := strings.Cut(fields[3], "/"); ok {
		out.Running, _ = strconv.Atoi(running)
		out.Total, _ = strconv.Atoi(total)
	}
	return out, nil
}

func sub(after, before uint64) uint64 {
	if after < before {
		return 0
	}
	return after - before
}
