import assert from "node:assert/strict";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { reconcileOrphanedAsyncRuns } from "../../src/runs/background/stale-run-reconciler.ts";
import { createTempDir, removeTempDir } from "../support/helpers.ts";

// The stale-run sweep runs on the interactive thread at session reset and at turn end, over a run
// directory every lane in the jail writes to. It used to be one blocking walk: a synchronous
// `readdir` plus one synchronous `status.json` read per record, 294 ms of held loop at 194
// non-terminal records. The sweep now awaits both, and yields every ORPHAN_SWEEP_BATCH entries, so
// these tests fail if a synchronous directory listing or a synchronous status read comes back.
//
// The repair a corpse triggers still writes synchronously (its atomic status write, its result
// file, its active-run index and its event line). That is the repair, not the walk, it happens
// only for records that are already dead, and the batch bound keeps it short; the walk and the
// per-record read are what the sweep must never block on again.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) removeTempDir(root);
});

/**
 * Records written the way a live runner writes them, so the sweep sees both verdicts. Each record
 * carries the active-run marker and the tool-call alias a launch leaves behind, so a repair's index
 * release is exercised too.
 */
function writeSweepFixture(root: string, corpseCount: number, liveCount: number): void {
	const stale = Date.now() - 30 * 60_000;
	fsDefault.mkdirSync(path.join(root, ".active-runs", "tool-calls"), { recursive: true });
	for (let index = 0; index < corpseCount; index += 1) {
		const runId = `corpse-${index}`;
		const runDir = path.join(root, runId);
		fsDefault.mkdirSync(runDir, { recursive: true });
		fsDefault.writeFileSync(path.join(root, ".active-runs", runId), "");
		fsDefault.mkdirSync(path.join(root, ".active-runs", "tool-calls", `call-${runId}`), { recursive: true });
		fsDefault.writeFileSync(path.join(root, ".active-runs", "tool-calls", `call-${runId}`, runId), "");
		fsDefault.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
			lifecycleArtifactVersion: 3,
			runId,
			sessionId: `session-long-gone-${index}`,
			mode: "single",
			state: "running",
			pid: process.pid,
			pidNamespaceScope: "pid:[same]",
			startedAt: stale - 60_000,
			lastUpdate: stale,
			// The runner never recorded its own exit, and this process started after the record's
			// last write, so the pid cannot be the runner that wrote it: a recycled pid, repaired.
			processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: `runner-${index}` },
			steps: [{ agent: "worker", status: "running", startedAt: stale - 60_000 }],
		}));
	}
	for (let index = 0; index < liveCount; index += 1) {
		const runId = `live-${index}`;
		const runDir = path.join(root, runId);
		fsDefault.mkdirSync(runDir, { recursive: true });
		fsDefault.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
			runId,
			sessionId: `session-current-${index}`,
			mode: "single",
			state: "running",
			pid: process.pid,
			pidNamespaceScope: "pid:[same]",
			startedAt: Date.now() - 1_000,
			lastUpdate: Date.now(),
			steps: [{ agent: "worker", status: "running", startedAt: Date.now() - 1_000 }],
		}));
		fsDefault.writeFileSync(path.join(root, ".active-runs", runId), "");
	}
}

interface SyncReads {
	readdir: string[];
	status: string[];
}

/** Record every synchronous directory listing and synchronous status read while `run` is in flight. */
async function recordSyncReads(run: () => Promise<void>): Promise<SyncReads> {
	const reads: SyncReads = { readdir: [], status: [] };
	const realReaddirSync = fsDefault.readdirSync;
	const realReadFileSync = fsDefault.readFileSync;
	fsDefault.readdirSync = ((file: fsDefault.PathLike, ...rest: unknown[]) => {
		reads.readdir.push(String(file));
		return (realReaddirSync as (...args: unknown[]) => unknown)(file, ...rest);
	}) as typeof fsDefault.readdirSync;
	fsDefault.readFileSync = ((file: fsDefault.PathLike, ...rest: unknown[]) => {
		if (String(file).endsWith("status.json")) reads.status.push(String(file));
		return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
	}) as typeof fsDefault.readFileSync;
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		fsDefault.readdirSync = realReaddirSync;
		fsDefault.readFileSync = realReadFileSync;
		syncBuiltinESMExports();
	}
	return reads;
}

describe("stale-run sweep reads asynchronously", () => {
	it("lists the run directory and reads every status record without a synchronous read", { skip: process.platform !== "linux" ? "the process start identity needs /proc" : undefined }, async () => {
		const root = createTempDir("pi-stale-run-sweep-async-");
		roots.push(root);
		// More than one batch, so the sweep also has to yield before it can finish.
		writeSweepFixture(root, 12, 12);
		const resultsDir = path.join(root, "results");

		let totals: { scanned: number; repaired: number } | undefined;
		let turned = false;
		const reads = await recordSyncReads(async () => {
			const sweep = reconcileOrphanedAsyncRuns(root, { resultsDir, pidNamespaceScope: () => "pid:[same]" });
			// A macrotask queued behind the sweep's first yield. A sweep that ran in one turn would
			// already be settled here, so `turned` would still be false below.
			setImmediate(() => {
				turned = true;
			});
			totals = await sweep;
		});

		assert.deepEqual(reads.readdir, [], "the sweep listed the run directory synchronously");
		assert.deepEqual(reads.status, [], "the sweep read a run's status record synchronously");
		assert.equal(turned, true, "the sweep handed the loop back before it finished");
		assert.deepEqual(totals, { scanned: 24, repaired: 12 }, "every record is still judged, and every corpse repaired");
		// The repair's index bookkeeping ran on the awaited path: a repaired record's active marker
		// and tool-call alias are gone, and a live record's marker is still there.
		assert.equal(fsDefault.existsSync(path.join(root, ".active-runs", "corpse-0")), false, "the repaired record's active marker was released");
		assert.equal(fsDefault.existsSync(path.join(root, ".active-runs", "tool-calls", "call-corpse-0", "corpse-0")), false, "the repaired record's tool-call alias was released");
		assert.equal(fsDefault.existsSync(path.join(root, ".active-runs", "live-0")), true, "a live record keeps its active marker");
	});

	it("hands the record it read to the repair instead of reading it again", { skip: process.platform !== "linux" ? "the process start identity needs /proc" : undefined }, async () => {
		const root = createTempDir("pi-stale-run-sweep-once-");
		roots.push(root);
		writeSweepFixture(root, 1, 0);
		const resultsDir = path.join(root, "results");
		const statusPath = path.join(root, "corpse-0", "status.json");
		let reads = 0;
		const realReadFileSync = fsDefault.readFileSync;
		fsDefault.readFileSync = ((file: fsDefault.PathLike, ...rest: unknown[]) => {
			if (String(file) === statusPath) reads += 1;
			return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof fsDefault.readFileSync;
		syncBuiltinESMExports();
		let totals: { scanned: number; repaired: number } | undefined;
		try {
			totals = await reconcileOrphanedAsyncRuns(root, { resultsDir, pidNamespaceScope: () => "pid:[same]" });
		} finally {
			fsDefault.readFileSync = realReadFileSync;
			syncBuiltinESMExports();
		}
		assert.deepEqual(totals, { scanned: 1, repaired: 1 });
		assert.equal(reads, 0, "the sweep's own awaited read is the only read of that record");
	});

	it("leaves a record that settled while the sweep was deciding as the runner wrote it", async () => {
		const root = createTempDir("pi-stale-run-sweep-settled-");
		roots.push(root);
		const runId = "settled-during-sweep";
		const asyncDir = path.join(root, runId);
		fsDefault.mkdirSync(asyncDir, { recursive: true });
		const statusPath = path.join(asyncDir, "status.json");
		const running = {
			runId,
			sessionId: "session-settling",
			mode: "single",
			state: "running",
			pid: 4242,
			startedAt: 1000,
			lastUpdate: 1500,
			activityState: "active_long_running",
			steps: [{ agent: "worker", status: "running", startedAt: 1000, activityState: "active_long_running" }],
		};
		fsDefault.writeFileSync(statusPath, JSON.stringify(running));
		// The run ended partial with evidence, and the runner published the attention on the root and
		// on the step. This is the record a board row is drawn from.
		const settled = {
			...running,
			state: "partial",
			activityState: "needs_attention",
			lastUpdate: 1900,
			endedAt: 1900,
			steps: [{ ...running.steps[0], status: "failed", activityState: "needs_attention", endedAt: 1900 }],
		};
		let settledOnce = false;
		const totals = await reconcileOrphanedAsyncRuns(root, {
			resultsDir: path.join(root, "results"),
			// The recorded pid names nothing: without the settlement this record is a corpse to repair.
			kill: () => {
				throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
			},
			// The runner settles the run while this sweep is deciding the corpse is dead: the same
			// window a real settlement lands in, because the sweep's snapshot is an earlier read.
			runnerLease: () => {
				if (!settledOnce) {
					settledOnce = true;
					fsDefault.writeFileSync(statusPath, JSON.stringify(settled));
				}
				return "free";
			},
		});

		assert.equal(settledOnce, true, "the record settled while the sweep was deciding");
		assert.deepEqual(totals, { scanned: 1, repaired: 0 }, "the sweep writes nothing over a settlement");
		assert.deepEqual(JSON.parse(fsDefault.readFileSync(statusPath, "utf-8")), settled, "the record the runner wrote is the record on disk");
	});
});
