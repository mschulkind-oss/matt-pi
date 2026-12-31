import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * A visible trace for a queued steering/follow-up message while it waits.
 *
 * Today a queued message leaves no entry anywhere: the only evidence it waited
 * is the gap between the client's queue timestamp and the entry's own timestamp.
 * This extension watches the session's pending-message flag on a one-second tick
 * (and on every turn/tool/compaction event, so a transition is seen promptly) and
 * writes a raw journal entry when a wait opens and when it closes, plus a live
 * status line with the oldest wait's age and what the session believes is
 * holding it — including "nothing identified", which is itself the diagnosis.
 *
 * Entry type `queued-message-v1` follows the `session-lifecycle-v1` /
 * `foreground-run-v1` convention: `<domain>-v1`, versioned facts, a renderer, a
 * hint and an activity disposition, all guarded so older SDKs simply skip them.
 *
 * What the extension can know is bounded by `ExtensionContext`: only
 * `hasPendingMessages()` (a boolean — no count) plus idle/signal state and the
 * turn/tool/compaction events. Two honesty limits follow, and neither is closed:
 *
 * 1. The settled OUTCOME is not observable. Pi reports no delivery disposition
 *    to an extension, so `outcome` is a guess from run events seen mid-wait and
 *    is spelled `maybe-sent` / `maybe-dropped` to keep it out of a count. A
 *    message the already-running turn consumed fires no new run event, and a run
 *    that starts for an unrelated reason fires one, so the guess is wrong in both
 *    directions. Do not quote sent/dropped counts from this record.
 * 2. The pending COUNT needs a fork accessor. `ExtensionContext` exposes the
 *    boolean only; forwarding `queue_update` (it already carries `steering` /
 *    `followUp`) or adding `pendingMessageCount(): number` would supply both the
 *    count and an observed drain. The formatter already renders a count when a
 *    caller supplies one, so that follow-up is one accessor, not a redesign.
 */

export const QUEUED_MESSAGE_ENTRY = "queued-message-v1";
export const STATUS_KEY = "queued-message-watch";
export const TICK_MS = 1000;

export type BlockerKind = "in-flight-tool" | "streaming-turn" | "compacting" | "none-identified";

export type QueuedMessageBlocker =
  | { kind: "in-flight-tool"; tool: string }
  | { kind: "streaming-turn"; turn?: number; phase?: string }
  | { kind: "compacting" }
  | { kind: "none-identified" };

export type QueuedMessageFacts =
  | { version: 1; phase: "waiting"; observedAt: number; blocker: QueuedMessageBlocker }
  | {
      version: 1;
      phase: "settled";
      observedAt: number;
      waitMs: number;
      // `maybe-` is part of the value on purpose: pi exposes no delivery
      // disposition, so this is a guess from run events seen mid-wait, never an
      // observed fact. A count of `sent`/`dropped` over this record is therefore
      // zero by construction, not evidence of anything.
      outcome: "maybe-sent" | "maybe-dropped";
      outcomeBasis: "inferred";
      outcomeSignals: string[];
      blocker: QueuedMessageBlocker;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validBlocker(value: unknown): value is QueuedMessageBlocker {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "in-flight-tool":
      return typeof value.tool === "string" && value.tool.length > 0;
    case "streaming-turn":
      return (
        (value.turn === undefined || (Number.isSafeInteger(value.turn) && (value.turn as number) >= 0)) &&
        (value.phase === undefined || typeof value.phase === "string")
      );
    case "compacting":
    case "none-identified":
      return true;
    default:
      return false;
  }
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

/**
 * The settled outcome is a guess either way. Entries written before the label said so
 * carry the bare verb; they are the same guess and are read as `maybe-*`, never as a fact.
 */
function decodeOutcome(value: unknown): "maybe-sent" | "maybe-dropped" | undefined {
  switch (value) {
    case "maybe-sent":
    case "sent":
      return "maybe-sent";
    case "maybe-dropped":
    case "dropped":
      return "maybe-dropped";
    default:
      return undefined;
  }
}

/** Guard for persisted facts: unknown shapes render nothing, never throw. */
export function decodeFacts(data: unknown): QueuedMessageFacts | undefined {
  if (!isRecord(data) || data.version !== 1) return undefined;
  if (!validEpoch(data.observedAt) || !validBlocker(data.blocker)) return undefined;
  if (data.phase === "waiting") return { version: 1, phase: "waiting", observedAt: data.observedAt, blocker: data.blocker };
  if (data.phase !== "settled") return undefined;
  if (!Number.isFinite(data.waitMs) || (data.waitMs as number) < 0) return undefined;
  const outcome = decodeOutcome(data.outcome);
  if (outcome === undefined) return undefined;
  // Older entries predate the honesty fields; read them as the same inference
  // with no recorded signals rather than refusing to render them.
  const signals = Array.isArray(data.outcomeSignals)
    ? (data.outcomeSignals as unknown[]).filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    version: 1,
    phase: "settled",
    observedAt: data.observedAt,
    waitMs: data.waitMs as number,
    outcome,
    outcomeBasis: "inferred",
    outcomeSignals: signals,
    blocker: data.blocker,
  };
}

/** `42s`, `3m50s`: the same compact shape the working-stopwatch line uses. */
export function formatAge(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  return minutes > 0 ? `${minutes}m${totalSeconds % 60}s` : `${totalSeconds}s`;
}

export function describeBlocker(blocker: QueuedMessageBlocker): string {
  switch (blocker.kind) {
    case "in-flight-tool":
      return `tool ${blocker.tool}`;
    case "streaming-turn": {
      const base = blocker.turn !== undefined ? `streaming turn ${blocker.turn}` : "streaming turn";
      return blocker.phase ? `${base} (${blocker.phase})` : base;
    }
    case "compacting":
      return "compaction";
    case "none-identified":
      return "nothing identified";
  }
}

export function describeUnqueueCondition(blocker: QueuedMessageBlocker): string | undefined {
  switch (blocker.kind) {
    case "in-flight-tool":
      return "sends after tool";
    case "streaming-turn":
      return "sends after turn";
    case "compacting":
      return "sends after compaction";
    case "none-identified":
      return undefined;
  }
}

/**
 * The live line. `count` is optional because `ExtensionContext` only exposes a
 * pending boolean today; the depth needs a fork accessor
 * (`ExtensionContext.pendingMessageCount(): number`, or `queue_update` forwarded
 * to extensions). When that exists the caller passes it and the line becomes
 * "2 queued, oldest 3m50s · holding: tool bash · sends after tool".
 */
export function formatQueuedStatus(ageMs: number, blocker: QueuedMessageBlocker, count?: number): string {
  const head =
    count !== undefined && Number.isSafeInteger(count) && count > 0
      ? `${count} queued, oldest ${formatAge(ageMs)}`
      : `queued, oldest ${formatAge(ageMs)}`;
  const next = describeUnqueueCondition(blocker);
  return next
    ? `${head} · holding: ${describeBlocker(blocker)} · ${next}`
    : `${head} · holding: ${describeBlocker(blocker)}`;
}

export function describeFacts(facts: QueuedMessageFacts): string {
  if (facts.phase === "waiting") {
    return `Queued message waiting · holding: ${describeBlocker(facts.blocker)}`;
  }
  // The settled line is a GUESS, and it must not read as a delivery report: the
  // alarm leads, so a narrow journal slice keeps "UNVERIFIED" and the age and
  // loses only the tail. Never restate the outcome as a bare verb here — that is
  // what let sent/dropped counts be quoted from this record.
  const evidence =
    facts.outcomeSignals.length > 0 ? `guessed from ${facts.outcomeSignals.join(" + ")}` : "no run event seen";
  return (
    `Queued message UNVERIFIED after ${formatAge(facts.waitMs)} · ${facts.outcome}, ` +
    `${evidence}, pi reports no delivery · held by: ${describeBlocker(facts.blocker)}`
  );
}

type Timer = ReturnType<typeof setInterval>;
type Dependencies = {
  now: () => number;
  setInterval: (callback: () => void, ms: number) => Timer;
  clearInterval: (timer: Timer) => void;
};

type WaitState = {
  observedAt: number;
  blocker: QueuedMessageBlocker;
  // Every run event seen while the wait was open. Empty at close means the
  // settled outcome is inferred from the ABSENCE of a run, not from one.
  runSignals: string[];
};

/** What a still-open queued steering wait looks like to a reader of the branch. */
export interface QueuedSteeringWait {
	summary: string;
	queuedAt: number;
	now: number;
}

/**
 * The still-open queued steering wait, read off the branch the watch already
 * writes — never tracked by the reader, never a second store. A waiting entry is open while
 * no settled entry carries its `observedAt` (the watch stamps both ends of one wait with the
 * wait's open time), so either guessed outcome (`maybe-sent` / `maybe-dropped`) closes the row
 * by appending the close, and a resumed session redraws the wait from the branch rather than
 * from memory.
 * At most one wait is ever open — one pending boolean, one open at a time — so this returns
 * the latest unclosed wait, or undefined when none is open. Unknown shapes are skipped, never
 * rendered: `decodeFacts` refuses them first.
 */
export function readQueuedSteering(
  entries: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }> | undefined,
  now: number,
): QueuedSteeringWait | undefined {
  if (!Array.isArray(entries)) return undefined;
  const closedAt = new Set<number>();
  const waiting: Array<{ observedAt: number; summary: string }> = [];
  for (const entry of entries) {
    if (entry?.type !== "custom" || entry.customType !== QUEUED_MESSAGE_ENTRY) continue;
    const facts = decodeFacts(entry.data);
    if (facts === undefined) continue;
    if (facts.phase === "settled") closedAt.add(facts.observedAt);
    else waiting.push({ observedAt: facts.observedAt, summary: describeBlocker(facts.blocker) });
  }
  let open: { observedAt: number; summary: string } | undefined;
  for (const wait of waiting) {
    if (closedAt.has(wait.observedAt)) continue;
    if (open === undefined || wait.observedAt > open.observedAt) open = wait;
  }
  if (open === undefined) return undefined;
  return { summary: open.summary, queuedAt: open.observedAt, now };
}

/** Diagnose what the session believes is holding a queued message right now. */
export function diagnoseBlocker(state: {
  idle: boolean;
  inFlightTools: readonly string[];
  compacting: boolean;
  turn?: number;
  phase?: string;
}): QueuedMessageBlocker {
  if (state.inFlightTools.length > 0) return { kind: "in-flight-tool", tool: state.inFlightTools[0] };
  if (state.compacting) return { kind: "compacting" };
  if (!state.idle) {
    return { kind: "streaming-turn", ...(state.turn === undefined ? {} : { turn: state.turn }), ...(state.phase === undefined ? {} : { phase: state.phase }) };
  }
  // The agent is idle, no tool is in flight, no compaction runs — and a message
  // still waits. Say so explicitly: "nothing I can name" is the diagnosis.
  return { kind: "none-identified" };
}

export function registerQueuedMessageWatch(
  pi: ExtensionAPI,
  dependencies: Dependencies = {
    now: () => Date.now(),
    setInterval: (fn, ms) => {
      const timer = setInterval(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearInterval: (timer) => clearInterval(timer),
  },
): void {
  // Keep queued-message-v1 in the JSONL session log for offline debugging, but do
  // not register an entry renderer or entry hints so wait/settled records never
  // scroll into the interactive transcript. Live queue state is shown exclusively
  // in the ephemeral status/aboveEditor slot and cleared as soon as the queue drains.
  // A wait record is session infrastructure, not model output: keep it out of tool counts.
  if (typeof pi.registerEntryActivity === "function") {
    pi.registerEntryActivity(QUEUED_MESSAGE_ENTRY, (entry) =>
      decodeFacts(entry.data)
        ? { disposition: "communication", origin: "extension", reason: "infrastructure" }
        : undefined,
    );
  }

  let ui: ExtensionContext["ui"] | undefined;
  let context: ExtensionContext | undefined;
  let tick: Timer | undefined;
  let wait: WaitState | undefined;
  // In-flight tools keyed by toolCallId when the start event carries one, so
  // an end event names the tool it finishes. Entries without an id fall back
  // to FIFO order at the head.
  let inFlightTools: Array<{ tool: string; callId?: string }> = [];
  let compacting = false;
  let turn: number | undefined;
  let generation = 0;
  let latestPhase: string | undefined;

  const TERMINAL_PHASES = new Set(["finished", "error", "aborted", "done", "idle"]);
  pi.events?.on?.("response_metrics:update", (payload) => {
    const facts = (payload as { facts?: { phase?: unknown } } | undefined)?.facts;
    const phase = facts && typeof facts.phase === "string" ? facts.phase : undefined;
    latestPhase = phase && !TERMINAL_PHASES.has(phase) ? phase : undefined;
  });

  function stopTick(): void {
    generation++;
    if (tick !== undefined) dependencies.clearInterval(tick);
    tick = undefined;
  }

  function clearLine(): void {
    try {
      ui?.setStatus?.(STATUS_KEY, undefined);
      ui?.setSemanticSurface?.(STATUS_KEY, "aboveEditor", undefined);
    } catch {
      // A UI hiccup is not worth breaking a turn over.
    }
  }

  function snapshotBlocker(): QueuedMessageBlocker {
    let idle = true;
    try {
      idle = context?.isIdle() ?? true;
    } catch {
      idle = true;
    }
    return diagnoseBlocker({
      idle,
      inFlightTools: inFlightTools.map((entry) => entry.tool),
      compacting,
      turn,
      phase: latestPhase,
    });
  }

  function hasPending(): boolean {
    try {
      return context?.hasPendingMessages() === true;
    } catch {
      return false;
    }
  }

  function publish(): void {
    if (!ui || !wait) return;
    const blocker = snapshotBlocker();
    wait.blocker = blocker;
    const text = formatQueuedStatus(dependencies.now() - wait.observedAt, blocker);
    try {
      ui.setStatus?.(STATUS_KEY, text);
      // Do not publish an aboveEditor widget: the Steering (waiting on <blocker>) row
      // and live animated running tool row already show the active blocker directly.
    } catch {
      // A UI hiccup is not worth breaking a turn over.
    }
  }

  function append(facts: QueuedMessageFacts): void {
    try {
      pi.appendEntry(QUEUED_MESSAGE_ENTRY, facts);
    } catch {
      // The append failing is visible as an extension error; the watch must not crash.
    }
  }

  function observe(): void {
    if (!context) return;
    const pending = hasPending();
    if (!wait && pending) {
      // One entry when the wait opens; the live age rides the status line, so a
      // long wait costs one journal entry, not one per second.
      wait = { observedAt: dependencies.now(), blocker: snapshotBlocker(), runSignals: [] };
      append({ version: 1, phase: "waiting", observedAt: wait.observedAt, blocker: wait.blocker });
      publish();
    } else if (wait && !pending) {
      const now = dependencies.now();
      // No disposition signal exists: a run mid-wait SUGGESTS the message was
      // consumed, silence suggests it was cleared. Both are inference, so the label
      // carries the doubt (maybe-*) instead of a verb a reader could count.
      const outcome = wait.runSignals.length > 0 ? "maybe-sent" : "maybe-dropped";
      append({
        version: 1,
        phase: "settled",
        observedAt: wait.observedAt,
        waitMs: Math.max(0, now - wait.observedAt),
        outcome,
        outcomeBasis: "inferred",
        outcomeSignals: [...wait.runSignals],
        blocker: wait.blocker,
      });
      wait = undefined;
      clearLine();
    } else if (wait) {
      publish();
    }
  }

  function noteRun(signal: string): void {
    if (wait && !wait.runSignals.includes(signal)) wait.runSignals.push(signal);
  }

  pi.on("session_start", (_event, ctx) => {
    stopTick();
    clearLine();
    wait = undefined;
    inFlightTools = [];
    compacting = false;
    turn = undefined;
    latestPhase = undefined;
    if (!ctx.hasUI) {
      ui = undefined;
      context = undefined;
      return;
    }
    ui = ctx.ui;
    context = ctx;
    const current = generation;
    tick = dependencies.setInterval(() => {
      if (current === generation) observe();
    }, TICK_MS);
    (tick as { unref?: () => void } | undefined)?.unref?.();
    observe();
  });

  pi.on("agent_start", () => {
    latestPhase = undefined;
    noteRun("agent_start");
  });
  pi.on("turn_start", (event) => {
    if (typeof (event as { turnIndex?: unknown }).turnIndex === "number") {
      turn = (event as { turnIndex: number }).turnIndex;
    }
    noteRun("turn_start");
    observe();
  });
  pi.on("agent_end", () => observe());
  pi.on("agent_settled", () => {
    turn = undefined;
    inFlightTools = [];
    compacting = false;
    latestPhase = undefined;
    observe();
  });
  pi.on("message_end", () => observe());
  pi.on("tool_execution_start", (event) => {
    const name = (event as { toolName?: unknown }).toolName;
    const callId = (event as { toolCallId?: unknown }).toolCallId;
    if (typeof name === "string" && name.length > 0) {
      inFlightTools = [
        ...inFlightTools,
        ...(typeof callId === "string" && callId.length > 0 ? [{ tool: name, callId }] : [{ tool: name }]),
      ];
    }
    observe();
  });
  pi.on("tool_execution_end", (event) => {
    const id = (event as { toolCallId?: unknown }).toolCallId;
    if (inFlightTools.length === 0) {
      observe();
      return;
    }
    if (typeof id === "string" && id.length > 0) {
      const index = inFlightTools.findIndex((entry) => entry.callId === id);
      // An unknown id means the matching start was never seen (or carried no
      // id): drop the head rather than leak the entry forever.
      inFlightTools =
        index >= 0
          ? [...inFlightTools.slice(0, index), ...inFlightTools.slice(index + 1)]
          : inFlightTools.slice(1);
    } else {
      // No id to match on: FIFO head-drop, as before.
      inFlightTools = inFlightTools.slice(1);
    }
    observe();
  });
  // `session_before_compact` opens the compaction window; `session_compact` carries
  // the finished compaction entry, so it closes the window it opened.
  pi.on("session_before_compact", () => {
    compacting = true;
    observe();
  });
  pi.on("session_compact", () => {
    compacting = false;
    observe();
  });
  pi.on("session_compact_failed", () => {
    compacting = false;
    observe();
  });
  // Compaction end is also observed through the settled/agent events that follow it;
  // the flag clears there so a stale "compaction" never outlives the run.
  pi.on("session_shutdown", () => {
    if (wait && context) {
      const now = dependencies.now();
      append({
        version: 1,
        phase: "settled",
        observedAt: wait.observedAt,
        waitMs: Math.max(0, now - wait.observedAt),
        outcome: "maybe-dropped",
        outcomeBasis: "inferred",
        outcomeSignals: [...wait.runSignals],
        blocker: wait.blocker,
      });
      wait = undefined;
    }
    clearLine();
    stopTick();
    ui = undefined;
    context = undefined;
    latestPhase = undefined;
  });
}

export default function queuedMessageWatch(pi: ExtensionAPI): void {
  registerQueuedMessageWatch(pi);
}
