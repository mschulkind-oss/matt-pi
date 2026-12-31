import {
  keyHint,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type KeybindingsManager,
  matchesKey,
  stripTerminalSequences,
  Text,
  TruncatedText,
  truncateToWidth,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

import type {
  BackgroundTaskManager,
  CompletionPolicy,
  CreateTaskWatchInput,
  TaskLogs,
  TaskSnapshot,
  TaskStatus,
  TaskWatchCondition,
  TaskWatchSnapshot,
} from "./core.ts";
import type { WatcherHealthEntry } from "./matt-pi/watchers.ts";

export type BackgroundTaskAction =
  | "start"
  | "status"
  | "logs"
  | "stop"
  | "watch"
  | "unwatch"
  | "watchers";

export interface BackgroundTaskToolParams {
  action: BackgroundTaskAction;
  afterByte?: number;
  command?: string;
  completionPolicy?: CompletionPolicy;
  condition?: TaskWatchCondition;
  cwd?: string;
  fastExitWindowMs?: number;
  inactivitySeconds?: number;
  maxBytes?: number;
  maxFastExits?: number;
  minRestartIntervalMs?: number;
  name?: string;
  pattern?: string;
  restartPolicy?: import("./matt-pi/watchers.ts").WatcherRestartPolicy;
  taskId?: string;
  timeoutSeconds?: number;
  wake?: boolean;
  watch?: CreateTaskWatchInput;
  watcherId?: string;
  watchId?: string;
}

export interface BackgroundTaskToolDetails {
  task?: TaskSnapshot;
  tasks?: TaskSnapshot[];
  text?: string;
  output?: string;
  bytesRead?: number;
  droppedBytes?: number;
  nextByte?: number;
  startByte?: number;
  totalBytes?: number;
  truncated?: boolean;
  watch?: TaskWatchSnapshot;
  watcher?: import("./matt-pi/watchers.ts").PersistedWatcher;
  watchers?: import("./matt-pi/watchers.ts").PersistedWatcher[];
}

// Structural subset of CompactTranscriptHints so published older SDKs remain
// loadable. Core validates and lays out these values; this module never does.
export interface BackgroundHints {
  label: string;
  status?: "info" | "warning" | "error" | "running" | "completed" | "cancelled";
  error?: string;
  summary?: string;
  counts?: { label: string; value: number }[];
  outputPaths?: string[];
}
export {
  getBackgroundTaskHints,
  getCompletionHints,
  classifyBackgroundTaskToolActivity,
  classifyBackgroundTaskLineActivity,
  classifyBackgroundTaskWatchActivity,
  classifyBackgroundTaskCompletionActivity,
  type BackgroundProducerActivityItem,
  type BackgroundProducerActivity,
} from "./matt-pi/activity.ts";

export interface CompletionTaskDetails {
  error?: string;
  exitCode?: number | null;
  id: string;
  name: string;
  output?: string;
  outputError?: string;
  outputTruncated?: boolean;
  signal?: NodeJS.Signals | null;
  status: TaskStatus;
}

export interface CompletionDisplayDetails {
  omitted: number;
  tasks: CompletionTaskDetails[];
}

export interface WatchDisplayDetails {
  watches: readonly { taskId?: string; taskName?: string; condition?: string; pattern?: string; output?: string; summary?: string; detail?: string }[];
}

export interface LineDisplayDetails {
  deliveryIds?: readonly string[];
  lines: readonly {
    deliveryId?: string;
    droppedBefore?: number;
    lineCount?: number;
    taskId?: string;
    taskName?: string;
    watcherId?: string;
  }[];
}

/** Human-facing line-watcher batch updates, separate from the XML delivered to the model. */
export function renderLineMessage(
  message: { details?: LineDisplayDetails },
  options: MessageRenderOptions,
  theme: Theme
): Component {
  const entries = message.details?.lines ?? [];
  const lines: string[] = [];
  const shown = entries.slice(0, options.expanded ? 12 : 4);
  for (const entry of shown) {
    const name = cleanInline(entry.taskName ?? entry.watcherId ?? "Background task").slice(0, 160);
    const count = typeof entry.lineCount === "number" ? entry.lineCount : 0;
    const dropped = typeof entry.droppedBefore === "number" ? entry.droppedBefore : 0;
    const countPart = `${String(count)} line${count === 1 ? "" : "s"}`;
    const droppedPart = dropped > 0 ? ` (${String(dropped)} dropped)` : "";
    lines.push(`${theme.fg("accent", theme.bold(name))} · ${theme.fg("customMessageText", `${countPart}${droppedPart}`)}`);
  }
  if (entries.length > shown.length) lines.push(theme.fg("dim", `… ${entries.length - shown.length} more updates`));
  if (!lines.length) lines.push(theme.fg("accent", "Background line update"));
  if (!options.expanded && lines.length === 1) return new TruncatedText(lines[0], options.outputPad, 0);
  return new Text(lines.join("\n"), options.outputPad, 0);
}

/** Display convention only: first line is a summary, remaining lines are detail.
 * A leading literal watch pattern followed by a space is a trigger prefix. */
export function describeWatchOutput(output = "", pattern?: string): { summary: string; detail: string } {
  const [first = "", ...rest] = output.split(/\r?\n/);
  let summary = first.trim();
  if (pattern && summary.startsWith(`${pattern} `)) summary = summary.slice(pattern.length + 1).trim();
  else if (summary === pattern) summary = "";
  return { summary, detail: rest.join("\n") };
}

/** Human-facing watch updates, separate from the XML delivered to the model. */
export function renderWatchMessage(
  message: { details?: WatchDisplayDetails },
  options: MessageRenderOptions,
  theme: Theme
): Component {
  const watches = message.details?.watches ?? [];
  const lines: string[] = [];
  const shown = watches.slice(0, options.expanded ? 12 : 4);
  for (const watch of shown) {
    const name = cleanInline(watch.taskName ?? "Background task").slice(0, 160);
    const parsed = describeWatchOutput(watch.output,watch.pattern);
    const summary = cleanInline(watch.summary ?? parsed.summary) || `${cleanInline(watch.condition ?? "task")} watch fired`;
    const header = `${theme.fg("accent", theme.bold(name))} · ${theme.fg("customMessageText", summary)}`;
    if (!options.expanded) {
      lines.push(header);
      continue;
    }
    lines.push(header);
    const output = cleanDisplay(watch.detail ?? parsed.detail);
    const selected = output.slice(0,4000).split("\n").slice(0,12);
    if (output) for (const line of selected) lines.push(`  ${theme.fg("customMessageText",line || " ")}`);
    if (output.length > 4000 || output.split("\n").length > 12) lines.push(theme.fg("dim","  … preview truncated; full output remains in task logs"));
  }
  if (watches.length > shown.length) lines.push(theme.fg("dim", `… ${watches.length - shown.length} more updates`));
  if (!lines.length) lines.push(theme.fg("accent", "Background update"));
  if (!options.expanded && lines.length === 1) return new TruncatedText(lines[0],options.outputPad,0);
  return new Text(lines.join("\n"), options.outputPad, 0);
}

export interface RenderableCompletionMessage {
  content: unknown;
  details?: CompletionDisplayDetails;
}

export interface RenderableToolResult {
  content: readonly { type: string; text?: string }[];
  details?: BackgroundTaskToolDetails;
}

interface MessageRenderOptions {
  expanded: boolean;
  outputPad: number;
}

export interface StatusPresentation {
  color: "accent" | "success" | "error" | "warning" | "muted";
  label: string;
  shortLabel: string;
  symbol: string;
}

export const STATUS_PRESENTATION: Record<TaskStatus, StatusPresentation> = {
  completed: {
    color: "success",
    label: "Completed",
    shortLabel: "done",
    symbol: "✓",
  },
  failed: {
    color: "error",
    label: "Failed",
    shortLabel: "fail",
    symbol: "×",
  },
  running: {
    color: "accent",
    label: "Running",
    shortLabel: "run",
    symbol: "●",
  },
  stopped: {
    color: "muted",
    label: "Stopped",
    shortLabel: "stop",
    symbol: "■",
  },
  stopping: {
    color: "warning",
    label: "Stopping",
    shortLabel: "wait",
    symbol: "◐",
  },
};

const DASHBOARD_REFRESH_MS = 1000;
const STOP_CONFIRM_MS = 3500;
const COLLAPSED_TASK_ROWS = 5;
const COLLAPSED_LOG_LINES = 8;
const EXPANDED_LOG_LINES = 80;
const EXPANDED_COMPLETION_OUTPUT_LINES = 12;
const MAX_COMPLETION_OUTPUT_LINES = 48;
const QUIET_DURATION_THRESHOLD_MS = 30_000;
export const STATUS_WIDGET_REFRESH_MS = 500;
export const STATUS_WIDGET_FRAMES = ["◐", "◓", "◑", "◒"] as const;

const cleanDisplay = function cleanDisplay(value: string): string {
  return stripTerminalSequences(value)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "�")
    .replaceAll("\t", "   ");
};

const cleanInline = function cleanInline(value: string): string {
  return cleanDisplay(value).replaceAll(/\s*\n\s*/gu, " ↵ ").trim();
};

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

const compactPath = function compactPath(value: string): string {
  const home = process.env.HOME;
  if (home && (value === home || value.startsWith(`${home}/`))) {
    return `~${value.slice(home.length)}`;
  }
  return value;
};

export const tailToWidth = function tailToWidth(
  value: string,
  width: number
): string {
  const text = cleanDisplay(value).replaceAll(/\s*\n\s*/gu, " ↵ ");
  if (width <= 0) {
    return "";
  }
  if (visibleWidth(text) <= width) {
    return text;
  }
  if (width === 1) {
    return "…";
  }
  const selected: string[] = [];
  let selectedWidth = 0;
  const graphemes = Array.from(
    graphemeSegmenter.segment(text),
    ({ segment }) => segment
  );
  for (const character of graphemes.reverse()) {
    const characterWidth = visibleWidth(character);
    if (selectedWidth + characterWidth > width - 1) {
      break;
    }
    selected.push(character);
    selectedWidth += characterWidth;
  }
  return `…${selected.reverse().join("")}`;
};

export const sanitizeUiInline = function sanitizeUiInline(
  value: string
): string {
  return cleanInline(value);
};

const plural = function plural(count: number, singular: string): string {
  return `${String(count)} ${singular}${count === 1 ? "" : "s"}`;
};

export const formatUiDuration = function formatUiDuration(
  milliseconds: number
): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) {
    return `${String(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${String(minutes)}m ${String(seconds % 60)}s`;
  }
  const hours = Math.floor(minutes / 60);
  return `${String(hours)}h ${String(minutes % 60)}m`;
};

export const formatUiBytes = function formatUiBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
};

const taskDuration = function taskDuration(
  task: TaskSnapshot,
  now = Date.now()
): string {
  return formatUiDuration((task.endedAt ?? now) - task.startedAt);
};

const taskQuietDuration = function taskQuietDuration(
  task: TaskSnapshot,
  now = Date.now()
): string | undefined {
  if (task.status !== "running" && task.status !== "stopping") {
    return undefined;
  }
  const quietMilliseconds = now - (task.lastOutputAt ?? task.startedAt);
  if (quietMilliseconds < QUIET_DURATION_THRESHOLD_MS) {
    return undefined;
  }
  return `quiet ${formatUiDuration(quietMilliseconds)}`;
};

export const styledStatus = function styledStatus(
  status: TaskStatus,
  theme: Theme,
  long = true
): string {
  const presentation = STATUS_PRESENTATION[status];
  const label = long ? presentation.label : presentation.shortLabel;
  return theme.fg(
    presentation.color,
    `${presentation.symbol} ${label}`
  );
};

const terminalSummary = function terminalSummary(task: TaskSnapshot): string {
  if (typeof task.exitCode === "number") {
    return `exit ${String(task.exitCode)}`;
  }
  if (task.signal) {
    return task.signal;
  }
  return "";
};

const effectiveCompletionPolicy = function effectiveCompletionPolicy(
  value: {
    completionPolicy?: CompletionPolicy;
    wakeOnExit?: boolean;
  },
  fallback?: CompletionPolicy
): CompletionPolicy | undefined {
  if (value.completionPolicy) {
    return value.completionPolicy;
  }
  if (typeof value.wakeOnExit === "boolean") {
    return value.wakeOnExit ? "wake" : "notify";
  }
  return fallback;
};

const WATCH_STATUS_COLOR: Record<
  TaskWatchSnapshot["status"],
  "accent" | "dim" | "success" | "warning"
> = {
  active: "accent",
  cancelled: "dim",
  expired: "warning",
  fired: "success",
};

const formatDashboardWatch = function formatDashboardWatch(
  watch: TaskWatchSnapshot,
  theme?: Theme
): string {
  let condition: string;
  if (watch.condition === "output") {
    const pattern = truncateToWidth(
      cleanInline(watch.pattern ?? ""),
      64,
      "…",
      true
    );
    condition = pattern ? `output “${pattern}”` : "output";
  } else if (watch.condition === "inactivity") {
    condition = `inactivity ${String(watch.inactivitySeconds ?? 0)}s`;
  } else {
    condition = "exit";
  }
  const wake = watch.wake ? " · wake model" : "";
  if (!theme) return `${watch.status} watch ${watch.id}${wake} · ${condition}`;
  return ` ${theme.fg(WATCH_STATUS_COLOR[watch.status], watch.status)} watch ${theme.fg("accent", watch.id)}${wake} · ${condition}`;
};

const renderTaskRow = function renderTaskRow(
  task: TaskSnapshot,
  theme: Theme,
  options: { expanded: boolean; now?: number }
): string[] {
  const terminal = terminalSummary(task);
  const quiet = taskQuietDuration(task, options.now);
  const completionPolicy = effectiveCompletionPolicy(task, "notify")!;
  const policy = theme.fg(
    completionPolicy === "wake" ? "accent" : "muted",
    ` · ${completionPolicy}`
  );
  const error = task.error ? ` · ${theme.fg("error", cleanInline(task.error))}` : "";
  const summary = [
    styledStatus(task.status, theme),
    theme.fg("accent", task.id),
    theme.fg("text", cleanInline(task.name)),
    theme.fg("muted", taskDuration(task, options.now)),
    quiet ? theme.fg("muted", quiet) : "",
    terminal ? theme.fg("muted", terminal) : "",
  ]
    .filter(Boolean)
    .join(" · ");

  if (!options.expanded) {
    return [`${summary}${policy}${error}`];
  }

  const details = [
    `${theme.fg("dim", "command")} ${cleanInline(task.command)}`,
    `${theme.fg("dim", "log")} ${cleanInline(task.logPath)}`,
  ];
  if (task.error) {
    details.unshift(
      `${theme.fg("error", "error")} ${cleanInline(task.error)}`
    );
  }
  return [summary + policy, ...details.map((line) => `  ${line}`)];
};

const textResult = function textResult(text: string): Component {
  return new Text(text, 0, 0);
};

export const renderBackgroundTaskCall = function renderBackgroundTaskCall(
  args: BackgroundTaskToolParams,
  theme: Theme,
  context: { expanded: boolean }
): Component {
  let text =
    theme.fg("toolTitle", theme.bold("background task")) +
    ` ${theme.fg("accent", args.action)}`;

  if (args.action === "start") {
    const identity = args.name?.trim() || args.command?.trim();
    if (identity) {
      text += ` ${theme.fg("muted", cleanInline(identity))}`;
    }
    const completionPolicy = effectiveCompletionPolicy(args);
    const options = [
      completionPolicy === undefined
        ? undefined
        : `policy ${completionPolicy}`,
      args.timeoutSeconds === undefined
        ? undefined
        : `timeout ${formatUiDuration(args.timeoutSeconds * 1000)}`,
      args.watch === undefined
        ? undefined
        : `initial ${args.watch.condition} watch${args.watch.wake ? " + wake" : ""}`,
    ].filter((value): value is string => value !== undefined);
    if (options.length > 0) {
      text += theme.fg("dim", ` · ${options.join(" · ")}`);
    }
    if (context.expanded && args.command && args.name) {
      text += `\n${theme.fg("dim", "command")} ${cleanInline(args.command)}`;
    }
  } else if (args.action === "watch") {
    if (args.taskId) {
      text += ` ${theme.fg("accent", cleanInline(args.taskId))}`;
    }
    if (args.condition) {
      text += ` ${theme.fg("muted", args.condition)}`;
    }
    if (args.pattern) {
      text += ` ${theme.fg("text", cleanInline(args.pattern))}`;
    }
    if (args.inactivitySeconds !== undefined) {
      text += theme.fg(
        "dim",
        ` · ${formatUiDuration(args.inactivitySeconds * 1000)}`
      );
    }
    if (args.wake) {
      text += theme.fg("dim", " · wake");
    }
  } else if (args.action === "unwatch") {
    if (args.watchId) {
      text += ` ${theme.fg("accent", cleanInline(args.watchId))}`;
    }
  } else if (args.taskId) {
    text += ` ${theme.fg("accent", cleanInline(args.taskId))}`;
    if (args.action === "logs") {
      if (args.afterByte !== undefined) {
        text += theme.fg("dim", ` · after byte ${String(args.afterByte)}`);
      }
      if (args.maxBytes !== undefined) {
        text += theme.fg("dim", ` · up to ${formatUiBytes(args.maxBytes)}`);
      }
    }
  } else if (args.action === "status") {
    text += theme.fg("dim", " · all tasks");
  }

  return textResult(text);
};

const resultText = function resultText(result: RenderableToolResult): string {
  return result.content
    .filter((content) => content.type === "text" && content.text)
    .map((content) => cleanDisplay(content.text ?? ""))
    .join("\n");
};

const renderLogResult = function renderLogResult(
  result: RenderableToolResult,
  options: ToolRenderResultOptions,
  theme: Theme
): Component {
  const details = result.details;
  const task = details?.task;
  const rawOutput = details?.output ?? resultText(result);
  const outputLines = cleanDisplay(rawOutput).split("\n");
  const limit = options.expanded ? EXPANDED_LOG_LINES : COLLAPSED_LOG_LINES;
  const visibleLines = outputLines.slice(-limit);
  const hidden = outputLines.length - visibleLines.length;
  const lines: string[] = [];

  if (task) {
    const counts =
      details?.bytesRead === undefined || details.totalBytes === undefined
        ? ""
        : details.startByte !== undefined && details.nextByte !== undefined
          ? ` · bytes ${String(details.startByte)}-${String(details.nextByte)} of ${String(details.totalBytes)}${details.droppedBytes ? ` · skipped ${String(details.droppedBytes)}` : ""}`
          : details.truncated
            ? ` · tail ${formatUiBytes(details.bytesRead)} of ${formatUiBytes(details.totalBytes)}`
            : ` · ${formatUiBytes(details.totalBytes)}`;
    lines.push(
      `${styledStatus(task.status, theme)} · ${theme.fg("text", cleanInline(task.name))}${theme.fg("dim", counts)}`
    );
  }
  if (hidden > 0) {
    lines.push(
      theme.fg(
        "dim",
        `… ${plural(hidden, "earlier line")} hidden in the TUI`
      )
    );
  }
  for (const line of visibleLines) {
    lines.push(
      `${theme.fg("borderMuted", ">")} ${theme.fg("toolOutput", line || " ")}`
    );
  }
  if (task && options.expanded) {
    lines.push(`${theme.fg("dim", "full log")} ${cleanInline(task.logPath)}`);
  } else if (!options.expanded && hidden > 0) {
    lines.push(theme.fg("dim", keyHint("app.tools.expand", "show more")));
  }
  return textResult(lines.join("\n"));
};

export const renderBackgroundTaskResult = function renderBackgroundTaskResult(
  result: RenderableToolResult,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: { args: unknown; isError: boolean }
): Component {
  const args = context.args as BackgroundTaskToolParams;
  const details = result.details;

  if (context.isError) {
    return textResult(
      `${theme.fg("error", "× Background task error")}\n${theme.fg("toolOutput", resultText(result))}`
    );
  }

  if (options.isPartial) {
    return textResult(theme.fg("warning", "◐ Updating background tasks…"));
  }

  if (args.action === "logs") {
    return renderLogResult(result, options, theme);
  }

  if (args.action === "status") {
    const tasks = details?.tasks ?? [];
    if (tasks.length === 0) {
      return textResult(theme.fg("dim", "○ No background tasks"));
    }
    const active = tasks.filter(
      (task) => task.status === "running" || task.status === "stopping"
    ).length;
    const visible = options.expanded
      ? tasks
      : tasks.slice(0, COLLAPSED_TASK_ROWS);
    const lines = [
      `${plural(active, "active task")} · ${plural(tasks.length - active, "recent task")}`,
      ...visible.flatMap((task) =>
        renderTaskRow(task, theme, { expanded: options.expanded })
      ),
    ];
    const hidden = tasks.length - visible.length;
    if (hidden > 0) {
      lines.push(
        theme.fg(
          "dim",
          `… ${plural(hidden, "more task")} · ${keyHint("app.tools.expand", "show all")}`
        )
      );
    }
    return textResult(lines.join("\n"));
  }

  const watch = details?.watch;
  if (watch) {
    const stateColor = watch.status === "active" ? "accent" : "muted";
    return textResult(
      `${theme.fg(stateColor, watch.status)} · ${theme.fg("text", watch.condition)} · ${theme.fg("accent", watch.id)} · task ${theme.fg("accent", watch.taskId)}`
    );
  }

  const task = details?.task;
  if (!task) {
    return textResult(theme.fg("toolOutput", resultText(result)));
  }

  if (args.action === "stop") {
    return textResult(
      `${styledStatus(task.status, theme)} · ${theme.fg("text", cleanInline(task.name))} · ${theme.fg("accent", task.id)}\n${theme.fg("dim", "Pi will send SIGKILL if the process does not stop after the grace period.")}`
    );
  }

  const lines = renderTaskRow(task, theme, {
    expanded: options.expanded,
  });
  const metadata = [
    task.pid === undefined ? undefined : `PID ${String(task.pid)}`,
    `cwd ${task.cwd}`,
    `policy ${effectiveCompletionPolicy(task, "notify")!}`,
    task.timeoutSeconds === undefined
      ? undefined
      : `timeout ${formatUiDuration(task.timeoutSeconds * 1000)}`,
  ].filter((value): value is string => value !== undefined);
  lines.push(theme.fg("dim", metadata.join(" · ")));
  if (!options.expanded) {
    lines.push(theme.fg("dim", keyHint("app.tools.expand", "show command and log path")));
  }
  return textResult(lines.join("\n"));
};

const completionSummary = function completionSummary(
  tasks: readonly CompletionTaskDetails[]
): { color: "error" | "success" | "warning"; text: string } {
  const failed = tasks.filter((task) => task.status === "failed").length;
  const completed = tasks.filter((task) => task.status === "completed").length;
  if (failed > 0) {
    return {
      color: "error",
      text: `${plural(failed, "task")} failed${completed > 0 ? ` · ${plural(completed, "task")} completed` : ""}`,
    };
  }
  if (completed > 0) {
    return { color: "success", text: `${plural(completed, "task")} completed` };
  }
  return { color: "warning", text: `${plural(tasks.length, "task")} finished` };
};

export const renderCompletionMessage = function renderCompletionMessage(
  message: RenderableCompletionMessage,
  options: MessageRenderOptions,
  theme: Theme
): Component {
  const details = message.details;
  if (!details || details.tasks.length === 0) {
    return new Text(
      theme.fg("customMessageText", "Background task update"),
      options.outputPad,
      0
    );
  }

  // Collapsed default: render a single succinct line (matching Pi's other collapsed activity rows).
  // Full details and output tails remain available on Ctrl+O (options.expanded = true).
  if (!options.expanded) {
    if (details.tasks.length === 1 && !details.omitted) {
      const task = details.tasks[0];
      const presentation = STATUS_PRESENTATION[task.status];
      const terminal =
        typeof task.exitCode === "number"
          ? ` · exit ${String(task.exitCode)}`
          : task.signal
            ? ` · ${task.signal}`
            : "";
      const inlineError =
        task.error && task.error !== `Exited with code ${String(task.exitCode)}`
          ? ` · ${truncateToWidth(cleanInline(task.error), 80, "…")}`
          : "";
      return new TruncatedText(
        `${theme.fg(presentation.color, presentation.symbol)} ${theme.fg("text", cleanInline(task.name))}${theme.fg("dim", terminal)}${inlineError ? theme.fg("error", inlineError) : ""}`,
        options.outputPad,
        0
      );
    }

    const summary = completionSummary(details.tasks);
    const hasError = details.tasks.some(
      (task) => task.status === "failed" || (task.status as string) === "timed_out"
    );
    const symbol = hasError ? "✕" : "✓";
    const names = details.tasks
      .slice(0, 3)
      .map((task) => {
        const terminal =
          typeof task.exitCode === "number" && task.exitCode !== 0
            ? ` (exit ${String(task.exitCode)})`
            : "";
        return `${cleanInline(task.name)}${terminal}`;
      })
      .join(", ");
    const extraCount =
      Math.max(0, details.tasks.length - 3) + Math.max(0, details.omitted);
    const extraSuffix = extraCount > 0 ? ` +${String(extraCount)} more` : "";
    return new TruncatedText(
      `${theme.fg(summary.color, `${symbol} ${summary.text}`)}${names ? theme.fg("dim", ` · ${names}${extraSuffix}`) : ""}`,
      options.outputPad,
      0
    );
  }

  const summary = completionSummary(details.tasks);
  const lines = [
    theme.fg("accent", theme.bold(summary.text)),
  ];
  const visibleTasks = details.tasks;
  let outputLinesUsed = 0;

  for (const task of visibleTasks) {
    const presentation = STATUS_PRESENTATION[task.status];
    const terminal =
      typeof task.exitCode === "number"
        ? ` · exit ${String(task.exitCode)}`
        : task.signal
          ? ` · ${task.signal}`
          : "";
    lines.push(
      `${theme.fg(presentation.color, `${presentation.symbol} ${presentation.label}`)} · ${theme.fg("text", cleanInline(task.name))}${options.expanded ? ` · ${theme.fg("accent", task.id)}` : ""}${theme.fg("dim", terminal)}`
    );
    if (task.error && task.error !== `Exited with code ${String(task.exitCode)}`) {
      lines.push(`  ${theme.fg("error", cleanInline(task.error))}`);
    }
    if (
      task.output !== undefined &&
      outputLinesUsed < MAX_COMPLETION_OUTPUT_LINES
    ) {
      const output = cleanDisplay(task.output).split("\n");
      const remaining = MAX_COMPLETION_OUTPUT_LINES - outputLinesUsed;
      const selected = output.slice(
        -Math.min(options.expanded ? EXPANDED_COMPLETION_OUTPUT_LINES : 2, remaining)
      );
      outputLinesUsed += selected.length;
      for (const line of selected) {
        lines.push(
          `  ${theme.fg("borderMuted", ">")} ${theme.fg("customMessageText", options.expanded ? line || " " : truncateToWidth(line || " ", 160, "…"))}`
        );
      }
      if (task.outputTruncated || output.length > selected.length) {
        lines.push(`  ${theme.fg("dim", "… output tail truncated")}`);
      }
    } else if (options.expanded && task.outputError) {
      lines.push(
        `  ${theme.fg("warning", `Output unavailable: ${cleanInline(task.outputError)}`)}`
      );
    }
  }

  const hidden = details.tasks.length - visibleTasks.length;
  if (hidden > 0 || details.omitted > 0) {
    lines.push(
      theme.fg(
        "dim",
        `… ${plural(hidden + details.omitted, "additional task")} not shown`
      )
    );
  }
  if (
    !options.expanded &&
    details.tasks.some((task) => task.output !== undefined)
  ) {
    lines.push(theme.fg("dim", keyHint("app.tools.expand", "show output tails")));
  }

  return new Text(lines.join("\n"), options.outputPad, 0);
};

export const formatWatcherHealthSegment = (
  entry: WatcherHealthEntry,
  theme?: Theme
): string => {
  const label =
    entry.state === "running"
      ? `● ${entry.id}`
      : entry.state === "rearming"
        ? `◐ ${entry.id}`
        : entry.state === "paused"
          ? `▲ ${entry.id} (paused)`
          : `✕ ${entry.id} (down)`;
  if (!theme) {
    return label;
  }
  const color =
    entry.state === "running"
      ? "success"
      : entry.state === "down"
        ? "error"
        : "warning";
  return theme.fg(color, label);
};

export const formatWatcherHealthLine = (
  watchers: readonly WatcherHealthEntry[],
  theme?: Theme
): string | undefined => {
  if (watchers.length === 0) {
    return undefined;
  }
  const prefix = theme ? theme.fg("muted", "watchers:") : "watchers:";
  const segments = watchers.map((entry) =>
    formatWatcherHealthSegment(entry, theme)
  );
  return `${prefix} ${segments.join("  ")}`;
};

// Structural shim for pi-coding-agent v1 semantic UI. The standalone fork is
// intentionally compiled against older registry SDK versions.
export type SemanticTone =
  | "muted" | "accent" | "warning" | "error" | "success"
  | "text" | "dim" | "cyan";
export type SemanticAction = {
  id: string;
  label: string;
  shortcut?: string;
  destructive?: boolean;
};
export type SemanticListItem = {
  id: string;
  label: string;
  icon?: string;
  checked?: boolean;
  badge?: string;
  detail?: string;
  tone?: SemanticTone;
  actions?: SemanticAction[];
};
export type SemanticTextLine = { text: string; tone?: SemanticTone };
export type SemanticMetricItem = {
  id?: string;
  label: string;
  value: string;
  tone?: SemanticTone;
  priority?: number;
  spans?: SemanticTextLine[];
};
export type SemanticNode =
  | { kind: "list"; title?: string; items: SemanticListItem[]; actions?: SemanticAction[] }
  | { kind: "metricsBar"; items: SemanticMetricItem[]; right?: SemanticMetricItem[]; actions?: SemanticAction[]; wideThresholdCols?: number; narrowMode?: "collapse" | "wrap" }
  | { kind: "panel"; layout: "stack" | "split"; title?: string; children: SemanticNode[]; actions?: SemanticAction[] }
  | { kind: "text"; title?: string; lines: SemanticTextLine[]; wrap?: boolean; actions?: SemanticAction[] }
  | { kind: "log"; title?: string; lines: SemanticTextLine[]; followEnd?: boolean; maxHeight?: number; actions?: SemanticAction[] }
  | { kind: "actions"; items: SemanticAction[] };
export type SemanticActionEvent = {
  id?: string;
  surfaceKey: string;
  actionId: string;
  targetId?: string;
  payload?: unknown;
};
export type SemanticDialogOptions = {
  title?: string;
  width?: number;
  maxHeight?: number;
  stayOpen?: boolean;
};
export type SemanticSurfaceUi = {
  /** Optional classic-TUI viewport metadata; semantic RPC hosts may omit it. */
  terminal?: { rows?: number };
  setSemanticSurface?: (
    key: string,
    slot: "belowEditor",
    node: SemanticNode | undefined,
    options?: { priority?: number }
  ) => void;
  onSemanticAction?: (handler: (event: SemanticActionEvent) => void) => () => void;
  requestSemanticDialog?<T>(key: string, node: SemanticNode, options?: SemanticDialogOptions): Promise<T | undefined>;
  updateSemanticDialog?(key: string, node: SemanticNode): void;
  closeSemanticDialog?(key: string): void;
};

export interface TaskStatusSemanticOptions {
  selected?: boolean;
  now?: number;
}

/**
 * Pure builder for the persistent below-editor summary of active background tasks and session
 * watchers. Returns `undefined` when there is nothing to show.
 */
export const buildTaskStatusSemanticNode = (
  tasks: readonly TaskSnapshot[],
  watcherHealth: readonly WatcherHealthEntry[],
  options: TaskStatusSemanticOptions = {}
): SemanticNode | undefined => {
  let runningCount = 0;
  let stoppingCount = 0;
  let watches = 0;
  for (const task of tasks) {
    if (task.status === "running") runningCount++;
    else if (task.status === "stopping") stoppingCount++;
    else continue;
    for (const watch of task.watches ?? []) {
      if (watch.status === "active") watches++;
    }
  }
  if (runningCount === 0 && stoppingCount === 0 && watcherHealth.length === 0) {
    return undefined;
  }
  const selected = options.selected === true;
  const now = options.now ?? Date.now();
  const frame =
    STATUS_WIDGET_FRAMES[
      Math.floor(now / STATUS_WIDGET_REFRESH_MS) % STATUS_WIDGET_FRAMES.length
    ]!;
  const items: SemanticListItem[] = [];
  if (runningCount > 0 || stoppingCount > 0) {
    const summaryText = `Background tasks · ${runningCount} running · ${stoppingCount} stopping${watches ? ` · ${plural(watches, "watch")}` : ""}`;
    items.push(
      selected
        ? {
            id: "summary",
            icon: ">",
            label: `${frame} ${summaryText} · Enter inspect`,
            tone: "accent",
          }
        : {
            id: "summary",
            label: summaryText,
            tone: "muted",
          }
    );
  }
  const watcherLine = formatWatcherHealthLine(watcherHealth);
  if (watcherLine) {
    items.push(
      selected && items.length === 0
        ? {
            id: "watchers",
            icon: ">",
            label: `${watcherLine} · Enter inspect`,
            tone: "accent",
          }
        : { id: "watchers", label: watcherLine, tone: "muted" }
    );
  }
  return selected
    ? {
        kind: "list",
        items,
        actions: [{ id: "inspect", label: "Inspect", shortcut: "enter" }],
      }
    : {
        kind: "list",
        items,
      };
};

interface DashboardManager {
  list(): TaskSnapshot[];
  logs(
    idOrPrefix: string,
    requestedBytes?: number,
    afterByte?: number
  ): Promise<TaskLogs>;
  stop(idOrPrefix: string): TaskSnapshot;
}

/** User-facing log cursors shared by dashboard instances in one session. */
export class TaskDashboardReadState {
  readonly #cursors = new Map<string, number>();

  cursor(taskId: string): number {
    return this.#cursors.get(taskId) ?? 0;
  }

  markRead(taskId: string, nextByte: number): void {
    const cursor = Math.max(0, Math.floor(nextByte));
    this.#cursors.set(taskId, Math.max(this.cursor(taskId), cursor));
  }

  retain(taskIds: ReadonlySet<string>): void {
    for (const taskId of this.#cursors.keys()) {
      if (!taskIds.has(taskId)) {
        this.#cursors.delete(taskId);
      }
    }
  }

  unreadBytes(task: TaskSnapshot, committedBytes = task.bytesWritten): number {
    return Math.max(0, committedBytes - this.cursor(task.id));
  }
}

interface DashboardFlash {
  color: "error" | "success" | "warning" | "dim";
  expiresAt: number;
  text: string;
}

const clamp = function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
};

/** Pure, auto-refreshing semantic dashboard controller used by /background-tasks. */
export class TaskDashboardComponent {
  readonly #manager: DashboardManager;
  readonly #onClose: () => void;
  readonly #onUpdate: (node: SemanticNode) => void;
  readonly #readState: TaskDashboardReadState;
  readonly #maxHeight: number;
  readonly #getMaxHeight: (() => number) | undefined;
  #tasks: TaskSnapshot[] = [];
  #selectedIndex = 0;
  #expandOutput = false;
  #logs: TaskLogs | undefined;
  #logsTaskId: string | undefined;
  #loadingLogs = false;
  #activeLogRequests = 0;
  #logRequestSequence = 0;
  #flash: DashboardFlash | undefined;
  #confirmStopTaskId: string | undefined;
  #confirmStopUntil = 0;
  #disposed = false;
  #interval: NodeJS.Timeout;

  constructor(options: {
    keybindings?: KeybindingsManager;
    manager: BackgroundTaskManager | DashboardManager;
    onClose: () => void;
    onUpdate?: (node: SemanticNode) => void;
    readState?: TaskDashboardReadState;
    theme?: Theme;
    tui?: TUI;
    maxHeight?: number;
    getMaxHeight?: () => number;
  }) {
    this.#manager = options.manager;
    this.#onClose = options.onClose;
    this.#onUpdate = options.onUpdate ?? (() => {});
    this.#readState = options.readState ?? new TaskDashboardReadState();
    this.#maxHeight = Math.max(1, options.maxHeight ?? Math.floor(Math.max(1, options.tui?.terminal.rows ?? 40) * 0.9));
    this.#getMaxHeight = options.getMaxHeight;
    this.refresh();
    this.#interval = setInterval(() => this.refresh(), DASHBOARD_REFRESH_MS);
    this.#interval.unref();
  }

  refresh(forceLogs = false): void {
    if (this.#disposed) return;
    const selectedId = this.#tasks[this.#selectedIndex]?.id;
    try {
      this.#tasks = this.#manager.list();
      this.#readState.retain(new Set(this.#tasks.map((task) => task.id)));
      if (selectedId) {
        const nextIndex = this.#tasks.findIndex((task) => task.id === selectedId);
        this.#selectedIndex = nextIndex >= 0 ? nextIndex : this.#selectedIndex;
      }
      this.#selectedIndex = clamp(this.#selectedIndex, 0, Math.max(0, this.#tasks.length - 1));
      if (this.#tasks.length > 0 && this.#canShowOutput()) void this.#loadLogs(forceLogs);
      if (this.#flash && this.#flash.expiresAt <= Date.now()) this.#flash = undefined;
      if (this.#confirmStopUntil <= Date.now()) this.#confirmStopTaskId = undefined;
    } catch (error) {
      this.#setFlash("error", `Could not refresh tasks: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.#emitUpdate();
  }

  /** Build one side-effect-free snapshot for either semantic TUI frontend. */
  buildSemanticNode(maxHeight = this.#currentMaxHeight()): SemanticNode {
    const compact = maxHeight < 16;
    const children: SemanticNode[] = [this.#metricsNode(), this.#tasksNode(maxHeight, compact)];
    if (!compact) {
      children.push(this.#detailNode(), this.#logNode());
    }
    if (this.#flash && this.#flash.expiresAt > Date.now()) {
      children.push({ kind: "text", lines: [{ text: this.#flash.text, tone: this.#flash.color === "dim" ? "dim" : this.#flash.color }] });
    }
    children.push(this.#actionsNode(maxHeight, compact));
    return { kind: "panel", layout: "stack", title: "Background tasks · live · 1s", children };
  }

  /** Handle a semantic action event emitted by a hosting runtime. */
  handleSemanticAction(actionId: string, targetId?: string): void {
    if (this.#disposed) return;
    switch (actionId) {
      case "select":
        if (targetId?.startsWith("hidden-before-")) this.#pageSelection(-1);
        else if (targetId?.startsWith("hidden-after-")) this.#pageSelection(1);
        else if (targetId) this.#selectTask(targetId);
        return;
      case "page-up":
        this.#pageSelection(-1);
        return;
      case "page-down":
        this.#pageSelection(1);
        return;
      case "activate":
        if (targetId?.startsWith("hidden-before-")) this.#pageSelection(-1);
        else if (targetId?.startsWith("hidden-after-")) this.#pageSelection(1);
        else {
          if (targetId) this.#selectTask(targetId, false);
          this.#toggleOutput();
        }
        return;
      case "toggle-output":
        if (targetId) this.#selectTask(targetId, false);
        this.#toggleOutput();
        return;
      case "refresh":
        this.#setFlash("dim", "Refreshed task state");
        this.refresh(true);
        return;
      case "stop":
        if (targetId) this.#selectTask(targetId, false);
        this.#requestStop();
        return;
      case "cancel-stop":
        this.#confirmStopTaskId = undefined;
        this.#flash = undefined;
        this.#emitUpdate();
        return;
      case "close":
      case "cancel":
        this.#onClose();
        return;
    }
  }

  /** Compatibility for direct extension tests; semantic hosts use handleSemanticAction. */
  handleInput(data: string): void {
    if (data === "\x1b") return this.handleSemanticAction("close");
    if (data === "\x1b[A" || data === "k") return this.#moveSelection(-1);
    if (data === "\x1b[B" || data === "j") return this.#moveSelection(1);
    if (data === "\x1b[5~") return this.#moveSelection(-5);
    if (data === "\x1b[6~") return this.#moveSelection(5);
    if (data === "\r" || data === "\n" || data === "l") return this.#toggleOutput();
    if (data === "r") return this.handleSemanticAction("refresh");
    if (data === "x") return this.handleSemanticAction("stop");
    if (data === "c") return this.handleSemanticAction("cancel-stop");
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    clearInterval(this.#interval);
  }

  #currentMaxHeight(): number {
    const supplied = this.#getMaxHeight?.();
    return Math.max(1, typeof supplied === "number" && Number.isFinite(supplied) ? Math.floor(supplied) : this.#maxHeight);
  }

  #canShowOutput(): boolean {
    return this.#currentMaxHeight() >= 16;
  }

  #metricsNode(): SemanticNode {
    const count = (status: TaskStatus) => this.#tasks.filter((task) => task.status === status).length;
    const items: SemanticMetricItem[] = (Object.keys(STATUS_PRESENTATION) as TaskStatus[])
      .filter((status) => count(status) > 0)
      .map((status) => ({
        id: status,
        label: "",
        value: `${STATUS_PRESENTATION[status].symbol} ${String(count(status))} ${STATUS_PRESENTATION[status].shortLabel}`,
        tone: status === "running" ? "accent" : status === "failed" ? "error" : status === "stopping" ? "warning" : status === "completed" ? "success" : "muted",
        spans: [{ text: `${STATUS_PRESENTATION[status].symbol} ${String(count(status))} ${STATUS_PRESENTATION[status].shortLabel}`, tone: status === "running" ? "accent" : status === "failed" ? "error" : status === "stopping" ? "warning" : status === "completed" ? "success" : "muted" }],
      }));
    if (items.length === 0) items.push({ label: "", value: "No tasks", tone: "dim", spans: [{ text: "No tasks", tone: "dim" }] });
    return { kind: "metricsBar", items, narrowMode: "wrap" };
  }

  #tasksNode(maxHeight: number, compact: boolean): SemanticNode {
    const { start, end } = this.#taskWindow(maxHeight, compact);
    const items: SemanticListItem[] = this.#tasks.slice(start, end).map((task, offset) => {
      const index = start + offset;
      const unread = this.#readState.unreadBytes(task);
      const markers = [
        taskDuration(task),
        task.watches?.length ? `${String(task.watches.length)} ${task.watches.length === 1 ? "watch" : "watches"}` : "",
        effectiveCompletionPolicy(task, "notify") === "wake" ? "wake" : "",
        terminalSummary(task),
        taskQuietDuration(task),
      ].filter(Boolean).join(" · ");
      return {
        id: task.id,
        label: cleanInline(task.name),
        icon: STATUS_PRESENTATION[task.status].symbol,
        checked: index === this.#selectedIndex,
        badge: unread > 0 ? `+${formatUiBytes(unread)} unread` : undefined,
        detail: [task.id, markers].filter(Boolean).join(" · "),
        tone: task.status === "running" ? "accent" : task.status === "failed" ? "error" : task.status === "stopping" ? "warning" : task.status === "completed" ? "success" : "muted",
      };
    });
    if (start > 0) items.unshift({ id: `hidden-before-${start}`, label: `… ${plural(start, "earlier task")} hidden`, tone: "dim" });
    if (end < this.#tasks.length) items.push({ id: `hidden-after-${this.#tasks.length - end}`, label: `… ${plural(this.#tasks.length - end, "later task")} hidden`, tone: "dim" });
    if (items.length === 0) items.push({ id: "empty", label: "No tasks yet. Tasks started by the agent will appear here.", tone: "dim" });
    return { kind: "list", title: "Tasks", items };
  }

  #detailNode(): SemanticNode {
    const task = this.#tasks[this.#selectedIndex];
    if (!task) return { kind: "text", title: "Selected task", lines: [{ text: "Start a background task to inspect it here.", tone: "dim" }] };
    const metadata = [
      `ID ${task.id}`,
      task.pid === undefined ? undefined : `PID ${String(task.pid)}`,
      `policy ${effectiveCompletionPolicy(task, "notify")!}`,
      task.timeoutSeconds === undefined ? undefined : `timeout ${formatUiDuration(task.timeoutSeconds * 1000)}`,
      taskQuietDuration(task),
    ].filter((value): value is string => value !== undefined);
    const lines: SemanticTextLine[] = [];
    if (task.error) lines.push({ text: cleanInline(task.error), tone: "error" });
    lines.push({ text: `Command  ${cleanInline(task.command)}` });
    lines.push({ text: `Process  ${metadata.join(" · ")}`, tone: "dim" });
    const watches = task.watches ?? [];
    for (const watch of watches.slice(0, 4)) lines.push({ text: cleanInline(formatDashboardWatch(watch)), tone: "cyan" });
    if (watches.length > 4) lines.push({ text: `… ${plural(watches.length - 4, "more watch")}`, tone: "dim" });
    lines.push({ text: `Folder   ${cleanInline(compactPath(task.cwd))}`, tone: "dim" });
    lines.push({ text: `Log      ${cleanInline(compactPath(task.logPath))}`, tone: "dim" });
    return { kind: "text", title: `${STATUS_PRESENTATION[task.status].label} · ${cleanInline(task.name)}`, lines, wrap: true };
  }

  #logNode(): SemanticNode {
    const task = this.#tasks[this.#selectedIndex];
    let lines: SemanticTextLine[];
    let title = "Output tail";
    if (!task) lines = [{ text: "No task selected.", tone: "dim" }];
    else {
      const committedBytes = Math.max(task.bytesWritten, this.#logsTaskId === task.id ? (this.#logs?.totalBytes ?? 0) : 0);
      const unread = this.#readState.unreadBytes(task, committedBytes);
      title += ` · ${formatUiBytes(committedBytes)}${unread > 0 ? ` · ${formatUiBytes(unread)} unread` : ""}${this.#loadingLogs ? " · loading" : ""}`;
      if (this.#loadingLogs && (!this.#logs || this.#logsTaskId !== task.id)) lines = [{ text: "◐ Loading log tail…", tone: "warning" }];
      else if (!this.#logs || this.#logsTaskId !== task.id) lines = [{ text: "No output loaded.", tone: "dim" }];
      else {
        const output = cleanDisplay(this.#logs.output).split("\n");
        while (output.length > 1 && output.at(-1) === "") output.pop();
        const maxLines = this.#expandOutput ? EXPANDED_LOG_LINES : COLLAPSED_LOG_LINES;
        const needsIndicator = output.length > maxLines;
        const visibleLines = needsIndicator ? Math.max(0, maxLines - 1) : maxLines;
        const hidden = needsIndicator ? output.length - visibleLines : 0;
        lines = hidden > 0 ? [{ text: `… ${plural(hidden, "earlier line")} hidden`, tone: "dim" }] : [];
        lines.push(...output.slice(-visibleLines).map((line) => ({ text: tailToWidth(line || " ", 64), tone: "text" as const })));
      }
    }
    return { kind: "log", title, lines, followEnd: true, maxHeight: this.#expandOutput ? EXPANDED_LOG_LINES : COLLAPSED_LOG_LINES };
  }

  #actionsNode(maxHeight: number, compact: boolean): SemanticNode {
    const armed = Boolean(this.#confirmStopTaskId && this.#confirmStopUntil > Date.now());
    const outputLabel = this.#expandOutput ? "Balance view" : "Expand output";
    const { start, end } = this.#taskWindow(maxHeight, compact);
    return {
      kind: "actions",
      items: [
        ...(start > 0 ? [{ id: "page-up", label: "Earlier tasks", shortcut: "pageup" }] : []),
        ...(end < this.#tasks.length ? [{ id: "page-down", label: "Later tasks", shortcut: "pagedown" }] : []),
        { id: "refresh", label: "Refresh", shortcut: "r" },
        { id: "toggle-output", label: outputLabel, shortcut: "l" },
        ...(armed
          ? [{ id: "stop", label: "Confirm stop", shortcut: "x", destructive: true }, { id: "cancel-stop", label: "Cancel stop", shortcut: "c" }]
          : [{ id: "stop", label: "Stop", shortcut: "x", destructive: true }]),
        { id: "close", label: "Close", shortcut: "esc" },
      ],
    };
  }

  #taskWindow(maxHeight: number, compact: boolean): { start: number; end: number; size: number } {
    const maxListRows = Math.max(4, Math.min(compact ? 8 : 10, maxHeight - (compact ? 6 : 18)));
    const size = Math.min(this.#tasks.length, Math.max(1, maxListRows - 2));
    const selected = this.#tasks.length === 0 ? -1 : this.#selectedIndex;
    const start = size === 0 ? 0 : clamp(
      selected - Math.floor(size / 2),
      0,
      Math.max(0, this.#tasks.length - size),
    );
    return { start, end: start + size, size };
  }

  #selectTask(taskId: string, toggle = true): void {
    const index = this.#tasks.findIndex((task) => task.id === taskId);
    if (index < 0) return;
    const changed = index !== this.#selectedIndex;
    this.#selectedIndex = index;
    this.#confirmStopTaskId = undefined;
    this.#flash = undefined;
    if (changed) {
      this.#logRequestSequence += 1;
      this.#logs = undefined;
      this.#logsTaskId = undefined;
      if (this.#canShowOutput()) void this.#loadLogs(true);
    }
    if (toggle) this.#emitUpdate();
  }

  #toggleOutput(): void {
    if (this.#tasks.length === 0) return;
    this.#expandOutput = !this.#expandOutput;
    this.#emitUpdate();
  }

  #moveSelection(delta: number): void {
    if (this.#tasks.length === 0) return;
    const task = this.#tasks[clamp(this.#selectedIndex + delta, 0, this.#tasks.length - 1)];
    if (task) this.#selectTask(task.id);
  }

  #pageSelection(direction: -1 | 1): void {
    const { size } = this.#taskWindow(this.#currentMaxHeight(), this.#currentMaxHeight() < 16);
    this.#moveSelection(direction * Math.max(1, size));
  }

  #requestStop(): void {
    const task = this.#tasks[this.#selectedIndex];
    if (!task) return this.#setFlash("dim", "There is no selected task to stop.");
    if (task.status !== "running" && task.status !== "stopping") return this.#setFlash("dim", `${task.name} is already ${task.status}.`);
    const now = Date.now();
    if (this.#confirmStopTaskId !== task.id || this.#confirmStopUntil <= now) {
      this.#confirmStopTaskId = task.id;
      this.#confirmStopUntil = now + STOP_CONFIRM_MS;
      this.#setFlash("warning", `Press x again to stop ${cleanInline(task.name)} (${task.id}).`, STOP_CONFIRM_MS);
      return;
    }
    this.#confirmStopTaskId = undefined;
    try {
      this.#manager.stop(task.id);
      this.#setFlash("success", `Stop requested for ${cleanInline(task.name)}.`);
      this.refresh();
    } catch (error) {
      this.#setFlash("error", `Could not stop task: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #setFlash(color: DashboardFlash["color"], text: string, duration = 2500): void {
    this.#flash = { color, expiresAt: Date.now() + duration, text: cleanInline(text) };
    this.#emitUpdate();
  }

  #emitUpdate(): void {
    if (!this.#disposed) this.#onUpdate(this.buildSemanticNode());
  }

  async #loadLogs(force = false): Promise<void> {
    const task = this.#tasks[this.#selectedIndex];
    if (!task || this.#disposed || (this.#loadingLogs && !force)) return;
    if (!force && this.#logsTaskId === task.id && this.#logs !== undefined && this.#logs.totalBytes >= task.bytesWritten) return;
    this.#logRequestSequence += 1;
    const requestSequence = this.#logRequestSequence;
    const taskId = task.id;
    this.#activeLogRequests += 1;
    this.#loadingLogs = true;
    try {
      const logs = await this.#manager.logs(taskId, 16 * 1024);
      if (this.#disposed || requestSequence !== this.#logRequestSequence || this.#tasks[this.#selectedIndex]?.id !== taskId) return;
      this.#logs = logs;
      this.#logsTaskId = taskId;
      this.#readState.markRead(taskId, logs.totalBytes);
      const current = this.#tasks[this.#selectedIndex];
      if (current) this.#tasks[this.#selectedIndex] = { ...current, bytesWritten: Math.max(current.bytesWritten, logs.totalBytes) };
    } catch (error) {
      if (this.#disposed || requestSequence !== this.#logRequestSequence || this.#tasks[this.#selectedIndex]?.id !== taskId) return;
      this.#logs = undefined;
      this.#logsTaskId = undefined;
      this.#setFlash("error", `Could not read log: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#activeLogRequests = Math.max(0, this.#activeLogRequests - 1);
      this.#loadingLogs = this.#activeLogRequests > 0;
      this.#emitUpdate();
    }
  }
}
