import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	classifyBgWaitActivity,
	classifySubagentActivity,
	classifySubagentMessageActivity,
	ROUTINE_SUBAGENT_MESSAGE_TYPES,
} from "../../src/extension/activity.ts";
import { classifyControlNotice, SUBAGENT_CONTROL_MESSAGE_TYPE } from "../../src/extension/control-notices.ts";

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

	it("classifies routine subagent control/completion notices as foldable observation activity without duplicate registration", () => {
		assert.ok(
			!ROUTINE_SUBAGENT_MESSAGE_TYPES.includes(SUBAGENT_CONTROL_MESSAGE_TYPE),
			"subagent_control_notice must only be registered by registerControlNoticeActivity()",
		);
		const attention = classifyControlNotice({
			role: "custom",
			customType: "subagent_control_notice",
			content: "",
			display: true,
			timestamp: 1,
			details: {
				event: {
					type: "needs_attention",
					agent: "worker",
					reason: "tool_open_threshold",
					currentTool: "bash",
					toolActionSummary: "running `umask 022`",
					currentToolDurationMs: 240_000,
				},
			},
		} as never);
		assert.deepEqual(attention, {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: "worker · running `umask 022`",
			status: "warning",
			elapsedMs: 240_000,
		});

		const completed = classifySubagentMessageActivity({
			role: "custom",
			customType: "subagent-notify",
			content: "",
			display: true,
			timestamp: 2,
			details: { runs: [{ agent: "worker", status: "completed" }] },
		} as never);
		assert.deepEqual(completed, {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: "subagent · worker",
			status: "completed",
		});

		// Interactive supervisor requests stay uncollapsed so blocking questions remain visible.
		assert.equal(
			classifySubagentMessageActivity({
				role: "custom",
				customType: "subagent_supervisor_request",
				content: "Need decision",
				display: true,
				timestamp: 3,
				details: {},
			} as never),
			undefined,
		);
	});
});
