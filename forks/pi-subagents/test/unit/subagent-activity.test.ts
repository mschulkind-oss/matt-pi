import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { supervisorReplyActivity, supervisorRequestActivity } from "../../src/intercom/supervisor-ui.ts";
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

describe("supervisor and always-communication activity dispositions", () => {
	const COMMUNICATION = { disposition: "communication", origin: "supervisor", reason: "dialogue" };
	const validRequest = {
		role: "custom",
		customType: "subagent_supervisor_request",
		content: "Need decision",
		display: true,
		timestamp: 4,
		details: { requestId: "r1", runId: "run-1", agent: "worker", reason: "need_decision", requestBody: "Which?" },
	};

	it("folds valid typed supervisor requests as receipts and opts malformed requests out as communication", () => {
		assert.equal(supervisorRequestActivity(validRequest as never)?.disposition, "activity");
		assert.equal(supervisorRequestActivity(validRequest as never)?.reason, "receipt");
		const malformed: Array<[string, Record<string, unknown>]> = [
			["requestId missing", { requestId: undefined }],
			["requestId non-string", { requestId: 7 }],
			["runId missing", { runId: undefined }],
			["runId non-string", { runId: null }],
			["agent missing", { agent: undefined }],
			["agent non-string", { agent: ["worker"] }],
			["reason missing", { reason: undefined }],
			["reason invalid value", { reason: "bogus" }],
			["reason non-string", { reason: 1 }],
			["requestBody missing", { requestBody: undefined }],
			["requestBody non-string", { requestBody: 42 }],
		];
		for (const [label, override] of malformed) {
			const details = { ...validRequest.details, ...override };
			assert.deepEqual(supervisorRequestActivity({ ...validRequest, details } as never), COMMUNICATION, label);
		}
		assert.deepEqual(supervisorRequestActivity({ ...validRequest, details: undefined } as never), COMMUNICATION, "details absent");
		assert.deepEqual(supervisorRequestActivity({ ...validRequest, details: "text" } as never), COMMUNICATION, "details non-record");
	});

	it("folds valid typed supervisor replies as receipts and opts malformed replies out as communication", () => {
		const valid = { requestId: "r1", runId: "run-1", agent: "worker", reason: "need_decision", message: "ok", childIndex: 0, createdAt: 1 };
		assert.equal(supervisorReplyActivity({ data: valid } as never)?.reason, "receipt");
		const malformed: Array<[string, Record<string, unknown>]> = [
			["message missing", { message: undefined }],
			["message non-string", { message: 3 }],
			["requestId missing", { requestId: undefined }],
			["requestId non-string", { requestId: 9 }],
			["runId missing", { runId: undefined }],
			["agent non-string", { agent: false }],
			["reason missing", { reason: undefined }],
			["reason invalid value", { reason: "nope" }],
			["childIndex missing", { childIndex: undefined }],
			["childIndex non-number", { childIndex: "0" }],
			["childIndex NaN", { childIndex: Number.NaN }],
			["createdAt missing", { createdAt: undefined }],
			["createdAt non-number", { createdAt: "1" }],
			["createdAt Infinity", { createdAt: Number.POSITIVE_INFINITY }],
		];
		for (const [label, override] of malformed) {
			assert.deepEqual(supervisorReplyActivity({ data: { ...valid, ...override } } as never), COMMUNICATION, label);
		}
		assert.deepEqual(supervisorReplyActivity({ data: undefined } as never), COMMUNICATION);
		assert.deepEqual(supervisorReplyActivity({ data: "text" } as never), COMMUNICATION);
	});

	it("registers always-communication pi-subagents messages and entries explicitly", () => {
		const src = readFileSync(new URL("../../src/extension/index.ts", import.meta.url), "utf8");
		for (const type of ["SLASH_RESULT_TYPE", "SLASH_TEXT_RESULT_TYPE", '"subagent-supervisor-blocked"', "SUBAGENT_WATCHDOG_WARNING_TYPE"]) {
			assert.match(src, new RegExp(`registerMessageActivity\\?\\.\\(${type.replace(/[-]/g, "\\-")}, \\(\\) => \\(\\{ disposition: "communication"`), type);
		}
		assert.match(src, /registerEntryActivity\?\.\(SUBAGENT_WATCHDOG_WARNING_TYPE, \(\) => \(\{ disposition: "communication"/);
	});
});
