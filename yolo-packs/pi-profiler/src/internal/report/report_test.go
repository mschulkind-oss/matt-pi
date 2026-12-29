package report

import (
	"strings"
	"testing"
	"time"

	"github.com/mschulkind-oss/pi-profiler/internal/artifact"
	"github.com/mschulkind-oss/pi-profiler/internal/perf"
	"github.com/mschulkind-oss/pi-profiler/internal/profile"
)

const sampleProfile = `{
  "nodes": [
    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2]},
    {"id": 2, "callFrame": {"functionName": "renderTUI", "url": "file:///app/dist/tui.js", "lineNumber": 120}, "children": [3]},
    {"id": 3, "callFrame": {"functionName": "parseArgs", "url": "file:///app/dist/tui.js", "lineNumber": 44}, "children": []}
  ],
  "samples": [2, 2, 3, 3, 3, 2],
  "timeDeltas": [1000, 1000, 1000, 1000, 1000, 1000]
}`

func sampleInput(t *testing.T) Input {
	t.Helper()
	parsed, err := profile.Parse([]byte(sampleProfile))
	if err != nil {
		t.Fatal(err)
	}
	events, _ := perf.Parse([]byte(`{"event":"process_start","pid":7,"session":null,"version":"1.3.0","yoloVersion":"0.14.0+338","forkBuilds":"{\"pi\":{}}"}
{"event":"event_loop_stall","pid":7,"session":"s","gapMs":1200.5,"t":"2026-10-17T12:00:00Z"}
{"event":"wc_agent_end","pid":7,"session":"s","durMs":10,"t":"2026-10-17T12:00:01Z"}`))
	return Input{
		Target:      TargetInfo{PID: 7, Cmdline: "pi", Kind: "pi", Session: "s"},
		Inspector:   &InspectorInfo{Port: 9229, AlreadyOpen: true, IntervalUS: 10000, WindowSec: 6, AttachedAt: time.Date(2026, 10, 17, 12, 0, 0, 0, time.UTC)},
		Profile:     parsed,
		Perf:        PerfInfo{Dir: "/logs", Path: "/logs/perf-x-7.jsonl"},
		PerfSummary: perf.Summarize(events),
		Now:         time.Date(2026, 10, 17, 12, 1, 0, 0, time.UTC),
	}
}

func TestRenderRanksHotspotsWithSharesAndNamesThePessimism(t *testing.T) {
	lines := Render(sampleInput(t))
	body := strings.Join(lines, "\n")
	for _, want := range []string{
		"TARGET", "PERTURBATION", "PERF SPANS", "CPU SAMPLES",
		"TOP HOTSPOTS (by self time)", "TOP STACKS (leaf first)",
		"event_loop_stall: 1, worst 1200.5 ms",
		"wc_agent_end: 1 span(s)",
		"renderTUI", "50.0% self", "100.0% inclusive",
		"parseArgs", "50.0% self",
		"already open; no signal was sent",
		"summed sample intervals (timeDeltas)",
		"OQ-PP2 option D",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("report does not mention %q\n%s", want, body)
		}
	}
	// The hotspot ranking must lead with a frame that really is 50% of the window.
	frameLine := ""
	for _, line := range lines {
		if strings.Contains(line, "renderTUI") {
			frameLine = line
			break
		}
	}
	if !strings.Contains(frameLine, "50.0% self") || !strings.Contains(frameLine, "100.0% inclusive") {
		t.Errorf("hotspot line = %q", frameLine)
	}
}

func TestRenderMarksUnresolvedFramesInsteadOfNamingThem(t *testing.T) {
	in := sampleInput(t)
	in.Profile = mustParse(t, `{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "", "url": "", "lineNumber": -1}, "children": []}
	  ],
	  "samples": [1, 1],
	  "timeDeltas": [1000, 1000]
	}`)
	body := strings.Join(Render(in), "\n")
	if !strings.Contains(body, "1 frame(s) are unresolved") {
		t.Errorf("the report must count unresolved frames:\n%s", body)
	}
	if !strings.Contains(body, "cannot name it") {
		t.Errorf("an unnamed hotspot must say so rather than invent a name:\n%s", body)
	}
}

func TestRenderReportsTruncationsAndSpansOnlyMode(t *testing.T) {
	in := sampleInput(t)
	in.Profile = nil
	in.Inspector = nil
	in.Truncations = []artifact.Truncation{{Artifact: "cpuprofile.json", Total: 42 << 20,
		Reason: "exceeds the 16.0 MiB cap"}}
	body := strings.Join(Render(in), "\n")
	for _, want := range []string{"none: this run collected perf spans only", "no JS capture ran", "TRUNCATION"} {
		if !strings.Contains(body, want) {
			t.Errorf("report missing %q\n%s", want, body)
		}
	}
}

func TestRecordsAreSelfDescribingForAMachineReader(t *testing.T) {
	in := sampleInput(t)
	records := Records(in)
	kinds := map[string]int{}
	for _, record := range records {
		entry, ok := record.(map[string]any)
		if !ok {
			t.Fatalf("record is not a JSON object: %T", record)
		}
		kind, _ := entry["kind"].(string)
		kinds[kind]++
	}
	for _, want := range []string{"meta", "inspector", "stall", "perf_span", "hotspot", "stack"} {
		if kinds[want] == 0 {
			t.Errorf("sidecar has no %s record: %v", want, kinds)
		}
	}
	meta := records[0].(map[string]any)
	if meta["kind"] != "meta" || meta["target_pid"] != 7 || meta["denominator"] != "time_deltas" {
		t.Fatalf("meta = %+v", meta)
	}
	deferred, _ := meta["deferred"].([]string)
	if len(deferred) == 0 {
		t.Fatal("the sidecar must name what this cut deferred")
	}
	for _, record := range records {
		entry := record.(map[string]any)
		if entry["kind"] == "hotspot" && entry["attribution"] == nil {
			t.Fatalf("hotspot lacks an attribution: %+v", entry)
		}
	}
}

func TestRenderAndRecordsNameTriggerStallAndPostStallTiming(t *testing.T) {
	in := sampleInput(t)
	in.Arm = &ArmInfo{
		ThresholdMs:   500,
		ArmedAt:       time.Date(2026, 10, 17, 11, 59, 50, 0, time.UTC),
		Triggered:     true,
		TriggerGapMs:  700.5,
		TriggerAt:     "2026-10-17T12:00:00Z",
		TriggerMonoMs: 12345.0,
	}

	body := strings.Join(Render(in), "\n")
	for _, want := range []string{
		"STALL ARM",
		"threshold: 500 ms",
		"700.5 ms",
		"already ended when the capture window began",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("armed report missing %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, "--on-stall arm mode") {
		t.Errorf("armed report still lists --on-stall as deferred:\n%s", body)
	}

	records := Records(in)
	meta := records[0].(map[string]any)
	for _, item := range meta["deferred"].([]string) {
		if strings.Contains(item, "on-stall") {
			t.Errorf("sidecar meta still lists %q as deferred", item)
		}
	}
	var arm map[string]any
	for _, record := range records {
		entry := record.(map[string]any)
		if entry["kind"] == "arm" {
			arm = entry
			break
		}
	}
	if arm == nil {
		t.Fatal("sidecar has no arm record")
	}
	if arm["triggered"] != true || arm["trigger_gap_ms"] != 700.5 || arm["trigger_already_ended"] != true {
		t.Fatalf("arm record = %+v", arm)
	}
	timing, _ := arm["window_timing"].(string)
	if !strings.Contains(timing, "already ended") {
		t.Errorf("arm window_timing = %q, want note that trigger stall had already ended", timing)
	}
}

func TestRenderAndRecordsReportNoStallSeenWhenInterrupted(t *testing.T) {
	in := sampleInput(t)
	in.Profile = nil
	in.Inspector = nil
	in.Arm = &ArmInfo{
		ThresholdMs: 500,
		ArmedAt:     time.Date(2026, 10, 17, 11, 59, 50, 0, time.UTC),
		Triggered:   false,
	}

	body := strings.Join(Render(in), "\n")
	for _, want := range []string{
		"STALL ARM",
		"no stall at or above 500 ms was seen",
		"no signal was sent",
		"none: no stall was seen",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("interrupted armed report missing %q:\n%s", want, body)
		}
	}

	var arm map[string]any
	for _, record := range Records(in) {
		entry := record.(map[string]any)
		if entry["kind"] == "arm" {
			arm = entry
			break
		}
	}
	if arm == nil {
		t.Fatal("sidecar has no arm record")
	}
	if arm["triggered"] != false || arm["outcome"] != "no stall seen" {
		t.Fatalf("arm record = %+v", arm)
	}
}

func mustParse(t *testing.T, raw string) *profile.Profile {
	t.Helper()
	parsed, err := profile.Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestNoDeltaProfileOmitsMillisecondFields(t *testing.T) {
	in := sampleInput(t)
	in.Profile = mustParse(t, `{
	  "nodes": [
	    {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2]},
	    {"id": 2, "callFrame": {"functionName": "work", "url": "file:///a.js", "lineNumber": 1}, "children": []}
	  ],
	  "samples": [2, 2, 2],
	  "timeDeltas": []
	}`)

	body := strings.Join(Render(in), "\n")
	if strings.Contains(body, "of CPU time sampled") || strings.Contains(body, "3 sample(s), 0.0 ms") {
		t.Fatalf("text report formatted sample count as milliseconds when UsedDeltas=false:\n%s", body)
	}

	for _, rec := range Records(in) {
		m := rec.(map[string]any)
		switch m["kind"] {
		case "meta":
			if _, has := m["total_micros"]; has {
				t.Fatalf("meta record should not emit total_micros when UsedDeltas=false: %+v", m)
			}
		case "hotspot":
			if _, has := m["self_ms"]; has {
				t.Fatalf("hotspot record should not emit self_ms when UsedDeltas=false: %+v", m)
			}
			if _, has := m["inclusive_ms"]; has {
				t.Fatalf("hotspot record should not emit inclusive_ms when UsedDeltas=false: %+v", m)
			}
		case "stack":
			if _, has := m["ms"]; has {
				t.Fatalf("stack record should not emit ms when UsedDeltas=false: %+v", m)
			}
		}
	}

	summary := BuildSummary(in)
	if summary.TotalMs != 0 {
		t.Fatalf("Summary.TotalMs = %v, want 0 when UsedDeltas=false", summary.TotalMs)
	}
}
