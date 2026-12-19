import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, mock } from "node:test";
import {
	activeAsyncCapacitySessionKey,
	getActiveAsyncCapacitySnapshot,
	inspectActiveAsyncCapacityOwner,
	listActiveAsyncCapacityQueue,
	pumpActiveAsyncCapacityQueue,
	registerQueuedActiveAsyncCapacityLaunch,
	setActiveAsyncCapacityQueueBlockerState,
	type QueueBlockerState,
} from "../../src/runs/background/active-async-capacity.ts";
import { createActiveAsyncCapacityBlockerState } from "../../src/runs/background/queue-blocker-state.ts";
import { queueEdgeRefusal, queueEdgeRetirements } from "../../src/runs/background/queue-edge.ts";
import { cycleThrough, effectiveRanks, type QueueRankEntry } from "../../src/runs/background/queue-rank.ts";
import { updateTerminalRunIndex } from "../../src/runs/background/terminal-run-index.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";

const SESSION = "session-dependency";

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "capacity-queue-dependency-"));
}

function queueDirForTest(rootDir: string): string {
	return path.join(rootDir, activeAsyncCapacitySessionKey(SESSION), "queue");
}

/**
 * Written through a rename so the status cache's inode identity changes: a rewrite of the same
 * inode inside one millisecond would otherwise be read as the row it replaced.
 */
function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const temp = `${filePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
	fs.writeFileSync(temp, JSON.stringify(value));
	fs.renameSync(temp, filePath);
}

function runDir(rootDir: string, runId: string): string {
	return path.join(rootDir, "runs", runId);
}

/** The blocker's own row, which is the only artifact an edge reads. */
function writeStatus(rootDir: string, runId: string, fields: Record<string, unknown>): void {
	writeJson(path.join(runDir(rootDir, runId), "status.json"), {
		runId,
		sessionId: SESSION,
		mode: "single",
		startedAt: 1760000000000,
		lastUpdate: 1760000000000,
		...fields,
	});
}

/** A queued entry written straight to disk, which is the restore path an edge has to survive. */
function writeEntry(
	rootDir: string,
	entry: { runId: string; enqueuedAt: number; seq: number; rank?: string; blockedBy?: string[] },
): void {
	writeJson(path.join(queueDirForTest(rootDir), `${String(entry.enqueuedAt).padStart(16, "0")}-${String(entry.seq).padStart(8, "0")}.json`), {
		version: 1,
		runId: entry.runId,
		asyncDir: runDir(rootDir, entry.runId),
		sessionId: SESSION,
		enqueuedAt: entry.enqueuedAt,
		seq: entry.seq,
		...(entry.rank === undefined ? {} : { rank: entry.rank }),
		...(entry.blockedBy === undefined ? {} : { blockedBy: entry.blockedBy }),
	});
}

function queuedDependant(rootDir: string, runId: string, blockedBy: string[]): void {
	writeStatus(rootDir, runId, { state: "queued", queuedFor: "capacity" });
	writeEntry(rootDir, { runId, enqueuedAt: 100, seq: 0, blockedBy });
}

function launchesFor(runIds: readonly string[]): string[] {
	const launched: string[] = [];
	for (const runId of runIds) {
		registerQueuedActiveAsyncCapacityLaunch({ runId, sessionId: SESSION, launch: () => { launched.push(runId); } });
	}
	return launched;
}

/** The production resolver, registered where the extension registers it, so a test exercises the wiring. */
function registerBlockerState(rootDir: string): void {
	setActiveAsyncCapacityQueueBlockerState(blockerStateResolver(rootDir));
}

/** The queue's entry files only: the derived index beside them is not an entry. */
function queuedEntryNames(rootDir: string): string[] {
	return listActiveAsyncCapacityQueue(SESSION, { rootDir }).map((entry) => entry.runId);
}

function readQueuedStatus(rootDir: string, runId: string): { state: string; error?: string } {
	return JSON.parse(fs.readFileSync(path.join(runDir(rootDir, runId), "status.json"), "utf-8"));
}

/** Capture the pump's one report line per retirement. */
function captureErrors(body: () => void): string[] {
	const errors: string[] = [];
	const error = mock.method(console, "error", (...args: unknown[]) => { errors.push(args.map(String).join(" ")); });
	try {
		body();
	} finally {
		error.mock.restore();
	}
	return errors;
}

function blockerStateResolver(rootDir: string, extra: Record<string, unknown> = {}) {
	return createActiveAsyncCapacityBlockerState({
		asyncDirRoot: path.join(rootDir, "runs"),
		resultsDir: path.join(rootDir, "results"),
		capacityRootDir: rootDir,
		...extra,
	});
}

/** A matching process-terminal record: the one proof that the runner's own process was observed ending. */
function writeObservedProof(rootDir: string, runId: string, runnerProcessInstanceId = "runner-1"): void {
	writeJson(path.join(runDir(rootDir, runId), "process-terminal.json"), {
		version: 1,
		state: "observed",
		runId,
		runnerProcessInstanceId,
		observedAt: 1760000000500,
		instances: [{
			processInstanceId: runnerProcessInstanceId,
			kind: "runner",
			closeObservedAt: 1760000000500,
			exitCode: 1,
			signal: null,
		}],
	});
}

/** A runner's lease, held by a reader in this test: the proof that a process is still there. */
function holdRunnerLease(rootDir: string, runId: string): { release(): void } {
	const leasePath = path.join(runDir(rootDir, runId), "runner.lease");
	fs.mkdirSync(path.dirname(leasePath), { recursive: true });
	execFileSync("mkfifo", ["-m", "600", leasePath], { stdio: "ignore" });
	// A read-only, non-blocking open of a FIFO returns at once whether or not a writer exists, and
	// holding the descriptor is what makes the lease read as held.
	const fd = fs.openSync(leasePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	let held = true;
	return {
		release() {
			if (!held) return;
			held = false;
			fs.closeSync(fd);
		},
	};
}

/** One capacity slot recording a run, so the release verdict has an owner to judge. */
function writeCapacityOwner(rootDir: string, runId: string, runnerProcessInstanceId = "runner-1"): void {
	writeJson(path.join(rootDir, activeAsyncCapacitySessionKey(SESSION), "slot-0", "owner.json"), {
		version: 1,
		reservationToken: "token-0",
		ownerSessionId: SESSION,
		ownerSessionKey: activeAsyncCapacitySessionKey(SESSION),
		slot: 0,
		runId,
		generation: 0,
		kind: "runner",
		asyncDir: runDir(rootDir, runId),
		reservedAt: 1760000000000,
		runnerProcessInstanceId,
	});
}

/**
 * A delivered run whose directory retention then removed: the result and the terminal-index marker
 * outlive the row, which is the state an edge has to read without a `status.json` to consult.
 */
function deliverAndCleanUp(rootDir: string, runId: string): void {
	const asyncDir = runDir(rootDir, runId);
	const status: AsyncStatus = {
		runId,
		sessionId: SESSION,
		mode: "single",
		state: "complete",
		startedAt: 1760000000000,
		endedAt: 1760000001000,
	};
	writeStatus(rootDir, runId, { state: status.state, endedAt: status.endedAt });
	writeJson(path.join(rootDir, "results", `${runId}.json`), { id: runId, runId, state: "complete" });
	updateTerminalRunIndex(asyncDir, status);
	fs.rmSync(asyncDir, { recursive: true, force: true });
}

/** A delivered result with no terminal-index marker and no row: the one shape that is `missing`. */
function deliverWithoutMarker(rootDir: string, runId: string): void {
	writeJson(path.join(rootDir, "results", `${runId}.json`), { id: runId, runId, state: "complete" });
}

function entries(...values: Array<Partial<QueueRankEntry> & { runId: string }>): QueueRankEntry[] {
	return values.map((value, index) => ({ enqueuedAt: index, seq: index, ...value }));
}

describe("queue after-edge judgement", () => {
	it("accepts an edge to a queued blocker and to a run with a record", () => {
		const queue = entries({ runId: "a", blockedBy: ["b"] }, { runId: "b" });
		assert.equal(queueEdgeRefusal({ runId: "c", blockedBy: ["b"], entries: queue, blockerExists: () => false }), undefined,
			"a queued blocker needs no separate run record");
		assert.equal(queueEdgeRefusal({ runId: "c", blockedBy: ["d"], entries: queue, blockerExists: (runId) => runId === "d" }), undefined);
		assert.equal(queueEdgeRefusal({ runId: "c", entries: queue, blockerExists: () => false }), undefined, "no blockedBy is no edge");
		assert.equal(queueEdgeRefusal({ runId: "c", blockedBy: [], entries: queue, blockerExists: () => false }), undefined, "an empty list is no edge");
	});

	it("refuses a self-reference by its own name", () => {
		const refusal = queueEdgeRefusal({ runId: "a", blockedBy: ["a"] });
		assert.equal(refusal, "run 'a' cannot wait for itself: blockedBy names its own run id");
	});

	it("refuses a blocker with no run record and no queue entry, naming the blocker", () => {
		const refusal = queueEdgeRefusal({ runId: "a", blockedBy: ["ghost"], entries: entries({ runId: "a" }), blockerExists: () => false });
		assert.equal(refusal, "run 'a' waits for 'ghost', which has no run record and no queue entry");
	});

	it("refuses an edge that would close a cycle, naming the whole path", () => {
		const queue = entries({ runId: "a", blockedBy: ["b"] }, { runId: "b" });
		assert.deepEqual(cycleThrough(queue, "b", ["a"]), ["b", "a", "b"]);
		assert.equal(queueEdgeRefusal({ runId: "b", blockedBy: ["a"], entries: queue, blockerExists: () => true }),
			"run 'b' would close a dependency cycle (b -> a -> b)");
	});

	it("refuses a blockedBy that is not a list of run ids", () => {
		assert.equal(queueEdgeRefusal({ runId: "a", blockedBy: [""] }), "run 'a' was given a blockedBy that is not a list of run ids");
	});
});

describe("queue after-edge retirement", () => {
	it("retires a self-referential edge with the self reason, not a one-member cycle", () => {
		const { cyclePaths } = effectiveRanks(entries({ runId: "a", blockedBy: ["a"] }));
		assert.deepEqual(cyclePaths, [["a", "a"]], "a self edge is a one-member loop to the graph walk");
		const retirements = queueEdgeRetirements(entries({ runId: "a", blockedBy: ["a"] }));
		assert.equal(retirements.length, 1);
		assert.equal(retirements[0]!.kind, "self-reference");
		assert.match(retirements[0]!.reason, /waits for itself/);
		assert.doesNotMatch(retirements[0]!.reason, /dependency cycle/, "the reason names the remedy that applies");
	});

	it("retires a cycle as a set with one reason naming the whole path, and leaves its dependant runnable", () => {
		const queue = entries({ runId: "a", blockedBy: ["b"] }, { runId: "b", blockedBy: ["a"] }, { runId: "dependant", blockedBy: ["a"] });
		const retirements = queueEdgeRetirements(queue);
		assert.deepEqual(retirements.map((retirement) => retirement.runId), ["a", "b"]);
		assert.equal(retirements.every((retirement) => retirement.kind === "dependency-cycle"), true);
		assert.equal(new Set(retirements.map((retirement) => retirement.reason)).size, 1, "one reason names the whole loop for both members");
		assert.match(retirements[0]!.reason, /dependency cycle \(a -> b -> a\)/);
		assert.match(retirements[1]!.reason, /dependency cycle \(a -> b -> a\)/);
	});

	it("retires an entry whose blocker has no run record, naming the blocker", () => {
		const queue = entries({ runId: "orphan", blockedBy: ["ghost"] });
		const retirements = queueEdgeRetirements(queue, { blockerState: () => "missing" });
		assert.deepEqual(retirements.map((retirement) => [retirement.runId, retirement.kind]), [["orphan", "unknown-blocker"]]);
		assert.match(retirements[0]!.reason, /waited on run 'ghost', which has no run record/);
		assert.match(retirements[0]!.reason, /Relaunch the run\./);
	});

	it("retires nothing while the blocker is alive, queued, or unjudged", () => {
		const queue = entries({ runId: "dependant", blockedBy: ["live"] }, { runId: "queued-blocker" }, { runId: "on-queued", blockedBy: ["queued-blocker"] });
		const states: Record<string, QueueBlockerState> = { live: "active" };
		assert.deepEqual(queueEdgeRetirements(queue, { blockerState: (runId) => states[runId] ?? "missing" }), [],
			"an active blocker holds its dependant, and a queued blocker is never judged missing");
		assert.deepEqual(queueEdgeRetirements(queue), [], "without a resolver no blocker is judged missing");
	});
});

describe("queue blocker terminality", () => {
	it("holds a dependant out of selection while its blocker is active, and launches it once the blocker is proven gone", () => {
		const rootDir = tempRoot();
		try {
			writeStatus(rootDir, "blocker", { state: "running" });
			queuedDependant(rootDir, "dependant", ["blocker"]);
			const launched = launchesFor(["dependant"]);
			const blockerState = blockerStateResolver(rootDir).blockerState;
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2, blockerState }), 0);
			assert.deepEqual(launched, []);
			assert.equal(fs.existsSync(path.join(queueDirForTest(rootDir), "0000000000000100-00000000.json")), true, "the blocked entry stays queued");

			writeStatus(rootDir, "blocker", { state: "complete", endedAt: 1760000001000 });
			writeObservedProof(rootDir, "blocker");
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2, blockerState }), 1);
			assert.deepEqual(launched, ["dependant"]);
			assert.deepEqual(fs.readdirSync(queueDirForTest(rootDir)).filter((name) => name.endsWith(".json") && name !== "index.json"), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a run reaped as failed while its process is alive as active, so its dependant keeps waiting", () => {
		const rootDir = tempRoot();
		try {
			// The failure this prevents: the reaper wrote `failed` while the runner was still alive and
			// still held the resource the edge serializes.
			writeStatus(rootDir, "blocker", { state: "failed", endedAt: 1760000000500, error: "reaped as an orphan" });
			const lease = holdRunnerLease(rootDir, "blocker");
			try {
				queuedDependant(rootDir, "dependant", ["blocker"]);
				const launched = launchesFor(["dependant"]);
				const blockerState = blockerStateResolver(rootDir).blockerState;
				assert.equal(blockerState("blocker"), "active");
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2, blockerState }), 0);
				assert.deepEqual(launched, [], "the dependant must not start while the blocker's process still holds the lease");

				lease.release();
				assert.equal(blockerState("blocker"), "terminal", "the lease going free is the proof the process ended");
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2, blockerState }), 1);
				assert.deepEqual(launched, ["dependant"]);
			} finally {
				lease.release();
			}
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a terminal row with no process proof as active, and a process-terminal record as terminal", () => {
		const rootDir = tempRoot();
		try {
			writeStatus(rootDir, "blocker", { state: "failed", endedAt: 1760000000500 });
			const blockerState = blockerStateResolver(rootDir).blockerState;
			assert.equal(blockerState("blocker"), "active", "a bare failed row is not proof the process is gone");
			writeObservedProof(rootDir, "blocker");
			assert.equal(blockerState("blocker"), "terminal");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a release verdict of releasable as terminal, and the same row without the slot as active", () => {
		const rootDir = tempRoot();
		try {
			writeStatus(rootDir, "blocker", {
				state: "failed",
				endedAt: 1760000000500,
				pid: 424242,
				// Old enough to be past the abandoned-slot bound the verdict applies.
				startedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
			});
			const options = { abandonedSlotReleaseAfterMs: 5 * 60 * 1000, pidLiveness: () => "dead" as const };
			assert.equal(blockerStateResolver(rootDir, options).blockerState("blocker"), "active",
				"no slot records the run, so no release verdict can prove anything about it");
			writeCapacityOwner(rootDir, "blocker");
			assert.equal(blockerStateResolver(rootDir, options).blockerState("blocker"), "terminal",
				"the capacity layer's own release verdict is the third proof");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a lease it cannot observe as the release verdict's question, never as free", () => {
		const rootDir = tempRoot();
		try {
			writeStatus(rootDir, "blocker", {
				state: "failed",
				endedAt: 1760000000500,
				pid: 424242,
				startedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
			});
			// A lease path that is not a FIFO: the observer answers `unavailable`, which cannot prove the
			// holder gone, so the release verdict is asked rather than a bare terminal row condemning.
			fs.mkdirSync(runDir(rootDir, "blocker"), { recursive: true });
			fs.writeFileSync(path.join(runDir(rootDir, "blocker"), "runner.lease"), "");
			const options = { abandonedSlotReleaseAfterMs: 5 * 60 * 1000, pidLiveness: () => "dead" as const };
			assert.equal(blockerStateResolver(rootDir, options).blockerState("blocker"), "active",
				"an unobservable lease with no releasable verdict proves nothing, so the dependant waits");
			writeCapacityOwner(rootDir, "blocker");
			assert.equal(blockerStateResolver(rootDir, options).blockerState("blocker"), "terminal",
				"the release verdict, not the lease, is what proves the process gone here");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a queued, paused or absent run without pretending to know it is terminal", () => {
		const rootDir = tempRoot();
		try {
			const blockerState = blockerStateResolver(rootDir).blockerState;
			assert.equal(blockerState("never-written"), "missing", "no durable record at all");
			writeStatus(rootDir, "queued", { state: "queued", queuedFor: "capacity" });
			assert.equal(blockerState("queued"), "active", "a queued blocker has not run");
			writeStatus(rootDir, "paused", { state: "paused", endedAt: 1760000000500 });
			assert.equal(blockerState("paused"), "active", "a quota pause is resumable, so it is not terminal for the resource");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reads a delivered run with no row as terminal when the terminal index remembers it, and missing only when it does not", () => {
		const rootDir = tempRoot();
		try {
			deliverAndCleanUp(rootDir, "delivered");
			deliverWithoutMarker(rootDir, "row-less");
			const blockerState = blockerStateResolver(rootDir).blockerState;
			assert.equal(blockerState("delivered"), "terminal",
				"the run directory and its row are gone, and the terminal-index marker is the durable record that it ended");
			assert.equal(blockerState("delivered"), "terminal",
				"the marker is read without being pruned, so the second answer is the same one");
			assert.equal(blockerState("row-less"), "missing",
				"a result with no row and no marker is the one shape that is missing");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});

describe("queue dependency edges at the pump", () => {
	it("skips a blocked entry without moving the rest, and charges it no slot", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			writeStatus(rootDir, "blocker", { state: "running" });
			writeStatus(rootDir, "dependant", { state: "queued", queuedFor: "capacity" });
			writeEntry(rootDir, { runId: "dependant", enqueuedAt: 100, seq: 0, blockedBy: ["blocker"] });
			writeStatus(rootDir, "second", { state: "queued", queuedFor: "capacity" });
			writeEntry(rootDir, { runId: "second", enqueuedAt: 200, seq: 1 });
			writeStatus(rootDir, "third", { state: "queued", queuedFor: "capacity" });
			writeEntry(rootDir, { runId: "third", enqueuedAt: 300, seq: 2 });
			const launched = launchesFor(["dependant", "second", "third"]);
			assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 3 }), 2);
			assert.deepEqual(launched, ["second", "third"], "the blocked head is skipped where it stands, so the entries behind it keep their order");
			assert.deepEqual(queuedEntryNames(rootDir), ["dependant"]);
			const snapshot = getActiveAsyncCapacitySnapshot(SESSION, 3, { rootDir });
			assert.deepEqual(snapshot.queuedEntries?.map((entry) => [entry.runId, entry.state, entry.position, entry.blockedBy]), [
				["dependant", "blocked", 0, ["blocker"]],
			], "the snapshot says which run holds the entry back, not only that it is held");
			assert.equal(
				inspectActiveAsyncCapacityOwner({ runId: "dependant", sessionId: SESSION, asyncDir: runDir(rootDir, "dependant") }, { rootDir }).relation,
				"none",
				"a blocked entry is never charged a slot",
			);
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("admits the dependant once its blocker's process is proven gone", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			// A reaped-as-failed row: terminal on paper, alive in fact, because the lease is still held.
			writeStatus(rootDir, "blocker", { state: "failed", endedAt: 1760000000500, error: "reaped as an orphan" });
			const lease = holdRunnerLease(rootDir, "blocker");
			try {
				queuedDependant(rootDir, "dependant", ["blocker"]);
				const launched = launchesFor(["dependant"]);
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 0, "a terminal row no process proof backs reads as active");
				assert.deepEqual(launched, []);
				lease.release();
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 1, "the lease going free is the proof the blocker ended");
				assert.deepEqual(launched, ["dependant"]);
				assert.deepEqual(queuedEntryNames(rootDir), []);
			} finally {
				lease.release();
			}
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retires an entry whose blocker has no run record, naming the blocker", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			queuedDependant(rootDir, "orphan", ["ghost"]);
			const launched = launchesFor(["orphan"]);
			const errors = captureErrors(() => {
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 0);
			});
			assert.deepEqual(launched, []);
			assert.deepEqual(queuedEntryNames(rootDir), []);
			const status = readQueuedStatus(rootDir, "orphan");
			assert.equal(status.state, "failed");
			assert.match(status.error!, /waited on run 'ghost', which has no run record/);
			assert.equal(errors.filter((line) => line.includes("'orphan'") && line.includes("unknown-blocker")).length, 1);
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retires a self-referential edge with the self reason, not a one-member cycle", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			queuedDependant(rootDir, "selfish", ["selfish"]);
			const launched = launchesFor(["selfish"]);
			const errors = captureErrors(() => {
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 0);
			});
			assert.deepEqual(launched, []);
			assert.deepEqual(queuedEntryNames(rootDir), []);
			const status = readQueuedStatus(rootDir, "selfish");
			assert.equal(status.state, "failed");
			assert.match(status.error!, /waits for itself/);
			assert.doesNotMatch(status.error!, /dependency cycle/);
			assert.equal(errors.filter((line) => line.includes("'selfish'") && line.includes("self-reference")).length, 1);
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retires a whole cycle in one pump, and its dependant runs instead of waiting forever", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			for (const [runId, enqueuedAt, seq, blockedBy] of [
				["a", 100, 0, ["b"]],
				["b", 200, 1, ["a"]],
				["dependant", 300, 2, ["a"]],
			] as const) {
				writeStatus(rootDir, runId, { state: "queued", queuedFor: "capacity" });
				writeEntry(rootDir, { runId, enqueuedAt, seq, blockedBy: [...blockedBy] });
			}
			const launched = launchesFor(["a", "b", "dependant"]);
			const errors = captureErrors(() => {
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 3 }), 1);
			});
			assert.deepEqual(launched, ["dependant"], "a member of the cycle is retired and its dependant runs; it was never on the loop, so it is not punished for it");
			assert.deepEqual(queuedEntryNames(rootDir), [], "nothing is left queued behind the retired cycle");
			for (const runId of ["a", "b"]) {
				const status = readQueuedStatus(rootDir, runId);
				assert.equal(status.state, "failed");
				assert.match(status.error!, /is on a dependency cycle \(a -> b -> a\)/);
				assert.deepEqual(
					JSON.parse(fs.readFileSync(path.join(runDir(rootDir, runId), "process-terminal.json"), "utf-8")),
					{ version: 1, state: "not-started", runId, runnerProcessInstanceId: "unlaunched" },
					"the retirement states the proof it is entitled to: no runner was ever launched for the entry",
				);
			}
			assert.equal(errors.filter((line) => line.includes("(dependency-cycle)")).length, 2, "both members are reported in the one pump");
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("launches a dependant whose blocker was delivered and then cleaned up, instead of retiring it", () => {
		const rootDir = tempRoot();
		registerBlockerState(rootDir);
		try {
			// The blocker finished and was delivered; retention then removed its directory and its row.
			deliverAndCleanUp(rootDir, "blocker");
			queuedDependant(rootDir, "dependant", ["blocker"]);
			const launched = launchesFor(["dependant"]);
			const errors = captureErrors(() => {
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir, limit: 2 }), 1);
			});
			assert.deepEqual(launched, ["dependant"], "a delivered run's terminal-index marker is proof the edge cleared");
			assert.deepEqual(queuedEntryNames(rootDir), []);
			assert.deepEqual(errors, [], "the dependant is launched, not retired as an unknown blocker");
			assert.equal(readQueuedStatus(rootDir, "dependant").state, "queued", "a launched entry's row is left for the launch, not written failed");
		} finally {
			setActiveAsyncCapacityQueueBlockerState(undefined);
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});
