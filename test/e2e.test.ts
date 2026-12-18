/**
 * End-to-end tests for the pi-manage-todo-list extension.
 *
 * Each test loads the real extension (src/index.ts) into a fake pi runtime and
 * exercises it the way the runtime would — calling the registered tool, running
 * the /todos command, and firing lifecycle events — then asserts on the observable
 * side effects: tool results, the widget above the editor, and notifications.
 */

import { visibleWidth } from "@earendil-works/pi-tui";
import { Compile } from "typebox/compile";
import { beforeEach, describe, expect, it } from "vitest";
import createExtension from "../src/index.js";
import { ManageTodoListParams } from "../src/tool.js";
import type { TodoItem } from "../src/types.js";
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
} from "./harness.js";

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

describe("extension wiring", () => {
  it("registers the tool, the /todos command, and lifecycle handlers", () => {
    const s = setup();

    expect(s.tool()).toBeDefined();
    expect(s.tool().name).toBe("manage_todo_list");
    expect(s.tool().parameters).toBeDefined();

    expect(s.command("todos")).toBeDefined();
    expect(s.command("todos").description).toMatch(/todo/i);

    for (const event of ["session_start", "session_tree", "turn_start", "turn_end"]) {
      expect(s.handlers.get(event)?.length).toBeGreaterThan(0);
    }
  });
});

describe("write → widget → read cycle", () => {
  let s: MockPi & MockContext;

  beforeEach(async () => {
    s = setup();
    // A turn begins, which is when the runtime hands us a context.
    await s.fire("turn_start", s.ctx);
  });

  it("writes todos, reports progress, and renders the widget", async () => {
    const result = await write(s, todos(["not-started", "not-started", "not-started"]));

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("0/3 completed");
    expect(textOf(result)).not.toContain("Small todo list");
    expect(result.details.todos).toHaveLength(3);

    const lines = renderWidget(s.widgets);
    expect(lines).toBeDefined();
    const widget = (lines as string[]).join("\n");
    expect(widget).toContain("Todo List");
    expect(widget).toContain("3 remaining");
    expect(widget).toContain("Task 1");
    expect(widget).toContain("Task 3");
  });

  it("reads the in-memory list back as JSON", async () => {
    await write(s, todos(["in-progress", "not-started"]));

    const result = await read(s);
    const parsed = JSON.parse(textOf(result));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: 1, title: "Task 1", status: "in-progress" });
    expect(result.details.operation).toBe("read");
  });

  it("reports an empty list before anything is written", async () => {
    const result = await read(s);
    expect(textOf(result)).toContain("No todos");
    expect(result.details.todos).toHaveLength(0);
  });
});

describe("progress tracking and widget styling", () => {
  it("reflects mixed statuses in stats and styles items distinctly", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    const result = await write(s, todos(["completed", "in-progress", "not-started"]));
    expect(textOf(result)).toContain("1/3 completed");

    const widget = (renderWidget(s.widgets) as string[]).join("\n");
    expect(widget).toContain("2 remaining");
    // Completed items remain in state but do not consume persistent widget rows.
    expect(widget).not.toContain("Task 1");
    expect(result.details.todos).toHaveLength(3);
    // In-progress / not-started titles are shown verbatim.
    expect(widget).toContain("Task 2");
    expect(widget).toContain("Task 3");
    expect(widget).not.toContain("~Task 2~");
  });
});

describe("complete replacement semantics", () => {
  it("a second write fully replaces the first list", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    await write(s, todos(["not-started", "not-started", "not-started"]));

    const second = [
      { id: 10, title: "Only remaining task", description: "kept", status: "completed" as const },
      { id: 11, title: "Second remaining task", description: "kept", status: "not-started" as const },
    ];
    await write(s, second);

    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed).toHaveLength(2);
    expect(parsed.map((t: { title: string }) => t.title)).toEqual([
      "Only remaining task",
      "Second remaining task",
    ]);
    // None of the original tasks survive.
    expect(parsed.some((t: { title: string }) => t.title === "Task 1")).toBe(false);
  });
});

describe("validation", () => {
  let s: MockPi & MockContext;

  beforeEach(async () => {
    s = setup();
    await s.fire("turn_start", s.ctx);
  });

  it("rejects a write with missing/invalid fields and leaves state untouched", async () => {
    await write(s, todos(["completed", "not-started", "not-started"]));
    const widgetBefore = renderWidget(s.widgets);

    const bad = [
      { id: 1, title: "", description: "no title", status: "not-started" },
      { id: 2, title: "Bad status", description: "x", status: "doing" },
      { title: "No id", description: "x", status: "completed" },
    ] as never;
    const result = await write(s, bad);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Validation failed");
    expect(result.details.error).toBeTruthy();

    // The previously valid list is still intact.
    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed).toHaveLength(3);
    expect(parsed[0].status).toBe("completed");
    // Widget was not clobbered with the bad data.
    expect(renderWidget(s.widgets)).toEqual(widgetBefore);
  });

  it("collects one error per offending field", async () => {
    const bad = [{ id: "x", title: "", description: "", status: "nope" }] as never;
    const result = await write(s, bad);

    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toMatch(/id/);
    expect(text).toMatch(/title/);
    expect(text).toMatch(/description/);
    expect(text).toMatch(/status/);
  });

  it("distinguishes a missing id from a wrong-typed id", async () => {
    // A null/absent id must yield the "missing 'id'" message specifically — not
    // the "must be a number" message, which is for a present-but-wrong-typed id.
    const missing = [{ title: "No id", description: "x", status: "completed" }] as never;
    expect(textOf(await write(s, missing))).toMatch(/missing 'id'/);

    const wrongType = [{ id: "x", title: "Bad id", description: "x", status: "completed" }] as never;
    const wrongText = textOf(await write(s, wrongType));
    expect(wrongText).toMatch(/'id' must be a number/);
    expect(wrongText).not.toMatch(/missing 'id'/);
  });

  it("errors when a write omits todoList entirely", async () => {
    const result = await s
      .tool()
      .execute("call-x", { operation: "write" }, undefined, undefined, s.ctx);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/todoList is required/i);
  });
});

describe("small lists are valid plans", () => {
  it.each([0, 1, 2, 3])("does not warn for %i items", async (count) => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const result = await write(s, todos(Array.from({ length: count }, () => "not-started" as const)));
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).not.toContain("Small todo list");
  });
});

describe("/todos command", () => {
  it("clears todos and removes the widget", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["completed", "not-started", "not-started"]));
    expect(renderWidget(s.widgets)).toBeDefined();

    await s.command("todos").handler("clear", s.ctx);
    const entry = s.entries.at(-1);
    expect(entry?.customType).toBe("work-control-todo-v1");
    expect((entry?.data as { details: { todos: unknown[] } }).details.todos).toEqual([]);
    const restored = setup(s.entries);
    await restored.fire("session_start", restored.ctx);
    expect(textOf(await read(restored))).toContain("No todos");

    expect(textOf(await read(s))).toContain("No todos");
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(s.notifications.at(-1)?.message).toMatch(/cleared/i);
  });

  it("reports stats when todos exist", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["completed", "completed", "not-started"]));

    await s.command("todos").handler("", s.ctx);

    expect(s.notifications.at(-1)?.message).toContain("2/3");
    expect(renderWidget(s.widgets)).toBeDefined();
  });

  it("notifies when there are no todos", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    await s.command("todos").handler("", s.ctx);

    expect(s.notifications.at(-1)?.message).toMatch(/no todos/i);
  });
});

describe("session persistence / reconstruction", () => {
  it("rebuilds state from a persisted tool result on session_start", async () => {
    const persisted = todos(["completed", "in-progress", "not-started"]);
    const s = setup([todoResultEntry(persisted)]);

    await s.fire("session_start", s.ctx);

    // Widget reflects the reconstructed list...
    const widget = (renderWidget(s.widgets) as string[]).join("\n");
    expect(widget).toContain("2 remaining");
    expect(widget).not.toContain("Task 1");

    // ...and a read returns it without any new write.
    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed).toHaveLength(3);
    expect(parsed[1].status).toBe("in-progress");
  });

  it("uses the latest tool result when several are present", async () => {
    const branch = [
      todoResultEntry(todos(["not-started", "not-started"])),
      todoResultEntry(todos(["completed", "completed", "completed"])),
    ];
    const s = setup(branch);

    await s.fire("session_start", s.ctx);

    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(JSON.parse(textOf(await read(s)))).toHaveLength(3);
  });

  it("reconstructs on session_tree navigation too", async () => {
    const s = setup([todoResultEntry(todos(["completed", "not-started"]))]);
    await s.fire("session_tree", s.ctx);
    expect((renderWidget(s.widgets) as string[]).join("\n")).toContain("1 remaining");
  });

  it("ignores unrelated session entries", async () => {
    // The other tool's result carries a *populated* todos payload. Only the
    // toolName filter stops it from being loaded — if that filter regressed,
    // these todos would render, so this asserts the filter specifically.
    const branch = [
      { type: "message", message: { role: "user", content: "hello" } },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "some_other_tool",
          details: { operation: "write", todos: todos(["completed", "completed", "completed"]) },
        },
      },
    ];
    const s = setup(branch);

    await s.fire("session_start", s.ctx);

    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(textOf(await read(s))).toContain("No todos");
  });
});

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

    const widget = (renderWidget(s.widgets) as string[]).join("\n");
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

describe("tool result rendering", () => {
  it("leaves the shell to core with the existing expandable renderers", () => {
    const s = setup();
    expect(s.tool().renderShell).toBeUndefined();
  });

  it("renderCall shows operation and item count", () => {
    const s = setup();

    const w = recordingTheme();
    s.tool().renderCall(
      { operation: "write", todoList: todos(["not-started", "not-started", "not-started"]) },
      w.theme
    );
    expect(w.text()).toContain("write");
    expect(w.text()).toContain("3 items");

    const one = recordingTheme();
    s.tool().renderCall({ operation: "write", todoList: todos(["not-started"]) }, one.theme);
    expect(one.text()).toContain("1 item");
    expect(one.text()).not.toContain("1 items");

    const r = recordingTheme();
    s.tool().renderCall({ operation: "read" }, r.theme);
    expect(r.text()).toContain("read");
  });

  it("renderResult summarizes when collapsed and lists items when expanded", () => {
    const s = setup();
    const ok = {
      content: [{ type: "text", text: "" }],
      details: { operation: "write", todos: todos(["completed", "not-started"]) },
    };

    const collapsed = recordingTheme();
    s.tool().renderResult(ok, { expanded: false }, collapsed.theme);
    expect(collapsed.text()).toContain("1/2 completed");
    expect(collapsed.text()).not.toContain("Task 1");

    const expanded = recordingTheme();
    s.tool().renderResult(ok, { expanded: true }, expanded.theme);
    expect(expanded.text()).toContain("1/2 completed");
    expect(expanded.text()).toContain("Task 1");
    expect(expanded.text()).toContain("Task 2");
  });

  it("renderResult surfaces an error from the details", () => {
    const s = setup();
    const errored = {
      content: [{ type: "text", text: "" }],
      details: { operation: "write", todos: [], error: "boom" },
    };

    const err = recordingTheme();
    s.tool().renderResult(errored, { expanded: true }, err.theme);
    expect(err.text()).toContain("boom");
  });

  it("renderResult falls back to the content text when details are absent", () => {
    const s = setup();
    const r = recordingTheme();
    const node = s
      .tool()
      .renderResult({ content: [{ type: "text", text: "plain message" }] }, { expanded: true }, r.theme);
    // No theming is applied on the fallback path, so the text lives on the node itself.
    expect(JSON.stringify(node)).toContain("plain message");
  });

  it("renderResult shows 'No todos' when the list is empty", () => {
    const s = setup();
    const r = recordingTheme();
    s.tool().renderResult(
      { content: [{ type: "text", text: "" }], details: { operation: "read", todos: [] } },
      { expanded: true },
      r.theme
    );
    expect(r.text()).toContain("No todos");
  });
});

describe("turn_end re-syncs the widget", () => {
  it("renders in-memory state on turn_end even when the write could not draw it", async () => {
    // Write before any context exists: the state is stored, but onTodoUpdate
    // no-ops (no currentCtx yet), so the widget is NOT drawn by the write itself.
    const s = setup();
    await write(s, todos(["completed", "completed", "not-started"]));
    expect(renderWidget(s.widgets)).toBeUndefined();

    // turn_end is the first moment the extension is handed a context — it must
    // render the already-stored state. If the turn_end handler did nothing, the
    // widget would stay undefined and this assertion would fail.
    await s.fire("turn_end", s.ctx);
    expect((renderWidget(s.widgets) as string[]).join("\n")).toContain("1 remaining");
  });
});

describe("write without an active turn context", () => {
  it("persists state without throwing when no context has been seen yet", async () => {
    // No turn_start / session_start fired — currentCtx is undefined inside the
    // extension, so onTodoUpdate must no-op rather than crash.
    const s = setup();

    const result = await write(s, todos(["not-started", "not-started", "not-started"]));
    expect(result.isError).toBeFalsy();
    expect(result.details.todos).toHaveLength(3);

    // State persisted even though no widget could be drawn yet.
    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed).toHaveLength(3);
    // The widget was never set because there was no context to draw into.
    expect(renderWidget(s.widgets)).toBeUndefined();
  });
});

describe("multiple in-progress items are allowed", () => {
  it("accepts more than one in-progress todo (v0.2.0 parallel-work behavior)", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);

    const result = await write(s, todos(["in-progress", "in-progress", "completed"]));

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("1/3 completed");
    const parsed = JSON.parse(textOf(await read(s)));
    expect(parsed.filter((t: { status: string }) => t.status === "in-progress")).toHaveLength(2);
  });
});

describe("empty-array write", () => {
  it("clears the list and removes the widget without a warning", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["completed", "not-started", "not-started"]));
    expect(renderWidget(s.widgets)).toBeDefined();

    const result = await write(s, []);

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("0/0 completed");
    expect(textOf(result)).not.toContain("Small todo list");
    // Empty list => widget is torn down.
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(textOf(await read(s))).toContain("No todos");
  });
});

describe("reconstruction can clear a previously loaded list", () => {
  it("navigating to a branch with no todos empties existing state", async () => {
    // Start with a populated branch and reconstruct it.
    const s = setup([todoResultEntry(todos(["completed", "not-started"]))]);
    await s.fire("session_start", s.ctx);
    expect((renderWidget(s.widgets) as string[]).join("\n")).toContain("1 remaining");

    // Point the same context at an empty branch and re-fire (as tree navigation would).
    (s.ctx as unknown as { sessionManager: { getBranch: () => unknown[] } }).sessionManager.getBranch =
      () => [];
    await s.fire("session_tree", s.ctx);

    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(textOf(await read(s))).toContain("No todos");
  });
});


describe("unfinished widget accountability", () => {
  it("keeps unfinished promises visible and removes the widget only when all are completed", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["completed", "in-progress", "not-started"]));
    const shown = (renderWidget(s.widgets) as string[]).join("\n");
    expect(shown).not.toContain("Task 1");
    expect(shown).toContain("Task 2");
    expect(shown).toContain("Task 3");
    await write(s, todos(["completed", "completed", "completed"]));
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(JSON.parse(textOf(await read(s)))).toHaveLength(3);
    await write(s, todos(["completed", "in-progress", "completed"]));
    expect((renderWidget(s.widgets) as string[]).join("\n")).toContain("Task 2");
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
    const lines = renderWidget(s.widgets) as string[];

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

    expect((renderWidget(s.widgets) as string[])[0]).toBe(" Todo List — 11 remaining");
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
    expect(positions(renderWidget(s.widgets) as string[])).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    expect((renderWidget(s.widgets) as string[])[0]).toContain("10 remaining");
    expect(JSON.parse(textOf(await read(s)))).toEqual(completed);

    const next = [
      ...completed.filter((item) => item.status !== "completed").reverse(),
      { id: 999, title: "Appended work", description: "An independent canonical ID", status: "not-started" as const },
    ];
    const result = await write(s, next);
    const lines = renderWidget(s.widgets) as string[];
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
    const lines = renderWidget(s.widgets) as string[];

    expect(lines[0]).toContain("11 remaining");
    expect(positions(lines)).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
    expect(JSON.stringify(branch)).toBe(original);
  });

  it("clears zero-remaining widgets without clearing completed canonical state", async () => {
    const list = sparseTodos().map((item) => ({ ...item, status: "completed" as const }));
    const s = setup([todoResultEntry(list)]);
    await s.fire("session_start", s.ctx);
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
    await s.fire("turn_start", s.ctx);
    const result = await write(s, list);
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect(textOf(result)).toContain("12/12 completed");
    expect(result.details.todos).toEqual(list);
    await write(s, []);
    expect(renderWidget(s.widgets)).toBeUndefined();
    expect((await read(s)).details.todos).toEqual([]);
  });

  it.each([12, 20, 80, 120])("preserves Unicode, ANSI styling, and cell bounds at width %i", async (width) => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    const list = sparseTodos().map((item) => ({ ...item, title: `界 🧪 e\u0301 ${item.title}` }));
    await write(s, list);
    const styled: Array<{ role: string; text: string }> = [];
    const theme = {
      fg: (role: string, text: string) => {
        styled.push({ role, text });
        return `\u001b[35m${text}\u001b[0m`;
      },
    };
    const factory = s.widgets.get("todo-list");
    expect(factory).toBeDefined();
    const component = factory!({}, theme) as { render: (width: number) => string[] };
    const lines = component.render(width);
    const plain = lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));

    expect(lines).toHaveLength(12);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(positions(plain)).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    expect(styled).toContainEqual({ role: "warning", text: "界 🧪 e\u0301 Work 15" });
    expect(styled).not.toContainEqual({ role: "warning", text: "界 🧪 e\u0301 Work 24" });
    expect(JSON.parse(textOf(await read(s)))).toEqual(list);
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
    expect(renderWidget(s.widgets)?.join("\n")).toContain("Nested authoritative item");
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
  it("emits a semantic list node when uiCapabilities.semantic is true and clears when empty", async () => {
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
    expect(surf?.node).toMatchObject({
      kind: "list",
      title: "Todo List — 2 remaining",
      items: [
        { id: "1", label: "1. Task 1", checked: false, badge: "in-progress" },
        { id: "2", label: "2. Task 2", checked: false },
      ],
    });

    await write(s, todos(["completed", "completed"]));
    expect(s.semanticSurfaces.has("todo-list")).toBe(false);
  });

  it("falls back to ANSI widget lines when uiCapabilities.semantic is absent", async () => {
    const s = setup();
    await s.fire("turn_start", s.ctx);
    await write(s, todos(["in-progress"]));
    expect(s.semanticSurfaces.size).toBe(0);
    expect(renderWidget(s.widgets)?.join("\n")).toContain("Task 1");
  });
});
