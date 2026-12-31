import { describe, expect, test } from "bun:test";

import type { TaskCompletion, TaskSnapshot } from "../../core.ts";
import {
  DEFAULT_FAST_EXIT_WINDOW_MS,
  DEFAULT_MAX_FAST_EXITS,
  DEFAULT_MIN_RESTART_INTERVAL_MS,
  formatWatcherList,
  WATCHER_REGISTRY_ENTRY_TYPE,
  WatcherRegistry,
} from "../../matt-pi/watchers.ts";

const makeTask = (overrides: Partial<TaskSnapshot> = {}): TaskSnapshot => ({
  id: "task-1",
  name: "watcher-1",
  command: "watcher watch --once --json",
  cwd: "/workspace",
  status: "completed",
  startedAt: 1000,
  endedAt: 1100,
  exitCode: 0,
  signal: null,
  completionPolicy: "wake",
  logPath: "/tmp/task-1.log",
  bytesWritten: 0,
  ...overrides,
});

const makeCompletion = (
  taskOverrides: Partial<TaskSnapshot> = {},
  output = ""
): TaskCompletion => ({
  task: makeTask({ bytesWritten: Buffer.byteLength(output), ...taskOverrides }),
  output,
  outputTruncated: false,
});

describe("WatcherRegistry", () => {
  test("re-arms on-wake watcher after minRestartIntervalMs when output is non-empty", () => {
    const registry = new WatcherRegistry();
    const watcher = registry.register({
      id: "watcher-config",
      command: "watcher watch --once --json",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
      minRestartIntervalMs: 500,
    });
    registry.bindTask(watcher.id, "task-1", 1000);

    const decision = registry.handleTaskFinished(
      makeCompletion(
        { id: "task-1", startedAt: 1000, endedAt: 1200, exitCode: 0 },
        '{"ticket":"DOT-1"}\n'
      ),
      1200
    );

    expect(decision?.action).toBe("restart");
    if (decision?.action === "restart") {
      expect(decision.delayMs).toBe(500);
      expect(decision.fastExitRecorded).toBe(false);
    }
    expect(registry.get(watcher.id)?.paused).toBe(false);
    expect(registry.get(watcher.id)?.fastExitTimestamps).toEqual([]);
  });

  test.each([{ signal: null }, { signal: undefined }])(
    "does not trip on successful output: %j",
    ({ signal }) => {
      const registry = new WatcherRegistry();
      const watcher = registry.register({
        id: "successful-output",
        command: "watcher watch --once --json",
        cwd: "/workspace",
        completionPolicy: "wake",
        restartPolicy: "on-wake",
      });
      for (let i = 0; i < 3; i += 1) {
        const startedAt = 1000 + i * 2000;
        const endedAt = startedAt + 700;
        const id = `success-${String(i)}`;
        registry.bindTask(watcher.id, id, startedAt);
        const decision = registry.handleTaskFinished(
          makeCompletion(
            { id, startedAt, endedAt, signal },
            `{"seq":${String(612 + i)}}\n`
          ),
          endedAt
        );
        expect(decision?.action).toBe("restart");
        if (decision?.action === "restart") {
          expect(decision.fastExitRecorded).toBe(false);
        }
      }
      expect(registry.get(watcher.id)?.paused).toBe(false);
      expect(registry.get(watcher.id)?.fastExitTimestamps).toEqual([]);
    }
  );

  test.each([
    { exitCode: 1, signal: null },
    { exitCode: undefined, signal: "SIGTERM" as const },
  ])("trips on fast failure with output: %j", ({ exitCode, signal }) => {
    const registry = new WatcherRegistry();
    const watcher = registry.register({
      id: "failure-output",
      command: "unused",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "always",
    });
    for (let i = 0; i < 3; i += 1) {
      const startedAt = 1000 + i * 2000;
      const endedAt = startedAt + 700;
      const id = `failure-${String(i)}`;
      registry.bindTask(watcher.id, id, startedAt);
      const decision = registry.handleTaskFinished(
        makeCompletion({ id, startedAt, endedAt, exitCode, signal }, "output\n"),
        endedAt
      );
      expect(decision?.action).toBe(i === 2 ? "pause" : "restart");
    }
    expect(registry.get(watcher.id)?.paused).toBe(true);
  });

  test.each(["", "(no output yet)"])(
    "trips fast-exit circuit breaker on empty-EOF exit-0 storm: %j",
    (output) => {
      const registry = new WatcherRegistry();
      const watcher = registry.register({
        id: "watcher-eof",
        command: "watcher watch --once --json",
        cwd: "/workspace",
        completionPolicy: "wake",
        restartPolicy: "on-wake",
        minRestartIntervalMs: 100,
        maxFastExits: 3,
        fastExitWindowMs: 15_000,
      });

      registry.bindTask(watcher.id, "t1", 1000);
      const d1 = registry.handleTaskFinished(
        makeCompletion(
          { id: "t1", startedAt: 1000, endedAt: 1050, exitCode: 0, bytesWritten: 0 },
          output
        ),
        1050
      );
      expect(d1?.action).toBe("restart");

      registry.bindTask(watcher.id, "t2", 1200);
      const d2 = registry.handleTaskFinished(
        makeCompletion({ id: "t2", startedAt: 1200, endedAt: 1250, exitCode: 0 }, "   \n"),
        1250
      );
      expect(d2?.action).toBe("restart");
      if (d2?.action === "restart") {
        expect(d2.delayMs).toBe(200);
      }

      registry.bindTask(watcher.id, "t3", 1500);
      const d3 = registry.handleTaskFinished(
        makeCompletion(
          { id: "t3", startedAt: 1500, endedAt: 1550, exitCode: 0, bytesWritten: 0 },
          output
        ),
        1550
      );
      expect(d3?.action).toBe("pause");
      if (d3?.action === "pause") {
        expect(d3.pauseReason).toContain("Circuit breaker tripped");
        expect(d3.watcher.paused).toBe(true);
      }
      expect(registry.get(watcher.id)?.paused).toBe(true);
    }
  );

  test("does not trip circuit breaker when fast exits fall outside fastExitWindowMs", () => {
    const registry = new WatcherRegistry();
    const watcher = registry.register({
      id: "slow-flake",
      command: "false",
      cwd: "/workspace",
      completionPolicy: "notify",
      restartPolicy: "always",
      minRestartIntervalMs: 100,
      maxFastExits: 2,
      fastExitWindowMs: 5000,
    });

    registry.bindTask(watcher.id, "t1", 1000);
    const d1 = registry.handleTaskFinished(
      makeCompletion({
        id: "t1",
        status: "failed",
        startedAt: 1000,
        endedAt: 1100,
        exitCode: 1,
      }),
      1100
    );
    expect(d1?.action).toBe("restart");

    registry.bindTask(watcher.id, "t2", 10_000);
    const d2 = registry.handleTaskFinished(
      makeCompletion({
        id: "t2",
        status: "failed",
        startedAt: 10_000,
        endedAt: 10_100,
        exitCode: 1,
      }),
      10_100
    );
    expect(d2?.action).toBe("restart");
    expect(registry.get(watcher.id)?.paused).toBe(false);
    expect(registry.get(watcher.id)?.fastExitTimestamps).toEqual([10_100]);
  });

  test("does not restart a manually stopped watcher", () => {
    const registry = new WatcherRegistry();
    const watcher = registry.register({
      id: "manual-stop",
      command: "sleep 10",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });
    registry.bindTask(watcher.id, "t1", 1000);
    registry.markTaskManuallyStopped("t1");
    registry.disable(watcher.id);

    const decision = registry.handleTaskFinished(
      makeCompletion({
        id: "t1",
        status: "stopped",
        startedAt: 1000,
        endedAt: 1500,
        exitCode: undefined,
      }),
      1500
    );
    expect(decision).toBeUndefined();
  });

  test("restores latest session entry and reconciles against live tasks", () => {
    const registry = new WatcherRegistry();
    const restored = registry.restoreFromEntries([
      {
        type: "custom",
        customType: WATCHER_REGISTRY_ENTRY_TYPE,
        data: {
          watchers: [
            {
              id: "old-watcher",
              command: "echo old",
              cwd: "/workspace",
              restartPolicy: "on-wake",
            },
          ],
        },
      },
      {
        type: "custom",
        customType: WATCHER_REGISTRY_ENTRY_TYPE,
        data: {
          watchers: [
            {
              id: "active-not-running",
              command: "watcher-tick",
              cwd: "/workspace",
              restartPolicy: "on-wake",
              completionPolicy: "wake",
              enabled: true,
              paused: false,
            },
            {
              id: "already-running",
              command: "watcher watch",
              cwd: "/workspace",
              restartPolicy: "always",
              completionPolicy: "notify",
              enabled: true,
              paused: false,
              lastTaskId: "live-1",
            },
            {
              id: "paused-watcher",
              command: "false",
              cwd: "/workspace",
              restartPolicy: "on-wake",
              enabled: true,
              paused: true,
              pauseReason: "Circuit breaker tripped",
            },
            {
              id: "disabled-watcher",
              command: "echo disabled",
              cwd: "/workspace",
              restartPolicy: "on-wake",
              enabled: false,
              paused: false,
            },
          ],
        },
      },
    ]);

    expect(restored.map((w) => w.id)).toEqual([
      "active-not-running",
      "already-running",
      "paused-watcher",
      "disabled-watcher",
    ]);
    expect(restored[0]?.minRestartIntervalMs).toBe(
      DEFAULT_MIN_RESTART_INTERVAL_MS
    );
    expect(restored[0]?.maxFastExits).toBe(DEFAULT_MAX_FAST_EXITS);
    expect(restored[0]?.fastExitWindowMs).toBe(DEFAULT_FAST_EXIT_WINDOW_MS);

    const toStart = registry.reconcile([
      makeTask({ id: "live-1", status: "running", endedAt: undefined }),
    ]);
    expect(toStart.map((w) => w.id)).toEqual(["active-not-running"]);
  });

  test("trips circuit breaker on repeated <2s exit-0 identical stdout storm", () => {
    const registry = new WatcherRegistry();
    registry.register({
      id: "flapboard-watch",
      command: "flapboard watch --once --json",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
      minRestartIntervalMs: 1000,
      maxFastExits: 3,
      fastExitWindowMs: 15_000,
    });

    const payload = '{"attention":{"pending":1}}';

    // First fast exit with non-empty stdout is normal (restarts at minRestartIntervalMs).
    registry.bindTask("flapboard-watch", "t1", 1000);
    const first = registry.handleTaskFinished(
      makeCompletion(
        { id: "t1", startedAt: 1000, endedAt: 1100, exitCode: 0, bytesWritten: payload.length },
        payload
      ),
      1100
    );
    expect(first?.action).toBe("restart");
    if (first?.action === "restart") {
      expect(first.delayMs).toBe(1000);
      expect(first.fastExitRecorded).toBe(false);
    }

    // Second identical <2s stdout counts as fast-exit #1 (delay 1000ms).
    registry.bindTask("flapboard-watch", "t2", 2100);
    const second = registry.handleTaskFinished(
      makeCompletion(
        { id: "t2", startedAt: 2100, endedAt: 2200, exitCode: 0, bytesWritten: payload.length },
        payload
      ),
      2200
    );
    expect(second?.action).toBe("restart");
    if (second?.action === "restart") {
      expect(second.fastExitRecorded).toBe(true);
      expect(second.delayMs).toBe(1000);
    }

    // Third identical <2s stdout counts as fast-exit #2 (backoff 2000ms).
    registry.bindTask("flapboard-watch", "t3", 3200);
    const third = registry.handleTaskFinished(
      makeCompletion(
        { id: "t3", startedAt: 3200, endedAt: 3300, exitCode: 0, bytesWritten: payload.length },
        payload
      ),
      3300
    );
    expect(third?.action).toBe("restart");
    if (third?.action === "restart") {
      expect(third.fastExitRecorded).toBe(true);
      expect(third.delayMs).toBe(2000);
    }

    // Fourth identical <2s stdout trips circuit breaker (#3 >= maxFastExits).
    registry.bindTask("flapboard-watch", "t4", 5300);
    const fourth = registry.handleTaskFinished(
      makeCompletion(
        { id: "t4", startedAt: 5300, endedAt: 5400, exitCode: 0, bytesWritten: payload.length },
        payload
      ),
      5400
    );
    expect(fourth?.action).toBe("pause");
    expect(registry.getTaskIdsForWatcher("flapboard-watch")).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
    ]);
  });

  test("does not trip circuit breaker when <2s exit-0 outputs differ", () => {
    const registry = new WatcherRegistry();
    registry.register({
      id: "distinct-watch",
      command: "emit-event",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
      minRestartIntervalMs: 1000,
      maxFastExits: 2,
      fastExitWindowMs: 15_000,
    });

    for (let i = 1; i <= 4; i++) {
      const taskId = `d${i}`;
      const output = `{"seq":${i}}`;
      registry.bindTask("distinct-watch", taskId, i * 1000);
      const decision = registry.handleTaskFinished(
        makeCompletion(
          { id: taskId, startedAt: i * 1000, endedAt: i * 1000 + 50, exitCode: 0, bytesWritten: output.length },
          output
        ),
        i * 1000 + 50
      );
      expect(decision?.action).toBe("restart");
    }
    expect(registry.get("distinct-watch")?.paused).toBe(false);
  });

  test("healthSnapshot reports running, rearming, paused, and down states while omitting disabled watchers", () => {
    const registry = new WatcherRegistry();
    registry.register({
      id: "flapboard-dotfiles",
      command: "flapboard watch --once",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });
    registry.bindTask("flapboard-dotfiles", "task-running", 1000);

    registry.register({
      id: "tillr-watch",
      command: "tillr watch wait",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });
    registry.scheduleRestart("tillr-watch", 5000, () => {});

    registry.register({
      id: "pending-rearm",
      command: "watch-pending",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });

    registry.register({
      id: "ci-watch",
      command: "gh run watch",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
      maxFastExits: 1,
    });
    registry.bindTask("ci-watch", "task-fail", 1000);
    registry.handleTaskFinished(
      makeCompletion({ id: "task-fail", startedAt: 1000, endedAt: 1050, exitCode: 1 }),
      1050
    );

    registry.register({
      id: "dead-watch",
      command: "watch-dead",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });

    registry.register({
      id: "stopped-watch",
      command: "watch-stopped",
      cwd: "/workspace",
      completionPolicy: "wake",
      restartPolicy: "on-wake",
    });
    registry.disable("stopped-watch");

    const snapshot = registry.healthSnapshot(
      [makeTask({ id: "task-running", status: "running" })],
      new Set(["pending-rearm"])
    );

    expect(snapshot).toEqual([
      { id: "flapboard-dotfiles", state: "running" },
      { id: "tillr-watch", state: "rearming" },
      { id: "pending-rearm", state: "rearming" },
      {
        id: "ci-watch",
        state: "paused",
        pauseReason: expect.stringContaining("Circuit breaker tripped"),
      },
      { id: "dead-watch", state: "down" },
    ]);

    registry.clearTimers();
  });
});

describe("WatcherRegistry stdout line mode", () => {
  const lineInput = {
    id: "tail-watcher",
    command: "tail -f app.log",
    cwd: "/workspace",
    completionPolicy: "wake",
    restartPolicy: "always",
    mode: "line",
  } as const;

  test("defaults mode to exit and keeps line mode through list, get, and serialize", () => {
    const registry = new WatcherRegistry();
    const defaulted = registry.register({
      id: "plain",
      command: "true",
      cwd: "/workspace",
      completionPolicy: "notify",
      restartPolicy: "on-wake",
    });
    expect(defaulted.mode).toBe("exit");

    registry.register(lineInput);
    expect(registry.get("tail-watcher")?.mode).toBe("line");
    expect(registry.list().find((watcher) => watcher.id === "tail-watcher")?.mode).toBe("line");
    const serialized = registry.serialize().find((watcher) => watcher.id === "tail-watcher");
    expect(serialized?.mode).toBe("line");
  });

  test("round-trips line mode through the persisted entry and auto-resumes it", () => {
    const source = new WatcherRegistry();
    source.register(lineInput);
    const entries = [
      {
        type: "custom",
        customType: WATCHER_REGISTRY_ENTRY_TYPE,
        data: { watchers: source.serialize() },
      },
    ];

    const restored = new WatcherRegistry();
    const restoredWatchers = restored.restoreFromEntries(entries);
    expect(restoredWatchers[0]?.mode).toBe("line");
    // reconcile() returns the watcher to restart when no live task owns it: line mode resumes.
    const toStart = restored.reconcile([]);
    expect(toStart.map((watcher) => [watcher.id, watcher.mode])).toEqual([
      ["tail-watcher", "line"],
    ]);
  });

  test("treats a legacy entry without mode as exit and rejects an unrecognized mode", () => {
    const registry = new WatcherRegistry();
    const legacy = {
      id: "legacy",
      command: "true",
      cwd: "/workspace",
      restartPolicy: "always",
      completionPolicy: "notify",
      enabled: true,
      paused: false,
    };
    const bogus = { ...legacy, id: "bogus", mode: "stream" };
    const restored = registry.restoreFromEntries([
      {
        type: "custom",
        customType: WATCHER_REGISTRY_ENTRY_TYPE,
        data: { watchers: [legacy, bogus] },
      },
    ]);

    expect(restored.map((watcher) => [watcher.id, watcher.mode])).toEqual([
      ["legacy", "exit"],
    ]);
  });

  test("labels line watchers in the list output only", () => {
    const registry = new WatcherRegistry();
    registry.register(lineInput);
    registry.register({
      id: "plain",
      command: "true",
      cwd: "/workspace",
      completionPolicy: "notify",
      restartPolicy: "on-wake",
    });
    const text = formatWatcherList(registry.list());
    expect(text).toContain("tail-watcher [enabled] policy=always/wake mode=line");
    expect(text).toContain("plain [enabled] policy=on-wake/notify\n");
  });

  test("restarts an always/line watcher after an unexpected exit without counting it as fast", () => {
    const registry = new WatcherRegistry();
    registry.register(lineInput);
    registry.bindTask("tail-watcher", "task-1", 1000);

    const decision = registry.handleTaskFinished(
      makeCompletion({ status: "completed", exitCode: 0, endedAt: 60_000 }, "last line\n"),
      60_000
    );
    expect(decision).toMatchObject({
      action: "restart",
      delayMs: DEFAULT_MIN_RESTART_INTERVAL_MS,
      fastExitRecorded: false,
    });
    expect(registry.get("tail-watcher")?.mode).toBe("line");
  });

  test("a fast-exiting line watcher still trips the circuit breaker on process exits", () => {
    const registry = new WatcherRegistry();
    registry.register(lineInput);
    let pause: ReturnType<WatcherRegistry["handleTaskFinished"]>;
    for (let index = 0; index < DEFAULT_MAX_FAST_EXITS; index += 1) {
      registry.bindTask("tail-watcher", `task-${String(index)}`, 1000);
      pause = registry.handleTaskFinished(
        makeCompletion(
          {
            id: `task-${String(index)}`,
            status: "failed",
            exitCode: 2,
            startedAt: 1000,
            endedAt: 1100,
          },
          "boom\n"
        ),
        1100 + index
      );
    }
    expect(pause).toMatchObject({ action: "pause" });
    expect(registry.get("tail-watcher")?.paused).toBe(true);
  });

  test("reset clears watcherTaskHistory and lastFastOutputByWatcher", () => {
    const registry = new WatcherRegistry();
    registry.register({
      id: "reset-watcher",
      command: "echo hi",
      cwd: "/workspace",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
    });
    registry.bindTask("reset-watcher", "task-1", 1000);
    registry.handleTaskFinished(
      makeCompletion(
        { id: "task-1", status: "completed", exitCode: 0, startedAt: 1000, endedAt: 1100 },
        "identical output\n"
      ),
      1100
    );
    expect(registry.getTaskIdsForWatcher("reset-watcher")).toEqual(["task-1"]);

    registry.reset();
    expect(registry.getTaskIdsForWatcher("reset-watcher")).toEqual([]);

    // Re-registering the same ID must not inherit stale lastFastOutputByWatcher.
    registry.register({
      id: "reset-watcher",
      command: "echo hi",
      cwd: "/workspace",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
    });
    registry.bindTask("reset-watcher", "task-2", 2000);
    const decision = registry.handleTaskFinished(
      makeCompletion(
        { id: "task-2", status: "completed", exitCode: 0, startedAt: 2000, endedAt: 2100 },
        "identical output\n"
      ),
      2100
    );
    expect(decision).toMatchObject({ action: "restart", fastExitRecorded: false });
  });
});
