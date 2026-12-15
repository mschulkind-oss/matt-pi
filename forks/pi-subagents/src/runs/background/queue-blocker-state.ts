/**
 * What an after-edge actually waits for: the blocker's own `status.json`, and a terminal state in
 * it that a process proof backs.
 *
 * The board is not a second source — a board row is a projection of this same file — and neither is
 * in-memory job state, which is empty in a fresh process and would read a live blocker as `missing`
 * after a restore. The lookup here is durable for exactly that reason.
 *
 * Two durable markers answer for a run the row cannot: `process-terminal.json` says the process
 * ended (or, `not-started`, that no process ever existed), and the terminal-run index says the run
 * ended when its whole directory was cleaned up after delivery. `missing` is reserved for a run with
 * none of the three — no row, no marker, no queue entry — because it is the one state an edge can
 * never leave.
 *
 * A terminal row whose process is not proven gone reads `active`, so the dependant keeps waiting.
 * That is the case this module exists for: three production runs were reaped as orphans while their
 * processes were alive, and under a bare row reading the reaper's `failed` write unblocked the
 * dependant at the instant it was written, while the blocker still held the shared resource the
 * edge exists to serialize. Nothing errors in that failure, which is why it is the one to prevent.
 *
 * The cost is the opposite case: a blocker that is dead and cannot be proven dead keeps its
 * dependant waiting. That direction is the correct one — a visible wait is recoverable, a silent
 * unblock is not — and the wait is visible because the queue snapshot names the blocker.
 */
import { DIRS } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import {
	ACTIVE_ASYNC_CAPACITY_DIR,
	inspectActiveAsyncCapacityOwner,
	type ActiveAsyncCapacityQueueBlockerStateSource,
	type QueueBlockerState,
} from "./active-async-capacity.ts";
import { readProcessTerminal } from "./process-terminal.ts";
import { observeRunnerLease } from "./runner-lease.ts";
import { resolveSubagentRunId } from "./run-id-resolver.ts";
import { hasTerminalRunIndexMarker } from "./terminal-run-index.ts";
import type { PidLiveness } from "./stale-run-reconciler.ts";
import { isTerminalAsyncState } from "./active-run-index.ts";

export interface ActiveAsyncCapacityBlockerStateOptions {
	/** Root of the async run directories, where a blocker's own row lives. */
	asyncDirRoot?: string;
	resultsDir?: string;
	/** Root of the capacity slot directories, for the release proof. */
	capacityRootDir?: string;
	/** The capacity layer's own abandoned-slot bound, forwarded to its release verdict. */
	abandonedSlotReleaseAfterMs?: number | false;
	/** Forwarded to the capacity release verdict; the default probes the recorded runner pid. */
	pidLiveness?: (pid: number) => PidLiveness;
}

/** Where a run id's durable record is, and what the absence of one means. */
type BlockerLocation =
	/** A run directory holding the blocker's own row. */
	| { kind: "run"; asyncDir: string }
	/** A delivered result with no run directory left: the row this edge reads is gone. */
	| { kind: "row-less" }
	/** No durable record at all. */
	| { kind: "absent" }
	/** The lookup itself could not answer; that is not proof of anything. */
	| { kind: "unresolved" };

/**
 * `status.json` states a process proof may back. `observed` is a matching process-terminal record;
 * `not-started` is a runner that never started, so there is no process to be alive.
 */
function proofOfGone(asyncDir: string, runId: string): boolean {
	const proof = readProcessTerminal(asyncDir, { runId });
	return proof?.state === "observed" || proof?.state === "not-started";
}

/**
 * Whether the blocker's process is gone, by the capacity layer's own proofs in its own order.
 * Nothing new is invented for liveness: a second source of capacity truth is a second source of
 * liveness truth, and the two would disagree.
 */
function processGone(
	asyncDir: string,
	runId: string,
	options: ActiveAsyncCapacityBlockerStateOptions,
	capacityRootDir: string,
): boolean {
	if (proofOfGone(asyncDir, runId)) return true;
	// Only `free` is evidence that no process holds the lease; a held lease is a live holder, and
	// every other answer means "cannot prove the holder is gone".
	const lease = observeRunnerLease(asyncDir);
	if (lease === "held") return false;
	if (lease === "free") return true;
	// The release verdict carries the abandoned-slot bound and its named reason, so the proof that
	// lets a dead slot go is the same proof that lets a dependant start.
	const inspection = inspectActiveAsyncCapacityOwner({ runId, asyncDir }, {
		rootDir: capacityRootDir,
		...(options.abandonedSlotReleaseAfterMs === undefined ? {} : { abandonedSlotReleaseAfterMs: options.abandonedSlotReleaseAfterMs }),
		...(options.pidLiveness === undefined ? {} : { pidLiveness: options.pidLiveness }),
	});
	return inspection.release.state === "releasable";
}

/**
 * The production resolver: a blocker's state read from its own durable record, never from this
 * process's job maps, so a restart cannot destroy a correct edge.
 */
export function createActiveAsyncCapacityBlockerState(
	options: ActiveAsyncCapacityBlockerStateOptions = {},
): ActiveAsyncCapacityQueueBlockerStateSource {
	const asyncDirRoot = options.asyncDirRoot ?? DIRS.async;
	const resultsDir = options.resultsDir ?? DIRS.results;
	const capacityRootDir = options.capacityRootDir ?? ACTIVE_ASYNC_CAPACITY_DIR;

	const locate = (runId: string): BlockerLocation => {
		let resolved: ReturnType<typeof resolveSubagentRunId>;
		try {
			resolved = resolveSubagentRunId(runId, { asyncDirRoot, resultsDir });
		} catch {
			return { kind: "unresolved" };
		}
		if (resolved?.kind !== "async") return { kind: "absent" };
		return resolved.location.asyncDir === null || resolved.location.asyncDir === undefined
			? { kind: "row-less" }
			: { kind: "run", asyncDir: resolved.location.asyncDir };
	};

	/**
	 * A run with no status row: gone when the terminal index holds its marker, and `missing` only when
	 * neither the row nor the marker exists. A delivered run's directory is cleaned up and its row
	 * with it, and reading that as `missing` retired a dependant of a run that had already finished.
	 */
	const endedWithoutRow = (runId: string): QueueBlockerState => {
		try {
			return hasTerminalRunIndexMarker(asyncDirRoot, runId) ? "terminal" : "missing";
		} catch {
			// An index that cannot be read proves nothing, so the dependant keeps waiting rather than
			// being retired on an unanswered question.
			return "active";
		}
	};

	return {
		blockerState(runId: string): QueueBlockerState {
			const location = locate(runId);
			// An answer the lookup could not give is not a missing run: fail closed, and the edge waits.
			if (location.kind === "unresolved") return "active";
			if (location.kind !== "run") return endedWithoutRow(runId);
			const status = readStatus(location.asyncDir);
			if (!status) return endedWithoutRow(runId);
			// `queued` has not run, `running` is running, and `paused` is resumable, so none of the
			// three is a state a process proof could make terminal.
			if (!isTerminalAsyncState(status.state)) return "active";
			return processGone(location.asyncDir, runId, options, capacityRootDir) ? "terminal" : "active";
		},
	};
}
