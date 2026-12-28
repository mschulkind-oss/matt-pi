/**
 * manage_todo_list tool — replicates GitHub Copilot's manage_todo_list.
 *
 * Single tool with two operations:
 * - read:  Return the current todo list
 * - write: Replace the entire todo list (complete replacement, not partial)
 */

import { type Static, StringEnum } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionContext,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  type TArray,
  type TNumber,
  type TObject,
  type TOptional,
  type TString,
  type TUnsafe,
  Type,
} from "typebox";
import type { TodoStateManager } from "./state-manager.js";
import type { TodoDetails } from "./types.js";
import { STATUS_ICONS } from "./ui/todo-widget.js";

// --- Schema ---

// Explicit schema types: StringEnum comes from the pi-ai peer, which pins its own nested typebox,
// so the inferred type would name that copy's TUnsafe and fail declaration emit (TS2883).
// Naming the types from this package's typebox keeps the emitted declarations portable.
type TodoItemSchemaType = TObject<{
  id: TNumber;
  title: TString;
  description: TString;
  status: TUnsafe<"not-started" | "in-progress" | "completed">;
  criterion: TOptional<TString>;
}>;

type ManageTodoListParamsType = TObject<{
  operation: TUnsafe<"write" | "read">;
  todoList: TOptional<TArray<TodoItemSchemaType>>;
}>;

const TodoItemSchema: TodoItemSchemaType = Type.Object({
  id: Type.Number({ description: "Unique identifier for the todo. Use sequential numbers starting from 1." }),
  title: Type.String({ description: "Concise action-oriented todo label (3-7 words). Displayed in UI." }),
  description: Type.String({
    description: "Detailed context, requirements, or implementation notes. Include file paths, specific methods, or acceptance criteria.",
  }),
  status: StringEnum(["not-started", "in-progress", "completed"] as const, {
    description: "not-started: Not begun | in-progress: Currently working (multiple allowed for parallel work) | completed: Fully finished with no blockers",
  }),
  criterion: Type.Optional(
    Type.String({
      description:
        "How this item is judged done, in one checkable sentence. Applied by a judge outside the coordinator, never by the coordinator.",
    })
  ),
});

export const ManageTodoListParams: ManageTodoListParamsType = Type.Object({
  operation: StringEnum(["write", "read"] as const, {
    description:
      "write: Replace entire todo list with new content. read: Retrieve current todo list. ALWAYS provide complete list when writing - partial updates not supported.",
  }),
  todoList: Type.Optional(
    Type.Array(TodoItemSchema, {
      description:
        "Complete array of all todo items (required for write operation, ignored for read). Must include ALL items - both existing and new.",
    })
  ),
});

export type ManageTodoListInput = Static<typeof ManageTodoListParams>;

// --- Tool Description ---

export const TOOL_DESCRIPTION = `Manage a structured todo list to track progress and plan tasks throughout your coding session. Use this tool VERY frequently to ensure task visibility and proper planning.

When to use this tool:
- Complex multi-step work requiring planning and tracking
- When user provides multiple tasks or requests (numbered/comma-separated)
- After receiving new instructions that require multiple steps
- BEFORE starting work on any todo (mark as in-progress)
- IMMEDIATELY after completing each todo (mark completed individually)
- When breaking down larger tasks into smaller actionable steps
- To give users visibility into your progress and planning

When NOT to use:
- Single, trivial tasks that can be completed in one step
- Purely conversational/informational requests
- When just reading files or performing simple searches

CRITICAL workflow:
1. Plan tasks by writing todo list with specific, actionable items
2. Mark todo(s) as in-progress before starting work
3. Complete the work for that specific todo
4. Mark that todo as completed IMMEDIATELY
5. Move to next todo and repeat

Todo states:
- not-started: Todo not yet begun
- in-progress: Currently working (multiple allowed for parallel work/subagents)
- completed: Finished successfully

IMPORTANT: Mark todos completed as soon as they are done. Do not batch completions.`;

// --- Tool Factory ---

export function createManageTodoListTool(state: TodoStateManager, onUpdate: () => void) {
  return {
    name: "manage_todo_list",
    label: "Todo List",
    description: TOOL_DESCRIPTION,
    parameters: ManageTodoListParams,

    // Structurally typed public hints input; old SDKs ignore the extra method.
    getCompactHints(input: {
      args: ManageTodoListInput;
      result?: AgentToolResult<TodoDetails | undefined>;
      isError: boolean;
      isPartial: boolean;
      executionStarted: boolean;
    }) {
      const details = input.result?.details;
      const todos = details?.todos;
      const completed = todos?.filter((todo) => todo.status === "completed").length ?? 0;
      const active = todos?.filter((todo) => todo.status === "in-progress").length ?? 0;
      const failed = input.isError || Boolean(details?.error);
      const status: "error" | "running" | "completed" | "info" = failed ? "error" : input.isPartial || (!input.result && input.executionStarted) ? "running" : input.result ? "completed" : "info";
      return {
        label: "Todos",
        status,
        error: failed ? (details?.error ?? "Todo operation failed").slice(0, 160) : undefined,
        summary: input.args.operation,
        progress: todos ? { completed, total: todos.length } : undefined,
        counts: todos ? [{ label: "active", value: active }, { label: "pending", value: todos.length - completed - active }] : undefined,
      };
    },

    async execute(
      _toolCallId: string,
      params: ManageTodoListInput,
      _signal: AbortSignal | undefined,
      _onStreamUpdate: AgentToolUpdateCallback<TodoDetails | undefined> | undefined,
      _ctx: ExtensionContext
    ) {
      if (params.operation === "read") {
        const todos = state.read();
        return {
          content: [
            {
              type: "text" as const,
              text: todos.length
                ? JSON.stringify(todos, null, 2)
                : "No todos. Use write operation to create a todo list.",
            },
          ],
          details: { operation: "read", todos } as TodoDetails,
        };
      }

      // --- write ---
      const todoList = params.todoList;
      if (!todoList || !Array.isArray(todoList)) {
        return {
          content: [{ type: "text" as const, text: "Error: todoList is required for write operation." }],
          details: { operation: "write", todos: state.read(), error: "todoList required" } as TodoDetails,
          isError: true,
        };
      }

      const validation = state.validate(todoList);
      if (!validation.valid) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Validation failed:\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
            },
          ],
          details: { operation: "write", todos: state.read(), error: validation.errors.join("; ") } as TodoDetails,
          isError: true,
        };
      }

      state.write(todoList);
      onUpdate();

      const stats = state.getStats();
      const todos = state.read();

      // Short plans and an empty list after cleanup are normal, not warnings.
      const message = `Todos have been modified successfully. ${stats.completed}/${stats.total} completed. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable.`;

      return {
        content: [
          {
            type: "text" as const,
            text: message,
          },
        ],
        details: { operation: "write", todos } as TodoDetails,
      };
    },

    renderCall(args: ManageTodoListInput, theme: Theme) {
      let text = theme.fg("toolTitle", theme.bold("manage_todo_list "));
      text += theme.fg("muted", args.operation);

      if (args.operation === "write" && args.todoList) {
        const count = args.todoList.length;
        text += theme.fg("dim", ` (${count} item${count !== 1 ? "s" : ""})`);
      }

      return new Text(text, 0, 0);
    },

    renderResult(
      result: AgentToolResult<TodoDetails | undefined>,
      { expanded }: ToolRenderResultOptions,
      theme: Theme
    ) {
      const details = result.details;
      if (!details) {
        const first = result.content[0];
        return new Text(first && "text" in first ? first.text : "", 0, 0);
      }

      if (details.error) {
        return new Text(theme.fg("error", `✗ ${details.error}`), 0, 0);
      }

      const todos = details.todos;
      const completed = todos.filter((t) => t.status === "completed").length;
      const total = todos.length;

      if (total === 0) {
        return new Text(theme.fg("dim", "No todos"), 0, 0);
      }

      let text = theme.fg("success", "✓ ") + theme.fg("muted", `${completed}/${total} completed`);

      if (expanded) {
        for (const todo of todos) {
          const iconChar = STATUS_ICONS[todo.status] ?? "?";
          const icon =
            todo.status === "completed"
              ? theme.fg("success", iconChar)
              : todo.status === "in-progress"
                ? theme.fg("warning", iconChar)
                : theme.fg("dim", iconChar);
          const title =
            todo.status === "completed"
              ? theme.fg("dim", todo.title)
              : todo.status === "in-progress"
                ? theme.fg("warning", todo.title)
                : theme.fg("muted", todo.title);
          text += `\n  ${icon} ${theme.fg("accent", `${todo.id}.`)} ${title}`;
        }
      }

      return new Text(text, 0, 0);
    },
  };
}
