import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createAsyncJobTracker } from "../../src/runs/background/async-job-tracker.ts";
import { updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import {
	acquireActiveAsyncCapacity,
	listActiveAsyncCapacityQueue,
	pumpActiveAsyncCapacityQueue,
	registerQueuedActiveAsyncCapacityLaunch,
} from "../../src/runs/background/active-async-capacity.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";

const SESSION = "session-restore";

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "capacity-queue-restore-"));
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value));
}

function stateForTest(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: SESSION,
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	} as unknown as SubagentState;
}

function ctxFor(): ExtensionContext {
	return {
		hasUI: false,
		sessionManager: { getSessionId: () => SESSION, getSessionFile: () => null },
	} as unknown as ExtensionContext;
}

function writeQueuedRun(asyncRoot: string, runId: string): string {
	const asyncDir = path.join(asyncRoot, runId);
	writeJson(path.join(asyncDir, "status.json"), {
		lifecycleArtifactVersion: 1,
		runId,
		sessionId: SESSION,
		mode: "single",
		state: "queued",
		queuedFor: "capacity",
		startedAt: 100,
		lastUpdate: 100,
	});
	updateActiveRunIndex(asyncDir, "queued");
	return asyncDir;
}

describe("capacity queue restore", () => {
	it("restores a queued run and re-pumps it in the same process", () => {
		const root = tempRoot();
		const asyncRoot = path.join(root, "runs");
		const capacityRoot = path.join(root, "capacity");
		try {
			const occupant = acquireActiveAsyncCapacity(
				{ sessionId: SESSION, limit: 1, runId: "occupant", kind: "runner", asyncDir: path.join(asyncRoot, "occupant") },
				{ rootDir: capacityRoot },
			);
			assert.ok(occupant?.kind === "slot");
			const asyncDir = writeQueuedRun(asyncRoot, "run-queued");
			const queued = acquireActiveAsyncCapacity(
				{ sessionId: SESSION, limit: 1, runId: "run-queued", kind: "runner", asyncDir },
				{ rootDir: capacityRoot },
			);
			assert.ok(queued?.kind === "queue");
			const state = stateForTest();
			const tracker = createAsyncJobTracker({ events: { emit() {} } } as never, state, asyncRoot);
			try {
				tracker.restoreActiveJobs(ctxFor());
				const job = state.asyncJobs.get("run-queued");
				assert.ok(job);
				assert.equal(job.status, "queued");
				assert.equal(job.queuedFor, "capacity");

				assert.equal(occupant.rollback(), true);
				let launched = 0;
				registerQueuedActiveAsyncCapacityLaunch({ runId: "run-queued", sessionId: SESSION, launch: () => { launched += 1; } });
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir: capacityRoot, limit: 1 }), 1);
				assert.equal(launched, 1);
				assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir: capacityRoot }), []);
			} finally {
				tracker.dispose();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("retires a restored queued entry that no live process can spawn", () => {
		const root = tempRoot();
		const asyncRoot = path.join(root, "runs");
		const capacityRoot = path.join(root, "capacity");
		try {
			const occupant = acquireActiveAsyncCapacity(
				{ sessionId: SESSION, limit: 1, runId: "occupant", kind: "runner", asyncDir: path.join(asyncRoot, "occupant") },
				{ rootDir: capacityRoot },
			);
			assert.ok(occupant?.kind === "slot");
			const asyncDir = writeQueuedRun(asyncRoot, "run-stranded");
			const queued = acquireActiveAsyncCapacity(
				{ sessionId: SESSION, limit: 1, runId: "run-stranded", kind: "runner", asyncDir },
				{ rootDir: capacityRoot },
			);
			assert.ok(queued?.kind === "queue");
			const state = stateForTest();
			const tracker = createAsyncJobTracker({ events: { emit() {} } } as never, state, asyncRoot);
			try {
				tracker.restoreActiveJobs(ctxFor());
				assert.equal(state.asyncJobs.get("run-stranded")?.status, "queued");
				assert.equal(occupant.rollback(), true);
				assert.equal(pumpActiveAsyncCapacityQueue(SESSION, { rootDir: capacityRoot, limit: 1, retireUnregistered: true }), 0);
				const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
				assert.equal(status.state, "failed");
				assert.match(status.error, /lost when the parent Pi process exited/);
				assert.deepEqual(listActiveAsyncCapacityQueue(SESSION, { rootDir: capacityRoot }), []);
			} finally {
				tracker.dispose();
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
