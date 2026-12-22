import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ManageTodoListInput } from "../tool.js";
import type { TodoDetails } from "../types.js";

export interface ManageTodoListActivityInput {
  args?: ManageTodoListInput;
  result?: AgentToolResult<TodoDetails | undefined>;
  isError: boolean;
  isPartial: boolean;
  executionStarted: boolean;
}

export interface ManageTodoListProducerActivity {
  disposition: "activity";
  origin: "extension";
  reason: "receipt";
  label: string;
  summary?: string;
  status: "info" | "error" | "running" | "completed";
}

export function classifyManageTodoListActivity(
  input: ManageTodoListActivityInput
): ManageTodoListProducerActivity {
  const todos = input.result?.details?.todos;
  let summary: string | undefined;
  if (Array.isArray(todos)) {
    const completed = todos.filter((t) => t.status === "completed").length;
    summary = `${completed}/${todos.length} completed`;
  } else if (input.args?.operation === "write" && Array.isArray(input.args.todoList)) {
    summary = `${input.args.todoList.length} item${input.args.todoList.length === 1 ? "" : "s"}`;
  } else if (input.args?.operation) {
    summary = input.args.operation;
  }
  return {
    disposition: "activity",
    origin: "extension",
    reason: "receipt",
    label: "manage_todo_list",
    ...(summary ? { summary } : {}),
    status: input.isError
      ? "error"
      : input.result && !input.isPartial
        ? "completed"
        : input.executionStarted
          ? "running"
          : "info",
  };
}

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerTodoActivity(pi: ExtensionAPI): void {
  const activityApi = pi as ExtensionAPI & {
    registerToolActivity?: (
      name: string,
      provider: (input: Parameters<typeof classifyManageTodoListActivity>[0]) => ReturnType<typeof classifyManageTodoListActivity>,
    ) => () => void;
  };
  activityApi.registerToolActivity?.("manage_todo_list", classifyManageTodoListActivity);
}
