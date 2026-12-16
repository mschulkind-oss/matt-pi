// A failed model call is a row in or-route's cache, not an absence.
//
// pi emits a failed call as an assistant message with `stopReason: "error"`, whose `errorMessage` is
// composed by pi-ai's `formatProviderError`: the HTTP status first, then the response body as JSON
// (`429: {"error":{"message":"Provider returned error","code":429}}`), or the bare
// `429 status code (no body)` when the SDK already folded the body into the message, or neither for a
// transport failure. `message_end` is therefore where a failure is intercepted — the extension never
// makes the model call itself, so there is no request of its own to stub. What the fixture asserts
// instead is that no network is reached at all: `fetch` is replaced with a thrower.
//
// The row keeps the facts worth keeping — which route and tag, which status and error code, how long
// it took, and which attempt of the chain it was — and carries NO token or cost key, because a zero
// there reads downstream as a measured empty turn. The turn that follows inside the retry window
// points back at the failure with `retryOf` and `attempt`, so the retry is a link in the file rather
// than an inference from adjacent timestamps.
//
// Run: node --test tests/extensions/or-route-errors.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const extensionPath = join(root, "extensions/or-route.ts");

function resolvePiSdk() {
  const candidates = [
    process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT,
    process.env.PI_CODING_AGENT_PACKAGE_ROOT,
    join(homedir(), ".local/share/pi-fork/node_modules/@earendil-works/pi-coding-agent"),
  ].filter((candidate) => typeof candidate === "string" && candidate.length > 0);
  const withDist = candidates.find((candidate) => existsSync(join(candidate, "dist/index.js")));
  if (withDist) return pathToFileURL(join(withDist, "dist/index.js")).href;
  return pathToFileURL(join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@earendil-works/pi-coding-agent/dist/index.js")).href;
}

const stripped = stripTypeScriptTypes(readFileSync(extensionPath, "utf8"), { mode: "strip" })
  .replaceAll('"@earendil-works/pi-coding-agent"', JSON.stringify(resolvePiSdk()));
const mod = await import(`data:text/javascript;base64,${Buffer.from(stripped).toString("base64")}`);

const MODEL = "deepseek/deepseek-v4.1-flash-1017:floor";
/**
 * A route row and its wire id, and the base id OpenRouter answers with. All seven route rows in
 * `personal.toml` declare `wire_id = "…:floor"`, so `PIN` and `MODEL` differ only on the pi side
 * and the response's own model is the base id — the three strings a tier comparison needs.
 */
const PIN = "deepseek/deepseek-v4.1-flash-1017:particle-flex";
const SERVED = "deepseek/deepseek-v4.1-flash-1017";
/** The context pi hands a handler: the session's SELECTED model, which is the row, not the wire id. */
function selectedRow(id = PIN) {
  return { mode: "tui", model: { provider: "openrouter", id, wireId: MODEL } };
}

/**
 * A 429 as pi composes it: `formatProviderError(normalizeProviderError(error))` over an SDK error
 * carrying OpenRouter's body. Measured in this jail by running that pair on
 * `Object.assign(new Error("429 status code (no body)"), {status: 429, error: {...}})`.
 */
const BODY_429 = '429: {"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"deepseek/deepseek-v4.1-flash-1017"}}}';
/**
 * The 429 measured on 2026-11-13: a briefly hot shared pool, which states how long to wait and
 * which pool refused. Neither fact is recoverable from the status alone.
 */
const BODY_429_POOL =
  '429: {"error":{"message":"Provider returned error","code":429,"metadata":{"retry_after_seconds":2,"limit_source":"upstream_provider_shared_pool","provider_name":"Particle AI"}}}';
/** A 429 whose body the SDK already folded into the message, so only the status survives. */
const BARE_429 = "429 status code (no body)";
/** A transport failure: no status and no body, which must not become an invented status. */
const TRANSPORT = "Connection error.: fetch failed (ECONNREFUSED)";

/** The assistant message pi emits for a failed call: an error stop reason and no usage at all. */
function failedMessage({ errorMessage = BODY_429, timestamp, model = MODEL, durationMs = 1912 } = {}) {
  return {
    role: "assistant",
    provider: "openrouter",
    model,
    timestamp,
    stopReason: "error",
    errorMessage,
    durationMs,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  };
}

/** The assistant message pi emits for a served call. `model` is the wire id, `responseModel` the served one. */
function servedMessage({ responseId, timestamp, model = MODEL, responseModel = SERVED } = {}) {
  return {
    role: "assistant",
    provider: "openrouter",
    model,
    responseModel,
    responseId,
    timestamp,
    stopReason: "stop",
    usage: { input: 120, cacheRead: 24_000, output: 90, cost: { total: 0.00031 } },
  };
}

/** One extension instance driven through its own `message_end` handler. */
function harness() {
  const parent = process.env.YOLO_DURABLE_DIR
    ? join(process.env.YOLO_DURABLE_DIR, "tests", "or-route-errors")
    : tmpdir();
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "or-route-errors-"));
  writeFileSync(join(dir, "settings.json"), '{"orRoute":{"enabled":true}}');
  const handlers = new Map();
  const pi = {
    on: (name, fn) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {};
    },
    registerCommand: () => {},
  };
  const ctx = { mode: "tui", cwd: dir, ui: {}, sessionManager: {}, model: { provider: "openrouter", id: MODEL, wireId: MODEL } };
  const emit = (name, event = {}, eventCtx = ctx) => {
    for (const handler of handlers.get(name) ?? []) handler(event, eventCtx);
  };
  /** The request pi is about to send for the selected row: `payload.model` is the row's wire id. */
  const request = (id = PIN) => emit("before_provider_request", { type: "before_provider_request", payload: { model: MODEL } }, selectedRow(id));

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousKey = process.env.OPENROUTER_API_KEY;
  const realFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  // No credential: nothing here may reach the network, and a queue that keeps an
  // unanswerable id is a queue that never asks.
  delete process.env.OPENROUTER_API_KEY;
  globalThis.fetch = async (url) => {
    throw new Error(`no network in this test: ${String(url)}`);
  };

  return {
    dir,
    emit,
    request,
    cacheText: () => {
      const path = join(dir, "or-route-cache.jsonl");
      return existsSync(path) ? readFileSync(path, "utf8") : "";
    },
    start() {
      mod.clearStreamCaptures();
      mod.clearCacheMemo();
      mod.default(pi);
      return this;
    },
    restore() {
      globalThis.fetch = realFetch;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousKey !== undefined) process.env.OPENROUTER_API_KEY = previousKey;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Wait until the cache holds `count` rows, and return them: the append is detached. */
async function waitForRows(h, count) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const text = h.cacheText();
    const rows = text.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
    if (rows.length >= count) return rows;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${count} cache row(s)`);
}

test("a 429 writes a failure row with its status, code and tag, and no token or cost keys", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ timestamp: 1_800_000_000_000 }) });
    const [row] = await waitForRows(h, 1);

    assert.deepEqual(
      Object.keys(row),
      ["ts", "id", "model", "tag", "provider", "status", "errorCode", "durationMs", "attempt", "retryOf"],
      "the failure row's exact shape, with no token or cost key in it, and no wait the body never stated",
    );
    assert.equal("retryAfterSeconds" in row, false, "this body stated no wait, so none is invented");
    assert.equal("limitSource" in row, false, "and named no pool");
    assert.equal(row.status, 429, "the HTTP status pi composed into the error message");
    assert.equal(row.errorCode, "429", "OpenRouter's own error code, from the body");
    assert.equal(row.tag, "floor", "the routing tier, without re-parsing the model string");
    assert.equal(row.durationMs, 1912, "request start to failure");
    assert.equal(row.provider, null, "no upstream served it, and none is guessed");
    assert.equal(row.attempt, 1, "the head of the chain");
    assert.equal(row.retryOf, null, "nothing came before it");
    assert.equal(row.responseId, undefined, "a failed turn has no generation id");
    for (const key of ["input", "cacheRead", "cacheWrite", "output", "cost"]) {
      assert.equal(key in row, false, `${key} is absent rather than a zero that reads as measured`);
    }
  } finally {
    h.restore();
  }
});

test("the next successful turn points at the failure it retried, at attempt 2", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ timestamp: 1_800_000_000_000 }) });
    const [failure] = await waitForRows(h, 1);
    h.emit("message_end", { message: servedMessage({ responseId: "gen-retry-1", timestamp: 1_800_000_002_000 }) });
    const [, success] = await waitForRows(h, 2);

    assert.equal(success.responseId, "gen-retry-1");
    assert.equal(success.retryOf, failure.id, "the retry names the failure's own id");
    assert.equal(success.attempt, 2, "the failure's attempt plus one");
    assert.equal(success.tag, "floor", "a served turn carries its tag too");
    assert.equal(success.status, undefined, "a served turn has no status");
  } finally {
    h.restore();
  }
});

test("three consecutive 429s are three rows at attempt 1, 2 and 3", async () => {
  const h = harness().start();
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      h.emit("message_end", { message: failedMessage({ timestamp: 1_800_000_000_000 + attempt * 1_000 }) });
    }
    const rows = await waitForRows(h, 3);

    assert.deepEqual(rows.map((row) => row.attempt), [1, 2, 3], "each failure continues the chain");
    assert.deepEqual(rows.map((row) => row.retryOf), [null, rows[0].id, rows[1].id], "and points at the one before it");
    assert.equal(new Set(rows.map((row) => row.id)).size, 3, "every failure has its own id");
    assert.deepEqual(rows.map((row) => row.status), [429, 429, 429]);
  } finally {
    h.restore();
  }
});

test("a transport failure is status 0 with no error code, never an invented one", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ errorMessage: TRANSPORT, timestamp: 1_800_000_000_000 }) });
    const [row] = await waitForRows(h, 1);

    assert.equal(row.status, 0, "no HTTP response arrived");
    assert.equal("errorCode" in row, false, "and there is no provider code to report");
    assert.equal(row.tag, "floor", "the route is still known");
  } finally {
    h.restore();
  }
});

test("a 429 whose body states a wait records retryAfterSeconds and limitSource", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ errorMessage: BODY_429_POOL, timestamp: 1_800_000_000_000 }) });
    const [row] = await waitForRows(h, 1);

    assert.deepEqual(
      Object.keys(row),
      ["ts", "id", "model", "tag", "provider", "status", "errorCode", "retryAfterSeconds", "limitSource", "durationMs", "attempt", "retryOf"],
      "the wait facts sit beside the code, and no token or cost key appears",
    );
    assert.equal(row.status, 429);
    assert.equal(row.retryAfterSeconds, 2, "how long the provider said to wait, in seconds");
    assert.equal(row.limitSource, "upstream_provider_shared_pool", "which pool refused the request");
    assert.equal(row.provider, null, "naming the pool in the body does not name the upstream that served");

    const [reparsed] = mod.readCacheText(h.cacheText());
    assert.equal(reparsed.retryAfterSeconds, 2, "the wait survives a re-read of the cache");
    assert.equal(reparsed.limitSource, "upstream_provider_shared_pool", "so does the pool");
  } finally {
    h.restore();
  }
});

test("a retry_after_seconds stated at the body's top level is read too, and a junk one is not", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", {
      message: failedMessage({ errorMessage: '429 {"error":{"code":429},"retry_after_seconds":120}', timestamp: 1_800_000_000_000 }),
    });
    h.emit("message_end", {
      message: failedMessage({
        errorMessage: '429 {"error":{"code":429,"metadata":{"retry_after_seconds":"soon"}}}',
        timestamp: 1_800_000_001_000,
      }),
    });
    const rows = await waitForRows(h, 2);

    assert.equal(rows[0].retryAfterSeconds, 120, "the wait is found wherever the body nests it");
    assert.equal("retryAfterSeconds" in rows[1], false, "a value that is not a number of seconds is absent, not 0");
  } finally {
    h.restore();
  }
});

test("a 429 with no body still records its status, and no error code", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ errorMessage: BARE_429, timestamp: 1_800_000_000_000 }) });
    const [row] = await waitForRows(h, 1);

    assert.equal(row.status, 429);
    assert.equal("errorCode" in row, false, "the message carried no body to read a code from");
  } finally {
    h.restore();
  }
});

test("a retried turn records the pin it asked for, not the wire id it sent", async () => {
  const h = harness().start();
  try {
    // The 429 of a `:particle-flex` attempt, then the retry of the same row.
    h.request(PIN);
    h.emit("message_end", { message: failedMessage({ errorMessage: BODY_429_POOL, timestamp: 1_800_000_000_000 }) });
    const [failure] = await waitForRows(h, 1);
    h.request(PIN);
    h.emit("message_end", { message: servedMessage({ responseId: "gen-pin-1", timestamp: 1_800_000_002_000 }) });
    const [, success] = await waitForRows(h, 2);

    assert.deepEqual(
      Object.keys(failure),
      ["ts", "id", "model", "requestedModel", "tag", "provider", "status", "errorCode", "retryAfterSeconds", "limitSource", "durationMs", "attempt", "retryOf"],
      "a failure from a pin names the pin as well as the wire id, and still no token or cost key",
    );
    assert.equal(failure.requestedModel, PIN, "what was asked for: the selected row");
    assert.equal(failure.model, MODEL, "what the transport sent: the row's wire id");
    assert.equal(failure.tag, "particle-flex", "the tier that was asked for, not the one on the wire");

    assert.equal(success.requestedModel, PIN, "the retry names the pin too");
    assert.equal(success.model, MODEL, "while `model` stays the id the transport carried");
    assert.notEqual(success.requestedModel, success.model, "the pin and the wire id are different facts");
    assert.notEqual(
      success.requestedModel,
      SERVED,
      "and neither is the base id OpenRouter answered with: that is the id that came back",
    );
    assert.equal(success.tag, "particle-flex", "so a tier comparison sees the pin, not `floor`");
    assert.equal(success.retryOf, failure.id, "the retry names the failure it continued");
    assert.equal(success.attempt, 2, "the failure's attempt plus one");
    assert.equal("servedModel" in success, false, "the id that came back is not a key of the row");
  } finally {
    h.restore();
  }
});

test("a turn whose request was never seen has no requestedModel, and its tag falls back to the wire id", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: servedMessage({ responseId: "gen-unseen", timestamp: 1_800_000_000_000 }) });
    const [row] = await waitForRows(h, 1);

    assert.equal("requestedModel" in row, false, "absent rather than the wire id copied in as a guess");
    assert.equal(row.model, MODEL);
    assert.equal(row.tag, "floor", "the only tier the row can honestly name");
  } finally {
    h.restore();
  }
});

test("one request is consumed by one turn, so the next turn inherits no pin", async () => {
  const h = harness().start();
  try {
    h.request(PIN);
    h.emit("message_end", { message: servedMessage({ responseId: "gen-1", timestamp: 1_800_000_000_000 }) });
    const [first] = await waitForRows(h, 1);
    h.emit("message_end", { message: servedMessage({ responseId: "gen-2", timestamp: 1_800_000_001_000 }) });
    const [, second] = await waitForRows(h, 2);

    assert.equal(first.requestedModel, PIN, "the request and the turn that ended it are paired");
    assert.equal("requestedModel" in second, false, "the slot was consumed, not carried forward");
  } finally {
    h.restore();
  }
});

test("a success past the retry window is a fresh turn, not a retry", async () => {
  const h = harness().start();
  try {
    const failedAt = 1_800_000_000_000;
    h.emit("message_end", { message: failedMessage({ timestamp: failedAt }) });
    await waitForRows(h, 1);
    h.emit("message_end", {
      message: servedMessage({ responseId: "gen-later", timestamp: failedAt + mod.RETRY_WINDOW_MS + 1 }),
    });
    const [, success] = await waitForRows(h, 2);

    assert.equal(success.retryOf, undefined, "too late to be the same chain");
    assert.equal(success.attempt, 1, "so it starts at the first attempt");
  } finally {
    h.restore();
  }
});

test("the report counts failed turns apart from the turns that were served", async () => {
  const h = harness().start();
  try {
    h.emit("message_end", { message: failedMessage({ timestamp: 1_800_000_000_000 }) });
    h.emit("message_end", { message: servedMessage({ responseId: "gen-served", timestamp: 1_800_000_001_000 }) });
    const rows = await waitForRows(h, 2);

    const records = mod.readCacheText(h.cacheText());
    assert.equal(records.length, rows.length, "every row parses back");
    const now = 1_800_000_002_000;
    const summary = mod.summarize(mod.windowTurns(records, now, 6), 0.1);
    assert.equal(summary.turns.length, 1, "the failure is not counted as a served turn");
    assert.equal(summary.failedCount, 1, "it is counted as a failure");
    assert.equal(summary.unknownCount, 1, "the served turn's upstream is still a pending lookup, the failure is not");

    const report = mod.formatReport(summary, 6, 0.1).join("\n");
    assert.match(report, /1 turn · 0 with upstream · 1 unknown · 1 failed/);
    assert.equal(report.includes("fail:"), false, "a failure is never listed as an upstream still being looked up");
  } finally {
    h.restore();
  }
});
