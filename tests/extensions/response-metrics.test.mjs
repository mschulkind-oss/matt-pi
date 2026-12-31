import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("../../extensions/response-metrics.ts", import.meta.url), "utf8");
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(src, { mode: "strip" })).toString("base64")}`);

const stopwatchSrc = readFileSync(new URL("../../extensions/working-stopwatch.ts", import.meta.url), "utf8");
const stopwatchMod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(stopwatchSrc, { mode: "strip" })).toString("base64")}`);

const queueSrc = readFileSync(new URL("../../extensions/queued-message-watch.ts", import.meta.url), "utf8");
const queueMod = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(queueSrc, { mode: "strip" })).toString("base64")}`);

const makeAssistantMessage = (output = 0, content = [], stopReason = "stop") => ({
  role: "assistant",
  api: "openai-responses",
  provider: "fixture",
  model: "fixture",
  content,
  usage: {
    input: 0,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  timestamp: 100,
  stopReason,
});

test("suppresses token rate under 1000ms and separates responseAtMs from answerAtMs", () => {
  const published = [];
  const handlers = new Map();
  mod.default({
    on: (name, fn) => handlers.set(name, fn),
    events: { emit: (ch, payload) => published.push({ ch, payload }), on: () => () => {} },
    registerMessageHints: () => {},
  });
  handlers.get("request_start")?.({ requestStartedAtMs: 1000 });
  handlers.get("message_update")?.({
    responseAtMs: 1200,
    firstDeltaAtMs: 1200,
    thinkingStartedAtMs: 1200,
    outputTokens: 20,
  });
  assert.equal(published.at(-1).ch, "response_metrics:update");
  assert.equal(published.at(-1).payload.facts.answerAtMs, undefined);
  assert.equal(published.at(-1).payload.facts.responseAtMs, 1200);
  assert.equal(published.at(-1).payload.displayRate, undefined);
  assert.equal(published.at(-1).payload.rate, "? tok/s");
  assert.ok(Object.isFrozen(published.at(-1).payload));
  assert.ok(Object.isFrozen(published.at(-1).payload.facts));
});

test("missing timestamps stay undefined, never 0 or negative, and answerAtMs fires only on visible text or tool call", () => {
  const published = [];
  const handlers = new Map();
  mod.default({
    on: (name, fn) => handlers.set(name, fn),
    events: { emit: (ch, payload) => published.push({ ch, payload }), on: () => () => {} },
    registerMessageHints: () => {},
  });
  handlers.get("request_start")?.({ timestamp: 100, requestStartedAtMs: 1000 });
  // Reasoning delta alone must not set answerAtMs
  handlers.get("message_update")?.({
    message: makeAssistantMessage(12, [{ type: "thinking", thinking: "hmm" }], "pending"),
    assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
    responseAtMs: 1200,
    firstDeltaAtMs: 1200,
    thinkingStartedAtMs: 1200,
  });
  const duringThinking = published.at(-1).payload;
  assert.equal(duringThinking.facts.answerAtMs, undefined);
  assert.equal(duringThinking.facts.thinkingEndedAtMs, undefined);
  assert.equal(duringThinking.facts.reasoningDeltas, 1);

  // Visible text after >= 1000ms sets answerAtMs and unlocks displayRate
  handlers.get("message_update")?.({
    message: makeAssistantMessage(25, [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "hi" }], "pending"),
    assistantMessageEvent: { type: "text_delta", delta: "hi" },
    responseAtMs: 1200,
    firstDeltaAtMs: 1200,
    thinkingStartedAtMs: 1200,
    thinkingEndedAtMs: 2100,
    answerAtMs: 2200,
  });
  const answered = published.at(-1).payload;
  assert.equal(answered.facts.answerAtMs, 2200);
  assert.equal(answered.facts.thinkingEndedAtMs, 2100);
  assert.equal(answered.facts.elapsedMs, 1200);
  assert.equal(answered.displayRate, answered.rate);
  assert.match(answered.displayRate, /tok\/s/);
});

test("delivers response_metrics:update snapshots to working-stopwatch and queued-message-watch", () => {
  const listeners = new Map();
  const events = {
    on: (ch, fn) => {
      if (!listeners.has(ch)) listeners.set(ch, new Set());
      listeners.get(ch).add(fn);
      return () => listeners.get(ch)?.delete(fn);
    },
    emit: (ch, payload) => {
      for (const fn of listeners.get(ch) ?? []) fn(payload);
    },
  };

  const rmHandlers = new Map();
  const hintRegistrations = [];
  mod.default({
    on: (name, fn) => rmHandlers.set(name, fn),
    events,
    registerMessageHints: (type, fn) => hintRegistrations.push({ type, fn }),
  });
  assert.equal(hintRegistrations.length, 1);
  assert.equal(hintRegistrations[0].type, "response-metrics");

  // Wire working-stopwatch to the same event bus
  const swHandlers = new Map();
  const swSurfaces = [];
  const swTimers = new Map();
  let swNext = 0;
  let swNow = 0;
  const swCtx = { mode: "tui", hasUI: true, ui: { setStatus: () => {}, setSemanticSurface: (key, slot, node) => swSurfaces.push({ key, slot, node }) } };
  stopwatchMod.registerWorkingStopwatch(
    { on: (name, fn) => swHandlers.set(name, fn), events, registerEntryRenderer() {}, appendEntry() {} },
    { now: () => swNow, epochNow: () => 1e12 + swNow, setInterval: (fn) => { swTimers.set(++swNext, fn); return swNext; }, clearInterval: (id) => swTimers.delete(id) },
  );

  // Wire queued-message-watch to the same event bus
  const qHandlers = new Map();
  const qStatuses = new Map();
  const qSurfaces = [];
  let qInterval;
  const qCtx = {
    mode: "tui",
    hasUI: true,
    ui: { setStatus: (k, v) => v === undefined ? qStatuses.delete(k) : qStatuses.set(k, v), setSemanticSurface: (key, slot, node) => qSurfaces.push({ key, slot, node }) },
    isIdle: () => false,
    hasPendingMessages: () => true,
  };
  queueMod.registerQueuedMessageWatch(
    { on: (name, fn) => qHandlers.set(name, fn), events, appendEntry() {}, registerEntryRenderer() {} },
    { now: () => 1_000_000, setInterval: (fn) => { qInterval = fn; return 1; }, clearInterval: () => {} },
  );

  swHandlers.get("session_start")?.({}, swCtx);
  qHandlers.get("session_start")?.({}, qCtx);
  swHandlers.get("agent_start")?.({}, swCtx);
  swNow = 3000;

  rmHandlers.get("request_start")?.({ timestamp: 1e12, requestStartedAtMs: 1000 });
  rmHandlers.get("message_update")?.({
    message: makeAssistantMessage(30, [{ type: "text", text: "hello" }], "pending"),
    assistantMessageEvent: { type: "text_delta", delta: "hello" },
    responseAtMs: 1500,
    firstDeltaAtMs: 1500,
    answerAtMs: 4500,
  });

  // working-stopwatch renders the streaming rate from the snapshot
  for (const fn of swTimers.values()) fn();
  const swLast = swSurfaces.at(-1);
  assert.equal(swLast.key, "working-stopwatch");
  assert.equal(swLast.slot, "aboveEditor");
  assert.equal(swLast.node.kind, "metricsBar");
  assert.match(swLast.node.items.map((item) => item.value).join("  "), /Output\s+10\.0 tok\/s/);

  // queued-message-watch sees the streaming phase from the snapshot
  qInterval?.();
  assert.match(qStatuses.get("queued-message-watch"), /holding: streaming turn/);
  assert.equal(qSurfaces.length, 0);

  // Both consumers clear their semantic surface on shutdown.
  swHandlers.get("session_shutdown")?.({}, swCtx);
  assert.equal(swSurfaces.at(-1).node, undefined);
  qHandlers.get("session_shutdown")?.({}, qCtx);
  assert.equal(qSurfaces.at(-1).node, undefined);
});

test("elapsedMs, generationMs, and displayRate advance across text_delta and message_end when milestone timestamps stay constant", () => {
  let mono = 1000;
  const tracker = new mod.ResponseMetricsTracker(() => mono, () => 1_700_000_000_000 + mono);
  tracker.begin(1_700_000_001_000, 1000);

  // First delta arrives at +300ms; milestones are stamped once at 1300
  mono = 1300;
  tracker.observe(
    makeAssistantMessage(10, [{ type: "text", text: "hi" }], "pending"),
    true,
    false,
    { responseAtMs: 1300, firstDeltaAtMs: 1300, answerAtMs: 1300 },
  );
  const early = mod.responseMetricsView(tracker.snapshot());
  assert.equal(early.facts.elapsedMs, 300);
  assert.equal(early.facts.generationMs, 0);
  assert.equal(early.displayRate, undefined);

  // Subsequent text_delta at +1500ms carries the same milestone timestamps (1300)
  mono = 2500;
  tracker.observe(
    makeAssistantMessage(30, [{ type: "text", text: "hi there" }], "pending"),
    true,
    false,
    { responseAtMs: 1300, firstDeltaAtMs: 1300, answerAtMs: 1300 },
  );
  const mid = mod.responseMetricsView(tracker.snapshot());
  assert.equal(mid.facts.elapsedMs, 1500);
  assert.equal(mid.facts.generationMs, 1200);
  assert.equal(mid.displayRate, "20.0 tok/s");

  // message_end at +2300ms still carries the same milestone timestamps (1300)
  mono = 3300;
  tracker.observe(
    makeAssistantMessage(50, [{ type: "text", text: "hi there!" }], "stop"),
    false,
    true,
    { responseAtMs: 1300, firstDeltaAtMs: 1300, answerAtMs: 1300 },
  );
  const done = mod.responseMetricsView(tracker.snapshot());
  assert.equal(done.facts.elapsedMs, 2300);
  assert.equal(done.facts.generationMs, 2000);
  assert.equal(done.displayRate, "21.7 tok/s");
});

test("preStreamPhaseLabel names the pre-answer phase and clears once answer or end is known", () => {
	const base = { version: 1, startedAt: 1000, elapsedMs: 0, basis: "unknown", phase: "waiting" };
	assert.equal(mod.preStreamPhaseLabel(base), "connecting · awaiting first token");
	assert.equal(mod.preStreamPhaseLabel({ ...base, connectMs: 40 }), "awaiting first token");
	assert.equal(mod.preStreamPhaseLabel({ ...base, connectMs: 40, reasoningDeltas: 3 }), "thinking · 3");
	assert.equal(mod.preStreamPhaseLabel({ ...base, connectMs: 40, answerAtMs: 1200 }), undefined);
	assert.equal(mod.preStreamPhaseLabel({ ...base, connectMs: 40, endedAt: 1300 }), undefined);
});

test("message_start marks response, fallback timestamps share monotonic start domain, and agent_settled closes aborted runs", () => {
	let mono = 50;
	let epoch = 10_000;
	const tracker = new mod.ResponseMetricsTracker(() => mono, () => epoch);
	tracker.begin(10_000, 1000);
	mono = 250; // +200ms elapsed since begin
	tracker.markResponse();
	tracker.observe(makeAssistantMessage(10, [{ type: "text", text: "hi" }], "pending"), true, false);
	const snap = tracker.snapshot();
	assert.equal(snap.responseAtMs, 1200);
	assert.equal(snap.connectMs, 200);
	assert.equal(snap.firstDeltaAtMs, 1200);
	assert.equal(snap.answerAtMs, 1200);
	assert.equal(snap.generationMs, 0);

	const published = [];
	const handlers = new Map();
	mod.default({
		on: (name, fn) => handlers.set(name, fn),
		events: { emit: (ch, payload) => published.push({ ch, payload }), on: () => () => {} },
		registerMessageHints: () => {},
	});
	handlers.get("request_start")?.({ requestStartedAtMs: 1000 });
	handlers.get("message_start")?.({ message: { role: "assistant" }, responseAtMs: 1150 });
	assert.equal(published.at(-1).payload.facts.responseAtMs, 1150);
	assert.equal(published.at(-1).payload.facts.connectMs, 150);
	handlers.get("agent_settled")?.({});
	assert.equal(published.at(-1).payload.facts.phase, "aborted");
	assert.ok(published.at(-1).payload.facts.endedAt > 0);
});

test("validResponseMetrics accepts v1 payloads and rejects unknown keys, zero or negative stamps, and unknown-basis tokens", () => {
	const base = { version: 1, startedAt: 1000, elapsedMs: 0, basis: "unknown", phase: "waiting" };
	assert.equal(mod.validResponseMetrics(base), true);
	assert.equal(mod.validResponseMetrics({ ...base, surprise: 1 }), false);
	assert.equal(mod.validResponseMetrics({ ...base, answerAtMs: 0 }), false);
	assert.equal(mod.validResponseMetrics({ ...base, responseAtMs: -5 }), false);
	assert.equal(mod.validResponseMetrics({ ...base, outputTokens: 5 }), false);
	assert.equal(mod.validResponseMetrics({ ...base, basis: "sdk-reported", outputTokens: 5 }), true);
	assert.equal(mod.validResponseMetrics(null), false);
});

test("ResponseMetricsTracker classifies reported, attested zero, estimate, and opaque output", () => {
	const fresh = () => {
		const tracker = new mod.ResponseMetricsTracker(() => 1000, () => 1000);
		tracker.begin(1000, 900);
		return tracker;
	};
	const withUsage = (output, content = [], raw) => ({
		role: "assistant",
		content,
		usage: { output, ...(raw === undefined ? {} : { provider: { raw } }) },
		stopReason: "stop",
	});

	let t = fresh();
	t.observe(withUsage(42, []));
	assert.equal(t.snapshot().basis, "sdk-reported");
	assert.equal(t.snapshot().outputTokens, 42);

	t = fresh();
	t.observe(withUsage(0, [], { output_tokens: 0 }));
	assert.equal(t.snapshot().basis, "sdk-reported");
	assert.equal(t.snapshot().outputTokens, 0);

	t = fresh();
	t.observe(withUsage(0, []));
	assert.equal(t.snapshot().basis, "unknown");
	assert.equal(t.snapshot().outputTokens, undefined);

	t = fresh();
	t.observe(withUsage(0, [{ type: "text", text: "abcdefgh" }]));
	assert.equal(t.snapshot().basis, "sdk-estimate");
	assert.equal(t.snapshot().outputTokens, 2);
	assert.match(mod.responseMetricsView(t.snapshot()).clock, /↓ ~2$/);

	t = fresh();
	t.observe(withUsage(0, [{ type: "thinking", thinking: "", redacted: true }]));
	assert.equal(t.snapshot().basis, "unknown");
	assert.equal(t.snapshot().outputTokens, undefined);

	t = fresh();
	t.observe(withUsage(10, []));
	t.observe({ role: "assistant", content: [{ type: "thinking", thinking: "", redacted: true }], usage: {}, stopReason: "stop" });
	assert.equal(t.snapshot().basis, "sdk-reported");
	assert.equal(t.snapshot().outputTokens, 10);
});

test("registerMessageHints callback prefers details.label, then the latest published view, and is undefined when neither exists", () => {
	const handlers = new Map();
	const hints = new Map();
	const published = [];
	mod.default({
		on: (name, fn) => handlers.set(name, fn),
		events: { emit: (ch, payload) => published.push({ ch, payload }), on: () => () => {} },
		registerMessageHints: (name, fn) => hints.set(name, fn),
	});
	const hint = hints.get("response-metrics");
	assert.ok(hint, "response-metrics hint is registered");

	assert.equal(hint({ details: {} }), undefined);

	handlers.get("request_start")?.({ timestamp: 1000, requestStartedAtMs: 900 });
	const latest = published.at(-1).payload;
	assert.equal(hint({ details: {} }).label, latest.label);
	assert.deepEqual(hint({ details: {} }), { label: latest.label, status: "info" });
	assert.deepEqual(hint({ details: { label: "from details" } }), { label: "from details", status: "info" });
});
