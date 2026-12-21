import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import { DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS, waitForFileSystemRetry } from "../../shared/file-system-retry.ts";
import { TEMP_ROOT_DIR, type ActiveAsyncCapacityQueuedEntrySnapshot, type ActiveAsyncCapacitySlotFact, type ActiveAsyncCapacitySlotUsage, type ActiveAsyncCapacitySnapshot, type AsyncStatus } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { updateActiveRunIndex } from "./active-run-index.ts";
import { currentBootId } from "./boot-id.ts";
import { queueEdgeRetirements } from "./queue-edge.ts";
import { compareQueueEntries, effectiveRanks, isValidRank, type QueueEntryRank } from "./queue-rank.ts";
import { checkPidLiveness, checkRecordedPidLiveness, type PidLiveness } from "./stale-run-reconciler.ts";
import { currentPidNamespaceScope } from "./pid-namespace.ts";
import { observeRunnerLease, type RunnerLeaseState } from "./runner-lease.ts";
import { readProcessTerminal, recordUnlaunchedProcessTerminal } from "./process-terminal.ts";
import { readWorkflowChildEvidence, readWorkflowChildProcessEvidence } from "./workflow-terminal-proof.ts";
import { isTerminalAsyncState as terminalState } from "./active-run-index.ts";

export const ACTIVE_ASYNC_CAPACITY_DIR = path.join(TEMP_ROOT_DIR, "session-active-async-capacity");
/**
 * How long a reservation may stand before the run's own record has to show it alive. The pump
 * acquires a slot before the runner writes its status row, so that window charges capacity; without
 * it two concurrent launches would both see the last slot free. Past it, a slot whose row is missing
 * or still says `queued` is not a live run.
 */
export const ADMISSION_RESERVATION_GRACE_MS = 60 * 1000;
export const DEFAULT_ABANDONED_SLOT_RELEASE_AFTER_MS = 20 * 60 * 1000;
export const MIN_ABANDONED_SLOT_RELEASE_AFTER_MS = 5 * 60 * 1000;
export const MAX_ABANDONED_SLOT_RELEASE_AFTER_MS = 24 * 60 * 60 * 1000;

export interface ActiveAsyncCapacityOwner {
	version: 1;
	reservationToken: string;
	ownerSessionId: string;
	ownerSessionKey: string;
	slot: number;
	runId: string;
	sourceRunId?: string;
	generation: number;
	kind: "runner" | "workflow";
	asyncDir: string;
	reservedAt: number;
	runnerProcessInstanceId?: string;
	runnerStartedAt?: number;
}

export interface ActiveAsyncCapacityHandle {
	readonly kind: "slot";
	readonly owner: ActiveAsyncCapacityOwner;
	markStarted(runnerProcessInstanceId: string): void;
	markWorkflowStarted(): void;
	rollback(): boolean;
	rollbackBeforeRunnerProceed(runnerProcessInstanceId: string): boolean;
	reconcile(liveWorkflowRunIds?: ReadonlySet<string>): ActiveAsyncCapacitySnapshot;
}

/**
 * One admitted run waiting for a slot. The entry is durable under the session's capacity
 * directory so the row survives a session restore. Selection orders by `rank`, then FIFO
 * (`enqueuedAt`, `seq`); the file name stays `enqueuedAt-seq` because encoding the rank there
 * would rename the entry on every re-rank and break its identity.
 */
export interface ActiveAsyncCapacityQueueEntry {
	version: 1;
	runId: string;
	asyncDir: string;
	sessionId: string;
	enqueuedAt: number;
	seq: number;
	/** The caller's sparse ordering rank; absent means nobody ranked it. */
	rank?: string;
	/** Run ids this entry waits on before it may launch. */
	blockedBy?: string[];
	/**
	 * What the pump re-admits this entry as. A queued workflow must come back a workflow, not the
	 * runner default the pump used to hardcode.
	 */
	kind: "runner" | "workflow";
}

/**
 * The deferred half of an admission: the run exists and has a status row, but no runner has
 * spawned. `queuePosition` is 1-based within the session's queue at admission time.
 */
export interface QueuedActiveAsyncCapacityHandle {
	readonly kind: "queue";
	readonly queueEntry: ActiveAsyncCapacityQueueEntry;
	readonly queuePosition: number;
	readonly queueLength: number;
	/** A queued run has no slot to bind; only the pump may re-admit it before it starts. */
	markStarted(runnerProcessInstanceId: string): never;
	markWorkflowStarted(): never;
	rollback(): boolean;
	rollbackBeforeRunnerProceed(runnerProcessInstanceId: string): boolean;
	reconcile(liveWorkflowRunIds?: ReadonlySet<string>): ActiveAsyncCapacitySnapshot;
}

export type ActiveAsyncCapacityAdmission = ActiveAsyncCapacityHandle | QueuedActiveAsyncCapacityHandle;

export function isQueuedActiveAsyncCapacity(handle: ActiveAsyncCapacityAdmission | undefined): handle is QueuedActiveAsyncCapacityHandle {
	return handle?.kind === "queue";
}

/**
 * What the board can say about a run a queued entry waits on. Read from that run's own status
 * row, never from the pile item: the pile is only the re-rank source.
 */
export type QueueBlockerState = "terminal" | "active" | "missing";

/**
 * Where a blocker's own run state comes from. The queue registers this once, mirroring
 * `ActiveAsyncCapacityQueueRankSource`: a pump fired from a release inside this layer has no caller
 * options object to thread a resolver through, so the policy has to come from one registered place.
 * The per-call `blockerState` option stays, as the test seam and as the override.
 */
export interface ActiveAsyncCapacityQueueBlockerStateSource {
	blockerState(runId: string): QueueBlockerState;
}

let queueBlockerStateSource: ActiveAsyncCapacityQueueBlockerStateSource | undefined;

/**
 * Register the resolver a pump, a snapshot and an enqueue ask about a queued entry's after-edge.
 * Undefined unregisters it, which leaves a blocker nobody can prove terminal treated as alive.
 */
export function setActiveAsyncCapacityQueueBlockerState(
	source: ActiveAsyncCapacityQueueBlockerStateSource | undefined,
): void {
	queueBlockerStateSource = source;
}

/**
 * The resolver one call asks: the caller's override when it passed one, else the registered source.
 * Every ask goes through here so an edge is judged the same way by the pump, the snapshot and the
 * enqueue, and so registering the durable resolver changes all three at once.
 */
function blockerStateResolver(options: CapacityOptions): ((runId: string) => QueueBlockerState) | undefined {
	const registered = queueBlockerStateSource;
	return options.blockerState ?? (registered ? (runId: string) => registered.blockerState(runId) : undefined);
}

interface CapacityOptions {
	rootDir?: string;
	now?: () => number;
	token?: () => string;
	abandonedSlotReleaseAfterMs?: number | false;
	pidLiveness?: (pid: number) => PidLiveness;
	pidNamespaceScope?: () => string | undefined;
	bootId?: () => string | undefined;
	/** The runner's own lease; the default reads the FIFO in the run's async directory. */
	runnerLease?: (asyncDir: string) => RunnerLeaseState;
	afterSlotRename?: (releasedDir: string) => void;
	writeOwner?: (filePath: string, owner: ActiveAsyncCapacityOwner) => void;
	/**
	 * Resolve a blocker's own run state, overriding the registered source
	 * (`setActiveAsyncCapacityQueueBlockerState`). Without either, an entry whose blocker is not
	 * itself queued keeps waiting: a blocker that cannot be proved terminal is treated as active.
	 */
	blockerState?: (runId: string) => QueueBlockerState;
}

interface AbandonedRunnerEvidence {
	releasedBy: "abandoned-timeout";
	processProof: "unknown";
	runnerPid: "gone";
	/** How the runner was proven gone: its own lease read `free`, or its pid read dead here. */
	runnerGoneBy: "lease-free" | "pid-dead";
	processStartAgeMs: number;
	abandonedSlotReleaseAfterMs: number;
}

/** A workflow's own status PID is the parent Pi host, so workflow evidence names its dead child runners instead. */
interface AbandonedWorkflowEvidence {
	releasedBy: "abandoned-timeout";
	processProof: "unknown";
	controller: "unregistered";
	workflowEndedAgeMs: number;
	abandonedChildren: Array<{ runId: string; state: AsyncStatus["state"]; processStartAgeMs: number }>;
	abandonedSlotReleaseAfterMs: number;
}

export type ActiveAsyncCapacityReleaseEvidence = AbandonedRunnerEvidence | AbandonedWorkflowEvidence;

export type ActiveAsyncCapacityReleaseVerdict =
	| { state: "releasable"; reason: string; evidence?: ActiveAsyncCapacityReleaseEvidence }
	| { state: "retained"; reason: string }
	| { state: "not-owned"; reason: string };

export interface ActiveAsyncCapacityInspection {
	owner?: ActiveAsyncCapacityOwner;
	relation: "current" | "source" | "none";
	slotDir?: string;
	release: ActiveAsyncCapacityReleaseVerdict;
}

export class ActiveAsyncCapacityError extends Error {
	readonly snapshot: ActiveAsyncCapacitySnapshot;

	constructor(snapshot: ActiveAsyncCapacitySnapshot) {
		super(`Active async run capacity exhausted: ${snapshot.used}/${snapshot.limit} used.`);
		this.name = "ActiveAsyncCapacityError";
		this.snapshot = snapshot;
	}
}

export function resolveMaxActiveAsyncRunsPerSession(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
	return value === 0 ? undefined : value;
}

export function resolveAbandonedSlotReleaseAfterMs(value: unknown): number | false {
	if (value === false) return false;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return DEFAULT_ABANDONED_SLOT_RELEASE_AFTER_MS;
	return value;
}

export function activeAsyncCapacitySessionKey(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex");
}

function sessionDir(sessionId: string, rootDir: string): string {
	return path.join(rootDir, activeAsyncCapacitySessionKey(sessionId));
}

function slotDir(poolDir: string, slot: number): string {
	return path.join(poolDir, `slot-${slot}`);
}

function parseOwner(value: unknown): ActiveAsyncCapacityOwner | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const owner = value as Partial<ActiveAsyncCapacityOwner>;
	if (owner.version !== 1
		|| typeof owner.reservationToken !== "string" || !owner.reservationToken
		|| typeof owner.ownerSessionId !== "string" || !owner.ownerSessionId
		|| typeof owner.ownerSessionKey !== "string" || !owner.ownerSessionKey
		|| typeof owner.slot !== "number" || !Number.isInteger(owner.slot) || owner.slot < 0
		|| typeof owner.runId !== "string" || !owner.runId
		|| typeof owner.generation !== "number" || !Number.isInteger(owner.generation) || owner.generation < 0
		|| (owner.kind !== "runner" && owner.kind !== "workflow")
		|| typeof owner.asyncDir !== "string" || !owner.asyncDir
		|| typeof owner.reservedAt !== "number" || !Number.isFinite(owner.reservedAt)) return undefined;
	if (owner.sourceRunId !== undefined && typeof owner.sourceRunId !== "string") return undefined;
	if (owner.runnerProcessInstanceId !== undefined && (typeof owner.runnerProcessInstanceId !== "string" || !owner.runnerProcessInstanceId)) return undefined;
	if (owner.runnerStartedAt !== undefined && (typeof owner.runnerStartedAt !== "number" || !Number.isFinite(owner.runnerStartedAt))) return undefined;
	return owner as ActiveAsyncCapacityOwner;
}

function readOwner(dir: string): ActiveAsyncCapacityOwner | undefined {
	try {
		return parseOwner(JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf-8")));
	} catch {
		return undefined;
	}
}

function occupiedSlots(poolDir: string): string[] {
	try {
		return fs.readdirSync(poolDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && /^slot-\d+$/.test(entry.name))
			.map((entry) => path.join(poolDir, entry.name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/**
 * What one occupied slot directory proves about the run behind it. A slot charges capacity only
 * when a live run, or an admission still in flight, is behind it; the reason is what the board
 * prints when it does not.
 */
interface OccupiedSlotReading {
	charges: boolean;
	reason: string;
	/**
	 * Why a slot that charges nothing is reported: a terminal run the release policy still keeps,
	 * or a slot whose run's own record cannot prove liveness at all. The two are not the same fact.
	 */
	kept?: "terminal" | "unprovable";
	/** Set when the directory can be removed now; its reason becomes the release fact. */
	release?: { state: "releasable"; reason: string; evidence?: ActiveAsyncCapacityReleaseEvidence };
}

function readOccupiedSlot(
	owner: ActiveAsyncCapacityOwner,
	liveWorkflowRunIds: ReadonlySet<string>,
	options: CapacityOptions,
): OccupiedSlotReading {
	// A held lease is a live holder and outranks every other answer, including a status row that
	// has not caught up with the runner yet.
	if ((options.runnerLease ?? observeRunnerLease)(owner.asyncDir) === "held") {
		return { charges: true, reason: "the runner's lease is held by a live process" };
	}
	if (owner.kind === "workflow" && liveWorkflowRunIds.has(owner.runId)) {
		return { charges: true, reason: "the workflow controller is still live" };
	}
	const now = options.now?.() ?? Date.now();
	const reservationAgeMs = Math.max(0, now - owner.reservedAt);
	const inFlight = reservationAgeMs <= ADMISSION_RESERVATION_GRACE_MS;
	const status = readStatus(owner.asyncDir);
	if (!status) {
		if (inFlight) return { charges: true, reason: "the admission is in flight and has not written its status row yet" };
		// A missing row is never silently free and never merely stale: no live run can be proved
		// behind it, so it charges nothing, and the directory stays as evidence under its own name.
		return {
			charges: false,
			kept: "unprovable",
			reason: `status.json is missing or unreadable and the reservation is ${reservationAgeMs}ms old, so no live run can be proved behind this slot`,
		};
	}
	if (status.runId !== owner.runId || status.sessionId !== owner.ownerSessionId) {
		// Fail closed: a row naming another run proves nothing about this one either way.
		return { charges: true, reason: `the slot's status row names ${status.runId}/${status.sessionId ?? "no session"}, not ${owner.runId}/${owner.ownerSessionId}` };
	}
	if (status.state === "queued") {
		// The owner's ruling: a queued run holds no slot. Only the instant between the pump's
		// admission and the runner's own row charges capacity, and only before it has started.
		if (inFlight && !owner.runnerStartedAt && !owner.runnerProcessInstanceId) {
			return { charges: true, reason: "an admission in flight holds this slot and the run has not started yet" };
		}
		return {
			charges: false,
			reason: `the run is queued (queuedFor ${status.queuedFor ?? "unknown"}) and a queued run holds no slot`,
			release: { state: "releasable", reason: `the run is queued (queuedFor ${status.queuedFor ?? "unknown"}) ${reservationAgeMs}ms after its reservation and a queued run holds no slot` },
		};
	}
	if (!terminalState(status.state)) return { charges: true, reason: `the run is still ${status.state}` };
	// A terminal run charges nothing whether or not its directory was cleaned up; removal stays
	// under the conservative release policy, which needs proof that the runner is gone.
	const verdict = ownerReleaseVerdict(owner, liveWorkflowRunIds, options);
	if (verdict.state === "releasable") return { charges: false, reason: verdict.reason, release: verdict };
	return { charges: false, kept: "terminal", reason: `the run is ${status.state}, so it charges no capacity; its slot is kept because ${verdict.reason}` };
}

function matchingOwner(dir: string, expected: ActiveAsyncCapacityOwner): ActiveAsyncCapacityOwner | undefined {
	const owner = readOwner(dir);
	return owner?.reservationToken === expected.reservationToken
		&& owner.runId === expected.runId
		&& owner.generation === expected.generation
		? owner
		: undefined;
}

/**
 * Runs `operation` holding the slot's claim file. `retryDelaysMs` lets the slot's own launch wait out
 * another process's reconcile, which holds the claim only briefly; without it a held claim returns at once.
 */
function withSlotClaim<T>(dir: string, operation: () => T, retryDelaysMs: readonly number[] = []): { acquired: true; value: T } | { acquired: false } {
	const claimPath = path.join(dir, "capacity.claim");
	const claimToken = randomUUID();
	for (let attempt = 0; ; attempt++) {
		let claim: number | undefined;
		try {
			claim = fs.openSync(claimPath, "wx", 0o600);
			fs.writeFileSync(claim, claimToken, "utf-8");
			fs.closeSync(claim);
			claim = undefined;
			break;
		} catch (error) {
			if (claim !== undefined) fs.closeSync(claim);
			const code = (error as NodeJS.ErrnoException).code;
			const delayMs = code === "EEXIST" ? retryDelaysMs[attempt] : undefined;
			if (delayMs === undefined) {
				if (code === "EEXIST" || code === "ENOENT") return { acquired: false };
				throw error;
			}
			waitForFileSystemRetry(delayMs);
		}
	}
	try {
		return { acquired: true, value: operation() };
	} finally {
		try {
			if (fs.readFileSync(claimPath, "utf-8") === claimToken) fs.rmSync(claimPath, { force: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

function removeOwnedSlot(
	dir: string,
	expected: ActiveAsyncCapacityOwner,
	options: CapacityOptions,
	release: { reason: string; evidence?: ActiveAsyncCapacityReleaseEvidence },
	requireUnstarted = false,
): boolean {
	if (requireUnstarted && (expected.runnerProcessInstanceId || expected.runnerStartedAt)) return false;
	// Only the slot's own launch can remove an unstarted slot (reconcile keeps it), so it waits out a reconcile's claim.
	const claimed = withSlotClaim(dir, () => {
		const current = matchingOwner(dir, expected);
		if (!current || (requireUnstarted && (current.runnerProcessInstanceId || current.runnerStartedAt))) return false;
		const releasedDir = path.join(path.dirname(dir), `.${path.basename(dir)}.released-${randomUUID()}`);
		fs.renameSync(dir, releasedDir);
		options.afterSlotRename?.(releasedDir);
		appendCapacityReleaseEvent(expected.asyncDir, expected, release.reason, release.evidence, options.now?.() ?? Date.now());
		fs.rmSync(releasedDir, { recursive: true, force: true });
		return true;
	}, requireUnstarted ? DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS : []);
	return claimed.acquired && claimed.value;
}

/**
 * Removing a slot is a release, and a release is an event: it writes the reason it happened, then
 * schedules queue selection. Both halves matter — a directory that vanishes silently is how four
 * dead slots charged a four-slot cap, and a release that waits for the next process-terminal event
 * leaves a queued run waiting on capacity that is already free.
 */
function releaseOwnedSlot(
	dir: string,
	expected: ActiveAsyncCapacityOwner,
	options: CapacityOptions,
	limit: number | undefined,
	release: { reason: string; evidence?: ActiveAsyncCapacityReleaseEvidence },
	requireUnstarted = false,
): boolean {
	if (!removeOwnedSlot(dir, expected, options, release, requireUnstarted)) return false;
	scheduleActiveAsyncCapacityQueueSelection(expected.ownerSessionId, limit, options);
	return true;
}

function appendCapacityReleaseEvent(
	asyncDir: string,
	owner: ActiveAsyncCapacityOwner,
	reason: string,
	evidence: ActiveAsyncCapacityReleaseEvidence | undefined,
	now: number,
): void {
	try {
		const eventsPath = path.join(asyncDir, "events.jsonl");
		fs.mkdirSync(path.dirname(eventsPath), { recursive: true });
		fs.appendFileSync(eventsPath, `${JSON.stringify({
			type: "subagent.capacity.released",
			ts: now,
			runId: owner.runId,
			sessionId: owner.ownerSessionId,
			slot: owner.slot,
			reason,
			...(evidence ?? {}),
		})}\n`, "utf-8");
	} catch {
		// Capacity release must not fail because its diagnostic event cannot be written.
	}
}

function runnerReleaseVerdict(owner: ActiveAsyncCapacityOwner, status: AsyncStatus | null, options: CapacityOptions): ActiveAsyncCapacityReleaseVerdict {
	// The runner's own lease outranks every pid answer. A held lease is a live holder, and a pid
	// recorded in another PID namespace reads dead here while its runner is alive, which is how
	// three live runs were reaped as orphans.
	const lease = (options.runnerLease ?? observeRunnerLease)(owner.asyncDir);
	if (lease === "held") return { state: "retained", reason: "the runner's lease is held by a live process, so the run is alive" };
	if (!status) return { state: "retained", reason: "status file is missing or unreadable" };
	if (!owner.runnerProcessInstanceId) return { state: "retained", reason: "runner process identity has not been recorded" };
	if (status.sessionId !== owner.ownerSessionId) return { state: "retained", reason: `status session ${status.sessionId ?? "unknown"} does not match owner session ${owner.ownerSessionId}` };
	if (status.runId !== owner.runId) return { state: "retained", reason: `status run ${status.runId} does not match owner run ${owner.runId}` };
	if (!terminalState(status.state)) return { state: "retained", reason: `run is still ${status.state}` };
	if (status.processTerminal?.state === "not-started"
		&& status.processTerminal.runId === owner.runId
		&& status.processTerminal.runnerProcessInstanceId === owner.runnerProcessInstanceId
		&& typeof status.error === "string"
		&& status.error) return { state: "releasable", reason: "run failed before child startup completed" };
	const proof = readProcessTerminal(owner.asyncDir, {
		runId: owner.runId,
		runnerProcessInstanceId: owner.runnerProcessInstanceId,
	});
	return proof?.state === "observed"
		&& proof.runId === owner.runId
		&& proof.runnerProcessInstanceId === owner.runnerProcessInstanceId
		? { state: "releasable", reason: "matching observed process-terminal proof is present" }
		: abandonedRunnerReleaseVerdict(status, proof?.state ?? "missing", options, false, lease);
}

/**
 * A top-level runner slot is reclaimed only for a failed run. A workflow child may be in any terminal state:
 * a stop or a completion whose launcher is gone leaves its proof unresolved just as a failure does.
 */
function abandonedRunnerReleaseVerdict(status: AsyncStatus, proofState: string, options: CapacityOptions, anyTerminalState = false, lease: RunnerLeaseState = "unavailable"): { state: "retained"; reason: string } | { state: "releasable"; reason: string; evidence: AbandonedRunnerEvidence } {
	const proofReason = `process-terminal proof is ${proofState}`;
	const thresholdMs = resolveAbandonedSlotReleaseAfterMs(options.abandonedSlotReleaseAfterMs);
	if (thresholdMs === false) return { state: "retained", reason: `${proofReason}; abandoned-timeout policy is disabled` };
	if (anyTerminalState ? !terminalState(status.state) : status.state !== "failed") return { state: "retained", reason: `${proofReason}; abandoned-timeout policy requires a ${anyTerminalState ? "terminal" : "failed"} run, not ${status.state}` };
	if (lease === "held") return { state: "retained", reason: `${proofReason}; the runner's lease is held by a live process` };
	// A free lease is the only proof of death that survives a PID-namespace change; without it the
	// pid is all there is, and a pid this process cannot probe is not a corpse.
	let runnerGoneBy: AbandonedRunnerEvidence["runnerGoneBy"] | undefined = lease === "free" ? "lease-free" : undefined;
	if (!runnerGoneBy) {
		if (typeof status.pid !== "number" || !Number.isInteger(status.pid) || status.pid < 1) return { state: "retained", reason: `${proofReason}; runner PID is missing or invalid and no runner lease proves the holder gone` };
		const observedScope = (options.pidNamespaceScope ?? currentPidNamespaceScope)();
		// A PID from another namespace can look dead here while the runner is alive.
		if (status.pidNamespaceScope !== undefined && status.pidNamespaceScope !== observedScope) return { state: "retained", reason: `${proofReason}; runner PID namespace differs from this process, so liveness is unknown` };
		const liveness = checkRecordedPidLiveness({ pid: status.pid, pidNamespaceScope: status.pidNamespaceScope, bootId: status.bootId }, {
			observedScope,
			observedBootId: (options.bootId ?? currentBootId)(),
			probe: options.pidLiveness ?? ((pid) => checkPidLiveness(pid)),
		});
		if (liveness !== "dead") return { state: "retained", reason: `${proofReason}; runner PID liveness is ${liveness}` };
		runnerGoneBy = "pid-dead";
	}
	// The grace is measured from the process start recorded at launch: a directory or output-file
	// mtime moves with any write, and a missing one leaves the age unknown.
	const startedAt = typeof status.startedAt === "number" && Number.isFinite(status.startedAt) ? status.startedAt : undefined;
	if (startedAt === undefined) return { state: "retained", reason: `${proofReason}; the run's observed process start time is missing, so the grace cannot be measured` };
	const now = options.now?.() ?? Date.now();
	const processStartAgeMs = Math.max(0, now - startedAt);
	if (processStartAgeMs <= thresholdMs) return { state: "retained", reason: `${proofReason}; process start age ${processStartAgeMs}ms has not exceeded abandoned-timeout ${thresholdMs}ms` };
	const evidence: AbandonedRunnerEvidence = {
		releasedBy: "abandoned-timeout",
		processProof: "unknown",
		runnerPid: "gone",
		runnerGoneBy,
		processStartAgeMs,
		abandonedSlotReleaseAfterMs: thresholdMs,
	};
	return {
		state: "releasable",
		reason: `${evidence.releasedBy}: ${proofReason}; ${runnerGoneBy === "lease-free" ? "runner lease is free, so no process holds it" : "runner PID is gone"}; process proof unknown; process start age ${processStartAgeMs}ms exceeds ${thresholdMs}ms`,
		evidence,
	};
}

function workflowReleaseVerdict(owner: ActiveAsyncCapacityOwner, status: AsyncStatus | null, liveWorkflowRunIds: ReadonlySet<string>, options: CapacityOptions): ActiveAsyncCapacityReleaseVerdict {
	if (!status) return { state: "retained", reason: "status file is missing or unreadable" };
	if (status.sessionId !== owner.ownerSessionId) return { state: "retained", reason: `status session ${status.sessionId ?? "unknown"} does not match owner session ${owner.ownerSessionId}` };
	if (status.runId !== owner.runId) return { state: "retained", reason: `status run ${status.runId} does not match owner run ${owner.runId}` };
	if (status.mode !== "workflow") return { state: "retained", reason: `status mode is ${status.mode}, not workflow` };
	if (!terminalState(status.state)) return { state: "retained", reason: `workflow is still ${status.state}` };
	if (liveWorkflowRunIds.has(owner.runId)) return { state: "retained", reason: "workflow controller is still live" };
	const evidence = readWorkflowChildProcessEvidence(owner.asyncDir, status.steps);
	if (evidence.state === "observed") return { state: "releasable", reason: "workflow is terminal, controller is gone, and async children have observed proof" };
	return abandonedWorkflowReleaseVerdict(owner, status, evidence.reason, options);
}

/** Every unresolved async child must itself pass the abandoned runner policy; any other unresolved child keeps the slot. */
function abandonedWorkflowReleaseVerdict(owner: ActiveAsyncCapacityOwner, status: AsyncStatus, proofReason: string, options: CapacityOptions): ActiveAsyncCapacityReleaseVerdict {
	const thresholdMs = resolveAbandonedSlotReleaseAfterMs(options.abandonedSlotReleaseAfterMs);
	if (thresholdMs === false) return { state: "retained", reason: `${proofReason}; abandoned-timeout policy is disabled` };
	if (!status.steps) return { state: "retained", reason: proofReason };
	if (typeof status.endedAt !== "number" || !Number.isFinite(status.endedAt)) return { state: "retained", reason: `${proofReason}; workflow end timestamp is missing or invalid` };
	const workflowEndedAgeMs = (options.now?.() ?? Date.now()) - status.endedAt;
	if (workflowEndedAgeMs <= thresholdMs) return { state: "retained", reason: `${proofReason}; workflow ended ${workflowEndedAgeMs}ms ago, within abandoned-timeout ${thresholdMs}ms` };
	const abandonedChildren: AbandonedWorkflowEvidence["abandonedChildren"] = [];
	for (const step of status.steps) {
		const child = readWorkflowChildEvidence(owner.asyncDir, step);
		if (!child || child.state === "resolved") continue;
		const unresolved = child.unresolvedProof;
		if (!unresolved) return { state: "retained", reason: child.reason };
		if (unresolved.status.sessionId !== owner.ownerSessionId) return { state: "retained", reason: `${child.reason}; child session ${unresolved.status.sessionId ?? "unknown"} does not match owner session ${owner.ownerSessionId}` };
		// A workflow child's lease lives in its own async directory, which this evidence does not
		// name; without it the child's pid evidence decides, exactly as it did before.
		const verdict = abandonedRunnerReleaseVerdict(unresolved.status, unresolved.proofState, options, true, "unavailable");
		if (verdict.state !== "releasable") return { state: "retained", reason: `async workflow child ${unresolved.status.runId}: ${verdict.reason}` };
		abandonedChildren.push({ runId: unresolved.status.runId, state: unresolved.status.state, processStartAgeMs: verdict.evidence.processStartAgeMs });
	}
	const evidence: AbandonedWorkflowEvidence = {
		releasedBy: "abandoned-timeout",
		processProof: "unknown",
		controller: "unregistered",
		workflowEndedAgeMs,
		abandonedChildren,
		abandonedSlotReleaseAfterMs: thresholdMs,
	};
	return {
		state: "releasable",
		reason: `${evidence.releasedBy}: ${proofReason}; workflow controller is unregistered; terminal async children ${abandonedChildren.map((child) => child.runId).join(", ")} have dead runner PIDs; process proof unknown; workflow ended ${workflowEndedAgeMs}ms ago, over ${thresholdMs}ms`,
		evidence,
	};
}

function ownerReleaseVerdict(owner: ActiveAsyncCapacityOwner, liveWorkflowRunIds: ReadonlySet<string>, options: CapacityOptions): ActiveAsyncCapacityReleaseVerdict {
	const status = readStatus(owner.asyncDir);
	return owner.kind === "runner"
		? runnerReleaseVerdict(owner, status, options)
		: workflowReleaseVerdict(owner, status, liveWorkflowRunIds, options);
}

function capacitySessionDirs(rootDir: string, sessionId?: string): string[] {
	if (sessionId) return [sessionDir(sessionId, rootDir)];
	try {
		return fs.readdirSync(rootDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => path.join(rootDir, entry.name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

export function inspectActiveAsyncCapacityOwner(
	input: { runId: string; sessionId?: string; asyncDir?: string },
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> } = {},
): ActiveAsyncCapacityInspection {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const liveWorkflowRunIds = options.liveWorkflowRunIds ?? new Set<string>();
	for (const poolDir of capacitySessionDirs(rootDir, input.sessionId)) {
		for (const dir of occupiedSlots(poolDir)) {
			const owner = readOwner(dir);
			if (!owner) continue;
			const sameRun = owner.runId === input.runId || (input.asyncDir !== undefined && path.resolve(owner.asyncDir) === path.resolve(input.asyncDir));
			const sourceRun = owner.sourceRunId === input.runId;
			if (!sameRun && !sourceRun) continue;
			if (sourceRun && !sameRun) {
				return {
					owner,
					relation: "source",
					slotDir: dir,
					release: { state: "not-owned", reason: `slot was transferred to ${owner.runId}` },
				};
			}
			return { owner, relation: "current", slotDir: dir, release: ownerReleaseVerdict(owner, liveWorkflowRunIds, options) };
		}
	}
	return { relation: "none", release: { state: "not-owned", reason: "no active-capacity slot records this run" } };
}

/**
 * The capacity projection: charge only slots with a live run (or an admission still in flight)
 * behind them, release the ones that provably hold nothing, and report both decisions.
 *
 * A slot whose run is terminal charges nothing even when its directory is still there: the charge
 * follows the run's own record, never the presence of a directory. Releasing runs queue selection
 * as its own event, so the run waiting behind a freed slot starts without a fresh dispatch.
 */
function reconcileActiveAsyncCapacity(
	sessionId: string,
	limit: number | undefined,
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> } = {},
): ActiveAsyncCapacitySlotUsage {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const poolDir = sessionDir(sessionId, rootDir);
	const liveWorkflowRunIds = options.liveWorkflowRunIds ?? new Set<string>();
	const released: ActiveAsyncCapacitySlotFact[] = [];
	const stale: ActiveAsyncCapacitySlotFact[] = [];
	const unprovable: ActiveAsyncCapacitySlotFact[] = [];
	for (const dir of occupiedSlots(poolDir)) {
		const owner = readOwner(dir);
		// Unreadable or foreign owner metadata charges capacity: an unprovable slot fails closed.
		if (!owner
			|| owner.ownerSessionId !== sessionId
			|| owner.ownerSessionKey !== activeAsyncCapacitySessionKey(sessionId)
			|| path.basename(dir) !== `slot-${owner.slot}`) continue;
		const reading = readOccupiedSlot(owner, liveWorkflowRunIds, options);
		if (reading.release) {
			// A failed removal means another writer holds this directory's claim; it keeps charging.
			if (removeOwnedSlot(dir, owner, options, reading.release)) {
				released.push({ slot: owner.slot, runId: owner.runId, reason: reading.release.reason });
			}
			continue;
		}
		if (reading.charges) continue;
		const fact = { slot: owner.slot, runId: owner.runId, reason: reading.reason };
		if (reading.kept === "unprovable") unprovable.push(fact);
		else stale.push(fact);
	}
	// The charge is read from the directory listing taken after the releases, not from the one the
	// loop walked: a slot admitted while this projection released another one (an admission can
	// re-enter through `afterSlotRename`) is a fresh reservation and must charge.
	const used = Math.max(0, occupiedSlots(poolDir).length - stale.length - unprovable.length);
	if (released.length) scheduleActiveAsyncCapacityQueueSelection(sessionId, limit, options);
	return {
		used,
		limit: limit ?? 0,
		...(released.length ? { released } : {}),
		...(stale.length ? { stale } : {}),
		...(unprovable.length ? { unprovable } : {}),
	};
}

/**
 * The one capacity projection: the slot count plus the queue's depth and selection order, so a
 * waiting run is legible (state, rank, position, wait) instead of an invisible row. Both are read
 * from their own source — slot directories and the queue index — and a queued run never holds a
 * slot, so depth is reported beside `used` and never inside it.
 */
export function getActiveAsyncCapacitySnapshot(
	sessionId: string,
	limit: number | undefined,
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> } = {},
): ActiveAsyncCapacitySnapshot {
	const snapshot = reconcileActiveAsyncCapacity(sessionId, limit, options);
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const entries = readQueueEntries(sessionId, rootDir);
	// An empty queue omits the array rather than carrying `[]`: a slot-accounting assertion then
	// stays one field wide and never has to name a queue it does not care about.
	return { ...snapshot, queued: entries.length, ...(entries.length ? { queuedEntries: queuedEntrySnapshots(entries, options) } : {}) };
}

/**
 * The one spelling of the capacity line. `used` is the charge, so the line names what is shown but
 * not charged beside it: a slot kept as evidence is a fact the reader can act on, not a mystery
 * about why the count disagrees with the slot directories.
 */
export function formatActiveAsyncCapacity(
	snapshot: Pick<ActiveAsyncCapacitySnapshot, "used" | "limit"> & {
		stale?: readonly ActiveAsyncCapacitySlotFact[];
		unprovable?: readonly ActiveAsyncCapacitySlotFact[];
	},
	unlimitedLabel = "unlimited",
): string {
	const cap = snapshot.limit || unlimitedLabel;
	const stale = snapshot.stale?.length ?? 0;
	const unprovable = snapshot.unprovable?.length ?? 0;
	return `${snapshot.used}/${cap} used${stale ? ` · ${stale} stale not charged` : ""}${unprovable ? ` · ${unprovable} unprovable not charged` : ""}`;
}

function queuedEntrySnapshots(
	entries: readonly ActiveAsyncCapacityQueueEntry[],
	options: CapacityOptions,
): ActiveAsyncCapacityQueuedEntrySnapshot[] {
	const selection = queueSelection(entries, options);
	const now = options.now?.() ?? Date.now();
	const runnable = selection.ordered.filter((entry) => !selection.ranks.get(entry.runId)?.cycle && !selection.blocked.has(entry.runId));
	return selection.ordered.map((entry) => {
		const ranking = selection.ranks.get(entry.runId);
		const position = runnable.indexOf(entry) + 1;
		// A cycle is not blocked: no blocker of a cycle ever reaches a terminal state, so `blocked`
		// would promise a reader that waiting helps. It stays `queued` with no launch position, and
		// the pump's existing error line names its members.
		const blockedBy = ranking?.cycle ? undefined : selection.blocked.get(entry.runId);
		return {
			runId: entry.runId,
			state: blockedBy?.length ? "blocked" : "queued",
			position,
			...(entry.rank === undefined ? {} : { rank: entry.rank }),
			...(ranking && ranking.rank !== entry.rank ? { effectiveRank: ranking.rank } : {}),
			waitedMs: Math.max(0, now - entry.enqueuedAt),
			...(blockedBy?.length ? { blockedBy: [...blockedBy] } : {}),
		};
	});
}

function createSlot(poolDir: string, owner: ActiveAsyncCapacityOwner): boolean {
	const destination = slotDir(poolDir, owner.slot);
	fs.mkdirSync(poolDir, { recursive: true, mode: 0o700 });
	try {
		fs.mkdirSync(destination, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	// If owner persistence fails, the corrupt occupied directory remains and
	// fails closed instead of becoming available to another admission.
	fs.writeFileSync(path.join(destination, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
	return true;
}

function handleFor(owner: ActiveAsyncCapacityOwner, limit: number, options: CapacityOptions, rollbackOwner?: ActiveAsyncCapacityOwner): ActiveAsyncCapacityHandle {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const writeOwner = options.writeOwner ?? writePrivateAtomicJson;
	const dir = slotDir(sessionDir(owner.ownerSessionId, rootDir), owner.slot);
	return {
		kind: "slot",
		owner,
		markStarted(runnerProcessInstanceId) {
			const claimed = withSlotClaim(dir, () => {
				const current = matchingOwner(dir, owner);
				if (!current) return false;
				const next = { ...current, runnerProcessInstanceId, runnerStartedAt: options.now?.() ?? Date.now() };
				// Mark memory first so pre-proceed cleanup can distinguish a failed durable
				// bind from an unrelated unstarted reservation.
				Object.assign(owner, next);
				writeOwner(path.join(dir, "owner.json"), next);
				return true;
			}, DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS);
			if (!claimed.acquired || !claimed.value) throw new Error(`Active async capacity ownership changed for run '${owner.runId}'.`);
		},
		markWorkflowStarted() {
			const claimed = withSlotClaim(dir, () => {
				const current = matchingOwner(dir, owner);
				if (!current || current.kind !== "workflow") return false;
				const next = { ...current, runnerStartedAt: options.now?.() ?? Date.now() };
				Object.assign(owner, next);
				try {
					writePrivateAtomicJson(path.join(dir, "owner.json"), next);
				} catch (error) {
					console.error(`Failed to mark async workflow '${owner.runId}' started; capacity will remain occupied:`, error);
				}
				return true;
			}, DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS);
			if (!claimed.acquired || !claimed.value) throw new Error(`Active async capacity ownership changed for workflow '${owner.runId}'.`);
		},
		rollback() {
			if (!rollbackOwner) return releaseOwnedSlot(dir, owner, options, limit, { reason: "the admission was rolled back before its runner started" }, true);
			if (owner.runnerProcessInstanceId || owner.runnerStartedAt) return false;
			const claimed = withSlotClaim(dir, () => {
				const current = matchingOwner(dir, owner);
				if (!current || current.runnerProcessInstanceId || current.runnerStartedAt) return false;
				writePrivateAtomicJson(path.join(dir, "owner.json"), rollbackOwner);
				Object.assign(owner, rollbackOwner);
				return true;
			}, DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS);
			return claimed.acquired && claimed.value;
		},
		rollbackBeforeRunnerProceed(runnerProcessInstanceId) {
			const claimed = withSlotClaim(dir, () => {
				const current = matchingOwner(dir, owner);
				if (!current) return false;
				const boundToRunner = current.runnerProcessInstanceId === runnerProcessInstanceId;
				const bindingFailedBeforeProceed = current.runnerProcessInstanceId === undefined && current.runnerStartedAt === undefined && owner.runnerProcessInstanceId === runnerProcessInstanceId;
				if (!boundToRunner && !bindingFailedBeforeProceed) return false;
				if (rollbackOwner) {
					writePrivateAtomicJson(path.join(dir, "owner.json"), rollbackOwner);
					Object.assign(owner, rollbackOwner);
					return true;
				}
				const releasedDir = path.join(path.dirname(dir), `.${path.basename(dir)}.released-${randomUUID()}`);
				fs.renameSync(dir, releasedDir);
				options.afterSlotRename?.(releasedDir);
				appendCapacityReleaseEvent(owner.asyncDir, owner, "the runner failed before it started, so its reservation was released", undefined, options.now?.() ?? Date.now());
				fs.rmSync(releasedDir, { recursive: true, force: true });
				return true;
			}, DEFAULT_FILE_SYSTEM_RETRY_DELAYS_MS);
			if (claimed.acquired && claimed.value) scheduleActiveAsyncCapacityQueueSelection(owner.ownerSessionId, limit, options);
			return claimed.acquired && claimed.value;
		},
		reconcile(liveWorkflowRunIds) {
			return getActiveAsyncCapacitySnapshot(owner.ownerSessionId, limit, { ...options, rootDir, liveWorkflowRunIds });
		},
	};
}

export const ACTIVE_ASYNC_CAPACITY_QUEUE_DIR = "queue";

function queueDirFor(poolDir: string): string {
	return path.join(poolDir, ACTIVE_ASYNC_CAPACITY_QUEUE_DIR);
}

function queueEntryFileName(entry: Pick<ActiveAsyncCapacityQueueEntry, "enqueuedAt" | "seq">): string {
	return `${String(entry.enqueuedAt).padStart(16, "0")}-${String(entry.seq).padStart(8, "0")}.json`;
}

function parseQueueEntry(value: unknown): ActiveAsyncCapacityQueueEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Partial<ActiveAsyncCapacityQueueEntry>;
	if (entry.version !== 1
		|| typeof entry.runId !== "string" || !entry.runId
		|| typeof entry.asyncDir !== "string" || !entry.asyncDir
		|| typeof entry.sessionId !== "string" || !entry.sessionId
		|| typeof entry.enqueuedAt !== "number" || !Number.isFinite(entry.enqueuedAt)
		|| typeof entry.seq !== "number" || !Number.isInteger(entry.seq) || entry.seq < 0) return undefined;
	if (entry.kind !== undefined && entry.kind !== "runner" && entry.kind !== "workflow") {
		console.error(`Capacity queue entry '${entry.runId}' carries an invalid kind ${JSON.stringify(entry.kind)}; it is treated as a runner.`);
	}
	const rank = parseQueueEntryRank(entry.runId, entry.rank);
	const blockedBy = parseQueueEntryBlockers(entry.runId, entry.blockedBy);
	return {
		version: 1,
		runId: entry.runId,
		asyncDir: entry.asyncDir,
		sessionId: entry.sessionId,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(rank === undefined ? {} : { rank }),
		...(blockedBy === undefined ? {} : { blockedBy }),
		kind: entry.kind === "workflow" ? "workflow" : "runner",
	};
}

/**
 * A rank that does not validate is dropped rather than trusted, which sorts the entry last and
 * reports it as unranked. Reporting is deliberate: a silently defaulted rank is indistinguishable
 * from one nobody set.
 */
function parseQueueEntryRank(runId: string, value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (isValidRank(value)) return value;
	console.error(`Capacity queue entry '${runId}' carries an invalid rank ${JSON.stringify(value)}; it sorts last as unranked.`);
	return undefined;
}

function parseQueueEntryBlockers(runId: string, value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (Array.isArray(value) && value.every((blocker) => typeof blocker === "string" && blocker)) return [...value] as string[];
	console.error(`Capacity queue entry '${runId}' carries an invalid blockedBy ${JSON.stringify(value)}; it is treated as unblocked.`);
	return undefined;
}

/**
 * In-process memo for the per-dispatch queue listing (item 210 S123: SA-1). A dispatch-time
 * `listActiveAsyncCapacityQueue` used to pay one readdir plus one read+parse per queued entry on
 * every call; on a memo hit it now pays one stat plus one readdir and returns copies.
 *
 * Invalidation key: `${dir mtimeMs}:${dir size}:${entry count}`. Every in-tree mutation of the
 * queue directory goes through an atomic temp-file rename (enqueue, remove, rank refresh, index
 * rewrite), and a rename always bumps the directory mtime — so an in-tree write can never hide
 * behind an unchanged key. Each in-tree writer also invalidates explicitly (see
 * `invalidateQueueListMemo`), which keeps in-process behavior deterministic even on a filesystem
 * with coarse mtime granularity.
 *
 * Failure mode: an out-of-process writer that mutates the directory twice inside one mtime tick
 * while keeping the entry count identical is missed until the next real change. That resolves to
 * a STALE-BY-ONE-SCAN queue view — same sorted `ActiveAsyncCapacityQueueEntry[]` shape, at most
 * one scan cycle behind — never a wrong-shape result.
 */
interface QueueListMemo {
	key: string;
	entries: ActiveAsyncCapacityQueueEntry[];
}

const queueListMemos = new Map<string, QueueListMemo>();

/** Test seam: full-scan (memo-miss) count for the queue listing. Reset with the memo. */
export const activeAsyncCapacityQueueMemoForTests = { scans: 0 };

export function clearActiveAsyncCapacityQueueMemoForTests(): void {
	queueListMemos.clear();
	activeAsyncCapacityQueueMemoForTests.scans = 0;
}

function queueListMemoKey(dir: string): string | undefined {
	let stat: fs.Stats;
	let count: number;
	try {
		stat = fs.statSync(dir);
		count = fs.readdirSync(dir).length;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
		throw error;
	}
	return `${stat.mtimeMs}:${stat.size}:${count}`;
}

function copyQueueEntry(entry: ActiveAsyncCapacityQueueEntry): ActiveAsyncCapacityQueueEntry {
	return { ...entry, ...(entry.blockedBy === undefined ? {} : { blockedBy: [...entry.blockedBy] }) };
}

function invalidateQueueListMemo(dir: string): void {
	queueListMemos.delete(dir);
}

/**
 * Leave the memo primed with entries the writer already holds, so the next listing hits instead
 * of rescanning. The key is still re-stat-ed after the writes, so an external mutation that
 * lands between the writer's last write and the prime falls back to a miss, never a stale hit.
 */
function primeQueueListMemo(dir: string, entries: readonly ActiveAsyncCapacityQueueEntry[]): void {
	const key = queueListMemoKey(dir);
	if (key === undefined) {
		queueListMemos.delete(dir);
		return;
	}
	queueListMemos.set(dir, { key, entries: entries.map(copyQueueEntry) });
}

/** FIFO by `enqueuedAt` then `seq`, which is also the order the durable names sort in. */
export function listActiveAsyncCapacityQueue(
	sessionId: string,
	options: Pick<CapacityOptions, "rootDir"> = {},
): ActiveAsyncCapacityQueueEntry[] {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const dir = queueDirFor(sessionDir(sessionId, rootDir));
	const key = queueListMemoKey(dir);
	if (key !== undefined) {
		const memoized = queueListMemos.get(dir);
		if (memoized && memoized.key === key) return memoized.entries.map(copyQueueEntry);
	}
	activeAsyncCapacityQueueMemoForTests.scans += 1;
	let names: string[];
	try {
		names = fs.readdirSync(dir).filter((name) => name.endsWith(".json") && name !== ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const entries: ActiveAsyncCapacityQueueEntry[] = [];
	for (const name of names) {
		try {
			const entry = parseQueueEntry(JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8")));
			if (entry && entry.sessionId === sessionId) entries.push(entry);
		} catch {
			// A corrupt entry cannot be ordered or launched; it is left for the next writer to replace.
		}
	}
	const ordered = entries.sort((left, right) => left.enqueuedAt - right.enqueuedAt || left.seq - right.seq);
	if (key !== undefined) queueListMemos.set(dir, { key, entries: ordered.map(copyQueueEntry) });
	return ordered;
}

/**
 * The derived selection index. It is a cache of the entry files' selection fields, never the
 * authority: a missing, unparsable or disagreeing index falls back to reading every entry file and
 * is then rewritten. `asyncDir` rides along so selection does not need a second read per entry.
 */
interface ActiveAsyncCapacityQueueIndexEntry {
	runId: string;
	asyncDir: string;
	enqueuedAt: number;
	seq: number;
	rank?: string;
	blockedBy?: string[];
	kind: "runner" | "workflow";
}

interface ActiveAsyncCapacityQueueIndex {
	version: 1;
	generation: number;
	entries: ActiveAsyncCapacityQueueIndexEntry[];
}

export const ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE = "index.json";

function parseQueueIndexEntry(value: unknown): ActiveAsyncCapacityQueueIndexEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Partial<ActiveAsyncCapacityQueueIndexEntry>;
	if (typeof entry.runId !== "string" || !entry.runId
		|| typeof entry.asyncDir !== "string" || !entry.asyncDir
		|| typeof entry.enqueuedAt !== "number" || !Number.isFinite(entry.enqueuedAt)
		|| typeof entry.seq !== "number" || !Number.isInteger(entry.seq) || entry.seq < 0
		|| (entry.rank !== undefined && !isValidRank(entry.rank))
		|| (entry.blockedBy !== undefined && !(Array.isArray(entry.blockedBy) && entry.blockedBy.every((blocker) => typeof blocker === "string" && blocker)))
		|| (entry.kind !== undefined && entry.kind !== "runner" && entry.kind !== "workflow")) return undefined;
	return {
		runId: entry.runId,
		asyncDir: entry.asyncDir,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(entry.rank === undefined ? {} : { rank: entry.rank }),
		...(entry.blockedBy === undefined ? {} : { blockedBy: [...entry.blockedBy] as string[] }),
		kind: entry.kind ?? "runner",
	};
}

function readQueueIndexFile(dir: string): ActiveAsyncCapacityQueueIndex | undefined {
	try {
		const value = JSON.parse(fs.readFileSync(path.join(dir, ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE), "utf-8")) as Partial<ActiveAsyncCapacityQueueIndex>;
		if (!value || value.version !== 1 || typeof value.generation !== "number" || !Array.isArray(value.entries)) return undefined;
		const entries: ActiveAsyncCapacityQueueIndexEntry[] = [];
		for (const raw of value.entries) {
			const entry = parseQueueIndexEntry(raw);
			if (!entry) return undefined;
			entries.push(entry);
		}
		return { version: 1, generation: value.generation, entries };
	} catch {
		return undefined;
	}
}

function queueEntryNames(dir: string): string[] {
	try {
		return fs.readdirSync(dir).filter((name) => name.endsWith(".json") && name !== ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** The index, or undefined when it is missing, unparsable, or disagrees with the directory. */
function readQueueIndex(dir: string): ActiveAsyncCapacityQueueIndexEntry[] | undefined {
	const index = readQueueIndexFile(dir);
	if (!index) return undefined;
	const names = queueEntryNames(dir);
	const expected = new Set(index.entries.map((entry) => queueEntryFileName(entry)));
	if (expected.size !== names.length || !names.every((name) => expected.has(name))) return undefined;
	return index.entries;
}

function writeQueueIndex(dir: string, entries: readonly ActiveAsyncCapacityQueueIndexEntry[]): void {
	const generation = (readQueueIndexFile(dir)?.generation ?? 0) + 1;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	writePrivateAtomicJson(path.join(dir, ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE), { version: 1, generation, entries: [...entries] } satisfies ActiveAsyncCapacityQueueIndex);
}

function toIndexEntry(entry: ActiveAsyncCapacityQueueEntry): ActiveAsyncCapacityQueueIndexEntry {
	return {
		runId: entry.runId,
		asyncDir: entry.asyncDir,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(entry.rank === undefined ? {} : { rank: entry.rank }),
		...(entry.blockedBy === undefined ? {} : { blockedBy: entry.blockedBy }),
		kind: entry.kind,
	};
}

function fromIndexEntry(entry: ActiveAsyncCapacityQueueIndexEntry, sessionId: string): ActiveAsyncCapacityQueueEntry {
	return {
		version: 1,
		runId: entry.runId,
		asyncDir: entry.asyncDir,
		sessionId,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(entry.rank === undefined ? {} : { rank: entry.rank }),
		...(entry.blockedBy === undefined ? {} : { blockedBy: entry.blockedBy }),
		kind: entry.kind,
	};
}

/**
 * The selection view: one index read plus one directory listing when the index is intact, and the
 * parse-all path when it is not, which also rewrites the index.
 */
function readQueueEntries(sessionId: string, rootDir: string): ActiveAsyncCapacityQueueEntry[] {
	const dir = queueDirFor(sessionDir(sessionId, rootDir));
	const indexed = readQueueIndex(dir);
	if (indexed) return indexed.map((entry) => fromIndexEntry(entry, sessionId));
	const entries = listActiveAsyncCapacityQueue(sessionId, { rootDir });
	writeQueueIndex(dir, entries.map(toIndexEntry));
	primeQueueListMemo(dir, entries);
	return entries;
}

function enqueueActiveAsyncCapacity(
	input: { sessionId: string; runId: string; asyncDir: string; limit: number; kind: "runner" | "workflow"; rank?: string; blockedBy?: readonly string[] },
	options: CapacityOptions,
	rootDir: string,
): QueuedActiveAsyncCapacityHandle {
	if (input.rank !== undefined && !isValidRank(input.rank)) throw new Error(`Invalid capacity queue rank '${input.rank}' for run '${input.runId}'.`);
	const poolDir = sessionDir(input.sessionId, rootDir);
	const existing = listActiveAsyncCapacityQueue(input.sessionId, { rootDir });
	// The retire path is the backstop for an entry written without a resolver; with one, a blocker
	// that has no run record can never become terminal, so the enqueue refuses it at the door.
	const blockerState = blockerStateResolver(options);
	if (input.blockedBy?.length && blockerState) {
		const queuedRunIds = new Set(existing.map((entry) => entry.runId));
		const missing = input.blockedBy.find((blocker) => !queuedRunIds.has(blocker) && blockerState(blocker) === "missing");
		if (missing !== undefined) {
			throw new Error(`Capacity queue entry for run '${input.runId}' waits on run '${missing}', which has no run record; the blocker can never reach a terminal state. Relaunch the run.`);
		}
	}
	const seq = existing.reduce((max, entry) => Math.max(max, entry.seq + 1), 0);
	const entry: ActiveAsyncCapacityQueueEntry = {
		version: 1,
		runId: input.runId,
		asyncDir: input.asyncDir,
		sessionId: input.sessionId,
		enqueuedAt: options.now?.() ?? Date.now(),
		seq,
		...(input.rank === undefined ? {} : { rank: input.rank }),
		...(input.blockedBy?.length ? { blockedBy: [...input.blockedBy] } : {}),
		kind: input.kind,
	};
	const dir = queueDirFor(poolDir);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	writePrivateAtomicJson(path.join(dir, queueEntryFileName(entry)), entry);
	invalidateQueueListMemo(dir);
	const ordered = listActiveAsyncCapacityQueue(input.sessionId, { rootDir });
	writeQueueIndex(dir, ordered.map(toIndexEntry));
	primeQueueListMemo(dir, ordered);
	const selection = queueSelection(ordered, options);
	return queuedHandleFor(entry, selection.ordered.findIndex((candidate) => candidate.runId === entry.runId) + 1, ordered.length, input.limit, options);
}

export function removeActiveAsyncCapacityQueueEntry(
	entry: ActiveAsyncCapacityQueueEntry,
	options: Pick<CapacityOptions, "rootDir"> = {},
): void {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const dir = queueDirFor(sessionDir(entry.sessionId, rootDir));
	const indexed = readQueueIndex(dir);
	try {
		fs.rmSync(path.join(dir, queueEntryFileName(entry)), { force: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	invalidateQueueListMemo(dir);
	const remaining = indexed
		? indexed.filter((candidate) => candidate.runId !== entry.runId || candidate.seq !== entry.seq)
		: listActiveAsyncCapacityQueue(entry.sessionId, { rootDir })
			.filter((candidate) => candidate.runId !== entry.runId || candidate.seq !== entry.seq)
			.map(toIndexEntry);
	writeQueueIndex(dir, remaining);
	primeQueueListMemo(dir, remaining.map((candidate) => fromIndexEntry(candidate, entry.sessionId)));
}

function queuedHandleFor(entry: ActiveAsyncCapacityQueueEntry, queuePosition: number, queueLength: number, limit: number, options: CapacityOptions): QueuedActiveAsyncCapacityHandle {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const queuedError = (): never => {
		throw new Error(`Active async run '${entry.runId}' is capacity-queued and has no slot; re-admit it before marking it started.`);
	};
	return {
		kind: "queue",
		queueEntry: entry,
		queuePosition,
		queueLength,
		markStarted: queuedError,
		markWorkflowStarted: queuedError,
		rollback() {
			removeActiveAsyncCapacityQueueEntry(entry, { rootDir });
			return true;
		},
		rollbackBeforeRunnerProceed: () => false,
		reconcile(liveWorkflowRunIds) {
			return getActiveAsyncCapacitySnapshot(entry.sessionId, limit, { ...options, rootDir, liveWorkflowRunIds });
		},
	};
}

/** One registered launch thunk: the parent-process half a durable queue entry cannot carry. */
export interface QueuedActiveAsyncCapacityLaunch {
	runId: string;
	sessionId: string;
	/** The session cap in force when the launch was admitted, used when a pump is not given one. */
	limit?: number;
	launch: (handle: ActiveAsyncCapacityHandle) => void | Promise<void>;
}

const queuedLaunches = new Map<string, QueuedActiveAsyncCapacityLaunch>();

export function registerQueuedActiveAsyncCapacityLaunch(registration: QueuedActiveAsyncCapacityLaunch): void {
	queuedLaunches.set(registration.runId, registration);
}

export function unregisterQueuedActiveAsyncCapacityLaunch(runId: string): void {
	queuedLaunches.delete(runId);
}

export function queuedActiveAsyncCapacityLaunchCount(): number {
	return queuedLaunches.size;
}

/**
 * Where a run's declared rank and blockers come from. The pile owns them; the queue only holds a
 * copy, so the work-control layer registers this and the queue never reads the pile itself.
 */
export interface ActiveAsyncCapacityQueueRankSource {
	/** The item's rank and blockers, or undefined when the pile has no item for the run. */
	rankFor(runId: string): { rank?: string; blockedBy?: readonly string[] } | undefined;
}

let queueRankSource: ActiveAsyncCapacityQueueRankSource | undefined;
/** Sessions whose entry ranks may disagree with the pile; the next pump re-reads them. */
const rankDirtySessions = new Set<string>();

export function setActiveAsyncCapacityQueueRankSource(source: ActiveAsyncCapacityQueueRankSource | undefined): void {
	queueRankSource = source;
}

/**
 * Record that a re-rank may not have reached the entries. A pump heals a dirty session before it
 * selects, so a caller that writes the pile and forgets the refresh still converges.
 */
export function markActiveAsyncCapacityQueueRankDirty(sessionId: string): void {
	rankDirtySessions.add(sessionId);
}

/**
 * Write the pile's rank and blockers through to every queued entry for the session, then rewrite
 * the index. Called by the work-control re-rank handler after it writes the pile item; the entry
 * keeps its file name because the name is the entry's identity, not its order.
 */
export function refreshActiveAsyncCapacityQueueRank(
	sessionId: string,
	options: Pick<CapacityOptions, "rootDir"> = {},
): number {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const source = queueRankSource;
	if (!source) {
		console.error("Cannot refresh capacity queue ranks: no rank source is registered.");
		return 0;
	}
	rankDirtySessions.add(sessionId);
	const dir = queueDirFor(sessionDir(sessionId, rootDir));
	let rewritten = 0;
	const entries = listActiveAsyncCapacityQueue(sessionId, { rootDir }).map((entry) => {
		const declared = source.rankFor(entry.runId);
		if (!declared) return entry;
		const rank = declared.rank === undefined ? undefined : isValidRank(declared.rank) ? declared.rank : undefined;
		if (declared.rank !== undefined && rank === undefined) {
			console.error(`Ignoring invalid rank ${JSON.stringify(declared.rank)} for run '${entry.runId}'; it sorts last as unranked.`);
		}
		const blockedBy = declared.blockedBy?.length ? [...declared.blockedBy] : undefined;
		if (rank === entry.rank && sameBlockers(blockedBy, entry.blockedBy)) return entry;
		const next: ActiveAsyncCapacityQueueEntry = {
			version: 1,
			runId: entry.runId,
			asyncDir: entry.asyncDir,
			sessionId: entry.sessionId,
			enqueuedAt: entry.enqueuedAt,
			seq: entry.seq,
			...(rank === undefined ? {} : { rank }),
			...(blockedBy === undefined ? {} : { blockedBy }),
			kind: entry.kind,
		};
		writePrivateAtomicJson(path.join(dir, queueEntryFileName(next)), next);
		// Rank/blocker rewrites keep the file names, so the memo key alone could miss a same-tick
		// rewrite on a coarse filesystem; the explicit invalidate keeps this deterministic.
		invalidateQueueListMemo(dir);
		rewritten++;
		return next;
	});
	writeQueueIndex(dir, entries.map(toIndexEntry));
	primeQueueListMemo(dir, entries);
	rankDirtySessions.delete(sessionId);
	return rewritten;
}

function sameBlockers(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	return left.length === right.length && left.every((blocker, index) => blocker === right[index]);
}

function healQueueRanks(sessionId: string, rootDir: string, options: CapacityOptions): void {
	if (!rankDirtySessions.has(sessionId) || !queueRankSource) return;
	try {
		refreshActiveAsyncCapacityQueueRank(sessionId, { rootDir });
	} catch (error) {
		console.error(`Failed to heal capacity queue ranks for session '${sessionId}':`, error);
	}
}

export interface PumpActiveAsyncCapacityOptions extends CapacityOptions {
	limit?: number;
	liveWorkflowRunIds?: ReadonlySet<string>;
	/**
	 * Retire entries with no launch thunk instead of leaving them queued: after a parent-process
	 * restart nothing can spawn them, and a silently stranded row is the failure this replaces.
	 */
	retireUnregistered?: boolean;
}

/**
 * One pump's selection: entries in the order selection would launch them, their effective ranks,
 * and the entries a live blocker holds back. A blocked entry is reported here and left alone —
 * skipping it never removes it and never reorders the rest.
 */
interface ActiveAsyncCapacityQueueSelection {
	ordered: ActiveAsyncCapacityQueueEntry[];
	ranks: Map<string, QueueEntryRank>;
	cycles: string[];
	blocked: Map<string, string[]>;
}

function queueSelection(entries: readonly ActiveAsyncCapacityQueueEntry[], options: CapacityOptions): ActiveAsyncCapacityQueueSelection {
	const { ranks, cycles } = effectiveRanks(entries);
	const queuedRunIds = new Set(entries.map((entry) => entry.runId));
	const blockerState = blockerStateResolver(options);
	const blocked = new Map<string, string[]>();
	for (const entry of entries) {
		const waiting: string[] = [];
		for (const blocker of entry.blockedBy ?? []) {
			// A blocker still in the queue has not run; only a run outside the queue is asked for its
			// own status row. Nothing here reads the pile.
			if (queuedRunIds.has(blocker)) { waiting.push(blocker); continue; }
			const state = blockerState?.(blocker) ?? "active";
			if (state !== "terminal") waiting.push(blocker);
		}
		if (waiting.length) blocked.set(entry.runId, waiting);
	}
	const ordered = [...entries].sort((left, right) => compareQueueEntries(left, right, ranks));
	return { ordered, ranks, cycles, blocked };
}

/**
 * Retire every queued entry whose after-edge can never clear: a self reference, a cycle, or a
 * blocker with no run record. `queueEdgeRetirements()` is the one authority for which entries those
 * are and what each reason says, so the pump cannot disagree with the predicate a writer refuses on.
 *
 * Runs before selection, so an entry retired this pass is not selected this pass. A cycle is retired
 * as a set — every member in one pass — because retiring one member leaves a half-cycle the next
 * pump reads as a fresh one. A dependant of a retired member is left alone: it was never on the
 * loop, and its edge is satisfied by the proof the retirement writes, not by the `failed` row — a
 * bare terminal row is not proof a process is gone, so the pump states what it knows instead: the
 * retired run was never launched, and its `not-started` process-terminal record says so. That is
 * what lets the dependant run rather than wait for a process that will never exist.
 */
function retireQueueEdgeFailures(
	entries: ActiveAsyncCapacityQueueEntry[],
	options: PumpActiveAsyncCapacityOptions,
	rootDir: string,
): ActiveAsyncCapacityQueueEntry[] {
	const blockerState = blockerStateResolver(options);
	const retirements = queueEdgeRetirements(entries, blockerState ? { blockerState } : {});
	if (!retirements.length) return entries;
	const retired = new Set(retirements.map((retirement) => retirement.runId));
	for (const retirement of retirements) {
		const entry = entries.find((candidate) => candidate.runId === retirement.runId);
		if (!entry) continue;
		// The status row is the durable report; this line is what a live operator sees, and it names
		// the run, the kind and the remedy rather than dropping the entry silently.
		console.error(`Retiring capacity queue entry '${entry.runId}' (${retirement.kind}): ${retirement.reason}`);
		retireQueuedLaunch(entry, options, rootDir, retirement.reason);
	}
	return entries.filter((entry) => !retired.has(entry.runId));
}

function retireQueuedLaunch(
	entry: ActiveAsyncCapacityQueueEntry,
	options: PumpActiveAsyncCapacityOptions,
	rootDir: string,
	reason = "Capacity queue entry was lost when the parent Pi process exited before a runner spawned. Relaunch the run.",
): void {
	const status = readStatus(entry.asyncDir);
	if (status && status.state === "queued" && status.queuedFor === "capacity") {
		const now = options.now?.() ?? Date.now();
		try {
			// The entry was queued, so no runner was ever launched for it and there is no process that
			// could be alive. Stating that is what the retirement is entitled to: the failed row alone is
			// a bare terminal row, which the after-edge ladder rightly refuses to call gone, and a
			// dependant of a retired entry would then wait for a process that will never exist.
			recordUnlaunchedProcessTerminal(entry.asyncDir, entry.runId);
			writePrivateAtomicJson(path.join(entry.asyncDir, "status.json"), {
				...status,
				state: "failed",
				endedAt: now,
				lastUpdate: now,
				error: reason,
			});
			updateActiveRunIndex(entry.asyncDir, "failed", status.toolCallId);
		} catch (error) {
			console.error(`Failed to retire capacity-queued run '${entry.runId}':`, error);
		}
	}
	removeActiveAsyncCapacityQueueEntry(entry, { rootDir });
}

interface PendingCapacitySelection {
	limit: number | undefined;
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> };
}

const pendingCapacitySelections = new Map<string, PendingCapacitySelection>();
let capacitySelectionScheduled = false;

/**
 * Release is an event: a freed slot schedules queue selection itself, on the next microtask, so a
 * queued run starts with no fresh dispatch and no process-terminal or completion event to wait for.
 *
 * It is deferred one microtask because releases happen inside an admission and inside a pump, and
 * re-entering the spawn path from there would nest launches under the call that freed the slot. The
 * deferral also coalesces every release in one operation into a single selection.
 */
function scheduleActiveAsyncCapacityQueueSelection(
	sessionId: string,
	limit: number | undefined,
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> },
): void {
	pendingCapacitySelections.set(sessionId, { limit, options });
	if (capacitySelectionScheduled) return;
	capacitySelectionScheduled = true;
	queueMicrotask(() => {
		capacitySelectionScheduled = false;
		const pending = [...pendingCapacitySelections];
		pendingCapacitySelections.clear();
		for (const [pendingSessionId, selection] of pending) {
			try {
				pumpActiveAsyncCapacityQueue(pendingSessionId, { ...selection.options, limit: selection.limit });
			} catch (error) {
				console.error(`Failed to select queued launches after a slot release for session '${pendingSessionId}':`, error);
			}
		}
	});
}

/**
 * Spawn every queued run the session has capacity for, in selection order. Called when a slot
 * frees and after a restore; a queued entry with no in-process launch thunk is retired so it
 * cannot sit invisible.
 *
 * Selection reads the derived index once and then picks in memory; an entry a live blocker holds
 * back, or one with no launch thunk, is skipped without being moved, so the rest keep their order.
 * An edge that can never clear is retired before selection instead, with its reason written.
 * Admission is not O(1) — the entry files stay the only truth and the in-memory walk is linear over
 * the queue.
 */
export function pumpActiveAsyncCapacityQueue(sessionId: string, options: PumpActiveAsyncCapacityOptions = {}): number {
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	healQueueRanks(sessionId, rootDir, options);
	// A bad or hopeless edge is retired before selection, so the entries selection sees are only the
	// ones that may run: a cycle or a self reference never reaches the launch loop.
	const entries = retireQueueEdgeFailures(readQueueEntries(sessionId, rootDir), options, rootDir);
	const selection = queueSelection(entries, options);
	let launched = 0;
	for (const head of selection.ordered) {
		const blockers = selection.blocked.get(head.runId);
		if (blockers?.length) continue;
		const registration = queuedLaunches.get(head.runId);
		if (!registration) {
			if (!options.retireUnregistered) continue;
			retireQueuedLaunch(head, options, rootDir);
			continue;
		}
		const limit = options.limit ?? registration.limit;
		if (limit === undefined) continue;
		// A stop (or any other terminal write) before the slot frees must not be followed by a
		// spawn: the entry is stale the moment the row stops saying it waits for capacity.
		const queuedStatus = readStatus(head.asyncDir);
		if (queuedStatus && (queuedStatus.state !== "queued" || queuedStatus.queuedFor !== "capacity")) {
			removeActiveAsyncCapacityQueueEntry(head, { rootDir });
			queuedLaunches.delete(head.runId);
			continue;
		}
		// An interrupted pump may already hold the slot for this run; never spawn it twice.
		const inspection = inspectActiveAsyncCapacityOwner({ runId: head.runId, sessionId, asyncDir: head.asyncDir }, { ...options, rootDir });
		if (inspection.relation === "current") {
			removeActiveAsyncCapacityQueueEntry(head, { rootDir });
			queuedLaunches.delete(head.runId);
			continue;
		}
		let handle: ActiveAsyncCapacityHandle;
		try {
			const admission = acquireActiveAsyncCapacity({
				sessionId,
				limit,
				runId: head.runId,
				kind: head.kind,
				asyncDir: head.asyncDir,
				queueWhenFull: false,
			}, { ...options, rootDir });
			if (!admission || admission.kind !== "slot") break;
			handle = admission;
		} catch (error) {
			if (error instanceof ActiveAsyncCapacityError) break;
			throw error;
		}
		removeActiveAsyncCapacityQueueEntry(head, { rootDir });
		queuedLaunches.delete(head.runId);
		launched++;
		try {
			registration.launch(handle);
		} catch (error) {
			handle.rollback();
			console.error(`Failed to spawn capacity-queued run '${head.runId}':`, error);
		}
	}
	return launched;
}

export function acquireActiveAsyncCapacity(
	input: {
		sessionId: string;
		limit: number | undefined;
		runId: string;
		kind: "runner" | "workflow";
		asyncDir: string;
		queueWhenFull?: boolean;
		/** The caller's ordering rank, taken from the pile item at enqueue time. */
		rank?: string;
		/** Run ids the item must wait for. */
		blockedBy?: readonly string[];
	},
	options: CapacityOptions & { liveWorkflowRunIds?: ReadonlySet<string> } = {},
): ActiveAsyncCapacityAdmission | undefined {
	if (input.limit === undefined) return undefined;
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const reconciled = reconcileActiveAsyncCapacity(input.sessionId, input.limit, options);
	if (reconciled.used >= input.limit) {
		// A launch at capacity waits instead of being refused: the run keeps its asyncDir and
		// status row, and the parent process's pump spawns it when a slot frees.
		if (input.queueWhenFull === false) throw new ActiveAsyncCapacityError(getActiveAsyncCapacitySnapshot(input.sessionId, input.limit, options));
		return enqueueActiveAsyncCapacity({ ...input, limit: input.limit }, options, rootDir);
	}
	const poolDir = sessionDir(input.sessionId, rootDir);
	const token = options.token?.() ?? randomUUID();
	// A slot index is an identity, not a capacity rank. A directory that charges nothing may still
	// sit on a low index (its run is terminal, or its status row is gone), so trying only the first
	// `limit` indices would refuse an admission the projection just called free — one leaked
	// directory blocking a whole slot of capacity, which is the deadlock this replaces.
	const occupied = occupiedSlots(poolDir).length;
	for (let slot = 0; slot < input.limit + occupied + 1; slot++) {
		const owner: ActiveAsyncCapacityOwner = {
			version: 1,
			reservationToken: token,
			ownerSessionId: input.sessionId,
			ownerSessionKey: activeAsyncCapacitySessionKey(input.sessionId),
			slot,
			runId: input.runId,
			generation: 0,
			kind: input.kind,
			asyncDir: input.asyncDir,
			reservedAt: options.now?.() ?? Date.now(),
		};
		if (createSlot(poolDir, owner)) return handleFor(owner, input.limit, { ...options, rootDir });
	}
	throw new ActiveAsyncCapacityError(getActiveAsyncCapacitySnapshot(input.sessionId, input.limit, options));
}

export function transferActiveAsyncCapacity(
	input: { sessionId: string; limit: number | undefined; sourceRunId: string; runId: string; asyncDir: string },
	options: CapacityOptions = {},
): ActiveAsyncCapacityAdmission | undefined {
	const limit = input.limit ?? 0;
	const rootDir = options.rootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;
	const poolDir = sessionDir(input.sessionId, rootDir);
	for (const dir of occupiedSlots(poolDir)) {
		const source = readOwner(dir);
		if (!source || source.ownerSessionId !== input.sessionId || source.runId !== input.sourceRunId) continue;
		const claimed = withSlotClaim(dir, () => {
			const current = matchingOwner(dir, source);
			const status = readStatus(source.asyncDir);
			if (!current || !status || status.runId !== input.sourceRunId || status.state === "queued" || status.state === "running") {
				throw new Error(`Active async capacity source '${input.sourceRunId}' is not transferable.`);
			}
			const next: ActiveAsyncCapacityOwner = {
				...current,
				runId: input.runId,
				sourceRunId: input.sourceRunId,
				generation: current.generation + 1,
				kind: "runner",
				asyncDir: input.asyncDir,
				reservedAt: options.now?.() ?? Date.now(),
			};
			delete next.runnerProcessInstanceId;
			delete next.runnerStartedAt;
			writePrivateAtomicJson(path.join(dir, "owner.json"), next);
			return handleFor(next, limit, { ...options, rootDir }, current);
		});
		if (!claimed.acquired) throw new Error(`Active async capacity transfer is already in progress for run '${input.sourceRunId}'.`);
		return claimed.value;
	}
	return acquireActiveAsyncCapacity({ sessionId: input.sessionId, limit: input.limit, runId: input.runId, kind: "runner", asyncDir: input.asyncDir }, options);
}

/**
 * The cross-extension re-rank channel. The work-control layer owns the pile, so it writes the pile
 * item and then emits this with the run's new rank and blockers; the queue never reads the pile.
 */
export const CAPACITY_QUEUE_RANK_EVENT = "pi-subagents:capacity-queue-rank:v1";

export interface ActiveAsyncCapacityQueueRankUpdate {
	sessionId: string;
	ranks: Array<{ runId: string; rank?: string; blockedBy?: readonly string[] }>;
}

function parseQueueRankUpdate(value: unknown): ActiveAsyncCapacityQueueRankUpdate | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const update = value as Partial<ActiveAsyncCapacityQueueRankUpdate>;
	if (typeof update.sessionId !== "string" || !update.sessionId || !Array.isArray(update.ranks)) return undefined;
	const ranks: ActiveAsyncCapacityQueueRankUpdate["ranks"] = [];
	for (const raw of update.ranks) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const item = raw as { runId?: unknown; rank?: unknown; blockedBy?: unknown };
		if (typeof item.runId !== "string" || !item.runId) return undefined;
		if (item.rank !== undefined && typeof item.rank !== "string") return undefined;
		if (item.blockedBy !== undefined && !(Array.isArray(item.blockedBy) && item.blockedBy.every((blocker) => typeof blocker === "string"))) return undefined;
		ranks.push({
			runId: item.runId,
			...(item.rank === undefined ? {} : { rank: item.rank }),
			...(item.blockedBy === undefined ? {} : { blockedBy: item.blockedBy as string[] }),
		});
	}
	return { sessionId: update.sessionId, ranks };
}

/**
 * Apply one re-rank: write the update's rank and blockers through to the queued entries, then
 * report how many entries changed. A malformed update is reported and ignored, never trusted.
 */
export function applyActiveAsyncCapacityQueueRankUpdate(
	update: unknown,
	options: Pick<CapacityOptions, "rootDir"> = {},
): number {
	const parsed = parseQueueRankUpdate(update);
	if (!parsed) {
		console.error("Ignoring a malformed capacity queue rank update.");
		return 0;
	}
	const ranks = new Map(parsed.ranks.map((entry) => [entry.runId, entry]));
	const previous = queueRankSource;
	setActiveAsyncCapacityQueueRankSource({ rankFor: (runId) => ranks.get(runId) });
	try {
		return refreshActiveAsyncCapacityQueueRank(parsed.sessionId, options);
	} finally {
		setActiveAsyncCapacityQueueRankSource(previous);
	}
}
