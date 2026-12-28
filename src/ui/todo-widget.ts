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
type SemanticTone = "muted" | "accent" | "warning" | "error" | "success" | "text" | "dim";
type SemanticSpan = {
  text: string;
  tone?: SemanticTone;
};
type SemanticMetricItem = {
  id?: string;
  label: string;
  value: string;
  tone?: SemanticTone;
  spans?: SemanticSpan[];
};
type SemanticMetricsBarNode = {
  kind: "metricsBar";
  items: SemanticMetricItem[];
};
type SemanticNode =
  | SemanticMetricsBarNode
  | {
      kind: "panel";
      layout: "stack";
      children: SemanticNode[];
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
  const remainingLabel = `— ${todos.length} remaining`;
  const headerRow: SemanticMetricsBarNode = {
    kind: "metricsBar",
    items: [
      {
        id: "header",
        label: "",
        value: `Todo List ${remainingLabel}`,
        spans: [
          { text: "Todo List", tone: "accent" },
          { text: " " },
          { text: remainingLabel, tone: "muted" },
        ],
      },
    ],
  };

  const itemRows: SemanticMetricsBarNode[] = todos.map((todo, index) => {
    const icon = (STATUS_ICONS[todo.status] ?? "⏳").trim();
    const position = `${index + 1}.`;
    const isInProgress = todo.status === "in-progress";
    const titleSpan: SemanticSpan = isInProgress
      ? { text: todo.title, tone: "warning" }
      : { text: todo.title };
    return {
      kind: "metricsBar",
      items: [
        {
          id: String(todo.id),
          label: "",
          value: `  ${icon} ${position} ${todo.title}`,
          tone: isInProgress ? "warning" : undefined,
          spans: [
            { text: `  ${icon} ` },
            { text: position, tone: "accent" },
            { text: " " },
            titleSpan,
          ],
        },
      ],
    };
  });

  const node: SemanticNode = {
    kind: "panel",
    layout: "stack",
    children: [headerRow, ...itemRows],
  };
  ui.setSemanticSurface(WIDGET_ID, "aboveEditor", node);
}

/** Clear the widget */
export function clearWidget(ctx: ExtensionContext): void {
  const ui = ctx.ui as ExtensionContext["ui"] & SemanticSurfaceUI;
  if (typeof ui?.setSemanticSurface !== "function") return;
  ui.setSemanticSurface(WIDGET_ID, "aboveEditor", undefined);
}
