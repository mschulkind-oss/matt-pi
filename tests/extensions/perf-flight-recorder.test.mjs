import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Session as InspectorSession } from "node:inspector/promises";
import {
  appendWithRotation,
  captureInProcessCpuProfile,
  classifyStall,
  DEFAULT_MAX_BYTES,
  DEFAULT_THRESHOLD_MS,
  EventRing,
  formatStallSummary,
  metadataOnly,
  parseSchedStat,
  recorderEnabled,
  recorderProcessInstanceId,
  resolveLogPath,
  resolveMaxBytes,
  resolveThresholdMs,
  schedulerWindowDelta,
  summarizeStallLines,
} from "../../extensions/perf-flight-recorder.ts";
import * as perfFlightRecorder from "../../extensions/perf-flight-recorder.ts";
import registerExtension from "../../extensions/perf-flight-recorder.ts";

const DURABLE = process.env.YOLO_DURABLE_DIR || tmpdir();

test("the profiler pack ships its on-demand feedback workflow", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../yolo-packs/pi-profiler/pack.json", import.meta.url), "utf8"));
  assert.ok(manifest.contributes.some((entry) => entry.kind === "skills"));
  const skill = await readFile(new URL("../../yolo-packs/pi-profiler/skills/pi-performance-report/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /name: pi-performance-report/);
  assert.match(skill, /\/perf-report/);
  assert.match(skill, /existing|saved/);
});

test("recording identity survives extension reload but is not inherited by a child process", async () => {
  const identity = recorderProcessInstanceId();
  assert.match(identity, /^[a-f0-9-]{36}$/);
  const reloaded = await import(new URL("../../extensions/perf-flight-recorder.ts?identity-reload-test", import.meta.url).href);
  assert.equal(reloaded.recorderProcessInstanceId(), identity);
  const module = new URL("../../extensions/perf-flight-recorder.ts", import.meta.url).href;
  const child = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `import { recorderProcessInstanceId } from ${JSON.stringify(module)}; console.log(recorderProcessInstanceId());`]);
  assert.notEqual(child.stdout.trim(), identity);
  assert.match(child.stdout.trim(), /^[a-f0-9-]{36}$/);
});

test("recorderEnabled respects PI_PERF_FLIGHT_RECORDER off values", () => {
  assert.equal(recorderEnabled({}), true);
  assert.equal(recorderEnabled({ PI_PERF_FLIGHT_RECORDER: "1" }), true);
  assert.equal(recorderEnabled({ PI_PERF_FLIGHT_RECORDER: "0" }), false);
  assert.equal(recorderEnabled({ PI_PERF_FLIGHT_RECORDER: "off" }), false);
  assert.equal(recorderEnabled({ PI_PERF_FLIGHT_RECORDER: "FALSE" }), false);
  assert.equal(recorderEnabled({ PI_PERF_FLIGHT_RECORDER: "no" }), false);
});

test("metadataOnly skips --help and --list-models before --", () => {
  assert.equal(metadataOnly(["--help"]), true);
  assert.equal(metadataOnly(["-h"]), true);
  assert.equal(metadataOnly(["--list-models"]), true);
  assert.equal(metadataOnly(["--", "--help"]), false);
  assert.equal(metadataOnly(["--print", "hello"]), false);
});

test("resolveThresholdMs, resolveMaxBytes, and resolveLogPath validate overrides", () => {
  assert.equal(resolveThresholdMs({}), DEFAULT_THRESHOLD_MS);
  assert.equal(resolveThresholdMs({ PI_STALL_THRESHOLD_MS: "250" }), 250);
  assert.equal(resolveThresholdMs({ PI_STALL_THRESHOLD_MS: "5" }), DEFAULT_THRESHOLD_MS);
  assert.equal(resolveMaxBytes({}), DEFAULT_MAX_BYTES);
  assert.equal(resolveMaxBytes({ PI_STALL_MAX_BYTES: "8192" }), 8192);
  assert.equal(resolveMaxBytes({ PI_STALL_MAX_BYTES: "100" }), DEFAULT_MAX_BYTES);
  assert.equal(
    resolveLogPath({ PI_PERF_LOG_DIR: "/var/tmp/custom-logs" }),
    "/var/tmp/custom-logs/perf-stalls.jsonl",
  );
  assert.equal(
    resolveLogPath({ PI_CODING_AGENT_DIR: "/home/agent/.pi/agent" }),
    "/home/agent/.pi/agent/logs/perf-stalls.jsonl",
  );
});

test("parseSchedStat parses nanoseconds into milliseconds", () => {
  assert.deepEqual(parseSchedStat("2164000000 1209000000 11079\n"), {
    cpuMs: 2164,
    waitMs: 1209,
  });
  assert.equal(parseSchedStat("onlyone"), null);
  assert.equal(parseSchedStat("abc def"), null);
});

test("classifyStall attributes gc, cpu-wait, terminal-backpressure, and js-main-thread accurately", () => {
  assert.equal(classifyStall(300, 150, 20), "gc");
  assert.equal(classifyStall(300, 10, 180), "cpu-wait");
  assert.equal(classifyStall(300, 10, 20, { frameAckTimeouts: 1 }), "terminal-backpressure");
  assert.equal(classifyStall(300, 10, 20, { backpressureCount: 2 }), "terminal-backpressure");
  assert.equal(classifyStall(300, 150, 20, { frameAckTimeouts: 1 }), "gc");
  assert.equal(classifyStall(300, 10, 20), "js-main-thread");
  assert.equal(classifyStall(300, 10, null), "unknown");
});

test("scheduler wait from intervening quiet windows is not attributed to the current stall", () => {
  assert.equal(classifyStall(200, 0, 3500, { schedulerComparable: false }), "unknown");
  assert.equal(classifyStall(200, 0, 150, { schedulerComparable: true }), "cpu-wait");
  assert.equal(classifyStall(200, 0, 10, { schedulerComparable: true }), "js-main-thread");
  assert.equal(classifyStall(200, 150, 3500, { schedulerComparable: false }), "gc");
  assert.equal(classifyStall(200, 0, 3500, { schedulerComparable: false, backpressureCount: 1 }), "terminal-backpressure");
});

test("scheduler windows disclose quiet gaps, delayed reads and missing baselines", () => {
  const observation = (tick, finishedMs, waitMs, cpuMs = 0, readMs = 1) =>
    ({ tick, startedMs: finishedMs - readMs, finishedMs, waitMs, cpuMs });
  const window = { tick: 5, startMs: 2000, endMs: 2500 };
  const quietGap = schedulerWindowDelta(observation(1, 501, 100), observation(5, 2501, 3600), window);
  assert.deepEqual(quietGap, { schedWaitMs: 3500, schedCpuMs: 0, schedulerWindowMs: 2000, schedulerComparable: false });
  assert.equal(classifyStall(200, 0, quietGap.schedWaitMs, quietGap), "unknown");
  const aligned = schedulerWindowDelta(observation(4, 2001, 100, 10), observation(5, 2501, 250, 60), window);
  assert.deepEqual(aligned, { schedWaitMs: 150, schedCpuMs: 50, schedulerWindowMs: 500, schedulerComparable: true });
  assert.equal(classifyStall(200, 0, aligned.schedWaitMs, aligned), "cpu-wait");
  assert.equal(schedulerWindowDelta(observation(4, 2050, 100, 0, 50), observation(5, 2501, 250), window).schedulerComparable, false);
  assert.equal(schedulerWindowDelta(observation(4, 2001, 100), observation(5, 2550, 250, 0, 50), window).schedulerComparable, false);
  assert.equal(schedulerWindowDelta(null, observation(5, 2501, 250), window).schedulerComparable, false);
  assert.equal(schedulerWindowDelta(observation(4, 2001, 100), null, window).schedWaitMs, null);
  assert.equal(schedulerWindowDelta(observation(4, 2001, 100), observation(5, 2501, 50), window).schedWaitMs, null);
});

test("EventRing caps capacity and returns tail slice", () => {
  const ring = new EventRing(3);
  ring.push("e1");
  ring.push("e2", "bash");
  ring.push("e3");
  ring.push("e4", "read");
  const tail = ring.tail(2);
  assert.equal(tail.length, 2);
  assert.equal(tail[0].event, "e3");
  assert.equal(tail[1].event, "e4");
  assert.equal(tail[1].detail, "read");
});

test("appendWithRotation rotates to .1 when file exceeds maxBytes", async () => {
  const dir = await mkdtemp(join(DURABLE, "perf-flight-recorder-test-"));
  try {
    const logPath = join(dir, "nested", "perf-stalls.jsonl");
    const lineA = `${"a".repeat(60)}\n`;
    const lineB = `${"b".repeat(60)}\n`;
    await appendWithRotation(logPath, lineA, 100);
    await appendWithRotation(logPath, lineB, 100);

    const active = await readFile(logPath, "utf8");
    const rotated = await readFile(`${logPath}.1`, "utf8");
    assert.equal(active, lineB);
    assert.equal(rotated, lineA);
    assert.ok((await stat(`${logPath}.1`)).size === lineA.length);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeStallLines and formatStallSummary ignore malformed lines and rank causes", () => {
  const content = [
    JSON.stringify({
      ts: "2026-12-05T16:00:00.000Z",
      pid: 163,
      delayMs: 210,
      cause: "js-main-thread",
      gcMs: 5,
      gcCount: 0,
      schedWaitMs: 12,
      schedCpuMs: 195,
      recent: [{ ts: "2026-12-05T15:59:59.900Z", event: "tool_start", detail: "bash" }],
    }),
    "{torn json line",
    JSON.stringify({
      ts: "2026-12-05T16:01:00.000Z",
      pid: 163,
      delayMs: 420,
      heapMB: 145.2,
      cause: "cpu-wait",
      gcMs: 0,
      gcCount: 0,
      schedWaitMs: 310,
      schedCpuMs: 40,
      recent: [],
    }),
    JSON.stringify({
      kind: "jank-window",
      ts: "2026-12-05T16:02:00.000Z",
      pid: 163,
      windowSec: 60,
      jankWindows: 4,
      worstP95Ms: 38.2,
      worstMaxMs: 84.5,
      gcMs: 12.1,
      heapMB: 148.0,
      frameAckP95Ms: 42.0,
      frameAckMaxMs: 55.0,
      frameAckTimeouts: 1,
      backpressureCount: 2,
      avgFrameBytes: 2048,
    }),
  ].join("\n");

  const summary = summarizeStallLines(content, 5);
  assert.equal(summary.total, 2);
  assert.equal(summary.worstMs, 420);
  assert.equal(summary.jankWindowsTotal, 4);
  assert.equal(summary.worstJankMs, 84.5);
  assert.deepEqual(summary.byCause, { gc: 0, "cpu-wait": 1, "terminal-backpressure": 0, "js-main-thread": 1, unknown: 0 });

  const text = formatStallSummary(summary, "/x/perf-stalls.jsonl");
  assert.match(text, /Stalls \(>=150ms\): 2 \(worst 420\.0 ms\)/);
  assert.match(text, /terminal-backpressure=0/);
  assert.match(text, /Sub-150ms jank \(>=50ms\): 4 windows \(worst 84\.5 ms/);
  assert.match(text, /Display telemetry \(latest jank window\): ackP95=42\.0ms, ackMax=55\.0ms, ackTimeouts=1, backpressure=2, avgFrame=2048B/);
  assert.match(text, /legacy.*not.*causal/i);
  assert.match(text, /heap=145MB/);
  assert.match(text, /\[tool_start:bash\]/);
});

test("extension factory registers /stalls and /profile, subscribes to TUI responsiveness, and unsubscribes on shutdown", () => {
  const events = new Map();
  const commands = new Map();
  let unsubscribed = false;
  let capturedCallback = null;
  const fakePi = {
    on(name, fn) { events.set(name, fn); },
    registerCommand(name, spec) { commands.set(name, spec); },
  };
  registerExtension(fakePi, {
    subscribeTuiResponsiveness(cb) {
      capturedCallback = cb;
      return () => { unsubscribed = true; };
    },
  });
  assert.equal(commands.has("stalls"), true);
  assert.equal(commands.has("profile"), true);
  assert.equal(commands.has("perf-report"), true);
  assert.equal(events.has("session_shutdown"), true);
  assert.equal(typeof capturedCallback, "function");
  capturedCallback("frame_ack", 12);
  capturedCallback("frame_ack_timeout", 150);
  capturedCallback("stdout_backpressure", 1);
  capturedCallback("frame_bytes", 1024);
  assert.equal(unsubscribed, false);
  events.get("session_shutdown")();
  assert.equal(unsubscribed, true);
});

test("perf-report creates an offline bundle and sends bounded evidence pointers to the agent", async () => {
  const events = new Map(); const commands = new Map(); const calls = []; const messages = []; const notices = [];
  registerExtension({
    on(name, fn) { events.set(name, fn); },
    registerCommand(name, spec) { commands.set(name, spec); },
    async exec(bin, args, options) {
      calls.push({ bin, args, options });
      return { code: 0, stdout: JSON.stringify({ record_version: 1, kind: "pi.performance.report", pid: process.pid, capture: { pid: process.pid, process_instance_id: args[args.indexOf("--process-instance") + 1] }, samples: 100, warnings: [] }), stderr: "", killed: false, truncated: false };
    },
    sendMessage(message, options) { messages.push({ message, options }); },
  }, { subscribeTuiResponsiveness: () => () => {} });
  try {
    assert.ok(commands.has("perf-report"), "report shortcut must be registered");
    await commands.get("perf-report").handler("", { ui: { notify: (...args) => notices.push(args) } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, "pi-profiler");
    assert.equal(calls[0].args[0], "report");
    assert.ok(calls[0].args.includes("--latest"));
    assert.ok(calls[0].args.includes("--json"));
    assert.equal(calls[0].args[calls[0].args.indexOf("--pid") + 1], String(process.pid));
    assert.ok(calls[0].args.includes("--output"));
    assert.ok(calls[0].args.includes("--process-instance"), "select the current process incarnation, not a reused numeric PID");
    assert.ok(calls[0].options.timeout > 0);
    assert.ok(!calls[0].args.some((arg) => ["--consent", "--seconds", "--on-stall"].includes(arg)));
    assert.equal(messages.length, 1);
    assert.equal(messages[0].options.deliverAs, "followUp");
    assert.equal(messages[0].options.triggerTurn, true);
    assert.match(messages[0].message.content, /report\.json/);
    assert.match(messages[0].message.content, /private|Private/);
    assert.ok(messages[0].message.content.length < 3000, "raw profile/frames must not flood context");
  } finally { events.get("session_shutdown")?.(); }
});

test("perf-report refuses unknown or different process incarnations before sending pointers", async () => {
  for (const kind of ["missing", "previous", "wrong-pid"]) {
    const events = new Map(); const commands = new Map(); const messages = []; const notices = [];
    registerExtension({
      on(name, fn) { events.set(name, fn); }, registerCommand(name, spec) { commands.set(name, spec); },
      async exec(_bin, args) {
        const identity = args[args.indexOf("--process-instance") + 1];
        const capture = kind === "missing" ? null : { pid: kind === "wrong-pid" ? process.pid + 1 : process.pid, process_instance_id: kind === "previous" ? "previous-instance" : identity };
        return { code: 0, stdout: JSON.stringify({ record_version: 1, kind: "pi.performance.report", pid: process.pid, samples: 100, capture }), stderr: "", killed: false, truncated: false };
      },
      sendMessage(...args) { messages.push(args); },
    }, { subscribeTuiResponsiveness: () => () => {} });
    try {
      await commands.get("perf-report").handler("", { ui: { notify: (...args) => notices.push(args) } });
      assert.equal(messages.length, 0, kind);
      assert.ok(notices.some(([text, severity]) => severity === "error" && /process|incarnation|identity/i.test(text)), kind);
    } finally { events.get("session_shutdown")?.(); }
  }
});

test("perf-report failures never send a successful evidence message", async () => {
  const events = new Map(); const commands = new Map(); const messages = []; const notices = [];
  registerExtension({
    on(name, fn) { events.set(name, fn); }, registerCommand(name, spec) { commands.set(name, spec); },
    async exec() { return { code: 1, stdout: "", stderr: "no saved profile", killed: false, truncated: false }; },
    sendMessage(...args) { messages.push(args); },
  }, { subscribeTuiResponsiveness: () => () => {} });
  try {
    assert.ok(commands.has("perf-report"));
    await commands.get("perf-report").handler("", { ui: { notify: (...args) => notices.push(args) } });
    assert.equal(messages.length, 0);
    assert.ok(notices.some(([text, kind]) => kind === "error" && /no saved profile/.test(text)));
  } finally { events.get("session_shutdown")?.(); }
});

test("capture summary counts samples instead of assigning startup delay to a hot function", async (t) => {
  const dir = await mkdtemp(join(DURABLE, "perf-flight-sample-test-"));
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: "work", url: "app.js", lineNumber: 2 } },
      { id: 2, callFrame: { functionName: "work", url: "app.js", lineNumber: 2 } },
      { id: 3, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
    ], samples: [1, 3, 2, 3], timeDeltas: [5000000, 10000, 10000, 10000], startTime: 0, endTime: 5030000,
  };
  t.mock.method(InspectorSession.prototype, "post", async (method) => method === "Profiler.stop" ? { profile } : {});
  try {
    const result = await captureInProcessCpuProfile(0.1, dir);
    const work = result.topFrames.find((frame) => frame.name === "work");
    assert.equal(work.selfPercent, 50);
    const metadata = JSON.parse(await readFile(join(dir, "capture.json"), "utf8"));
    assert.equal(metadata.record_version, 1);
    assert.equal(metadata.pid, process.pid);
    assert.equal(metadata.process_instance_id, recorderProcessInstanceId());
    assert.equal(metadata.wall_clock_basis, "request-bounds");
    assert.ok(Date.parse(metadata.capture_stopped_at) >= Date.parse(metadata.capture_requested_at));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("captureInProcessCpuProfile writes cpuprofile.json with zero stderr noise", async () => {
  const dir = await mkdtemp(join(DURABLE, "perf-flight-profile-test-"));
  try {
    const res = await captureInProcessCpuProfile(0.15, dir);
    assert.ok(res.samples >= 0);
    const raw = JSON.parse(await readFile(res.profilePath, "utf8"));
    assert.ok(Array.isArray(raw.nodes));

    // Confirm zero stderr when invoked in a fresh Node process (no inspector banner on fd 2).
    const execFileAsync = promisify(execFile);
    const modPath = join(process.cwd(), "extensions/perf-flight-recorder.ts");
    const { stderr } = await execFileAsync(process.execPath, [
      "--input-type=module",
      "-e",
      `import { captureInProcessCpuProfile } from ${JSON.stringify(modPath)}; await captureInProcessCpuProfile(0.1, ${JSON.stringify(join(dir, "sub"))});`,
    ]);
    assert.equal(stderr, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("summarizeStallLines and formatStallSummary aggregate slow component render overruns (>4ms)", () => {
  const content = [
    JSON.stringify({
      kind: "slow-render-window",
      ts: "2026-12-16T00:00:00.000Z",
      pid: 123,
      windowSec: 60,
      slowComponents: [
        { component: "FooterComponent", count: 3, maxMs: 12.4, totalMs: 28.1 },
        { component: "Editor", count: 1, maxMs: 5.2, totalMs: 5.2 },
      ],
    }),
    JSON.stringify({
      kind: "jank-window",
      ts: "2026-12-16T00:01:00.000Z",
      pid: 123,
      windowSec: 60,
      jankWindows: 1,
      worstP95Ms: 52,
      worstMaxMs: 61,
      gcMs: 0,
      heapMB: 120,
      slowComponents: [
        { component: "FooterComponent", count: 2, maxMs: 18.7, totalMs: 30.0 },
      ],
    }),
  ].join("\n");

  const summary = summarizeStallLines(content, 10);
  assert.equal(summary.slowRenderTotal, 6);
  assert.equal(summary.worstSlowRenderMs, 18.7);
  assert.deepEqual(summary.slowComponents, [
    { component: "FooterComponent", count: 5, maxMs: 18.7, totalMs: 58.1 },
    { component: "Editor", count: 1, maxMs: 5.2, totalMs: 5.2 },
  ]);

  const text = formatStallSummary(summary, "/x/perf-stalls.jsonl");
  assert.match(text, /Slow component renders \(>4ms\): 6 \(worst 18\.7 ms\) — FooterComponent \(5x, max 18\.7ms\), Editor \(1x, max 5\.2ms\)/);
});

test("component_render_overrun records >4ms overruns to perf-flight-recorder without throttling and ignores <=4ms", async (t) => {
  const dir = await mkdtemp(join(DURABLE, "perf-flight-slow-render-"));
  const prevLogDir = process.env.PI_PERF_LOG_DIR;
  process.env.PI_PERF_LOG_DIR = dir;
  t.mock.timers.enable({ apis: ["setInterval"] });

  const events = new Map();
  const commands = new Map();
  const notices = [];
  let capturedCallback = null;
  const fakePi = {
    on(name, fn) { events.set(name, fn); },
    registerCommand(name, spec) { commands.set(name, spec); },
  };
  registerExtension(fakePi, {
    subscribeTuiResponsiveness(cb) {
      capturedCallback = cb;
      return () => {};
    },
  });

  try {
    assert.equal(typeof capturedCallback, "function");
    // Under-budget renders (<= 4ms) must not be recorded.
    capturedCallback("component_render_overrun", 3.9, "FastWidget");
    capturedCallback("component_render_overrun", 4.0, "BorderlineWidget");
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    const logPath = join(dir, "perf-stalls.jsonl");
    await assert.rejects(stat(logPath), { code: "ENOENT" });

    // Over-budget renders (> 4ms) are recorded on every occurrence (no throttling).
    capturedCallback("component_render_overrun", 9.5, "SlowFooter");
    capturedCallback("component_render_overrun", 14.2, "SlowFooter");
    t.mock.timers.tick(60_000);
    let written = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        written = await readFile(logPath, "utf8");
        if (written.trim()) break;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const lines = written.trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].kind, "slow-render-window");
    assert.deepEqual(lines[0].slowComponents, [
      { component: "SlowFooter", count: 2, maxMs: 14.2, totalMs: 23.7 },
    ]);

    await commands.get("stalls").handler("", { ui: { notify: (...args) => notices.push(args) } });
    assert.match(notices[0][0], /SlowFooter \(2x, max 14\.2ms\)/);
  } finally {
    events.get("session_shutdown")?.();
    if (prevLogDir === undefined) delete process.env.PI_PERF_LOG_DIR;
    else process.env.PI_PERF_LOG_DIR = prevLogDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("StreamGapTracker records pauses >= thresholdMs with post-gap burst metadata and ignores short gaps", () => {
  const StreamGapTracker = perfFlightRecorder.StreamGapTracker;
  assert.equal(typeof StreamGapTracker, "function");
  let now = 1000;
  const records = [];
  const tracker = new StreamGapTracker({
    thresholdMs: 300,
    burstWindowMs: 50,
    now: () => now,
    onRecord: (r) => records.push(r),
  });

  tracker.beginMessage({ provider: "github-copilot", model: "claude-opus-4.6", api: "anthropic-messages", turnIndex: 75 });
  tracker.observeTextDelta("Hello ");
  now += 40;
  tracker.observeTextDelta("world");
  assert.equal(records.length, 0);

  now += 850;
  tracker.observeTextDelta(" — rest ");
  now += 5;
  tracker.observeTextDelta("of the ");
  now += 7;
  tracker.observeTextDelta("answer pops in!");
  tracker.endMessage();

  assert.equal(records.length, 1);
  assert.equal(records[0].kind, "inter_delta");
  assert.equal(records[0].provider, "github-copilot");
  assert.equal(records[0].model, "claude-opus-4.6");
  assert.equal(records[0].api, "anthropic-messages");
  assert.equal(records[0].turnIndex, 75);
  assert.equal(records[0].gapMs, 850);
  assert.equal(records[0].burstDeltas, 3);
  assert.equal(records[0].burstChars, " — rest of the answer pops in!".length);
  assert.equal(records[0].burstSpanMs, 12);
  assert.equal(records[0].textCharsBefore, "Hello world".length);
  assert.equal(records[0].textCharsAfter, "Hello world — rest of the answer pops in!".length);

  // Short gaps below thresholdMs are ignored.
  const shortRecords = [];
  let shortNow = 0;
  const shortTracker = new StreamGapTracker({
    thresholdMs: 300,
    now: () => shortNow,
    onRecord: (r) => shortRecords.push(r),
  });
  shortTracker.beginMessage({ provider: "anthropic", model: "claude-sonnet-4", api: "anthropic-messages", turnIndex: 1 });
  for (let i = 0; i < 10; i += 1) {
    shortNow += 50;
    shortTracker.observeTextDelta("tok ");
  }
  shortTracker.endMessage();
  assert.equal(shortRecords.length, 0);
});

test("records stream gaps and scroll_drift asynchronously, respects opt-out env vars, and answers runtime_inspect:health_query", async () => {
  const dir = await mkdtemp(join(DURABLE, "pi-pfr-b8-"));
  const prevLogDir = process.env.PI_PERF_LOG_DIR;
  const prevGap = process.env.PI_STREAM_GAP_LOG;
  const prevDrift = process.env.PI_SCROLL_DRIFT_LOG;
  process.env.PI_PERF_LOG_DIR = dir;
  delete process.env.PI_STREAM_GAP_LOG;
  delete process.env.PI_SCROLL_DRIFT_LOG;

  const handlers = new Map();
  const busHandlers = new Map();
  let capturedTuiCallback = null;
  const fakePi = {
    on(name, fn) { handlers.set(name, fn); },
    registerCommand() {},
    events: {
      on(name, fn) {
        const list = busHandlers.get(name) ?? [];
        list.push(fn);
        busHandlers.set(name, list);
        return () => {};
      },
      emit(name, payload) {
        for (const fn of busHandlers.get(name) ?? []) fn(payload);
      },
    },
  };

  registerExtension(fakePi, {
    subscribeTuiResponsiveness(cb) {
      capturedTuiCallback = cb;
      return () => {};
    },
  });

  try {
    // 1. Scroll drift event via subscribeTuiResponsiveness
    assert.equal(typeof capturedTuiCallback, "function");
    const driftPayload = {
      ts: "2026-12-18T00:00:00.000Z",
      reason: "top_line_shifted",
      prevScrollTop: 10,
      nextScrollTop: 10,
      anchorDelta: 0,
      prevContentHeight: 100,
      nextContentHeight: 104,
      prevViewportHeight: 20,
      nextViewportHeight: 20,
      viewportWidth: 80,
      topLineFoundAt: 12,
      topLineOffset: 2,
    };
    capturedTuiCallback("scroll_drift", driftPayload.anchorDelta, JSON.stringify(driftPayload));

    // Opt-out respects PI_SCROLL_DRIFT_LOG=0
    process.env.PI_SCROLL_DRIFT_LOG = "0";
    capturedTuiCallback("scroll_drift", 1, JSON.stringify({ ...driftPayload, reason: "scroll_top_changed" }));
    delete process.env.PI_SCROLL_DRIFT_LOG;

    const driftPath = join(dir, "scroll-drift.jsonl");
    let driftRaw = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        driftRaw = await readFile(driftPath, "utf8");
        if (driftRaw.trim()) break;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const driftLines = driftRaw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(driftLines.length, 1);
    assert.equal(driftLines[0].reason, "top_line_shifted");
    assert.equal(driftLines[0].topLineOffset, 2);

    // 2. Stream gap events via turn_start / message_update / turn_end
    const nowValues = [1000, 1450];
    let idx = 0;
    const origPerfNow = performance.now;
    performance.now = () => nowValues[idx++] ?? 1500;
    try {
      handlers.get("turn_start")?.({ type: "turn_start", turnIndex: 3 });
      handlers.get("message_update")?.({
        type: "message_update",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet", api: "anthropic-messages" },
        assistantMessageEvent: { type: "text_delta", delta: "hi " },
      });
      handlers.get("message_update")?.({
        type: "message_update",
        message: { role: "assistant", provider: "anthropic", model: "claude-sonnet", api: "anthropic-messages" },
        assistantMessageEvent: { type: "text_delta", delta: "there" },
      });
      handlers.get("turn_end")?.({ type: "turn_end", turnIndex: 3 });
    } finally {
      performance.now = origPerfNow;
    }

    const gapPath = join(dir, "stream-gaps.jsonl");
    let gapRaw = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        gapRaw = await readFile(gapPath, "utf8");
        if (gapRaw.trim()) break;
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const gapLines = gapRaw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(gapLines.length, 1);
    assert.equal(gapLines[0].kind, "inter_delta");
    assert.equal(gapLines[0].gapMs, 450);
    assert.equal(gapLines[0].turnIndex, 3);

    // 3. runtime_inspect:health_query responsiveness health
    const healthQuery = {};
    fakePi.events.emit("runtime_inspect:health_query", healthQuery);
    assert.ok(healthQuery.responsiveness);
    assert.equal(healthQuery.responsiveness.capabilityVersion, 2);
    assert.equal(healthQuery.responsiveness.configured, true);
    assert.equal(healthQuery.responsiveness.live, true);
    assert.equal(healthQuery.responsiveness.persistence, "async_jsonl");
    assert.ok(healthQuery.responsiveness.health);
  } finally {
    await handlers.get("session_shutdown")?.();
    if (prevLogDir === undefined) delete process.env.PI_PERF_LOG_DIR;
    else process.env.PI_PERF_LOG_DIR = prevLogDir;
    if (prevGap === undefined) delete process.env.PI_STREAM_GAP_LOG;
    else process.env.PI_STREAM_GAP_LOG = prevGap;
    if (prevDrift === undefined) delete process.env.PI_SCROLL_DRIFT_LOG;
    else process.env.PI_SCROLL_DRIFT_LOG = prevDrift;
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatStallSummary honors custom thresholdMs and StreamGapTracker ignores gaps across non-text deltas", async () => {
  const rendered = formatStallSummary(
    {
      total: 1,
      worstMs: 250,
      legacyStalls: 0,
      byCause: { "js-main-thread": 1, "cpu-wait": 0, gc: 0, "terminal-backpressure": 0, unknown: 0 },
      recent: [],
      jankWindowsTotal: 2,
      worstJankMs: 120,
      recentJank: [],
      slowRenderTotal: 0,
      worstSlowRenderMs: 0,
      slowComponents: [],
    },
    "/tmp/stalls.jsonl",
    200,
  );
  assert.match(rendered, /Stalls \(>=200ms\): 1/);
  assert.match(rendered, /Sub-200ms jank \(>=50ms\): 2/);

  let t = 1000;
  const records = [];
  const tracker = new perfFlightRecorder.StreamGapTracker({
    thresholdMs: 200,
    now: () => t,
    onRecord: (rec) => records.push(rec),
  });
  tracker.beginMessage({ provider: "anthropic", model: "claude", api: "messages", turnIndex: 1 });
  tracker.observeTextDelta("hello");
  t += 500;
  tracker.observeOtherDelta();
  t += 500;
  tracker.observeTextDelta("world");
  tracker.endMessage();
  assert.equal(records.length, 0, "non-text delta resets inter-text-delta baseline");

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => captureInProcessCpuProfile(5, undefined, 10_000, ac.signal), /aborted/);
});
