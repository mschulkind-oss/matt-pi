import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, mock } from "node:test";
import {
	acquireActiveAsyncCapacity,
	activeAsyncCapacitySessionKey,
	ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE,
	applyActiveAsyncCapacityQueueRankUpdate,
	getActiveAsyncCapacitySnapshot,
	listActiveAsyncCapacityQueue,
	pumpActiveAsyncCapacityQueue,
	removeActiveAsyncCapacityQueueEntry,
	refreshActiveAsyncCapacityQueueRank,
	registerQueuedActiveAsyncCapacityLaunch,
	setActiveAsyncCapacityQueueRankSource,
	type ActiveAsyncCapacityHandle,
	type QueueBlockerState,
} from "../../src/runs/background/active-async-capacity.ts";
import { compareQueueEntries, compareRanks, effectiveRanks, isValidRank, QUEUE_RANK_DIGITS, rankBetween } from "../../src/runs/background/queue-rank.ts";

const SESSION = "session-rank";

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "capacity-queue-rank-"));
}

function queueDirForTest(rootDir: string, sessionId = SESSION): string {
	return path.join(rootDir, activeAsyncCapacitySessionKey(sessionId), "queue");
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value));
}

/** A queued entry written straight to disk, so a test can control rank, order and blockers. */
function writeEntry(
	rootDir: string,
	entry: { runId: string; enqueuedAt: number; seq: number; rank?: string; blockedBy?: string[]; state?: string },
): void {
	const asyncDir = path.join(rootDir, "runs", entry.runId);
	writeJson(path.join(asyncDir, "status.json"), {
		runId: entry.runId,
		sessionId: SESSION,
		mode: "single",
		state: entry.state ?? "queued",
		queuedFor: "capacity",
		startedAt: entry.enqueuedAt,
		lastUpdate: entry.enqueuedAt,
	});
	writeJson(path.join(queueDirForTest(rootDir), `${String(entry.enqueuedAt).padStart(16, "0")}-${String(entry.seq).padStart(8, "0")}.json`), {
		version: 1,
		runId: entry.runId,
		asyncDir,
		sessionId: SESSION,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(entry.rank === undefined ? {} : { rank: entry.rank }),
		...(entry.blockedBy === undefined ? {} : { blockedBy: entry.blockedBy }),
	});
}

function slotOf(admission: unknown): ActiveAsyncCapacityHandle {
	return admission as ActiveAsyncCapacityHandle;
}

function occupy(rootDir: string, runId = "occupant"): ActiveAsyncCapacityHandle {
	const admission = acquireActiveAsyncCapacity(
		{ sessionId: SESSION, limit: 1, runId, kind: "runner", asyncDir: path.join(rootDir, "runs", runId) },
		{ rootDir },
	);
	return slotOf(admission);
}

function launchesFor(runIds: readonly string[]): string[] {
	const launched: string[] = [];
	for (const runId of runIds) {
		registerQueuedActiveAsyncCapacityLaunch({
			runId,
			sessionId: SESSION,
			launch: () => { launched.push(runId); },
		});
	}
	return launched;
}

/** The pile's alphabet, copied literally from `PILE_RANK_DIGITS` in work-control.ts. */
const PILE_RANK_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

describe("queue rank keys", () => {
	it("compares as plain strings, never by locale", () => {
		assert.equal(compareRanks("a", "b"), -1);
		assert.equal(compareRanks("b", "a"), 1);
		assert.equal(compareRanks("a", "a"), 0);
		assert.equal(compareRanks("9", "a"), -1, "the alphabet's order is UTF-16 order: digits before letters");
	});

	it("always finds a key strictly between two ranks", () => {
		const pairs: Array<[string, string]> = [["a", "b"], ["a", "am"], ["0", "1"], ["a", "a1"], ["v", "w"], ["zz", "zzz"]];
		for (const [lower, upper] of pairs) {
			const between = rankBetween(lower, upper);
			assert.equal(compareRanks(lower, between), -1, `${lower} < ${between}`);
			assert.equal(compareRanks(between, upper), -1, `${between} < ${upper}`);
		}
	});

	it("uses the pile's alphabet verbatim, so the pile can parse every token it produces", () => {
		assert.equal(QUEUE_RANK_DIGITS, PILE_RANK_DIGITS, "the queue's alphabet is the pile's, character for character");
		assert.equal(isValidRank("A"), false, "uppercase is not a key: the pile's alphabet is lowercase only");
		const gaps: Array<[string | undefined, string | undefined]> = [
			[undefined, undefined], [undefined, "a"], ["a", "b"], ["a"], ["z"], ["zz", "zzz"], ["a", "am"], ["0", "1"],
		];
		for (const digit of PILE_RANK_DIGITS) {
			if (digit !== "0") gaps.push([undefined, digit]);
			gaps.push([digit, undefined], [digit, `${digit}1`], [digit, `${digit}m`], [digit, `${digit}z`]);
		}
		for (let index = 0; index < PILE_RANK_DIGITS.length - 1; index++) {
			gaps.push([PILE_RANK_DIGITS[index]!, PILE_RANK_DIGITS[index + 1]!]);
		}
		for (const [lower, upper] of gaps) {
			const between = rankBetween(lower, upper);
			const where = `${JSON.stringify(lower)}..${JSON.stringify(upper)} -> ${JSON.stringify(between)}`;
			assert.equal([...between].every((character) => PILE_RANK_DIGITS.includes(character)), true, `${where} is a pile token`);
			if (lower !== undefined) assert.equal(compareRanks(lower, between), -1, where);
			if (upper !== undefined) assert.equal(compareRanks(between, upper), -1, where);
		}
	});

	it("appends above the last rank and prepends below the first", () => {
		assert.equal(rankBetween(), "m", "an empty queue starts on the pile's middle digit");
		assert.equal(rankBetween(undefined, "a"), "5", "prepending halves the head digit, as the pile does");
		assert.equal(rankBetween("a", "b"), "am", "adjacent heads step above the lower one, as the pile does");
		assert.equal(compareRanks(rankBetween("a"), "a"), 1);
		assert.equal(compareRanks(rankBetween(undefined, "a"), "a"), -1);
		assert.equal(rankBetween(), rankBetween());
	});

	it("refuses ranks that are not keys and bounds that are out of order", () => {
		assert.throws(() => rankBetween("a", "a"), /between 'a' and itself/);
		assert.throws(() => rankBetween("b", "a"), /out of order/);
		assert.throws(() => rankBetween("!", "a"), /Invalid lower queue rank/);
		assert.throws(() => rankBetween("A", "b"), /Invalid lower queue rank/, "uppercase is outside the pile's alphabet");
		assert.throws(() => rankBetween("a", "a0"), /nothing sorts between them/, "adjacent keys have no room between them");
	});
});

describe("queue selection", () => {
	it("orders by rank, then FIFO, then run id", () => {
		const entries = [
			{ runId: "later", rank: "b", enqueuedAt: 1, seq: 0 },
			{ runId: "first", rank: "a", enqueuedAt: 9, seq: 3 },
			{ runId: "fifo-earlier", rank: "b", enqueuedAt: 0, seq: 0 },
			{ runId: "fifo-later", rank: "b", enqueuedAt: 1, seq: 1 },
			{ runId: "same", rank: "b", enqueuedAt: 1, seq: 1 },
		];
		assert.deepEqual(
			[...entries].sort((left, right) => compareQueueEntries(left, right)).map((entry) => entry.runId),
			["first", "fifo-earlier", "later", "fifo-later", "same"],
		);
	});

	it("lends a dependant's rank to its blocker, transitively, and never demotes anything else", () => {
		// c waits on b, b waits on a: a is the deepest blocker and inherits c's best rank.
		const entries = [
			{ runId: "a", rank: "y", enqueuedAt: 0, seq: 0, blockedBy: [] },
			{ runId: "b", rank: "x", enqueuedAt: 1, seq: 1, blockedBy: ["a"] },
			{ runId: "c", rank: "a", enqueuedAt: 2, seq: 2, blockedBy: ["b"] },
			{ runId: "unrelated", rank: "m", enqueuedAt: 3, seq: 3 },
		];
		const { ranks, cycles } = effectiveRanks(entries);
		assert.deepEqual(cycles, []);
		assert.equal(ranks.get("a")!.rank, "a", "the deepest blocker inherits the best dependant rank");
		assert.equal(ranks.get("a")!.lent, true);
		assert.equal(ranks.get("b")!.rank, "a");
		assert.equal(ranks.get("c")!.rank, "a");
		assert.equal(ranks.get("unrelated")!.rank, "m", "an unrelated entry keeps its own rank");
		assert.equal(ranks.get("unrelated")!.lent, false);
	});

	it("reports a dependency cycle instead of ordering it", () => {
		const entries = [
			{ runId: "a", rank: "a", enqueuedAt: 0, seq: 0, blockedBy: ["b"] },
			{ runId: "b", rank: "b", enqueuedAt: 1, seq: 1, blockedBy: ["a"] },
			{ runId: "outside", rank: "c", enqueuedAt: 2, seq: 2, blockedBy: ["a"] },
		];
		const { ranks, cycles } = effectiveRanks(entries);
		assert.deepEqual(cycles.sort(), ["a", "b"]);
		assert.equal(ranks.get("a")!.cycle, true);
		assert.equal(ranks.get("b")!.cycle, true);
		assert.equal(ranks.get("outside")!.cycle, false, "a dependant of a cycle is not itself on the cycle");
	});
});

describe("capacity queue selection", () => {
	it("launches the better rank before an earlier enqueue", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "early-low", enqueuedAt: 100, seq: 0, rank: "z" });
			writeEntry(rootDir, { runId: "late-high", enqueuedAt: 200, seq: 1, rank: "a" });
			const launched = launchesFor(["early-low", "late-high"]);
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["late-high"]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("keeps FIFO inside one rank", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "second", enqueuedAt: 200, seq: 1, rank: "m" });
			writeEntry(rootDir, { runId: "first", enqueuedAt: 100, seq: 0, rank: "m" });
			const launched = launchesFor(["first", "second"]);
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["first"]);
			assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir }).map((entry) => entry.runId), ["second"]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("skips a blocked head without removing it or reordering the rest", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "blocked", enqueuedAt: 100, seq: 0, rank: "a", blockedBy: ["running-blocker"] });
			writeEntry(rootDir, { runId: "runnable", enqueuedAt: 200, seq: 1, rank: "b" });
			writeEntry(rootDir, { runId: "also-runnable", enqueuedAt: 300, seq: 2, rank: "c" });
			const launched = launchesFor(["blocked", "runnable", "also-runnable"]);
			const blockerState = (runId: string): QueueBlockerState => runId === "running-blocker" ? "active" : "missing";
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2, blockerState }), 2);
			assert.deepEqual(launched, ["runnable", "also-runnable"], "the blocked head is skipped, the rest keep their order");
			assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir }).map((entry) => entry.runId), ["blocked"], "the blocked entry stays on disk");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reports a blocked entry as blocked, names its blocker, and clears when the blocker is terminal", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "A", enqueuedAt: 100, seq: 0 });
			writeEntry(rootDir, { runId: "B", enqueuedAt: 200, seq: 1, blockedBy: ["A"] });
			const blocked = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir });
			assert.deepEqual(blocked.queuedEntries?.map((entry) => ({ runId: entry.runId, state: entry.state, position: entry.position, blockedBy: entry.blockedBy })), [
				{ runId: "A", state: "queued", position: 1, blockedBy: undefined },
				{ runId: "B", state: "blocked", position: 0, blockedBy: ["A"] },
			], "the dependant is blocked with its named blocker and has no launch position");
			const entryA = listActiveAsyncCapacityQueue(SESSION, { rootDir }).find((entry) => entry.runId === "A");
			assert.ok(entryA);
			removeActiveAsyncCapacityQueueEntry(entryA, { rootDir });
			const cleared = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir, blockerState: () => "terminal" });
			assert.deepEqual(cleared.queuedEntries?.map((entry) => ({ runId: entry.runId, state: entry.state, position: entry.position, blockedBy: entry.blockedBy })), [
				{ runId: "B", state: "queued", position: 1, blockedBy: undefined },
			], "a terminal blocker outside the queue clears the state and restores the position");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("launches a blocker ahead of the dependant that lent it the rank", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "blocker", enqueuedAt: 100, seq: 0, rank: "z" });
			writeEntry(rootDir, { runId: "dependant", enqueuedAt: 200, seq: 1, rank: "a", blockedBy: ["blocker"] });
			writeEntry(rootDir, { runId: "unrelated", enqueuedAt: 300, seq: 2, rank: "m" });
			const launched = launchesFor(["blocker", "dependant", "unrelated"]);
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 2);
			assert.deepEqual(launched, ["blocker", "unrelated"], "the blocker goes first and the dependant waits for it");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("projects a dependency cycle as queued with no position, never as blocked", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "A", enqueuedAt: 100, seq: 0, blockedBy: ["B"] });
			writeEntry(rootDir, { runId: "B", enqueuedAt: 200, seq: 1, blockedBy: ["A"] });
			const snapshot = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir });
			assert.deepEqual(snapshot.queuedEntries?.map((entry) => ({ runId: entry.runId, state: entry.state, position: entry.position, blockedBy: entry.blockedBy })), [
				{ runId: "A", state: "queued", position: 0, blockedBy: undefined },
				{ runId: "B", state: "queued", position: 0, blockedBy: undefined },
			], "no blocker of a cycle ever becomes terminal, so the row stays queued and names no blocker");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("never launches a cyclic entry, and retires the whole cycle with its reason", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "a", enqueuedAt: 100, seq: 0, rank: "a", blockedBy: ["b"] });
			writeEntry(rootDir, { runId: "b", enqueuedAt: 200, seq: 1, rank: "b", blockedBy: ["a"] });
			const launched = launchesFor(["a", "b"]);
			const errors: string[] = [];
			const error = mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
			try {
				assert.equal(slotOf(occupant).rollback(), true);
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 0);
			} finally {
				error.mock.restore();
			}
			assert.deepEqual(launched, []);
			assert.equal(errors.some((line) => line.includes("dependency cycle (a -> b -> a)")), true);
			assert.equal(errors.filter((line) => line.includes("(dependency-cycle)")).length, 2, "each member is reported, not just the first");
			for (const runId of ["a", "b"]) {
				const status = JSON.parse(fs.readFileSync(path.join(rootDir, "runs", runId, "status.json"), "utf-8"));
				assert.equal(status.state, "failed");
				assert.match(status.error, /is on a dependency cycle \(a -> b -> a\)/);
			}
			assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir }), [], "the cycle is retired as a set, so no half-cycle is left for the next pump");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retires an entry whose blocker has no run record, with a written reason", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "orphan", enqueuedAt: 100, seq: 0, rank: "a", blockedBy: ["ghost"] });
			const blockerState = (): QueueBlockerState => "missing";
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1, blockerState }), 0);
			const status = JSON.parse(fs.readFileSync(path.join(rootDir, "runs", "orphan", "status.json"), "utf-8"));
			assert.equal(status.state, "failed");
			assert.match(status.error, /no run record/);
			assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir }), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("treats an unranked entry as unranked: it sorts last and reports no rank", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "unranked", enqueuedAt: 100, seq: 0 });
			writeEntry(rootDir, { runId: "ranked", enqueuedAt: 200, seq: 1, rank: "zz" });
			const launched = launchesFor(["unranked", "ranked"]);
			const snapshot = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir });
			assert.deepEqual(snapshot.queuedEntries?.map((entry) => [entry.runId, entry.rank, entry.position]), [
				["ranked", "zz", 1],
				["unranked", undefined, 2],
			]);
			assert.equal(snapshot.queued, 2);
			for (const ranked of ["0", "m", "z", "zm", "zz", "zzz"]) {
				assert.equal(compareQueueEntries({ runId: "unranked", enqueuedAt: 0, seq: 0 }, { runId: "ranked", rank: ranked, enqueuedAt: 9, seq: 9 }), 1, `an unranked entry sorts after rank '${ranked}'`);
				assert.equal(compareQueueEntries({ runId: "ranked", rank: ranked, enqueuedAt: 9, seq: 9 }, { runId: "unranked", enqueuedAt: 0, seq: 0 }), -1, `rank '${ranked}' sorts before an unranked entry`);
			}
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["ranked"]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reports position, rank and wait, and the position changes on a re-rank", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "a", enqueuedAt: 100, seq: 0, rank: "a" });
			writeEntry(rootDir, { runId: "b", enqueuedAt: 200, seq: 1, rank: "b" });
			const before = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir, now: () => 1_000 });
			assert.deepEqual(before.queuedEntries?.map((entry) => [entry.runId, entry.position, entry.rank]), [["a", 1, "a"], ["b", 2, "b"]]);
			assert.equal(before.queuedEntries?.[0]?.waitedMs, 900, "wait is measured from enqueuedAt");
			applyActiveAsyncCapacityQueueRankUpdate({ sessionId: SESSION, ranks: [{ runId: "b", rank: "0" }] }, { rootDir });
			const after = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir, now: () => 1_000 });
			assert.deepEqual(after.queuedEntries?.map((entry) => [entry.runId, entry.position, entry.rank]), [["b", 1, "0"], ["a", 2, "a"]]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reports the rank an unranked entry was lent", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "blocker", enqueuedAt: 100, seq: 0 });
			writeEntry(rootDir, { runId: "dependant", enqueuedAt: 200, seq: 1, rank: "z", blockedBy: ["blocker"] });
			const snapshot = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir });
			assert.deepEqual(snapshot.queuedEntries?.map((entry) => [entry.runId, entry.rank, entry.effectiveRank]), [
				["blocker", undefined, "z"],
				["dependant", "z", undefined],
			]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("rebuilds a missing index and never trusts a stale one", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "a", enqueuedAt: 100, seq: 0, rank: "a" });
			const index = path.join(queueDirForTest(rootDir), ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE);
			assert.equal(fs.existsSync(index), false);
			pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1 });
			assert.equal(fs.existsSync(index), true);
			const parsed = JSON.parse(fs.readFileSync(index, "utf-8"));
			assert.equal(parsed.version, 1);
			assert.equal(parsed.entries[0].runId, "a");
			// A stale index that disagrees with the directory is ignored and rewritten.
			writeJson(index, { version: 1, generation: parsed.generation, entries: [] });
			writeEntry(rootDir, { runId: "b", enqueuedAt: 200, seq: 1, rank: "b" });
			const snapshot = getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir });
			assert.deepEqual(snapshot.queuedEntries?.map((entry) => entry.runId), ["a", "b"]);
			const rewritten = JSON.parse(fs.readFileSync(index, "utf-8"));
			assert.equal(rewritten.entries.length, 2);
			assert.equal(rewritten.generation, parsed.generation + 1, "the rewrite bumps the generation");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("selects the top rank with a hundred low-rank entries queued without reading their files", () => {
		const rootDir = tempRoot();
		try {
			const occupant = occupy(rootDir);
			writeEntry(rootDir, { runId: "top", enqueuedAt: 100, seq: 0, rank: "a" });
			for (let index = 0; index < 100; index++) {
				writeEntry(rootDir, { runId: `low-${index}`, enqueuedAt: 200 + index, seq: index + 1, rank: "z" });
			}
			const launched = launchesFor(["top", ...Array.from({ length: 100 }, (_, index) => `low-${index}`)]);
			// Build the index once. Then make every low-rank entry file unparsable: only the indexed
			// path can still see them, so a per-entry parse would drop them from the queue.
			assert.equal(getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir }).queued, 101);
			for (let index = 0; index < 100; index++) {
				const file = path.join(queueDirForTest(rootDir), `${String(200 + index).padStart(16, "0")}-${String(index + 1).padStart(8, "0")}.json`);
				fs.writeFileSync(file, "{ not json");
			}
			assert.equal(slotOf(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["top"], "the top rank launches despite a hundred waiting entries");
			assert.equal(getActiveAsyncCapacitySnapshot(SESSION, 1, { rootDir }).queued, 100, "selection read the index, not one file per queued entry");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});

describe("capacity queue rank write-through", () => {
	it("rewrites a queued entry's rank in place and keeps its file name", () => {
		const rootDir = tempRoot();
		try {
			occupy(rootDir);
			writeEntry(rootDir, { runId: "a", enqueuedAt: 100, seq: 0 });
			const dir = queueDirForTest(rootDir);
			const namesBefore = fs.readdirSync(dir).filter((name) => name !== ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE);
			setActiveAsyncCapacityQueueRankSource({ rankFor: (runId) => runId === "a" ? { rank: "c" } : undefined });
			try {
				assert.equal(refreshActiveAsyncCapacityQueueRank(SESSION, { rootDir }), 1);
			} finally {
				setActiveAsyncCapacityQueueRankSource(undefined);
			}
			assert.deepEqual(fs.readdirSync(dir).filter((name) => name !== ACTIVE_ASYNC_CAPACITY_QUEUE_INDEX_FILE), namesBefore, "the entry keeps its name");
			assert.equal(listActiveAsyncCapacityQueue(SESSION, { rootDir })[0]?.rank, "c");
			assert.equal(refreshActiveAsyncCapacityQueueRank(SESSION, { rootDir }), 0, "without a source nothing is rewritten");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});
