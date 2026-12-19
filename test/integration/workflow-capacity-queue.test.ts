import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createEventBus, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { installAsyncExecutionHooks, available, createSubagentExecutor, tempDir, waitForAsyncState, ASYNC_DIR } from "../support/async-execution-fixture.ts";
import {
	ACTIVE_ASYNC_CAPACITY_DIR,
	acquireActiveAsyncCapacity,
	activeAsyncCapacitySessionKey,
	getActiveAsyncCapacitySnapshot,
	inspectActiveAsyncCapacityOwner,
	listActiveAsyncCapacityQueue,
	pumpActiveAsyncCapacityQueue,
	unregisterQueuedActiveAsyncCapacityLaunch,
	type ActiveAsyncCapacityAdmission,
	type ActiveAsyncCapacityHandle,
} from "../../src/runs/background/active-async-capacity.ts";

function slotOf(admission: ActiveAsyncCapacityAdmission | undefined): ActiveAsyncCapacityHandle {
	assert.ok(admission);
	assert.equal(admission.kind, "slot");
	return admission as ActiveAsyncCapacityHandle;
}

function makeWorkflowExecutor(config: Record<string, unknown> = {}) {
	return createSubagentExecutor!({
		pi: { events: createEventBus(), getSessionName: () => undefined, sendMessage() {} },
		state: { baseCwd: tempDir, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null },
		config: { maxActiveAsyncRunsPerSession: 1, ...config },
		asyncByDefault: false,
		tempArtifactsDir: tempDir,
		getSubagentSessionRoot: () => tempDir,
		expandTilde: (value: string) => value,
		discoverAgents: () => ({ agents: [makeAgent("worker")] }),
	});
}

function contextFor(sessionId: string) {
	const context = makeMinimalCtx(tempDir);
	context.sessionManager.getSessionId = () => sessionId;
	return context;
}

function holdOnlySlot(sessionId: string): ActiveAsyncCapacityHandle {
	return slotOf(acquireActiveAsyncCapacity({
		sessionId,
		limit: 1,
		runId: "occupant-runner",
		kind: "runner",
		asyncDir: path.join(tempDir, "occupant-runner"),
	}));
}

describe("a workflow launch at the capacity cap", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("queues a workflow launch at the cap and launches it when a slot frees", async () => {
		const sessionId = "session-workflow-queue";
		const occupant = holdOnlySlot(sessionId);
		const executor = makeWorkflowExecutor();
		let asyncDir: string | undefined;
		try {
			const launch = await executor.execute("workflow-queued", { workflowScript: "return 'done'", async: true, output: false }, new AbortController().signal, undefined, contextFor(sessionId));
			assert.equal(launch.isError, undefined, launch.content.map((item) => item.text).join("\n"));
			const text = launch.content.map((item) => item.text).join("\n");
			assert.match(text, /queued at capacity \(position 1 of 1\)/, "a launch at the cap says it queued and where it sits");
			assert.equal((launch.details as { queuedFor?: string }).queuedFor, "capacity");
			const asyncId = launch.details?.asyncId;
			assert.ok(asyncId, "the queued launch still identifies its run");
			asyncDir = path.join(ASYNC_DIR, asyncId);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) as { state?: string; queuedFor?: string };
			assert.deepEqual({ state: status.state, queuedFor: status.queuedFor }, { state: "queued", queuedFor: "capacity" });
			const queuedSnapshot = getActiveAsyncCapacitySnapshot(sessionId, 1);
			assert.deepEqual({ used: queuedSnapshot.used, limit: queuedSnapshot.limit, queued: queuedSnapshot.queued }, { used: 1, limit: 1, queued: 1 }, "the queued workflow is depth beside the runner's slot, never a second charge");
			assert.deepEqual(listActiveAsyncCapacityQueue(sessionId).map((entry) => [entry.runId, entry.kind]), [[asyncId, "workflow"]], "the durable entry keeps the kind the pump must re-admit");

			assert.equal(occupant.rollback(), true);
			assert.equal(pumpActiveAsyncCapacityQueue(sessionId, { limit: 1 }), 1);
			const inspection = inspectActiveAsyncCapacityOwner({ runId: asyncId, sessionId });
			assert.equal(inspection.owner?.kind, "workflow", "the freed slot is held by a workflow, not a runner");
			const running = await waitForAsyncState(asyncId, (candidate) => candidate.state === "running", 10_000);
			assert.equal(running.state, "running");
			const freedSnapshot = getActiveAsyncCapacitySnapshot(sessionId, 1);
			assert.deepEqual({ used: freedSnapshot.used, queued: freedSnapshot.queued }, { used: 1, queued: 0 });
			await waitForAsyncState(asyncId, (candidate) => candidate.state === "complete", 10_000);
		} finally {
			if (asyncDir) fs.rmSync(asyncDir, { recursive: true, force: true });
			fs.rmSync(path.join(ACTIVE_ASYNC_CAPACITY_DIR, activeAsyncCapacitySessionKey(sessionId)), { recursive: true, force: true });
		}
	});

	it("never refuses a workflow launch at the cap", async () => {
		const sessionId = "session-workflow-no-refusal";
		const occupant = holdOnlySlot(sessionId);
		const executor = makeWorkflowExecutor();
		let asyncId: string | undefined;
		try {
			const launch = await executor.execute("workflow-no-refusal", { workflowScript: "return 'done'", async: true, output: false }, new AbortController().signal, undefined, contextFor(sessionId));
			asyncId = launch.details?.asyncId;
			assert.equal(launch.isError, undefined, "a full session queues instead of failing the tool call");
			assert.doesNotMatch(launch.content.map((item) => item.text).join("\n"), /capacity exhausted/);
			assert.match(launch.content.map((item) => item.text).join("\n"), /queued at capacity/);
			assert.ok(asyncId);
		} finally {
			assert.equal(occupant.rollback(), true);
			unregisterQueuedActiveAsyncCapacityLaunch(asyncId ?? "");
			if (asyncId) fs.rmSync(path.join(ASYNC_DIR, asyncId), { recursive: true, force: true });
			fs.rmSync(path.join(ACTIVE_ASYNC_CAPACITY_DIR, activeAsyncCapacitySessionKey(sessionId)), { recursive: true, force: true });
		}
	});

	it("retires a queued workflow after a restart like a queued runner", async () => {
		const sessionId = "session-workflow-restart";
		const occupant = holdOnlySlot(sessionId);
		const executor = makeWorkflowExecutor();
		let asyncDir: string | undefined;
		try {
			const launch = await executor.execute("workflow-restart", { workflowScript: "return 'done'", async: true, output: false }, new AbortController().signal, undefined, contextFor(sessionId));
			const asyncId = launch.details?.asyncId;
			assert.ok(asyncId);
			asyncDir = path.join(ASYNC_DIR, asyncId);
			// A parent restart loses the in-process launch thunk; the restored pump must retire the row.
			unregisterQueuedActiveAsyncCapacityLaunch(asyncId);
			assert.equal(pumpActiveAsyncCapacityQueue(sessionId, { limit: 1, retireUnregistered: true }), 0);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")) as { state?: string; error?: string };
			assert.equal(status.state, "failed");
			assert.match(status.error ?? "", /Relaunch the run\./);
			assert.deepEqual(listActiveAsyncCapacityQueue(sessionId), []);
			assert.equal(occupant.rollback(), true);
		} finally {
			if (asyncDir) fs.rmSync(asyncDir, { recursive: true, force: true });
			fs.rmSync(path.join(ACTIVE_ASYNC_CAPACITY_DIR, activeAsyncCapacitySessionKey(sessionId)), { recursive: true, force: true });
		}
	});
});
