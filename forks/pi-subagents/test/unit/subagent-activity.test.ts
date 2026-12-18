import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyBgWaitActivity, classifySubagentActivity } from "../../src/extension/activity.ts";

describe("classifySubagentActivity", () => {
	it("classifies routine lookup and control actions as receipt activity", () => {
		for (const action of ["list", "guide", "models", "status", "resume", "steer", "stop", "interrupt"]) {
			const activity = classifySubagentActivity({
				args: { action },
				toolCallId: "tc-1",
				cwd: "/workspace",
				argsComplete: true,
				executionStarted: true,
				isPartial: false,
				isError: false,
				result: { content: [{ type: "text", text: "ok" }], details: {} },
			});
			assert.deepEqual(activity, {
				disposition: "activity",
				origin: "async",
				reason: "receipt",
				label: `subagent ${action}`,
				status: "completed",
			});
		}
	});

	it("classifies non-error async launches without action as receipt activity", () => {
		const activity = classifySubagentActivity({
			args: { async: true, agent: "worker", task: "do work" },
			toolCallId: "tc-2",
			cwd: "/workspace",
			argsComplete: true,
			executionStarted: true,
			isPartial: false,
			isError: false,
			result: { content: [{ type: "text", text: "launched" }], details: {} },
		});
		assert.deepEqual(activity, {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: "subagent · worker",
			status: "completed",
		});
	});

	it("leaves foreground or errored async launches unclassified", () => {
		assert.equal(
			classifySubagentActivity({
				args: { agent: "worker", task: "do work" },
				toolCallId: "tc-3",
				cwd: "/workspace",
				argsComplete: true,
				executionStarted: true,
				isPartial: false,
				isError: false,
			}),
			undefined,
		);
		assert.equal(
			classifySubagentActivity({
				args: { async: true, agent: "worker", task: "do work" },
				toolCallId: "tc-4",
				cwd: "/workspace",
				argsComplete: true,
				executionStarted: true,
				isPartial: false,
				isError: true,
			}),
			undefined,
		);
	});

	it("classifies bg_wait calls as receipt activity", () => {
		assert.deepEqual(
			classifyBgWaitActivity({
				args: { timeoutMs: 1000 },
				toolCallId: "tc-5",
				cwd: "/workspace",
				argsComplete: true,
				executionStarted: true,
				isPartial: false,
				isError: false,
				result: { content: [{ type: "text", text: "done" }], details: {} },
			}),
			{
				disposition: "activity",
				origin: "async",
				reason: "receipt",
				label: "bg_wait",
				status: "completed",
			},
		);
	});
});
