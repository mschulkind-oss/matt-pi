/**
 * TodoWidget — read-only widget that shows the current todo list.
 *
 * Displayed above the editor using ctx.ui.setSemanticSurface() when the host
 * advertises `uiCapabilities?.semantic`, falling back to ctx.ui.setWidget().
 * Shows unfinished items in display order; canonical IDs and completed state are retained.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { TodoStateManager } from "../state-manager.js";

type SemanticAction = { id: string; label: string; shortcut?: string };
type SemanticListItem = {
  id: string;
  label: string;
  icon?: string;
  checked?: boolean;
  badge?: string;
  tone?: "default" | "muted" | "accent" | "warning" | "error" | "success";
};
type SemanticNode = {
  kind: "list";
  title?: string;
  items: SemanticListItem[];
  actions?: SemanticAction[];
};

const WIDGET_ID = "todo-list";

/** Status icons for each todo state */
export const STATUS_ICONS: Record<string, string> = {
  "completed": "✓",
  "in-progress": "◉ ",
  "not-started": "○",
};

function hasSemanticSurface(ctx: ExtensionContext): boolean {
  const ui = ctx.ui as ExtensionContext["ui"] & {
    uiCapabilities?: { semantic?: boolean };
    setSemanticSurface?: (key: string, slot: "aboveEditor", node: SemanticNode | undefined) => void;
  };
  return Boolean(ui?.uiCapabilities?.semantic && typeof ui.setSemanticSurface === "function");
}

/**
 * Update (or clear) the todo widget.
 * Call this after every state change.
 */
export function updateWidget(state: TodoStateManager, ctx: ExtensionContext): void {
  const todos = state.read().filter((todo) => todo.status !== "completed");

  if (hasSemanticSurface(ctx)) {
    const setSemantic = (ctx.ui as ExtensionContext["ui"] & {
      setSemanticSurface: (key: string, slot: "aboveEditor", node: SemanticNode | undefined) => void;
    }).setSemanticSurface;
    if (todos.length === 0) {
      setSemantic(WIDGET_ID, "aboveEditor", undefined);
      return;
    }
    const node: SemanticNode = {
      kind: "list",
      title: `Todo List — ${todos.length} remaining`,
      items: todos.map((todo, index) => ({
        id: String(todo.id),
        icon: (STATUS_ICONS[todo.status] ?? "⏳").trim(),
        label: `${index + 1}. ${todo.title}`,
        tone: todo.status === "in-progress" ? "warning" : undefined,
      })),
    };
    setSemantic(WIDGET_ID, "aboveEditor", node);
    return;
  }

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
  if (hasSemanticSurface(ctx)) {
    const setSemantic = (ctx.ui as ExtensionContext["ui"] & {
      setSemanticSurface: (key: string, slot: "aboveEditor", node: SemanticNode | undefined) => void;
    }).setSemanticSurface;
    setSemantic(WIDGET_ID, "aboveEditor", undefined);
    return;
  }
  ctx.ui.setWidget(WIDGET_ID, undefined);
}
