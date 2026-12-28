/**
 * End-to-end tests for the pi-manage-todo-list extension.
 *
 * Each test loads the real extension (src/index.ts) into a fake pi runtime and
 * exercises it the way the runtime would — calling the registered tool, running
 * the /todos command, and firing lifecycle events — then asserts on the observable
 * side effects: tool results, the widget above the editor, and notifications.
 */

import { Compile } from "typebox/compile";
import { beforeEach, describe, expect, it } from "vitest";
import createExtension from "../../src/index.js";
import { ManageTodoListParams } from "../../src/tool.js";
import type { TodoItem } from "../../src/types.js";
import {
  createMockContext,
  createMockPi,
  type MockContext,
  type MockPi,
  recordingTheme,
  renderWidget,
  textOf,
  todoResultEntry,
  todos,
} from "../harness.js";

/** Load the extension and return its harness plus a fresh context. */
function setup(branch: unknown[] = []): MockPi & MockContext {
  const pi = createMockPi();
  createExtension(pi.pi);
  const mockCtx = createMockContext(branch);
  return { ...pi, ...mockCtx };
}

async function write(s: MockPi & MockContext, list: ReturnType<typeof todos>) {
  return s.tool().execute("call-write", { operation: "write", todoList: list }, undefined, undefined, s.ctx);
}

async function read(s: MockPi & MockContext) {
  return s.tool().execute("call-read", { operation: "read" }, undefined, undefined, s.ctx);
}

describe("item completion criterion", () => {
  const CRITERION = "the gate is green on a clean tree";
  const list: TodoItem[] = [
    { id: 1, title: "Land the fix", description: "do the work", status: "in-progress", criterion: CRITERION },
  ];
  const base = { id: 1, title: "Task 1", description: "do the work", status: "not-started" };
  const writeArgs = (criterion: unknown) => ({ operation: "write", todoList: [{ ...base, criterion }] });

  it("declares an optional string criterion on the item schema", () => {
    const item = (ManageTodoListParams as any).properties.todoList.items;
    expect(item.properties.criterion).toMatchObject({ type: "string" });
    expect(item.required ?? []).not.toContain("criterion");
  });

  it("takes a string criterion, rejects a non-string, and tolerates an empty one", () => {
    // The declared schema is the surface that admits or rejects the field: the tool's own
    // validate() checks the required fields only, and an absent optional field is normal.
    const check = Compile(ManageTodoListParams);
    expect(check.Check(writeArgs(CRITERION))).toBe(true);
    expect(check.Check(writeArgs(123))).toBe(false);
    expect(check.Check(writeArgs(""))).toBe(true);
    expect(check.Check({ operation: "write", todoList: [base] })).toBe(true);
  });

  it("survives a write and a read", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    const result = await write(s, list);
    expect(result.isError).toBeFalsy();
    expect(result.details.todos[0].criterion).toBe(CRITERION);
    expect(JSON.parse(textOf(await read(s)))[0].criterion).toBe(CRITERION);
  });

  it("survives reconstruction from a persisted tool result", async () => {
    const s = setup([todoResultEntry(list)]);

    await s.fire("session_start", s.ctx);

    expect(JSON.parse(textOf(await read(s)))[0].criterion).toBe(CRITERION);
  });

  it("survives a re-render without being drawn in the widget", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, list);

    // turn_end is where the widget is redrawn.
    await s.fire("turn_end", s.ctx);

    const widget = (renderWidget(s.semanticSurfaces) as string[]).join("\n");
    expect(widget).toContain("Land the fix");
    expect(widget).not.toContain(CRITERION);
    expect(JSON.parse(textOf(await read(s)))[0].criterion).toBe(CRITERION);
  });

  it("leaves an item without a criterion exactly as before", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    await write(s, todos(["not-started"]));

    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed[0]).toEqual({
      id: 1,
      title: "Task 1",
      description: "Do the work for task 1",
      status: "not-started",
    });
    expect("criterion" in parsed[0]).toBe(false);
  });

  it("does not declare rank or after fields on the item schema", () => {
    const item = (ManageTodoListParams as any).properties.todoList.items;
    expect(item.properties.rank).toBeUndefined();
    expect(item.properties.after).toBeUndefined();
  });
});

describe("unfinished widget accountability", () => {
  it("keeps unfinished promises visible and removes the widget only when all are completed", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["completed", "in-progress", "not-started"]));
    const shown = (renderWidget(s.semanticSurfaces) as string[]).join("\n");
    expect(shown).not.toContain("Task 1");
    expect(shown).toContain("Task 2");
    expect(shown).toContain("Task 3");
    await write(s, todos(["completed", "completed", "completed"]));
    expect(renderWidget(s.semanticSurfaces)).toBeUndefined();
    expect(JSON.parse(textOf(await read(s)))).toHaveLength(3);
    await write(s, todos(["completed", "in-progress", "completed"]));
    expect((renderWidget(s.semanticSurfaces) as string[]).join("\n")).toContain("Task 2");
  });
});

describe("compact metadata", () => {
  it("reports active plan progress and validation without payloads", async () => {
    const s = setup();
    const result = await write(s, todos(["completed", "in-progress"]));
    const input = { args: { operation: "write" }, result, isError: false, isPartial: false, executionStarted: true };
    const hints = s.tool().getCompactHints(input);
    expect(hints.progress).toEqual({ completed: 1, total: 2 });
    expect(hints.status).toBe("completed");
    expect(hints.summary).toBe("write");
    expect(hints.error).toBeUndefined();
    expect(hints.counts).toContainEqual({ label: "active", value: 1 });
    expect(JSON.stringify(hints)).not.toContain("Task 1");
    const failed = await write(s, undefined as any);
    expect(s.tool().getCompactHints({ ...input, result: failed, isError: true })).toMatchObject({ status: "error", error: "todoList required" });
    expect(s.tool().getCompactHints({ ...input, result: undefined, isPartial: true })).toMatchObject({ status: "running" });
    await write(s, []);
    expect(s.tool().getCompactHints({ ...input, result: await read(s) }).progress).toEqual({ completed: 0, total: 0 });
  });
});

describe("visible todo positions and remaining count", () => {
  function sparseTodos() {
    return [12, 15, 16, 18, 22, 23, 24, 25, 26, 27, 28, 29].map((id) => ({
      id,
      title: `Work ${id}`,
      description: `Canonical description ${id}`,
      status: id === 24 ? "completed" as const : id === 15 ? "in-progress" as const : "not-started" as const,
    }));
  }

  function positions(lines: string[]) {
    return lines.slice(1).map((line) => Number(line.match(/ (\d+)\. /)?.[1]));
  }

  it("numbers sparse unfinished rows consecutively without changing canonical IDs", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const list = sparseTodos();
    const result = await write(s, list);
    const lines = renderWidget(s.semanticSurfaces) as string[];

    expect(positions(lines)).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    expect(lines).toHaveLength(12);
    expect(lines.join("\n")).not.toContain("Work 24");
    expect(result.details.todos).toEqual(list);
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
    expect(list.map((item) => item.id)).toEqual([12, 15, 16, 18, 22, 23, 24, 25, 26, 27, 28, 29]);
  });

  it("reports visible remaining work while native tool progress keeps the complete plan", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const result = await write(s, sparseTodos());

    expect((renderWidget(s.semanticSurfaces) as string[])[0]).toBe("Todo List — 11 remaining");
    expect(textOf(result)).toContain("1/12 completed");
    expect(result.details.todos).toHaveLength(12);
    expect(s.tool().getCompactHints({
      args: { operation: "write" }, result, isError: false, isPartial: false, executionStarted: true,
    }).progress).toEqual({ completed: 1, total: 12 });
  });

  it("renumbers only visible positions after completion, removal, append, and reorder", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const completed = sparseTodos().map((item) => item.id === 12 ? { ...item, status: "completed" as const } : item);
    await write(s, completed);
    expect(positions(renderWidget(s.semanticSurfaces) as string[])).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    expect((renderWidget(s.semanticSurfaces) as string[])[0]).toContain("10 remaining");
    expect(JSON.parse(textOf(await read(s)))).toEqual(completed);

    const next = [
      ...completed.filter((item) => item.status !== "completed").reverse(),
      { id: 999, title: "Appended work", description: "An independent canonical ID", status: "not-started" as const },
    ];
    const result = await write(s, next);
    const lines = renderWidget(s.semanticSurfaces) as string[];
    expect(positions(lines)).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    expect(lines[1]).toContain("1. Work 29");
    expect(lines.at(-1)).toContain("11. Appended work");
    expect(lines.join("\n")).not.toContain("999.");
    expect(result.details.todos).toEqual(next);
    expect(JSON.parse(textOf(await read(s)))).toEqual(next);
  });

  it.each(["session_start", "session_tree"])("restores visible numbering through %s without rewriting history", async (event) => {
    const list = sparseTodos();
    const branch = [todoResultEntry(list)];
    const original = JSON.stringify(branch);
    const s = setup(branch);
    await s.fire(event, s.ctx);
    const lines = renderWidget(s.semanticSurfaces) as string[];

    expect(lines[0]).toContain("11 remaining");
    expect(positions(lines)).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
    expect(JSON.stringify(branch)).toBe(original);
  });

  it("clears zero-remaining widgets without clearing completed canonical state", async () => {
    const list = sparseTodos().map((item) => ({ ...item, status: "completed" as const }));
    const s = setup([todoResultEntry(list)]);
    await s.fire("session_start", s.ctx);
    expect(renderWidget(s.semanticSurfaces)).toBeUndefined();
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
    await s.fire("turn_start", s.ctx);
    const result = await write(s, list);
    expect(renderWidget(s.semanticSurfaces)).toBeUndefined();
    expect(textOf(result)).toContain("12/12 completed");
    expect(result.details.todos).toEqual(list);
    await write(s, []);
    expect(renderWidget(s.semanticSurfaces)).toBeUndefined();
    expect((await read(s)).details.todos).toEqual([]);
  });

  it("keeps Unicode labels and two-tone warning/accent spans on rows in the semantic node", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const list = sparseTodos().map((item) => ({ ...item, title: `界 🧪 e\u0301 ${item.title}` }));
    await write(s, list);
    const surface = s.semanticSurfaces.get("todo-list");
    const node = surface?.node as {
      kind: string;
      layout: string;
      children: Array<{
        kind: string;
        items: Array<{ id?: string; value: string; tone?: string; spans?: Array<{ text: string; tone?: string }> }>;
      }>;
    };

    expect(surface?.slot).toBe("aboveEditor");
    expect(node.kind).toBe("panel");
    expect(node.layout).toBe("stack");
    const itemEntries = node.children.slice(1).map((child) => child.items[0]);
    expect(itemEntries.some((item) => item.value.includes("界 🧪 e\u0301 Work 15"))).toBe(true);
    expect(itemEntries.some((item) => item.value.includes("Work 24"))).toBe(false);
    expect(itemEntries.filter((item) => item.tone === "warning").map((item) => item.spans)).toEqual([
      [
        { text: "  ◉ " },
        { text: "2.", tone: "accent" },
        { text: " " },
        { text: "界 🧪 e\u0301 Work 15", tone: "warning" },
      ],
    ]);
  });
});

describe("work-control-todo-v1 successful-result hydration", () => {
  const snapshot = (id: string, list: TodoItem[]) => ({ id, type: "custom", customType: "work-control-todo-v1",
    data: { version: 1, toolCallId: id, details: { operation: "write", todos: list } } });
  it("restores nested writes in the tool and widget; ignores duplicate delayed direct results", async () => {
    const first = todos(["not-started"]);
    const second = [{ ...first[0], id: 27, title: "Nested authoritative item" }];
    const delayed = { ...todoResultEntry(first), message: { ...todoResultEntry(first).message, toolCallId: "direct" } };
    const s = setup([snapshot("direct", first), snapshot("outer/1", second), delayed]);
    await s.fire("session_start", s.ctx);
    expect((await read(s)).details.todos).toEqual(second);
    expect(renderWidget(s.semanticSurfaces)?.join("\n")).toContain("Nested authoritative item");
    const later = setup([snapshot("outer/1", second), todoResultEntry(first)]);
    await later.fire("session_start", later.ctx);
    expect((await read(later)).details.todos).toEqual(first);
    const fresh = setup();
    await fresh.fire("session_start", fresh.ctx);
    expect((await read(fresh)).details.todos).toEqual([]);
  });
  it("ignores reads, errors, malformed snapshots and foreign versions", async () => {
    const first = todos(["not-started"]);
    const bad = snapshot("bad", first);
    const s = setup([snapshot("good", first),
      { ...bad, data: { ...bad.data, version: 2 } },
      { ...bad, data: { ...bad.data, details: { operation: "write", todos: [{ id: 9 }] } } },
      { ...bad, data: { ...bad.data, details: { operation: "write", todos: [], error: "failed" } } },
      { type: "message", message: { role: "toolResult", toolName: "manage_todo_list", isError: true, details: { operation: "write", todos: [] } } },
      { type: "message", message: { role: "toolResult", toolName: "manage_todo_list", details: { operation: "read", todos: [] } } },
    ]);
    await s.fire("session_start", s.ctx);
    expect((await read(s)).details.todos).toEqual(first);
  });
});

describe("semantic surface and ANSI fallback", () => {
  it("emits a two-tone semantic panel node when uiCapabilities.semantic is true and clears when empty", async () => {
    const pi = createMockPi();
    createExtension(pi.pi);
    const mockCtx = createMockContext([], { semantic: true });
    const s = { ...pi, ...mockCtx };
    await s.fire("turn_start", s.ctx);

    await write(s, todos(["in-progress", "not-started"]));
    expect(s.widgets.size).toBe(0);
    const surf = s.semanticSurfaces.get("todo-list");
    expect(surf).toBeDefined();
    expect(surf?.slot).toBe("aboveEditor");
    expect(surf?.node).toEqual({
      kind: "panel",
      layout: "stack",
      children: [
        {
          kind: "metricsBar",
          items: [
            {
              id: "header",
              label: "",
              value: "Todo List — 2 remaining",
              spans: [
                { text: "Todo List", tone: "accent" },
                { text: " " },
                { text: "— 2 remaining", tone: "muted" },
              ],
            },
          ],
        },
        {
          kind: "metricsBar",
          items: [
            {
              id: "1",
              label: "",
              value: "  ◉ 1. Task 1",
              tone: "warning",
              spans: [
                { text: "  ◉ " },
                { text: "1.", tone: "accent" },
                { text: " " },
                { text: "Task 1", tone: "warning" },
              ],
            },
          ],
        },
        {
          kind: "metricsBar",
          items: [
            {
              id: "2",
              label: "",
              value: "  ○ 2. Task 2",
              tone: undefined,
              spans: [
                { text: "  ○ " },
                { text: "2.", tone: "accent" },
                { text: " " },
                { text: "Task 2" },
              ],
            },
          ],
        },
      ],
    });
    expect(renderWidget(s.semanticSurfaces)).toEqual([
      "Todo List — 2 remaining",
      "  ◉ 1. Task 1",
      "  ○ 2. Task 2",
    ]);

    await write(s, todos(["completed", "completed"]));
    expect(s.semanticSurfaces.has("todo-list")).toBe(false);
  });

  it("emits semantic surfaces whenever setSemanticSurface is present, without uiCapabilities, and never calls setWidget", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["in-progress"]));
    expect(s.semanticSurfaces.get("todo-list")?.node).toMatchObject({ kind: "panel", layout: "stack" });
    expect(s.widgets.size).toBe(0);
  });
});
