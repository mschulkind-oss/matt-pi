/**
 * Encourage collection of completed todos when they crowd out active work.
 * Uses pi-manage-todo-list's result details; never replaces its tool or state.
 * Earlier tool results already preserve the complete records in session history.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function todoCleanup(pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => {
    if (event.toolName !== "manage_todo_list" || event.isError) return;
    const details = event.details as { todos?: unknown; error?: unknown } | undefined;
    if (!details || details.error || !Array.isArray(details.todos) || details.todos.length < 8) return;
    const completed = details.todos.filter(todo =>
      todo && typeof todo === "object" && todo.status === "completed",
    ).length;
    if (completed < details.todos.length / 2) return;
    return {
      content: [...event.content, { type: "text" as const, text:
        `Todo cleanup: ${completed} completed items are crowding the live list. ` +
        "After preserving a short outcome summary, omit the completed items in your next write. " +
        "Keep every other item with its ID, details, and status. Their full records remain in session history. " +
        "Do not invent tasks to maintain a minimum list size. This is list maintenance, not a new task.",
      }],
      structuredContent: event.structuredContent,
    };
  });
}
