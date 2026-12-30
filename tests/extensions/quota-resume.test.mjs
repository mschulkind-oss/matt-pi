// Validates the quota-resume extension: the per-provider parser,
// the two block classes — TEMPORAL (a parsed reset: countdown, one-hour cap, check-in) and
// ACTION-REQUIRED (no reset: an attention state and a short bounded re-probe with backoff) — the
// persisted block and restart replay (§8), the countdown formatter (§9), the suppression oracle
// the prod guard and the settle bell read (§10), single-flight (one timer, never two), and the
// durable per-workspace pending-message queue (§13): order, exactly-once, the indicator, and the
// action class waiting for a success before it delivers.
//
// Run: node --test tests/extensions/quota-resume.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/quota-resume.ts");
const source = readFileSync(extensionPath, "utf8");

// The extension imports `getAgentDir` from the installed Pi SDK at load; a data-URL module cannot
// resolve the bare specifier, so it is rewritten to the running build's file URL, as the
// work-control test does. Every other path in this file injects the audit writer, so the SDK is
// only linked, never called.
function resolvePiSdk() {
  const candidates = [
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent"),
    join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  const found = candidates.find((candidate) => existsSync(join(candidate, "dist/index.js")));
  assert.ok(found, `no Pi package with dist/index.js among: ${candidates.join(", ")}`);
  return found;
}
const sdk = resolvePiSdk();
const sdkModuleUrl = JSON.stringify(pathToFileURL(join(sdk, "dist/index.js")).href);
const { renderSemanticNode } = await import(pathToFileURL(join(sdk, "dist/modes/interactive/components/semantic-surface.js")).href);
const plainTheme = { fg: (_token, text) => text, bold: (text) => text };
const stripped = stripTypeScriptTypes(source, { mode: "strip" }).replace('"@earendil-works/pi-coding-agent"', sdkModuleUrl);
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);

/** A deterministic harness: one fake time, one fake timer table, one recorded UI. */
function harness({ mode = "tui", jitter = () => 1, cwd = "/work/test", store, sendUserMessage, storeDelayMs = 0, model } = {}) {
  let time = 0;
  let branch = [];
  let nextId = 0;
  const timers = new Map();
  const intervals = new Map();
  const handlers = new Map();
  const commands = new Map();
  const records = [];
  const audits = [];
  const statuses = [];
  const semantics = [];
  const userMessages = [];
  const notices = [];
  // The durable queue: an injected array, so two harnesses sharing one simulate a session
  // close and reopen in the same workspace (per-workspace, never per-session).
  const queue = store ?? [];
  const ctx = {
    mode,
    hasUI: mode === "tui",
    cwd,
    // The live selection: on the real runner `ctx.model` is a getter over the session's current
    // model, so a test assigns a new one to simulate the owner switching provider mid-session.
    // Unset means "no selection observed yet", which is not a switch.
    model,
    isIdle: () => true,
    sessionManager: { getBranch: () => branch },
    ui: {
      setStatus: (key, text) => statuses.push([key, text]),
      setSemanticSurface: (key, slot, node) => semantics.push([key, slot, node]),
      notify: (text, type) => notices.push([text, type]),
    },
  };
  const pi = {
    on: (name, fn) => handlers.set(name, fn),
    appendEntry: (type, data) => records.push({ type, data }),
    sendUserMessage: sendUserMessage ?? ((content, options) => userMessages.push({ content, options })),
    registerCommand: (name, options) => commands.set(name, options),
  };
  const deps = {
    now: () => time,
    setTimeout: (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn) => {
      const id = ++nextId;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    jitter,
    appendAudit: (record) => audits.push(record),
    // storeDelayMs stretches every queue load/save with asymmetric real delays (slow saves,
    // fast loads): the exact shape that interleaves two read-modify-write cycles, so a
    // concurrent enqueue+flush exercises the losing order instead of passing by luck.
    queueStore: {
      load: async () => {
        if (storeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, 5));
        return [...queue];
      },
      save: async (messages) => {
        if (storeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, 50));
        queue.length = 0; queue.push(...messages);
      },
    },
  };
  mod.registerQuotaResume(pi, deps);
  return {
    ctx, timers, intervals, records, audits, statuses, semantics, userMessages, notices, commands, queue,
    setBranch: (value) => { branch = value; },
    at: (value) => { time = value; },
    now: () => time,
    emit: (name, event = {}) => handlers.get(name)?.(event, ctx),
    armed: () => globalThis[mod.QUOTA_RESUME_ARMED_KEY]?.(),
    fire: async () => { for (const [id, entry] of [...timers]) { timers.delete(id); await entry.fn(); } },
    tick: async () => { for (const fn of intervals.values()) await fn(); },
    delay: () => [...timers.values()][0]?.ms,
    lastStatus: () => statuses.at(-1)?.[1],
    lastSemantic: () => semantics.at(-1)?.[2],
  };
}

const T0 = Date.parse("2026-10-16T19:11:49Z");
const RESET = Date.parse("2026-10-16T19:21:49Z");
const RESET_SECONDS = Math.floor(RESET / 1000);
const metaBody = (resetsAt) =>
  `429 Too Many Requests: {"code":"rate_limit_exceeded","message":"Subscription quota exhausted. Your usage window resets at 2026-10-16T19:21:49Z.","param":null,"resets_at":${resetsAt},"type":"rate_limit_error"}`;
const assistantError = (errorMessage, extra = {}) =>
  ({ role: "assistant", provider: "meta", model: "muse-wonder", stopReason: "error", errorMessage, ...extra });
// The observed 2026-10-16 OpenRouter admission-control body, verbatim: no `resets_at`, no clock.
const openrouterBody = (metadataExtra = "") =>
  `429: {"message":"OpenRouter could not verify available credits for this request in time. Retry shortly.","code":429,"metadata":{"limit_source":"openrouter_admission_control","remedy_hint":"Slow down the request rate for this account, then retry after the reset (see X-RateLimit-...)"${metadataExtra}}}`;
const openrouterError = (metadataExtra = "") => ({
  role: "assistant",
  provider: "openrouter",
  model: "deepseek/deepseek-v4.1-flash:floor",
  stopReason: "error",
  errorMessage: openrouterBody(metadataExtra),
});

// --- §6: the parser table ---------------------------------------------------------------------

test("meta's resets_at parses as epoch seconds, diagnostics before the error message", async () => {
  const resetsAt = 1_792_178_509;
  const inBody = mod.parseQuotaSignal(assistantError(metaBody(resetsAt)));
  assert.equal(inBody.resetAtMs, resetsAt * 1_000, "seconds convert to milliseconds exactly once");
  assert.equal(inBody.source, "body");
  assert.equal(inBody.quotaShaped, true);
  const inDiagnostics = mod.parseQuotaSignal({
    role: "assistant",
    provider: "meta",
    model: "muse-wonder",
    stopReason: "error",
    errorMessage: "429 Too Many Requests",
    diagnostics: [{ type: "http", details: { body: metaBody(resetsAt) } }],
  });
  assert.equal(inDiagnostics.resetAtMs, resetsAt * 1_000);
  assert.equal(inDiagnostics.source, "diagnostics", "the structured diagnostic is preferred");
});

test("the readable reset absent a structured epoch is the RFC 3339 instant", async () => {
  const signal = mod.parseQuotaSignal(assistantError(
    '429 {"code":"rate_limit_exceeded","message":"Subscription quota exhausted. Your usage window resets at 2026-10-16T19:21:49Z."}',
  ));
  assert.equal(signal.resetAtMs, Date.parse("2026-10-16T19:21:49Z"));
  assert.equal(signal.source, "body");
});

test("codex's nested error.resets_at and openrouter's retry_after_seconds both parse", async () => {
  const codex = mod.parseQuotaSignal({
    role: "assistant",
    provider: "openai-codex",
    model: "gpt-5-codex",
    stopReason: "error",
    errorMessage: '429 {"error":{"code":"usage_limit_reached","resets_at":1792178509,"plan_type":"plus"}}',
  });
  assert.equal(codex.resetAtMs, 1_792_178_509_000, "epoch seconds again");
  assert.equal(codex.quotaShaped, true);
  const openrouter = mod.parseQuotaSignal({
    role: "assistant",
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash:floor",
    stopReason: "error",
    errorMessage: '429 {"error":{"code":429,"message":"Rate limit exceeded"},"retry_after_seconds":42}',
  });
  assert.equal(openrouter.retryAfterMs, 42_000);
  assert.equal(openrouter.source, "body");
});

test("the observed OpenRouter admission-control 429 is action-required, not a fabricated reset", async () => {
  // Real specimen, 2026-10-16: no resets_at, credits wording, and the retry-after riding the
  // body's own metadata.headers rather than a lost response header.
  const observed =
    '429: {"message":"OpenRouter could not verify available credits for this request in time. Retry shortly.","code":429,"metadata":{"limit_source":"openrouter_admission_control","remedy_hint":"Slow down the request rate for this account, then retry after the reset (see X-RateLimit-Reset).","headers":{"Retry-After":"10"},"provider_name":null}}';
  const signal = mod.parseQuotaSignal({ role: "assistant", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash:floor", stopReason: "error", errorMessage: observed });
  assert.equal(signal.resetAtMs, undefined, "the body carries no reset epoch");
  assert.equal(signal.retryAfterMs, 10_000, "its body-embedded Retry-After is read");
  assert.equal(signal.quotaShaped, true, "the credits wording names a window");
  assert.equal(mod.planQuotaWait(signal, T0, () => 1), undefined, "a ten-second throttle is left to the retry policy, not blocked an hour");
  // When even that body retry-after is absent (the design's "headers are lost" premise), the same
  // signature is still quota-shaped — and with no time at all it is ACTION-REQUIRED, re-probed
  // short, never a one-hour countdown to a reset that will not arrive.
  const noHeader = observed.replace(',"headers":{"Retry-After":"10"}', "");
  const fallback = mod.parseQuotaSignal({ role: "assistant", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash:floor", stopReason: "error", errorMessage: noHeader });
  assert.equal(fallback.resetAtMs, undefined);
  assert.equal(fallback.quotaShaped, true);
  const plan = mod.planQuotaWait(fallback, T0, () => 1);
  assert.equal(plan.blockClass, "action");
  assert.equal(plan.waitMs, mod.QUOTA_PROBE_INTERVAL_MS, "a short re-probe, not the cap");
});

test("a body retry-after alone does not make a transient 429 a block", async () => {
  const signal = mod.parseQuotaSignal({
    role: "assistant", provider: "openai", stopReason: "error",
    errorMessage: '429 {"error":{"type":"rate_limit_error","code":"rate_limit_exceeded"},"retry_after_seconds":120}',
  });
  assert.equal(signal.retryAfterMs, 120_000);
  assert.equal(signal.quotaShaped, false, "no window wording");
  assert.equal(mod.planQuotaWait(signal, T0, () => 1), undefined, "the retry policy keeps it");
});

test("a transient 429 and an overload are not blocks; a throttled window is", async () => {
  const transient = mod.parseQuotaSignal(assistantError('429 {"error":{"type":"rate_limit_error","code":"rate_limit_exceeded"}}'));
  assert.equal(transient.quotaShaped, false, "a bare rate limit stays with the retry policy");
  const overload = mod.parseQuotaSignal({
    role: "assistant", provider: "anthropic", stopReason: "error",
    errorMessage: '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  });
  assert.equal(overload.quotaShaped, false, "an overload is not a window");
  const bedrockThrottle = mod.parseQuotaSignal({
    role: "assistant", provider: "amazon-bedrock", stopReason: "error",
    errorMessage: "ThrottlingException: Too many requests, please wait before trying again.",
  });
  assert.equal(bedrockThrottle.quotaShaped, false, "a throttle is not a window");
  const bedrockQuota = mod.parseQuotaSignal({
    role: "assistant", provider: "amazon-bedrock", stopReason: "error",
    errorMessage: "ServiceQuotaExceededException: You have exceeded your service quota",
  });
  assert.equal(bedrockQuota.quotaShaped, true, "an explicit service quota is a block at the cap");
  const credit = mod.parseQuotaSignal({
    role: "assistant", provider: "openrouter", stopReason: "error",
    errorMessage: '402 {"error":{"code":402,"message":"Insufficient credits"}}',
  });
  assert.equal(credit.quotaShaped, true, "credit exhaustion blocks even though it never resets");
});

// --- §7: the bounded wait ----------------------------------------------------------------------

test("(a) a 429 with resets_at waits the parsed interval plus the defined margin", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.equal(h.timers.size, 1, "one timer armed");
  assert.equal(h.intervals.size, 1, "and one countdown tick");
  const parsedInterval = RESET - T0;
  assert.equal(parsedInterval, 600_000, "the parsed interval is exactly ten minutes");
  assert.equal(h.delay(), parsedInterval + mod.QUOTA_MARGIN_MS, "the arm is the interval plus the margin");
  assert.equal(h.armed(), true, "and the prod guard's oracle says a resume is armed");
});

test("(b) an over-cap interval clamps to the cap and checks in at expiry", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  const resetsAt = Math.floor(h.now() / 1000) + 5 * 3600; // five hours out
  await h.emit("message_end", { message: assistantError(metaBody(resetsAt)) });
  assert.equal(h.delay(), mod.QUOTA_CAP_MS, "a five-hour reset is clamped to the one-hour cap");
  const block = h.records.at(-1).data;
  assert.equal(block.branch, "cap", "the wait does not reach the parsed reset");
  await h.fire();
  assert.equal(h.timers.size, 0, "the cap timer is spent");
  assert.equal(h.userMessages.length, 1, "expiry runs one check-in continuation");
  assert.match(h.userMessages[0].content, /quota window has reset/);
  assert.match(h.lastStatus(), /resuming…/, "and the footer becomes the check-in itself");
  assert.equal(h.records.at(-1).data.state, "resuming", "the entry records the check-in");
});

test("an unparseable quota error is action-required: a short, bounded re-probe never the cap", async () => {
  const signal = mod.parseQuotaSignal(assistantError("429 Subscription quota exhausted. Upgrade your plan."));
  assert.equal(signal.quotaShaped, true);
  assert.equal(signal.resetAtMs, undefined);
  const plan = mod.planQuotaWait(signal, 1_000, () => 1);
  assert.equal(plan.blockClass, "action");
  assert.equal(plan.branch, "action");
  assert.equal(plan.waitMs, mod.QUOTA_PROBE_INTERVAL_MS, "never an unbounded wait");
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: { role: "assistant", provider: "unknown", model: "x", stopReason: "error", errorMessage: "429 Subscription quota exhausted." } });
  assert.equal(h.delay(), mod.QUOTA_PROBE_INTERVAL_MS);
  assert.notEqual(h.delay(), mod.QUOTA_CAP_MS);
});

test("a reset closer than the retry budget is left to the retry policy, not blocked", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  const resetsAt = Math.floor(h.now() / 1000) + 1; // one second out
  await h.emit("message_end", { message: assistantError(metaBody(resetsAt)) });
  assert.equal(h.timers.size, 0, "too soon to block");
  assert.equal(h.armed(), false);
});

test("(a) the observed OpenRouter payload renders the attention state, never a countdown", async () => {
  const signal = mod.parseQuotaSignal(openrouterError());
  assert.equal(signal.resetAtMs, undefined, "no reset epoch in the body");
  assert.equal(signal.retryAfterMs, undefined, "and no relative wait either");
  assert.equal(signal.quotaShaped, true, "the credits wording names a window");
  const plan = mod.planQuotaWait(signal, T0, () => 1);
  assert.equal(plan.blockClass, "action");
  assert.equal(plan.branch, "action");

  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.timers.size, 1, "one prober armed");
  assert.equal(h.delay(), mod.QUOTA_PROBE_INTERVAL_MS, "the short re-probe interval, not the cap");
  assert.equal(
    h.lastStatus(),
    "quota: deepseek/deepseek-v4.1-flash:floor · needs attention (credits/rate)",
    "the footer names what is needed",
  );
  assert.doesNotMatch(h.lastStatus(), /resumes in|checking at/, "never a countdown to a reset that will not arrive");
  const widget = mod.formatQuotaWidget(h.records.at(-1).data, T0, 120);
  assert.equal(widget, h.lastStatus(), "the widget repeats the attention state with no countdown or progress bar");
});

test("(b) a successful action probe resumes immediately, without waiting out the cap", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.armed(), true);
  // The first probe fires at the short interval, long before the one-hour cap.
  h.at(T0 + mod.QUOTA_PROBE_INTERVAL_MS);
  await h.fire();
  assert.equal(h.userMessages.length, 1, "the probe is one ordinary continuation turn");
  assert.equal(h.armed(), true, "still armed while the probe is in flight");
  // The probe succeeds: the interruption is over at once, no cap is waited out.
  await h.emit("message_end", { message: { role: "assistant", provider: "openrouter", model: "deepseek/deepseek-v4.1-flash:floor", stopReason: "stop" } });
  assert.equal(h.armed(), false, "the first successful probe clears the block");
  assert.equal(h.timers.size, 0, "and the prober");
  assert.equal(h.intervals.size, 0);
  assert.ok(h.now() < T0 + mod.QUOTA_CAP_MS, "no one-hour cap was waited out");
});

test("(c) repeated failed probes back off to a ceiling and never stack a second prober", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.timers.size, 1, "one prober armed");
  const delays = [h.delay()];
  for (let probe = 0; probe < 4; probe++) {
    await h.fire();
    await h.emit("message_end", { message: openrouterError() });
    assert.equal(h.timers.size, 1, "a failed probe still leaves exactly one prober");
    assert.equal(h.intervals.size, 1, "and one tick");
    delays.push(h.delay());
  }
  assert.deepEqual(
    delays,
    [120_000, 240_000, 480_000, mod.QUOTA_PROBE_CEILING_MS, mod.QUOTA_PROBE_CEILING_MS],
    "the interval doubles from two minutes to the fifteen-minute ceiling and stays there",
  );
  assert.equal(h.records.at(-1).data.blockClass, "action");
  assert.equal(h.records.at(-1).data.attempt, 4, "each failed probe advances the attempt");
});

test("(d) the meta resets_at path still counts down, caps at one hour and checks in", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  const block = h.records.at(-1).data;
  assert.equal(block.blockClass, "temporal");
  assert.equal(block.branch, "reset");
  assert.equal(h.delay(), RESET - T0 + mod.QUOTA_MARGIN_MS, "the parsed interval plus the margin");
  assert.match(h.lastStatus(), /resumes in 10m0s/, "a real countdown, not an attention state");
  assert.match(h.lastStatus(), /\(19:21Z\)/);
  // A reset beyond the cap still clamps to one hour and runs the one check-in.
  const capped = harness();
  await capped.emit("session_start");
  capped.at(T0);
  await capped.emit("message_end", { message: assistantError(metaBody(Math.floor(T0 / 1000) + 5 * 3600)) });
  assert.equal(capped.records.at(-1).data.blockClass, "temporal");
  assert.equal(capped.delay(), mod.QUOTA_CAP_MS);
  await capped.fire();
  assert.equal(capped.userMessages.length, 1, "expiry runs one check-in continuation");
  assert.equal(capped.records.at(-1).data.state, "resuming");
});

test("(e) an unknown-provider payload still chooses a class safely", async () => {
  // No readable time at all: action-required, re-probed short.
  const noTime = mod.parseQuotaSignal({ role: "assistant", provider: "unknown", stopReason: "error", errorMessage: "429 Subscription quota exhausted." });
  const action = mod.planQuotaWait(noTime, T0, () => 1);
  assert.equal(action.blockClass, "action");
  assert.equal(action.branch, "action");
  assert.equal(action.waitMs, mod.QUOTA_PROBE_INTERVAL_MS);
  // A readable reset: temporal, countdown to the instant.
  const withTime = mod.parseQuotaSignal({ role: "assistant", provider: "unknown", stopReason: "error", errorMessage: "429 subscription quota; window resets at 2026-10-16T19:21:49Z" });
  const temporal = mod.planQuotaWait(withTime, T0, () => 1);
  assert.equal(temporal.blockClass, "temporal");
  assert.equal(temporal.resetAtMs, RESET);
  // A bare transient is not a block at all.
  const transient = mod.parseQuotaSignal({ role: "assistant", provider: "unknown", stopReason: "error", errorMessage: '429 {"error":{"type":"rate_limit_error"}}' });
  assert.equal(mod.planQuotaWait(transient, T0, () => 1), undefined);
});

test("a temporal reset supersedes an armed action block, and an action failure cannot shorten it", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.records.at(-1).data.blockClass, "action");
  // A Meta reset arrives while the action block is armed: the later, known reset wins.
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.equal(h.records.at(-1).data.blockClass, "temporal", "the known reset supersedes the re-probe");
  assert.equal(h.delay(), RESET - T0 + mod.QUOTA_MARGIN_MS);
  assert.equal(h.timers.size, 1, "still exactly one prober");
  // And an action failure cannot shorten that temporal wait.
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.records.at(-1).data.blockClass, "temporal");
  assert.equal(h.delay(), RESET - T0 + mod.QUOTA_MARGIN_MS);
});

// --- §7/§9: the countdown ----------------------------------------------------------------------

function blockState(overrides) {
  return {
    version: 1, blockClass: "temporal", provider: "meta", model: "muse-wonder", branch: "reset",
    waitMs: 600_000, armedUntil: 2_000_000, at: 1_400_000, attempt: 0, signalSource: "body",
    evidence: "429", state: "blocked", ...overrides,
  };
}

test("(e) the footer text masks minutes/seconds, seconds alone, resuming and the cap", async () => {
  // The instant is 2_000_000 ms epoch = 00:33Z; forty-one minutes and twelve seconds remain.
  const now = 2_000_000 - (41 * 60 + 12) * 1_000;
  assert.equal(mod.formatQuotaStatus(blockState({ resetAt: 2_000_000 }), now), "quota: muse-wonder · resumes in 41m12s (00:33Z)");
  const finalMinute = mod.formatQuotaStatus(blockState({ resetAt: 2_000_000 }), 2_000_000 - 42_000);
  assert.equal(finalMinute, "quota: muse-wonder · resumes in 42s");
  assert.equal(mod.formatQuotaStatus(blockState({ resetAt: 2_000_000, state: "resuming" }), now), "quota: muse-wonder · resuming…");
  assert.equal(mod.formatQuotaStatus(blockState({ resetAt: undefined, branch: "cap" }), now), "quota: muse-wonder · checking at 00:33Z");
  // NOTE: `setStatus` is only exercised through the fake UI here; a live terminal render is the
  // one thing this file cannot prove (the same limit working-stopwatch's tests state).
});

test("the above-editor widget draws a bar and never exceeds its width", async () => {
  const now = 1_400_000;
  const widget = mod.formatQuotaWidget(blockState({ resetAt: 1_700_000 }), now, 120);
  assert.match(widget, /[▰▱]+\squota: muse-wonder · resumes in/);
  assert.ok(widget.length <= 120, "the widget line fits");
});

// --- §9: the line follows the session's selection ---------------------------------------------
// The owner reported the Muse line lingering above the editor after moving to OpenRouter. A test
// that only ever starts under one provider cannot catch that, so these switch mid-session and
// replay a persisted block under a different selection.

const MUSE_MODEL = { id: "muse-wonder-full-1.0-contributor", name: "Muse Wonder Full", provider: "meta" };
const OPENROUTER_MODEL = { id: "deepseek/deepseek-v4.1-flash-1017:floor", name: "DeepSeek floor", provider: "openrouter" };

/** The published above-editor line, rendered through Pi's real semantic renderer; `undefined` when cleared. */
function widgetLine(h, width = 200) {
  const node = h.lastSemantic();
  if (!node) return undefined;
  return renderSemanticNode(node, width, plainTheme).lines[0];
}

/** A still-armed Muse block, as a relaunch finds it on the branch. */
function armedMuseBranch(h) {
  h.setBranch([{
    type: "custom",
    customType: mod.BLOCK_ENTRY_TYPE,
    data: blockState({ state: "blocked", armedUntil: h.now() + 600_000, at: h.now() - 1_000, resetAt: h.now() + 570_000 }),
  }]);
}

test("the indicator is published while the session is on the Muse model that hit the quota", async () => {
  const h = harness({ model: MUSE_MODEL });
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.match(h.lastStatus(), /^quota: muse-wonder · resumes in /, "the footer names the blocked model");
  assert.match(widgetLine(h), /^[▰▱]+\s+quota: muse-wonder\s+resumes in /, "and the above-editor line is published");
  // The two "no observation" defaults: an unset selection, and a block that recorded no provider,
  // are not evidence of a switch — the relaunch path before `ctx.model` exists stays visible.
  const armed = h.records.at(-1).data;
  assert.equal(mod.blockDescribesSelection(armed, undefined), true, "an unobserved selection keeps the line");
  assert.equal(mod.blockDescribesSelection({ ...armed, provider: "" }, OPENROUTER_MODEL), true, "so does a block that named no provider");
});

test("switching to a non-Muse provider clears the published line, and no stale tick brings it back", async () => {
  const h = harness({ model: MUSE_MODEL });
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.match(h.lastStatus(), /muse-wonder/, "published while the Muse seat is selected");
  // The owner switches provider mid-session: the change event clears both surfaces in that frame.
  h.ctx.model = OPENROUTER_MODEL;
  await h.emit("model_select", { type: "model_select", model: OPENROUTER_MODEL, previousModel: MUSE_MODEL, source: "set" });
  assert.equal(h.lastStatus(), undefined, "the footer entry is cleared");
  assert.equal(widgetLine(h), undefined, "and the above-editor line with it");
  // The block itself is untouched: the wait, its timer and the prod oracle survive a switch.
  assert.equal(h.armed(), true, "the resume is still armed");
  assert.equal(h.timers.size, 1, "one timer");
  assert.equal(h.intervals.size, 1, "one tick");
  // The block outlived the switch, so the tick must not repaint it.
  await h.tick();
  assert.equal(h.lastStatus(), undefined, "a stale tick publishes nothing");
  assert.equal(widgetLine(h), undefined);
});

test("a relaunch on a non-Muse selection publishes nothing for the replayed Muse block", async () => {
  // The reported shape: the Muse entry is on the branch, the session starts on OpenRouter, and no
  // model_select fires at launch — so the render-time gate, not the event, has to hide it.
  const h = harness({ model: OPENROUTER_MODEL });
  h.at(T0);
  armedMuseBranch(h);
  await h.emit("session_start");
  assert.equal(h.armed(), true, "the wait is still re-armed from the absolute instant");
  assert.equal(h.timers.size, 1, "with its timer");
  assert.equal(h.lastStatus(), undefined, "but nothing is published for another provider's block");
  assert.equal(widgetLine(h), undefined);
  await h.tick();
  assert.equal(h.lastStatus(), undefined, "and the tick keeps it off the screen");
});

test("switching back to the Muse model republishes the block with its own countdown", async () => {
  const h = harness({ model: OPENROUTER_MODEL });
  h.at(T0);
  armedMuseBranch(h);
  await h.emit("session_start");
  assert.equal(h.lastStatus(), undefined, "hidden while another provider is selected");
  h.ctx.model = MUSE_MODEL;
  await h.emit("model_select", { type: "model_select", model: MUSE_MODEL, previousModel: OPENROUTER_MODEL, source: "set" });
  assert.match(h.lastStatus(), /^quota: muse-wonder · resumes in 9m30s \(19:21Z\)$/, "the Muse countdown returns");
  assert.match(widgetLine(h), /quota: muse-wonder/);
});

// --- §10: suppression, and §7: single-flight --------------------------------------------------

test("(d) the oracle suppresses while a wait holds and clears on the next successful turn", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  const resetsAt = Math.floor(RESET / 1000);
  await h.emit("message_end", { message: assistantError(metaBody(resetsAt)) });
  assert.equal(h.armed(), true, "prods suppressed while waiting");
  await h.emit("message_end", { message: { role: "assistant", provider: "meta", model: "muse-wonder", stopReason: "stop" } });
  assert.equal(h.armed(), false, "a successful turn resumes normal prodding");
  assert.equal(h.timers.size, 0, "and cancels the timer");
  assert.equal(h.intervals.size, 0, "and the countdown tick");
  assert.equal(h.lastStatus(), undefined, "and clears the footer entry");
  assert.equal(h.records.at(-1).data.state, "cleared", "the entry records the clear");
});

test("(f) a second quota event during a wait updates the block, never stacking a timer", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  const first = Math.floor(RESET / 1000);
  await h.emit("message_end", { message: assistantError(metaBody(first)) });
  const firstDelay = h.delay();
  await h.emit("message_end", { message: assistantError(metaBody(first)) });
  assert.equal(h.timers.size, 1, "a duplicate failure keeps one timer");
  assert.equal(h.intervals.size, 1, "and one tick");
  assert.equal(h.delay(), firstDelay, "an identical reset does not re-arm");
  const later = Math.floor(RESET / 1000) + 600;
  await h.emit("message_end", { message: assistantError(metaBody(later)) });
  assert.equal(h.timers.size, 1, "a later reset still keeps one timer");
  assert.ok(h.delay() > firstDelay, "and a later reset wins");
  assert.equal(h.audits.filter((line) => line.event === "armed").length, 2, "two arms, two records");
});

test("the /quota command clears an armed wait", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  const resetsAt = Math.floor(RESET / 1000);
  await h.emit("message_end", { message: assistantError(metaBody(resetsAt)) });
  assert.equal(h.armed(), true);
  await h.commands.get("quota").handler("", h.ctx);
  assert.equal(h.armed(), false, "the owner clears the block");
  assert.match(h.notices.at(-1)[0], /Cleared the provider quota wait/);
});

// --- §8: restart replay ------------------------------------------------------------------------

test("a restart re-derives the wait from the absolute instant, once-past resumes at once", async () => {
  const future = harness();
  future.at(T0);
  future.setBranch([{ type: "custom", customType: mod.BLOCK_ENTRY_TYPE, data: blockState({ state: "blocked", armedUntil: future.now() + 600_000, at: future.now() - 1_000, resetAt: future.now() + 570_000 }) }]);
  await future.emit("session_start");
  assert.equal(future.armed(), true, "a future reset re-arms the wait");
  assert.equal(future.delay(), 600_000, "from the persisted absolute instant");

  const past = harness();
  past.at(T0);
  past.setBranch([{ type: "custom", customType: mod.BLOCK_ENTRY_TYPE, data: blockState({ state: "blocked", armedUntil: past.now() - 5_000, resetAt: past.now() - 35_000 }) }]);
  await past.emit("session_start");
  assert.equal(past.userMessages.length, 1, "a reset already past resumes at once");
  assert.equal(past.armed(), true, "and stays armed through the resumed turn");

  const cleared = harness();
  cleared.at(T0);
  cleared.setBranch([{ type: "custom", customType: mod.BLOCK_ENTRY_TYPE, data: blockState({ state: "cleared" }) }]);
  await cleared.emit("session_start");
  assert.equal(cleared.armed(), false, "a cleared block does not come back");
  assert.equal(cleared.timers.size, 0);
});

test("the extension is inert in non-TUI mode for the footer but still guards the wait", async () => {
  const h = harness({ mode: "rpc" });
  await h.emit("session_start");
  h.at(T0);
  const resetsAt = Math.floor(RESET / 1000);
  await h.emit("message_end", { message: assistantError(metaBody(resetsAt)) });
  assert.equal(h.armed(), true, "the wait itself is UI-independent");
  assert.equal(h.lastStatus(), undefined, "no footer is published without a TUI");
});

test("the installed Pi loader loads the file and persists the block through real appendEntry", async () => {
  const { SessionManager, createEventBus, createExtensionRuntime } = await import(pathToFileURL(join(sdk, "dist/index.js")).href);
  const { loadExtensionFromFactory } = await import(pathToFileURL(join(sdk, "dist/core/extensions/loader.js")).href);
  const dir = mkdtempSync(join(tmpdir(), "quota-resume-sdk-"));
  try {
    const manager = SessionManager.create("/tmp", dir);
    const runtime = createExtensionRuntime();
    runtime.appendEntry = (name, data) => manager.appendCustomEntry(name, data);
    const extension = await loadExtensionFromFactory(
      (api) => mod.registerQuotaResume(api, {
        now: () => T0,
        jitter: () => 1,
        appendAudit: () => {},
        // Real timers would hold the process open for the armed wait; the fake clock owns time here.
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
      }),
      "/tmp",
      createEventBus(),
      runtime,
    );
    for (const handler of extension.handlers.get("message_end") ?? []) {
      await handler({ type: "message_end", message: assistantError(metaBody(RESET_SECONDS)) }, { mode: "tui", sessionManager: manager, isIdle: () => true });
    }
    const entry = manager.getBranch().at(-1);
    assert.equal(entry.customType, mod.BLOCK_ENTRY_TYPE, "the block persists through the real appendEntry");
    assert.equal(entry.data.branch, "reset");
    assert.equal(globalThis[mod.QUOTA_RESUME_ARMED_KEY](), true, "and the process-wide oracle arms");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- §13: the durable pending-message queue -----------------------------------------------------

test("the queue store is per workspace and tolerant of garbage", async () => {
  assert.equal(mod.workspaceSlugForCwd("/work/alpha"), mod.workspaceSlugForCwd("/work/alpha"), "stable");
  assert.notEqual(mod.workspaceSlugForCwd("/work/alpha"), mod.workspaceSlugForCwd("/work/beta"), "per workspace");
  assert.notEqual(mod.workspaceSlugForCwd("/work/alpha"), mod.workspaceSlugForCwd("/other/alpha"), "same leaf, different tree");
  assert.match(
    mod.quotaPendingPath("/home/owner/.pi/agent", "/work/alpha"),
    /work-control\/.+\/quota-pending\.json$/,
    "beside the kept per-workspace family",
  );
  assert.deepEqual(await mod.loadQuotaPending("/nonexistent/quota-pending.json"), [], "a missing file is an empty queue");
});

test("the queue store is asynchronous: load/save return promises, settled before the turn reads them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-resume-async-"));
  try {
    const path = join(dir, "quota-pending.json");
    const saving = mod.saveQuotaPending(path, [{ id: "a", text: "x", queuedAt: 1 }]);
    assert.ok(saving instanceof Promise, "the write leaves the UI thread immediately");
    await saving;
    const loading = mod.loadQuotaPending(path);
    assert.ok(loading instanceof Promise, "the read leaves the UI thread immediately");
    assert.deepEqual(await loading, [{ id: "a", text: "x", queuedAt: 1 }], "and still round-trips atomically");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queued messages persist across a simulated session close and deliver at the next start", async () => {
  const store = [];
  const first = harness({ store, cwd: "/work/alpha" });
  await first.emit("session_start");
  first.at(T0);
  await first.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.equal(first.armed(), true);
  await first.commands.get("quota").handler("queue first word", first.ctx);
  await first.commands.get("quota").handler("queue second word", first.ctx);
  assert.equal(store.length, 2, "the queue sits in the workspace store");
  assert.equal(first.userMessages.length, 0, "nothing delivers while blocked");
  // The session closes: a fresh harness, the same workspace store, an empty branch (no block).
  const second = harness({ store, cwd: "/work/alpha" });
  second.at(T0 + 60_000);
  second.setBranch([]);
  await second.emit("session_start");
  assert.deepEqual(
    second.userMessages.map((message) => message.content),
    ["first word", "second word"],
    "the next session in the workspace delivers them, in order",
  );
  assert.equal(store.length, 0, "claimed on delivery");
  // A third session finds nothing left: exactly once.
  const third = harness({ store, cwd: "/work/alpha" });
  third.setBranch([]);
  third.emit("session_start");
  assert.equal(third.userMessages.length, 0, "never re-delivered");
});

test("a temporal reset wake delivers the queue in order, exactly once across a replayed entry", async () => {
  const store = [];
  const h = harness({ store });
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  await h.commands.get("quota").handler("queue one", h.ctx);
  await h.commands.get("quota").handler("queue two", h.ctx);
  await h.fire();
  const contents = h.userMessages.map((message) => message.content);
  assert.match(contents[0], /quota window has reset/, "the resume goes first");
  assert.deepEqual(contents.slice(1), ["one", "two"], "then the queue, in order");
  assert.equal(store.length, 0, "claimed on delivery");
  // A restart replays the persisted check-in entry: the resume replays, the queue does not.
  const reopened = harness({ store });
  reopened.at(T0 + 700_000);
  reopened.setBranch([{ type: "custom", customType: mod.BLOCK_ENTRY_TYPE, data: { ...h.records.at(-1).data } }]);
  reopened.emit("session_start");
  assert.equal(reopened.userMessages.filter((message) => message.content === "one").length, 0);
  assert.equal(reopened.userMessages.filter((message) => message.content === "two").length, 0);
  assert.equal(store.length, 0);
});

test("claim-first: a send that throws is claimed already, never duplicated", async () => {
  const store = [];
  const delivered = [];
  const h = harness({
    store,
    sendUserMessage: (content) => {
      if (content === "two") throw new Error("doomed send");
      delivered.push(content);
    },
  });
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  await h.commands.get("quota").handler("queue one", h.ctx);
  await h.commands.get("quota").handler("queue two", h.ctx);
  await h.fire();
  assert.equal(delivered[0], mod.QUOTA_RESUME_MESSAGE, "the resume goes first");
  assert.deepEqual(delivered.slice(1), ["one"], "the failed word never reaches the turn");
  assert.equal(store.length, 0, "both were claimed before their sends — no duplicate is possible");
  const reopened = harness({ store });
  reopened.setBranch([]);
  reopened.emit("session_start");
  assert.equal(reopened.userMessages.length, 0, "the failed word is lost, not duplicated");
});

test("concurrent enqueue and flush lose no queued message (queue mutex)", async () => {
  // The lost-update race: with a slow store, an expiry flush's claim (read … save) straddles a
  // `/quota queue`'s read … save, so the claim's save lands last and wipes the queued word. The
  // queue mutex serializes the two mutations instead: the enqueue appends behind the flush.
  // NOTE: no session_start here on purpose — restore would flush the seed before the race
  // begins, leaving nothing for the expiry flush to straddle. The block is armed by message_end
  // alone and the seed is placed directly into the store.
  const store = [];
  const h = harness({ store, storeDelayMs: 1 });
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  assert.equal(h.armed(), true);
  store.push({ id: "seed", text: "seed word", queuedAt: T0 });
  const flushing = h.fire();
  const queueing = h.commands.get("quota").handler("queue raced word", h.ctx);
  await Promise.all([flushing, queueing]);
  const delivered = h.userMessages.map((message) => message.content);
  assert.ok(delivered.includes("seed word"), "the flush still delivers the seed");
  assert.equal(delivered.filter((content) => content === "seed word").length, 1, "exactly once");
  const racedDelivered = delivered.includes("raced word");
  const racedQueued = store.some((message) => message.text === "raced word");
  assert.ok(racedDelivered || racedQueued, "the raced word is delivered or still queued — never dropped");
  assert.ok(!(racedDelivered && racedQueued), "and never in both places");
});

test("an action probe fires without the queue; the first success delivers it", async () => {
  const store = [];
  const h = harness({ store });
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: openrouterError() });
  assert.equal(h.records.at(-1).data.blockClass, "action");
  await h.commands.get("quota").handler("queue top me up please", h.ctx);
  h.at(T0 + mod.QUOTA_PROBE_INTERVAL_MS);
  await h.fire();
  assert.equal(h.userMessages.length, 1, "the probe goes alone");
  assert.match(h.userMessages[0].content, /probe for whether it will answer/);
  assert.equal(store.length, 1, "no timer auto-delivers the queue — the owner tops up manually");
  // The probe succeeds: the next successful turn clears the block and delivers the queue.
  await h.emit("message_end", { message: { role: "assistant", provider: "openrouter", model: "x", stopReason: "stop" } });
  assert.deepEqual(
    h.userMessages.slice(1).map((message) => message.content),
    ["top me up please"],
  );
  assert.equal(store.length, 0);
  assert.equal(h.armed(), false);
});

test("pending messages show count and oldest age beside the class wording", async () => {
  const action = harness();
  await action.emit("session_start");
  action.at(T0);
  await action.emit("message_end", { message: openrouterError() });
  await action.commands.get("quota").handler("queue hello", action.ctx);
  action.at(T0 + 5 * 60_000);
  await action.tick();
  assert.equal(
    action.lastStatus(),
    "quota: deepseek/deepseek-v4.1-flash:floor · needs attention (credits/rate) · 1 queued (oldest 5m0s)",
    "the attention state stays, the queue rides beside it",
  );

  const temporal = harness();
  await temporal.emit("session_start");
  temporal.at(T0);
  await temporal.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  await temporal.commands.get("quota").handler("queue a", temporal.ctx);
  await temporal.commands.get("quota").handler("queue b", temporal.ctx);
  assert.equal(
    temporal.lastStatus(),
    "quota: muse-wonder · resumes in 10m0s (19:21Z) · 2 queued (oldest 0s)",
    "the countdown stays, with count and oldest age",
  );
  const widget = mod.formatQuotaWidget(temporal.records.at(-1).data, T0, 200, { count: 2, oldestAt: T0 });
  assert.match(widget, /2 queued \(oldest 0s\)/, "the widget carries the same suffix");
});

test("a still-armed block at restart keeps the queue waiting with its indicator", async () => {
  const store = [{ id: "a", text: "wait for it", queuedAt: T0 }];
  const h = harness({ store });
  h.at(T0);
  h.setBranch([{ type: "custom", customType: mod.BLOCK_ENTRY_TYPE, data: blockState({ state: "blocked", armedUntil: T0 + 600_000, at: T0 - 1_000, resetAt: T0 + 570_000 }) }]);
  await h.emit("session_start");
  assert.equal(h.armed(), true, "the wait re-arms from the absolute instant");
  assert.equal(h.userMessages.length, 0, "still blocked: nothing delivers");
  assert.equal(store.length, 1, "the queue waits out the block");
  assert.match(h.lastStatus(), /1 queued/, "and the indicator says so");
});

test("/quota list and /quota drop inspect and trim the queue", async () => {
  const h = harness();
  await h.emit("session_start");
  h.at(T0);
  await h.emit("message_end", { message: assistantError(metaBody(RESET_SECONDS)) });
  await h.commands.get("quota").handler("queue first", h.ctx);
  await h.commands.get("quota").handler("queue second", h.ctx);
  await h.commands.get("quota").handler("list", h.ctx);
  assert.match(h.notices.at(-1)[0], /first/, "the list names what waits");
  assert.match(h.notices.at(-1)[0], /second/);
  await h.commands.get("quota").handler("drop 1", h.ctx);
  assert.equal(h.queue.length, 1, "one dropped");
  assert.equal(h.queue[0].text, "second");
  await h.commands.get("quota").handler("drop all", h.ctx);
  assert.equal(h.queue.length, 0, "all dropped");
  await h.commands.get("quota").handler("queue", h.ctx);
  assert.match(h.notices.at(-1)[0], /Usage: \/quota queue/, "an empty queue is a usage notice, not a crash");
});

const wireBridge502 = () => ({
  role: "assistant",
  provider: "github-copilot",
  model: "gemini-4-neon",
  stopReason: "error",
  errorMessage:
    'Retry failed after 3 attempts: 502: {"code":null,"message":"wire-bridge: the upstream https://api.business.githubcopilot.com could not be reached: Post \\"https://api.business.githubcopilot.com/chat/completions\\": dial tcp: lookup api.business.githubcopilot.com on [fdad:677e:a020::1]:53: server misbehaving","type":"api_error"}',
});

test("wire-bridge 502 / DNS failure arms bounded network auto-resume, backs off, and clears on success", async () => {
  const signal = mod.parseQuotaSignal(wireBridge502());
  assert.equal(signal.quotaShaped, false, "not a quota window");
  assert.equal(signal.networkShaped, true, "recognized as transient upstream/DNS outage");

  const h = harness({ model: { provider: "github-copilot" } });
  await h.emit("session_start");
  h.at(T0);

  // Multiple 502s from the same failed turn stay single-flight (attempt 0, 20s wait).
  await h.emit("message_end", { message: wireBridge502() });
  await h.emit("agent_end", { messages: [wireBridge502()] });
  assert.equal(h.armed(), true, "auto-resume timer is armed");
  assert.equal(h.records.length, 1, "single-flight: duplicate error does not double-arm");
  assert.equal(h.records[0].data.blockClass, "network");
  assert.equal(h.records[0].data.waitMs, mod.NETWORK_RETRY_BASE_MS);
  assert.match(h.lastStatus(), /^network: gemini-4-neon · retrying in 20s \(1\/6\)$/);

  // Timer fires -> delivers NETWORK_RESUME_MESSAGE.
  await h.fire();
  assert.equal(h.userMessages.at(-1).content, mod.NETWORK_RESUME_MESSAGE);
  assert.match(h.lastStatus(), /^network: gemini-4-neon · retrying… \(1\/6\)$/);

  // If the retry fails again, backoff doubles to 40s (attempt 1 -> 2/6).
  h.at(T0 + mod.NETWORK_RETRY_BASE_MS + 1_000);
  await h.emit("message_end", { message: wireBridge502() });
  assert.equal(h.records.at(-1).data.attempt, 1);
  assert.equal(h.records.at(-1).data.waitMs, mod.NETWORK_RETRY_BASE_MS * 2);
  assert.match(h.lastStatus(), /^network: gemini-4-neon · retrying in 40s \(2\/6\)$/);

  // A subsequent successful assistant turn immediately clears the block.
  await h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  assert.equal(h.armed(), false, "cleared on success");
  assert.equal(h.lastStatus(), undefined);
});

test("network auto-resume stops cleanly and notifies user after NETWORK_MAX_ATTEMPTS", async () => {
  const h = harness({ model: { provider: "github-copilot" } });
  await h.emit("session_start");
  let now = T0;
  h.at(now);
  await h.emit("message_end", { message: wireBridge502() });
  for (let i = 0; i < mod.NETWORK_MAX_ATTEMPTS; i++) {
    assert.equal(h.armed(), true, `attempt ${i} should be armed`);
    now += h.records.at(-1).data.waitMs + 100;
    h.at(now);
    await h.fire();
    await h.emit("message_end", { message: wireBridge502() });
  }
  assert.equal(h.armed(), false, "stops retrying after NETWORK_MAX_ATTEMPTS");
  assert.match(h.notices.at(-1)[0], /still unreachable after 6 auto-retries/);
});

test("semantic quota strip removes hardcoded 120-col truncation and degrades cleanly across narrow (36-44 cols) and wide (120 cols)", async () => {
  assert.doesNotMatch(source, /QUOTA_WIDTH\s*=\s*120/);

  const now = 2_000_000 - (41 * 60 + 12) * 1_000; // 41m12s remaining, resets at 00:33Z
  const temporal = blockState({ resetAt: 2_000_000, armedUntil: 2_000_000, waitMs: 60 * 60_000 });
  const pending = { count: 2, oldestAt: now - 5 * 60_000 };
  const node = mod.buildQuotaNode(temporal, now, pending);
  assert.equal(node.kind, "metricsBar");

  // Wide (120 cols): progress bar + provider + countdown + clock + queued summary all fit cleanly
  const wide = renderSemanticNode(node, 120, plainTheme).lines[0];
  assert.ok(wide.length <= 120);
  assert.match(wide, /^[▰▱]{24}\s+quota: muse-wonder\s+resumes in 41m12s\s+\(00:33Z\)\s+2 queued \(oldest 5m0s\)$/);

  // Narrow panes (36-44 cols): bar, queue, clock, and provider drop by priority before slicing countdown digits
  for (let width = 36; width <= 44; width++) {
    const row = renderSemanticNode(node, width, plainTheme).lines[0];
    assert.ok(row.length <= width, `width ${width}: "${row}"`);
    assert.match(row, /resumes in 41m12s/, `width ${width} must preserve full countdown`);
    assert.doesNotMatch(row, /[▰▱]/, `width ${width} must drop bar rather than slicing text`);
    assert.doesNotMatch(row, /41m1$|41m$|\(00:3|\(oldest 5m$/, `width ${width} must not slice numbers mid-token`);
  }

  // formatQuotaWidget also scales bar at wide/medium widths and never overflows or slices numbers at 36-44 cols
  const wideWidget = mod.formatQuotaWidget(temporal, now, 120);
  assert.match(wideWidget, /^[▰▱]{24} quota: muse-wonder · resumes in 41m12s \(00:33Z\)$/);
  const mediumWidget = mod.formatQuotaWidget(temporal, now, 60);
  assert.ok(mediumWidget.length <= 60);
  assert.match(mediumWidget, /^[▰▱]{11} quota: muse-wonder · resumes in 41m12s \(00:33Z\)$/);
  for (let width = 36; width <= 44; width++) {
    const narrowWidget = mod.formatQuotaWidget(temporal, now, width, pending);
    assert.ok(narrowWidget.length <= width, `formatQuotaWidget width ${width}: "${narrowWidget}"`);
    assert.match(narrowWidget, /resumes in 41m12s/);
    assert.doesNotMatch(narrowWidget, /[▰▱]|41m1$|41m$/);
  }

  // Action-required block with long OpenRouter model name keeps attention wording intact at 36-44 cols
  const actionBlock = blockState({
    blockClass: "action",
    branch: "action",
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash:floor",
    resetAt: undefined,
  });
  const actionNode = mod.buildQuotaNode(actionBlock, now);
  assert.doesNotMatch(renderSemanticNode(actionNode, 120, plainTheme).lines[0], /[▰▱]/);
  for (let width = 36; width <= 44; width++) {
    const row = renderSemanticNode(actionNode, width, plainTheme).lines[0];
    assert.ok(row.length <= width);
    assert.equal(row, "needs attention (credits/rate)");
  }

  // Network block preserves retry countdown without mid-number truncation at 36-44 cols and shows bar at 120 cols
  const netBlock = blockState({
    blockClass: "network",
    branch: "network",
    provider: "github-copilot",
    model: "gemini-4-neon",
    waitMs: 20_000,
    armedUntil: now + 20_000,
    attempt: 0,
  });
  const netNode = mod.buildQuotaNode(netBlock, now);
  assert.match(renderSemanticNode(netNode, 120, plainTheme).lines[0], /^[▰▱]{24}\s+network: gemini-4-neon\s+retrying in 20s\s+\(1\/6\)$/);
  for (let width = 36; width <= 44; width++) {
    const row = renderSemanticNode(netNode, width, plainTheme).lines[0];
    assert.ok(row.length <= width);
    assert.match(row, /retrying in 20s/);
    assert.doesNotMatch(row, /retrying in 2$|\(1\/$/);
  }
});

test("agent_end deduplicates the same failed message object after NETWORK_MAX_ATTEMPTS clear", async () => {
  const h = harness({ model: { provider: "github-copilot" } });
  await h.emit("session_start");
  let now = T0;
  h.at(now);
  await h.emit("message_end", { message: wireBridge502() });
  for (let i = 0; i < mod.NETWORK_MAX_ATTEMPTS - 1; i++) {
    now += h.records.at(-1).data.waitMs + 100;
    h.at(now);
    await h.fire();
    const msg = wireBridge502();
    await h.emit("message_end", { message: msg });
    await h.emit("agent_end", { messages: [msg] });
  }
  now += h.records.at(-1).data.waitMs + 100;
  h.at(now);
  await h.fire();
  const finalMsg = wireBridge502();
  await h.emit("message_end", { message: finalMsg });
  assert.equal(h.armed(), false, "cleared after NETWORK_MAX_ATTEMPTS");
  await h.emit("agent_end", { messages: [finalMsg] });
  assert.equal(h.armed(), false, "agent_end must not re-arm the same failure object at attempt 0");
});

test("findIsoInstant requires reset/retry wording and OVERLOAD_WORDS gates non-reset signals", () => {
  const logTimestamp = mod.parseQuotaSignal(assistantError("2026-10-16T19:21:49Z Error: upstream failed"));
  assert.equal(logTimestamp.resetAtMs, undefined, "bare ISO log timestamp is not a reset time");
  assert.equal(logTimestamp.quotaShaped, false);

  const resetWithoutIsoAfter = mod.parseQuotaSignal(assistantError("2026-10-16T19:21:49Z Error: please reset connection"));
  assert.equal(resetWithoutIsoAfter.resetAtMs, undefined, "ISO before unrelated reset word is ignored");

  const overloaded503 = mod.parseQuotaSignal(assistantError("503 Service Unavailable: server overloaded, credit check skipped"));
  assert.equal(overloaded503.quotaShaped, false, "OVERLOAD_WORDS suppresses quotaShaped without resetAtMs");
  assert.equal(overloaded503.networkShaped, false, "OVERLOAD_WORDS suppresses networkShaped");
});

test("stale publish() after clear() does not repaint cleared UI, length clears block, and session_shutdown clears armed state", async () => {
  const h = harness({ storeDelayMs: 20 });
  await h.emit("session_start");
  h.at(T0);
  const resetAt = T0 + 120_000;
  await h.emit("message_end", { message: assistantError(`429 {"resets_at":${Math.floor(resetAt / 1_000)}}`) });
  assert.equal(h.armed(), true);

  // Trigger a slow tick publish, then clear before the disk read resolves.
  const tickPromise = [...h.intervals.values()][0]();
  await h.emit("message_end", { message: { role: "assistant", stopReason: "length" } });
  assert.equal(h.armed(), false, "stopReason=length clears the block");
  await tickPromise;
  assert.equal(h.lastStatus(), undefined, "stale tick publish must not repaint cleared UI");

  // Re-arm and verify session_shutdown clears block and global oracle.
  await h.emit("message_end", { message: assistantError(`429 {"resets_at":${Math.floor(resetAt / 1_000)}}`) });
  assert.equal(h.armed(), true);
  await h.emit("session_shutdown");
  assert.equal(Boolean(h.armed()), false, "session_shutdown disarms block and global oracle");
});
