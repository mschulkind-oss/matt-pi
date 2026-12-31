import type {
  CompletionPolicy,
  TaskCompletion,
  TaskSnapshot,
} from "../core.ts";

export const WATCHER_REGISTRY_ENTRY_TYPE = "background-task-watchers";
export const DEFAULT_MIN_RESTART_INTERVAL_MS = 1000;
export const DEFAULT_MAX_FAST_EXITS = 3;
export const DEFAULT_FAST_EXIT_WINDOW_MS = 15_000;
export const FAST_EXIT_DURATION_MS = 2000;
export const MAX_BACKOFF_INTERVAL_MS = 30_000;

export type WatcherRestartPolicy = "never" | "on-wake" | "always";

/**
 * "exit" wakes once per process exit. "line" also wakes on stdout lines while the process keeps
 * running (see line-watcher.ts); exit restarts still follow restartPolicy.
 */
export type WatcherMode = "exit" | "line";
export const DEFAULT_WATCHER_MODE: WatcherMode = "exit";

export interface PersistedWatcher {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly name?: string;
  readonly completionPolicy: CompletionPolicy;
  readonly restartPolicy: Exclude<WatcherRestartPolicy, "never">;
  readonly mode: WatcherMode;
  readonly minRestartIntervalMs: number;
  readonly maxFastExits: number;
  readonly fastExitWindowMs: number;
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pauseReason?: string;
  readonly fastExitTimestamps: readonly number[];
  readonly lastStartedAt?: number;
  readonly lastExitedAt?: number;
  readonly lastTaskId?: string;
}

export interface RegisterWatcherInput {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly name?: string;
  readonly completionPolicy: CompletionPolicy;
  readonly restartPolicy: Exclude<WatcherRestartPolicy, "never">;
  readonly mode?: WatcherMode;
  readonly minRestartIntervalMs?: number;
  readonly maxFastExits?: number;
  readonly fastExitWindowMs?: number;
}

export interface SessionBranchEntryLike {
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly data?: unknown;
}

export type WatcherFinishDecision =
  | {
      readonly action: "restart";
      readonly delayMs: number;
      readonly fastExitRecorded: boolean;
      readonly watcher: PersistedWatcher;
    }
  | {
      readonly action: "pause";
      readonly pauseReason: string;
      readonly watcher: PersistedWatcher;
    };

export type WatcherHealthState = "running" | "rearming" | "paused" | "down";

export interface WatcherHealthEntry {
  readonly id: string;
  readonly state: WatcherHealthState;
  readonly pauseReason?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isCompletionPolicy = (value: unknown): value is CompletionPolicy =>
  value === "silent" || value === "notify" || value === "wake";

const isWatcherMode = (value: unknown): value is WatcherMode =>
  value === "exit" || value === "line";

const isPersistentRestartPolicy = (
  value: unknown
): value is Exclude<WatcherRestartPolicy, "never"> =>
  value === "on-wake" || value === "always";

const normalizeWatcher = (value: unknown): PersistedWatcher | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  if (
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.command !== "string" ||
    value.command.length === 0 ||
    typeof value.cwd !== "string" ||
    value.cwd.length === 0 ||
    !isPersistentRestartPolicy(value.restartPolicy)
  ) {
    return undefined;
  }
  const completionPolicy = isCompletionPolicy(value.completionPolicy)
    ? value.completionPolicy
    : value.restartPolicy === "on-wake"
      ? "wake"
      : "notify";
  // An omitted mode is a legacy entry from before line mode existed. Any other unrecognized
  // value is rejected rather than silently treated as "exit".
  if (value.mode !== undefined && !isWatcherMode(value.mode)) {
    return undefined;
  }
  const mode: WatcherMode = value.mode ?? DEFAULT_WATCHER_MODE;
  const minRestartIntervalMs =
    typeof value.minRestartIntervalMs === "number" &&
    Number.isFinite(value.minRestartIntervalMs) &&
    value.minRestartIntervalMs >= 0
      ? Math.floor(value.minRestartIntervalMs)
      : DEFAULT_MIN_RESTART_INTERVAL_MS;
  const maxFastExits =
    typeof value.maxFastExits === "number" &&
    Number.isFinite(value.maxFastExits) &&
    value.maxFastExits >= 1
      ? Math.floor(value.maxFastExits)
      : DEFAULT_MAX_FAST_EXITS;
  const fastExitWindowMs =
    typeof value.fastExitWindowMs === "number" &&
    Number.isFinite(value.fastExitWindowMs) &&
    value.fastExitWindowMs >= 1000
      ? Math.floor(value.fastExitWindowMs)
      : DEFAULT_FAST_EXIT_WINDOW_MS;
  const fastExitTimestamps = Array.isArray(value.fastExitTimestamps)
    ? value.fastExitTimestamps.filter(
        (ts): ts is number => typeof ts === "number" && Number.isFinite(ts)
      )
    : [];

  return {
    id: value.id,
    command: value.command,
    cwd: value.cwd,
    ...(typeof value.name === "string" && value.name.length > 0
      ? { name: value.name }
      : {}),
    completionPolicy,
    restartPolicy: value.restartPolicy,
    mode,
    minRestartIntervalMs,
    maxFastExits,
    fastExitWindowMs,
    enabled: typeof value.enabled === "boolean" ? value.enabled : true,
    paused: typeof value.paused === "boolean" ? value.paused : false,
    ...(typeof value.pauseReason === "string" && value.pauseReason.length > 0
      ? { pauseReason: value.pauseReason }
      : {}),
    fastExitTimestamps,
    ...(typeof value.lastStartedAt === "number" &&
    Number.isFinite(value.lastStartedAt)
      ? { lastStartedAt: value.lastStartedAt }
      : {}),
    ...(typeof value.lastExitedAt === "number" &&
    Number.isFinite(value.lastExitedAt)
      ? { lastExitedAt: value.lastExitedAt }
      : {}),
    ...(typeof value.lastTaskId === "string" && value.lastTaskId.length > 0
      ? { lastTaskId: value.lastTaskId }
      : {}),
  };
};

export const formatWatcherList = (
  watchers: readonly PersistedWatcher[]
): string => {
  if (watchers.length === 0) {
    return "No persistent watchers registered in this session.";
  }
  return watchers
    .map((watcher) => {
      const state = !watcher.enabled
        ? "disabled"
        : watcher.paused
          ? `paused (${watcher.pauseReason ?? "circuit breaker"})`
          : "enabled";
      const taskPart = watcher.lastTaskId
        ? `, lastTask: ${watcher.lastTaskId}`
        : "";
      const modePart = watcher.mode === "line" ? " mode=line" : "";
      return `- ${watcher.id} [${state}] policy=${watcher.restartPolicy}/${watcher.completionPolicy}${modePart}${taskPart}\n  cmd: ${watcher.command}`;
    })
    .join("\n");
};

export class WatcherRegistry {
  private watchers = new Map<string, PersistedWatcher>();
  private taskToWatcher = new Map<string, string>();
  private watcherToTask = new Map<string, string>();
  private watcherTaskHistory = new Map<string, Set<string>>();
  private lastFastOutputByWatcher = new Map<string, string>();
  private restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private manuallyStoppedTasks = new Set<string>();

  list(): PersistedWatcher[] {
    return [...this.watchers.values()].map((watcher) => ({
      ...watcher,
      fastExitTimestamps: [...watcher.fastExitTimestamps],
    }));
  }

  get(id: string): PersistedWatcher | undefined {
    const watcher = this.watchers.get(id);
    if (!watcher) {
      return undefined;
    }
    return {
      ...watcher,
      fastExitTimestamps: [...watcher.fastExitTimestamps],
    };
  }

  getByTaskId(taskId: string): PersistedWatcher | undefined {
    const watcherId = this.taskToWatcher.get(taskId);
    return watcherId ? this.get(watcherId) : undefined;
  }

  getLiveTaskId(watcherId: string): string | undefined {
    return this.watcherToTask.get(watcherId);
  }

  getTaskIdsForWatcher(watcherId: string): string[] {
    return [...(this.watcherTaskHistory.get(watcherId) ?? [])];
  }

  register(input: RegisterWatcherInput): PersistedWatcher {
    this.clearTimer(input.id);
    const watcher: PersistedWatcher = {
      id: input.id,
      command: input.command,
      cwd: input.cwd,
      ...(input.name ? { name: input.name } : {}),
      completionPolicy: input.completionPolicy,
      restartPolicy: input.restartPolicy,
      mode: input.mode ?? DEFAULT_WATCHER_MODE,
      minRestartIntervalMs:
        input.minRestartIntervalMs ?? DEFAULT_MIN_RESTART_INTERVAL_MS,
      maxFastExits: input.maxFastExits ?? DEFAULT_MAX_FAST_EXITS,
      fastExitWindowMs: input.fastExitWindowMs ?? DEFAULT_FAST_EXIT_WINDOW_MS,
      enabled: true,
      paused: false,
      fastExitTimestamps: [],
    };
    this.watchers.set(watcher.id, watcher);
    return this.get(watcher.id)!;
  }

  disable(watcherId: string): PersistedWatcher | undefined {
    this.clearTimer(watcherId);
    this.lastFastOutputByWatcher.delete(watcherId);
    const existing = this.watchers.get(watcherId);
    if (!existing) {
      return undefined;
    }
    const updated: PersistedWatcher = {
      ...existing,
      enabled: false,
    };
    this.watchers.set(watcherId, updated);
    return this.get(watcherId);
  }

  pause(watcherId: string, reason: string): PersistedWatcher | undefined {
    this.clearTimer(watcherId);
    this.lastFastOutputByWatcher.delete(watcherId);
    const existing = this.watchers.get(watcherId);
    if (!existing) {
      return undefined;
    }
    const updated: PersistedWatcher = {
      ...existing,
      paused: true,
      pauseReason: reason,
    };
    this.watchers.set(watcherId, updated);
    return this.get(watcherId);
  }

  bindTask(watcherId: string, taskId: string, startedAt: number): void {
    const previousTaskId = this.watcherToTask.get(watcherId);
    if (previousTaskId && previousTaskId !== taskId) {
      this.taskToWatcher.delete(previousTaskId);
    }
    this.watcherToTask.set(watcherId, taskId);
    this.taskToWatcher.set(taskId, watcherId);
    const history = this.watcherTaskHistory.get(watcherId) ?? new Set<string>();
    history.add(taskId);
    this.watcherTaskHistory.set(watcherId, history);

    const existing = this.watchers.get(watcherId);
    if (existing) {
      this.watchers.set(watcherId, {
        ...existing,
        lastStartedAt: startedAt,
        lastTaskId: taskId,
      });
    }
  }

  markTaskManuallyStopped(taskId: string): void {
    this.manuallyStoppedTasks.add(taskId);
    const watcherId = this.taskToWatcher.get(taskId);
    if (watcherId) {
      this.clearTimer(watcherId);
    }
  }

  handleTaskFinished(
    completion: TaskCompletion,
    now = Date.now()
  ): WatcherFinishDecision | undefined {
    const { task } = completion;
    const watcherId = this.taskToWatcher.get(task.id);
    if (!watcherId) {
      return undefined;
    }

    this.taskToWatcher.delete(task.id);
    if (this.watcherToTask.get(watcherId) === task.id) {
      this.watcherToTask.delete(watcherId);
    }

    const wasManuallyStopped = this.manuallyStoppedTasks.delete(task.id);
    const watcher = this.watchers.get(watcherId);
    if (!watcher || !watcher.enabled || watcher.paused) {
      return undefined;
    }
    if (wasManuallyStopped || task.status === "stopped") {
      return undefined;
    }

    const endedAt = task.endedAt ?? now;
    const durationMs = Math.max(0, endedAt - task.startedAt);
    // Log tails may contain a display placeholder even when no bytes were written.
    const trimmedOutput = completion.output?.trim() ?? "";
    const isEmptyOutput =
      task.bytesWritten === 0 ||
      (completion.output !== undefined && trimmedOutput.length === 0);
    const isNonZeroExit =
      task.status === "failed" ||
      (typeof task.exitCode === "number" && task.exitCode !== 0) ||
      (task.signal !== undefined && task.signal !== null);
    const isRepeatedIdenticalFastOutput =
      durationMs < FAST_EXIT_DURATION_MS &&
      !isEmptyOutput &&
      !isNonZeroExit &&
      trimmedOutput.length > 0 &&
      this.lastFastOutputByWatcher.get(watcherId) === trimmedOutput;
    if (
      durationMs < FAST_EXIT_DURATION_MS &&
      !isEmptyOutput &&
      !isNonZeroExit &&
      trimmedOutput.length > 0
    ) {
      this.lastFastOutputByWatcher.set(watcherId, trimmedOutput);
    } else {
      this.lastFastOutputByWatcher.delete(watcherId);
    }
    const isFastExit =
      durationMs < FAST_EXIT_DURATION_MS &&
      (isEmptyOutput || isNonZeroExit || isRepeatedIdenticalFastOutput);

    if (isFastExit) {
      const windowStart = now - watcher.fastExitWindowMs;
      const recentFastExits = [
        ...watcher.fastExitTimestamps.filter((ts) => ts >= windowStart),
        now,
      ];
      if (recentFastExits.length >= watcher.maxFastExits) {
        const pauseReason = `Circuit breaker tripped: ${String(recentFastExits.length)} fast exits (< ${String(FAST_EXIT_DURATION_MS)}ms with empty output, non-zero exit, or repeated identical output) within ${String(watcher.fastExitWindowMs)}ms`;
        const pausedWatcher: PersistedWatcher = {
          ...watcher,
          paused: true,
          pauseReason,
          fastExitTimestamps: recentFastExits,
          lastExitedAt: endedAt,
        };
        this.watchers.set(watcher.id, pausedWatcher);
        return {
          action: "pause",
          pauseReason,
          watcher: this.get(watcher.id)!,
        };
      }

      const backoffMultiplier = 2 ** Math.max(0, recentFastExits.length - 1);
      const delayMs = Math.min(
        MAX_BACKOFF_INTERVAL_MS,
        watcher.minRestartIntervalMs * backoffMultiplier
      );
      const updatedWatcher: PersistedWatcher = {
        ...watcher,
        fastExitTimestamps: recentFastExits,
        lastExitedAt: endedAt,
      };
      this.watchers.set(watcher.id, updatedWatcher);
      return {
        action: "restart",
        delayMs,
        fastExitRecorded: true,
        watcher: this.get(watcher.id)!,
      };
    }

    const hadFastExits = watcher.fastExitTimestamps.length > 0;
    const updatedWatcher: PersistedWatcher = {
      ...watcher,
      fastExitTimestamps: [],
      lastExitedAt: endedAt,
    };
    this.watchers.set(watcher.id, updatedWatcher);
    return {
      action: "restart",
      delayMs: watcher.minRestartIntervalMs,
      fastExitRecorded: hadFastExits,
      watcher: this.get(watcher.id)!,
    };
  }

  scheduleRestart(
    watcherId: string,
    delayMs: number,
    onTrigger: () => void
  ): void {
    this.clearTimer(watcherId);
    const timer = setTimeout(() => {
      this.restartTimers.delete(watcherId);
      const watcher = this.watchers.get(watcherId);
      if (!watcher || !watcher.enabled || watcher.paused) {
        return;
      }
      onTrigger();
    }, Math.max(0, delayMs));
    timer.unref();
    this.restartTimers.set(watcherId, timer);
  }

  restoreFromEntries(
    entries: readonly SessionBranchEntryLike[]
  ): PersistedWatcher[] {
    let latestData: unknown;
    for (const entry of entries) {
      if (
        entry?.type === "custom" &&
        entry.customType === WATCHER_REGISTRY_ENTRY_TYPE
      ) {
        latestData = entry.data;
      }
    }
    if (!isRecord(latestData) || !Array.isArray(latestData.watchers)) {
      return this.list();
    }

    this.watchers.clear();
    for (const raw of latestData.watchers) {
      const normalized = normalizeWatcher(raw);
      if (normalized) {
        this.watchers.set(normalized.id, normalized);
      }
    }
    return this.list();
  }

  reconcile(liveTasks: readonly TaskSnapshot[]): PersistedWatcher[] {
    const activeTaskIds = new Set(
      liveTasks
        .filter(
          (task) => task.status === "running" || task.status === "stopping"
        )
        .map((task) => task.id)
    );

    const toStart: PersistedWatcher[] = [];
    for (const watcher of this.watchers.values()) {
      if (!watcher.enabled || watcher.paused) {
        continue;
      }
      if (this.restartTimers.has(watcher.id)) {
        continue;
      }
      const mappedTaskId = this.watcherToTask.get(watcher.id);
      const liveTaskId =
        mappedTaskId && activeTaskIds.has(mappedTaskId)
          ? mappedTaskId
          : watcher.lastTaskId && activeTaskIds.has(watcher.lastTaskId)
            ? watcher.lastTaskId
            : undefined;
      if (liveTaskId) {
        this.watcherToTask.set(watcher.id, liveTaskId);
        this.taskToWatcher.set(liveTaskId, watcher.id);
        continue;
      }
      toStart.push(this.get(watcher.id)!);
    }
    return toStart;
  }

  healthSnapshot(
    liveTasks: readonly TaskSnapshot[],
    pendingRearmIds?: ReadonlySet<string>
  ): WatcherHealthEntry[] {
    const activeTaskIds = new Set(
      liveTasks
        .filter(
          (task) => task.status === "running" || task.status === "stopping"
        )
        .map((task) => task.id)
    );

    const snapshot: WatcherHealthEntry[] = [];
    for (const watcher of this.watchers.values()) {
      if (!watcher.enabled) {
        continue;
      }
      if (watcher.paused) {
        snapshot.push({
          id: watcher.id,
          state: "paused",
          ...(watcher.pauseReason ? { pauseReason: watcher.pauseReason } : {}),
        });
        continue;
      }
      const mappedTaskId = this.watcherToTask.get(watcher.id);
      const isLive =
        (mappedTaskId !== undefined && activeTaskIds.has(mappedTaskId)) ||
        (watcher.lastTaskId !== undefined &&
          activeTaskIds.has(watcher.lastTaskId));
      if (isLive) {
        snapshot.push({ id: watcher.id, state: "running" });
      } else if (
        this.restartTimers.has(watcher.id) ||
        pendingRearmIds?.has(watcher.id)
      ) {
        snapshot.push({ id: watcher.id, state: "rearming" });
      } else {
        snapshot.push({ id: watcher.id, state: "down" });
      }
    }
    return snapshot;
  }

  serialize(): PersistedWatcher[] {
    return this.list();
  }

  clearTimer(watcherId: string): void {
    const existing = this.restartTimers.get(watcherId);
    if (existing) {
      clearTimeout(existing);
      this.restartTimers.delete(watcherId);
    }
  }

  clearTimers(): void {
    for (const timer of this.restartTimers.values()) {
      clearTimeout(timer);
    }
    this.restartTimers.clear();
  }

  reset(): void {
    this.clearTimers();
    this.watchers.clear();
    this.taskToWatcher.clear();
    this.watcherToTask.clear();
    this.watcherTaskHistory.clear();
    this.lastFastOutputByWatcher.clear();
    this.manuallyStoppedTasks.clear();
  }
}
