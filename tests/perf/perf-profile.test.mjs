import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateFrameBudget } from "./budgets.mjs";
import {
  buildScenarioArtifactDir,
  countRecorderStalls,
  formatHotspotSummary,
  formatVerdictTable,
  resolveSelfProfileRoot,
} from "./perf-profile.mjs";

test("evaluateFrameBudget fails closed with status incomplete on missing or invalid timings", () => {
  const empty = evaluateFrameBudget([]);
  assert.equal(empty.status, "incomplete");
  assert.equal(empty.pass60Fps, false);
  assert.equal(empty.pass30Fps, false);

  const missing = evaluateFrameBudget(undefined);
  assert.equal(missing.status, "incomplete");

  const invalid = evaluateFrameBudget([1.2, Number.NaN]);
  assert.equal(invalid.status, "incomplete");
});

test("evaluateFrameBudget classifies 60fps-pass, 30fps-floor, and fail", () => {
  const pass60 = evaluateFrameBudget([2.1, 4.5, 8.2, 12.0, 15.5]);
  assert.equal(pass60.status, "60fps-pass");
  assert.equal(pass60.pass60Fps, true);
  assert.equal(pass60.pass30Fps, true);
  assert.equal(pass60.jankCount, 0);
  assert.equal(pass60.stallCount, 0);

  const floor30 = evaluateFrameBudget([5.0, 10.0, 22.0, 28.5]);
  assert.equal(floor30.status, "30fps-floor");
  assert.equal(floor30.pass60Fps, false);
  assert.equal(floor30.pass30Fps, true);

  const jankFail = evaluateFrameBudget([3.0, 5.0, 52.0]);
  assert.equal(jankFail.status, "fail");
  assert.equal(jankFail.pass30Fps, false);
  assert.equal(jankFail.jankCount, 1);

  const recorderStallFail = evaluateFrameBudget([3.0, 4.0], { recorderStallCount: 1 });
  assert.equal(recorderStallFail.status, "fail");
  assert.equal(recorderStallFail.stallCount, 1);

  const componentFail = evaluateFrameBudget([3.0, 4.0], { maxComponentRenderMs: 9.0 });
  assert.equal(componentFail.status, "fail");
});

test("resolveSelfProfileRoot enforces YOLO_DURABLE_DIR outside /tmp", () => {
  assert.throws(() => resolveSelfProfileRoot({}), /YOLO_DURABLE_DIR is required/);
  assert.throws(() => resolveSelfProfileRoot({ YOLO_DURABLE_DIR: "relative/dir" }), /absolute path/);
  assert.throws(() => resolveSelfProfileRoot({ YOLO_DURABLE_DIR: "/tmp/perf" }), /Refusing.*\/tmp/);
  assert.throws(() => resolveSelfProfileRoot({ YOLO_DURABLE_DIR: "/var/tmp/perf" }), /Refusing.*\/tmp/);

  const durable = process.env.YOLO_DURABLE_DIR || "/workspace/.yolo/durable";
  const root = resolveSelfProfileRoot({ YOLO_DURABLE_DIR: durable });
  assert.equal(root, join(durable, "pi-profiler", "self"));
  assert.equal(
    buildScenarioArtifactDir(root, "20261217T000000Z", "idle-all-extensions"),
    join(durable, "pi-profiler", "self", "20261217T000000Z-idle-all-extensions"),
  );
});

test("formatHotspotSummary and formatVerdictTable render ranked hotspots and verdicts", () => {
  const report = {
    samples: 100,
    frames: [
      {
        function: "renderFrame",
        url: "file:///repo/tui.ts",
        line: 42,
        self_samples: 25,
        inclusive_samples: 60,
        sample_percent: 25.0,
      },
    ],
  };
  const hotspotLines = formatHotspotSummary(report, 5);
  assert.equal(hotspotLines.length, 1);
  assert.match(hotspotLines[0], /#1 renderFrame — 25\.0% \(self=25, incl=60\)/);

  const table = formatVerdictTable([
    {
      name: "idle-all-extensions",
      verdict: evaluateFrameBudget([1.0, 2.0]),
      report,
      artifactDir: "/durable/pi-profiler/self/20261217T000000Z-idle-all-extensions",
    },
  ]);
  assert.match(table, /\[60FPS-PASS\] idle-all-extensions/);
  assert.match(table, /#1 renderFrame/);
});

test("countRecorderStalls counts schema v2 delayMs stalls and jank alongside legacy records", () => {
  const scratchRoot = process.env.YOLO_DURABLE_DIR || join(process.cwd(), ".yolo/durable");
  mkdirSync(scratchRoot, { recursive: true });
  const tmpDir = mkdtempSync(join(scratchRoot, "perf-profile-test-"));
  try {
    const stallsPath = join(tmpDir, "perf-stalls.jsonl");
    const lines = [
      JSON.stringify({ schemaVersion: 2, ts: "2026-12-17T00:00:00.000Z", pid: 1, delayMs: 256.6, p95Ms: 256.6 }),
      JSON.stringify({ schemaVersion: 2, ts: "2026-12-17T00:00:01.000Z", pid: 1, delayMs: 217.3, p95Ms: 217.3 }),
      JSON.stringify({ schemaVersion: 2, ts: "2026-12-17T00:00:02.000Z", pid: 1, delayMs: 85.4, p95Ms: 85.4 }),
      JSON.stringify({ kind: "slow-render-window", ts: "2026-12-17T00:00:03.000Z", pid: 1, windowSec: 5 }),
      JSON.stringify({ kind: "event_loop_jank", durationMs: 60 }),
      "not-valid-json",
    ];
    writeFileSync(stallsPath, `${lines.join("\n")}\n`, "utf8");

    const counts = countRecorderStalls(stallsPath);
    assert.deepEqual(counts, { jank: 2, stalls: 2 });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
