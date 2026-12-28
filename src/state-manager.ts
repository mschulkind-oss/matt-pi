/**
 * TodoStateManager — manages in-memory todo state and validation.
 *
 * State is persisted via tool result `details` (handled by the tool),
 * and reconstructed from session entries on reload.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TodoItem, TodoStats, ValidationResult } from "./types.js";

export class TodoStateManager {
  private todos: TodoItem[] = [];

  /** Return the current todo list */
  read(): TodoItem[] {
    return [...this.todos];
  }

  /** Replace the entire todo list (complete replacement semantics) */
  write(todos: TodoItem[]): void {
    this.todos = todos.map((t) => ({ ...t }));
  }

  /** Clear all todos */
  clear(): void {
    this.todos = [];
  }

  /** Get stats about the current list */
  getStats(): TodoStats {
    const total = this.todos.length;
    const completed = this.todos.filter((t) => t.status === "completed").length;
    const inProgress = this.todos.filter((t) => t.status === "in-progress").length;
    const notStarted = this.todos.filter((t) => t.status === "not-started").length;
    return { total, completed, inProgress, notStarted };
  }

  /**
   * Validate a todo list before writing.
   * Checks: required fields, valid statuses, max one in-progress, sequential IDs.
   */
  validate(todos: TodoItem[]): ValidationResult {
    const errors: string[] = [];

    if (!Array.isArray(todos)) {
      return { valid: false, errors: ["todoList must be an array"] };
    }

    const validStatuses = new Set(["not-started", "in-progress", "completed"]);

    for (let i = 0; i < todos.length; i++) {
      const item = todos[i];
      const prefix = `Item ${i + 1}`;

      // Required fields
      if (item.id == null) {
        errors.push(`${prefix}: missing 'id'`);
      } else if (typeof item.id !== "number") {
        errors.push(`${prefix}: 'id' must be a number`);
      }

      if (!item.title || typeof item.title !== "string") {
        errors.push(`${prefix}: missing or invalid 'title'`);
      }

      if (!item.description || typeof item.description !== "string") {
        errors.push(`${prefix}: missing or invalid 'description'`);
      }

      if (!item.status || !validStatuses.has(item.status)) {
        errors.push(`${prefix}: 'status' must be one of: not-started, in-progress, completed`);
      }
    }

    return { valid: errors.length === 0, errors };
  }

  /**
   * Reconstruct state from session entries.
   * Scans the current branch for tool results from manage_todo_list.
   */
  loadFromSession(ctx: ExtensionContext): void {
    this.todos = [];

    // Narrow wire contract shared with work-control: version 1 retains an actual successful
    // write result at tool_result time, before direct/outer transcript persistence. Nested
    // results never enter the transcript. Ignore delayed duplicates of snapshotted calls;
    // unsnapshotted legacy successful writes retain branch order.
    const entries = ctx.sessionManager.getBranch();
    const snapshots = new Map(entries.flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== "work-control-todo-v1") return [];
      const data = entry.data as { version?: unknown; toolCallId?: unknown; details?: unknown } | undefined;
      if (data?.version !== 1 || typeof data.toolCallId !== "string" || !data.toolCallId) return [];
      const todos = successfulTodoWrite(data.details);
      return todos === undefined ? [] : [[entry.id, { toolCallId: data.toolCallId, todos }] as const];
    }));
    const snapshotted = new Set([...snapshots.values()].map((snapshot) => snapshot.toolCallId));
    for (const entry of entries) {
      const snapshot = snapshots.get(entry.id);
      if (snapshot) { this.write(snapshot.todos); continue; }
      if (entry.type !== "message") continue;
      const msg = entry.message;
      if (msg.role !== "toolResult" || msg.toolName !== "manage_todo_list" || snapshotted.has(msg.toolCallId)) continue;
      const todos = successfulTodoWrite(msg.details, msg.isError);
      if (todos !== undefined) this.write(todos);
    }
  }
}

/** Validate the complete successful-result payload, never tool-call arguments or nested metadata. */
function successfulTodoWrite(details: unknown, isError: unknown = false): TodoItem[] | undefined {
  if (isError || !details || typeof details !== "object") return undefined;
  const result = details as { operation?: unknown; todos?: unknown; error?: unknown };
  if (result.operation !== "write" || result.error !== undefined || !Array.isArray(result.todos)) return undefined;
  if (!result.todos.every((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const item = raw as Partial<TodoItem>;
    return typeof item.id === "number" && Number.isFinite(item.id)
      && typeof item.title === "string" && item.title.length > 0
      && typeof item.description === "string" && item.description.length > 0
      && ["not-started", "in-progress", "completed"].includes(item.status as string)
      && (item.criterion === undefined || typeof item.criterion === "string");
  })) return undefined;
  return result.todos as TodoItem[];
}
