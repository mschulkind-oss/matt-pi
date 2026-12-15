/**
 * TodoWidget — read-only widget that shows the current todo list.
 *
 * Displayed above the editor using ctx.ui.setWidget().
 * Shows unfinished items in display order; canonical IDs and completed state are retained.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { TodoStateManager } from "../state-manager.js";

const WIDGET_ID = "todo-list";

/** Status icons for each todo state */
export const STATUS_ICONS: Record<string, string> = {
  "completed": "✓",
  "in-progress": "◉ ",
  "not-started": "○",
};

/**
 * Update (or clear) the todo widget.
 * Call this after every state change.
 */
export function updateWidget(state: TodoStateManager, ctx: ExtensionContext): void {
  const todos = state.read().filter((todo) => todo.status !== "completed");

  if (todos.length === 0) {
    ctx.ui.setWidget(WIDGET_ID, undefined);
    return;
  }

  ctx.ui.setWidget(WIDGET_ID, (_tui, theme) => {
    const lines: string[] = [];

    // Count only the unfinished items represented by this widget.
    const header =
      theme.fg("accent", " Todo List ") +
      theme.fg("muted", `— ${todos.length} remaining`);
    lines.push(header);

    // Visible positions are not the canonical task IDs used by state and tool results.
    for (const [index, todo] of todos.entries()) {
      const icon = STATUS_ICONS[todo.status] ?? "⏳";
      const position = theme.fg("accent", `${index + 1}.`);

      const title =
        todo.status === "in-progress" ? theme.fg("warning", todo.title) : todo.title;

      lines.push(`  ${icon} ${position} ${title}`);
    }

    return {
      render: (width: number) => lines.map((l) => truncateToWidth(l, width)),
      invalidate: () => {},
    };
  });
}

/** Clear the widget */
export function clearWidget(ctx: ExtensionContext): void {
  ctx.ui.setWidget(WIDGET_ID, undefined);
}
