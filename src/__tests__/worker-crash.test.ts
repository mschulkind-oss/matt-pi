/**
 * A worker that dies during the initial sync: the user gets one notification,
 * and the tools say the index is unavailable and how to restart it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { _setIndexWorkerEnabled } from "../index";
import { createFakeHost, untilLoaded } from "./helpers/fake-pi";

/**
 * This process's own tree, under the OS temp dir: a fixed path inside the
 * checkout lets two runs at once delete each other's tree under it, and an
 * interrupted run leaves the checkout dirty, which `bin/pi-forks export`
 * refuses.
 */
const ROOT = mkdtempSync(join(tmpdir(), "pi-session-search-worker-crash-"));

/** Answers load and the primer's list, then exits when asked to sync. */
const CRASHING_WORKER = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (req) => {
  if (req.op === "sync") process.exit(3);
  parentPort.postMessage({ id: req.id, type: "result", value: req.op === "list" ? [] : 0 });
});
`;

const FTS5_MISSING = "SQLite FTS5 is not available in this Node runtime. Upgrade Node and restart pi.";

/** Fails load the way an init error (here FTS5 missing) reaches the extension. */
const INIT_FAILING_WORKER = `
import { parentPort } from "node:worker_threads";
parentPort.on("message", (req) => {
  parentPort.postMessage(req.op === "load"
    ? { id: req.id, type: "failure", message: ${JSON.stringify(FTS5_MISSING)} }
    : { id: req.id, type: "result", value: 0 });
});
`;

/**
 * Answers every request except one, which exits the worker with a request in
 * flight — no polling, so the crash lands inside the tool call deterministically.
 * It also drops `primedMarker` when it answers `list`, which is the primer's
 * call: the extension sets `indexState = "warming"` before issuing it, so the
 * file appearing means a later tool call can no longer land in "loading".
 */
const workerCrashingOn = (op: string, primedMarker: string) => `
import { parentPort } from "node:worker_threads";
import { writeFileSync } from "node:fs";
parentPort.on("message", (req) => {
  if (req.op === "list") writeFileSync(${JSON.stringify(primedMarker)}, "");
  if (req.op === ${JSON.stringify(op)}) process.exit(3);
  parentPort.postMessage({ id: req.id, type: "result", value:
    req.op === "list" ? [] :
    req.op === "sync" ? { added: 0, updated: 0, removed: 0, moved: 0 } : 0 });
});
`;

/**
 * Never answers `load`, and exits when the gate file appears: the worker dies
 * while the index is still loading, with the load request in flight.
 */
const workerDyingDuringLoad = (gate: string) => `
import { parentPort } from "node:worker_threads";
import { existsSync } from "node:fs";
const gate = ${JSON.stringify(gate)};
parentPort.on("message", (req) => {
  if (req.op === "load") {
    const wait = () => { if (existsSync(gate)) process.exit(3); else setTimeout(wait, 5); };
    wait();
    return;
  }
  parentPort.postMessage({ id: req.id, type: "result", value: 0 });
});
`;

const WORKER_EXIT_MESSAGE =
  "Session index unavailable: index worker exited with code 3. Run /reload to restart indexing.";

/** The pre-flight text for a live index whose saved state is still loading. */
const LOADING_TEXT = "Session index warming (loading the saved index). Try again in a moment.";

/**
 * How long a wait for the worker's own state may go before the test calls it
 * stuck. A ceiling for a worker that never gets there, never an expectation:
 * every wait below is on the real file or the real tool text, so a loaded
 * machine moves the clock and not the verdict. The 5 s default this replaces was
 * a guess about load, and the per-test timeouts that used to sit just above it
 * (10 s, 20 s) were the same guess written twice.
 */
const WORKER_STATE_CEILING_MS = 180_000;
const TEST_CEILING_MS = 240_000;

/**
 * Wait for a file the worker drops, up to `budgetMs`.
 */
async function untilFile(path: string, budgetMs = WORKER_STATE_CEILING_MS): Promise<void> {
  for (const deadline = Date.now() + budgetMs; Date.now() < deadline; ) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`worker never wrote ${path} within ${budgetMs}ms`);
}

/**
 * Poll session_list until the index reports itself unavailable. `budgetMs` is a
 * ceiling for a worker that never dies, not an expectation.
 */
async function untilUnavailable(
  host: ReturnType<typeof createFakeHost>,
  budgetMs = WORKER_STATE_CEILING_MS,
): Promise<string> {
  let text = "";
  for (const deadline = Date.now() + budgetMs; Date.now() < deadline; ) {
    text = await host.tool("session_list", {});
    if (/unavailable/.test(text)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return text;
}

describe("index worker crash", () => {
  it("routes explicit transcript reads to the worker instead of the UI thread", async () => {
    const host = createFakeHost(ROOT, extension, { extraSessionDirs: [join(ROOT, "sessions")] });
    const workerFile = join(ROOT, "read-worker.mjs");
    writeFileSync(workerFile, `
      import { parentPort } from "node:worker_threads";
      parentPort.on("message", req => parentPort.postMessage({ id: req.id, type: "result", value:
        req.op === "read" ? "worker read: " + req.args[0] :
        req.op === "list" ? [] : req.op === "sync" ? {added:0, updated:0, removed:0, moved:0} : 0
      }));
    `);
    _setIndexWorkerEnabled(true, workerFile);
    try {
      await host.start();
      await untilLoaded(host);
      const path = join(host.sessionsDir, "never-read-on-ui.jsonl");
      assert.equal(await host.tool("session_read", { session: path }), `worker read: ${path}`);
    } finally {
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("immediate shutdown cannot start a deferred sync or leave its timeout behind", async () => {
    const host = createFakeHost(ROOT, extension);
    const workerFile = join(ROOT, "idle-worker.mjs");
    writeFileSync(workerFile, CRASHING_WORKER);
    _setIndexWorkerEnabled(true, workerFile);
    const original = globalThis.setTimeout;
    let deadlines = 0;
    globalThis.setTimeout = ((fn: any, ms: number, ...args: any[]) => {
      const timer = original(fn, ms, ...args);
      if (ms === 600_000) { deadlines++; timer.unref(); }
      return timer;
    }) as typeof setTimeout;
    try {
      await host.start();
      await host.shutdown();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(deadlines, 0, "deferred sync must not run after shutdown");
    } finally {
      globalThis.setTimeout = original;
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("a missing worker fails explicitly instead of indexing on the UI thread", async () => {
    const host = createFakeHost(ROOT, extension);
    _setIndexWorkerEnabled(true, join(ROOT, "missing-worker.js"));
    try {
      await host.start();
      // The load is scheduled for the next turn, so the failure lands after it.
      assert.match(await untilUnavailable(host), /Session index unavailable:.*worker bundle is missing/i);
      assert.equal(host.notes.length, 1);
      assert.match(host.notes[0]!, /worker bundle is missing/);
    } finally {
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("notifies once, and the tools point at /reload", { timeout: TEST_CEILING_MS }, async () => {
    const host = createFakeHost(ROOT, extension);
    const workerFile = join(ROOT, "crashing-worker.mjs");
    writeFileSync(workerFile, CRASHING_WORKER);
    _setIndexWorkerEnabled(true, workerFile);
    try {
      await host.start();
      assert.equal(
        await untilUnavailable(host),
        "Session index unavailable: index worker exited with code 3. Run /reload to restart indexing.",
      );
      assert.deepEqual(
        host.notes.filter((n) => /exited|fail/i.test(n)),
        ["session-search: index worker exited with code 3. Run /reload to restart indexing."],
      );
    } finally {
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("a tool call whose worker request dies under it resolves with the unavailable text", { timeout: TEST_CEILING_MS }, async () => {
    const calls = [
      { tool: "session_list", op: "size", params: () => ({}) },
      { tool: "session_search", op: "size", params: () => ({ query: "in flight" }) },
      {
        tool: "session_read",
        op: "read",
        params: (host: ReturnType<typeof createFakeHost>) => ({
          session: join(host.sessionsDir, "in-flight.jsonl"),
        }),
      },
    ];
    for (const call of calls) {
      const host = createFakeHost(ROOT, extension);
      const workerFile = join(ROOT, `crash-on-${call.op}-${call.tool}.mjs`);
      const primed = join(ROOT, `primed-${call.op}-${call.tool}`);
      writeFileSync(workerFile, workerCrashingOn(call.op, primed));
      _setIndexWorkerEnabled(true, workerFile);
      try {
        await host.start();
        // session_start caps its wait at PRIMER_WAIT_MS, so under load it returns
        // while the worker is still loading and the call below would take the
        // pre-flight's warming branch without ever reaching the worker. Wait for
        // the primer's list instead of assuming the load is done.
        await untilFile(primed);
        assert.equal(await host.tool(call.tool, call.params(host)), WORKER_EXIT_MESSAGE, call.tool);
      } finally {
        _setIndexWorkerEnabled(true);
        await host.shutdown();
        host.cleanup();
      }
    }
  });

  it("a call after the worker dies during the initial load resolves with the unavailable text", { timeout: TEST_CEILING_MS }, async () => {
    const host = createFakeHost(ROOT, extension);
    const workerFile = join(ROOT, "dying-during-load.mjs");
    const gate = join(ROOT, "die-during-load");
    writeFileSync(workerFile, workerDyingDuringLoad(gate));
    _setIndexWorkerEnabled(true, workerFile);
    try {
      // The load never answers, so session_start returns on its cap with the
      // index still loading: the tool says so, because the worker is alive.
      await host.start();
      assert.equal(await host.tool("session_list", {}), LOADING_TEXT);
      // Now kill it mid-load, and the same call must stop saying "try again".
      writeFileSync(gate, "");
      assert.equal(await untilUnavailable(host), WORKER_EXIT_MESSAGE);
    } finally {
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });

  it("an init failure is not told to /reload, which cannot fix it", { timeout: TEST_CEILING_MS }, async () => {
    const host = createFakeHost(ROOT, extension);
    const workerFile = join(ROOT, "init-failing-worker.mjs");
    writeFileSync(workerFile, INIT_FAILING_WORKER);
    _setIndexWorkerEnabled(true, workerFile);
    try {
      await host.start();
      assert.equal(await untilUnavailable(host), `Session index unavailable: ${FTS5_MISSING}`);
      assert.deepEqual(host.notes, [`session-search init failed: ${FTS5_MISSING}`]);
    } finally {
      _setIndexWorkerEnabled(true);
      await host.shutdown();
      host.cleanup();
    }
  });
});
