package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const offlineFixture = `{"nodes":[{"id":1,"callFrame":{"functionName":"(root)","url":"","lineNumber":-1},"children":[2,3]},{"id":2,"callFrame":{"functionName":"(idle)","url":"","lineNumber":-1}},{"id":3,"callFrame":{"functionName":"work","url":"file:///private/app.js","lineNumber":7}}],"samples":[3,2,3,2],"timeDeltas":[5000000,10000,10000,10000],"startTime":100,"endTime":5030100}`

func savedOfflineProfile(t *testing.T, raw string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "cpuprofile.json")
	if err := os.WriteFile(p, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func offlineJSON(t *testing.T, args ...string) map[string]any {
	t.Helper()
	var out, errs bytes.Buffer
	code := Run(context.Background(), append([]string{"report"}, args...), &out, &errs)
	if code != 0 {
		t.Fatalf("report exit %d: %s\n%s", code, errs.String(), out.String())
	}
	if errs.Len() != 0 {
		t.Fatalf("JSON report diagnostics: %s", errs.String())
	}
	var d map[string]any
	if err := json.Unmarshal(out.Bytes(), &d); err != nil {
		t.Fatalf("stdout must be one JSON document: %v: %s", err, out.String())
	}
	return d
}

func TestOfflineReportUsesSampleCountsAndDisclosesInitialGap(t *testing.T) {
	p := savedOfflineProfile(t, offlineFixture)
	before, _ := os.ReadDir(filepath.Dir(p))
	// This is a correlation label, not a live target. The process need not exist.
	d := offlineJSON(t, p, "--json", "--pid", "99999999")
	if d["record_version"] != float64(1) || d["samples"] != float64(4) {
		t.Fatalf("bad report identity/count: %#v", d)
	}
	if d["duration_ms"] != float64(5030) {
		t.Fatalf("duration must remain separate from CPU/sample percentages: %#v", d)
	}
	found := false
	for _, raw := range d["frames"].([]any) {
		f := raw.(map[string]any)
		if f["function"] == "work" {
			found = true
			if f["self_samples"] != float64(2) || f["sample_percent"] != float64(50) {
				t.Fatalf("initial gap must not become a 99%% CPU claim: %#v", f)
			}
		}
	}
	if !found {
		t.Fatal("work frame absent")
	}
	gaps := d["gaps"].([]any)
	if len(gaps) != 1 || gaps[0].(map[string]any)["sample_index"] != float64(0) {
		t.Fatalf("startup gap missing: %#v", gaps)
	}
	if len(d["warnings"].([]any)) == 0 {
		t.Fatal("large gap and missing wall-clock metadata require warnings")
	}
	after, _ := os.ReadDir(filepath.Dir(p))
	if len(after) != len(before) {
		t.Fatal("stdout-only report must not write beside input")
	}
}

func TestOfflineReportCountsRecursiveFramesOncePerSample(t *testing.T) {
	raw := `{"nodes":[{"id":1,"callFrame":{"functionName":"recur","url":"app.js","lineNumber":0},"children":[2]},{"id":2,"callFrame":{"functionName":"recur","url":"app.js","lineNumber":0},"children":[3]},{"id":3,"callFrame":{"functionName":"leaf","url":"app.js","lineNumber":1}}],"samples":[3],"timeDeltas":[10000],"startTime":0,"endTime":10000}`
	d := offlineJSON(t, savedOfflineProfile(t, raw), "--json")
	for _, f := range d["frames"].([]any) {
		r := f.(map[string]any)
		if r["function"] == "recur" && r["inclusive_samples"] != float64(1) {
			t.Fatalf("recursive occurrences are not unique samples: %#v", r)
		}
	}
}

func TestOfflineReportLatestRecorderAndPrivateBundle(t *testing.T) {
	// Bundle output intentionally rejects the system temporary directory. Keep
	// this positive fixture in durable storage, or beside the test package.
	base := os.Getenv("YOLO_DURABLE_DIR")
	if base == "" {
		base = "."
	}
	base, err := filepath.Abs(base)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.MkdirTemp(base, "offline-report-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	t.Setenv("YOLO_DURABLE_DIR", root)
	dir := filepath.Join(root, "pi-profiler", "20261215T011214Z-71-abC123")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "cpuprofile.json")
	if err := os.WriteFile(p, []byte(offlineFixture), 0600); err != nil {
		t.Fatal(err)
	}
	metadata := `{"record_version":1,"pid":71,"capture_requested_at":"2026-12-15T01:11:50Z","capture_stopped_at":"2026-12-15T01:12:15Z","wall_clock_basis":"request-bounds"}`
	if err := os.WriteFile(filepath.Join(dir, "capture.json"), []byte(metadata), 0600); err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(root, "perf-stalls.jsonl")
	lines := "{torn\n" + `{"pid":71,"ts":"2026-12-15T01:11:55Z","delayMs":400,"cause":"cpu-wait"}` + "\n" +
		`{"pid":72,"ts":"2026-12-15T01:11:56Z","delayMs":999,"cause":"gc"}` + "\n" +
		`{"pid":71,"ts":"2026-12-15T01:10:00Z","delayMs":999,"cause":"gc"}` + "\n"
	if err := os.WriteFile(log, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}
	bundle := filepath.Join(root, "report-bundle")
	d := offlineJSON(t, "--latest", "--pid", "71", "--stalls", log, "--json", "--output", bundle)
	recorder := d["recorder"].(map[string]any)
	if recorder["stalls"] != float64(1) || recorder["legacy_stalls"] != float64(1) || recorder["scope"] != "pid-and-capture-request-window" {
		t.Fatalf("unsafe/misleading recorder matching: %#v", recorder)
	}
	selected, err := os.ReadFile(filepath.Join(bundle, "perf-stalls.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(selected), `"pid":72`) || strings.Contains(string(selected), "01:10:00") {
		t.Fatal("bundle leaked unrelated recorder records")
	}
	st, err := os.Stat(bundle)
	if err != nil || st.Mode().Perm() != 0700 {
		t.Fatalf("bundle must be private: %v %v", st, err)
	}
	for _, name := range []string{"report.json", "report.txt", "cpuprofile.json", "capture.json", "perf-stalls.jsonl"} {
		st, e := os.Stat(filepath.Join(bundle, name))
		if e != nil || st.Mode().Perm() != 0600 {
			t.Fatalf("private artifact %s: %v %v", name, st, e)
		}
	}
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"report", p, "--output", bundle}, &out, &errs); code == 0 {
		t.Fatal("existing bundle was overwritten")
	}
	if _, err := os.Stat(filepath.Join(bundle, "cpuprofile.json")); err != nil {
		t.Fatal("refusal damaged the existing bundle")
	}
}

func TestOfflineReportLatestSelectsProcessInstanceAndKeepsDeliberateLegacyAccess(t *testing.T) {
	root := t.TempDir()
	t.Setenv("YOLO_DURABLE_DIR", root)
	paths := map[string]string{}
	for i, instance := range []string{"current", "previous"} {
		dir := filepath.Join(root, "pi-profiler", "20261215T011214Z-71-"+instance)
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		p := filepath.Join(dir, "cpuprofile.json")
		if err := os.WriteFile(p, []byte(offlineFixture), 0600); err != nil {
			t.Fatal(err)
		}
		meta := `{"record_version":1,"pid":71,"capture_requested_at":"2026-12-15T01:11:50Z","capture_stopped_at":"2026-12-15T01:12:15Z","wall_clock_basis":"request-bounds","process_instance_id":"` + instance + `"}`
		if err := os.WriteFile(filepath.Join(dir, "capture.json"), []byte(meta), 0600); err != nil {
			t.Fatal(err)
		}
		at := time.Unix(int64(i+1), 0)
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
		paths[instance] = p
	}
	d := offlineJSON(t, "--latest", "--pid", "71", "--process-instance", "current", "--json")
	if d["capture"].(map[string]any)["process_instance_id"] != "current" {
		t.Fatalf("reused PID selected another incarnation: %#v", d)
	}
	// Deliberate offline reporting is still allowed for an older process.
	offlineJSON(t, paths["previous"], "--json")
	var out, errs bytes.Buffer
	bundle := filepath.Join(root, "must-not-exist")
	if code := Run(context.Background(), []string{"report", paths["previous"], "--process-instance", "current", "--output", bundle}, &out, &errs); code != ExitFailure {
		t.Fatalf("identity mismatch must fail before output: %d %s", code, errs.String())
	}
	if _, err := os.Stat(bundle); !os.IsNotExist(err) {
		t.Fatalf("mismatched identity wrote a bundle: %v", err)
	}
	if out.Len() != 0 {
		t.Fatal("mismatched identity produced success output")
	}
}

func TestOfflineReportDisclosesUnknownSchedulerSchemasAndMissingComparability(t *testing.T) {
	p := savedOfflineProfile(t, offlineFixture)
	log := filepath.Join(filepath.Dir(p), "perf-stalls.jsonl")
	raw := "{\"pid\":71,\"delayMs\":150,\"schemaVersion\":2}\n" +
		"{\"pid\":71,\"delayMs\":150,\"schemaVersion\":3,\"schedulerComparable\":true}\n" +
		"{\"pid\":71,\"delayMs\":150,\"schemaVersion\":2,\"schedulerComparable\":false}\n"
	if err := os.WriteFile(log, []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	d := offlineJSON(t, p, "--pid", "71", "--stalls", log, "--json")
	rec := d["recorder"].(map[string]any)
	if rec["legacy_stalls"] != float64(2) || rec["unmatched_scheduler_windows"] != float64(3) {
		t.Fatalf("unknown comparison evidence was presented without limitations: %#v", rec)
	}
}

func TestOfflineHumanReportIncludesAvailableIdentityAndInclusiveSamples(t *testing.T) {
	p := savedOfflineProfile(t, offlineFixture)
	meta := `{"record_version":1,"pid":71,"capture_requested_at":"2026-12-15T01:11:50Z","capture_stopped_at":"2026-12-15T01:12:15Z","wall_clock_basis":"request-bounds","process_started_at":"2026-12-15T01:00:00Z","process_start_basis":"wall-minus-uptime"}`
	if err := os.WriteFile(filepath.Join(filepath.Dir(p), "capture.json"), []byte(meta), 0600); err != nil {
		t.Fatal(err)
	}
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"report", p}, &out, &errs); code != ExitOK {
		t.Fatalf("report failed: %d %s", code, errs.String())
	}
	for _, text := range []string{"Recorded PID: 71", "Inclusive samples", "2026-12-15T01:11:50Z", "2026-12-15T01:00:00Z", "wall-minus-uptime"} {
		if !strings.Contains(out.String(), text) {
			t.Errorf("human report omits %q: %s", text, out.String())
		}
	}
}

func TestOfflineReportRejectsIncompleteMetadataAndOversizedInput(t *testing.T) {
	p := savedOfflineProfile(t, offlineFixture)
	if err := os.WriteFile(filepath.Join(filepath.Dir(p), "capture.json"), []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"report", p, "--json"}, &out, &errs); code != ExitFailure {
		t.Fatalf("incomplete metadata must not masquerade as known capture identity: %d %s", code, out.String())
	}
	out.Reset()
	errs.Reset()
	if code := Run(context.Background(), []string{"report", p, "--max-bytes", "32"}, &out, &errs); code != ExitFailure {
		t.Fatalf("oversized input not refused: %d", code)
	}
}

func TestOfflineReportValidatesOptionalProcessStartIdentity(t *testing.T) {
	for name, fields := range map[string]map[string]string{
		"invalid-time":  {"process_started_at": "not-a-time", "process_start_basis": "wall-minus-uptime"},
		"missing-basis": {"process_started_at": "2026-12-15T01:00:00Z"},
		"unknown-basis": {"process_started_at": "2026-12-15T01:00:00Z", "process_start_basis": "unknown"},
		"future-start":  {"process_started_at": "2026-12-15T02:00:00Z", "process_start_basis": "wall-minus-uptime"},
		"orphan-basis":  {"process_start_basis": "wall-minus-uptime"},
		"valid":         {"process_started_at": "2026-12-15T01:00:00Z", "process_start_basis": "wall-minus-uptime"},
	} {
		t.Run(name, func(t *testing.T) {
			p := savedOfflineProfile(t, offlineFixture)
			meta := map[string]any{"record_version": 1, "pid": 71, "capture_requested_at": "2026-12-15T01:11:50Z", "capture_stopped_at": "2026-12-15T01:12:15Z", "wall_clock_basis": "request-bounds"}
			for key, value := range fields {
				meta[key] = value
			}
			raw, err := json.Marshal(meta)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(filepath.Dir(p), "capture.json"), raw, 0600); err != nil {
				t.Fatal(err)
			}
			var out, errs bytes.Buffer
			code := Run(context.Background(), []string{"report", p, "--json"}, &out, &errs)
			want := ExitFailure
			if name == "valid" {
				want = ExitOK
			}
			if code != want {
				t.Fatalf("process identity result %d, want %d: %s", code, want, errs.String())
			}
		})
	}
}

func TestOfflineReportRejectsMalformedInputsAndCaptureFlags(t *testing.T) {
	for name, raw := range map[string]string{
		"invalid-json":   `{`,
		"unknown-sample": `{"nodes":[{"id":1,"callFrame":{}}],"samples":[2]}`,
		"duplicate-node": `{"nodes":[{"id":1,"callFrame":{}},{"id":1,"callFrame":{}}],"samples":[1]}`,
		"cycle":          `{"nodes":[{"id":1,"callFrame":{},"children":[2]},{"id":2,"callFrame":{},"children":[1]}],"samples":[1]}`,
	} {
		t.Run(name, func(t *testing.T) {
			var out, errs bytes.Buffer
			if Run(context.Background(), []string{"report", savedOfflineProfile(t, raw), "--json"}, &out, &errs) == 0 {
				t.Fatal("malformed evidence cannot be a successful report")
			}
		})
	}
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"report", savedOfflineProfile(t, offlineFixture), "--consent"}, &out, &errs); code != ExitUsage {
		t.Fatalf("report must reject live-capture flags: %d", code)
	}
}

func TestOfflineReportDiscoveryBudgetCountsEmptyDirectories(t *testing.T) {
	root := t.TempDir()
	t.Setenv("YOLO_DURABLE_DIR", root)
	for _, name := range []string{"a", "b", "c", "d"} {
		if err := os.MkdirAll(filepath.Join(root, "pi-profiler", name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := latestProfileWithin(0, 3); err == nil || !strings.Contains(err.Error(), "discovery exceeds 3 entries") {
		t.Fatalf("empty directories must consume the discovery budget: %v", err)
	}
}

func TestProfilerRootHelpIsSelfTeaching(t *testing.T) {
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"--help"}, &out, &errs); code != ExitOK {
		t.Fatalf("help exit %d", code)
	}
	text := strings.ToLower(out.String())
	for _, term := range []string{"usage:", "examples:", "pi-profiler report ./cpuprofile.json --json", "pi-profiler --auto --ui --seconds 5"} {
		if !strings.Contains(text, term) {
			t.Errorf("root help must teach %q", term)
		}
	}
}

func TestOfflineReportHelpHasNoEffectsAndTeachesReporting(t *testing.T) {
	empty := t.TempDir()
	t.Chdir(empty)
	t.Setenv("HOME", empty)
	t.Setenv("YOLO_DURABLE_DIR", filepath.Join(empty, "durable"))
	defer func() {
		entries, _ := os.ReadDir(empty)
		if len(entries) != 0 {
			t.Fatal("help created files")
		}
	}()
	var out, errs bytes.Buffer
	if code := Run(context.Background(), []string{"report", "--help"}, &out, &errs); code != 0 {
		t.Fatalf("help failed: %d %s", code, errs.String())
	}
	for _, term := range []string{"--latest", "--json", "--stalls", "offline"} {
		if !strings.Contains(strings.ToLower(out.String()), term) {
			t.Errorf("report help must teach %s", term)
		}
	}
}

func TestPathPIDMatchesTopLevelProfiles(t *testing.T) {
	if got := pathPID("/durable/pi-profiler/20261017T120000Z-1234.cpuprofile"); got != 1234 {
		t.Fatalf("pathPID timestamped top-level = %d, want 1234", got)
	}
	if got := pathPID("/durable/pi-profiler/pi-5678.cpuprofile"); got != 5678 {
		t.Fatalf("pathPID named top-level = %d, want 5678", got)
	}
}
