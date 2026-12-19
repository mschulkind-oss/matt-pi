import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { resultFilePath, resultPayloadPathForSessionRun, writeAsyncResultFile } from "./result-files.ts";
import { ACTIVE_RUN_INDEX_DIR, isActiveAsyncState, isTerminalAsyncState, updateActiveRunIndex, updateActiveRunIndexAsync } from "./active-run-index.ts";
import { readProcessTerminal, unobservedRunnerExitPath } from "./process-terminal.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import { readStatus, readStatusAsync } from "../../shared/utils.ts";
import { DIRS, type AsyncParallelGroupStatus, type AsyncStatus, type NestedRunSummary, type ProcessTerminal, type SubagentRunMode } from "../../shared/types.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import { normalizeParallelGroups } from "./parallel-groups.ts";
import { nestedSummaryFromAsyncStatus, projectNestedEvents, resolveNestedAsyncDir, writeNestedEvent, type NestedRoute } from "../shared/nested-events.ts";
import { assertWorkflowGraphHostSteps } from "../shared/host-step-status.ts";
import type { RawDrainStatusObserver } from "../shared/readonly-drain-observation.ts";
import { currentPidNamespaceScope } from "./pid-namespace.ts";
import { currentBootId } from "./boot-id.ts";
import { observeRunnerLease, type RunnerLeaseState } from "./runner-lease.ts";
import { WORKFLOW_STOP_CAUSE_OWNER_EXITED } from "../../workflows/workflow-stop-cause.ts";
import { TERMINAL_RUN_INDEX_DIR } from "./terminal-run-index.ts";

export type PidLiveness = "alive" | "dead" | "unknown";
/** A run's own process: alive, gone, or a pid that now names a different process. */
export type RunnerLiveness = PidLiveness | "recycled";

/**
 * Clock ticks per second in `/proc/<pid>/stat`; `CLK_TCK` is 100 on every Linux this runs on, and
 * the same field is read for identity in `runs/shared/session-lease.ts`. Only a tolerance uses it,
 * so a wrong value on an exotic host still leaves an hours-old contradiction decisive.
 */
const LINUX_CLK_TCK = 100;
/**
 * Silence that condemns a record whose runner this process cannot watch: a running runner writes
 * status on every event and heartbeats every 15 s, so four silent intervals prove nothing is
 * writing. It bounds two verdicts: a run recorded in another PID namespace, and a pid whose process
 * started this much later than the record's last write, so it cannot be the runner that wrote it.
 */
const RUNNER_SILENCE_MS = 60_000;

/**
 * The host's boot instant in seconds, read once per process.
 *
 * `/proc/stat` is a generated file of a few KB, and the sweep asks for a process's start time once
 * per live record; `btime` cannot change while this process runs, so re-reading it per record only
 * adds a blocking read to the sweep's path.
 */
let bootSecondsForProcess: number | undefined;

function bootSeconds(): number {
	if (bootSecondsForProcess === undefined) {
		bootSecondsForProcess = Number(/^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf-8"))?.[1]);
	}
	return bootSecondsForProcess;
}

/** When the process holding `pid` started, in ms, or undefined when this host cannot observe it. */
function processStartTimeMs(pid: number): number | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
		const commandEnd = stat.lastIndexOf(")");
		if (commandEnd === -1) return undefined;
		const startTicks = Number(stat.slice(commandEnd + 1).trim().split(/\s+/)[19]);
		const bootSecondsValue = bootSeconds();
		if (!Number.isFinite(startTicks) || !Number.isFinite(bootSecondsValue)) return undefined;
		return (bootSecondsValue + startTicks / LINUX_CLK_TCK) * 1000;
	} catch {
		return undefined;
	}
}

/**
 * The last moment the record claims its runner proved it was alive: an event write or a heartbeat.
 */
function lastRunnerProofAt(
	status: Pick<AsyncStatus, "startedAt" | "lastUpdate" | "heartbeatAt">,
): number | undefined {
	const proof = Math.max(status.lastUpdate ?? status.startedAt ?? Number.NEGATIVE_INFINITY, status.heartbeatAt ?? Number.NEGATIVE_INFINITY);
	return Number.isFinite(proof) ? proof : undefined;
}


/**
 * Whether the process named by a run record can still be the runner that wrote it.
 *
 * `checkPidLiveness` answers only whether *some* process holds the pid, and PIDs are recycled (a
 * restarted jail or container hands them out from the low end again), so a dead run's recorded pid
 * can name a live unrelated process and read as "alive". The record carries the identity that
 * decides: the runner cannot have started after the last write it made. A pending process-terminal
 * proof means the runner never recorded its own exit, which is the shape a recycled pid leaves.
 */
export function checkRunnerLiveness(
	status: Pick<AsyncStatus, "pid" | "pidNamespaceScope" | "bootId" | "startedAt" | "lastUpdate" | "heartbeatAt" | "processTerminal">,
	options: { kill?: KillFn; observedScope?: string; observedBootId?: string } = {},
): RunnerLiveness {
	if (typeof status.pid !== "number") return "unknown";
	// The runner's own close was observed: whatever the pid does now, this run is over.
	if (status.processTerminal?.state === "observed") return "dead";
	// The record's own scope and boot id say what a pid answering now can mean: a pid from an earlier
	// boot is dead, and one this process cannot probe says nothing about another namespace.
	const recorded = checkRecordedPidLiveness(
		{ pid: status.pid, pidNamespaceScope: status.pidNamespaceScope, bootId: status.bootId },
		{ kill: options.kill, observedScope: options.observedScope, observedBootId: options.observedBootId },
	);
	if (recorded !== "alive") return recorded;
	const proofAt = lastRunnerProofAt(status);
	const startedAt = processStartTimeMs(status.pid);
	if (proofAt !== undefined && startedAt !== undefined && startedAt > proofAt + RUNNER_SILENCE_MS) return "recycled";
	return "alive";
}

type KillFn = (pid: number, signal?: NodeJS.Signals | 0) => boolean;

interface StartedRunMetadata {
	runId: string;
	pid?: number;
	sessionId?: string;
	completionOwnerId?: string;
	mode?: SubagentRunMode;
	agents?: string[];
	chainStepCount?: number;
	parallelGroups?: AsyncParallelGroupStatus[];
	startedAt?: number;
	sessionFile?: string;
	sessionName?: string;
}

interface ReconcileAsyncRunOptions {
	resultsDir?: string;
	kill?: KillFn;
	now?: () => number;
	startedRun?: StartedRunMetadata;
	missingStatusGraceMs?: number;
	staleAlivePidMs?: number;
	/** Silence after which a run whose lease is free counts as orphaned across PID namespaces. */
	staleMismatchedPidMs?: number;
	pidNamespaceScope?: () => string | undefined;
	bootId?: () => string | undefined;
	/** The runner's own lease; the default reads the FIFO in the run's async directory. */
	runnerLease?: (asyncDir: string) => RunnerLeaseState;
	/**
	 * This process's completion owner, for an owner-exited workflow repair to adopt so the session that
	 * reopened it delivers its notice. Only callers whose session owns the run pass it.
	 */
	adoptCompletionOwnerId?: string;
}

interface ReconcileAsyncRunResult {
	status: AsyncStatus | null;
	repaired: boolean;
	resultPath?: string;
	message?: string;
	/**
	 * The record whose active-run marker must be released and whose terminal index entry must be
	 * written, when a repair owes that bookkeeping. The entry point applies it: synchronously in
	 * `reconcileAsyncRun`, awaited in `reconcileAsyncRunFromStatus`, whose caller must not block the
	 * loop (the index release reads the tool-call alias directory). It is cleared before the result
	 * reaches a caller.
	 */
	indexUpdate?: AsyncStatus;
}

/**
 * A repair that has been decided and not yet written.
 *
 * `snapshot` is the record the decision was made from, `needsRepair` says whether a record in the
 * shape it is in now still needs this repair, and `write` is the whole repair: the status write, its
 * result file, its event line, and the index bookkeeping it owes. It runs only when the record is
 * still one the decision applies to (`finishPendingRepair`).
 */
interface PendingRepair {
	snapshot: AsyncStatus | null;
	resultPath?: string;
	/**
	 * Whether the record as it is now still needs this repair.
	 *
	 * A repair is decided from a snapshot, and what it writes cannot carry what a settlement
	 * published: `terminalStatusFromResult` and `buildFailedRepair` both set `activityState:
	 * undefined` by design, and a step keeps whatever activity state the snapshot had. A run that
	 * ended partial-with-evidence publishes `activityState: needs_attention` with its step's own
	 * attention, and writing a repair over that erases the attention and the board row drawn from
	 * it, so each kind of repair states the records it may still write over.
	 */
	needsRepair(fresh: AsyncStatus): boolean;
	/** Writes the repair. `currentStatus` is the record as it is now, read by the entry point. */
	write(currentStatus: AsyncStatus | null): ReconcileAsyncRunResult;
}

type ReconcileDecision = ReconcileAsyncRunResult | PendingRepair;

function isPendingRepair(decision: ReconcileDecision): decision is PendingRepair {
	return typeof (decision as PendingRepair).write === "function";
}

/**
 * Write a decided repair, unless the record moved on first.
 *
 * `fresh` is the record as it is now, and the caller reads it: synchronously in `reconcileAsyncRun`,
 * awaited in `reconcileAsyncRunFromStatus`, so the read is never on the sweep's blocking path.
 *
 * A decision made with no snapshot at all (a launch that never wrote a record) is the mirror case:
 * a record that appeared while it decided is a runner that did write one, so that record wins.
 */
function finishPendingRepair(pending: PendingRepair, fresh: AsyncStatus | null): ReconcileAsyncRunResult {
	if (!pending.snapshot && fresh) return { status: fresh, repaired: false, resultPath: pending.resultPath };
	if (!fresh) {
		// The record was deleted while this repair decided. Writing would resurrect a run whose
		// record retention already retired, so the deletion wins.
		return pending.snapshot ? { status: null, repaired: false, resultPath: pending.resultPath } : pending.write(null);
	}
	if (pending.needsRepair(fresh)) return pending.write(fresh);
	// A dismissed record is hidden from its readers, exactly as a read of one is.
	return { status: fresh.displayDismissedAt !== undefined ? null : fresh, repaired: false, resultPath: pending.resultPath };
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function readRunnerStartupDiagnostics(asyncDir: string): string | undefined {
	const stderrPath = path.join(asyncDir, "runner.stderr.log");
	const maxBytes = 64 * 1024;
	let content: string;
	try {
		const stat = fs.statSync(stderrPath);
		if (stat.size <= 0) return undefined;
		const fd = fs.openSync(stderrPath, "r");
		try {
			const bytesToRead = Math.min(stat.size, maxBytes);
			const start = Math.max(0, stat.size - bytesToRead);
			const buffer = Buffer.alloc(bytesToRead);
			fs.readSync(fd, buffer, 0, bytesToRead, start);
			content = buffer.toString("utf-8").trim();
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
	if (!content) return undefined;
	const lines = content.split(/\r?\n/).slice(-30).join("\n");
	return lines.length > 4000 ? `${lines.slice(-4000)}\n[stderr tail truncated]` : lines;
}

function isNotFoundError(error: unknown): boolean {
	return typeof error === "object"
		&& error !== null
		&& "code" in error
		&& (error as NodeJS.ErrnoException).code === "ENOENT";
}

function appendJsonlBestEffort(filePath: string, payload: object): void {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf-8");
	} catch {
		// Repair status/result writes are the important path. A broken or full
		// diagnostic event log must not make stale-run reconciliation fail.
	}
}

interface ResultChildOutcome {
	agent?: string;
	sessionName?: string;
	success?: boolean;
	error?: string;
	sessionFile?: string;
	model?: string;
	thinking?: string;
	requestedModel?: string;
	contextOverflow?: boolean;
}

interface ResultRepairData {
	state: "complete" | "failed" | "partial" | "paused" | "stopped" | "rejected";
	error?: string;
	results?: ResultChildOutcome[];
}

function regularFileExists(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch (error) {
		if (isNotFoundError(error)) return false;
		throw error;
	}
}

function readResultRepairData(resultPath: string): ResultRepairData | undefined {
	try {
		const data = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; state?: string; exitCode?: number; error?: unknown; results?: unknown };
		if (data.error !== undefined && typeof data.error !== "string") throw new Error(`Invalid async result file '${resultPath}': error must be a string.`);
		const state = data.success ? "complete" : data.state === "stopped" ? "stopped" : data.state === "rejected" ? "rejected" : data.state === "partial" ? "partial" : data.state === "paused" || data.exitCode === 0 ? "paused" : "failed";
		const results = Array.isArray(data.results)
			? data.results.map((entry, index) => {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
				const child = entry as ResultChildOutcome;
				if (child.model !== undefined && typeof child.model !== "string") throw new Error(`Invalid async result file '${resultPath}': results[${index}].model must be a string.`);
				if (child.thinking !== undefined && typeof child.thinking !== "string") throw new Error(`Invalid async result file '${resultPath}': results[${index}].thinking must be a string.`);
				return child;
			})
			: undefined;
		return { state, ...(data.error ? { error: data.error } : {}), ...(results ? { results } : {}) };
	} catch (error) {
		if (isNotFoundError(error)) return undefined;
		throw new Error(`Failed to read async result file '${resultPath}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
}

function childState(overallState: ResultRepairData["state"], child: ResultChildOutcome | undefined): ResultRepairData["state"] {
	if (child?.success === true) return "complete";
	if (child?.success === false) return "failed";
	return overallState;
}

function failureDiagnostic(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function terminalStatusFromResult(status: AsyncStatus, resultPath: string, now: number): AsyncStatus | undefined {
	const repair = readResultRepairData(resultPath);
	if (!repair) return undefined;
	const rootError = failureDiagnostic(status.error)
		?? failureDiagnostic(repair.error)
		?? repair.results?.map((child) => child.success === false ? failureDiagnostic(child.error) : undefined).find(Boolean);
	const steps = (status.steps ?? []).map((step, index) => {
		if (step.status !== "running" && step.status !== "pending") return step;
		const child = repair.results?.[index];
		const state = childState(repair.state, child);
		const model = child?.model ?? step.model;
		const thinking = resolveEffectiveThinking(model, child?.thinking ?? step.thinking);
		return {
			...step,
			status: state === "complete" ? "complete" as const : state,
			endedAt: step.endedAt ?? now,
			durationMs: step.startedAt !== undefined && step.durationMs === undefined ? Math.max(0, now - step.startedAt) : step.durationMs,
			exitCode: step.exitCode ?? (state === "complete" || state === "paused" ? 0 : 1),
			error: state === "failed" || state === "partial" || state === "stopped" ? step.error ?? child?.error : step.error,
			stopped: state === "stopped" ? true : step.stopped,
			sessionName: step.sessionName ?? child?.sessionName,
			sessionFile: step.sessionFile ?? child?.sessionFile,
			model,
			thinking,
			requestedModel: child?.requestedModel ?? step.requestedModel,
			contextOverflow: child?.contextOverflow ?? step.contextOverflow,
		};
	});
	// A partial outcome is attention by the runner's own contract: a settlement that ended partial with
	// evidence publishes `needs_attention` on the record and on every failed or partial step, and the
	// board draws the run's row from exactly that. A repair is the only writer of the outcome when the
	// runner never got to publish its terminal status -- it crashed between its result file and its
	// status, or a reader reconciled that window first -- so it must publish the same contract. Writing
	// `partial` with no activity state instead makes the run read as a finished one nobody has to look
	// at, and its row is dropped rather than retained.
	const attention = repair.state === "partial";
	const attentionSteps = attention
		? steps.map((step) => step.status === "failed" || step.status === "partial" ? { ...step, activityState: "needs_attention" as const } : step)
		: steps;
	// The root cause follows the steps, as it does at settlement: a stale cause from the record the
	// repair replaced cannot outlive the attention it was recorded for.
	const attentionCause = attention ? attentionSteps.find((step) => step.activityState === "needs_attention" && step.attentionCause)?.attentionCause : undefined;
	const terminalStatus: AsyncStatus = {
		...status,
		state: repair.state,
		...(rootError && (repair.state === "failed" || repair.state === "partial") ? { error: rootError } : {}),
		...(status.lifecycleArtifactVersion === 3 && (!status.processTerminal || status.processTerminal.state === "pending") ? {
			processTerminal: { version: 1 as const, state: "unknown" as const, runId: status.runId, runnerProcessInstanceId: "observer-unavailable", reason: "observer-unavailable" as const },
		} : {}),
		...(repair.state === "stopped" ? { stopped: true } : {}),
		activityState: attention ? "needs_attention" : undefined,
		...(attentionCause ? { attentionCause } : {}),
		lastUpdate: now,
		endedAt: status.endedAt ?? now,
		steps: attentionSteps,
	};
	if (!attentionCause) delete terminalStatus.attentionCause;
	delete terminalStatus.displayDismissedAt;
	return terminalStatus;
}

function buildStartedStatus(asyncDir: string, startedRun: StartedRunMetadata, now: number): AsyncStatus {
	const startedAt = startedRun.startedAt ?? now;
	const agents = startedRun.agents?.length ? startedRun.agents : ["subagent"];
	const chainStepCount = startedRun.chainStepCount;
	const parallelGroups = chainStepCount !== undefined
		? normalizeParallelGroups(startedRun.parallelGroups, agents.length, chainStepCount)
		: [];
	return {
		runId: startedRun.runId || path.basename(asyncDir),
		...(startedRun.sessionId ? { sessionId: startedRun.sessionId } : {}),
		...(startedRun.completionOwnerId ? { completionOwnerId: startedRun.completionOwnerId } : {}),
		mode: startedRun.mode ?? "single",
		state: "running",
		pid: startedRun.pid,
		pidNamespaceScope: currentPidNamespaceScope(),
		startedAt,
		lastUpdate: now,
		currentStep: 0,
		...(chainStepCount !== undefined ? { chainStepCount } : {}),
		...(parallelGroups.length ? { parallelGroups } : {}),
		steps: agents.map((agent) => ({
			agent,
			status: "running" as const,
			startedAt,
		})),
		...(startedRun.sessionFile ? { sessionFile: startedRun.sessionFile } : {}),
	};
}

/**
 * A dead workflow owner does not say how its detached children ended. A detached child this
 * workflow owns that already wrote its own terminal status keeps that outcome instead of
 * inheriting the owner failure.
 */
function settledWorkflowChildStatus(asyncDir: string, workflowRunId: string, step: NonNullable<AsyncStatus["steps"]>[number], now: number): NonNullable<AsyncStatus["steps"]>[number] | undefined {
	const childRunId = step.runId;
	if (step.async !== true || step.parentWorkflowRunId !== workflowRunId || !childRunId || childRunId === workflowRunId
		|| childRunId !== path.basename(childRunId) || childRunId === "." || childRunId === "..") return undefined;
	const child = readStatus(path.join(path.dirname(asyncDir), childRunId));
	if (!child || child.runId !== childRunId || child.parentWorkflowRunId !== workflowRunId || !isTerminalAsyncState(child.state)) return undefined;
	if (step.workflowKey !== undefined && child.workflowKey !== step.workflowKey) return undefined;
	const state = child.state;
	const childStep = child.steps?.[0];
	const endedAt = child.endedAt ?? step.endedAt ?? now;
	const settled: NonNullable<AsyncStatus["steps"]>[number] = {
		...step,
		status: state,
		activityState: undefined,
		endedAt,
		durationMs: step.startedAt !== undefined ? Math.max(0, endedAt - step.startedAt) : step.durationMs,
		exitCode: childStep?.exitCode ?? (state === "complete" ? 0 : 1),
		error: state === "complete" ? undefined : childStep?.error ?? child.error ?? step.error,
		stopped: state === "stopped" ? true : step.stopped,
	};
	if (settled.error === undefined) delete settled.error;
	if (settled.stopped === undefined) delete settled.stopped;
	return settled;
}

function buildFailedRepair(status: AsyncStatus, asyncDir: string, now: number, reason?: string, ownerExited = false, adoptCompletionOwnerId?: string): { status: AsyncStatus; result: Record<string, unknown>; message: string } {
	const runId = status.runId || path.basename(asyncDir);
	const pid = typeof status.pid === "number" ? status.pid : "unknown";
	// A dead workflow host is the Pi process itself; its journal keeps the finished children for a relaunch.
	const exitedWorkflow = ownerExited && status.mode === "workflow" ? status.workflow : undefined;
	// Its owner process is dead, so nothing else can deliver its notice: an owning session that repairs it
	// adopts it, and a repair elsewhere leaves it to whichever session owns the run.
	const completionOwnerId = exitedWorkflow ? adoptCompletionOwnerId || OWNING_SESSION_COMPLETION_OWNER : status.completionOwnerId;
	const terminal = readProcessTerminal(asyncDir, { runId }) ?? status.processTerminal;
	const runnerExit = terminal?.state === "observed" || terminal?.state === "unknown"
		? terminal.instances?.find((instance) => instance.kind === "runner" && instance.processInstanceId === terminal.runnerProcessInstanceId)
		: undefined;
	const exitText = runnerExit?.kind === "runner"
		? `exited with code ${runnerExit.exitCode ?? "none"}${runnerExit.signal ? ` (signal ${runnerExit.signal})` : ""}`
		: "exited or disappeared";
	const baseMessage = reason ?? (exitedWorkflow
		? `The Pi process (PID ${pid}) that ran workflow ${runId} exited before the workflow finished. Marked run failed by stale-run reconciliation. Its finished children are kept.`
		: `Async runner process ${pid} ${exitText} before writing a result. Marked run failed by stale-run reconciliation.`);
	const diagnostics = readRunnerStartupDiagnostics(asyncDir);
	const message = diagnostics ? `${baseMessage}\n\nRunner stderr tail:\n${diagnostics}` : baseMessage;
	const steps = status.steps?.length ? status.steps : [{ agent: "subagent", status: "running" as const }];
	const repairedSteps = steps.map((step) => {
		if (step.status !== "running" && step.status !== "pending") return step;
		let settled: ReturnType<typeof settledWorkflowChildStatus>;
		let childReadError: string | undefined;
		try {
			settled = settledWorkflowChildStatus(asyncDir, runId, step, now);
		} catch (error) {
			// An unreadable child status must not block repairing the dead owner.
			childReadError = error instanceof Error ? error.message : String(error);
		}
		if (settled) return settled;
		return {
			...step,
			status: "failed" as const,
			activityState: undefined,
			endedAt: step.endedAt ?? now,
			durationMs: step.startedAt !== undefined && step.durationMs === undefined ? Math.max(0, now - step.startedAt) : step.durationMs,
			exitCode: step.exitCode ?? 1,
			error: step.error ?? (childReadError ? `${message} (child status unreadable: ${childReadError})` : message),
		};
	});
	const repairedStatus: AsyncStatus = {
		...status,
		state: "failed",
		...(status.lifecycleArtifactVersion === 3 && (!status.processTerminal || status.processTerminal.state === "pending") ? {
			processTerminal: { version: 1 as const, state: "unknown" as const, runId, runnerProcessInstanceId: "observer-unavailable", reason: "stale-repair" as const },
		} : {}),
		activityState: undefined,
		lastUpdate: now,
		endedAt: now,
		steps: repairedSteps,
		// Read from the pre-repair status: the repair time would make an old crash look new.
		...(exitedWorkflow ? { workflow: { ...exitedWorkflow, stopCause: WORKFLOW_STOP_CAUSE_OWNER_EXITED, ownerExitedAt: status.lastUpdate ?? status.startedAt } } : {}),
		...(completionOwnerId ? { completionOwnerId } : {}),
	};
	const resultAgent = repairedSteps[status.currentStep ?? 0]?.agent ?? repairedSteps[0]?.agent ?? "subagent";
	return {
		status: repairedStatus,
		message,
		result: {
			id: runId,
			agent: resultAgent,
			mode: status.mode,
			...(exitedWorkflow ? { workflow: { stopCause: WORKFLOW_STOP_CAUSE_OWNER_EXITED } } : {}),
			...(completionOwnerId ? { completionOwnerId } : {}),
			...(status.completionOwnerProcess ? { completionOwnerProcess: status.completionOwnerProcess } : {}),
			...(status.parentWorkflowRunId ? { parentWorkflowRunId: status.parentWorkflowRunId } : {}),
			...(status.workflowKey ? { workflowKey: status.workflowKey } : {}),
			success: false,
			state: "failed",
			summary: message,
			results: repairedSteps.map((step) => ({
				agent: step.agent,
				...(step.sessionName ? { sessionName: step.sessionName } : {}),
				output: step.status === "complete" || step.status === "completed" ? "" : message,
				error: step.status === "complete" || step.status === "completed" ? undefined : step.error ?? message,
				success: step.status === "complete" || step.status === "completed",
				model: step.model,
				requestedModel: step.requestedModel,
				contextOverflow: step.contextOverflow,
				sessionFile: step.sessionFile,
			})),
			exitCode: 1,
			timestamp: now,
			durationMs: Math.max(0, now - status.startedAt),
			asyncDir,
			sessionId: status.sessionId,
			sessionFile: status.sessionFile,
		},
	};
}

/** The repair a dead runner earns, decided here and written only if the record has not settled. */
function planFailedRepair(
	asyncDir: string,
	status: AsyncStatus,
	/** The record the decision was made from, or null when the launch never wrote one. */
	snapshot: AsyncStatus | null,
	resultPath: string,
	now: number,
	reason?: string,
	ownerExited = false,
	adoptCompletionOwnerId?: string,
): PendingRepair {
	const repair = buildFailedRepair(status, asyncDir, now, reason, ownerExited, adoptCompletionOwnerId);
	return {
		snapshot,
		// A dead runner is a corpse only while its record still claims to be running or queued. A
		// record that paused, or that ended on its own, is not this repair's to fail.
		needsRepair: (fresh) => isActiveAsyncState(fresh.state),
		...(repair.result.sessionId ? { resultPath } : {}),
		write: () => {
			if (repair.result.sessionId) writeAsyncResultFile(resultPath, repair.result);
			writeAtomicJson(path.join(asyncDir, "status.json"), repair.status);
			appendJsonlBestEffort(path.join(asyncDir, "events.jsonl"), {
				type: "subagent.run.repaired_stale",
				ts: now,
				runId: repair.status.runId,
				pid: status.pid,
				...(repair.result.sessionId ? { resultPath } : {}),
				message: repair.message,
			});
			return {
				status: repair.status,
				repaired: true,
				indexUpdate: repair.status,
				...(repair.result.sessionId ? { resultPath } : {}),
				message: repair.message,
			};
		},
	};
}

function terminal(state: AsyncStatus["state"]): boolean {
	return state === "complete" || state === "failed" || state === "partial" || state === "paused" || state === "stopped" || state === "rejected";
}

function* nestedRuns(children: NestedRunSummary[] | undefined): Generator<NestedRunSummary> {
	for (const child of children ?? []) {
		yield child;
		yield* nestedRuns(child.children);
		yield* nestedRuns(child.steps?.flatMap((step) => step.children ?? []));
	}
}

export function reconcileNestedAsyncDescendants(route: NestedRoute, options: ReconcileAsyncRunOptions = {}): void {
	const registry = projectNestedEvents(route);
	for (const run of nestedRuns(registry.children)) {
		if (run.state !== "running" && run.state !== "queued") continue;
		const asyncDir = resolveNestedAsyncDir(route.rootRunId, run);
		if (!asyncDir) continue;
		const result = reconcileAsyncRun(asyncDir, {
			...options,
			resultsDir: path.join(options.resultsDir ?? DIRS.results, "nested", route.rootRunId),
		});
		const status = result.status;
		if (!status) continue;
		if (!result.repaired && !terminal(status.state)) continue;
		const ts = options.now?.() ?? Date.now();
		writeNestedEvent(route, {
			type: terminal(status.state) ? "subagent.nested.completed" : "subagent.nested.updated",
			ts,
			parentRunId: run.parentRunId,
			parentStepIndex: run.parentStepIndex,
			child: nestedSummaryFromAsyncStatus(status, asyncDir, {
				id: run.id,
				parentRunId: run.parentRunId,
				parentStepIndex: run.parentStepIndex,
				depth: run.depth,
				path: run.path,
				mode: run.mode,
				ts,
			}),
		});
	}
}

/**
 * Existence probe only: whether *some* process holds `pid`. A run's liveness must not be decided by
 * this alone — `checkRunnerLiveness` adds the record's own identity (process start time against the
 * record's last write, and a pending proof) because a restarted host recycles pids.
 */
export function checkPidLiveness(pid: number, kill: KillFn = process.kill, probeZombie = false): PidLiveness {
	try {
		kill(pid, 0);
		if (probeZombie && process.platform === "linux") {
			try {
				const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
				const closeParen = stat.lastIndexOf(") ");
				if (closeParen >= 0 && stat[closeParen + 2] === "Z") return "dead";
			} catch {
				// Fall back to kill(pid, 0) when procfs is unavailable or unreadable.
			}
		}
		return "alive";
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error
			? (error as NodeJS.ErrnoException).code
			: undefined;
		if (code === "ESRCH") return "dead";
		if (code === "EPERM") return "unknown";
		return "unknown";
	}
}

export interface RecordedPid {
	pid: number;
	pidNamespaceScope?: string;
	bootId?: string;
}

export function isRecordedPid(value: unknown): value is RecordedPid {
	if (!value || typeof value !== "object") return false;
	const { pid, pidNamespaceScope, bootId } = value as Record<string, unknown>;
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
		&& (pidNamespaceScope === undefined || typeof pidNamespaceScope === "string")
		&& (bootId === undefined || typeof bootId === "string");
}

export interface RecordedPidObservation {
	observedScope: string | undefined;
	observedBootId: string | undefined;
	kill?: KillFn;
	/** Replaces the default `checkPidLiveness` probe. */
	probe?: (pid: number) => PidLiveness;
}

/**
 * Liveness of a pid saved in a status file. A pid saved under another boot is dead without a
 * probe, but only when both sides are in the same pid namespace or neither records one: a
 * macOS host reading a Linux container's runs must not compare their boot ids.
 */
export function checkRecordedPidLiveness(recorded: RecordedPid, observation: RecordedPidObservation = { observedScope: currentPidNamespaceScope(), observedBootId: currentBootId() }): PidLiveness {
	const { observedScope, observedBootId } = observation;
	if (recorded.pidNamespaceScope === observedScope && recorded.bootId && observedBootId && recorded.bootId !== observedBootId) return "dead";
	// An observer without a scope (macOS/Windows host sharing a container's temp root) cannot match a recorded one.
	const scopeMismatch = recorded.pidNamespaceScope !== undefined && recorded.pidNamespaceScope !== observedScope;
	// A local zombie is evidence about this pid only when its namespace is known to match.
	const scopeVerified = recorded.pidNamespaceScope !== undefined && recorded.pidNamespaceScope === observedScope;
	const liveness = observation.probe
		? observation.probe(recorded.pid)
		: checkPidLiveness(recorded.pid, observation.kill, scopeVerified);
	return liveness === "dead" && scopeMismatch ? "unknown" : liveness;
}

/**
 * Only the Pi process that spawned a runner sees it close and writes its process-terminal proof. When that
 * process is gone, a finished run whose runner is confirmed dead would report a `pending` proof forever.
 * Record it as unknown, never observed: nobody saw the exit. A workflow's pid is its host Pi, not a runner.
 * The verdict goes to its own file, never process-terminal.json, so a close the launching Pi observes after the
 * pending read above still wins.
 */
export function settleUnobservedRunnerExit(asyncDir: string, status: AsyncStatus, observation: RecordedPidObservation = { observedScope: currentPidNamespaceScope(), observedBootId: currentBootId() }): void {
	const runnerProcessInstanceId = status.processTerminal?.runnerProcessInstanceId;
	if (!terminal(status.state) || status.mode === "workflow" || status.processTerminal?.state !== "pending" || !runnerProcessInstanceId) return;
	if (typeof status.pid !== "number" || status.pidNamespaceScope !== observation.observedScope) return;
	if (readProcessTerminal(asyncDir, { runId: status.runId, runnerProcessInstanceId })?.state !== "pending") return;
	if (checkRecordedPidLiveness({ pid: status.pid, pidNamespaceScope: status.pidNamespaceScope, bootId: status.bootId }, observation) !== "dead") return;
	try {
		const proof: ProcessTerminal = {
			version: 1,
			state: "unknown",
			runId: status.runId,
			runnerProcessInstanceId,
			reason: "observer-unavailable",
			diagnostic: `Runner PID ${status.pid} is gone and no Pi recorded its exit.`,
		};
		writeAtomicJson(unobservedRunnerExitPath(asyncDir), proof);
	} catch {
		// The proof stays pending; the next status read tries again.
	}
}

/**
 * Reconcile one run directory, reading its record here.
 *
 * The sweep does not use this entry: it reads records asynchronously and hands the result to
 * `reconcileAsyncRunFromStatus`, so a blocking read never runs on the sweep's path.
 */
export function reconcileAsyncRun(asyncDir: string, options: ReconcileAsyncRunOptions = {}, observeStatus?: RawDrainStatusObserver): ReconcileAsyncRunResult {
	const status = readStatus(asyncDir);
	observeStatus?.(status);
	const decision = reconcileFromStatus(asyncDir, status, options, () => readStatus(asyncDir));
	// A repair re-reads the record before it writes: a runner that settled while the decision was
	// being made published what this repair cannot carry, so that record wins.
	const result = isPendingRepair(decision) ? finishPendingRepair(decision, readStatus(asyncDir)) : decision;
	if (result.indexUpdate) {
		updateActiveRunIndex(asyncDir, result.indexUpdate.state, result.indexUpdate.toolCallId);
		delete result.indexUpdate;
	}
	return result;
}

/**
 * Reconcile one run directory from a record the caller already read.
 *
 * `status` is that read, and it is the snapshot the decision is made from -- not the truth at write
 * time. The sweep reads records asynchronously because a blocking read per record made the startup
 * sweep a blocking walk (294 ms at 194 records), so a repair's before-write re-read is awaited here
 * rather than repeated synchronously: a record that settled between the sweep's read and its repair
 * keeps what the settlement published instead of being overwritten by a repair that cannot carry it.
 */
export async function reconcileAsyncRunFromStatus(asyncDir: string, status: AsyncStatus | null, options: ReconcileAsyncRunOptions = {}): Promise<ReconcileAsyncRunResult> {
	const decision = reconcileFromStatus(asyncDir, status, options, () => status, true);
	const result = isPendingRepair(decision) ? finishPendingRepair(decision, await readStatusAsync(asyncDir)) : decision;
	if (result.indexUpdate) {
		await updateActiveRunIndexAsync(asyncDir, result.indexUpdate.state, result.indexUpdate.toolCallId, { status: result.indexUpdate });
		delete result.indexUpdate;
	}
	return result;
}

/**
 * The reconciliation decision for one record.
 *
 * A repair comes back as a `PendingRepair` when `deferWrites` is set, so the caller can re-read the
 * record on its own path -- awaited in the sweep, synchronous for a caller that may block -- before
 * anything is written over it.
 */
function reconcileFromStatus(
	asyncDir: string,
	status: AsyncStatus | null,
	options: ReconcileAsyncRunOptions,
	rereadStatus: () => AsyncStatus | null,
	deferWrites = false,
): ReconcileDecision {
	const now = options.now?.() ?? Date.now();
	const startedStatus = !status && options.startedRun ? buildStartedStatus(asyncDir, options.startedRun, now) : undefined;
	const effectiveStatus = status ?? startedStatus;
	if (!effectiveStatus) return { status: null, repaired: false };
	assertWorkflowGraphHostSteps(effectiveStatus.workflowGraph, path.join(asyncDir, "status.json"), effectiveStatus.runId);
	const statusPath = path.join(asyncDir, "status.json");
	for (const [index, step] of (effectiveStatus.steps ?? []).entries()) {
		const stepRecord = step as Record<string, unknown>;
		if (stepRecord.model !== undefined && typeof stepRecord.model !== "string") throw new Error(`Invalid async status file '${statusPath}': steps[${index}].model must be a string.`);
		if (stepRecord.thinking !== undefined && typeof stepRecord.thinking !== "string") throw new Error(`Invalid async status file '${statusPath}': steps[${index}].thinking must be a string.`);
	}
	const runId = effectiveStatus.runId || path.basename(asyncDir);
	const resultsDir = options.resultsDir ?? DIRS.results;
	const resultPath = resultFilePath(resultsDir, runId);
	const existingResultPath = effectiveStatus.sessionId
		? resultPayloadPathForSessionRun(resultsDir, effectiveStatus.sessionId, runId) ?? (regularFileExists(resultPath) ? resultPath : undefined)
		: regularFileExists(resultPath) ? resultPath : undefined;
	const staleAfterMs = options.staleAlivePidMs ?? 24 * 60 * 60 * 1000;
	const lastUpdate = effectiveStatus.lastUpdate ?? effectiveStatus.startedAt;
	const observedScope = options.pidNamespaceScope ? options.pidNamespaceScope() : currentPidNamespaceScope();
	const observation: RecordedPidObservation = { kill: options.kill, observedScope, observedBootId: options.bootId ? options.bootId() : currentBootId() };
	const runnerLiveness = (pid: number): PidLiveness => checkRecordedPidLiveness({ pid, pidNamespaceScope: effectiveStatus.pidNamespaceScope, bootId: effectiveStatus.bootId }, observation);
	if (status) settleUnobservedRunnerExit(asyncDir, status, observation);
	if (existingResultPath) {
		// A live runner writes its result before its final status; repairing in that window would replace
		// its pending exit proof with a placeholder. Only a confirmed-alive pid defers: a result is better
		// evidence than an unprobeable pid, and a pid from another pid namespace can be alive here as an unrelated
		// process. A workflow's pid is its host Pi process, which outlives the workflow.
		const runnerStillFinishing = effectiveStatus.state === "running" && effectiveStatus.mode !== "workflow" && typeof effectiveStatus.pid === "number"
			&& effectiveStatus.pidNamespaceScope === observedScope
			&& now - lastUpdate <= staleAfterMs && runnerLiveness(effectiveStatus.pid) === "alive";
		const terminalStatus = (effectiveStatus.state === "running" || effectiveStatus.state === "queued") && !runnerStillFinishing
			? terminalStatusFromResult(effectiveStatus, existingResultPath, now)
			: undefined;
		if (terminalStatus) {
			return decideRepair({
				snapshot: status,
				resultPath: existingResultPath,
				// A result file repairs a record that has not reached an outcome of its own. One that
				// already ended (partial-with-evidence, failed, complete) settled it, and a paused
				// record is waiting rather than ended, so its proofs are still this repair's to seal.
				needsRepair: (fresh) => !isTerminalAsyncState(fresh.state),
				write: (currentStatus) => {
					// Facts the record gained while this repair was deciding are kept: the repair's own
					// fields cannot say what a root error or a process-terminal proof does.
					const currentRootError = failureDiagnostic(currentStatus?.error);
					const currentTerminal = currentStatus?.processTerminal?.state === "observed" || currentStatus?.processTerminal?.state === "unknown"
						? currentStatus.processTerminal
						: undefined;
					const steps = terminalStatus.steps?.map((step, index) => {
						const currentStepTerminal = currentStatus?.steps?.[index]?.processTerminal;
						return currentStepTerminal?.state === "observed" || currentStepTerminal?.state === "unknown"
							? { ...step, processTerminal: currentStepTerminal }
							: step;
					});
					const statusToWrite: AsyncStatus = {
						...terminalStatus,
						...(currentRootError ? { error: currentRootError } : {}),
						...(currentTerminal ? { processTerminal: currentTerminal } : {}),
						...(steps ? { steps } : {}),
					};
					writeAtomicJson(statusPath, statusToWrite);
					return { status: statusToWrite, repaired: true, indexUpdate: statusToWrite, resultPath: existingResultPath, message: "Existing async result file was used to repair stale running status." };
				},
			}, deferWrites, rereadStatus);
		}
		if (effectiveStatus.displayDismissedAt === undefined) return { status: effectiveStatus, repaired: false, resultPath: existingResultPath };
	}
	if (effectiveStatus.displayDismissedAt !== undefined) {
		return { status: null, repaired: false, resultPath };
	}

	if (effectiveStatus.state !== "running" || typeof effectiveStatus.pid !== "number") {
		return { status: status ?? null, repaired: false, resultPath };
	}

	if (!status) {
		const startedAt = options.startedRun?.startedAt ?? effectiveStatus.startedAt;
		if (now - startedAt < (options.missingStatusGraceMs ?? 1000)) {
			return { status: null, repaired: false, resultPath };
		}
	}

	// The runner's own lease outranks every pid answer. A held lease is a live holder, and a pid
	// recorded in another PID namespace reads dead here while its runner is alive.
	const lease = (options.runnerLease ?? observeRunnerLease)(asyncDir);
	if (lease === "held") return { status: status ?? null, repaired: false, resultPath };
	// An observer without a scope (macOS/Windows host sharing a container's temp root) cannot match a recorded one.
	const pidScopeMismatch = effectiveStatus.pidNamespaceScope !== undefined && effectiveStatus.pidNamespaceScope !== observedScope;
	const liveness = checkRunnerLiveness(effectiveStatus, observation);
	// Both scopes are known and differ, so the recorded PID names a process this observation is not
	// in: it cannot be probed here, and a restart leaves exactly this record behind (a fresh jail
	// gets a new PID namespace). Silence in that namespace proves nothing about the runner — a live
	// runner that has stopped writing is indistinguishable from a dead one — so only a free lease,
	// which no process holds, is allowed to condemn the run.
	if (pidScopeMismatch && observedScope !== undefined) {
		if (lease !== "free") return { status: status ?? null, repaired: false, resultPath };
		const lastProof = lastRunnerProofAt(effectiveStatus) ?? now;
		const staleAfterMs = options.staleMismatchedPidMs ?? RUNNER_SILENCE_MS;
		if (now - lastProof <= staleAfterMs) return { status: status ?? null, repaired: false, resultPath };
		const message = `Async runner PID ${effectiveStatus.pid} recorded PID namespace ${effectiveStatus.pidNamespaceScope} but this process observes ${observedScope}; its runner lease is free, so no process holds it, and the status has not updated for ${now - lastProof}ms; stale-run reconciliation marked the run failed because its runner is gone.`;
		return decideRepair(planFailedRepair(asyncDir, effectiveStatus, status, resultPath, now, message), deferWrites, rereadStatus);
	}
	// A pid that answers but started after this record's last write is not the runner that wrote it:
	// a restarted host recycled the pid, and the proof is still pending because that runner never
	// recorded its exit. Decide from that identity rather than from the pid answering at all.
	if (liveness === "recycled") {
		const proofAt = lastRunnerProofAt(effectiveStatus) ?? effectiveStatus.startedAt;
		const startedAt = processStartTimeMs(effectiveStatus.pid);
		const instance = effectiveStatus.processTerminal?.runnerProcessInstanceId ?? "unknown";
		const message = `Async runner PID ${effectiveStatus.pid} now names a process that started at ${new Date(startedAt ?? now).toISOString()}, after this run's last recorded activity at ${new Date(proofAt).toISOString()}, so runner instance ${instance} is not observable; stale-run reconciliation marked the run failed because the pid was recycled.`;
		return decideRepair(planFailedRepair(asyncDir, effectiveStatus, status, resultPath, now, message), deferWrites, rereadStatus);
	}
	if (liveness !== "dead") {
		if (now - lastUpdate <= staleAfterMs) return { status: status ?? null, repaired: false, resultPath };
		const probe = liveness === "alive" ? "is still live" : "cannot be probed from this process";
		const message = `Async runner PID ${effectiveStatus.pid} ${probe}; status has not updated for ${now - lastUpdate}ms, so stale-run reconciliation marked the run failed because PID ownership is unverified.`;
		return decideRepair(planFailedRepair(asyncDir, effectiveStatus, status, resultPath, now, message), deferWrites, rereadStatus);
	}

	return decideRepair(planFailedRepair(asyncDir, effectiveStatus, status, resultPath, now, undefined, true, options.adoptCompletionOwnerId), deferWrites, rereadStatus);
}

/**
 * Take a decided repair, writing it now or handing it back for the caller's own re-read.
 *
 * The synchronous path reads the record here, so a caller that may block (a status read, a control
 * action) gets the same settlement guard the sweep gets from its awaited read.
 */
function decideRepair(pending: PendingRepair, deferWrites: boolean, rereadStatus: () => AsyncStatus | null): ReconcileDecision {
	return deferWrites ? pending : finishPendingRepair(pending, rereadStatus());
}

/**
 * Entries between event-loop yields: one status read and, for a corpse, one repair each.
 *
 * Every lane in a jail shares the run directory, so a sweep is as long as the jail's history is
 * deep. Awaiting each read already hands the loop back; the batch bound is what keeps a read that
 * is answered without I/O (the mtime cache, or a future in-memory index) from turning the whole
 * walk into one callback.
 */
export const ORPHAN_SWEEP_BATCH = 8;

/**
 * Reconcile every record under `asyncDirRoot` that still says queued or running, whatever session it
 * names. Reconciliation otherwise runs only when something asks about a run (capacity, a wait, a
 * status read) and then only for the asking session's indexed runs, so a record left by an earlier
 * session in this jail can keep saying running forever. The repair is idempotent: a repaired record
 * is terminal and is returned untouched by later sweeps or reads.
 *
 * Asynchronous on purpose. The sweep runs on the interactive thread at session reset and at turn
 * end, over a directory every lane in the jail writes to, and a blocking walk of it held the loop
 * for 294 ms at 194 non-terminal records. The directory listing and every status read are awaited,
 * and the sweep yields every `ORPHAN_SWEEP_BATCH` entries, so the loop keeps running while the walk
 * proceeds. A caller must await the whole sweep before it reports a count.
 */
export async function reconcileOrphanedAsyncRuns(
	asyncDirRoot: string,
	options: ReconcileAsyncRunOptions = {},
): Promise<{ scanned: number; repaired: number }> {
	const totals = { scanned: 0, repaired: 0 };
	const entries = await orphanSweepEntries(asyncDirRoot);
	for (const [index, entry] of entries.entries()) {
		if (index > 0 && index % ORPHAN_SWEEP_BATCH === 0) await yieldToEventLoop();
		const outcome = await reconcileOrphanedAsyncRun(asyncDirRoot, entry, options);
		if (outcome !== "skipped") totals.scanned += 1;
		if (outcome === "repaired") totals.repaired += 1;
	}
	return totals;
}

/**
 * The run directories a sweep visits, in directory order. The listing is one awaited
 * `readdir`; the cost is in the per-record status read and reconciliation below, which is
 * why the sweep is also exposed as entries plus one-entry work: the deferred startup sweep
 * spends a bounded number of them per tick instead of holding the event loop for the whole
 * directory (measured at 621 ms with ten lanes' runs in one jail).
 */
export async function orphanSweepEntries(asyncDirRoot: string): Promise<string[]> {
	let entries: string[];
	try {
		entries = await fs.promises.readdir(asyncDirRoot);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw new Error(`Failed to list async runs in '${asyncDirRoot}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
	return entries.filter((entry) => entry !== ACTIVE_RUN_INDEX_DIR && entry !== TERMINAL_RUN_INDEX_DIR);
}

/**
 * Reconcile one directory from `orphanSweepEntries`. "skipped" is a record that is
 * not active, unreadable, or not this sweep's to repair: a record that cannot be
 * read or validated belongs to the isolation path a scoped listing already runs
 * (`isolateCorruptActiveRun`), and staying quiet keeps the sweep from becoming a
 * second, competing diagnosis for the same file.
 *
 * The record is read here, awaited, and handed to the repair: this is the one read per
 * entry the sweep is made of, so it must not be a blocking one.
 */
export async function reconcileOrphanedAsyncRun(
	asyncDirRoot: string,
	entry: string,
	options: ReconcileAsyncRunOptions = {},
): Promise<"skipped" | "scanned" | "repaired"> {
	const asyncDir = path.join(asyncDirRoot, entry);
	let status: AsyncStatus | null;
	try {
		status = await readStatusAsync(asyncDir);
	} catch {
		return "skipped";
	}
	if (!status || (status.state !== "running" && status.state !== "queued")) return "skipped";
	try {
		const result = await reconcileAsyncRunFromStatus(asyncDir, status, options);
		return result.repaired ? "repaired" : "scanned";
	} catch {
		return "skipped";
	}
}
