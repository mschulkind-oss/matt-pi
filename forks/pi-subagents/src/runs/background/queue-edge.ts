/**
 * The after-edge of a capacity queue entry: what makes an edge legal, and what a restored entry
 * whose edge is not legal becomes.
 *
 * Two callers, one authority. A writer that can still say no (a dispatch, an enqueue, a re-rank)
 * asks `queueEdgeRefusal()` and refuses; the pump, which finds the entry already on disk, asks
 * `queueEdgeRetirements()` and retires. Neither re-derives the other's answer.
 *
 * The edge names run ids, never pile item ids: the only artifact a pump may read on its critical
 * path is a run's own status row, and the pile owns neither of the two.
 */
import { cycleThrough, effectiveRanks, type QueueRankEntry } from "./queue-rank.ts";
import type { QueueBlockerState } from "./active-async-capacity.ts";

/** The fields one edge judgement reads from a queue entry: the run and what it waits for. */
export type QueueEdgeEntry = Pick<QueueRankEntry, "runId" | "blockedBy">;

export interface QueueEdgeRefusalInput {
	/** The run that would carry the edge. */
	runId: string;
	/** The run ids it would wait for; absent or empty means no edge. */
	blockedBy?: readonly string[];
	/** The queue as it stands. Only a queued entry can be on a cycle path. */
	entries?: readonly QueueEdgeEntry[];
	/**
	 * Whether a run id has a durable run record. Absent means the caller cannot ask, so no blocker
	 * is judged unknown here; the pump's retirement is then the only judge of a missing blocker.
	 */
	blockerExists?: (runId: string) => boolean;
}

function isRunIdList(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((blocker) => typeof blocker === "string" && blocker.length > 0);
}

/**
 * Why this edge may not be written, or undefined when it may. Each refusal names the shape it
 * found, so a caller sees which remedy applies: drop the self edge, name a real blocker, or drop
 * one edge of the loop.
 *
 * The shape is checked before the three edge conditions: a `blockedBy` that is not a list of run
 * ids cannot be judged for self-reference, a missing blocker or a cycle, so it is the one refusal
 * that has to come first.
 */
export function queueEdgeRefusal(input: QueueEdgeRefusalInput): string | undefined {
	const { runId } = input;
	if (input.blockedBy === undefined) return undefined;
	if (!isRunIdList(input.blockedBy)) return `run '${runId}' was given a blockedBy that is not a list of run ids`;
	const blockedBy = input.blockedBy;
	if (blockedBy.length === 0) return undefined;
	if (blockedBy.includes(runId)) return `run '${runId}' cannot wait for itself: blockedBy names its own run id`;
	const queued = new Set((input.entries ?? []).map((entry) => entry.runId));
	const blockerExists = input.blockerExists;
	const unknown = blockerExists === undefined
		? undefined
		: blockedBy.find((blocker) => !queued.has(blocker) && !blockerExists(blocker));
	if (unknown !== undefined) return `run '${runId}' waits for '${unknown}', which has no run record and no queue entry`;
	const cycle = cycleThrough(input.entries ?? [], runId, blockedBy);
	if (cycle) return `run '${runId}' would close a dependency cycle (${cycle.join(" -> ")})`;
	return undefined;
}

/** What makes a restored entry's edge hopeless, one kind per bad shape. */
export type QueueEdgeRetirementKind = "self-reference" | "dependency-cycle" | "unknown-blocker";

/**
 * One entry the pump must retire, with the reason written to its row and reported on the console.
 * The pump removes the entry; nothing here touches disk.
 */
export interface QueueEdgeRetirement {
	runId: string;
	kind: QueueEdgeRetirementKind;
	reason: string;
}

export interface QueueEdgeRetirementOptions {
	/**
	 * Resolve a blocker's own run state. Without it no blocker is judged missing, because a blocker
	 * that cannot be proved gone is treated as alive and its dependant keeps waiting.
	 */
	blockerState?: (runId: string) => QueueBlockerState;
}

// The reason is written to the run's own row, so the row names the run and the text names the
// shape. The cycle text is deliberately identical for every member: it is one reason for one loop.
function selfReferenceReason(runId: string): string {
	return `Capacity queue entry waits for itself (blockedBy names run '${runId}'); a self-referential edge can never clear. Relaunch it without the edge.`;
}

function cycleReason(path: readonly string[]): string {
	return `Capacity queue entry is on a dependency cycle (${path.join(" -> ")}) and can never become runnable. Relaunch it with one edge of the cycle dropped.`;
}

function unknownBlockerReason(blocker: string): string {
	return `Capacity queue entry waited on run '${blocker}', which has no run record; the blocker can never reach a terminal state. Relaunch the run.`;
}

/**
 * The entries a pump must retire because their edge can never clear, each with a named reason.
 *
 * A self edge is judged before the cycle it also appears as, so its reason names the remedy that
 * applies rather than a one-member loop. A cycle is retired as a set — every member carries the
 * same reason naming the whole path — because retiring one member leaves a half-cycle the next
 * pump reads as a fresh one. A dependant of a cycle member is not retired: the retirement writes the
 * terminal proof its blocker's edge needs, so the dependant runs, and one broken entry must fail
 * once, not cascade.
 *
 * A blocker that holds a queue entry is never judged missing: it has not run yet, and the queue is
 * the only place that knows it.
 */
export function queueEdgeRetirements(
	entries: readonly QueueRankEntry[],
	options: QueueEdgeRetirementOptions = {},
): QueueEdgeRetirement[] {
	const queued = new Set(entries.map((entry) => entry.runId));
	const { cyclePaths } = effectiveRanks(entries);
	const pathFor = new Map<string, readonly string[]>();
	for (const path of cyclePaths) {
		// The closing repeat names no extra member.
		for (const member of path.slice(0, -1)) {
			if (!pathFor.has(member)) pathFor.set(member, path);
		}
	}
	const retirements: QueueEdgeRetirement[] = [];
	for (const entry of entries) {
		if (entry.blockedBy?.includes(entry.runId)) {
			retirements.push({ runId: entry.runId, kind: "self-reference", reason: selfReferenceReason(entry.runId) });
			continue;
		}
		const path = pathFor.get(entry.runId);
		if (path) {
			retirements.push({ runId: entry.runId, kind: "dependency-cycle", reason: cycleReason(path) });
			continue;
		}
		const missing = (entry.blockedBy ?? []).find((blocker) => !queued.has(blocker) && options.blockerState?.(blocker) === "missing");
		if (missing !== undefined) {
			retirements.push({ runId: entry.runId, kind: "unknown-blocker", reason: unknownBlockerReason(missing) });
		}
	}
	return retirements;
}
