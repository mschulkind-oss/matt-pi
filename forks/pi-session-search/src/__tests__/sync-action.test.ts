/**
 * Tests for resolveSyncAction — the pure decision function that maps
 * raw sync.intervalMs config values to timer behaviour.
 *
 * This isolates the logic from the ExtensionAPI so we can assert that
 * setInterval isn't scheduled when intervalMs === -1 without needing
 * a full pi runtime mock.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { resolveSyncAction, resolveInitialSyncAction, isChildProcess, _setIndexWorkerEnabled } from "../index";
import { createFakeHost } from "./helpers/fake-pi";

describe("resolveSyncAction", () => {
  it("returns disabled for -1", () => {
    const result = resolveSyncAction(-1);
    assert.equal(result.disabled, true);
    assert.equal(result.intervalMs, undefined);
    assert.equal(result.fallback, undefined);
  });

  it("returns timer interval for positive values", () => {
    const result = resolveSyncAction(900_000);
    assert.equal(result.disabled, false);
    assert.equal(result.intervalMs, 900_000);
    assert.equal(result.fallback, undefined);
  });

  it("falls back to default for 0 with warning flag", () => {
    const result = resolveSyncAction(0);
    assert.equal(result.disabled, false);
    assert.ok(result.intervalMs && result.intervalMs > 0);
    assert.equal(result.fallback, true);
  });

  it("falls back to default for any negative value other than -1", () => {
    const result = resolveSyncAction(-2);
    assert.equal(result.disabled, false);
    assert.ok(result.intervalMs && result.intervalMs > 0);
    assert.equal(result.fallback, true);
  });

  it("returns silent default when undefined (no config) — no fallback warning", () => {
    const result = resolveSyncAction(undefined);
    assert.equal(result.disabled, false);
    assert.ok(result.intervalMs && result.intervalMs > 0);
    assert.equal(result.fallback, undefined); // absent config must not warn
  });
});

describe("resolveInitialSyncAction", () => {
  it("returns skip: true for -1", () => {
    const result = resolveInitialSyncAction(-1);
    assert.equal(result.skip, true);
    assert.equal(result.delayMs, undefined);
    assert.equal(result.fallback, undefined);
  });

  it("returns immediate (delayMs: 0) for 0", () => {
    const result = resolveInitialSyncAction(0);
    assert.equal(result.skip, false);
    assert.equal(result.delayMs, 0);
    assert.equal(result.fallback, undefined);
  });

  it("returns delay for positive values", () => {
    const result = resolveInitialSyncAction(30_000);
    assert.equal(result.skip, false);
    assert.equal(result.delayMs, 30_000);
    assert.equal(result.fallback, undefined);
  });

  it("falls back to default for any negative value other than -1", () => {
    const result = resolveInitialSyncAction(-2);
    assert.equal(result.skip, false);
    assert.equal(result.delayMs, 0);
    assert.equal(result.fallback, true);
  });

  it("returns silent default when undefined (no config) — no fallback warning", () => {
    const result = resolveInitialSyncAction(undefined);
    assert.equal(result.skip, false);
    assert.equal(result.delayMs, 0);
    assert.equal(result.fallback, undefined); // absent config must not warn
  });
});

describe("isChildProcess", () => {
  const origDepth = process.env.PI_SUBAGENT_DEPTH;
  const origChild = process.env.PI_SUBAGENT_CHILD;
  const origStdinIsTty = process.stdin.isTTY;

  afterEach(() => {
    // Restore environment.
    if (origDepth === undefined) {
      delete process.env.PI_SUBAGENT_DEPTH;
    } else {
      process.env.PI_SUBAGENT_DEPTH = origDepth;
    }
    if (origChild === undefined) {
      delete process.env.PI_SUBAGENT_CHILD;
    } else {
      process.env.PI_SUBAGENT_CHILD = origChild;
    }
    // Restore stdin.isTTY via Object.defineProperty (it's a getter).
    Object.defineProperty(process.stdin, "isTTY", {
      value: origStdinIsTty,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  });

  it("returns true when PI_SUBAGENT_DEPTH > 0", () => {
    delete process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_DEPTH = "1";
    assert.equal(isChildProcess(), true);
  });

  it("returns true when PI_SUBAGENT_DEPTH is deeply nested", () => {
    delete process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_DEPTH = "3";
    assert.equal(isChildProcess(), true);
  });

  it("returns true when PI_SUBAGENT_CHILD is 1", () => {
    delete process.env.PI_SUBAGENT_DEPTH;
    process.env.PI_SUBAGENT_CHILD = "1";
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    assert.equal(isChildProcess(), true);
  });

  it("returns false when PI_SUBAGENT_DEPTH is 0 and stdin is TTY", () => {
    delete process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_DEPTH = "0";
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    assert.equal(isChildProcess(), false);
  });

  it("returns true when stdin.isTTY is false (non-interactive)", () => {
    delete process.env.PI_SUBAGENT_DEPTH;
    delete process.env.PI_SUBAGENT_CHILD;
    Object.defineProperty(process.stdin, "isTTY", {
      value: false,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    assert.equal(isChildProcess(), true);
  });

  it("returns false when both signals are absent (normal interactive session)", () => {
    delete process.env.PI_SUBAGENT_DEPTH;
    delete process.env.PI_SUBAGENT_CHILD;
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      writable: false,
      enumerable: true,
      configurable: true,
    });
    assert.equal(isChildProcess(), false);
  });
});

describe("session_start timer lifecycle", () => {
  it("clears previous syncTimer/pendingTimers on repeated session_start and unrefs syncTimer", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-session-search-timers-"));
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const savedTillrEnv = new Map<string, string | undefined>();
    for (const key of Object.keys(process.env)) {
      if (/^TILLR_(?:ITEM|LANE|RUN|WORKER|WORKTREE|TASK|JOB)(?:_|$)/i.test(key)) {
        savedTillrEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    let activeIntervals = 0;
    let unrefCalls = 0;

    globalThis.setInterval = ((fn: any, ms: any, ...args: any[]) => {
      activeIntervals++;
      const handle = origSetInterval(fn, ms, ...args);
      const origUnref = handle.unref?.bind(handle);
      handle.unref = () => {
        unrefCalls++;
        return origUnref ? origUnref() : handle;
      };
      return handle;
    }) as typeof setInterval;

    globalThis.clearInterval = ((handle: any) => {
      if (handle) activeIntervals = Math.max(0, activeIntervals - 1);
      return origClearInterval(handle);
    }) as typeof clearInterval;

    _setIndexWorkerEnabled(false);
    const host = createFakeHost(root, extension, {
      sync: { interval: 60_000, initialDelay: -1 },
    });
    const waitForUnrefCalls = async (target: number) => {
      for (let i = 0; i < 200; i++) {
        if (unrefCalls >= target) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for unrefCalls >= ${target} (got ${unrefCalls})`);
    };

    try {
      await host.start();
      await waitForUnrefCalls(1);
      assert.equal(activeIntervals, 1);
      assert.equal(unrefCalls, 1);

      // Second session_start must clear the first interval rather than leaking it.
      await host.start();
      await waitForUnrefCalls(2);
      assert.equal(activeIntervals, 1);
      assert.equal(unrefCalls, 2);

      await host.shutdown();
      assert.equal(activeIntervals, 0);
    } finally {
      _setIndexWorkerEnabled(true);
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      for (const [key, val] of savedTillrEnv) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
