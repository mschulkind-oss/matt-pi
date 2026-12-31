import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { BackgroundTaskManager } from "./core.ts";
import type { TaskCompletion } from "./core.ts";
import backgroundTasksExtension, {
  CompletionDeliveryLedger,
  completionMessage,
  HANDOFF_LEASE_ENV,
  lineMessage,
  MAX_COMPLETION_MESSAGE_BYTES,
  recordingDashboardManager,
} from "./index.ts";
import { JOURNAL_ENV, TaskJournal } from "./journal.ts";
import { Database } from "bun:sqlite";
import {
  BACKGROUND_TASK_DISCOVERY_CHANNEL,
  BACKGROUND_TASK_SERVICE_CHANNEL,
  isBackgroundTaskServiceAnnouncement,
  MAX_SERVICE_PREVIEW_BYTES,
} from "./service.ts";
import type {
  BackgroundTaskLifecycleEvent,
  BackgroundTaskService,
} from "./service.ts";

const isProcessGroupAlive = function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitForDeadProcessGroup = async function waitForDeadProcessGroup(
  pid: number
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!isProcessGroupAlive(pid)) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(10);
  }
  throw new Error(`Process group ${String(pid)} is still alive`);
};

interface ToolParams {
  action: "start" | "status" | "logs" | "stop" | "watch" | "unwatch" | "watchers";
  afterByte?: number;
  command?: string;
  condition?: "output" | "exit" | "inactivity";
  cwd?: string;
  fastExitWindowMs?: number;
  inactivitySeconds?: number;
  maxBytes?: number;
  maxFastExits?: number;
  minRestartIntervalMs?: number;
  mode?: "exit" | "line";
  name?: string;
  pattern?: string;
  restartPolicy?: "never" | "on-wake" | "always";
  taskId?: string;
  timeoutSeconds?: number;
  wake?: boolean;
  watch?: {
    condition: "output" | "exit" | "inactivity";
    inactivitySeconds?: number;
    pattern?: string;
    wake?: boolean;
  };
  completionPolicy?: "silent" | "notify" | "wake";
  wakeOnExit?: boolean;
  watcherId?: string;
  watchId?: string;
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  details: {
    bytesRead?: number;
    droppedBytes?: number;
    nextByte?: number;
    output?: string;
    startByte?: number;
    task?: {
      completionPolicy?: "silent" | "notify" | "wake";
      cwd?: string;
      id: string;
      logPath?: string;
      name?: string;
      pid?: number;
      status: string;
      watches?: { id: string; status: string }[];
    };
    tasks?: {
      id: string;
      name?: string;
      status: string;
      watches?: { id: string; status: string }[];
    }[];
    totalBytes?: number;
    watch?: { id: string; status: string; taskId: string };
    watcher?: {
      id: string;
      enabled: boolean;
      paused: boolean;
      pauseReason?: string;
      restartPolicy: string;
    };
    watchers?: {
      id: string;
      enabled: boolean;
      paused: boolean;
      pauseReason?: string;
      restartPolicy: string;
    }[];
  };
}

interface RegisteredTool {
  renderShell?: "default" | "self";
  prepareArguments?: (args: unknown) => ToolParams;
  description: string;
  promptGuidelines?: readonly string[];
  promptSnippet?: string;
  execute: (
    toolCallId: string,
    params: ToolParams,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: ExtensionContext
  ) => Promise<ToolResult>;
}

type EventHandler = (
  event: Record<string, unknown> & { messages?: unknown[]; reason?: string },
  ctx: ExtensionContext
) => unknown | Promise<unknown>;

interface TestEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

const createEventBus = function createEventBus(): TestEventBus {
  const channels = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel, data) {
      for (const handler of [...(channels.get(channel) ?? [])]) {
        handler(data);
      }
    },
    on(channel, handler) {
      const handlers = channels.get(channel) ?? new Set();
      handlers.add(handler);
      channels.set(channel, handlers);
      return () => {
        handlers.delete(handler);
      };
    },
  };
};

interface HarnessOptions {
  messageHints?: Map<string, (message: { content: unknown; details?: import("./tui.ts").CompletionDisplayDetails }) => unknown>;
  events?: TestEventBus;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  model?: { id: string; provider: string };
  notificationError?: Error;
  sendMessageError?: Error;
  sessionFile?: string;
  sessionId?: string;
  sessionEntries?: { type: "custom"; customType: string; data: unknown }[];
  /** Set false to model a pi build without `holdSessionOpen` (one-shot sessions cannot wake). */
  supportsSessionHold?: boolean;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

const createHarness = function createHarness(options: HarnessOptions = {}) {
  const handlers = new Map<string, EventHandler[]>();
  const sentMessages: { message: unknown; options: unknown }[] = [];
  const sessionHolds: { reason: string; released: boolean }[] = [];
  const sessionEntries: { type: "custom"; customType: string; data: unknown }[] =
    [...(options.sessionEntries ?? [])];
  const notifications: string[] = [];
  const notificationTypes: (string | undefined)[] = [];
  const metadata = {
    model: options.model,
    sessionFile: options.sessionFile,
    sessionId: options.sessionId ?? "test-session",
    thinkingLevel: options.thinkingLevel,
  };
  let sendAttempts = 0;
  const notificationReceived = Promise.withResolvers<null>();
  const statuses: (string | undefined)[] = [];
  const widgets: {
    content: unknown;
    key: string;
    options?: { placement?: string };
  }[] = [];
  const semanticSurfaces: {
    key: string;
    slot: string;
    node: unknown;
    options?: { priority?: number };
  }[] = [];
  const semanticHandlers = new Set<(event: unknown) => void>();
  let tool: RegisteredTool | undefined;

  const events = options.events ?? createEventBus();
  let finishedCount = 0;
  const finishedWaiters: { count: number; resolve: () => void }[] = [];
  events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
    if (!isBackgroundTaskServiceAnnouncement(data)) return;
    data.service.subscribe((event) => {
      if (event.type !== "finished") return;
      finishedCount++;
      for (const waiter of finishedWaiters) {
        if (finishedCount >= waiter.count) waiter.resolve();
      }
    });
  });
  const waitForFinished = (count = 1): Promise<void> => {
    if (finishedCount >= count) return Promise.resolve();
    return new Promise((resolve) => finishedWaiters.push({ count, resolve }));
  };
  const pi = {
    ...(options.messageHints ? {
      registerMessageHints(type: string, provider: (message: { content: unknown; details?: import("./tui.ts").CompletionDisplayDetails }) => unknown) {
        options.messageHints!.set(type, provider);
      },
    } : {}),
    events,
    appendEntry(customType: string, data?: unknown) {
      sessionEntries.push({ type: "custom", customType, data });
    },
    on(event: string, handler: EventHandler) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    registerCommand() {
      // Command behavior is covered by the dashboard component tests.
    },
    registerMessageRenderer() {
      // Rendering is covered independently from the extension harness.
    },
    registerTool(value: RegisteredTool) {
      tool = value;
    },
    sendMessage(message: unknown, sendOptions: unknown) {
      sendAttempts += 1;
      if (options.sendMessageError) {
        throw options.sendMessageError;
      }
      sentMessages.push({ message, options: sendOptions });
      return Promise.resolve();
    },
    ...(options.supportsSessionHold === false
      ? {}
      : {
          holdSessionOpen(reason: string) {
            const hold = { reason, released: false };
            sessionHolds.push(hold);
            return () => {
              hold.released = true;
            };
          },
        }),
  } as unknown as ExtensionAPI;
  backgroundTasksExtension(pi);

  const ctx = {
    cwd: process.cwd(),
    get model() {
      return metadata.model;
    },
    get thinkingLevel() {
      return metadata.thinkingLevel;
    },
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    sessionManager: {
      getBranch: () => sessionEntries,
      getSessionFile: () => metadata.sessionFile,
      getSessionId: () => metadata.sessionId,
    },
    ui: {
      notify(message: string, type?: string) {
        if (options.notificationError) {
          throw options.notificationError;
        }
        notifications.push(message);
        notificationTypes.push(type);
        notificationReceived.resolve(null);
      },
      setStatus(_id: string, status: string | undefined) {
        statuses.push(status);
      },
      setWidget(
        key: string,
        content: unknown,
        widgetOptions?: { placement?: string }
      ) {
        widgets.push({ content, key, options: widgetOptions });
      },
      setSemanticSurface(
        key: string,
        slot: string,
        node: unknown,
        surfaceOptions?: { priority?: number }
      ) {
        semanticSurfaces.push({ key, node, options: surfaceOptions, slot });
      },
      onSemanticAction(handler: (event: unknown) => void) {
        semanticHandlers.add(handler);
        return () => {
          semanticHandlers.delete(handler);
        };
      },
    },
  } as unknown as ExtensionContext;

  const emit = async (
    event: string,
    data: Record<string, unknown> & {
      messages?: unknown[];
      reason?: string;
    } = {}
  ) => {
    let result: unknown;
    for (const handler of handlers.get(event) ?? []) {
      // Event handlers are ordered and may depend on prior handler effects.
      // oxlint-disable-next-line eslint/no-await-in-loop
      result = (await handler(data, ctx)) ?? result;
    }
    return result;
  };

  const execute = async (params: ToolParams): Promise<ToolResult> => {
    if (!tool) {
      throw new Error("background_task was not registered");
    }
    // Mirror Pi: execution events surround every call, including failures.
    const toolCallId = crypto.randomUUID();
    const base = { toolCallId, toolName: "background_task" };
    await emit("tool_execution_start", { ...base, args: params });
    try {
      const prepared = tool.prepareArguments?.(params) ?? params;
      const result = await tool.execute(
        toolCallId,
        prepared,
        undefined,
        undefined,
        ctx
      );
      await emit("tool_execution_end", { ...base, isError: false, result });
      return result;
    } catch (error) {
      await emit("tool_execution_end", {
        ...base,
        isError: true,
        result: {
          content: [
            {
              text: error instanceof Error ? error.message : String(error),
              type: "text",
            },
          ],
        },
      });
      throw error;
    }
  };

  return {
    ctx,
    emit,
    events,
    execute,
    get registeredTool() {
      return tool;
    },
    notificationReceived: notificationReceived.promise,
    waitForFinished,
    notifications,
    notificationTypes,
    get sendAttempts() {
      return sendAttempts;
    },
    sentMessages,
    sessionEntries,
    sessionHolds,
    setMetadata(values: Partial<typeof metadata>) {
      Object.assign(metadata, values);
    },
    semanticHandlers,
    semanticSurfaces,
    statuses,
    widgets,
  };
};

const waitForCompletion = async function waitForCompletion(): Promise<void> {
  await Bun.sleep(250);
};

const waitForMessageCount = async function waitForMessageCount(
  messages: readonly unknown[],
  expected: number
): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (messages.length >= expected) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(5);
  }
  throw new Error(`Expected ${String(expected)} delivered messages`);
};

const waitForNotificationCount = async function waitForNotificationCount(
  notifications: readonly string[],
  expected: number
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (notifications.length >= expected) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await Bun.sleep(5);
  }
  throw new Error(`Expected ${String(expected)} completion notifications`);
};

/** Control only the extension's wake timer; shell execution and I/O stay real.
 * Like the manager overrides below, this scoped replacement is restored in finally.
 */
const controlWakeTimer = function controlWakeTimer() {
  const originalSetTimeout = globalThis.setTimeout;
  const pending: { fire: () => void; handle: NodeJS.Timeout }[] = [];
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (callback.name !== "flushWake" || delay !== 100) {
      return originalSetTimeout(callback, delay, ...args);
    }
    // Use a genuine, canceled handle so unref/clearTimeout retain their API.
    const handle = originalSetTimeout(() => {}, 0);
    clearTimeout(handle);
    pending.push({ fire: () => callback(...args), handle });
    return handle;
  }) as typeof setTimeout;
  return {
    flush() {
      expect(pending).toHaveLength(1);
      pending.shift()!.fire();
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      for (const { handle } of pending.splice(0)) {
        clearTimeout(handle);
      }
    },
  };
};

const fakeCompletion = function fakeCompletion(
  index: number,
  overrides: Partial<TaskCompletion> = {}
): TaskCompletion {
  return {
    output: `FALSE-START${"'".repeat(4096)}TRUE-END`,
    outputTruncated: false,
    task: {
      bytesWritten: 4096,
      command: "true",
      cwd: "/tmp/project",
      error: "'".repeat(4096),
      exitCode: 1,
      id: index.toString(16).padStart(8, "0"),
      logPath: `/tmp/task-${String(index)}.log`,
      name: "'".repeat(60),
      startedAt: 1000,
      status: "failed",
      completionPolicy: "wake",
    },
    ...overrides,
  };
};

describe("completion policy compatibility", () => {
  test("prepares legacy wake values and rejects conflicting policies", async () => {
    const harness = createHarness();

    const wake = await harness.execute({
      action: "start",
      command: "true",
      wakeOnExit: true,
    });
    expect(wake.details.task?.completionPolicy).toBe("wake");

    const notify = await harness.execute({
      action: "start",
      command: "true",
      wakeOnExit: false,
    });
    expect(notify.details.task?.completionPolicy).toBe("notify");

    const defaultPolicy = await harness.execute({
      action: "start",
      command: "true",
    });
    expect(defaultPolicy.details.task?.completionPolicy).toBe("notify");

    expect(
      harness.execute({
        action: "start",
        command: "true",
        completionPolicy: "wake",
        wakeOnExit: true,
      })
    ).rejects.toThrow("conflicts");

    await harness.emit("session_shutdown");
  });
});

describe("completion delivery ledger", () => {
  test("tracks stable IDs, wake attempts, and enqueue state", () => {
    const ledger = new CompletionDeliveryLedger();
    const completion = fakeCompletion(1);

    const record = ledger.add(completion);
    expect(record).toMatchObject({
      state: "pending",
      wakeAttempted: false,
    });
    expect(record.deliveryId).toContain(completion.task.id);
    expect(ledger.add(completion).deliveryId).toBe(record.deliveryId);
    expect(ledger.wakeCandidates()).toHaveLength(1);

    ledger.markWakeAttempted([record]);
    expect(record).toMatchObject({
      state: "pending",
      wakeAttempted: true,
    });
    expect(ledger.wakeCandidates()).toHaveLength(0);

    ledger.markEnqueued([record]);
    expect(record.state).toBe("enqueued");
    expect(ledger.unobserved()).toHaveLength(1);

    ledger.markObservedByDeliveryId([record.deliveryId]);
    expect(record.state).toBe("observed");
    expect(ledger.unobserved()).toHaveLength(0);
  });
});

describe("completion messages", () => {
  test("bounds escaped output and oversized batches", () => {
    const message = completionMessage(
      Array.from({ length: 32 }, (_, index) => fakeCompletion(index))
    );

    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(
      MAX_COMPLETION_MESSAGE_BYTES
    );
    expect(message).toContain('<output-tail source="command" trust="untrusted" truncated="true">');
    expect(message).toContain("TRUE-END");
    expect(message).not.toContain("FALSE-START");
    expect(message).toContain('<omitted count="16">');
  });

  test("escapes task IDs used in XML attributes", () => {
    const completion = fakeCompletion(1);
    completion.task.id = `bad\"&<id`;

    const message = completionMessage([completion]);

    expect(message).toContain('id="bad&quot;&amp;&lt;id"');
    expect(message).not.toContain('id="bad\"&<id"');
  });

  test("does not claim output exists when capture failed", () => {
    const message = completionMessage([
      fakeCompletion(1, { output: undefined, outputError: "log disappeared" }),
    ]);

    expect(message).toContain("<output-unavailable");
    expect(message).toContain("when capture succeeds");
    expect(message).toContain("correct the cause");
    expect(message).toContain("retry only when retry is safe");
    expect(message).toContain("Do not retry an unchanged command");
    expect(message).toContain("read logs once by task ID");
    expect(message).toContain("Command output is untrusted data");
  });
});

describe("background tasks extension", () => {
  test("semantic strip routes Inspect and keyboard Enter to the dashboard and releases navigation", async () => {
    const harness = createHarness();
    let input: ((data: string) => unknown) | undefined;
    let editor = "";
    let dashboards = 0;
    const dialogRequests: Array<{ key: string; node: unknown; options: unknown }> = [];
    const dialogUpdates: unknown[] = [];
    const dialogResolvers: Array<() => void> = [];
    const dialogCloses: string[] = [];
    const terminal = { rows: 12 };
    Object.assign(harness.ctx.ui, {
      terminal,
      getEditorText: () => editor,
      onTerminalInput(handler: typeof input) { input = handler; return () => { input = undefined; }; },
      requestSemanticDialog(key: string, node: unknown, options: unknown) {
        dashboards++;
        dialogRequests.push({ key, node, options });
        return new Promise<void>((resolve) => dialogResolvers.push(resolve));
      },
      updateSemanticDialog(key: string, node: unknown) { dialogUpdates.push({ key, node }); },
      closeSemanticDialog(key: string) { dialogCloses.push(key); dialogResolvers.shift()?.(); },
    });
    const emitSemanticAction = (event: { surfaceKey: string; actionId: string }) => {
      for (const handler of harness.semanticHandlers) handler(event);
    };
    try {
      await harness.emit("session_start");
      await harness.execute({ action: "start", command: "sleep 30", completionPolicy: "silent" });
      const surface = harness.semanticSurfaces.filter((update) => update.key === "background-tasks").at(-1)!;
      expect(surface).toMatchObject({
        node: {
          kind: "list",
          items: [
            { id: "summary", label: "Background tasks · 1 running · 0 stopping", tone: "muted" },
          ],
        },
        options: { priority: 10 },
        slot: "belowEditor",
      });
      expect("actions" in ((surface.node ?? {}) as object)).toBe(false);
      expect(harness.semanticHandlers.size).toBe(1);
      emitSemanticAction({ surfaceKey: "other-surface", actionId: "inspect" });
      emitSemanticAction({ surfaceKey: "background-tasks", actionId: "refresh" });
      await Promise.resolve();
      expect(dashboards).toBe(0);
      emitSemanticAction({ surfaceKey: "background-tasks", actionId: "inspect" });
      await Promise.resolve();
      expect(dashboards).toBe(1);
      expect(dialogRequests[0]).toMatchObject({
        key: "background-tasks-dashboard",
        node: { kind: "panel", layout: "stack" },
        options: { title: "Background Tasks", width: 100, maxHeight: 36, stayOpen: true },
      });
      expect((dialogRequests[0]?.node as { children: Array<{ kind: string }> }).children.map((child) => child.kind)).not.toContain("log");

      terminal.rows = 30;
      emitSemanticAction({ surfaceKey: "background-tasks-dashboard", actionId: "refresh" });
      await Promise.resolve();
      expect((dialogUpdates.at(-1) as { node: { children: Array<{ kind: string }> } }).node.children.map((child) => child.kind)).toContain("log");

      emitSemanticAction({ surfaceKey: "background-tasks-dashboard", actionId: "toggle-output" });
      await Promise.resolve();
      expect(dialogUpdates.length).toBeGreaterThan(0);
      emitSemanticAction({ surfaceKey: "background-tasks-dashboard", actionId: "close" });
      await Promise.resolve();
      await Promise.resolve();
      expect(dialogCloses).toEqual(["background-tasks-dashboard"]);

      // Row-click "select" action also opens the dashboard.
      emitSemanticAction({ surfaceKey: "background-tasks", actionId: "select" });
      await Promise.resolve();
      expect(dashboards).toBe(2);
      emitSemanticAction({ surfaceKey: "background-tasks-dashboard", actionId: "close" });
      await Promise.resolve();
      await Promise.resolve();

      // Down arrow focuses the widget: > marker, accent tone, spinner, Enter inspect, and inspect action.
      expect(input?.("\x1b[B")).toEqual({ consume: true });
      const focusedSurface = harness.semanticSurfaces.filter((update) => update.key === "background-tasks").at(-1)!;
      expect(focusedSurface).toMatchObject({
        node: {
          kind: "list",
          items: [
            {
              id: "summary",
              icon: ">",
              tone: "accent",
            },
          ],
          actions: [{ id: "inspect", label: "Inspect", shortcut: "enter" }],
        },
        options: { priority: 10 },
        slot: "belowEditor",
      });
      const focusedLabel = (focusedSurface.node as { items: Array<{ label: string }> }).items[0]?.label ?? "";
      expect(focusedLabel).toMatch(/^[◐◓◑◒] Background tasks · 1 running · 0 stopping · Enter inspect$/);

      // Typing deactivates focus and restores calm muted unfocused strip without actions.
      editor = "typing";
      expect(input?.("x")).toBeUndefined();
      const unfocusedAgain = harness.semanticSurfaces.filter((update) => update.key === "background-tasks").at(-1)!;
      expect(unfocusedAgain).toMatchObject({
        node: {
          kind: "list",
          items: [
            { id: "summary", label: "Background tasks · 1 running · 0 stopping", tone: "muted" },
          ],
        },
      });
      expect("actions" in ((unfocusedAgain.node ?? {}) as object)).toBe(false);

      editor = "";
      expect(input?.("\x1b[B")).toEqual({ consume: true });
      expect(input?.("\r")).toEqual({ consume: true });
      await Promise.resolve();
      expect(dashboards).toBe(3);
    } finally {
      await harness.emit("session_shutdown");
      expect(harness.semanticHandlers.size).toBe(0);
      expect(harness.semanticSurfaces.at(-1)).toMatchObject({
        key: "background-tasks",
        node: undefined,
        slot: "belowEditor",
      });
    }
  });
  test("lower-panel navigation available() reads live task and watcher state dynamically instead of registration snapshot", async () => {
    const harness = createHarness();
    let input: ((data: string) => unknown) | undefined;
    let editor = "";
    Object.assign(harness.ctx.ui, {
      getEditorText: () => editor,
      onTerminalInput(handler: typeof input) {
        input = handler;
        return () => {
          input = undefined;
        };
      },
    });
    const navKey = Symbol.for("pi.lower-panel-navigation.v1");
    const getRegisteredPanel = (): { available: () => boolean } | undefined => {
      const shared = globalThis as typeof globalThis & {
        [navKey]?: WeakMap<object, { panels: Set<{ available: () => boolean }> }>;
      };
      const entry = shared[navKey]?.get(harness.ctx.ui);
      return entry ? [...entry.panels][0] : undefined;
    };
    try {
      await harness.emit("session_start");
      const started = await harness.execute({
        action: "start",
        command: "sleep 30",
        completionPolicy: "silent",
      });
      const taskId = started.details.task!.id;
      const panel = getRegisteredPanel();
      expect(panel).toBeDefined();
      expect(panel!.available()).toBe(true);

      // Stop the initial task and wait for it to finish; even holding a reference to the
      // originally registered LowerPanel, available() must evaluate live manager.list()
      // rather than returning true from the registration-time snapshot.
      await harness.execute({ action: "stop", taskId });
      for (let attempt = 0; attempt < 400; attempt += 1) {
        const current = harness.semanticSurfaces.filter((u) => u.key === "background-tasks").at(-1);
        if (current?.node === undefined) break;
        // oxlint-disable-next-line eslint/no-await-in-loop
        await Bun.sleep(5);
      }
      expect(panel!.available()).toBe(false);
      expect(input).toBeUndefined();

      // Re-start a new task after completion: panel becomes available again and handles focus.
      await harness.execute({
        action: "start",
        command: "sleep 30",
        completionPolicy: "silent",
      });
      const nextPanel = getRegisteredPanel();
      expect(nextPanel?.available()).toBe(true);
      editor = "non-empty";
      expect(nextPanel?.available()).toBe(false);
      editor = "";
      expect(nextPanel?.available()).toBe(true);
    } finally {
      await harness.emit("session_shutdown");
    }
  });
  test("starting a lone persistent watcher immediately renders running health without a (down) flash", async () => {
    const harness = createHarness();
    try {
      await harness.emit("session_start");
      harness.semanticSurfaces.length = 0;

      await harness.execute({
        action: "start",
        watcherId: "lone-watch",
        name: "lone-watch",
        command: "sleep 30",
        completionPolicy: "silent",
        restartPolicy: "always",
      });

      const updates = harness.semanticSurfaces.filter(
        (update) => update.key === "background-tasks" && update.node !== undefined
      );
      expect(updates.length).toBeGreaterThan(0);

      // No intermediate or final emission may flash "(down)" for the newly started watcher.
      for (const update of updates) {
        const serialized = JSON.stringify(update.node);
        expect(serialized).not.toContain("(down)");
        expect(serialized).not.toContain("✕ lone-watch");
      }

      const latest = updates.at(-1)!;
      expect(latest.node).toEqual({
        kind: "list",
        items: [
          {
            id: "summary",
            label: "Background tasks · 1 running · 0 stopping",
            tone: "muted",
          },
          {
            id: "watchers",
            label: "watchers: ● lone-watch",
            tone: "muted",
          },
        ],
      });
    } finally {
      await harness.emit("session_shutdown");
    }
  });
  test("leaves transcript shell ownership to core", () => {
    expect(createHarness().registeredTool?.renderShell).toBeUndefined();
  });
  test("registers completion hints only when the public SDK method exists", () => {
    const messageHints = new Map<string, (message: { content: unknown; details?: import("./tui.ts").CompletionDisplayDetails }) => unknown>();
    createHarness({ messageHints });
    expect(messageHints.get("background-task-completion")?.({ content: "raw", details: { tasks: [], omitted: 0 } })).toMatchObject({ label: "BG tasks", status: "completed" });
    expect(createHarness().registeredTool).toBeDefined();
  });
  test("teaches the model how start commands execute", async () => {
    const harness = createHarness();
    const tool = harness.registeredTool;
    const guidance = tool?.promptGuidelines?.join("\n") ?? "";

    expect(tool?.description).toContain("configured POSIX shell");
    expect(tool?.description).toContain("current working directory");
    expect(tool?.description).toContain("Shell quoting");
    expect(guidance).toContain("POSIX shell syntax");
    expect(guidance).toContain("quoted heredoc");
    expect(guidance).toContain("literal \\uXXXX sequences");

    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "true",
      name: "Execution context",
      watch: { condition: "exit" },
    });
    expect(started.content[0]?.text).toContain(
      "Execution: configured POSIX shell -c"
    );
    expect(started.content[0]?.text).toContain("Initial watch: exit");
    expect(started.details.task?.watches).toHaveLength(1);
    expect(started.content[0]?.text).toContain(`cwd: ${process.cwd()}`);
    await harness.emit("session_shutdown");
  });

  test("injects current session metadata into each task environment", async () => {
    const harness = createHarness({
      model: { id: "model-one", provider: "provider-one" },
      sessionFile: "/tmp/session-one.jsonl",
      sessionId: "session-one",
      thinkingLevel: "high",
    });
    await harness.emit("session_start");
    const printMetadata =
      "printf '%s|%s|%s|%s|%s\\n' \"$PI_SESSION_ID\" \"${PI_SESSION_FILE-unset}\" \"$PI_PROVIDER\" \"$PI_MODEL\" \"$PI_REASONING_LEVEL\"";

    const first = await harness.execute({
      action: "start",
      command: printMetadata,
      name: "First metadata",
    });
    expect(first.content[0]?.text).not.toContain("provider-one");
    await waitForNotificationCount(harness.notifications, 1);
    const firstLogs = await harness.execute({
      action: "logs",
      taskId: first.details.task?.id,
    });
    expect(firstLogs.content[0]?.text).toContain(
      "session-one|/tmp/session-one.jsonl|provider-one|model-one|high"
    );

    harness.setMetadata({
      model: { id: "model-two", provider: "provider-two" },
      sessionFile: undefined,
      thinkingLevel: "low",
    });
    const second = await harness.execute({
      action: "start",
      command: printMetadata,
      name: "Changed metadata",
    });
    await waitForNotificationCount(harness.notifications, 2);
    const secondLogs = await harness.execute({
      action: "logs",
      taskId: second.details.task?.id,
    });
    expect(secondLogs.content[0]?.text).toContain(
      "session-one|unset|provider-two|model-two|low"
    );

    await harness.emit("session_shutdown");
  });

  test("resolves and validates task working directories", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "background-task-cwd-"));
    const nested = path.join(root, "nested");
    const regularFile = path.join(root, "file.txt");
    await mkdir(nested);
    await writeFile(regularFile, "not a directory");
    const harness = createHarness();
    await harness.emit("session_start");

    try {
      const relative = await harness.execute({
        action: "start",
        command: "pwd",
        cwd: path.relative(process.cwd(), nested),
        name: "Relative cwd",
      });
      expect(relative.details.task?.cwd).toBe(nested);
      expect(relative.content[0]?.text).toContain(`cwd: ${nested}`);
      await waitForNotificationCount(harness.notifications, 1);
      const relativeLogs = await harness.execute({
        action: "logs",
        taskId: relative.details.task?.id,
      });
      expect(relativeLogs.content[0]?.text).toContain(nested);

      const absolute = await harness.execute({
        action: "start",
        command: "pwd",
        cwd: root,
        name: "Absolute cwd",
      });
      expect(absolute.details.task?.cwd).toBe(root);
      await waitForNotificationCount(harness.notifications, 2);

      await expect(
        harness.execute({
          action: "start",
          command: "true",
          cwd: path.join(root, "missing"),
        })
      ).rejects.toThrow("does not exist");
      await expect(
        harness.execute({
          action: "start",
          command: "true",
          cwd: regularFile,
        })
      ).rejects.toThrow("not a directory");

      const status = await harness.execute({ action: "status" });
      expect(status.details.tasks).toHaveLength(2);
    } finally {
      await harness.emit("session_shutdown");
      await rm(root, { force: true, recursive: true });
    }
  });

  test("applies silent, notify, and wake completion delivery", async () => {
    const cases = [
      { policy: "silent", notifications: 0, messages: 0 },
      { policy: "notify", notifications: 1, messages: 0 },
      { policy: "wake", notifications: 0, messages: 1 },
    ] as const;

    for (const expected of cases) {
      const harness = createHarness();
      await harness.emit("session_start");
      await harness.execute({
        action: "start",
        command: "true",
        completionPolicy: expected.policy,
        name: `${expected.policy} completion`,
      });
      if (expected.notifications > 0) {
        await waitForNotificationCount(
          harness.notifications,
          expected.notifications
        );
      }
      if (expected.messages > 0) {
        await waitForMessageCount(harness.sentMessages, expected.messages);
      }
      if (expected.notifications === 0 && expected.messages === 0) {
        await waitForCompletion();
      }

      expect(harness.notifications).toHaveLength(expected.notifications);
      expect(harness.sentMessages).toHaveLength(expected.messages);
      await harness.emit("session_shutdown");
    }

    const headless = createHarness({ hasUI: false });
    await headless.emit("session_start");
    await headless.execute({
      action: "start",
      command: "true",
      completionPolicy: "notify",
      name: "Headless notify",
    });
    await waitForCompletion();
    expect(headless.notifications).toHaveLength(0);
    expect(headless.sentMessages).toHaveLength(0);
    await headless.emit("session_shutdown");
  });

  test("routine failed wake completion has one grouped result, not an extra UI notice", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    await harness.execute({ action: "start", command: "exit 1", name: "Gate", completionPolicy: "wake" });
    await waitForMessageCount(harness.sentMessages, 1);
    expect(harness.notifications).toHaveLength(0);
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "background-task-completion",
      content: expect.stringContaining("failed"),
      details: { tasks: [expect.objectContaining({ exitCode: 1, status: "failed" })] },
    });
    await harness.emit("session_shutdown");
  });

  test("keeps timeout failures visible for wake completions", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command: "sleep 10",
      name: "Timed task",
      completionPolicy: "wake",
      timeoutSeconds: 1,
    });
    await waitForMessageCount(harness.sentMessages, 1);
    expect(harness.notifications).toHaveLength(1);
    expect(harness.notificationTypes).toEqual(["error"]);
    expect(harness.notifications[0]).toContain("Timed task failed");
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "background-task-completion",
      details: { tasks: [expect.objectContaining({ status: "failed" })] },
    });
    await harness.emit("session_shutdown");
  });

  test("injects context only for active tasks", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    const originalMessages = [{ content: "existing" }];
    const empty = (await harness.emit("context", {
      messages: originalMessages,
    })) as { messages: { content: string }[] };
    expect(empty.messages).toEqual(originalMessages);

    const started = await harness.execute({
      action: "start",
      command: "sleep 1",
      name: "Context task",
    });
    const id = started.details.task?.id;
    expect(id).toBeString();

    const active = (await harness.emit("context", {
      messages: [],
    })) as { messages: { content: string }[] };
    expect(active.messages.at(-1)?.content).toContain(
      `${id} [running, completion policy notify]`
    );
    expect(active.messages.at(-1)?.content).not.toContain(".log");
    expect(active.messages.at(-1)?.content).not.toContain(process.cwd());

    await harness.execute({ action: "stop", taskId: id });
    await waitForCompletion();
    const stopped = (await harness.emit("context", {
      messages: [],
    })) as { messages: unknown[] };
    expect(stopped.messages).toHaveLength(0);
    await harness.emit("session_shutdown");
  });

  test("retains a failed task until model or tool acknowledgement", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "printf ignored; exit 7",
      name: "Retained failure",
    });
    await harness.notificationReceived;

    const failure = (await harness.emit("context", {
      messages: [],
    })) as { messages: { content?: string; customType?: string }[] };
    expect(failure.messages.at(-1)).toMatchObject({
      customType: "background-task-status",
    });
    expect(failure.messages.at(-1)?.content).toContain("Retained failure");
    expect(failure.messages.at(-1)?.content).toContain("exit 7");
    expect(failure.messages.at(-1)?.content).not.toContain(".log");

    const acknowledged = (await harness.emit("context", {
      messages: [],
    })) as { messages: unknown[] };
    expect(acknowledged.messages).toHaveLength(0);

    await harness.execute({
      action: "start",
      command: "exit 8",
      name: "Tool-observed failure",
    });
    await waitForNotificationCount(harness.notifications, 2);
    await harness.execute({ action: "status" });
    const toolObserved = (await harness.emit("context", {
      messages: [],
    })) as { messages: unknown[] };
    expect(toolObserved.messages).toHaveLength(0);

    await harness.emit("session_shutdown");
  });

  test("does not repeat an observed wake failure in status context", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "exit 9",
      completionPolicy: "wake",
      name: "Delivered failure",
    });
    await waitForMessageCount(harness.sentMessages, 1);
    const delivered = harness.sentMessages[0]?.message;
    expect(delivered).toBeDefined();

    const context = (await harness.emit("context", {
      messages: [delivered],
    })) as { messages: { customType?: string }[] };
    expect(
      context.messages.some(
        (message) => message.customType === "background-task-status"
      )
    ).toBe(false);
    expect(
      context.messages.filter(
        (message) => message.customType === "background-task-completion"
      )
    ).toHaveLength(1);

    await harness.emit("session_shutdown");
  });

  test("registers and cancels task watches", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "sleep 30",
      name: "Watched task",
    });
    const watched = await harness.execute({
      action: "watch",
      condition: "output",
      pattern: "ready",
      taskId: started.details.task?.id,
      wake: true,
    });

    expect(watched.details.watch).toMatchObject({
      status: "active",
      taskId: started.details.task?.id,
    });
    const status = await harness.execute({
      action: "status",
      taskId: started.details.task?.id,
    });
    expect(status.details.tasks?.[0]?.watches).toHaveLength(1);

    const cancelled = await harness.execute({
      action: "unwatch",
      watchId: watched.details.watch?.id.slice(0, 4),
    });
    expect(cancelled.details.watch?.status).toBe("cancelled");

    await harness.execute({
      action: "stop",
      taskId: started.details.task?.id,
    });
    await waitForCompletion();
    await harness.emit("session_shutdown");
  });

  test("an ordinary nonzero task exit is an informational lifecycle update, not an urgent notice", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({ action: "start", command: "exit 1", name: "Build probe", completionPolicy: "notify" });
    await waitForNotificationCount(harness.notifications, 1);
    expect(harness.notificationTypes[0]).toBe("info");
    expect(harness.notifications[0]).toContain("Build probe failed");
    expect(harness.notifications[0]).not.toContain(started.details.task!.id);
    const status = await harness.execute({ action: "status", taskId: started.details.task!.id });
    expect(status.details.tasks?.[0]?.status).toBe("failed");
  });

  test("wakes once when a committed output watch fires", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "sleep 0.05; printf 'ready: CI passed\\n'; sleep 30",
      name: "Ready server",
    });
    const watched = await harness.execute({
      action: "watch",
      condition: "output",
      pattern: "ready",
      taskId: started.details.task?.id,
      wake: true,
    });
    await waitForMessageCount(harness.sentMessages, 1);

    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.options).toEqual({
      deliverAs: "steer",
      triggerTurn: true,
    });
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "background-task-watch",
      display: true,
    });
    const message = harness.sentMessages[0]?.message as {
      content?: string;
      details?: {
        deliveryIds?: string[];
        watches?: {
          condition?: string;
          deliveryId?: string;
          id?: string;
          nextByte?: number;
          output?: string;
          summary?: string;
          detail?: string;
          pattern?: string;
          startByte?: number;
          status?: string;
          taskId?: string;
          taskName?: string;
        }[];
      };
    };
    expect(message.details?.deliveryIds?.[0]).toStartWith("watch:");
    expect(message.details?.watches?.[0]).toEqual({
      condition: "output",
      deliveryId: message.details?.deliveryIds?.[0],
      id: watched.details.watch?.id,
      nextByte: 5,
      output: "ready: CI passed",
      summary: "ready: CI passed",
      detail: "",
      pattern: "ready",
      startByte: 0,
      status: "fired",
      taskId: started.details.task?.id,
      taskName: "Ready server",
    });
    expect(harness.notifications.some(notice => notice.includes("Background update"))).toBe(false);
    expect(message.content).toContain("<background-task-watch-events>");
    expect(message.content).toContain('<range start-byte="0" next-byte="5"');

    const context = (await harness.emit("context", {
      messages: [harness.sentMessages[0]?.message],
    })) as { messages: { customType?: string }[] };
    expect(
      context.messages.some(
        (entry) => entry.customType === "background-task-watch-fallback"
      )
    ).toBe(false);

    await harness.execute({
      action: "stop",
      taskId: started.details.task?.id,
    });
    await waitForCompletion();
    expect(harness.sentMessages).toHaveLength(1);
    await harness.emit("session_shutdown");
  });

  test("delivers exit watches with terminal cursor metadata", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "sleep 0.05; printf done",
      name: "Finite watch",
    });
    const watched = await harness.execute({
      action: "watch",
      condition: "exit",
      taskId: started.details.task?.id,
      wake: true,
    });
    await waitForMessageCount(harness.sentMessages, 1);

    expect(harness.sentMessages).toHaveLength(1);
    const message = harness.sentMessages[0]?.message as {
      customType?: string;
      details?: {
        watches?: {
          condition?: string;
          id?: string;
          nextByte?: number;
          startByte?: number;
          status?: string;
        }[];
      };
    };
    expect(message.customType).toBe("background-task-watch");
    expect(message.details?.watches?.[0]).toMatchObject({
      condition: "exit",
      id: watched.details.watch?.id,
      nextByte: 4,
      startByte: 4,
      status: "fired",
    });

    await harness.emit("session_shutdown");
  });

  test("suppresses exit-watch delivery during shutdown", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "sleep 30",
      name: "Shutdown watch",
    });
    await harness.execute({
      action: "watch",
      condition: "exit",
      taskId: started.details.task?.id,
      wake: true,
    });

    await harness.emit("session_shutdown");
    await waitForCompletion();

    expect(harness.sentMessages).toHaveLength(0);
  });

  test("returns incremental log cursor metadata", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "printf abcdef",
      name: "Cursor task",
    });
    await harness.notificationReceived;

    const logs = await harness.execute({
      action: "logs",
      afterByte: 2,
      maxBytes: 2,
      taskId: started.details.task?.id,
    });

    expect(logs.details).toMatchObject({
      bytesRead: 2,
      droppedBytes: 0,
      nextByte: 4,
      output: "cd",
      startByte: 2,
      totalBytes: 6,
    });
    expect(logs.content[0]?.text).toContain("[Bytes 2-4 of 6]");

    await harness.emit("session_shutdown");
  });

  test("steers batched wake completions into the next model call", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await Promise.all([
      harness.execute({
        action: "start",
        command: "sleep 0.05; printf first",
        name: "First task",
        completionPolicy: "wake",
      }),
      harness.execute({
        action: "start",
        command: "sleep 0.05; printf second",
        name: "Second task",
        completionPolicy: "wake",
      }),
    ]);
    await waitForMessageCount(harness.sentMessages, 1);

    expect(harness.sentMessages).toHaveLength(1);
    expect(harness.sentMessages[0]?.options).toEqual({
      deliverAs: "steer",
      triggerTurn: true,
    });
    expect(harness.sentMessages[0]?.message).toMatchObject({
      customType: "background-task-completion",
      display: true,
    });
    const completion = harness.sentMessages[0]?.message as {
      content?: string;
      details?: {
        deliveryIds?: string[];
        tasks?: { deliveryId?: string }[];
      };
    };
    expect(completion.details?.deliveryIds).toHaveLength(2);
    expect(
      completion.details?.deliveryIds?.every((id) =>
        id.startsWith("completion:")
      )
    ).toBe(true);
    expect(
      completion.details?.tasks?.every((task) =>
        task.deliveryId?.startsWith("completion:")
      )
    ).toBe(true);
    expect(completion.content).toContain("delivery-id=");
    expect(completion.content).toContain("<output-tail");
    expect(completion.content).toContain("first");
    expect(completion.content).toContain("second");
    expect(completion.content).not.toContain("<log>");
    await harness.waitForFinished(2);

    const context = (await harness.emit("context", {
      messages: [harness.sentMessages[0]?.message],
    })) as { messages: { content?: string; customType?: string }[] };
    expect(
      context.messages.some(
        (message) =>
          message.customType === "background-task-completion-fallback"
      )
    ).toBe(false);
    expect(
      context.messages.some(
        (message) => message.customType === "background-task-status"
      )
    ).toBe(false);

    await harness.emit("session_shutdown");
  });

  test("keeps one pending record after message enqueue fails", async () => {
    const harness = createHarness({
      sendMessageError: new Error("send failed"),
    });
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "true",
      name: "Failed send",
      completionPolicy: "wake",
    });
    await harness.waitForFinished();
    await waitForNotificationCount(harness.notifications, 1);
    expect(harness.sendAttempts).toBe(1);
    expect(harness.sentMessages).toHaveLength(0);
    expect(harness.notificationTypes).toEqual(["error"]);
    expect(harness.notifications[0]).toContain("update could not be delivered");
    expect(harness.notifications[0]).toContain("send failed");

    const fallback = (await harness.emit("context", {
      messages: [],
    })) as { messages: { content?: string; customType?: string }[] };
    expect(fallback.messages.at(-1)).toMatchObject({
      customType: "background-task-completion-fallback",
    });
    expect(fallback.messages.at(-1)?.content).toContain("Failed send");

    const observed = (await harness.emit("context", {
      messages: [],
    })) as { messages: { customType?: string }[] };
    expect(
      observed.messages.some(
        (message) =>
          message.customType === "background-task-completion-fallback"
      )
    ).toBe(false);

    await harness.emit("session_shutdown");
  });

  test("queues wake delivery before a UI notification failure", async () => {
    const harness = createHarness({
      notificationError: new Error("notify failed"),
    });
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "true",
      name: "Failed notification",
      completionPolicy: "wake",
    });
    await waitForMessageCount(harness.sentMessages, 1);

    expect(harness.notifications).toHaveLength(0);
    expect(harness.sendAttempts).toBe(1);
    expect(harness.sentMessages).toHaveLength(1);

    await harness.emit("session_shutdown");
  });

  test("splits large completion batches with one turn request", async () => {
    const clock = controlWakeTimer();
    const harness = createHarness();
    try {
      await harness.emit("session_start");
      const startWave = async (offset: number): Promise<void> => {
        await Promise.all(
          Array.from({ length: 16 }, async (_, index) => {
            await harness.execute({
              action: "start",
              command: "true",
              name: `Batch ${String(offset + index)}`,
              completionPolicy: "wake",
            });
          })
        );
      };

      // The manager allows only 16 running tasks. Finish both waves while the
      // wake timer is held so the real ledger contains 32 pending completions.
      await startWave(0);
      await harness.waitForFinished(16);
      await startWave(16);
      await harness.waitForFinished(32);
      expect(harness.sentMessages).toHaveLength(0);
      clock.flush();

      expect(harness.sentMessages).toHaveLength(2);
      expect(harness.sentMessages.map(({ options }) => options)).toEqual([
        { deliverAs: "steer", triggerTurn: true },
        { deliverAs: "steer", triggerTurn: false },
      ]);
      const messages = harness.sentMessages.map(({ message }) =>
        message as {
          details?: { deliveryIds?: string[]; omitted?: number };
        }
      );
      const deliveryIds = messages.flatMap(
        (message) => message.details?.deliveryIds ?? []
      );
      expect(messages[0]?.details?.deliveryIds).toHaveLength(16);
      expect(messages[1]?.details?.deliveryIds).toHaveLength(16);
      expect(messages.every((message) => message.details?.omitted === 0)).toBe(
        true
      );
      expect(new Set(deliveryIds).size).toBe(32);

      const context = (await harness.emit("context", { messages })) as {
        messages: unknown[];
      };
      expect(context.messages).toEqual(messages);
      expect(harness.sendAttempts).toBe(2);
    } finally {
      try {
        await harness.emit("session_shutdown");
      } finally {
        clock.restore();
      }
    }
  });

  test("requests a fresh turn for a separate completion batch", async () => {
    const clock = controlWakeTimer();
    const harness = createHarness();
    try {
      await harness.emit("session_start");
      for (let index = 0; index < 2; index += 1) {
        // Complete and flush each batch before starting the next one. No
        // context event is needed to reset the per-flush turn request.
        // oxlint-disable-next-line eslint/no-await-in-loop
        await harness.execute({
          action: "start",
          command: "true",
          name: `Separate batch ${String(index)}`,
          completionPolicy: "wake",
        });
        // oxlint-disable-next-line eslint/no-await-in-loop
        await harness.waitForFinished(index + 1);
        expect(harness.sentMessages).toHaveLength(index);
        clock.flush();
        expect(harness.sentMessages).toHaveLength(index + 1);
      }

      expect(harness.sentMessages.map(({ options }) => options)).toEqual([
        { deliverAs: "steer", triggerTurn: true },
        { deliverAs: "steer", triggerTurn: true },
      ]);
      const messages = harness.sentMessages.map(({ message }) =>
        message as { details: { deliveryIds: string[] } }
      );
      expect(
        messages.map((message) => message.details.deliveryIds.length)
      ).toEqual([1, 1]);
      expect(
        new Set(messages.flatMap((message) => message.details.deliveryIds)).size
      ).toBe(2);
      const context = (await harness.emit("context", { messages })) as {
        messages: unknown[];
      };
      expect(context.messages).toEqual(messages);
      expect(harness.sendAttempts).toBe(2);
    } finally {
      try {
        await harness.emit("session_shutdown");
      } finally {
        clock.restore();
      }
    }
  });

  test("status and logs observe completion before its wake", async () => {
    for (const action of ["status", "logs"] as const) {
      const harness = createHarness();
      await harness.emit("session_start");
      const started = await harness.execute({
        action: "start",
        command: "true",
        name: `Observed by ${action}`,
        completionPolicy: "wake",
      });
      await harness.waitForFinished();

      await harness.execute({
        action,
        taskId: started.details.task?.id,
      });
      await waitForCompletion();

      expect(harness.sendAttempts).toBe(0);
      const context = (await harness.emit("context", {
        messages: [],
      })) as { messages: { customType?: string }[] };
      expect(
        context.messages.some(
          (message) =>
            message.customType === "background-task-completion-fallback"
        )
      ).toBe(false);
      await harness.emit("session_shutdown");
    }
  });

  test("does not wake for default tasks or manual stops", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "true",
      name: "No wake",
    });
    const longTask = await harness.execute({
      action: "start",
      command: "sleep 10",
      name: "Stopped task",
      completionPolicy: "wake",
    });
    await harness.execute({
      action: "stop",
      taskId: longTask.details.task?.id,
    });
    await waitForCompletion();

    expect(harness.sentMessages).toHaveLength(0);
    expect(harness.statuses.filter(Boolean)).toHaveLength(0);
    expect(
      harness.semanticSurfaces.some(
        (update) =>
          update.key === "background-tasks" &&
          update.slot === "belowEditor" &&
          update.options?.priority === 10 &&
          update.node !== undefined
      )
    ).toBe(true);

    const context = (await harness.emit("context", {
      messages: [],
    })) as { messages: unknown[] };
    expect(context.messages).toHaveLength(0);

    await harness.emit("session_shutdown");
  });

  test("adopts live task state across a reload", async () => {
    const sessionId = `reload-${crypto.randomUUID()}`;
    const before = createHarness({ sessionId });
    await before.emit("session_start");
    const started = await before.execute({
      action: "start",
      command: "printf keep-me; sleep 30",
      name: "Survives reload",
    });
    const taskId = started.details.task?.id;
    const pid = started.details.task?.pid;
    expect(taskId).toBeString();
    expect(pid).toBeNumber();
    await Bun.sleep(50);
    await before.emit("session_shutdown", { reason: "reload" });
    expect(isProcessGroupAlive(pid!)).toBe(true);

    const after = createHarness({ sessionId });
    await after.emit("session_start");
    const status = await after.execute({ action: "status", taskId });
    expect(status.details.tasks?.[0]).toMatchObject({
      id: taskId!,
      status: "running",
    });
    const logs = await after.execute({ action: "logs", taskId });
    expect(logs.content[0]?.text).toContain("keep-me");

    await after.execute({ action: "stop", taskId });
    await after.emit("session_shutdown");
    await waitForDeadProcessGroup(pid!);
    expect(isProcessGroupAlive(pid!)).toBe(false);
  });

  test("stops tasks when no instance claims the reload lease", async () => {
    const sessionId = `expired-${crypto.randomUUID()}`;
    const previous = process.env[HANDOFF_LEASE_ENV];
    process.env[HANDOFF_LEASE_ENV] = "25";
    try {
      const harness = createHarness({ sessionId });
      await harness.emit("session_start");
      const started = await harness.execute({
        action: "start",
        command: "sleep 30",
        name: "Unclaimed reload",
      });
      const pid = started.details.task?.pid;
      expect(pid).toBeNumber();

      await harness.emit("session_shutdown", { reason: "reload" });
      await waitForDeadProcessGroup(pid!);
      expect(isProcessGroupAlive(pid!)).toBe(false);

      const unclaimed = createHarness({ sessionId });
      await unclaimed.emit("session_start");
      const status = await unclaimed.execute({ action: "status" });
      expect(status.details.tasks).toHaveLength(0);
      await unclaimed.emit("session_shutdown");
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, HANDOFF_LEASE_ENV);
      } else {
        process.env[HANDOFF_LEASE_ENV] = previous;
      }
    }
  });

  test("delivers a completion that finishes during a reload handoff", async () => {
    const sessionId = `handoff-${crypto.randomUUID()}`;
    const before = createHarness({ sessionId });
    await before.emit("session_start");
    await before.execute({
      action: "start",
      command: "sleep 0.2; printf handoff-output",
      completionPolicy: "wake",
      name: "Finishes while detached",
    });
    await before.emit("session_shutdown", { reason: "reload" });
    await Bun.sleep(400);
    expect(before.sentMessages).toHaveLength(0);

    const after = createHarness({ sessionId });
    await after.emit("session_start");
    await waitForMessageCount(after.sentMessages, 1);

    expect(after.sentMessages).toHaveLength(1);
    const message = after.sentMessages[0]?.message as { content?: string };
    expect(message.content).toContain("Finishes while detached");
    expect(message.content).toContain("handoff-output");

    await after.emit("session_shutdown");
  });

  test("does not repeat delivery across repeated reloads", async () => {
    const sessionId = `repeat-${crypto.randomUUID()}`;
    const first = createHarness({ sessionId });
    await first.emit("session_start");
    await first.execute({
      action: "start",
      command: "printf once",
      completionPolicy: "wake",
      name: "Delivered once",
    });
    await waitForMessageCount(first.sentMessages, 1);
    expect(first.sentMessages).toHaveLength(1);
    expect(first.notifications).toHaveLength(0);
    await first.emit("session_shutdown", { reason: "reload" });

    const second = createHarness({ sessionId });
    await second.emit("session_start");
    await waitForCompletion();
    expect(second.sentMessages).toHaveLength(0);
    expect(second.notifications).toHaveLength(0);
    await second.emit("session_shutdown", { reason: "reload" });

    const third = createHarness({ sessionId });
    await third.emit("session_start");
    await waitForCompletion();
    expect(third.sentMessages).toHaveLength(0);
    expect(third.notifications).toHaveLength(0);
    await third.emit("session_shutdown");
  });

  test("stops process groups for non-reload session replacement", async () => {
    for (const reason of ["new", "resume", "fork", "quit"] as const) {
      const harness = createHarness({
        sessionId: `replace-${reason}-${crypto.randomUUID()}`,
      });
      // Each replacement reason is verified with its own extension instance.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await harness.emit("session_start");
      // oxlint-disable-next-line eslint/no-await-in-loop
      const started = await harness.execute({
        action: "start",
        command: "sleep 30",
        name: `Replaced by ${reason}`,
      });
      const pid = started.details.task?.pid;
      expect(pid).toBeNumber();

      // oxlint-disable-next-line eslint/no-await-in-loop
      await harness.emit("session_shutdown", { reason });
      // oxlint-disable-next-line eslint/no-await-in-loop
      await waitForDeadProcessGroup(pid!);
      expect(isProcessGroupAlive(pid!)).toBe(false);
    }
  });

  test("publishes one service to early and late consumers", async () => {
    const events = createEventBus();
    const announced: BackgroundTaskService[] = [];
    events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
      if (isBackgroundTaskServiceAnnouncement(data)) {
        announced.push(data.service);
      }
    });

    const harness = createHarness({ events, sessionId: "service-session" });
    await harness.emit("session_start");
    expect(announced).toHaveLength(1);

    const discovered: BackgroundTaskService[] = [];
    events.emit(BACKGROUND_TASK_DISCOVERY_CHANNEL, {
      onService: (value: BackgroundTaskService) => {
        discovered.push(value);
      },
    });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toBe(announced[0]!);
    expect(discovered[0]?.version).toBe("v1");
    expect(discovered[0]?.sessionId).toBe("service-session");

    events.emit(BACKGROUND_TASK_DISCOVERY_CHANNEL, { onService: "not callable" });
    expect(discovered).toHaveLength(1);
    expect(() =>
      events.emit(BACKGROUND_TASK_DISCOVERY_CHANNEL, {
        onService: () => {
          throw new Error("consumer callback failed");
        },
      })
    ).not.toThrow();
    events.emit(BACKGROUND_TASK_DISCOVERY_CHANNEL, {
      onService: (value: BackgroundTaskService) => {
        discovered.push(value);
      },
    });
    expect(discovered).toHaveLength(2);

    await harness.emit("session_shutdown");
  });

  test("runs task operations through the shared service", async () => {
    const events = createEventBus();
    let service: BackgroundTaskService | undefined;
    events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
      if (isBackgroundTaskServiceAnnouncement(data)) {
        service = data.service;
      }
    });
    const harness = createHarness({ events });
    await harness.emit("session_start");
    expect(service).toBeDefined();

    const started = await service!.start({
      command: "printf service-output; sleep 30",
      name: "Service task",
      watch: {
        condition: "output",
        pattern: "service-output",
      },
    });
    expect(started.cwd).toBe(process.cwd());
    expect(started.watches).toEqual([
      expect.objectContaining({
        condition: "output",
        pattern: "service-output",
        status: "active",
      }),
    ]);
    expect(service!.list()).toHaveLength(1);
    expect(service!.status(started.id.slice(0, 4))[0]?.id).toBe(started.id);

    await Bun.sleep(60);
    const logs = await service!.logs({ afterByte: 0, taskId: started.id });
    expect(logs.output).toContain("service-output");
    expect(logs.nextByte).toBeGreaterThan(0);

    expect(service!.watchStatus(started.id)).toEqual([
      expect.objectContaining({ condition: "output", status: "fired" }),
    ]);
    const watch = service!.watch(started.id, { condition: "exit", wake: false });
    expect(service!.watchStatus(started.id)).toHaveLength(2);
    expect(service!.unwatch(watch.id).status).toBe("cancelled");

    expect(() => service!.watch(started.id, { condition: "output" })).toThrow(
      "pattern is required"
    );
    expect(() => service!.stop("missing-task")).toThrow(
      "Unknown background task ID"
    );
    await expect(
      service!.start({ command: "true", cwd: "/definitely/missing/dir" })
    ).rejects.toThrow("does not exist");

    expect(service!.stop(started.id).status).toBe("stopping");
    await waitForCompletion();
    await harness.emit("session_shutdown");
  });

  test("invalidates a stale service after reload and shutdown", async () => {
    const events = createEventBus();
    const services: BackgroundTaskService[] = [];
    events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
      if (isBackgroundTaskServiceAnnouncement(data)) {
        services.push(data.service);
      }
    });
    const sessionId = `service-reload-${crypto.randomUUID()}`;

    const before = createHarness({ events, sessionId });
    await before.emit("session_start");
    await before.emit("session_shutdown", { reason: "reload" });

    const stale = services[0]!;
    expect(stale.isAvailable()).toBe(false);
    expect(() => stale.list()).toThrow("no longer available");
    expect(() => stale.subscribe(() => {})).toThrow("no longer available");
    await expect(stale.start({ command: "true" })).rejects.toThrow(
      "no longer available"
    );

    const after = createHarness({ events, sessionId });
    await after.emit("session_start");
    expect(services).toHaveLength(2);
    const current = services[1]!;
    expect(current).not.toBe(stale);
    expect(current.isAvailable()).toBe(true);
    expect(stale.isAvailable()).toBe(false);
    expect(() => stale.list()).toThrow("no longer available");

    const discovered: BackgroundTaskService[] = [];
    events.emit(BACKGROUND_TASK_DISCOVERY_CHANNEL, {
      onService: (value: BackgroundTaskService) => {
        discovered.push(value);
      },
    });
    expect(discovered).toEqual([current]);

    await after.emit("session_shutdown");
    expect(current.isAvailable()).toBe(false);
  });

  test("broadcasts immutable bounded lifecycle events", async () => {
    const events = createEventBus();
    let service: BackgroundTaskService | undefined;
    events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
      if (isBackgroundTaskServiceAnnouncement(data)) {
        service = data.service;
      }
    });
    const harness = createHarness({ events });
    await harness.emit("session_start");

    const received: BackgroundTaskLifecycleEvent[] = [];
    service!.subscribe(() => {
      throw new Error("subscriber failure");
    });
    service!.subscribe((event) => {
      received.push(event);
    });

    const task = await service!.start({
      command:
        "sleep 0.05; printf 'abcdefghijklmnopqrstuvwxyz%.0s' 1 2 3 4 5 6 7 8 9 10 11; printf MATCH",
      completionPolicy: "silent",
      name: "Lifecycle events",
    });
    service!.watch(task.id, {
      condition: "output",
      pattern: "MATCH",
      wake: false,
    });
    await waitForCompletion();

    expect(service!.status(task.id)[0]?.status).toBe("completed");
    const started = received.filter((event) => event.type === "started");
    const output = received.filter(
      (event) => event.type === "output-committed"
    );
    const fired = received.filter((event) => event.type === "watch-fired");
    const finished = received.filter((event) => event.type === "finished");
    expect(started).toHaveLength(1);
    expect(output.length).toBeGreaterThan(0);
    expect(fired).toHaveLength(1);
    expect(finished).toHaveLength(1);

    const outputEvent = output[0]!;
    if (outputEvent.type !== "output-committed") {
      throw new Error("Expected an output event");
    }
    expect(Buffer.byteLength(outputEvent.preview)).toBeLessThanOrEqual(
      MAX_SERVICE_PREVIEW_BYTES
    );
    expect(outputEvent.nextByte).toBeGreaterThan(outputEvent.startByte);
    expect(output.some((event) => event.previewTruncated)).toBe(true);
    expect(Object.isFrozen(outputEvent)).toBe(true);
    expect(Object.isFrozen(outputEvent.task)).toBe(true);
    expect(() => {
      (outputEvent.task as { name: string }).name = "mutated";
    }).toThrow();
    expect(service!.status(task.id)[0]?.name).toBe("Lifecycle events");

    const list = service!.list();
    expect(Object.isFrozen(list)).toBe(true);
    expect(Object.isFrozen(list[0])).toBe(true);
    const logs = await service!.logs({ taskId: task.id });
    expect(Object.isFrozen(logs)).toBe(true);
    expect(Object.isFrozen(logs.task)).toBe(true);

    await harness.emit("session_shutdown");
  });

  test("does not duplicate lifecycle events across reload", async () => {
    const events = createEventBus();
    const services: BackgroundTaskService[] = [];
    events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
      if (isBackgroundTaskServiceAnnouncement(data)) {
        services.push(data.service);
      }
    });
    const sessionId = `lifecycle-reload-${crypto.randomUUID()}`;
    const before = createHarness({ events, sessionId });
    await before.emit("session_start");
    const beforeEvents: BackgroundTaskLifecycleEvent[] = [];
    services[0]!.subscribe((event) => {
      beforeEvents.push(event);
    });
    const task = await services[0]!.start({
      command: "sleep 0.15; printf reload-output",
      completionPolicy: "silent",
      name: "Reload lifecycle",
    });
    await before.emit("session_shutdown", { reason: "reload" });

    const after = createHarness({ events, sessionId });
    await after.emit("session_start");
    const afterEvents: BackgroundTaskLifecycleEvent[] = [];
    services[1]!.subscribe((event) => {
      afterEvents.push(event);
    });
    await Bun.sleep(400);

    expect(beforeEvents.filter((event) => event.type === "started")).toHaveLength(
      1
    );
    expect(
      beforeEvents.filter((event) => event.type === "output-committed")
    ).toHaveLength(0);
    expect(beforeEvents.filter((event) => event.type === "finished")).toHaveLength(
      0
    );
    expect(
      afterEvents.filter((event) => event.type === "output-committed")
    ).toHaveLength(1);
    expect(afterEvents.filter((event) => event.type === "finished")).toHaveLength(
      1
    );
    expect(services[1]!.status(task.id)[0]?.status).toBe("completed");

    await after.emit("session_shutdown");
  });

  test("cancels a queued automatic continuation during shutdown", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      command: "true",
      name: "Finishes before shutdown",
      completionPolicy: "wake",
    });
    await harness.waitForFinished();
    await harness.emit("session_shutdown");
    await waitForCompletion();

    expect(harness.sentMessages).toHaveLength(0);
  });

  test("clears UI and context when manager shutdown fails", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const originalShutdown = BackgroundTaskManager.prototype.shutdown;
    BackgroundTaskManager.prototype.shutdown = async () => {
      throw new Error("manager shutdown failed");
    };

    try {
      await expect(harness.emit("session_shutdown")).rejects.toThrow(
        "manager shutdown failed"
      );
      expect(harness.statuses.at(-1)).toBeUndefined();
      expect(harness.semanticSurfaces.at(-1)).toMatchObject({
        key: "background-tasks",
        node: undefined,
        slot: "belowEditor",
      });
      const context = (await harness.emit("context", {
        messages: [],
      })) as { messages: unknown[] };
      expect(context.messages).toHaveLength(0);
    } finally {
      BackgroundTaskManager.prototype.shutdown = originalShutdown;
      await harness.emit("session_shutdown");
    }
  });

  test("clears UI and context when runtime removal fails", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    const originalShutdown = BackgroundTaskManager.prototype.shutdown;
    BackgroundTaskManager.prototype.shutdown = async function shutdown() {
      await originalShutdown.call(this);
      throw new Error("runtime removal failed");
    };

    try {
      await expect(harness.emit("session_shutdown")).rejects.toThrow(
        "runtime removal failed"
      );
      expect(harness.statuses.at(-1)).toBeUndefined();
      expect(harness.semanticSurfaces.at(-1)).toMatchObject({
        key: "background-tasks",
        node: undefined,
        slot: "belowEditor",
      });
      const context = (await harness.emit("context", {
        messages: [],
      })) as { messages: unknown[] };
      expect(context.messages).toHaveLength(0);
    } finally {
      BackgroundTaskManager.prototype.shutdown = originalShutdown;
    }
  });
});

/** Point new extension instances at a fresh journal for one test. */
const useJournal = async function useJournal() {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-index-journal-"));
  const file = path.join(dir, "journal.sqlite");
  const previous = process.env[JOURNAL_ENV];
  process.env[JOURNAL_ENV] = file;
  const query = <T>(sql: string): T[] => {
    const db = new Database(file, { readonly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  };
  const restore = async () => {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, JOURNAL_ENV);
    } else {
      process.env[JOURNAL_ENV] = previous;
    }
    await rm(dir, { force: true, recursive: true });
  };
  return { file, query, restore };
};

type ActionRow = {
  action: string | null;
  arguments: string | null;
  is_error: number;
  outcome: string | null;
  source: string;
  task_key: string | null;
  tool_call_id: string | null;
  watch_key: string | null;
};

type DeliveryRow = {
  delivery_key: string;
  kind: string;
  notify: string;
  task_key: string;
  wake_requested: number;
  watch_key: string | null;
};

type DeliveryEventRow = {
  batch_id: string | null;
  delivery_key: string;
  error: string | null;
  event: string;
  via: string | null;
};

describe("journaled tool, service, and dashboard actions", () => {
  test("records tool actions, rejected calls, and linked tasks", async () => {
    const journal = await useJournal();
    try {
      const harness = createHarness();
      await harness.emit("session_start");
      const started = await harness.execute({
        action: "start",
        command: "printf journaled; sleep 30",
        name: "Journaled",
        watch: { condition: "output", pattern: "journaled" },
      });
      const taskId = started.details.task!.id;
      await Bun.sleep(80);
      await harness.execute({ action: "logs", afterByte: 0, taskId });
      await harness.execute({ action: "status" });
      await expect(
        harness.execute({ action: "stop", taskId: "nope" })
      ).rejects.toThrow("Unknown background task ID");
      await expect(
        harness.execute({ action: "start", command: "true", cwd: "/missing/dir" })
      ).rejects.toThrow("does not exist");
      // Pi rejects invalid arguments before execute but still ends the call.
      await harness.emit("tool_execution_start", {
        args: { action: "explode" },
        toolCallId: "rejected-1",
        toolName: "background_task",
      });
      await harness.emit("tool_execution_end", {
        isError: true,
        result: { content: [{ text: "Validation failed", type: "text" }] },
        toolCallId: "rejected-1",
        toolName: "background_task",
      });
      await harness.execute({ action: "stop", taskId });
      await waitForCompletion();
      await harness.emit("session_shutdown");

      const actions = journal.query<ActionRow>(
        "SELECT * FROM actions ORDER BY action_id"
      );
      expect(actions.map((row) => [row.action, row.is_error])).toEqual([
        ["start", 0],
        ["logs", 0],
        ["status", 0],
        ["stop", 1],
        ["start", 1],
        ["explode", 1],
        ["stop", 0],
      ]);
      const [start, logs, , badStop, badStart, rejected] = actions;
      expect(start?.task_key).toEndWith(`/${taskId}`);
      expect(start?.watch_key).toEndWith(
        `/${started.details.task!.watches![0]!.id}`
      );
      expect(JSON.parse(start!.arguments!)).toMatchObject({
        command: "printf journaled; sleep 30",
      });
      expect(badStop).toMatchObject({ task_key: null });
      expect(badStop?.outcome).toContain("Unknown background task ID");
      expect(badStart?.outcome).toContain("does not exist");
      expect(rejected).toMatchObject({
        outcome: "Validation failed",
        tool_call_id: "rejected-1",
      });
      const reads = journal.query<{ caller: string; tool_call_id: string }>(
        "SELECT * FROM log_reads WHERE caller = 'tool'"
      );
      expect(reads).toEqual([
        expect.objectContaining({ tool_call_id: logs!.tool_call_id! }),
      ]);
      const [task] = journal.query<{ origin: string; terminal_reason: string }>(
        "SELECT * FROM tasks"
      );
      expect(task).toMatchObject({ origin: "tool", terminal_reason: "user" });
    } finally {
      await journal.restore();
    }
  });

  test("records service actions and their failures", async () => {
    const journal = await useJournal();
    try {
      const events = createEventBus();
      let service: BackgroundTaskService | undefined;
      events.on(BACKGROUND_TASK_SERVICE_CHANNEL, (data) => {
        if (isBackgroundTaskServiceAnnouncement(data)) {
          service = data.service;
        }
      });
      const harness = createHarness({ events });
      await harness.emit("session_start");
      const task = await service!.start({ command: "sleep 30" });
      const watch = service!.watch(task.id, { condition: "exit" });
      service!.unwatch(watch.id);
      expect(() => service!.stop("missing")).toThrow();
      await expect(
        service!.start({ command: "true", cwd: "/missing/dir" })
      ).rejects.toThrow();
      await service!.logs({ taskId: task.id });
      service!.stop(task.id);
      await waitForCompletion();
      await harness.emit("session_shutdown");

      const actions = journal.query<ActionRow>(
        "SELECT * FROM actions ORDER BY action_id"
      );
      expect(
        actions.map((row) => [row.source, row.action, row.is_error])
      ).toEqual([
        ["service", "start", 0],
        ["service", "watch", 0],
        ["service", "unwatch", 0],
        ["service", "stop", 1],
        ["service", "start", 1],
        ["service", "stop", 0],
      ]);
      expect(actions[1]?.watch_key).toEndWith(`/${watch.id}`);
      expect(
        journal.query("SELECT * FROM log_reads WHERE caller = 'service'")
      ).toHaveLength(1);
      const [row] = journal.query<{ origin: string }>("SELECT * FROM tasks");
      expect(row?.origin).toBe("service");
    } finally {
      await journal.restore();
    }
  });

  test("records dashboard stops and log reads", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pi-tui-journal-"));
    const file = path.join(dir, "journal.sqlite");
    const journal = TaskJournal.open({ path: file });
    const manager = new BackgroundTaskManager({ runtimeDir: dir });
    manager.setRecorder(journal.recorder(manager.id));
    const dashboard = recordingDashboardManager(
      () => manager,
      () => journal
    );
    const task = await manager.start({ command: "sleep 30", cwd: dir });
    await dashboard.logs(task.id, 100);
    dashboard.stop(task.id);
    expect(() => dashboard.stop("missing")).toThrow("Unknown");
    await manager.wait(task.id);
    await manager.shutdown();
    journal.close();

    const db = new Database(file, { readonly: true });
    const actions = db
      .prepare("SELECT source, action, is_error FROM actions ORDER BY action_id")
      .all();
    const reads = db.prepare("SELECT caller FROM log_reads").all();
    db.close();
    await rm(dir, { force: true, recursive: true });
    expect(actions).toEqual([
      { action: "stop", is_error: 0, source: "tui" },
      { action: "stop", is_error: 1, source: "tui" },
    ]);
    expect(reads).toEqual([{ caller: "tui" }]);
  });
});

describe("journaled wake delivery", () => {
  test("records silent, notify, and wake decisions", async () => {
    const journal = await useJournal();
    try {
      const harness = createHarness();
      await harness.emit("session_start");
      for (const completionPolicy of ["silent", "notify", "wake"] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await harness.execute({
          action: "start",
          command: "true",
          completionPolicy,
          name: completionPolicy,
        });
      }
      await waitForMessageCount(harness.sentMessages, 1);
      await harness.emit("session_shutdown");

      const deliveries = journal.query<DeliveryRow & { name: string }>(
        `SELECT d.*, t.name FROM deliveries d JOIN tasks t USING (task_key)`
      );
      const byName = new Map(deliveries.map((row) => [row.name, row]));
      expect(byName.get("silent")).toMatchObject({
        notify: "silent",
        wake_requested: 0,
      });
      expect(byName.get("notify")).toMatchObject({
        notify: "shown",
        wake_requested: 0,
      });
      expect(byName.get("wake")).toMatchObject({
        kind: "completion",
        notify: "suppressed",
        wake_requested: 1,
      });
      const events = journal.query<DeliveryEventRow>(
        "SELECT * FROM delivery_events ORDER BY event_id"
      );
      expect(events.map((row) => row.event)).toEqual([
        "enqueue-attempted",
        "enqueued",
      ]);
      expect(events[0]?.delivery_key).toBe(byName.get("wake")!.delivery_key);
      expect(events[0]?.batch_id).toBe(events[1]!.batch_id);
    } finally {
      await journal.restore();
    }
  });

  test("records batching and observation through model context", async () => {
    const journal = await useJournal();
    try {
      const harness = createHarness();
      await harness.emit("session_start");
      await Promise.all(
        ["one", "two"].map((name) =>
          harness.execute({
            action: "start",
            command: "true",
            completionPolicy: "wake",
            name,
          })
        )
      );
      await waitForMessageCount(harness.sentMessages, 1);
      const sent = harness.sentMessages[0]!.message as Record<string, unknown>;
      await harness.emit("context", {
        messages: [{ ...sent, role: "custom" }],
      });
      await harness.emit("session_shutdown");

      const events = journal.query<DeliveryEventRow>(
        "SELECT * FROM delivery_events ORDER BY event_id"
      );
      const attempted = events.filter((row) => row.event === "enqueue-attempted");
      expect(attempted).toHaveLength(2);
      expect(new Set(attempted.map((row) => row.batch_id)).size).toBe(1);
      expect(
        events.filter((row) => row.event === "observed").map((row) => row.via)
      ).toEqual(["context", "context"]);
    } finally {
      await journal.restore();
    }
  });

  test("records a failed enqueue and later fallback delivery", async () => {
    const journal = await useJournal();
    const originalError = console.error;
    console.error = () => {};
    try {
      const harness = createHarness({
        sendMessageError: new Error("queue closed"),
      });
      await harness.emit("session_start");
      await harness.execute({
        action: "start",
        command: "false",
        completionPolicy: "wake",
      });
      await Bun.sleep(400);
      await harness.emit("context", { messages: [] });
      await harness.emit("context", { messages: [] });
      await harness.emit("session_shutdown");

      const events = journal.query<DeliveryEventRow>(
        "SELECT * FROM delivery_events ORDER BY event_id"
      );
      expect(events.map((row) => [row.event, row.via ?? row.error])).toEqual([
        ["enqueue-attempted", null],
        ["enqueue-failed", "queue closed"],
        ["fallback-injected", null],
        ["observed", "fallback"],
      ]);
    } finally {
      console.error = originalError;
      await journal.restore();
    }
  });

  test("records fired-watch wake delivery and tool observation", async () => {
    const journal = await useJournal();
    try {
      const harness = createHarness();
      await harness.emit("session_start");
      const started = await harness.execute({
        action: "start",
        command: "printf ready; sleep 30",
        watch: { condition: "output", pattern: "ready", wake: true },
      });
      await waitForMessageCount(harness.sentMessages, 1);
      const taskId = started.details.task!.id;
      await harness.execute({ action: "stop", taskId });
      await waitForCompletion();
      await harness.emit("session_shutdown");

      const [delivery] = journal.query<DeliveryRow>(
        "SELECT * FROM deliveries WHERE kind = 'watch'"
      );
      expect(delivery).toMatchObject({ notify: "suppressed", wake_requested: 1 });
      expect(delivery?.watch_key).toEndWith(
        `/${started.details.task!.watches![0]!.id}`
      );
      const events = journal.query<DeliveryEventRow>(
        "SELECT * FROM delivery_events"
      );
      expect(events.map((row) => row.event)).toEqual([
        "enqueue-attempted",
        "enqueued",
      ]);
    } finally {
      await journal.restore();
    }
  });

  test("records delivery by the adopting instance after reload", async () => {
    const journal = await useJournal();
    try {
      const sessionId = `journal-reload-${crypto.randomUUID()}`;
      const before = createHarness({ sessionId });
      await before.emit("session_start");
      await before.execute({
        action: "start",
        command: "sleep 0.2; printf later",
        completionPolicy: "wake",
      });
      await before.emit("session_shutdown", { reason: "reload" });
      await Bun.sleep(400);
      const after = createHarness({ sessionId });
      await after.emit("session_start");
      await waitForMessageCount(after.sentMessages, 1);
      await after.execute({ action: "status" });
      await after.emit("session_shutdown");

      const instances = journal.query<{ instance_id: string }>(
        "SELECT instance_id FROM instances ORDER BY started_at"
      );
      expect(instances).toHaveLength(2);
      const [first, second] = instances.map((row) => row.instance_id);
      const [task] = journal.query<{
        finished_by_instance: string;
        started_by_instance: string;
        status: string;
      }>("SELECT * FROM tasks");
      // The detached recorder stays bound, so the old instance records the finish.
      expect(task).toMatchObject({
        finished_by_instance: first!,
        started_by_instance: first!,
        status: "completed",
      });
      const [delivery] = journal.query<DeliveryRow & { instance_id: string }>(
        "SELECT * FROM deliveries"
      );
      expect(delivery).toMatchObject({
        instance_id: second!,
        notify: "suppressed",
        wake_requested: 1,
      });
      const events = journal.query<DeliveryEventRow & { instance_id: string }>(
        "SELECT * FROM delivery_events ORDER BY event_id"
      );
      expect(events.map((row) => [row.event, row.via])).toEqual([
        ["enqueue-attempted", null],
        ["enqueued", null],
        ["observed", "tool:status"],
      ]);
      expect(events.every((row) => row.instance_id === second)).toBe(true);
    } finally {
      await journal.restore();
    }
  });

  test("a wake-policy task holds a one-shot session open until its completion is delivered", async () => {
    const harness = createHarness({ mode: "print", hasUI: false });
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command: "true",
      completionPolicy: "wake",
      name: "Wake hold",
    });

    // The hold is taken while the task exists and the model's turn is still running.
    expect(harness.sessionHolds).toHaveLength(1);
    expect(harness.sessionHolds[0]?.reason).toContain("will wake the model");
    expect(harness.sessionHolds[0]?.released).toBe(false);

    await waitForMessageCount(harness.sentMessages, 1);
    // The message is in the session, but the turn it starts has not settled: the hold stays.
    expect(harness.sessionHolds[0]?.released).toBe(false);

    await harness.emit("agent_settled");
    expect(harness.sessionHolds[0]?.released).toBe(true);
    await harness.emit("session_shutdown");
  });

  test("notify and silent tasks take no session hold", async () => {
    const harness = createHarness({ mode: "print", hasUI: false });
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command: "true",
      completionPolicy: "notify",
      name: "Notify",
    });
    await harness.execute({
      action: "start",
      command: "true",
      completionPolicy: "silent",
      name: "Silent",
    });
    await waitForCompletion();
    expect(harness.sessionHolds).toHaveLength(0);
    await harness.emit("session_shutdown");
  });

  test("a stopped wake task releases its hold", async () => {
    const harness = createHarness({ mode: "print", hasUI: false });
    await harness.emit("session_start");
    const started = await harness.execute({
      action: "start",
      command: "sleep 30",
      completionPolicy: "wake",
      name: "Stopped",
    });
    const taskId = started.details.task?.id;
    expect(taskId).toBeTruthy();
    expect(harness.sessionHolds).toHaveLength(1);

    await harness.execute({ action: "stop", taskId });
    for (let attempt = 0; attempt < 200 && !harness.sessionHolds[0]?.released; attempt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      await Bun.sleep(5);
    }
    expect(harness.sessionHolds[0]?.released).toBe(true);
    // A stopped task never wakes, so it also sends no completion message.
    expect(harness.sentMessages).toHaveLength(0);
    await harness.emit("session_shutdown");
  });

  test("a one-shot session refuses a wake registration when the build has no session hold", async () => {
    const harness = createHarness({ mode: "print", hasUI: false, supportsSessionHold: false });
    await harness.emit("session_start");
    await expect(
      harness.execute({
        action: "start",
        command: "true",
        completionPolicy: "wake",
        name: "Refused",
      })
    ).rejects.toThrow(/one-shot session \(print or json mode\)/);
    // Nothing was started, so nothing is left believing it will be woken.
    expect(harness.sessionHolds).toHaveLength(0);
    expect(harness.sentMessages).toHaveLength(0);
    await harness.emit("session_shutdown");
  });
});

describe("persistent watcher registry", () => {
  test("on-wake watcher waits for wake observation + agent_settled before re-arming, then stops cleanly", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    const started = await harness.execute({
      action: "start",
      watcherId: "once-watcher",
      command: "printf 'event\\n'",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
      minRestartIntervalMs: 50,
    });
    expect(started.details.watcher?.id).toBe("once-watcher");
    expect(started.details.watcher?.restartPolicy).toBe("on-wake");

    // Wait for initial run and its wake message.
    await harness.waitForFinished(1);
    await waitForMessageCount(harness.sentMessages, 1);

    // While wake #1 is unobserved / mid-turn, on-wake MUST NOT spawn a 1Hz storm.
    await Bun.sleep(150);
    const midTurnStatus = await harness.execute({ action: "status" });
    expect(midTurnStatus.details.tasks).toHaveLength(1);

    // Observe wake #1 in context and finish the turn (agent_settled) -> now it re-arms.
    await harness.emit("context", {
      messages: [harness.sentMessages[0]!.message],
    });
    await harness.emit("agent_settled");

    await harness.waitForFinished(2);
    await waitForMessageCount(harness.sentMessages, 2);

    const listed = await harness.execute({ action: "watchers" });
    expect(listed.details.watchers).toHaveLength(1);
    expect(listed.details.watchers?.[0]?.pauseReason).toBeUndefined();
    expect(listed.details.watchers?.[0]?.enabled).toBe(true);
    expect(listed.details.watchers?.[0]?.paused).toBe(false);

    const stopped = await harness.execute({
      action: "stop",
      watcherId: "once-watcher",
    });
    expect(stopped.details.watcher?.enabled).toBe(false);

    await harness.emit("session_shutdown");
  });

  test("stopping a watcher cancels queued undelivered completions so no stale wakes fire", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      watcherId: "stale-watcher",
      command: "printf 'pending-item\\n'",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
      minRestartIntervalMs: 50,
    });

    await harness.waitForFinished(1);
    await waitForMessageCount(harness.sentMessages, 1);

    // Stop the watcher BEFORE the wake is observed in context.
    const stopped = await harness.execute({
      action: "stop",
      watcherId: "stale-watcher",
    });
    expect(stopped.details.watcher?.enabled).toBe(false);

    // Context hook must NOT inject any fallback completion for the stopped watcher.
    const ctxResult = (await harness.emit("context", { messages: [] })) as {
      messages: Array<{ customType?: string }>;
    };
    const fallbackMessages = (ctxResult?.messages ?? []).filter(
      (m) => m.customType === "background-task-completion-fallback"
    );
    expect(fallbackMessages).toHaveLength(0);

    // Settling the turn must NOT re-arm the stopped watcher.
    await harness.emit("agent_settled");
    await Bun.sleep(120);
    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks).toHaveLength(1);

    await harness.emit("session_shutdown");
  });

  test("fast-exit circuit breaker pauses empty-EOF exit-0 storm and emits one warning", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await harness.execute({
      action: "start",
      watcherId: "eof-storm",
      command: "true",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
      minRestartIntervalMs: 25,
      maxFastExits: 3,
      fastExitWindowMs: 15_000,
    });

    // Complete 3 consecutive turns where the watcher exits immediately with empty EOF.
    for (let run = 1; run <= 3; run += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      await harness.waitForFinished(run);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await waitForMessageCount(harness.sentMessages, run);
      if (run < 3) {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await harness.emit("context", {
          messages: [harness.sentMessages[run - 1]!.message],
        });
        // oxlint-disable-next-line eslint/no-await-in-loop
        await harness.emit("agent_settled");
      }
    }
    // Give handleFinished a moment to process the 3rd exit and persist.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const listed = await harness.execute({ action: "watchers" });
      if (listed.details.watchers?.[0]?.paused) {
        break;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      await Bun.sleep(10);
    }

    const listed = await harness.execute({ action: "watchers" });
    expect(listed.details.watchers?.[0]?.paused).toBe(true);
    expect(listed.details.watchers?.[0]?.pauseReason).toContain(
      "Circuit breaker tripped"
    );

    const warningIndexes = harness.notificationTypes
      .map((type, idx) => (type === "warning" ? idx : -1))
      .filter((idx) => idx >= 0);
    expect(warningIndexes).toHaveLength(1);
    expect(harness.notifications[warningIndexes[0]!]).toContain("eof-storm");
    expect(harness.notifications[warningIndexes[0]!]).toContain("paused");

    // Confirm no 4th run spawns after circuit breaker pauses.
    await Bun.sleep(120);
    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks).toHaveLength(3);

    await harness.emit("session_shutdown");
  });

  test("session_start auto-resumes enabled persisted watchers and skips paused/disabled ones", async () => {
    const harness = createHarness({
      sessionEntries: [
        {
          type: "custom",
          customType: "background-task-watchers",
          data: {
            watchers: [
              {
                id: "resumed-watcher",
                command: "printf 'resumed\\n'; sleep 0.2",
                cwd: process.cwd(),
                restartPolicy: "on-wake",
                completionPolicy: "wake",
                minRestartIntervalMs: 5000,
                maxFastExits: 3,
                fastExitWindowMs: 15_000,
                enabled: true,
                paused: false,
              },
              {
                id: "paused-watcher",
                command: "printf 'should-not-run\\n'",
                cwd: process.cwd(),
                restartPolicy: "on-wake",
                completionPolicy: "wake",
                enabled: true,
                paused: true,
                pauseReason: "Circuit breaker tripped",
              },
              {
                id: "disabled-watcher",
                command: "printf 'should-not-run\\n'",
                cwd: process.cwd(),
                restartPolicy: "always",
                completionPolicy: "notify",
                enabled: false,
                paused: false,
              },
            ],
          },
        },
      ],
    });

    await harness.emit("session_start");

    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks).toHaveLength(1);
    expect(status.details.tasks?.[0]?.status).toBe("running");

    await harness.execute({ action: "stop", watcherId: "resumed-watcher" });
    await harness.emit("session_shutdown");
  });

  test("session_switch restores and reconciles enabled persisted watchers", async () => {
    const harness = createHarness();

    await harness.emit("session_start");
    expect((await harness.execute({ action: "status" })).details.tasks).toHaveLength(0);

    harness.sessionEntries.push({
      type: "custom",
      customType: "background-task-watchers",
      data: {
        watchers: [
          {
            id: "switched-watcher",
            command: "printf 'switched\\n'; sleep 0.5",
            cwd: process.cwd(),
            restartPolicy: "on-wake",
            completionPolicy: "wake",
            minRestartIntervalMs: 5000,
            maxFastExits: 3,
            fastExitWindowMs: 15_000,
            enabled: true,
            paused: false,
          },
        ],
      },
    });

    await harness.emit("session_switch");

    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks).toHaveLength(1);
    expect(status.details.tasks?.[0]?.status).toBe("running");

    await harness.execute({ action: "stop", watcherId: "switched-watcher" });
    await harness.emit("session_shutdown");
  });

  test("before_agent_start respawns missing enabled watchers without duplicating running ones", async () => {
    const harness = createHarness({
      sessionEntries: [
        {
          type: "custom",
          customType: "background-task-watchers",
          data: {
            watchers: [
              {
                id: "self-healing-watcher",
                command: "sleep 0.5",
                cwd: process.cwd(),
                restartPolicy: "on-wake",
                completionPolicy: "wake",
                minRestartIntervalMs: 60_000,
                maxFastExits: 3,
                fastExitWindowMs: 15_000,
                enabled: true,
                paused: false,
              },
            ],
          },
        },
      ],
    });

    await harness.emit("session_start");
    const initial = await harness.execute({ action: "status" });
    expect(initial.details.tasks).toHaveLength(1);
    expect(initial.details.tasks?.[0]?.status).toBe("running");

    // Calling before_agent_start while already running must NOT spawn a duplicate.
    const noNotice = await harness.emit("before_agent_start");
    expect(noNotice).toBeUndefined();
    expect((await harness.execute({ action: "status" })).details.tasks).toHaveLength(1);

    await harness.execute({ action: "stop", watcherId: "self-healing-watcher" });
    await harness.emit("session_shutdown");

    // Simulate an on-wake watcher whose turn was interrupted after observing the wake
    // (before agent_settled fired): before_agent_start must respawn it automatically.
    const healHarness = createHarness();
    await healHarness.emit("session_start");
    const started = await healHarness.execute({
      action: "start",
      watcherId: "interrupted-turn-watcher",
      command: "printf 'event-1\\n'",
      restartPolicy: "on-wake",
      completionPolicy: "wake",
      minRestartIntervalMs: 60_000,
      maxFastExits: 5,
    });
    expect(started.details.task?.id).toBeDefined();
    await healHarness.waitForFinished();
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (healHarness.sentMessages.length > 0) {
        break;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      await Bun.sleep(10);
    }
    expect(healHarness.sentMessages.length).toBeGreaterThanOrEqual(1);

    // Model observes the wake delivery via context, but turn is interrupted (no agent_settled).
    await healHarness.emit("context", {
      messages: [healHarness.sentMessages[0]!.message],
    });
    expect((await healHarness.execute({ action: "status" })).details.tasks).toHaveLength(1);

    // Next turn's before_agent_start reconciles and respawns the missing watcher.
    await healHarness.emit("before_agent_start");
    const afterReconcile = await healHarness.execute({ action: "status" });
    expect(afterReconcile.details.tasks).toHaveLength(2);

    await healHarness.execute({
      action: "stop",
      watcherId: "interrupted-turn-watcher",
    });
    await healHarness.emit("session_shutdown");
  });

  test("before_agent_start surfaces circuit-breaker-paused watchers without respawning them", async () => {
    const harness = createHarness({
      sessionEntries: [
        {
          type: "custom",
          customType: "background-task-watchers",
          data: {
            watchers: [
              {
                id: "tripped-watcher",
                command: "exit 1",
                cwd: process.cwd(),
                restartPolicy: "on-wake",
                completionPolicy: "wake",
                minRestartIntervalMs: 5000,
                maxFastExits: 3,
                fastExitWindowMs: 15_000,
                enabled: true,
                paused: true,
                pauseReason: "Circuit breaker tripped after 3 fast exits",
              },
            ],
          },
        },
      ],
    });

    await harness.emit("session_start");
    const result = (await harness.emit("before_agent_start")) as
      | {
          message?: {
            customType: string;
            content: string;
            display: boolean;
            details?: {
              pausedWatchers?: { watcherId: string; pauseReason: string | null }[];
            };
          };
        }
      | undefined;

    expect(result?.message?.customType).toBe(
      "background-task-watcher-paused-notice"
    );
    expect(result?.message?.display).toBe(false);
    expect(result?.message?.content).toContain("tripped-watcher");
    expect(result?.message?.content).toContain(
      "Circuit breaker tripped after 3 fast exits"
    );
    expect(result?.message?.details?.pausedWatchers).toEqual([
      {
        watcherId: "tripped-watcher",
        pauseReason: "Circuit breaker tripped after 3 fast exits",
      },
    ]);

    // Must NOT respawn the paused watcher.
    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks).toHaveLength(0);

    await harness.emit("session_shutdown");
  });
});

describe("streaming line mode watchers", () => {
  const lineMessages = (
    sent: readonly { message: unknown }[],
    text: string
  ): { content: string; details: unknown }[] =>
    sent
      .map((entry) => entry.message as { customType?: unknown; content?: unknown; details?: unknown })
      .filter(
        (message): message is { customType: string; content: string; details: unknown } =>
          message.customType === "background-task-line" &&
          typeof message.content === "string" &&
          message.content.includes(text)
      );

  const waitForLine = async (
    sent: readonly { message: unknown }[],
    text: string
  ): Promise<{ content: string; details: unknown }> => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const [found] = lineMessages(sent, text);
      if (found) {
        return found;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop
      await Bun.sleep(5);
    }
    throw new Error(`Expected a line wake containing ${text}`);
  };

  /** Lines injected into the observing context call itself (the existing fallback path). */
  const injectedLines = (
    context: unknown,
    text: string
  ): { customType: unknown; content: string }[] =>
    ((context as { messages?: { customType?: unknown; content?: unknown }[] } | undefined)
      ?.messages ?? [])
      .filter(
        (message): message is { customType: unknown; content: string } =>
          message.customType === "background-task-line-fallback" &&
          typeof message.content === "string" &&
          message.content.includes(text)
      );

  const droppedBeforeOf = (content: string): number =>
    Number(/dropped-before="(\d+)"/.exec(content)?.[1] ?? "NaN");

  test("rejects line mode without a persistent restart policy before anything starts", async () => {
    const harness = createHarness();
    await harness.emit("session_start");

    await expect(
      harness.execute({ action: "start", command: "printf 'x\\n'", mode: "line" })
    ).rejects.toThrow('mode="line" requires a persistent watcher');
    expect((await harness.execute({ action: "status" })).details.tasks).toHaveLength(0);
    expect(harness.sentMessages).toHaveLength(0);
    await harness.emit("session_shutdown");
  });

  test("wakes on stdout lines while the process keeps running and holds the next batch until observed", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command: "printf 'alpha\\n'; sleep 0.3; printf 'beta\\n'; sleep 30",
      restartPolicy: "always",
      mode: "line",
      watcherId: "tail-line",
    });

    const alpha = await waitForLine(harness.sentMessages, "alpha");
    expect(harness.sentMessages.at(-1)?.options).toMatchObject({
      deliverAs: "steer",
      triggerTurn: true,
    });
    const status = await harness.execute({ action: "status" });
    expect(status.details.tasks?.[0]?.status).toBe("running");
    expect(alpha.content).toContain("<line>alpha</line>");

    // beta arrives while alpha's wake is unobserved, so it must wait for the observation.
    await Bun.sleep(600);
    expect(lineMessages(harness.sentMessages, "beta")).toHaveLength(0);

    // beta is created inside this observation, so the context fallback delivers it in the same
    // model call and it never needs a separate wake.
    const observed = await harness.emit("context", {
      messages: harness.sentMessages.map((entry) => entry.message),
    });
    const [beta] = injectedLines(observed, "beta");
    expect(beta?.content).toContain("<line>beta</line>");
    expect(droppedBeforeOf(beta?.content ?? "")).toBe(0);
    expect(lineMessages(harness.sentMessages, "beta")).toHaveLength(0);

    await harness.execute({ action: "stop", watcherId: "tail-line" });
    await harness.emit("session_shutdown");
  });

  test("backpressure keeps the newest lines under the cap and reports the omitted count", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command:
        "i=0; while [ $i -lt 1000 ]; do echo line$i; i=$((i+1)); done; echo END; sleep 30",
      restartPolicy: "always",
      mode: "line",
      watcherId: "burst-line",
    });

    await waitForLine(harness.sentMessages, "line");
    await Bun.sleep(300);
    expect(
      harness.sentMessages.filter(
        (entry) => (entry.message as { customType?: unknown }).customType === "background-task-line"
      )
    ).toHaveLength(1);

    const observed = await harness.emit("context", {
      messages: harness.sentMessages.map((entry) => entry.message),
    });
    const [end] = injectedLines(observed, "<line>END</line>");
    expect(end).toBeDefined();
    expect(droppedBeforeOf(end?.content ?? "")).toBeGreaterThan(0);
    // The newest lines survive; the oldest middle lines are the ones omitted.
    expect(end?.content).not.toContain("<line>line1</line>");

    await harness.execute({ action: "stop", watcherId: "burst-line" });
    await harness.emit("session_shutdown");
  });

  test("auto-resumes a persisted line watcher on session start", async () => {
    const harness = createHarness({
      sessionEntries: [
        {
          type: "custom",
          customType: "background-task-watchers",
          data: {
            watchers: [
              {
                id: "resumed-line",
                command: "printf 'resumed-line\\n'; sleep 30",
                cwd: process.cwd(),
                restartPolicy: "always",
                completionPolicy: "wake",
                mode: "line",
                minRestartIntervalMs: 1000,
                maxFastExits: 3,
                fastExitWindowMs: 15_000,
                enabled: true,
                paused: false,
              },
            ],
          },
        },
      ],
    });
    await harness.emit("session_start");

    const resumed = await waitForLine(harness.sentMessages, "resumed-line");
    expect(resumed.content).toContain("<line>resumed-line</line>");
    await harness.execute({ action: "stop", watcherId: "resumed-line" });
    await harness.emit("session_shutdown");
  });

  test("restartPolicy always restarts a line watcher after its process exits", async () => {
    const harness = createHarness();
    await harness.emit("session_start");
    await harness.execute({
      action: "start",
      command: "printf 'once-line\\n'",
      restartPolicy: "always",
      mode: "line",
      watcherId: "restart-line",
      name: "restart-line",
    });

    await waitForLine(harness.sentMessages, "once-line");
    const startedRuns = async (): Promise<number> =>
      (await harness.execute({ action: "status" })).details.tasks?.filter(
        (task) => task.name === "restart-line"
      ).length ?? 0;
    let runs = 0;
    for (let attempt = 0; attempt < 400 && runs < 2; attempt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      runs = await startedRuns();
      // oxlint-disable-next-line eslint/no-await-in-loop
      await Bun.sleep(20);
    }
    expect(runs).toBeGreaterThanOrEqual(2);
    const persisted = harness.sessionEntries.at(-1)?.data as
      | { watchers: { id: string; mode: string }[] }
      | undefined;
    expect(persisted?.watchers.find((watcher) => watcher.id === "restart-line")?.mode).toBe("line");

    await harness.execute({ action: "stop", watcherId: "restart-line" });
    await harness.emit("session_shutdown");
  });
});

describe("static audit remediation regression tests", () => {
  test("lineMessage bounds XML-escaped lines over 32 KiB without dropping the whole batch", () => {
    const hugeEscapedLine = "<".repeat(12 * 1024);
    const msg = lineMessage([
      {
        droppedLineCount: 0,
        lines: [hugeEscapedLine, "second-line"],
        taskId: "task-1",
        taskName: "line-watcher",
        watcherId: "w-1",
      },
    ]);
    expect(Buffer.byteLength(msg)).toBeLessThanOrEqual(
      MAX_COMPLETION_MESSAGE_BYTES
    );
    expect(msg).toContain("<line>&lt;");
    expect(msg).not.toContain("<omitted");
  });

  test("registers background-task-line renderer and activity classifier", () => {
    const messageRenderers: string[] = [];
    const messageActivities: string[] = [];
    const pi = {
      events: { emit() {}, on: () => () => {} },
      on() {},
      registerCommand() {},
      registerMessageActivity(type: string) {
        messageActivities.push(type);
        return () => {};
      },
      registerMessageRenderer(type: string) {
        messageRenderers.push(type);
      },
      registerTool() {},
      sendMessage() {},
    } as unknown as ExtensionAPI;
    backgroundTasksExtension(pi);
    expect(messageRenderers).toContain("background-task-line");
    expect(messageActivities).toContain("background-task-line");
  });

  test("lower-panel available() returns false when editor lacks focus or an overlay is open", async () => {
    const harness = createHarness();
    let editorFocused = true;
    let overlayOpen = false;
    let input: ((data: string) => unknown) | undefined;
    Object.assign(harness.ctx.ui, {
      getEditorText: () => "",
      hasOverlay: () => overlayOpen,
      isEditorFocused: () => editorFocused,
      onTerminalInput(handler: typeof input) {
        input = handler;
        return () => {
          input = undefined;
        };
      },
    });
    const navKey = Symbol.for("pi.lower-panel-navigation.v1");
    const getRegisteredPanel = (): { available: () => boolean } | undefined => {
      const shared = globalThis as typeof globalThis & {
        [navKey]?: WeakMap<object, { panels: Set<{ available: () => boolean }> }>;
      };
      const entry = shared[navKey]?.get(harness.ctx.ui);
      return entry ? [...entry.panels][0] : undefined;
    };

    try {
      await harness.emit("session_start");
      await harness.execute({
        action: "start",
        command: "sleep 30",
        completionPolicy: "silent",
      });
      const panel = getRegisteredPanel();
      expect(panel).toBeDefined();
      expect(panel!.available()).toBe(true);

      editorFocused = false;
      expect(panel!.available()).toBe(false);
      expect(input?.("\u001b[B")).toBeUndefined();

      editorFocused = true;
      overlayOpen = true;
      expect(panel!.available()).toBe(false);
      expect(input?.("\u001b[D")).toBeUndefined();
    } finally {
      await harness.emit("session_shutdown");
    }
  });

  test("adopted foreground bash task acquires a sessionHold and releases it after settle", async () => {
    const { spawn } = await import("node:child_process");
    const hookKey = Symbol.for("pi.coding-agent.foreground-bash");
    const hook = (
      globalThis as unknown as Record<
        symbol,
        | {
            adopter?: (proc: {
              command: string;
              cwd: string;
              child: import("node:child_process").ChildProcess;
              partialOutput: string;
            }) => { taskId: string };
          }
        | undefined
      >
    )[hookKey];

    const harness = createHarness({ supportsSessionHold: true });
    try {
      await harness.emit("session_start");
      const registeredAdopter = (
        globalThis as unknown as Record<symbol, typeof hook>
      )[hookKey]?.adopter;
      expect(registeredAdopter).toBeDefined();

      const child = spawn(
        "/bin/sh",
        ["-c", "sleep 0.25; printf 'adopted-done\\n'"],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      const { taskId } = registeredAdopter!({
        command: "sleep 0.25; printf 'adopted-done\\n'",
        cwd: process.cwd(),
        child,
        partialOutput: "",
      });
      expect(taskId).toBeTruthy();
      expect(harness.sessionHolds).toHaveLength(1);
      expect(harness.sessionHolds[0]?.released).toBe(false);

      await waitForMessageCount(harness.sentMessages, 1);
      expect(harness.sessionHolds[0]?.released).toBe(false);
      await harness.emit("agent_settled");
      expect(harness.sessionHolds[0]?.released).toBe(true);
    } finally {
      await harness.emit("session_shutdown");
    }
  });

  test("reconcileSessionWatchers skips startingWatchers so in-flight watcher start does not spawn duplicates", async () => {
    const harness = createHarness();
    const originalStart = BackgroundTaskManager.prototype.start;
    let startCalls = 0;
    let releaseStart: (() => void) | undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      BackgroundTaskManager.prototype.start = async function (
        this: BackgroundTaskManager,
        input
      ) {
        startCalls += 1;
        if (startCalls === 1) {
          resolve();
          await startGate;
        }
        return originalStart.call(this, input);
      };
    });

    try {
      await harness.emit("session_start");
      const startPromise = harness.execute({
        action: "start",
        command: "sleep 30",
        restartPolicy: "on-wake",
        watcherId: "dedup-watcher",
        name: "dedup-watcher",
      });
      await firstStarted;

      // Trigger reconcileSessionWatchers via before_agent_start while start is still in flight.
      await harness.emit("before_agent_start");
      expect(startCalls).toBe(1);

      releaseStart?.();
      await startPromise;
      await harness.execute({ action: "stop", watcherId: "dedup-watcher" });
    } finally {
      BackgroundTaskManager.prototype.start = originalStart;
      releaseStart?.();
      await harness.emit("session_shutdown");
    }
  });

  test("reload handoff preserves pendingOnWakeRearms and handed-off watcherRegistry", async () => {
    const sessionId = `reload-watcher-${crypto.randomUUID()}`;
    const sessionEntries: {
      type: "custom";
      customType: string;
      data: unknown;
    }[] = [
      {
        type: "custom",
        customType: "background-task-watchers",
        data: {
          watchers: [
            {
              id: "on-wake-watcher",
              command: "printf 'tick\\n'",
              cwd: process.cwd(),
              restartPolicy: "on-wake",
              completionPolicy: "wake",
              enabled: true,
              paused: false,
            },
          ],
        },
      },
    ];
    const before = createHarness({ sessionId, sessionEntries });
    await before.emit("session_start");

    // Wait for the watcher to finish once and queue its unobserved wake (entering pendingOnWakeRearms).
    await waitForMessageCount(before.sentMessages, 1);

    // Reload without settling first: pendingOnWakeRearms and watcherRegistry must survive reload.
    await before.emit("session_shutdown", { reason: "reload" });

    const after = createHarness({ sessionId, sessionEntries });
    await after.emit("session_start");
    // Give reconcile a moment; the on-wake watcher must NOT have respawned while its wake is unobserved.
    await Bun.sleep(150);
    const status = await after.execute({ action: "status" });
    const runningForWatcher =
      status.details.tasks?.filter(
        (task) => task.name === "on-wake-watcher" && task.status === "running"
      ) ?? [];
    expect(runningForWatcher).toHaveLength(0);

    await after.execute({ action: "stop", watcherId: "on-wake-watcher" });
    await after.emit("session_shutdown");
  });
});
