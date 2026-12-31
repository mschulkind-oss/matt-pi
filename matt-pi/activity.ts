import type {
  BackgroundHints,
  BackgroundTaskAction,
  BackgroundTaskToolDetails,
  BackgroundTaskToolParams,
  CompletionDisplayDetails,
  LineDisplayDetails,
  RenderableCompletionMessage,
  WatchDisplayDetails,
} from "../tui.ts";


export function getBackgroundTaskHints(input: {
  args: BackgroundTaskToolParams;
  result?: RenderableToolResult;
  isError: boolean;
  isPartial: boolean;
  executionStarted: boolean;
}): BackgroundHints {
  const details = input.result?.details;
  const task = details?.task;
  const tasks = details?.tasks;
  const failed = input.isError || task?.status === "failed" || tasks?.some((item) => item.status === "failed");
  const warning = details?.truncated || Boolean(details?.droppedBytes);
  const status = failed ? "error" : warning ? "warning" : input.isPartial || (!input.result && input.executionStarted) || task?.status === "running" || task?.status === "stopping" ? "running" : task?.status === "stopped" ? "cancelled" : input.result ? "completed" : "info";
  const terminal = task?.exitCode != null ? `exit ${String(task.exitCode)}` : task?.signal ?? "";
  const warnings = [details?.truncated ? "truncated" : "", details?.droppedBytes ? "skipped bytes" : ""].filter(Boolean).join("; ");
  return {
    label: "BG task",
    status,
    error: failed ? [terminal, task?.error ?? "Background task failed"].filter(Boolean).join("; ").slice(0, 160) : warning ? warnings : undefined,
    summary: [input.args.action, task?.status, terminal, warnings, details?.watch ? `${details.watch.condition} watch ${details.watch.status}` : ""].filter(Boolean).join("; ").slice(0, 160),
    counts: tasks ? [
      { label: "active", value: tasks.filter((item) => item.status === "running" || item.status === "stopping").length },
      { label: "failed", value: tasks.filter((item) => item.status === "failed").length },
      { label: "tasks", value: tasks.length },
    ] : details?.totalBytes !== undefined ? [
      { label: "bytes", value: details.totalBytes },
      { label: "read", value: details.bytesRead ?? 0 },
      { label: "skipped", value: details.droppedBytes ?? 0 },
    ] : undefined,
    outputPaths: task?.logPath && task.logPath.length <= 256 ? [task.logPath] : undefined,
  };
}

export function getCompletionHints(message: RenderableCompletionMessage): BackgroundHints {
  const details = message.details;
  if (!details) return { label: "BG tasks" };
  const failed = details.tasks.filter((task) => task.status === "failed");
  const completed = details.tasks.filter((task) => task.status === "completed").length;
  const unavailable = details.tasks.some((task) => task.outputError && task.output === undefined);
  const truncated = details.tasks.some((task) => task.outputTruncated);
  const terminal = failed[0]?.exitCode != null ? `exit ${String(failed[0].exitCode)}` : failed[0]?.signal ?? "";
  const warnings = [unavailable ? "output unavailable" : "", truncated ? "truncated" : ""].filter(Boolean).join("; ");
  return {
    label: "BG tasks",
    status: failed.length ? "error" : unavailable || truncated || details.omitted ? "warning" : "completed",
    error: failed.length ? [terminal, failed[0]?.error ?? "Task failed", warnings].filter(Boolean).join("; ").slice(0, 160) : unavailable || truncated ? warnings : details.omitted ? "Additional tasks omitted" : undefined,
    summary: [terminal, warnings].filter(Boolean).join("; ").slice(0, 160),
    counts: [{ label: "failed", value: failed.length }, { label: "done", value: completed }, { label: "omitted", value: details.omitted }],
  };
}

export interface BackgroundProducerActivityItem {
  label: string;
  summary?: string;
  status?: "info" | "warning" | "error" | "running" | "completed" | "cancelled";
  details?: unknown;
}

export interface BackgroundProducerActivity {
  disposition: "activity";
  origin: "background";
  reason: "receipt" | "event";
  label: string;
  summary?: string;
  status?: "info" | "warning" | "error" | "running" | "completed" | "cancelled";
  items?: readonly BackgroundProducerActivityItem[];
}

export function classifyBackgroundTaskToolActivity(input: {
  args: BackgroundTaskToolParams;
  result?: RenderableToolResult;
  isError: boolean;
  isPartial: boolean;
  executionStarted: boolean;
}): BackgroundProducerActivity {
  const hints = getBackgroundTaskHints(input);
  return {
    disposition: "activity",
    origin: "background",
    reason: "receipt",
    label: hints.label,
    ...(hints.summary ? { summary: hints.summary } : {}),
    ...(hints.status ? { status: hints.status } : {}),
  };
}

export function classifyBackgroundTaskWatchActivity(message: {
  details?: WatchDisplayDetails;
}): BackgroundProducerActivity | undefined {
  const watches = message.details?.watches;
  if (!Array.isArray(watches) || watches.length === 0) return undefined;
  const items: BackgroundProducerActivityItem[] = [];
  for (const watch of watches) {
    if (
      !watch ||
      typeof watch !== "object" ||
      !watch.condition ||
      !["output", "exit", "inactivity"].includes(watch.condition) ||
      (watch.output !== undefined && (typeof watch.output !== "string" || watch.output.length > 4096))
    ) {
      return undefined;
    }
    const label = (typeof watch.taskName === "string" && watch.taskName.trim() ? watch.taskName : "Background task").slice(0, 160);
    let summary = typeof watch.summary === "string" ? watch.summary : (watch.output?.split(/\r?\n/, 1)[0] ?? "");
    if (watch.pattern && summary.startsWith(`${watch.pattern} `)) {
      summary = summary.slice(watch.pattern.length + 1);
    }
    if (summary === watch.pattern) summary = "";
    const trimmed = summary.trim().slice(0, 160);
    items.push({
      label,
      ...(trimmed ? { summary: trimmed } : {}),
      status: "completed",
      details: { ...message.details, watches: [watch] },
    });
  }
  return {
    disposition: "activity",
    origin: "background",
    reason: "event",
    label: items.length === 1 ? items[0].label : `BG watches (${items.length})`,
    ...(items.length === 1 && items[0].summary ? { summary: items[0].summary } : {}),
    status: "completed",
    items,
  };
}

export function classifyBackgroundTaskLineActivity(message: {
  details?: LineDisplayDetails;
}): BackgroundProducerActivity | undefined {
  const entries = message.details?.lines;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const items: BackgroundProducerActivityItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      return undefined;
    }
    const rawName =
      typeof entry.taskName === "string" && entry.taskName.trim()
        ? entry.taskName
        : typeof entry.watcherId === "string" && entry.watcherId.trim()
          ? entry.watcherId
          : "Background task";
    const label = rawName.slice(0, 160);
    const count = typeof entry.lineCount === "number" && entry.lineCount >= 0 ? entry.lineCount : 0;
    const dropped = typeof entry.droppedBefore === "number" && entry.droppedBefore > 0 ? entry.droppedBefore : 0;
    const summary = `${String(count)} line${count === 1 ? "" : "s"}${dropped > 0 ? ` (${String(dropped)} dropped)` : ""}`;
    items.push({
      label,
      summary,
      status: "completed",
      details: { ...message.details, lines: [entry] },
    });
  }
  return {
    disposition: "activity",
    origin: "background",
    reason: "event",
    label: items.length === 1 ? items[0].label : `BG lines (${items.length})`,
    ...(items.length === 1 && items[0].summary ? { summary: items[0].summary } : {}),
    status: "completed",
    items,
  };
}

export function classifyBackgroundTaskCompletionActivity(message: {
  details?: CompletionDisplayDetails;
}): BackgroundProducerActivity | undefined {
  const details = message.details;
  if (
    !details ||
    (details.omitted !== undefined && details.omitted !== 0) ||
    !Array.isArray(details.tasks) ||
    details.tasks.length === 0
  ) {
    return undefined;
  }
  const items: BackgroundProducerActivityItem[] = [];
  for (const task of details.tasks) {
    if (
      !task ||
      typeof task !== "object" ||
      task.outputError ||
      task.signal ||
      !Number.isInteger(task.exitCode) ||
      (task.exitCode as number) < 0 ||
      !(
        (task.status === "completed" && task.exitCode === 0 && !task.error) ||
        (task.status === "failed" && (task.exitCode as number) > 0)
      )
    ) {
      return undefined;
    }
    const label = (typeof task.name === "string" && task.name.trim() ? task.name : "Background task").slice(0, 160);
    items.push({
      label,
      summary: `exit ${task.exitCode}`,
      status: task.status === "failed" ? "error" : "completed",
      details: { ...details, tasks: [task] },
    });
  }
  return {
    disposition: "activity",
    origin: "background",
    reason: "event",
    label: items.length === 1 ? items[0].label : `BG tasks (${items.length})`,
    ...(items.length === 1 && items[0].summary ? { summary: items[0].summary } : {}),
    status: items.some((item) => item.status === "error") ? "error" : "completed",
    items,
  };
}

interface TextContent {
  type: string;
  text?: string;
}

interface RenderableToolResult {
  content: readonly TextContent[];
  details?: BackgroundTaskToolDetails;
}

