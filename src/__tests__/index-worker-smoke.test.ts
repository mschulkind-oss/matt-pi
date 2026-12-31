/**
 * Issue #16 smoke test against the real worker thread (dist/index-worker.js,
 * rebuilt by `pretest`). A large session file makes the initial sync
 * expensive; the main thread must stay responsive while it runs, and the
 * tools must say "index warming" until it finishes, then return every session.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index";
import { createFakeHost, SYNC_COMPLETE_BUDGET_MS, untilWarm, writeSession } from "./helpers/fake-pi";

/**
 * A directory of this process's own, outside the checkout. A fixed path inside
 * the repo makes two runs at once — the gate's own `npm test` overlapping a
 * lane's suite in the same checkout — delete each other's index under it, and
 * an interrupted run leaves the checkout dirty, which `bin/pi-forks export`
 * refuses.
 */
const ROOT = mkdtempSync(join(tmpdir(), "pi-session-search-worker-smoke-"));
const SESSIONS = 150;

/**
 * ~20 MB of dense tool-call turns. One file parses in one synchronous step
 * (~200 ms here), so running the index on the main thread leaves the ticker
 * almost no turns; on the worker it ticks throughout the sync.
 */
function bigSessionLines(): string[] {
  const content = Array.from({ length: 1000 }, (_, j) => ({
    type: "toolCall",
    name: `tool${j % 7}`,
    id: `c${j}`,
    arguments: { n: j },
  }));
  return Array.from({ length: 300 }, (_, i) =>
    JSON.stringify({
      type: "message",
      id: `a${i}`,
      parentId: null,
      timestamp: "2026-01-15T10:01:00Z",
      message: { role: "assistant", content },
    }),
  );
}

describe("startup indexing (worker thread)", () => {
  // Above the sync ceiling on purpose: a stuck worker should fail on the ceiling's
  // own message, which carries the tool text, not on node's bare test timeout.
  it("keeps the main thread responsive while the initial sync runs", { timeout: 240_000 }, async (t) => {
    const host = createFakeHost(ROOT, extension);
    // Without a worker the index silently runs in-process (the fallback), so
    // count the threads the extension actually starts.
    let workersStarted = 0;
    const onWorker = () => void workersStarted++;
    subscribe("worker_threads", onWorker);
    // THE PASS CONDITION IS A TURN COUNT, NOT A STALL DURATION. "The main thread stayed
    // responsive" used to be `maxStall < 100 ms`, and a stall is wall clock: on a machine
    // running ten lanes the scheduler alone parks a 5 ms timer past 100 ms, so the test reddened
    // without the index ever touching the main thread. The count separates the two states with no
    // deadline: indexing in-process leaves the ticker only the sync's own yields (about twelve
    // turns over the whole sync, one per 25 sessions), while the worker leaves it the run
    // (hundreds). One hundred is far above the fallback and far below a loaded worker run.
    const MIN_MAIN_THREAD_TURNS = 100;
    let turns = 0;
    let maxStall = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      turns++;
      maxStall = Math.max(maxStall, now - last);
      last = now;
    }, 5);
    try {
      writeSession(host.sessionsDir, "smoke-big", "needle-big giant session", bigSessionLines());
      for (let i = 0; i < SESSIONS; i++) {
        writeSession(host.sessionsDir, `smoke-${i}`, `needle-${i} session ${i}`);
      }

      last = performance.now();
      maxStall = 0;
      turns = 0;
      await host.start();

      const early = await host.tool("session_list", { limit: 1 });
      assert.match(early, /index warming/);

      const warm = await untilWarm(host, SYNC_COMPLETE_BUDGET_MS);
      assert.match(warm, new RegExp(`\\(${SESSIONS + 1} total indexed\\)`));
      const big = await host.tool("session_search", { query: "needle-big" });
      assert.match(big, /ID: smoke-big/);
      assert.doesNotMatch(big, /index warming/);

      // The sync can finish through microtasks before the ticker runs again;
      // give it a turn so a stall at the very end is still measured.
      await new Promise((r) => setTimeout(r, 20));
      t.diagnostic(`startup indexing: ${turns} main-thread turns, worst stall ${maxStall.toFixed(0)}ms (reported, not asserted)`);
      assert.ok(
        turns >= MIN_MAIN_THREAD_TURNS,
        `the main thread kept running during startup indexing: ${turns} turns `
        + `(in-process indexing leaves only the sync's own yields, about twelve)`,
      );
      assert.equal(workersStarted, 1, "the index runs on one worker thread");
      assert.deepEqual(host.notes.filter((n) => /fail|error|exited/i.test(n)), []);
    } finally {
      unsubscribe("worker_threads", onWorker);
      clearInterval(ticker);
      await host.shutdown();
      host.cleanup();
    }
  });
});
