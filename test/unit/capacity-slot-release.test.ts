import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	acquireActiveAsyncCapacity,
	activeAsyncCapacitySessionKey,
	ADMISSION_RESERVATION_GRACE_MS,
	getActiveAsyncCapacitySnapshot,
	listActiveAsyncCapacityQueue,
	registerQueuedActiveAsyncCapacityLaunch,
	type ActiveAsyncCapacityAdmission,
	type ActiveAsyncCapacityHandle,
} from "../../src/runs/background/active-async-capacity.ts";

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "capacity-slot-release-"));
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value));
}

function slotDir(rootDir: string, sessionId: string, slot: number): string {
	return path.join(rootDir, activeAsyncCapacitySessionKey(sessionId), `slot-${slot}`);
}

function slot(handle: ActiveAsyncCapacityAdmission | undefined): ActiveAsyncCapacityHandle {
	assert.ok(handle);
	assert.equal(handle.kind, "slot");
	return handle as ActiveAsyncCapacityHandle;
}

/** Let a release's scheduled selection run; it is one microtask, not a dispatch. */
async function settleRelease(): Promise<void> {
	await new Promise((resolve) => setImmediate(resolve));
}

describe("capacity slot release", () => {
	it("starts a queued run when a projection frees a slot, with no fresh dispatch", async () => {
		const rootDir = tempRoot();
		const failedDir = path.join(rootDir, "run-a");
		try {
			const failed = slot(acquireActiveAsyncCapacity(
				{ sessionId: "session-release", limit: 1, runId: "run-a", kind: "runner", asyncDir: failedDir },
				{ rootDir, token: () => "token-a" },
			));
			failed.markStarted("runner-a");
			writeJson(path.join(failedDir, "status.json"), { runId: "run-a", sessionId: "session-release", mode: "single", state: "running", startedAt: 100 });
			const queued = acquireActiveAsyncCapacity(
				{ sessionId: "session-release", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") },
				{ rootDir, token: () => "token-b" },
			);
			assert.equal(queued?.kind, "queue");
			const launched: string[] = [];
			let started: ActiveAsyncCapacityHandle | undefined;
			registerQueuedActiveAsyncCapacityLaunch({
				runId: "run-b",
				sessionId: "session-release",
				launch: (handle) => {
					launched.push("run-b");
					started = handle;
				},
			});

			// The shape a stale-run reconciliation leaves: the row turns failed, and the runner never
			// recorded an exit, so only the failed-before-startup proof releases the slot.
			writeJson(path.join(failedDir, "status.json"), {
				runId: "run-a",
				sessionId: "session-release",
				mode: "single",
				state: "failed",
				error: "runner exited before it started",
				startedAt: 100,
				processTerminal: { version: 1, state: "not-started", runId: "run-a", runnerProcessInstanceId: "runner-a" },
			});

			// A projection, not a pump: this is what the board and every status refresh run.
			const projection = getActiveAsyncCapacitySnapshot("session-release", 1, { rootDir });

			assert.deepEqual(projection.released?.map((fact) => [fact.slot, fact.runId]), [[0, "run-a"]]);
			assert.match(projection.released![0]!.reason, /failed before child startup completed/);
			assert.equal(fs.existsSync(slotDir(rootDir, "session-release", 0)), false, "the reported release removed the directory");
			// The release reported itself durably, not only in this projection's return value.
			assert.match(fs.readFileSync(path.join(failedDir, "events.jsonl"), "utf-8"), /"type":"subagent\.capacity\.released"/);
			assert.match(fs.readFileSync(path.join(failedDir, "events.jsonl"), "utf-8"), /failed before child startup completed/);

			await settleRelease();

			assert.deepEqual(launched, ["run-b"], "the freed slot runs selection itself; no dispatch was needed");
			assert.ok(started, "the queued run was handed the freed slot");
			assert.deepEqual(listActiveAsyncCapacityQueue("session-release", { rootDir }), []);
			assert.equal(getActiveAsyncCapacitySnapshot("session-release", 1, { rootDir }).used, 1, "the launched run now charges the cap");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reports a slot whose status row is missing instead of treating it as a silent free slot", () => {
		const rootDir = tempRoot();
		try {
			slot(acquireActiveAsyncCapacity(
				{ sessionId: "session-missing", limit: 1, runId: "run-m", kind: "runner", asyncDir: path.join(rootDir, "run-m") },
				{ rootDir, now: () => 1_000 },
			));
			const later = () => 1_000 + ADMISSION_RESERVATION_GRACE_MS + 1;

			const snapshot = getActiveAsyncCapacitySnapshot("session-missing", 1, { rootDir, now: later });

			assert.equal(snapshot.used, 0, "no live run can be proved behind the slot");
			assert.equal(snapshot.released, undefined, "an unprovable slot is reported, not deleted");
			// A missing row is not a stale terminal leftover: it is its own fact, because a stale slot
			// clears itself when proof lands while an unprovable one is a leak to investigate.
			assert.equal(snapshot.stale, undefined, "a missing row is never mapped to a harmless stale");
			assert.deepEqual(snapshot.unprovable?.map((fact) => [fact.slot, fact.runId]), [[0, "run-m"]]);
			assert.match(snapshot.unprovable![0]!.reason, /status\.json is missing or unreadable/);
			assert.equal(fs.existsSync(slotDir(rootDir, "session-missing", 0)), true, "the directory stays as evidence");
			// The fact survives a second projection: it is not a one-off read that drops the slot.
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-missing", 1, { rootDir, now: later }).unprovable?.map((fact) => fact.runId), ["run-m"]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("releases a slot a queued run still owns, with that reason", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "run-q");
		try {
			const handle = slot(acquireActiveAsyncCapacity(
				{ sessionId: "session-queued", limit: 1, runId: "run-q", kind: "runner", asyncDir },
				{ rootDir, now: () => 1_000 },
			));
			handle.markStarted("runner-q");
			// The observed defect: a row that says queued while a reservation with a runnerStartedAt
			// charges the cap. A queued run holds no slot, so the slot goes.
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-q", sessionId: "session-queued", mode: "single", state: "queued", queuedFor: "capacity", startedAt: 1_000 });

			const snapshot = getActiveAsyncCapacitySnapshot("session-queued", 1, { rootDir, now: () => 1_000 + ADMISSION_RESERVATION_GRACE_MS + 1 });

			assert.equal(snapshot.used, 0);
			assert.deepEqual(snapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "run-q"]]);
			assert.match(snapshot.released![0]!.reason, /a queued run holds no slot/);
			assert.equal(fs.existsSync(slotDir(rootDir, "session-queued", 0)), false);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("charges an admission that is still in flight behind its slot", () => {
		const rootDir = tempRoot();
		try {
			slot(acquireActiveAsyncCapacity(
				{ sessionId: "session-flight", limit: 1, runId: "run-f", kind: "runner", asyncDir: path.join(rootDir, "run-f") },
				{ rootDir, now: () => 1_000 },
			));

			// Inside the window the pump reserves a slot in and the runner has not written its row:
			// dropping it would let two concurrent launches both see the last slot free.
			const snapshot = getActiveAsyncCapacitySnapshot("session-flight", 1, { rootDir, now: () => 1_000 + ADMISSION_RESERVATION_GRACE_MS - 1 });

			assert.equal(snapshot.used, 1);
			assert.equal(snapshot.stale, undefined);
			assert.equal(snapshot.released, undefined);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not charge a terminal run's slot while the release policy keeps it", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "run-t");
		try {
			const handle = slot(acquireActiveAsyncCapacity(
				{ sessionId: "session-terminal", limit: 1, runId: "run-t", kind: "runner", asyncDir },
				{ rootDir },
			));
			handle.markStarted("runner-t");
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-t", sessionId: "session-terminal", mode: "single", state: "failed", startedAt: 100 });

			const snapshot = getActiveAsyncCapacitySnapshot("session-terminal", 1, { rootDir, now: () => 1_000 });

			assert.equal(snapshot.used, 0, "the row is terminal, so the slot charges nothing");
			assert.equal(snapshot.released, undefined);
			assert.match(snapshot.stale![0]!.reason, /the run is failed, so it charges no capacity; its slot is kept because/);
			assert.equal(fs.existsSync(slotDir(rootDir, "session-terminal", 0)), true);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});
