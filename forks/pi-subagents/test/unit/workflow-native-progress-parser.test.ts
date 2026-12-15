import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWorkflowChildSummary, workflowChildProgress, workflowChildSummary } from "../../src/workflows/workflow-child-summary.ts";
import type { AgentProgress } from "../../src/shared/types.ts";

interface ActivityFixture {
	nativeProgress: { lastRequestAt: number; currentRequestAt?: number; phase?: "streaming"; lastProgressAt?: number; extra?: string };
	toolCount?: number;
	extra?: string;
}

function summaryWithActivity(activity: ActivityFixture) {
	const progress: AgentProgress = {
		agent: "worker", status: "running", toolCount: 0, tokens: 0, durationMs: 0,
		task: "task", recentTools: [], recentOutput: [],
	};
	const summary = workflowChildSummary({ parentToolCallId: "tool", workflowRunId: "wf", workflowState: "running", inventoryComplete: false,
		trace: [{ operation: "run", key: "worker", state: "started" }], progress: new Map([["worker", workflowChildProgress(progress)]]) });
	return { ...summary, children: [{ ...summary.children[0], activity }] };
}

test("workflow IPC parser strips nested native-clock extras and returns a bounded detached clock", () => {
	const clock = { lastRequestAt: 1000, extra: "x".repeat(1_000_000) };
	const parsed = parseWorkflowChildSummary(summaryWithActivity({ nativeProgress: clock, toolCount: 2 }));
	assert.deepEqual(parsed.children[0]?.activity, { nativeProgress: { lastRequestAt: 1000 }, toolCount: 2 });
	assert.ok(Buffer.byteLength(JSON.stringify(parsed.children[0]?.activity)) < 2048);
	clock.lastRequestAt = 9000;
	assert.equal(parsed.children[0]?.activity?.nativeProgress?.lastRequestAt, 1000);
});

test("workflow IPC parser returns normalized consistent request and phase fields", () => {
	const parsed = parseWorkflowChildSummary(summaryWithActivity({ nativeProgress: {
		lastRequestAt: 1000, currentRequestAt: 2000, phase: "streaming", lastProgressAt: 3000,
	} }));
	assert.deepEqual(parsed.children[0]?.activity?.nativeProgress, { lastRequestAt: 1000, lastProgressAt: 3000 });
});

test("workflow IPC parser still rejects unchecked outer activity keys", () => {
	assert.throws(() => parseWorkflowChildSummary(summaryWithActivity({ nativeProgress: { lastRequestAt: 1000 }, extra: "x".repeat(1_000_000) })), /activity/);
});
