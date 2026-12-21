import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	acquireActiveAsyncCapacity,
	activeAsyncCapacityQueueMemoForTests,
	activeAsyncCapacitySessionKey,
	ActiveAsyncCapacityError,
	clearActiveAsyncCapacityQueueMemoForTests,
	getActiveAsyncCapacitySnapshot,
	inspectActiveAsyncCapacityOwner,
	listActiveAsyncCapacityQueue,
	pumpActiveAsyncCapacityQueue,
	registerQueuedActiveAsyncCapacityLaunch,
	transferActiveAsyncCapacity,
	type ActiveAsyncCapacityAdmission,
	type ActiveAsyncCapacityHandle,
} from "../../src/runs/background/active-async-capacity.ts";

function tempRoot(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "active-async-capacity-"));
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value));
}

/** A slot handle, narrowed: a queued admission has no owner to assert on. */
function slot(handle: ActiveAsyncCapacityAdmission | undefined): ActiveAsyncCapacityHandle {
	assert.ok(handle);
	assert.equal(handle.kind, "slot");
	return handle as ActiveAsyncCapacityHandle;
}

function observedProof(runId: string, runnerProcessInstanceId: string) {
	return {
		version: 1,
		state: "observed",
		runId,
		runnerProcessInstanceId,
		observedAt: 300,
		instances: [{
			kind: "runner",
			processInstanceId: runnerProcessInstanceId,
			closeObservedAt: 300,
			exitCode: 0,
			signal: null,
		}],
	};
}

describe("active async capacity", () => {
	it("reclaims an old failed run whose runner pid was saved before a reboot without probing it", () => {
		const cases = [
			{ name: "same namespace", scope: "pid:[1]", releases: true },
			{ name: "other namespace", scope: "pid:[container]", releases: false },
		];
		for (const [index, testCase] of cases.entries()) {
			const rootDir = tempRoot();
			const runId = `run-boot-${index}`;
			const asyncDir = path.join(rootDir, "runs", runId);
			try {
				const handle = acquireActiveAsyncCapacity({ sessionId: "session-boot", limit: 1, runId, kind: "runner", asyncDir }, { rootDir });
				assert.ok(handle);
				handle.markStarted(`runner-${index}`);
				writeJson(path.join(asyncDir, "status.json"), {
					runId,
					sessionId: "session-boot",
					mode: "single",
					state: "failed",
					pid: 50_100 + index,
					pidNamespaceScope: testCase.scope,
					bootId: "boot-before",
					startedAt: 0,
					lastActivityAt: 0,
					processTerminal: { version: 1, state: "unknown", runId, runnerProcessInstanceId: `runner-${index}`, reason: "stale-repair" },
				});
				const options = {
					rootDir,
					now: () => 10_000,
					abandonedSlotReleaseAfterMs: 1_000,
					pidNamespaceScope: () => "pid:[1]",
					bootId: () => "boot-now",
					pidLiveness: (): "alive" => { throw new Error("the runner pid must not be probed"); },
				};
				const inspection = inspectActiveAsyncCapacityOwner({ runId, sessionId: "session-boot", asyncDir }, options);
				assert.equal(inspection.release.state, testCase.releases ? "releasable" : "retained", testCase.name);
				if (!testCase.releases) assert.match(inspection.release.reason, /PID namespace differs/);
			} finally {
				fs.rmSync(rootDir, { recursive: true, force: true });
			}
		}
	});


	it("counts a queued run in depth and never in used", () => {
		const rootDir = tempRoot();
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-depth", limit: 1, runId: "run-running", kind: "runner", asyncDir: path.join(rootDir, "run-running") }, { rootDir });
			assert.ok(occupant);
			const waiting = acquireActiveAsyncCapacity({ sessionId: "session-depth", limit: 1, runId: "run-waiting", kind: "runner", asyncDir: path.join(rootDir, "run-waiting") }, { rootDir });
			assert.ok(waiting?.kind === "queue");
			const full = getActiveAsyncCapacitySnapshot("session-depth", 1, { rootDir });
			assert.deepEqual({ used: full.used, limit: full.limit, queued: full.queued }, { used: 1, limit: 1, queued: 1 }, "the waiting run is depth beside used, never a second charge");
			const launched: string[] = [];
			registerQueuedActiveAsyncCapacityLaunch({ runId: "run-waiting", sessionId: "session-depth", launch: () => { launched.push("run-waiting"); } });
			assert.equal(slot(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue("session-depth", { rootDir, limit: 1 }), 1);
			const after = getActiveAsyncCapacitySnapshot("session-depth", 1, { rootDir });
			assert.deepEqual({ used: after.used, limit: after.limit, queued: after.queued }, { used: 1, limit: 1, queued: 0 }, "the queued run now holds the freed slot, and depth is empty");
			assert.deepEqual(launched, ["run-waiting"]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("admits exactly to the limit and queues the next launch instead of refusing it", () => {
		const rootDir = tempRoot();
		try {
			const first = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir, token: () => "token-a" });
			assert.ok(first);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
			const queued = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir, token: () => "token-b" });
			assert.ok(queued);
			assert.equal(queued.kind, "queue");
			assert.equal(queued.queuePosition, 1);
			assert.equal(queued.queueLength, 1);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-a", { rootDir }).map((entry) => entry.runId), ["run-b"]);
			// The queued launch is depth beside the charge, not a second charge: the slot count stays 1.
			const admitted = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.deepEqual({ used: admitted.used, limit: admitted.limit, queued: admitted.queued }, { used: 1, limit: 1, queued: 1 });
			assert.throws(
				() => acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-c", kind: "runner", asyncDir: path.join(rootDir, "run-c"), queueWhenFull: false }, { rootDir, token: () => "token-c" }),
				(error: unknown) => error instanceof ActiveAsyncCapacityError && error.message === "Active async run capacity exhausted: 1/1 used.",
			);
			assert.equal(queued.rollback(), true);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-a", { rootDir }), []);
			assert.equal(first.rollback(), true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 0, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("counts corrupt slot metadata as occupied", () => {
		const rootDir = tempRoot();
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-corrupt", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(handle);
			fs.writeFileSync(path.join(rootDir, slot(handle).owner.ownerSessionKey, "slot-0", "owner.json"), "not json");
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-corrupt", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
			assert.equal(acquireActiveAsyncCapacity({ sessionId: "session-corrupt", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir })?.kind, "queue");
			assert.throws(() => acquireActiveAsyncCapacity({ sessionId: "session-corrupt", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b"), queueWhenFull: false }, { rootDir }), ActiveAsyncCapacityError);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("uses the injected clock for reservation and start timestamps", () => {
		const rootDir = tempRoot();
		let now = 100;
		try {
			const runner = acquireActiveAsyncCapacity({ sessionId: "session-clock", limit: 2, runId: "runner", kind: "runner", asyncDir: path.join(rootDir, "runner") }, { rootDir, now: () => now });
			assert.ok(runner);
			assert.equal(slot(runner).owner.reservedAt, 100);
			now = 200;
			runner.markStarted("runner-process");
			assert.equal(slot(runner).owner.runnerStartedAt, 200);

			now = 300;
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session-clock", limit: 2, runId: "workflow", kind: "workflow", asyncDir: path.join(rootDir, "workflow") }, { rootDir, now: () => now });
			assert.ok(workflow);
			workflow.markWorkflowStarted();
			assert.equal(slot(workflow).owner.runnerStartedAt, 300);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not roll back when runner start was recorded only in memory", () => {
		const rootDir = tempRoot();
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "runs", "run-a") }, { rootDir });
			assert.ok(handle);
			slot(handle).owner.runnerProcessInstanceId = "runner-a";
			slot(handle).owner.runnerStartedAt = Date.now();

			assert.equal(handle.rollback(), false);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("explains runner release verdicts without mutating slots", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "runs", "run-a");
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 2, runId: "run-a", kind: "runner", asyncDir }, { rootDir });
			assert.ok(handle);
			handle.markStarted("runner-a");
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-a", sessionId: "session-a", mode: "single", state: "complete", startedAt: 100, processTerminal: { version: 1, state: "unknown", runId: "run-a", runnerProcessInstanceId: "runner-a", reason: "process-tree-unverified" } });

			const retained = inspectActiveAsyncCapacityOwner({ runId: "run-a", sessionId: "session-a", asyncDir }, { rootDir });

			assert.equal(retained.relation, "current");
			assert.equal(retained.release.state, "retained");
			assert.match(retained.release.reason, /process-terminal proof is missing/);
			const retainedSnapshot = getActiveAsyncCapacitySnapshot("session-a", 2, { rootDir });
			// The run's own row says it is over, so its slot charges nothing even though the slot is
			// kept until the release policy can prove the runner gone. The projection says why.
			assert.equal(retainedSnapshot.used, 0);
			assert.equal(retainedSnapshot.released, undefined);
			assert.deepEqual(retainedSnapshot.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "run-a"]]);
			assert.match(retainedSnapshot.stale![0]!.reason, /the run is complete, so it charges no capacity; its slot is kept because/);

			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof("run-a", "runner-a"));
			const releasable = inspectActiveAsyncCapacityOwner({ runId: "run-a", sessionId: "session-a", asyncDir }, { rootDir });
			assert.equal(releasable.release.state, "releasable");
			assert.match(releasable.release.reason, /observed process-terminal proof/);
			assert.equal(releasable.slotDir ? fs.existsSync(releasable.slotDir) : false, true);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retains active and unknown runner proof, then releases matching observed proof", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "runs", "run-a");
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 2, runId: "run-a", kind: "runner", asyncDir }, { rootDir });
			assert.ok(handle);
			handle.markStarted("runner-a");
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-a", sessionId: "session-a", mode: "single", state: "running", startedAt: 100, processTerminal: { version: 1, state: "pending", runId: "run-a", runnerProcessInstanceId: "runner-a" } });
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 2, { rootDir }), { used: 1, limit: 2, queued: 0 });
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-a", sessionId: "session-a", mode: "single", state: "complete", startedAt: 100, processTerminal: { version: 1, state: "unknown", runId: "run-a", runnerProcessInstanceId: "runner-a", reason: "process-tree-unverified" } });
			writeJson(path.join(asyncDir, "process-terminal.json"), { version: 1, state: "unknown", runId: "run-a", runnerProcessInstanceId: "runner-a", reason: "process-tree-unverified" });
			const unknownProof = getActiveAsyncCapacitySnapshot("session-a", 2, { rootDir });
			assert.equal(unknownProof.used, 0, "a terminal run stops charging capacity before its slot is released");
			assert.deepEqual(unknownProof.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "run-a"]]);
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof("run-a", "runner-a"));
			const observedProofSnapshot = getActiveAsyncCapacitySnapshot("session-a", 2, { rootDir });
			assert.equal(observedProofSnapshot.used, 0);
			assert.deepEqual(observedProofSnapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "run-a"]]);
			assert.equal(observedProofSnapshot.stale, undefined);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not delete a slot recreated while a terminal owner is released", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "runs", "run-a");
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-a", kind: "runner", asyncDir }, { rootDir, token: () => "token-a" });
			assert.ok(handle);
			handle.markStarted("runner-a");
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-a", sessionId: "session-a", mode: "single", state: "complete", startedAt: 100 });
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof("run-a", "runner-a"));

			let replacement: ReturnType<typeof acquireActiveAsyncCapacity>;
			const releasedSnapshot = getActiveAsyncCapacitySnapshot("session-a", 1, {
				rootDir,
				afterSlotRename: () => {
					replacement = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "runs", "run-b") }, { rootDir, token: () => "token-b" });
				},
			});
			assert.equal(releasedSnapshot.used, 1, "the slot admitted during the release is a fresh reservation and charges");
			assert.deepEqual(releasedSnapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "run-a"]]);
			assert.equal(slot(replacement).owner.runId, "run-b");
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("rolls back its own unstarted slot after another process's reconcile lets go of the slot", (t) => {
		const rootDir = tempRoot();
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "runs", "run-a") }, { rootDir });
			assert.ok(handle);
			const claimPath = path.join(rootDir, handle.owner.ownerSessionKey, "slot-0", "capacity.claim");
			const { openSync, rmSync, writeFileSync } = fsDefault;
			let attempts = 0;
			t.mock.method(fsDefault, "openSync", ((file: fs.PathLike, flags?: fs.OpenMode, ...rest: unknown[]) => {
				if (String(file) === claimPath && flags === "wx") {
					// Another Pi process's reconcile holds the slot's claim at the first try and is done by the next.
					if (attempts === 0) writeFileSync(claimPath, "other-process");
					else if (attempts === 1) rmSync(claimPath);
					attempts += 1;
				}
				return (openSync as (...args: unknown[]) => number)(file, flags, ...rest);
			}) as typeof fsDefault.openSync);
			syncBuiltinESMExports();
			let rolledBack: boolean;
			try {
				rolledBack = handle.rollback();
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(rolledBack, true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 0, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not delete a slot recreated during pre-start rollback", () => {
		const rootDir = tempRoot();
		try {
			const first = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "runs", "run-a") }, {
				rootDir,
				token: () => "token-a",
				afterSlotRename: () => {
					const replacement = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "runs", "run-b") }, { rootDir, token: () => "token-b" });
					assert.ok(replacement);
				},
			});
			assert.ok(first);
			assert.equal(first.rollback(), true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
			assert.equal(first.rollback(), false);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("restores a transferred source when revival fails before runner proceed", () => {
		const rootDir = tempRoot();
		const sourceDir = path.join(rootDir, "runs", "source");
		const failedDir = path.join(rootDir, "runs", "failed-revival");
		try {
			const source = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "source", kind: "runner", asyncDir: sourceDir }, { rootDir });
			assert.ok(source);
			source.markStarted("source-runner");
			writeJson(path.join(sourceDir, "status.json"), { runId: "source", sessionId: "session-a", mode: "single", state: "paused", startedAt: 100 });
			const transferred = transferActiveAsyncCapacity({ sessionId: "session-a", limit: 1, sourceRunId: "source", runId: "failed-revival", asyncDir: failedDir }, { rootDir });
			assert.ok(transferred);
			transferred.markStarted("failed-runner");
			assert.equal(transferred.rollbackBeforeRunnerProceed("failed-runner"), true);

			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
			const sourceInspection = inspectActiveAsyncCapacityOwner({ sessionId: "session-a", runId: "source", asyncDir: sourceDir }, { rootDir });
			assert.equal(sourceInspection.relation, "current");
			assert.equal(sourceInspection.owner?.runId, "source");
			assert.equal(inspectActiveAsyncCapacityOwner({ sessionId: "session-a", runId: "failed-revival", asyncDir: failedDir }, { rootDir }).relation, "none");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("releases capacity bound before runner proceed when startup is terminated", () => {
		const rootDir = tempRoot();
		const unboundDir = path.join(rootDir, "runs", "pre-bind");
		const asyncDir = path.join(rootDir, "runs", "pre-proceed");
		try {
			const unbound = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "pre-bind", kind: "runner", asyncDir: unboundDir }, { rootDir });
			assert.ok(unbound);
			assert.equal(unbound.rollbackBeforeRunnerProceed("pre-bind-runner"), false);
			assert.equal(unbound.rollback(), true);

			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "pre-proceed", kind: "runner", asyncDir }, { rootDir });
			assert.ok(handle);
			handle.markStarted("pre-proceed-runner");
			assert.equal(handle.rollback(), false);

			assert.equal(handle.rollbackBeforeRunnerProceed("other-runner"), false);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
			assert.equal(handle.rollbackBeforeRunnerProceed("pre-proceed-runner"), true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 0, limit: 1, queued: 0 });

			const bindFailure = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "pre-proceed-bind-failure", kind: "runner", asyncDir: path.join(rootDir, "runs", "pre-proceed-bind-failure") }, {
				rootDir,
				writeOwner() { throw new Error("simulated durable bind failure"); },
			});
			assert.ok(bindFailure);
			assert.throws(() => bindFailure.markStarted("pre-proceed-bind-failure-runner"), /simulated durable bind failure/);
			assert.equal(bindFailure.rollback(), false);
			assert.equal(bindFailure.rollbackBeforeRunnerProceed("pre-proceed-bind-failure-runner"), true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 0, limit: 1, queued: 0 });

			const divergent = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "pre-proceed-divergent", kind: "runner", asyncDir: path.join(rootDir, "runs", "pre-proceed-divergent") }, { rootDir });
			assert.ok(divergent);
			const unstartedOwner = { ...slot(divergent).owner };
			divergent.markStarted("pre-proceed-divergent-runner");
			writeJson(path.join(rootDir, activeAsyncCapacitySessionKey("session-a"), "slot-0", "owner.json"), unstartedOwner);
			assert.equal(divergent.rollback(), false);
			assert.equal(divergent.rollbackBeforeRunnerProceed("pre-proceed-divergent-runner"), true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 0, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not restore old source proof after a transferred runner starts", () => {
		const rootDir = tempRoot();
		const sourceDir = path.join(rootDir, "runs", "source");
		const revivedDir = path.join(rootDir, "runs", "revived");
		try {
			const source = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "source", kind: "runner", asyncDir: sourceDir }, { rootDir });
			assert.ok(source);
			source.markStarted("source-runner");
			writeJson(path.join(sourceDir, "status.json"), { runId: "source", sessionId: "session-a", mode: "single", state: "complete", startedAt: 100 });
			writeJson(path.join(sourceDir, "process-terminal.json"), observedProof("source", "source-runner"));
			const transferred = transferActiveAsyncCapacity({ sessionId: "session-a", limit: 1, sourceRunId: "source", runId: "revived", asyncDir: revivedDir }, { rootDir });
			assert.ok(transferred);
			writeJson(path.join(revivedDir, "status.json"), { runId: "revived", sessionId: "session-a", mode: "single", state: "failed", startedAt: 200, processTerminal: { version: 1, state: "not-started", runId: "revived", runnerProcessInstanceId: "revived-runner" } });
			transferred.markStarted("revived-runner");
			assert.equal(transferred.rollback(), false);

			const terminalSnapshot = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(terminalSnapshot.used, 0, "a failed run charges no capacity while its slot is retained");
			assert.deepEqual(terminalSnapshot.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "revived"]]);
			writeJson(path.join(revivedDir, "process-terminal.json"), observedProof("revived", "revived-runner"));
			const proofSnapshot = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(proofSnapshot.used, 0);
			assert.deepEqual(proofSnapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "revived"]]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reports transferred source runs as not owned", () => {
		const rootDir = tempRoot();
		const sourceDir = path.join(rootDir, "runs", "source");
		const nextDir = path.join(rootDir, "runs", "next");
		try {
			const source = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "source", kind: "runner", asyncDir: sourceDir }, { rootDir });
			assert.ok(source);
			source.markStarted("runner-source");
			writeJson(path.join(sourceDir, "status.json"), { runId: "source", sessionId: "session-a", mode: "single", state: "paused", startedAt: 100 });
			const next = transferActiveAsyncCapacity({ sessionId: "session-a", limit: 1, sourceRunId: "source", runId: "next", asyncDir: nextDir }, { rootDir });
			assert.ok(next);

			const inspection = inspectActiveAsyncCapacityOwner({ runId: "source", sessionId: "session-a", asyncDir: sourceDir }, { rootDir });

			assert.equal(inspection.relation, "source");
			assert.equal(inspection.owner?.runId, "next");
			assert.equal(inspection.release.state, "not-owned");
			assert.match(inspection.release.reason, /transferred to next/);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("transfers a paused reservation without changing usage", () => {
		const rootDir = tempRoot();
		const sourceDir = path.join(rootDir, "runs", "source");
		try {
			const source = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "source", kind: "runner", asyncDir: sourceDir }, { rootDir });
			assert.ok(source);
			source.markStarted("runner-source");
			writeJson(path.join(sourceDir, "status.json"), { runId: "source", sessionId: "session-a", mode: "single", state: "paused", startedAt: 100 });
			const next = transferActiveAsyncCapacity({ sessionId: "session-a", limit: 1, sourceRunId: "source", runId: "next", asyncDir: path.join(rootDir, "runs", "next") }, { rootDir });
			assert.ok(next);
			assert.equal(slot(next).owner.sourceRunId, "source");
			assert.equal(slot(next).owner.generation, 1);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir }), { used: 1, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("transfers an existing reservation after the cap is disabled", () => {
		const rootDir = tempRoot();
		const sourceDir = path.join(rootDir, "runs", "source");
		try {
			const source = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "source", kind: "runner", asyncDir: sourceDir }, { rootDir });
			assert.ok(source);
			source.markStarted("runner-source");
			writeJson(path.join(sourceDir, "status.json"), { runId: "source", sessionId: "session-a", mode: "single", state: "paused", startedAt: 100 });
			const next = transferActiveAsyncCapacity({ sessionId: "session-a", limit: undefined, sourceRunId: "source", runId: "next", asyncDir: path.join(rootDir, "runs", "next") }, { rootDir });
			assert.ok(next);
			assert.equal(slot(next).owner.runId, "next");
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", undefined, { rootDir }), { used: 1, limit: 0, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("releases terminal workflows despite stale step projections after the controller and async children stop", () => {
		const rootDir = tempRoot();
		const asyncRoot = path.join(rootDir, "runs");
		const workflowDir = path.join(asyncRoot, "workflow");
		const childDir = path.join(asyncRoot, "child");
		try {
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow", kind: "workflow", asyncDir: workflowDir }, { rootDir });
			assert.ok(workflow);
			workflow.markWorkflowStarted();
			writeJson(path.join(workflowDir, "status.json"), { runId: "workflow", sessionId: "session-a", mode: "workflow", state: "complete", startedAt: 100, steps: [{ agent: "worker", workflowKey: "foreground", async: false, status: "running" }] });
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir, liveWorkflowRunIds: new Set(["workflow"]) }), { used: 1, limit: 1, queued: 0 }, "a live workflow controller charges even after its row says complete");
			const releasedWorkflow = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(releasedWorkflow.used, 0);
			assert.deepEqual(releasedWorkflow.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]]);

			const second = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow-2", kind: "workflow", asyncDir: workflowDir }, { rootDir });
			assert.ok(second);
			second.markWorkflowStarted();
			writeJson(path.join(workflowDir, "status.json"), { runId: "workflow-2", sessionId: "session-a", mode: "workflow", state: "failed", startedAt: 100, steps: [{ agent: "worker", workflowKey: "async", runId: "child", async: true, status: "running" }] });
			writeJson(path.join(childDir, "status.json"), { runId: "child", sessionId: "session-a", mode: "single", state: "complete", startedAt: 100, processTerminal: { version: 1, state: "unknown", runId: "child", runnerProcessInstanceId: "runner-child", reason: "process-tree-unverified" } });
			writeJson(path.join(childDir, "process-terminal.json"), { version: 1, state: "unknown", runId: "child", runnerProcessInstanceId: "runner-child", reason: "process-tree-unverified" });
			const retainedWorkflow = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(retainedWorkflow.used, 0, "the workflow's row is terminal, so its slot charges nothing while it is kept");
			assert.deepEqual(retainedWorkflow.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow-2"]]);
			writeJson(path.join(childDir, "process-terminal.json"), observedProof("child", "runner-child"));
			const proofWorkflow = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(proofWorkflow.used, 0);
			assert.deepEqual(proofWorkflow.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow-2"]]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retains terminal workflows while a resumed async child lacks observed proof", () => {
		const rootDir = tempRoot();
		const asyncRoot = path.join(rootDir, "runs");
		const workflowDir = path.join(asyncRoot, "workflow");
		const childDir = path.join(asyncRoot, "revived-child");
		try {
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow", kind: "workflow", asyncDir: workflowDir }, { rootDir });
			assert.ok(workflow);
			workflow.markWorkflowStarted();
			writeJson(path.join(workflowDir, "status.json"), { runId: "workflow", sessionId: "session-a", mode: "workflow", state: "failed", startedAt: 100, steps: [{ agent: "worker", workflowKey: "resume", runId: "revived-child", async: true, status: "failed" }] });
			writeJson(path.join(childDir, "status.json"), { runId: "revived-child", sessionId: "session-a", mode: "single", state: "failed", startedAt: 100, processTerminal: { version: 1, state: "not-started", runId: "revived-child", runnerProcessInstanceId: "runner-child" } });

			const retained = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(retained.used, 0, "a terminal workflow charges no capacity while its slot is retained");
			assert.deepEqual(retained.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]]);
			writeJson(path.join(childDir, "process-terminal.json"), observedProof("revived-child", "runner-child"));
			const released = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(released.used, 0);
			assert.deepEqual(released.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("releases terminal workflows when a child is marked failed before launch identity exists", () => {
		const rootDir = tempRoot();
		const workflowDir = path.join(rootDir, "runs", "workflow");
		try {
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow", kind: "workflow", asyncDir: workflowDir }, { rootDir });
			assert.ok(workflow);
			workflow.markWorkflowStarted();
			writeJson(path.join(workflowDir, "status.json"), {
				runId: "workflow",
				sessionId: "session-a",
				mode: "workflow",
				state: "failed",
				startedAt: 100,
				steps: [{ agent: "worker", workflowKey: "prep-failure", status: "failed", async: false, error: "gate cannot be combined with acceptance" }],
			});

			const snapshot = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir });
			assert.equal(snapshot.used, 0);
			assert.deepEqual(snapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]]);
			assert.match(snapshot.released![0]!.reason, /observed proof/);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("releases terminal workflows at once when an async child's launch failed before a runner existed", () => {
		const rootDir = tempRoot();
		const asyncRoot = path.join(rootDir, "runs");
		const workflowDir = path.join(asyncRoot, "workflow");
		try {
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow", kind: "workflow", asyncDir: workflowDir }, { rootDir });
			assert.ok(workflow);
			workflow.markWorkflowStarted();
			writeJson(path.join(asyncRoot, "child", "mission.json"), {});
			writeJson(path.join(workflowDir, "status.json"), {
				runId: "workflow",
				sessionId: "session-a",
				mode: "workflow",
				state: "complete",
				startedAt: 100,
				endedAt: 200,
				steps: [{ agent: "worker", workflowKey: "launch-failure", runId: "child", async: true, status: "failed", error: "Failed to start async run 'child': cwd is missing" }],
			});

			const snapshot = getActiveAsyncCapacitySnapshot("session-a", 1, { rootDir, now: () => 201 });
			assert.equal(snapshot.used, 0);
			assert.deepEqual(snapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]]);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reclaims only old failed runs with dead runners under the abandoned-timeout policy", () => {
		// The grace runs from the observed process start, not from a file's mtime: a run whose start
		// is older than the window is releasable the moment its runner is provably gone.
		const cases = [
			{ name: "dead old", state: "failed", pidLiveness: "dead" as const, startedAt: 0, threshold: 1_000, releases: true },
			{ name: "dead recent", state: "failed", pidLiveness: "dead" as const, startedAt: 9_500, threshold: 1_000, releases: false },
			{ name: "alive old", state: "failed", pidLiveness: "alive" as const, startedAt: 0, threshold: 1_000, releases: false },
			{ name: "unknown old", state: "failed", pidLiveness: "unknown" as const, startedAt: 0, threshold: 1_000, releases: false },
			{ name: "strict mode", state: "failed", pidLiveness: "dead" as const, startedAt: 0, threshold: false as const, releases: false },
			{ name: "successful old", state: "complete", pidLiveness: "dead" as const, startedAt: 0, threshold: 1_000, releases: false },
			{ name: "no observed start", state: "failed", pidLiveness: "dead" as const, startedAt: undefined, threshold: 1_000, releases: false },
			{ name: "held lease, dead pid", state: "failed", pidLiveness: "dead" as const, startedAt: 0, lease: "held" as const, threshold: 1_000, releases: false },
			{ name: "free lease, unreadable pid", state: "failed", pidLiveness: "unknown" as const, startedAt: 0, lease: "free" as const, threshold: 1_000, releases: true },
			{ name: "free lease, recent start", state: "failed", pidLiveness: "dead" as const, startedAt: 9_500, lease: "free" as const, threshold: 1_000, releases: false },
		];
		for (const [index, testCase] of cases.entries()) {
			const rootDir = tempRoot();
			const asyncDir = path.join(rootDir, "runs", `run-${index}`);
			try {
				const handle = acquireActiveAsyncCapacity({ sessionId: "session-policy", limit: 1, runId: `run-${index}`, kind: "runner", asyncDir }, { rootDir });
				assert.ok(handle);
				handle.markStarted(`runner-${index}`);
				writeJson(path.join(asyncDir, "status.json"), {
					runId: `run-${index}`,
					sessionId: "session-policy",
					mode: "single",
					state: testCase.state,
					pid: 50_000 + index,
					...(testCase.startedAt !== undefined ? { startedAt: testCase.startedAt } : {}),
					processTerminal: { version: 1, state: "unknown", runId: `run-${index}`, runnerProcessInstanceId: `runner-${index}`, reason: "stale-repair" },
				});
				const options = {
					rootDir,
					now: () => 10_000,
					pidLiveness: () => testCase.pidLiveness,
					runnerLease: () => testCase.lease ?? "absent" as const,
					abandonedSlotReleaseAfterMs: testCase.threshold,
				};
				const inspection = inspectActiveAsyncCapacityOwner({ runId: `run-${index}`, sessionId: "session-policy", asyncDir }, options);
				assert.equal(inspection.release.state, testCase.releases ? "releasable" : "retained", testCase.name);
				const snapshot = getActiveAsyncCapacitySnapshot("session-policy", 1, options);
				if (testCase.releases) {
					assert.match(inspection.release.reason, /abandoned-timeout/);
					assert.match(inspection.release.reason, /process proof unknown/);
					assert.equal(snapshot.used, 0, testCase.name);
					assert.deepEqual(snapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, `run-${index}`]], testCase.name);
					assert.equal(snapshot.stale, undefined, testCase.name);
					assert.match(fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf-8"), /"releasedBy":"abandoned-timeout"/);
					assert.match(fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf-8"), /"type":"subagent\.capacity\.released"/);
				} else if (testCase.lease === "held") {
					// A held lease is a live runner, so the slot charges even though the row says failed.
					assert.equal(snapshot.used, 1, testCase.name);
				} else {
					// Terminal, and kept because the release policy cannot prove the runner gone: it is
					// reported with that reason and charges nothing.
					assert.equal(snapshot.used, 0, testCase.name);
					assert.equal(snapshot.released, undefined, testCase.name);
					assert.deepEqual(snapshot.stale?.map((fact) => [fact.slot, fact.runId]), [[0, `run-${index}`]], testCase.name);
				}
			} finally {
				fs.rmSync(rootDir, { recursive: true, force: true });
			}
		}
	});

	it("keeps a slot whose runner holds the lease even when its recorded PID namespace changed", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "runs", "run-namespace-change");
		try {
			const handle = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "run-namespace-change", kind: "runner", asyncDir }, { rootDir });
			assert.ok(handle);
			handle.markStarted("runner-namespace-change");
			// Recorded in one jail launch (pid:[4026533243]) and observed in the next
			// (pid:[4026532691]): the pid reads dead here while the runner is alive, which is the
			// shape that reaped three live runs. The lease is the proof that outranks the pid.
			writeJson(path.join(asyncDir, "status.json"), {
				runId: "run-namespace-change",
				sessionId: "session-a",
				mode: "single",
				state: "failed",
				pid: 22_417,
				pidNamespaceScope: "pid:[4026533243]",
				startedAt: 0,
				processTerminal: { version: 1, state: "unknown", runId: "run-namespace-change", runnerProcessInstanceId: "runner-namespace-change", reason: "stale-repair" },
			});
			const options = {
				rootDir,
				now: () => 10_000,
				pidLiveness: () => "dead" as const,
				pidNamespaceScope: () => "pid:[4026532691]",
				runnerLease: () => "held" as const,
				abandonedSlotReleaseAfterMs: 1_000,
			};
			const inspection = inspectActiveAsyncCapacityOwner({ runId: "run-namespace-change", sessionId: "session-a", asyncDir }, options);
			assert.equal(inspection.release.state, "retained");
			assert.match(inspection.release.reason, /lease is held by a live process/);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session-a", 1, options), { used: 1, limit: 1, queued: 0 });
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("reclaims a terminal workflow only when every unresolved async child is an old terminal run with a dead runner", () => {
		type Child = { state: string; startedAt?: number; pid?: "dead" | "alive"; sessionId?: string; runnerId?: unknown; pidNamespace?: string; processTerminal?: Record<string, unknown> };
		const abandoned: Child = { state: "failed", startedAt: 0, pid: "dead" };
		const cases: Array<{ name: string; children: Child[]; endedAt?: number; threshold?: number | false; releases: boolean }> = [
			{ name: "abandoned children", children: [abandoned, abandoned], releases: true },
			{ name: "later child still running", children: [abandoned, { state: "running" }], releases: false },
			{ name: "workflow ended recently", children: [abandoned], endedAt: 9_500, releases: false },
			{ name: "child started recently", children: [{ ...abandoned, startedAt: 9_500 }], releases: false },
			{ name: "stopped and complete children", children: [{ ...abandoned, state: "stopped" }, { ...abandoned, state: "complete" }], releases: true },
			// A stopped result repaired after its launcher was gone (#2863).
			{ name: "observer-unavailable stopped child", children: [abandoned, { ...abandoned, state: "stopped", processTerminal: { version: 1, state: "unknown", runId: "child-1", runnerProcessInstanceId: "observer-unavailable", reason: "observer-unavailable" } }], releases: true },
			{ name: "paused child", children: [{ ...abandoned, state: "paused" }], releases: false },
			{ name: "stopped child runner alive", children: [{ ...abandoned, state: "stopped", pid: "alive" }], releases: false },
			{ name: "child runner alive", children: [{ ...abandoned, pid: "alive" }], releases: false },
			{ name: "child runner in another PID namespace", children: [{ ...abandoned, pidNamespace: "pid:[2]" }], releases: false },
			{ name: "child from another session", children: [{ ...abandoned, sessionId: "other-session" }], releases: false },
			{ name: "malformed child runner identity", children: [{ ...abandoned, runnerId: 42 }], releases: false },
			{ name: "strict mode", children: [abandoned], threshold: false, releases: false },
		];
		for (const testCase of cases) {
			const rootDir = tempRoot();
			const asyncRoot = path.join(rootDir, "runs");
			const workflowDir = path.join(asyncRoot, "workflow");
			const pids = new Map<number, "dead" | "alive">();
			try {
				const workflow = acquireActiveAsyncCapacity({ sessionId: "session-a", limit: 1, runId: "workflow", kind: "workflow", asyncDir: workflowDir }, { rootDir });
				assert.ok(workflow);
				workflow.markWorkflowStarted();
				const steps = testCase.children.map((child, index) => {
					const runId = `child-${index}`;
					const pid = 50_000 + index;
					pids.set(pid, child.pid ?? "alive");
					writeJson(path.join(asyncRoot, runId, "status.json"), { runId, sessionId: child.sessionId ?? "session-a", mode: "single", state: child.state, pid, pidNamespaceScope: child.pidNamespace ?? "pid:[1]", startedAt: child.startedAt ?? 0, processTerminal: child.processTerminal ?? { version: 1, state: "pending", runId, runnerProcessInstanceId: child.runnerId ?? `runner-${index}` } });
					writeJson(path.join(asyncRoot, runId, "process-terminal.json"), { version: 1, state: "pending", runId, runnerProcessInstanceId: `runner-${index}` });
					return { agent: "worker", workflowKey: runId, runId, async: true, status: child.state };
				});
				writeJson(path.join(workflowDir, "status.json"), { runId: "workflow", sessionId: "session-a", mode: "workflow", state: "failed", startedAt: 0, endedAt: testCase.endedAt ?? 0, steps });
				const options = { rootDir, now: () => 10_000, pidLiveness: (pid: number) => pids.get(pid) ?? "unknown" as const, pidNamespaceScope: () => "pid:[1]", abandonedSlotReleaseAfterMs: testCase.threshold ?? 1_000 };

				const inspection = inspectActiveAsyncCapacityOwner({ runId: "workflow", sessionId: "session-a" }, options);
				assert.equal(inspection.release.state, testCase.releases ? "releasable" : "retained", testCase.name);
				// The workflow's own row is terminal in every case, so it charges nothing either way; a
				// kept slot is reported with the reason it is kept instead of disappearing from the count.
				const snapshot = getActiveAsyncCapacitySnapshot("session-a", 1, options);
				assert.equal(snapshot.used, 0, testCase.name);
				if (testCase.releases) {
					assert.deepEqual(snapshot.released?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]], testCase.name);
					assert.equal(snapshot.stale, undefined, testCase.name);
				} else {
					assert.equal(snapshot.released, undefined, testCase.name);
					assert.deepEqual(snapshot.stale?.map((fact) => [fact.slot, fact.runId]), [[0, "workflow"]], testCase.name);
				}
				if (testCase.releases) {
					const event = JSON.parse(fs.readFileSync(path.join(workflowDir, "events.jsonl"), "utf-8"));
					assert.equal(event.releasedBy, "abandoned-timeout");
					assert.equal(event.processProof, "unknown");
					assert.equal(event.controller, "unregistered");
					assert.deepEqual(event.abandonedChildren.map((child: { runId: string; state: string }) => [child.runId, child.state]), testCase.children.map((child, index) => [`child-${index}`, child.state]));
				}
			} finally {
				fs.rmSync(rootDir, { recursive: true, force: true });
			}
		}
	});
});

describe("active async capacity queue", () => {
	it("writes a durable FIFO entry and reports the position at admission", () => {
		const rootDir = tempRoot();
		let now = 500;
		try {
			const first = acquireActiveAsyncCapacity({ sessionId: "session-q", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(first);
			const second = acquireActiveAsyncCapacity({ sessionId: "session-q", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir, now: () => now });
			const third = acquireActiveAsyncCapacity({ sessionId: "session-q", limit: 1, runId: "run-c", kind: "runner", asyncDir: path.join(rootDir, "run-c") }, { rootDir, now: () => now });
			assert.ok(second?.kind === "queue" && third?.kind === "queue");
			assert.equal(second.queuePosition, 1);
			assert.equal(third.queuePosition, 2);
			assert.equal(third.queueLength, 2);
			const entries = listActiveAsyncCapacityQueue("session-q", { rootDir });
			assert.deepEqual(entries.map((entry) => entry.runId), ["run-b", "run-c"]);
			assert.deepEqual(entries[0], {
				version: 1,
				runId: "run-b",
				asyncDir: path.join(rootDir, "run-b"),
				sessionId: "session-q",
				enqueuedAt: 500,
				seq: 0,
				kind: "runner",
			});
			assert.equal(entries[1]!.seq, 1);
			const queueDir = path.join(rootDir, activeAsyncCapacitySessionKey("session-q"), "queue");
			// The derived selection index sits beside the entry files; it is not an entry.
			assert.deepEqual(fs.readdirSync(queueDir).filter((name) => name !== "index.json").sort(), ["0000000000000500-00000000.json", "0000000000000500-00000001.json"]);
			now = 501;
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("pumps queued runs FIFO into freed slots and never leaves the entry behind", () => {
		const rootDir = tempRoot();
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-p", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			const b = acquireActiveAsyncCapacity({ sessionId: "session-p", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir });
			const c = acquireActiveAsyncCapacity({ sessionId: "session-p", limit: 1, runId: "run-c", kind: "runner", asyncDir: path.join(rootDir, "run-c") }, { rootDir });
			assert.ok(b?.kind === "queue" && c?.kind === "queue");
			const launched: string[] = [];
			const handles = new Map<string, ActiveAsyncCapacityHandle>();
			for (const runId of ["run-b", "run-c"]) {
				registerQueuedActiveAsyncCapacityLaunch({
					runId,
					sessionId: "session-p",
					launch: (handle) => { launched.push(runId); handles.set(runId, handle); },
				});
			}
			assert.equal(slot(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue("session-p", { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["run-b"]);
			// The freed slot is charged by run-b, and run-c is depth beside it — never inside `used`.
			const afterPump = getActiveAsyncCapacitySnapshot("session-p", 1, { rootDir });
			assert.deepEqual({ used: afterPump.used, limit: afterPump.limit, queued: afterPump.queued }, { used: 1, limit: 1, queued: 1 });
			assert.deepEqual(afterPump.queuedEntries?.map((entry) => entry.runId), ["run-c"]);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-p", { rootDir }).map((entry) => entry.runId), ["run-c"]);
			assert.equal(pumpActiveAsyncCapacityQueue("session-p", { rootDir, limit: 1 }), 0, "a full session launches nothing");
			assert.equal(slot(handles.get("run-b")).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue("session-p", { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["run-b", "run-c"]);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-p", { rootDir }), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("refuses a blockedBy that names no run when a resolver is supplied", () => {
		const rootDir = tempRoot();
		const blockerState = (runId: string) => runId === "ghost" ? "missing" as const : "active" as const;
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-refuse", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			assert.throws(
				() => acquireActiveAsyncCapacity({ sessionId: "session-refuse", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b"), blockedBy: ["ghost"] }, { rootDir, blockerState }),
				/no run record/,
				"a blocker with no run record can never become terminal, so the door refuses it",
			);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-refuse", { rootDir }), [], "the refused enqueue leaves no entry behind");
			// An entry written without a resolver still gets in; the pump's backstop retires it.
			const queued = acquireActiveAsyncCapacity({ sessionId: "session-refuse", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b"), blockedBy: ["ghost"] }, { rootDir });
			assert.ok(queued?.kind === "queue");
			writeJson(path.join(rootDir, "run-b", "status.json"), {
				runId: "run-b", sessionId: "session-refuse", mode: "single", state: "queued", queuedFor: "capacity", startedAt: 100, lastUpdate: 100,
			});
			assert.equal(pumpActiveAsyncCapacityQueue("session-refuse", { rootDir, limit: 1, blockerState }), 0);
			const status = JSON.parse(fs.readFileSync(path.join(rootDir, "run-b", "status.json"), "utf-8"));
			assert.equal(status.state, "failed");
			assert.match(status.error, /no run record/);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-refuse", { rootDir }), []);
			assert.equal(slot(occupant).rollback(), true);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("re-admits a queued workflow as a workflow, not as a runner", () => {
		const rootDir = tempRoot();
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-kind", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			const queuedWorkflow = acquireActiveAsyncCapacity({ sessionId: "session-kind", limit: 1, runId: "run-wf", kind: "workflow", asyncDir: path.join(rootDir, "run-wf") }, { rootDir });
			assert.ok(queuedWorkflow?.kind === "queue");
			assert.deepEqual(listActiveAsyncCapacityQueue("session-kind", { rootDir }).map((entry) => [entry.runId, entry.kind]), [["run-wf", "workflow"]], "the durable entry carries the kind the pump re-admits");
			const launched: string[] = [];
			let launchedKind: string | undefined;
			registerQueuedActiveAsyncCapacityLaunch({ runId: "run-wf", sessionId: "session-kind", launch: (handle) => { launched.push("run-wf"); launchedKind = handle.owner.kind; } });
			assert.equal(slot(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue("session-kind", { rootDir, limit: 1 }), 1);
			assert.deepEqual(launched, ["run-wf"]);
			assert.equal(launchedKind, "workflow");
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("retires a queued entry no live process can spawn and says why on the row", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "run-orphan");
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-o", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			const queued = acquireActiveAsyncCapacity({ sessionId: "session-o", limit: 1, runId: "run-orphan", kind: "runner", asyncDir }, { rootDir });
			assert.ok(queued?.kind === "queue");
			writeJson(path.join(asyncDir, "status.json"), {
				runId: "run-orphan", sessionId: "session-o", mode: "single", state: "queued", queuedFor: "capacity", startedAt: 100, lastUpdate: 100,
			});
			assert.equal(pumpActiveAsyncCapacityQueue("session-o", { rootDir, limit: 1, retireUnregistered: true }), 0);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(status.state, "failed");
			assert.match(status.error, /lost when the parent Pi process exited/);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-o", { rootDir }), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("drops a queued entry whose row was stopped before the slot freed", () => {
		const rootDir = tempRoot();
		const asyncDir = path.join(rootDir, "run-stopped");
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-s", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			const queued = acquireActiveAsyncCapacity({ sessionId: "session-s", limit: 1, runId: "run-stopped", kind: "runner", asyncDir }, { rootDir });
			assert.ok(queued?.kind === "queue");
			writeJson(path.join(asyncDir, "status.json"), { runId: "run-stopped", sessionId: "session-s", mode: "single", state: "stopped", queuedFor: "capacity", startedAt: 100 });
			let launches = 0;
			registerQueuedActiveAsyncCapacityLaunch({ runId: "run-stopped", sessionId: "session-s", launch: () => { launches += 1; } });
			assert.equal(slot(occupant).rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue("session-s", { rootDir, limit: 1 }), 0);
			assert.equal(launches, 0, "a stopped run is never spawned");
			assert.deepEqual(listActiveAsyncCapacityQueue("session-s", { rootDir }), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("does not spawn a queued run that already holds a slot after an interrupted pump", () => {
		const rootDir = tempRoot();
		try {
			const occupant = acquireActiveAsyncCapacity({ sessionId: "session-i", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
			assert.ok(occupant);
			const queued = acquireActiveAsyncCapacity({ sessionId: "session-i", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir });
			assert.ok(queued?.kind === "queue");
			let launches = 0;
			registerQueuedActiveAsyncCapacityLaunch({ runId: "run-b", sessionId: "session-i", launch: () => { launches += 1; } });
			assert.equal(slot(occupant).rollback(), true);
			// The pump acquired the slot, then died before it removed the entry and spawned.
			const acquired = acquireActiveAsyncCapacity({ sessionId: "session-i", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b"), queueWhenFull: false }, { rootDir });
			assert.ok(acquired?.kind === "slot");
			assert.equal(pumpActiveAsyncCapacityQueue("session-i", { rootDir, limit: 1 }), 0);
			assert.equal(launches, 0);
			assert.deepEqual(listActiveAsyncCapacityQueue("session-i", { rootDir }), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});

	it("memoizes the per-dispatch queue listing until the directory changes", (t) => {
		const rootDir = tempRoot();
		try {
			clearActiveAsyncCapacityQueueMemoForTests();
		const occupant = acquireActiveAsyncCapacity({ sessionId: "session-memo", limit: 1, runId: "run-a", kind: "runner", asyncDir: path.join(rootDir, "run-a") }, { rootDir });
		assert.ok(occupant);
		const queued = acquireActiveAsyncCapacity({ sessionId: "session-memo", limit: 1, runId: "run-b", kind: "runner", asyncDir: path.join(rootDir, "run-b") }, { rootDir });
		assert.ok(queued?.kind === "queue");
		const first = listActiveAsyncCapacityQueue("session-memo", { rootDir });
		assert.deepEqual(first.map((entry) => entry.runId), ["run-b"]);
		const scansAfterFirst = activeAsyncCapacityQueueMemoForTests.scans;
		// A repeat listing on a quiescent directory returns the identical result without re-reading.
		let reads = 0;
		const readFileSync = fsDefault.readFileSync;
		t.mock.method(fsDefault, "readFileSync", (...args: unknown[]) => {
			reads += 1;
			return Reflect.apply(readFileSync as (...args: unknown[]) => unknown, fsDefault, args) as never;
		});
		syncBuiltinESMExports();
		try {
			const second = listActiveAsyncCapacityQueue("session-memo", { rootDir });
			assert.deepEqual(second, first);
			assert.equal(reads, 0, "memo hit returns the identical result without re-reading entry files");
			assert.equal(activeAsyncCapacityQueueMemoForTests.scans, scansAfterFirst, "memo hit performs no full scan");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
		// Mutating a returned copy must not poison the memo.
		first[0]!.runId = "mutated";
		assert.equal(listActiveAsyncCapacityQueue("session-memo", { rootDir })[0]!.runId, "run-b");
		assert.equal(activeAsyncCapacityQueueMemoForTests.scans, scansAfterFirst);
		// A local writer invalidates: the next call rescans and sees the new entry.
		const queuedSecond = acquireActiveAsyncCapacity({ sessionId: "session-memo", limit: 1, runId: "run-c", kind: "runner", asyncDir: path.join(rootDir, "run-c") }, { rootDir });
		assert.ok(queuedSecond?.kind === "queue");
		assert.deepEqual(listActiveAsyncCapacityQueue("session-memo", { rootDir }).map((entry) => entry.runId), ["run-b", "run-c"]);
		assert.equal(activeAsyncCapacityQueueMemoForTests.scans, scansAfterFirst + 1);
		// Bumping the directory mtime with identical content rescans to the same result.
		const queueDir = path.join(rootDir, activeAsyncCapacitySessionKey("session-memo"), "queue");
		fs.utimesSync(queueDir, new Date(), new Date());
		assert.deepEqual(listActiveAsyncCapacityQueue("session-memo", { rootDir }).map((entry) => entry.runId), ["run-b", "run-c"]);
		assert.equal(activeAsyncCapacityQueueMemoForTests.scans, scansAfterFirst + 1 + 1, "mtime change invalidates the memo");
		// An external removal is reflected on the next call: stale at most one scan.
		const entryFiles = fs.readdirSync(queueDir).filter((name) => name.endsWith(".json") && name !== "index.json").sort();
		assert.equal(entryFiles.length, 2);
		fs.rmSync(path.join(queueDir, entryFiles[1]!));
		assert.equal(listActiveAsyncCapacityQueue("session-memo", { rootDir }).length, 1);
		assert.equal(activeAsyncCapacityQueueMemoForTests.scans, scansAfterFirst + 3);
		assert.equal(slot(occupant).rollback(), true);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});
