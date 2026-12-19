import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createTempDir, removeTempDir } from "../support/helpers.ts";

// The startup orphan sweep walks every run directory in the jail, and every lane
// shares that directory: at ten lanes the whole walk held the event loop for 621 ms
// while session_start's deferred task waited for it. The sweep is now bounded per
// tick and yields between ticks, so the loop turns while it runs and the records
// still end up reconciled before the restore reads the index.

interface TrackerModule {
	createAsyncJobTracker(
		pi: { events: { emit(channel: string, data: unknown): void } },
		state: Record<string, unknown>,
		asyncDirRoot: string,
			options?: { platform?: NodeJS.Platform; kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean },
	): { resetJobs(): void; sweepOrphanedRecords(): Promise<void> };
}

const mod = (await import("../../src/runs/background/async-job-tracker.ts")) as unknown as TrackerModule;

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) removeTempDir(root);
});

function createState(): Record<string, unknown> {
	return {
		baseCwd: "/repo",
		currentSessionId: null,
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

/** Active records from sessions this process never owned: the sweep's repair targets. */
function writeOrphanRecords(root: string, count: number): void {
	fs.mkdirSync(root, { recursive: true });
	for (let index = 0; index < count; index += 1) {
		const runId = `orphan-${index}`;
		const runDir = path.join(root, runId);
		fs.mkdirSync(runDir, { recursive: true });
		const now = Date.now() - 3_600_000;
		fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
			lifecycleArtifactVersion: 3,
			runId,
			sessionId: `long-gone-session-${index}`,
			mode: "single",
			state: "running",
			pid: 424242,
			// The runner's own close was observed, so the record is provably dead
			// however this process's pid namespace is seen.
			processTerminal: { state: "observed" },
			startedAt: now,
			lastUpdate: now,
			steps: [{ agent: "worker", status: "running" }],
		}));
	}
}

describe("startup orphan sweep is bounded", () => {
	it("yields the event loop between batches and still reconciles every record", async () => {
		const root = createTempDir("orphan-sweep-bounded-");
		roots.push(root);
		// More than one batch, so a single-turn sweep is the failure this catches.
		writeOrphanRecords(root, 20);
		const tracker = mod.createAsyncJobTracker({ events: { emit: () => {} } }, createState(), root, { platform: "linux", kill: () => false });
		try {
			let turned = false;
			const sweep = tracker.sweepOrphanedRecords();
			// A macrotask queued behind the sweep's first yield. If the sweep ran in one
			// turn it would already be settled when this fires, so `turned` would stay false
			// at the await below.
			setImmediate(() => {
				turned = true;
			});
			await sweep;
			assert.equal(turned, true, "the sweep handed the loop back before it finished");

			// The work still happened: nothing is left saying queued or running.
			const stillActive = fs.readdirSync(root).filter((entry) => {
				try {
					const status = JSON.parse(fs.readFileSync(path.join(root, entry, "status.json"), "utf8"));
					return status.state === "queued" || status.state === "running";
				} catch {
					return false;
				}
			});
			assert.deepEqual(stillActive, [], "every orphaned record was reconciled");
		} finally {
			tracker.resetJobs();
		}
	});

	it("sweeps once per tracker: a second call does no work", async () => {
		const root = createTempDir("orphan-sweep-once-");
		roots.push(root);
		writeOrphanRecords(root, 3);
		const tracker = mod.createAsyncJobTracker({ events: { emit: () => {} } }, createState(), root, { platform: "linux", kill: () => false });
		try {
			await tracker.sweepOrphanedRecords();
			// A fresh record written after the first sweep is left alone: the sweep is
			// once per process, exactly as it was before it became bounded.
			writeOrphanRecords(path.join(root, "late"), 1);
			await tracker.sweepOrphanedRecords();
			const late = JSON.parse(fs.readFileSync(path.join(root, "late", "orphan-0", "status.json"), "utf8"));
			assert.equal(late.state, "running", "the second call repaired nothing");
		} finally {
			tracker.resetJobs();
		}
	});
});
