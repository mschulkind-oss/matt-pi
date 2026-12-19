/**
 * Selection order for the active-async capacity queue.
 *
 * Priority is a sparse ordering rank: an opaque token the caller assigns, comparable as a plain
 * string and insertable between any two existing ranks without renumbering. There is no class set
 * and no aging — a low rank waits as long as capacity says it waits.
 *
 * Comparison is plain `<` / `>` over UTF-16 code units. That order is total and locale
 * independent; `localeCompare` is never used because its result depends on the host's locale.
 */

/**
 * Ordered key alphabet: the pile's, verbatim (`PILE_RANK_DIGITS` in `work-control.ts`). The pile is
 * authoritative for ranks and refuses any token outside this alphabet, so the queue must not be
 * able to produce one: lowercase only, 36 characters. The character order here is the order string
 * comparison uses.
 */
export const QUEUE_RANK_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * The middle digit, matching the pile's `PILE_RANK_START`: the rank of an entry on an empty queue,
 * and the digit every generated rank leaves room under and over.
 */
const QUEUE_RANK_START = "m";

const DIGIT_INDEX = new Map([...QUEUE_RANK_DIGITS].map((digit, index) => [digit, index]));

/** A rank is a non-empty string over the key alphabet. */
export function isValidRank(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0) return false;
	for (const character of value) {
		if (!DIGIT_INDEX.has(character)) return false;
	}
	return true;
}

/** Total order over ranks: -1 when `left` sorts first, 1 when it sorts last, 0 when equal. */
export function compareRanks(left: string, right: string): number {
	if (left === right) return 0;
	return left < right ? -1 : 1;
}

function digitAt(rank: string, index: number): number {
	const digit = DIGIT_INDEX.get(rank[index] ?? "");
	if (digit === undefined) throw new Error(`Invalid queue rank '${rank}': unexpected character at ${index}.`);
	return digit;
}

/** The smallest rank strictly above `rank`, with room left on both sides of it. */
function rankAbove(rank: string): string {
	return `${rank}${QUEUE_RANK_START}`;
}

/** A rank strictly below `rank`, with room left on both sides of it. */
function rankBelow(rank: string): string {
	const head = digitAt(rank, 0);
	if (head > 1) return QUEUE_RANK_DIGITS[Math.floor(head / 2)]!;
	if (head === 1) return `${QUEUE_RANK_DIGITS[0]}${QUEUE_RANK_START}`;
	if (rank.length === 1) throw new Error("Cannot rank below '0': the key alphabet has no smaller leading digit.");
	return `${QUEUE_RANK_DIGITS[0]}${rankBelow(rank.slice(1))}`;
}

/**
 * A rank strictly between `lower` and `upper`; an absent bound means "no bound on that side", so
 * `rankBetween(lastRank)` appends past the end and `rankBetween(undefined, firstRank)` prepends.
 */
export function rankBetween(lower?: string, upper?: string): string {
	if (lower !== undefined && !isValidRank(lower)) throw new Error(`Invalid lower queue rank '${lower}'.`);
	if (upper !== undefined && !isValidRank(upper)) throw new Error(`Invalid upper queue rank '${upper}'.`);
	if (lower === undefined && upper === undefined) return QUEUE_RANK_START;
	if (lower === undefined) return rankBelow(upper!);
	if (upper === undefined) return rankAbove(lower);
	const order = compareRanks(lower, upper);
	if (order === 0) throw new Error(`Cannot rank between '${lower}' and itself.`);
	if (order > 0) throw new Error(`Queue ranks are out of order: '${lower}' does not sort before '${upper}'.`);
	if (upper.startsWith(lower)) {
		const rest = upper.slice(lower.length);
		// `rest` starting at "0" is the smallest key with that prefix, so the gap is empty.
		if (rest === QUEUE_RANK_DIGITS[0]) throw new Error(`Cannot rank between '${lower}' and '${upper}': nothing sorts between them.`);
		return `${lower}${rankBelow(rest)}`;
	}
	let shared = 0;
	while (shared < lower.length && lower[shared] === upper[shared]) shared++;
	const lowDigit = digitAt(lower, shared);
	const highDigit = digitAt(upper, shared);
	const prefix = lower.slice(0, shared);
	if (highDigit - lowDigit > 1) return `${prefix}${QUEUE_RANK_DIGITS[Math.floor((lowDigit + highDigit) / 2)]!}`;
	// Adjacent digits leave no room at this position: step above `lower` itself, which leaves room
	// on both sides of the new key.
	return rankAbove(lower);
}

/** The fields selection needs from one queue entry. */
export interface QueueRankEntry {
	runId: string;
	/** Declared rank; absent means the caller never ranked the entry. */
	rank?: string;
	/** Run ids this entry waits on. */
	blockedBy?: readonly string[];
	enqueuedAt: number;
	seq: number;
}

/**
 * Selection order: rank, then FIFO (`enqueuedAt`, `seq`), then `runId` as the final strict
 * tiebreak so two entries can never compare equal and shuffle between pumps.
 */
export function compareQueueEntries(
	left: QueueRankEntry,
	right: QueueRankEntry,
	effective?: ReadonlyMap<string, QueueEntryRank>,
): number {
	const leftRanking = effective?.get(left.runId);
	const rightRanking = effective?.get(right.runId);
	const leftRank = leftRanking ? leftRanking.rank : left.rank;
	const rightRank = rightRanking ? rightRanking.rank : right.rank;
	if (leftRank === undefined || rightRank === undefined) {
		// Unranked is its own bucket: it sorts after every ranked entry, however deep the rank, and
		// two unranked entries fall through to FIFO. A sentinel string cannot express that, because
		// any token can be out-sorted by one that extends it.
		if (leftRank !== rightRank) return leftRank === undefined ? 1 : -1;
	} else {
		const byRank = compareRanks(leftRank, rightRank);
		if (byRank !== 0) return byRank;
	}
	if (left.enqueuedAt !== right.enqueuedAt) return left.enqueuedAt - right.enqueuedAt;
	if (left.seq !== right.seq) return left.seq - right.seq;
	return left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0;
}

export interface QueueEntryRank {
	/**
	 * The rank selection orders by; absent when the entry is unranked and inherited no rank. An
	 * unranked entry sorts after every ranked one, so a generated key can never outrank it by
	 * accident.
	 */
	rank?: string;
	/** The declared rank; absent when the entry was never ranked. */
	declaredRank?: string;
	/** True when a dependant's better rank was lent to this entry. */
	lent: boolean;
	/** True when the entry sits on a dependency cycle and can never become runnable. */
	cycle: boolean;
}

export interface EffectiveRanksResult {
	ranks: Map<string, QueueEntryRank>;
	/** Run ids on a dependency cycle, in the order they were discovered. */
	cycles: string[];
	/**
	 * Each cycle as its closing path, `[a, b, a]`: a retirement names the whole loop, and retiring
	 * members one at a time leaves a half-cycle the next pump reads as a fresh one.
	 */
	cyclePaths: string[][];
}

/**
 * The closing path of the cycle a hypothetical edge from `runId` to `blockedBy` would create, as
 * `[runId, ...members, runId]`, or undefined when it closes none. A blocker outside the queue can
 * never lead back to `runId`: nothing outside the queue waits on a run, so only queued entries can
 * be on the path. A self edge is not a cycle here — `blockedBy` naming `runId` is the caller's own
 * refusal, and reporting it as a one-member loop would name the wrong remedy.
 */
export function cycleThrough(
	entries: readonly Pick<QueueRankEntry, "runId" | "blockedBy">[],
	runId: string,
	blockedBy: readonly string[],
): string[] | undefined {
	const byRunId = new Map(entries.map((entry) => [entry.runId, entry]));
	const visited = new Set<string>();
	const walk = (current: string, path: readonly string[]): string[] | undefined => {
		if (current === runId) return [...path, runId];
		if (visited.has(current)) return undefined;
		visited.add(current);
		const entry = byRunId.get(current);
		if (!entry) return undefined;
		for (const next of entry.blockedBy ?? []) {
			const found = walk(next, [...path, current]);
			if (found) return found;
		}
		return undefined;
	};
	for (const blocker of blockedBy) {
		if (blocker === runId) continue;
		const path = walk(blocker, [runId]);
		if (path) return path;
	}
	return undefined;
}

/**
 * `eff(E) = min(rank(E), eff(D) for every D that names E in blockedBy)`.
 *
 * Lending exists only to stop priority inversion: a blocker inherits the best rank among the
 * entries that wait on it, so a dependant can never sit behind the blocker it depends on. It can
 * only promote — an entry never inherits a worse rank — so an unrelated runnable entry is never
 * demoted. Recomputed once per pump over the parsed entries, memoised, O(V+E); no cache survives
 * the call, so a restored or hand-edited entry is always read as it is on disk.
 */
export function effectiveRanks(entries: readonly QueueRankEntry[]): EffectiveRanksResult {
	const byRunId = new Map(entries.map((entry) => [entry.runId, entry]));
	const dependants = new Map<string, string[]>();
	for (const entry of entries) {
		for (const blocker of entry.blockedBy ?? []) {
			if (!byRunId.has(blocker)) continue;
			const waiting = dependants.get(blocker);
			if (waiting) waiting.push(entry.runId);
			else dependants.set(blocker, [entry.runId]);
		}
	}
	const ranks = new Map<string, QueueEntryRank>();
	const cycles: string[] = [];
	const cyclePaths: string[][] = [];
	const cycleKeys = new Set<string>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const resolve = (runId: string): string | undefined => {
		const memo = ranks.get(runId);
		if (memo) return memo.rank;
		const entry = byRunId.get(runId)!;
		const declared = entry.rank;
		if (onStack.has(runId)) {
			// A cycle cannot be ordered by lending: mark its members so the pump skips them and the
			// caller reports them. Every entry stays on disk; nothing here deletes one.
			const members = stack.slice(stack.indexOf(runId));
			// One loop is reachable from several entries, so the same member set is recorded once.
			const key = [...members].sort().join("\u0000");
			if (!cycleKeys.has(key)) {
				cycleKeys.add(key);
				cyclePaths.push([...members, runId]);
			}
			for (const member of members) {
				if (!cycles.includes(member)) cycles.push(member);
				const memberEntry = byRunId.get(member)!;
				ranks.set(member, { rank: memberEntry.rank, declaredRank: memberEntry.rank, lent: false, cycle: true });
			}
			return declared;
		}
		stack.push(runId);
		onStack.add(runId);
		let best = declared;
		for (const dependant of dependants.get(runId) ?? []) {
			const inherited = resolve(dependant);
			if (inherited !== undefined && (best === undefined || compareRanks(inherited, best) < 0)) best = inherited;
		}
		stack.pop();
		onStack.delete(runId);
		if (ranks.get(runId)?.cycle) return best;
		ranks.set(runId, {
			rank: best,
			declaredRank: entry.rank,
			lent: best !== declared,
			cycle: false,
		});
		return best;
	};
	for (const entry of entries) resolve(entry.runId);
	return { ranks, cycles, cyclePaths };
}
