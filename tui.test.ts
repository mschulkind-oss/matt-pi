import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";

beforeAll(() => initTheme("dark"));
import {
  KeybindingsManager,
  stripTerminalSequences,
  TUI_KEYBINDINGS,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

import type {
  TaskLogs,
  TaskSnapshot,
  TaskWatchSnapshot,
} from "./core.ts";
import {
  describeWatchOutput,
  getBackgroundTaskHints,
  getCompletionHints,
  renderBackgroundTaskCall,
  renderBackgroundTaskResult,
  renderCompletionMessage,
  renderLineMessage,
  renderWatchMessage,
  STATUS_WIDGET_FRAMES,
  STATUS_WIDGET_REFRESH_MS,
  TaskDashboardComponent,
  TaskDashboardReadState,
  buildTaskStatusSemanticNode,
} from "./tui.ts";

test("watch protocol uses the first line as summary and preserves the rest as detail", () => {
 const text = "CI_UPDATE Linux tests failed\njob=unit-tests\ntrace\n  original indent";
 expect(describeWatchOutput(text,"CI_UPDATE")).toEqual({summary:"Linux tests failed",detail:"job=unit-tests\ntrace\n  original indent"});
 const message={details:{watches:[{taskName:"CI",condition:"output",pattern:"CI_UPDATE",output:text}]}};
 const closed=renderWatchMessage(message,{expanded:false,outputPad:0},theme).render(100);
 expect(closed).toHaveLength(1);expect(stripTerminalSequences(closed[0])).toContain("Linux tests failed");
 expect(closed.join("\n")).not.toContain("job=");
 const full=stripTerminalSequences(renderWatchMessage(message,{expanded:true,outputPad:0},theme).render(100).join("\n"));
 expect(full).toContain("job=unit-tests");expect(full).toContain("original indent");
 expect(message.details.watches[0].output).toBe(text);
});

test("watch messages show the actual update text and task name instead of opaque IDs", () => {
 const rendered = renderWatchMessage({ details: { watches: [{ taskName: "CI watcher", taskId: "opaque-private-id", condition: "output", output: "CI update: macOS build passed" }] } }, { expanded: false, outputPad: 0 }, theme);
 const text = stripTerminalSequences(rendered.render(100).join("\n"));
 expect(text).toContain("CI watcher");
 expect(text).toContain("CI update: macOS build passed");
 expect(text).not.toContain("opaque-private-id");
});

test("watch message previews are bounded and strip terminal control sequences", () => {
 const rendered = renderWatchMessage({ details: { watches: [{ taskName: "CI", condition: "output", output: "\u001b[31m" + "x".repeat(2000) + "\n" + "more\n".repeat(100) }] } }, { expanded: false, outputPad: 0 }, theme);
 const rows = rendered.render(80);
 const text = stripTerminalSequences(rows.join("\n"));
 expect(rows).toHaveLength(1);
 expect(text.length).toBeLessThan(100);
 expect(text).not.toContain("\u001b");
 expect(text).toContain("...");
});

test("line messages render task name, line count, and dropped count", () => {
 const rendered = renderLineMessage(
  {
   details: {
    lines: [
     { taskName: "tail-logs", lineCount: 3, droppedBefore: 2 },
    ],
   },
  },
  { expanded: false, outputPad: 0 },
  theme,
 );
 const rows = rendered.render(100);
 const text = stripTerminalSequences(rows.join("\n"));
 expect(rows).toHaveLength(1);
 expect(text).toContain("tail-logs");
 expect(text).toContain("3 lines");
 expect(text).toContain("2 dropped");
});

const components: TaskDashboardComponent[] = [];

const theme = {
  bg(_color: string, text: string) {
    return `\u001b[48;5;236m${text}\u001b[0m`;
  },
  bold(text: string) {
    return `\u001b[1m${text}\u001b[22m`;
  },
  fg(_color: string, text: string) {
    return `\u001b[38;5;250m${text}\u001b[0m`;
  },
} as Theme;

const task = function task(
  overrides: Partial<TaskSnapshot> = {}
): TaskSnapshot {
  return {
    bytesWritten: 12,
    command: "printf hello",
    cwd: "/tmp/project",
    id: "abc12345",
    logPath: "/tmp/abc12345.log",
    name: "Build project",
    pid: 1234,
    startedAt: Date.now() - 5000,
    status: "running",
    completionPolicy: "wake",
    ...overrides,
  };
};

const createTui = function createTui(rows: number, columns = 100) {
  let renders = 0;
  const tui = {
    requestRender() {
      renders += 1;
    },
    terminal: { columns, rows },
  } as unknown as TUI;
  return { get renders() { return renders; }, tui };
};

const createDashboard = function createDashboard(options: {
  logs?: TaskLogs;
  readState?: TaskDashboardReadState;
  rows?: number;
  tasks?: TaskSnapshot[];
}) {
  const source = options.tasks ?? [task()];
  let stopCalls = 0;
  const manager = {
    list: () => source.map((item) => ({ ...item })),
    async logs(): Promise<TaskLogs> {
      return (
        options.logs ?? {
          bytesRead: 5,
          output: "hello",
          task: { ...source[0]! },
          text: "hello\n\nFull log: /tmp/abc12345.log",
          totalBytes: 5,
          truncated: false,
        }
      );
    },
    stop(id: string): TaskSnapshot {
      stopCalls += 1;
      const selected = source.find((item) => item.id === id);
      if (!selected) {
        throw new Error("missing task");
      }
      selected.status = "stopping";
      return { ...selected };
    },
  };
  const { tui } = createTui(options.rows ?? 30);
  const component = new TaskDashboardComponent({
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
    manager,
    onClose() {},
    readState: options.readState,
    theme,
    tui,
  });
  components.push(component);
  return { component, get stopCalls() { return stopCalls; } };
};

afterEach(() => {
  for (const component of components.splice(0)) {
    component.dispose();
  }
});

describe("background task status semantic node", () => {
  test("summarizes running and stopping tasks with watches without passive action rows", () => {
    const now = Date.now();
    const tasks = [
      task({
        bytesWritten: 2048,
        id: "running1",
        lastOutputAt: now - 45_000,
        name: "Build project",
        startedAt: now - 90_000,
        watches: [
          { condition: "exit", createdAt: now, id: "watch001", status: "active", taskId: "running1", wake: true },
        ],
      }),
      task({ id: "stopping", name: "Development server", status: "stopping" }),
      task({ id: "finished", name: "Old completed task", status: "completed" }),
    ];
    const node = buildTaskStatusSemanticNode(tasks, []);
    expect(node).toEqual({
      kind: "list",
      items: [
        {
          id: "summary",
          label: "Background tasks · 1 running · 1 stopping · 1 watch",
          tone: "muted",
        },
      ],
    });
    const serialized = JSON.stringify(node);
    expect(serialized).not.toContain("Build project");
    expect(serialized).not.toContain("Old completed task");
  });

  test("renders focus marker, accent tone, animated spinner, Enter inspect hint, and inspect action when selected", () => {
    const tasks = [
      task({
        id: "running1",
        status: "running",
        watches: [
          { condition: "exit", createdAt: 1000, id: "watch001", status: "active", taskId: "running1", wake: true },
        ],
      }),
    ];
    for (const [index, expectedFrame] of STATUS_WIDGET_FRAMES.entries()) {
      const node = buildTaskStatusSemanticNode(
        tasks,
        [{ id: "watch-demo", state: "running" }],
        { selected: true, now: index * STATUS_WIDGET_REFRESH_MS }
      );
      expect(node).toEqual({
        kind: "list",
        items: [
          {
            id: "summary",
            icon: ">",
            label: `${expectedFrame} Background tasks · 1 running · 0 stopping · 1 watch · Enter inspect`,
            tone: "accent",
          },
          {
            id: "watchers",
            label: "watchers: ● watch-demo",
            tone: "muted",
          },
        ],
        actions: [{ id: "inspect", label: "Inspect", shortcut: "enter" }],
      });
    }
  });

  test("highlights watchers row with focus marker, accent tone, and inspect action when selected without active tasks", () => {
    const node = buildTaskStatusSemanticNode(
      [],
      [{ id: "ci-watch", state: "paused", pauseReason: "Circuit breaker tripped" }],
      { selected: true }
    );
    expect(node).toEqual({
      kind: "list",
      items: [
        {
          id: "watchers",
          icon: ">",
          label: "watchers: ▲ ci-watch (paused) · Enter inspect",
          tone: "accent",
        },
      ],
      actions: [{ id: "inspect", label: "Inspect", shortcut: "enter" }],
    });
  });

  test("returns undefined when no task is active and no watcher is enabled", () => {
    expect(buildTaskStatusSemanticNode([], [])).toBeUndefined();
    expect(buildTaskStatusSemanticNode([task({ status: "completed" })], [])).toBeUndefined();
  });

  test("shows watcher health as a second item while tasks are running", () => {
    const node = buildTaskStatusSemanticNode(
      [task({ status: "running" })],
      [{ id: "flapboard-dotfiles", state: "running" }]
    );
    expect(node?.kind).toBe("list");
    if (node?.kind !== "list") throw new Error("expected list");
    expect(node.items.map((item) => item.label)).toEqual([
      "Background tasks · 1 running · 0 stopping",
      "watchers: ● flapboard-dotfiles",
    ]);
  });

  test("shows only watcher health when enabled watchers exist without active tasks", () => {
    const node = buildTaskStatusSemanticNode([], [
      { id: "flapboard-dotfiles", state: "running" },
      { id: "tillr-watch", state: "rearming" },
      { id: "ci-watch", state: "paused", pauseReason: "Circuit breaker tripped" },
      { id: "dead-watch", state: "down" },
    ]);
    expect(node?.kind).toBe("list");
    if (node?.kind !== "list") throw new Error("expected list");
    expect(node.items).toEqual([
      {
        id: "watchers",
        label: "watchers: ● flapboard-dotfiles  ◐ tillr-watch  ▲ ci-watch (paused)  ✕ dead-watch (down)",
        tone: "muted",
      },
    ]);
  });
});

describe("background task dashboard", () => {
  test("emits a sanitized semantic node and omits detail panes at compact heights", () => {
    const malicious = task({
      command: "printf '\u001b]2;bad title\u0007hello'",
      name: "Unsafe \u001b]8;;https://example.test\u0007link\u001b]8;;\u0007",
    });
    const compact = createDashboard({ rows: 14, tasks: [malicious] }).component.buildSemanticNode();
    expect(compact.kind).toBe("panel");
    if (compact.kind !== "panel") throw new Error("expected panel");
    expect(compact.children.map((child) => child.kind)).not.toContain("log");
    const full = createDashboard({ rows: 30, tasks: [malicious] }).component.buildSemanticNode();
    const serialized = JSON.stringify(full);
    expect(serialized).not.toContain("bad title");
    expect(serialized).not.toContain("https://example.test");
    expect(serialized).not.toContain("\u001b");
  });

  test("keeps a long task list window and stop confirmation inside the semantic footer budget", () => {
    const tasks = Array.from({ length: 100 }, (_, index) => task({ id: `task-${String(index).padStart(3, "0")}` }));
    const dashboard = createDashboard({ rows: 36, tasks });
    for (let index = 0; index < 99; index += 1) dashboard.component.handleInput("j");
    dashboard.component.handleSemanticAction("stop");

    const node = dashboard.component.buildSemanticNode();
    if (node.kind !== "panel") throw new Error("expected panel");
    const list = node.children.find((child) => child.kind === "list");
    if (!list || list.kind !== "list") throw new Error("expected list");
    expect(list.items.length).toBeLessThanOrEqual(10);
    expect(list.items.some((item) => item.id === "task-099" && item.checked)).toBe(true);
    expect(node.children.at(-1)?.kind).toBe("actions");
    expect(JSON.stringify(node.children.at(-1))).toContain("Confirm stop");
  });

  test("pages to tasks hidden outside the semantic list window", () => {
    const tasks = Array.from({ length: 30 }, (_, index) => task({ id: `task-${String(index).padStart(2, "0")}` }));
    const dashboard = createDashboard({ rows: 36, tasks });

    const first = dashboard.component.buildSemanticNode();
    if (first.kind !== "panel") throw new Error("expected panel");
    expect(JSON.stringify(first.children.at(-1))).toContain('"id":"page-down"');
    dashboard.component.handleSemanticAction("page-down");
    const second = dashboard.component.buildSemanticNode();
    if (second.kind !== "panel") throw new Error("expected panel");
    const secondList = second.children.find((child) => child.kind === "list");
    if (!secondList || secondList.kind !== "list") throw new Error("expected list");
    expect(secondList.items.some((item) => item.id === "task-08" && item.checked)).toBe(true);
    expect(JSON.stringify(secondList)).toContain("earlier task");

    dashboard.component.handleSemanticAction("activate", "hidden-after-14");
    const third = dashboard.component.buildSemanticNode();
    if (third.kind !== "panel") throw new Error("expected panel");
    const thirdList = third.children.find((child) => child.kind === "list");
    if (!thirdList || thirdList.kind !== "list") throw new Error("expected list");
    expect(thirdList.items.some((item) => item.id === "task-16" && item.checked)).toBe(true);
    expect(JSON.stringify(third)).toContain('"id":"page-up"');
  });

  test("does not consume output when the terminal cannot show it", async () => {
    const selected = task({ bytesWritten: 64 });
    const readState = new TaskDashboardReadState();
    let logCalls = 0;
    const manager = {
      list: () => [{ ...selected }],
      logs: (): Promise<TaskLogs> => {
        logCalls += 1;
        return Promise.resolve({
          bytesRead: 64,
          output: "hidden output",
          task: selected,
          text: "unused",
          totalBytes: 64,
          truncated: false,
        });
      },
      stop: () => ({ ...selected, status: "stopping" as const }),
    };
    const { tui } = createTui(14);
    const component = new TaskDashboardComponent({
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      manager,
      onClose() {},
      readState,
      theme,
      tui,
    });
    components.push(component);
    await Promise.resolve();

    expect(logCalls).toBe(0);
    expect(readState.cursor(selected.id)).toBe(0);
  });

  test("shows quiet duration only for active tasks after the threshold", () => {
    const now = Date.now();
    const quiet = createDashboard({
      tasks: [
        task({
          lastOutputAt: now - 90_500,
          name: "Quiet worker",
          startedAt: now - 180_000,
        }),
      ],
    });
    const quietText = stripTerminalSequences(
      JSON.stringify(quiet.component.buildSemanticNode())
    );
    expect(quietText).toContain("quiet 1m 30s");

    const completed = createDashboard({
      tasks: [
        task({
          endedAt: now - 60_000,
          lastOutputAt: now - 120_000,
          name: "Completed worker",
          startedAt: now - 180_000,
          status: "completed",
        }),
      ],
    });
    const completedText = stripTerminalSequences(
      JSON.stringify(completed.component.buildSemanticNode())
    );
    expect(completedText).not.toContain("quiet");
  });

  test("selects task rows semantically and requires a deliberate second stop action", () => {
    const dashboard = createDashboard({ tasks: [task({ id: "first" }), task({ id: "second", name: "Second task" })] });
    dashboard.component.handleSemanticAction("select", "second");
    const selected = dashboard.component.buildSemanticNode();
    expect(JSON.stringify(selected)).toContain('"id":"second","label":"Second task","icon":"●","checked":true');

    dashboard.component.handleSemanticAction("stop");
    expect(dashboard.stopCalls).toBe(0);
    const armed = JSON.stringify(dashboard.component.buildSemanticNode());
    expect(armed).toContain("Press x again");
    expect(armed).toContain("Confirm stop");
    expect(armed).toContain("Cancel stop");

    dashboard.component.handleSemanticAction("stop");
    expect(dashboard.stopCalls).toBe(1);
    expect(stripTerminalSequences(JSON.stringify(dashboard.component.buildSemanticNode()))).toContain(
      "Stop requested"
    );
  });

  test("keeps the newest log response with one read per refresh", async () => {
    const selected = task();
    const first = Promise.withResolvers<TaskLogs>();
    const second = Promise.withResolvers<TaskLogs>();
    const readState = new TaskDashboardReadState();
    let logCalls = 0;
    const manager = {
      list: () => [{ ...selected }],
      logs: () => {
        logCalls += 1;
        return logCalls === 1 ? first.promise : second.promise;
      },
      stop: () => ({ ...selected, status: "stopping" as const }),
    };
    const { tui } = createTui(30);
    const component = new TaskDashboardComponent({
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      manager,
      onClose() {},
      readState,
      theme,
      tui,
    });
    components.push(component);

    component.handleInput("\r");
    component.handleInput("r");
    const makeLogs = (output: string): TaskLogs => ({
      bytesRead: output.length,
      nextByte: output.length,
      output,
      startByte: 0,
      task: selected,
      text: output,
      totalBytes: output.length,
      truncated: false,
    });
    second.resolve(makeLogs("new response"));
    await Promise.resolve();
    await Promise.resolve();
    first.resolve(makeLogs("stale response"));
    await Promise.resolve();
    await Promise.resolve();

    const rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(logCalls).toBe(2);
    expect(rendered).toContain("new response");
    expect(rendered).not.toContain("stale response");
    expect(readState.cursor(selected.id)).toBe("new response".length);
  });

  test("ignores a stale log failure after a newer success", async () => {
    const selected = task();
    const first = Promise.withResolvers<TaskLogs>();
    const second = Promise.withResolvers<TaskLogs>();
    let logCalls = 0;
    const manager = {
      list: () => [{ ...selected }],
      logs: () => {
        logCalls += 1;
        return logCalls === 1 ? first.promise : second.promise;
      },
      stop: () => ({ ...selected, status: "stopping" as const }),
    };
    const { tui } = createTui(30);
    const component = new TaskDashboardComponent({
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      manager,
      onClose() {},
      theme,
      tui,
    });
    components.push(component);
    const logs: TaskLogs = {
      bytesRead: 12,
      output: "new response",
      task: selected,
      text: "new response",
      totalBytes: 12,
      truncated: false,
    };

    component.handleInput("\r");
    component.handleInput("r");
    second.resolve(logs);
    await Promise.resolve();
    await Promise.resolve();
    first.reject(new Error("stale failure"));
    await Promise.resolve();
    await Promise.resolve();

    const rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(logCalls).toBe(2);
    expect(rendered).toContain("new response");
    expect(rendered).not.toContain("stale failure");
    expect(rendered).not.toContain("Could not read log");
  });

  test("preserves read markers across reopen and releases pruned tasks", async () => {
    const selected = task({ bytesWritten: 12 });
    const readState = new TaskDashboardReadState();
    const requestedTails: number[] = [];
    const manager = {
      list: () => [{ ...selected }],
      logs: (): Promise<TaskLogs> => {
        requestedTails.push(selected.bytesWritten);
        return Promise.resolve({
          bytesRead: selected.bytesWritten,
          output: `tail through ${String(selected.bytesWritten)}`,
          task: { ...selected },
          text: "unused",
          totalBytes: selected.bytesWritten,
          truncated: false,
        });
      },
      stop: () => ({ ...selected, status: "stopping" as const }),
    };
    const openDashboard = () => {
      const { tui } = createTui(30);
      const component = new TaskDashboardComponent({
        keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
        manager,
        onClose() {},
        readState,
        theme,
        tui,
      });
      components.push(component);
      return component;
    };

    const first = openDashboard();
    await Promise.resolve();
    await Promise.resolve();
    expect(requestedTails).toEqual([12]);
    expect(readState.cursor(selected.id)).toBe(12);
    first.dispose();

    selected.bytesWritten = 20;
    const reopened = openDashboard();
    await Promise.resolve();
    await Promise.resolve();
    expect(requestedTails).toEqual([12, 20]);
    expect(readState.cursor(selected.id)).toBe(20);
    reopened.dispose();

    const empty = createDashboard({ readState, tasks: [] });
    expect(empty.component).toBeDefined();
    expect(readState.cursor(selected.id)).toBe(0);
  });

  test("updates unread counts for open, closed, and switched tasks", async () => {
    const first = task({ bytesWritten: 12, id: "first001" });
    const second = task({
      bytesWritten: 20,
      id: "second02",
      status: "completed",
    });
    const source = [first, second];
    const readState = new TaskDashboardReadState();
    readState.markRead(first.id, 4);
    readState.markRead(second.id, 5);
    const requests: string[] = [];
    const manager = {
      list: () => source.map((item) => ({ ...item })),
      logs: (taskId: string): Promise<TaskLogs> => {
        const selected = source.find((item) => item.id === taskId)!;
        requests.push(taskId);
        return Promise.resolve({
          bytesRead: selected.bytesWritten,
          output: `new ${taskId}`,
          task: { ...selected },
          text: "unused",
          totalBytes: selected.bytesWritten,
          truncated: false,
        });
      },
      stop: (taskId: string) =>
        ({ ...source.find((item) => item.id === taskId)! }),
    };
    const { tui } = createTui(30);
    const component = new TaskDashboardComponent({
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      manager,
      onClose() {},
      readState,
      theme,
      tui,
    });
    components.push(component);

    let rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(rendered).toContain("+8 B unread");
    expect(rendered).toContain("+15 B unread");

    await Promise.resolve();
    await Promise.resolve();
    rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(rendered).toContain("Output tail · 12 B");
    expect(rendered).toContain("new first001");
    expect(readState.cursor(first.id)).toBe(12);
    expect(readState.cursor(second.id)).toBe(5);

    first.bytesWritten = 18;
    component.refresh();
    rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(rendered).toContain("+6 B unread");

    await Promise.resolve();
    await Promise.resolve();
    component.handleInput("j");
    await Promise.resolve();
    await Promise.resolve();

    expect(requests).toEqual([first.id, first.id, second.id]);
    expect(readState.cursor(first.id)).toBe(18);
    expect(readState.cursor(second.id)).toBe(20);
  });

  test("keeps the newest long-line output and skips unchanged tail reads", async () => {
    let output = `${"oldest-".repeat(30)}NEWEST-END`;
    const selected = task({ bytesWritten: Buffer.byteLength(output) });
    let logCalls = 0;
    const manager = {
      list: () => [{ ...selected }],
      logs: (): Promise<TaskLogs> => {
        logCalls += 1;
        const captured = output;
        return Promise.resolve({
          bytesRead: Buffer.byteLength(captured),
          output: captured,
          task: { ...selected },
          text: "unused",
          totalBytes: Buffer.byteLength(captured),
          truncated: false,
        });
      },
      stop: () => ({ ...selected, status: "stopping" as const }),
    };
    const { tui } = createTui(30, 44);
    const component = new TaskDashboardComponent({
      keybindings: new KeybindingsManager(TUI_KEYBINDINGS),
      manager,
      onClose() {},
      theme,
      tui,
    });
    components.push(component);
    await Promise.resolve();
    await Promise.resolve();

    let rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(rendered).toContain("NEWEST-END");
    expect(rendered).not.toContain("oldest-".repeat(10));
    expect(rendered).toContain("Expand output");
    expect(logCalls).toBe(1);

    component.refresh();
    await Promise.resolve();
    expect(logCalls).toBe(1);

    output = `${"next-".repeat(60)}FRESH-END`;
    selected.bytesWritten = Buffer.byteLength(output);
    component.refresh();
    await Promise.resolve();
    await Promise.resolve();
    rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(logCalls).toBe(2);
    expect(rendered).toContain("FRESH-END");

    component.handleInput("\r");
    rendered = stripTerminalSequences(JSON.stringify(component.buildSemanticNode()));
    expect(rendered).toContain("Balance view");
  });

  test("renders bounded active and historical watch state", () => {
    const now = Date.now();
    const watches: TaskWatchSnapshot[] = [
      {
        condition: "output",
        createdAt: now,
        id: "watch001",
        pattern: `ready-${"x".repeat(160)}\u001b]2;owned\u0007`,
        status: "active",
        taskId: "watched1",
        wake: true,
      },
      {
        condition: "exit",
        createdAt: now - 1,
        endedAt: now,
        id: "watch002",
        status: "fired",
        taskId: "watched1",
        wake: false,
      },
      {
        condition: "inactivity",
        createdAt: now - 2,
        endedAt: now,
        id: "watch003",
        inactivitySeconds: 30,
        status: "cancelled",
        taskId: "watched1",
        wake: false,
      },
      {
        condition: "output",
        createdAt: now - 3,
        endedAt: now,
        id: "watch004",
        pattern: "timeout",
        status: "expired",
        taskId: "watched1",
        wake: false,
      },
    ];
    const watched = task({
      bytesWritten: 0,
      id: "watched1",
      watches,
    });
    const dashboard = createDashboard({ rows: 50, tasks: [watched] });

    const rendered = JSON.stringify(dashboard.component.buildSemanticNode());
    expect(rendered).toContain("4 watches");
    for (const status of ["active", "fired", "cancelled", "expired"]) {
      expect(rendered).toContain(`${status} watch`);
    }
    expect(rendered).toContain("wake model");
    expect(rendered).not.toContain("owned");
    expect(rendered).not.toContain("x".repeat(100));
  });

  test("loads a sanitized log tail without rendering terminal controls", async () => {
    const selected = task();
    const dashboard = createDashboard({
      logs: {
        bytesRead: 17,
        output: "\u001b]2;owned\u0007hello\nworld",
        task: selected,
        text: "unused",
        totalBytes: 17,
        truncated: false,
      },
      tasks: [selected],
    });

    dashboard.component.handleInput("\r");
    await Promise.resolve();
    await Promise.resolve();
    const rendered = stripTerminalSequences(
      JSON.stringify(dashboard.component.buildSemanticNode())
    );

    expect(rendered).toContain("hello");
    expect(rendered).toContain("world");
    expect(rendered).not.toContain("owned");
  });
});

describe("background task transcript rendering", () => {
  test("keeps original process metadata and expanded command detail", () => {
    const selected = task();
    const result = { content: [{ type: "text", text: "started" }], details: { task: selected } };
    const component = renderBackgroundTaskResult(result, { expanded: false, isPartial: false }, theme,
      { args: { action: "start" }, isError: false });
    const lines = component.render(200);
    const text = stripTerminalSequences(lines.join("\n"));
    expect(lines.length).toBeGreaterThan(1);
    expect(text).toContain("Running");
    expect(text).toContain(selected.id);
    expect(text).toContain("PID");
    expect(text).toContain("cwd");
    expect(text).toContain("show command");
    const expanded = stripTerminalSequences(renderBackgroundTaskResult(result,
      { expanded: true, isPartial: false }, theme, { args: { action: "start" }, isError: false }).render(200).join("\n"));
    expect(expanded).toContain(selected.command);
    expect(expanded).toContain(selected.logPath);
    expect(expanded).toContain("PID 1234");
  });

  test("original completion detail preserves failures, output expansion and omitted counts", () => {
    const message = { content: "hidden", details: { omitted: 2, tasks: [
      { id: "abc12345", name: "Build", status: "completed" as const, exitCode: 0, output: "long output" },
      { id: "failed01", name: "Tests", status: "failed" as const, exitCode: 1, error: "broken test", output: "failure output" },
    ] } };
    const component = renderCompletionMessage(message, { expanded: false, outputPad: 0 }, theme);
    const lines = component.render(200);
    const text = stripTerminalSequences(lines.join("\n"));
    expect(lines.length).toBe(1);
    expect(lines.join("\n")).not.toContain("\u001b[48;");
    expect(text).toContain("Build");
    expect(text).toContain("Tests (exit 1)");
    expect(text).toContain("+2 more");
    expect(text).toContain("1 task failed");
    expect(text).not.toContain("long output");
    expect(text).not.toContain("show output tails");
    const expanded = stripTerminalSequences(renderCompletionMessage(message,
      { expanded: true, outputPad: 0 }, theme).render(200).join("\n"));
    expect(expanded).toContain("broken test");
    expect(expanded).toContain("2 additional tasks");
    expect(expanded).toContain("long output");
    expect(expanded).toContain("failure output");
  });

  test("renders incremental cursor calls and ranges", () => {
    const selected = task({ status: "completed" });
    const call = renderBackgroundTaskCall(
      {
        action: "logs",
        afterByte: 2,
        maxBytes: 16,
        taskId: selected.id,
      },
      theme,
      { expanded: false }
    );
    const result = renderBackgroundTaskResult(
      {
        content: [{ type: "text", text: "unused" }],
        details: {
          bytesRead: 2,
          droppedBytes: 1,
          nextByte: 5,
          output: "ok",
          startByte: 3,
          task: selected,
          totalBytes: 9,
          truncated: true,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      { args: { action: "logs" }, isError: false }
    );

    expect(stripTerminalSequences(call.render(80).join("\n"))).toContain(
      "after byte 2"
    );
    const rendered = stripTerminalSequences(result.render(80).join("\n"));
    expect(rendered).toContain("bytes 3-5 of 9");
    expect(rendered).toContain("skipped 1");
    expect(rendered).toContain("ok");
  });

  test("does not report an empty captured output as unavailable", () => {
    const completion = renderCompletionMessage(
      {
        content: "hidden",
        details: {
          omitted: 0,
          tasks: [
            {
              id: "abc12345",
              name: "Quiet task",
              output: "",
              outputError: "should not be shown",
              status: "completed",
            },
          ],
        },
      },
      { expanded: true, outputPad: 0 },
      theme
    );

    const rendered = stripTerminalSequences(completion.render(80).join("\n"));
    expect(rendered).not.toContain("Output unavailable");
    expect(rendered).not.toContain("should not be shown");
  });

  test("renders legacy task snapshots with an effective policy", () => {
    const current = task();
    const { completionPolicy: _completionPolicy, ...legacyFields } = current;
    const legacy = {
      ...legacyFields,
      wakeOnExit: true,
    } as unknown as TaskSnapshot;
    const result = renderBackgroundTaskResult(
      {
        content: [{ type: "text", text: "started" }],
        details: { task: legacy },
      },
      { expanded: true, isPartial: false },
      theme,
      { args: { action: "start" }, isError: false }
    );

    const rendered = stripTerminalSequences(result.render(80).join("\n"));
    expect(rendered).toContain("policy wake");
    expect(rendered).not.toContain("undefined");
  });

  test("renders compact calls, results, and completion cards", () => {
    const running = task();
    const call = renderBackgroundTaskCall(
      {
        action: "start",
        command: "bun test",
        name: "Test suite",
        timeoutSeconds: 120,
        completionPolicy: "wake",
        watch: {
          condition: "output",
          pattern: "ready",
          wake: true,
        },
      },
      theme,
      { expanded: false }
    );
    const result = renderBackgroundTaskResult(
      {
        content: [{ type: "text", text: "started" }],
        details: { task: running },
      },
      { expanded: true, isPartial: false },
      theme,
      { args: { action: "start" }, isError: false }
    );
    const completion = renderCompletionMessage(
      {
        content: "model-facing XML is intentionally hidden",
        details: {
          omitted: 0,
          tasks: [
            {
              exitCode: 0,
              id: running.id,
              name: running.name,
              output: "all tests passed",
              status: "completed",
            },
          ],
        },
      },
      { expanded: true, outputPad: 1 },
      theme
    );

    for (const component of [call, result, completion]) {
      const lines = component.render(48);
      expect(lines.every((line) => visibleWidth(line) <= 48)).toBe(true);
    }
    const callText = stripTerminalSequences(call.render(80).join("\n"));
    const inlineCallText = callText.replaceAll(/\s+/gu, " ");
    expect(inlineCallText).toContain("policy wake");
    expect(inlineCallText).toContain("initial output watch + wake");
    expect(stripTerminalSequences(result.render(80).join("\n"))).toContain(
      "Running"
    );
    const completionText = stripTerminalSequences(
      completion.render(80).join("\n")
    );
    expect(completionText).toContain("1 task completed");
    expect(completionText).toContain("all tests passed");
    expect(completionText).not.toContain("model-facing XML");

    const collapsedCompletion = renderCompletionMessage(
      {
        content: "model-facing XML",
        details: {
          omitted: 0,
          tasks: [
            {
              exitCode: 0,
              id: running.id,
              name: running.name,
              output: "all tests passed",
              status: "completed",
            },
          ],
        },
      },
      { expanded: false, outputPad: 1 },
      theme
    );
    const collapsedLines = collapsedCompletion.render(80);
    const collapsedText = stripTerminalSequences(collapsedLines.join("\n"));
    expect(collapsedLines.length).toBe(1);
    expect(collapsedText).toContain(running.name);
    expect(collapsedText).toContain("exit 0");
    expect(collapsedText).not.toContain("1 task completed");
    expect(collapsedText).not.toContain("all tests passed");
  });
});


describe("compact transcript hints", () => {
  test("retains status, log path, byte counts and warnings without raw output", () => {
    const selected = task({ status: "failed", error: "timeout", exitCode: 1 });
    const hints = getBackgroundTaskHints({ args: { action: "logs" }, isError: false, isPartial: false, executionStarted: true,
      result: { content: [{ type: "text", text: "SECRET OUTPUT" }], details: { task: selected, totalBytes: 99, bytesRead: 10, truncated: true } } });
    expect(hints.status).toBe("error");
    expect(hints.error).toContain("timeout");
    expect(hints.outputPaths).toEqual([selected.logPath]);
    expect(hints.counts).toContainEqual({ label: "bytes", value: 99 });
    expect(hints.summary).toContain("truncated");
    expect(JSON.stringify(hints)).not.toContain("SECRET OUTPUT");
  });
  test("retains aggregate failures, omitted tasks and unavailable output", () => {
    const hints = getCompletionHints({ content: "SECRET", details: { omitted: 2, tasks: [
      { id: "one", name: "Build", status: "completed", exitCode: 0 },
      { id: "two", name: "Tests", status: "failed", exitCode: 7, error: "broken", outputError: "unreadable", outputTruncated: true },
    ] } });
    expect(hints.status).toBe("error");
    expect(hints.error).toContain("broken");
    expect(hints.summary).toContain("exit 7");
    expect(hints.summary).toContain("output unavailable");
    expect(hints.counts).toContainEqual({ label: "omitted", value: 2 });
    expect(JSON.stringify(hints)).not.toContain("SECRET");
  });
});

describe("background task status semantic node watcher health", () => {
  test("hides the node when 0 tasks are active and 0 watchers are enabled", () => {
    expect(buildTaskStatusSemanticNode([], [])).toBeUndefined();
  });
});
