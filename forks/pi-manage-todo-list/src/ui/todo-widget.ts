/**
 * TodoWidget — read-only widget that shows the current todo list.
 *
 * Displayed above the editor through ctx.ui.setSemanticSurface() whenever the host exposes it.
 * Shows unfinished items in display order; canonical IDs and completed state are retained.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TodoStateManager } from "../state-manager.js";

// Minimal structural shim aligned with pi-coding-agent v1 `Semantic*` types. Kept local so this
// standalone fork compiles against the registry peer (>=0.74.0) without dependency changes.
type SemanticAction = { id: string; label: string; shortcut?: string };
type SemanticListItem = {
  id: string;
  label: string;
  icon?: string;
  checked?: boolean;
  badge?: string;
  tone?: "muted" | "accent" | "warning" | "error" | "success";
};
type SemanticNode = {
  kind: "list";
  title?: string;
  items: SemanticListItem[];
  actions?: SemanticAction[];
};
type SemanticSurfaceUI = {
  setSemanticSurface?: (
    key: string,
    slot: "aboveEditor",
    node: SemanticNode | undefined,
  ) => void;
};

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
  const ui = ctx.ui as ExtensionContext["ui"] & SemanticSurfaceUI;
  if (typeof ui?.setSemanticSurface !== "function") return;

  if (todos.length === 0) {
    ui.setSemanticSurface(WIDGET_ID, "aboveEditor", undefined);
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
  ui.setSemanticSurface(WIDGET_ID, "aboveEditor", node);
}

/** Clear the widget */
export function clearWidget(ctx: ExtensionContext): void {
  const ui = ctx.ui as ExtensionContext["ui"] & SemanticSurfaceUI;
  if (typeof ui?.setSemanticSurface !== "function") return;
  ui.setSemanticSurface(WIDGET_ID, "aboveEditor", undefined);
}
