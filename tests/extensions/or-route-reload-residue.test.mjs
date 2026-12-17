// or-route's retry timer is session-scoped, not process-scoped.
//
// The extension retries a generation lookup that never resolved on a 60-second `setTimeout`, so an
// idle session schedules no work. Pi's `/reload` replaces the extension instance and unsubscribes
// what it registered through `pi.on` and `pi.events.on`, but an armed `setTimeout` is neither: it
// keeps firing into the instance the reload threw away, which is the timer residue class named in
// docs/design/self-modification.md §2 and audited in docs/reference/reload-residue.md.
//
// So `session_shutdown` stops the pump, and a pump that was already in flight when the session
// ended must not arm a new one. Both halves are asserted here against the real wiring, with the
// global timer functions recorded rather than mocked, and no network: with no
// `OPENROUTER_API_KEY` the queue keeps its item and retries later instead of calling out.
//
// Run: node --test tests/extensions/or-route-reload-residue.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const RETRY_MS = 60_000;
const realSetTimeout = globalThis.setTimeout;

/** A turn pi's own message_end would deliver for an OpenRouter response. */
function openrouterMessage(responseId) {
  return {
    role: "assistant",
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    responseId,
    timestamp: Date.now(),
    usage: { input: 10, cacheRead: 0, output: 1 },
  };
}

/**
 * Let every detached promise the extension started (append, pump, schedule) settle. File I/O
 * completes on its own schedule rather than within a fixed number of turns, so this waits for the
 * condition instead of guessing: `setImmediate` is the only clock available here, because the test
 * has replaced `setTimeout` with a recorder.
 */
async function settle(times = 10) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * Arm the retry timer the way a real session does. `message_end` pumps BEFORE its own append and
 * enqueue land, so the first turn leaves its item queued and the next turn's pump is what finds it
 * pending and arms the 60-second retry. Two turns, then the timer exists.
 */
async function armRetry(h, idPrefix) {
  h.emit("message_end", { message: openrouterMessage(`${idPrefix}-0`) });
  await waitFor(() => h.cacheLines().length === 1, "the first turn's cache line");
  // The cache line lands inside the append, and the enqueue is a later step of that same promise
  // chain, so the turn's own pump can run before its item is queued. Keep turning the crank — each
  // later turn pumps whatever the previous ones left — until the retry is armed. This is what a
  // session with more than one turn does anyway.
  let turns = 1;
  const deadline = Date.now() + 5000;
  for (let tick = 0; Date.now() < deadline && h.liveRetryTimers().length === 0; tick++) {
    if (tick % 4 === 0 && turns <= 40) {
      h.emit("message_end", { message: openrouterMessage(`${idPrefix}-${turns++}`) });
    }
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  const [timer] = h.liveRetryTimers();
  assert.ok(timer !== undefined, "the unresolved lookups arm one retry timer");
  return timer;
}

/**
 * One extension instance driven through its own handlers. `setTimeout` and `clearTimeout` are
 * recorded so a test can ask what is armed and what was cleared; everything else is the real
 * module, the real queue and the real cache file under the scratch agent dir.
 */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "or-route-residue-"));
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
  const ctx = { mode: "tui", cwd: dir, ui: {}, sessionManager: {} };
  const emit = (name, event = {}) => {
    for (const handler of handlers.get(name) ?? []) handler(event, ctx);
  };

  const armed = new Map();
  let nextTimer = 0;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (callback, ms) => {
    const id = ++nextTimer;
    armed.set(id, { callback, ms, cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const timer = armed.get(id);
    if (timer !== undefined) timer.cleared = true;
  };

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.PI_CODING_AGENT_DIR = dir;
  // No credential is a retry, not a recorded failure — and it keeps the test off the network.
  delete process.env.OPENROUTER_API_KEY;

  return {
    dir,
    handlers,
    emit,
    armed,
    liveRetryTimers: () => [...armed.values()].filter((timer) => timer.ms === RETRY_MS && !timer.cleared),
    cacheLines: () => {
      const path = join(dir, "or-route-cache.jsonl");
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0);
    },
    /** Fire an armed timer's callback as an in-flight schedule would, cleared or not. */
    fire: (timer) => timer.callback(),
    start() {
      mod.default(pi);
      return this;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("the extension registers a session_shutdown handler, so a reload has somewhere to stop", () => {
  const h = harness().start();
  try {
    assert.equal(h.handlers.get("session_shutdown")?.length, 1);
  } finally {
    h.restore();
  }
});

test("a backed-off lookup arms one retry timer, and session_shutdown clears it", async () => {
  const h = harness().start();
  try {
    await armRetry(h, "gen-residue-1");
    assert.equal(h.liveRetryTimers().length, 1, "one retry is armed for the unresolved lookups");

    h.emit("session_shutdown");
    assert.equal(h.liveRetryTimers().length, 0, "the reload's shutdown clears the retry timer");
  } finally {
    h.restore();
  }
});

test("a pump that lands after shutdown arms no new timer", async () => {
  const h = harness().start();
  try {
    const timer = await armRetry(h, "gen-residue-2");

    h.emit("session_shutdown");
    // Clearing is only half of it: a callback armed before the shutdown can still run in a process
    // that has already delivered one, and a turn's own pump can land after it. Both reach the pump
    // with the session gone, so the guard has to live there and not only in the clear. Firing the
    // stale callback directly is how this reaches that path without waiting 60 seconds.
    const before = h.armed.size;
    h.fire(timer);
    h.emit("message_end", { message: openrouterMessage("gen-residue-2c") });
    await settle();
    assert.equal(h.armed.size, before, "no timer is armed after the session ended");
    assert.equal(h.liveRetryTimers().length, 0);
  } finally {
    h.restore();
  }
});

test("a session that starts again on the same instance re-opens the pump", async () => {
  const h = harness().start();
  try {
    await armRetry(h, "gen-residue-3");
    h.emit("session_shutdown");
    assert.equal(h.liveRetryTimers().length, 0);

    h.emit("session_start");
    await waitFor(() => h.liveRetryTimers().length === 1, "the next session's retry timer");
    assert.equal(h.liveRetryTimers().length, 1, "the next session retries what the last one left");
  } finally {
    h.restore();
  }
});
