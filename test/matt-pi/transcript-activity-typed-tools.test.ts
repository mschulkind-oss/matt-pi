import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	classifyBgWaitActivity,
	classifySubagentActivity,
	classifySubagentReplyActivity,
	classifyTypedSubagentToolActivity,
	registerSubagentActivity,
	ROUTINE_SUBAGENT_MESSAGE_TYPES,
	SUBAGENT_REPLY_TOOL_NAME,
	TYPED_SUBAGENT_ACTIVITY_TOOLS,
	type ProducerActivity,
	type ProducerToolActivityInput,
} from "../../src/matt-pi/transcript/activity.ts";

function toolInput(
	args: Record<string, unknown> | undefined,
	overrides: Partial<ProducerToolActivityInput<Record<string, unknown> | undefined, unknown>> = {},
): ProducerToolActivityInput<Record<string, unknown> | undefined, unknown> {
	return {
		args,
		result: { content: [{ type: "text", text: "ok" }], details: {} },
		toolCallId: "call-1",
		cwd: "/tmp",
		argsComplete: true,
		executionStarted: true,
		isPartial: false,
		isError: false,
		...overrides,
	};
}

describe("R9: v0.91.0 typed subagent transcript activity classification", () => {
	it("classifies subagent_reply as communication dialogue so it is never hidden inside routine activity counts", () => {
		const ok = classifyTypedSubagentToolActivity(
			"subagent_reply",
			toolInput({ replyTo: "req-12345678", message: "Ship it" }),
		);
		assert.deepEqual(ok, {
			disposition: "communication",
			origin: "supervisor",
			reason: "dialogue",
		});

		const err = classifyTypedSubagentToolActivity(
			"subagent_reply",
			toolInput({ replyTo: "req-12345678", message: "Ship it" }, { isError: true }),
		);
		assert.deepEqual(err, {
			disposition: "communication",
			origin: "supervisor",
			reason: "dialogue",
		});
		assert.deepEqual(classifySubagentReplyActivity(), ok);
	});

	it("classifies read-only v0.91.0 typed tools as observations and control/wait tools as receipts", () => {
		const status = classifyTypedSubagentToolActivity(
			"subagent_status",
			toolInput({ id: "a1b2c3d4e5f6", view: "fleet" }),
		);
		assert.deepEqual(status, {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: "subagent_status",
			summary: "a1b2c3d4 · fleet",
			status: "completed",
		});

		const agents = classifyTypedSubagentToolActivity(
			"subagent_agents",
			toolInput({ search: "review" }),
		);
		assert.deepEqual(agents, {
			disposition: "activity",
			origin: "async",
			reason: "observation",
			label: "subagent_agents",
			summary: "search review",
			status: "completed",
		});

		const wait = classifyTypedSubagentToolActivity(
			"subagent_wait",
			toolInput({ id: "deadbeef9999" }, { result: undefined, isPartial: true }),
		);
		assert.deepEqual(wait, {
			disposition: "activity",
			origin: "async",
			reason: "receipt",
			label: "subagent_wait",
			summary: "deadbeef",
			status: "running",
		});

		const steer = classifyTypedSubagentToolActivity("subagent_steer", toolInput({ id: "1122334455" }));
		assert.equal(steer?.disposition, "activity");
		assert.equal(steer?.reason, "receipt");
		assert.equal(steer?.label, "subagent_steer");
		assert.equal(steer?.summary, "11223344");

		const resume = classifyTypedSubagentToolActivity("subagent_resume", toolInput({ id: "2233445566" }));
		assert.equal(resume?.disposition, "activity");
		assert.equal(resume?.reason, "receipt");
		assert.equal(resume?.label, "subagent_resume");

		const stop = classifyTypedSubagentToolActivity(
			"subagent_stop",
			toolInput({ ids: ["aaaabbbb1111", "ccccdddd2222"], interrupt: true }),
		);
		assert.equal(stop?.disposition, "activity");
		assert.equal(stop?.reason, "receipt");
		assert.equal(stop?.summary, "interrupt · aaaabbbb, ccccdddd");

		const dismiss = classifyTypedSubagentToolActivity("subagent_dismiss", toolInput({ ids: ["eeeeffff3333"] }));
		assert.equal(dismiss?.disposition, "activity");
		assert.equal(dismiss?.reason, "receipt");
		assert.equal(dismiss?.label, "subagent_dismiss");

		const workflowRun = classifyTypedSubagentToolActivity("subagent_workflow", toolInput({ name: "review" }));
		assert.deepEqual(workflowRun, {
			disposition: "activity",
			origin: "workflow",
			reason: "receipt",
			label: "subagent_workflow",
			summary: "review",
			status: "completed",
		});

		const workflowValidate = classifyTypedSubagentToolActivity(
			"subagent_workflow",
			toolInput({ file: "ci.js", validate: true }),
		);
		assert.deepEqual(workflowValidate, {
			disposition: "activity",
			origin: "workflow",
			reason: "observation",
			label: "subagent_workflow",
			summary: "ci.js · validate",
			status: "completed",
		});
	});

	it("preserves legacy subagent & bg_wait classifications and handles v0.91.0 default-async launches", () => {
		const legacyStatus = classifySubagentActivity(toolInput({ action: "status" }));
		assert.equal(legacyStatus?.disposition, "activity");
		assert.equal(legacyStatus?.reason, "observation");

		const legacySteer = classifySubagentActivity(toolInput({ action: "steer" }));
		assert.equal(legacySteer?.disposition, "activity");
		assert.equal(legacySteer?.reason, "receipt");

		const legacyReply = classifySubagentActivity(toolInput({ action: "reply", replyTo: "req-1" }));
		assert.deepEqual(legacyReply, {
			disposition: "communication",
			origin: "supervisor",
			reason: "dialogue",
		});

		const defaultAsyncLaunch = classifySubagentActivity(toolInput({ agent: "scout", task: "inspect" }));
		assert.equal(defaultAsyncLaunch?.disposition, "activity");
		assert.equal(defaultAsyncLaunch?.reason, "receipt");
		assert.equal(defaultAsyncLaunch?.label, "subagent · scout");

		const parallelAsyncLaunch = classifySubagentActivity(toolInput({ tasks: [{ agent: "scout", task: "a" }, { agent: "reviewer", task: "b" }] }));
		assert.equal(parallelAsyncLaunch?.disposition, "activity");
		assert.equal(parallelAsyncLaunch?.label, "subagent · parallel ×2");

		const foregroundLaunch = classifySubagentActivity(toolInput({ agent: "scout", task: "inspect", async: false }));
		assert.equal(foregroundLaunch, undefined);

		const bgWait = classifyBgWaitActivity(toolInput({}));
		assert.equal(bgWait.disposition, "activity");
		assert.equal(bgWait.reason, "receipt");
		assert.equal(bgWait.label, "bg_wait");
	});

	it("registers all v0.91.0 typed tools alongside legacy subagent/bg_wait and routine message types", () => {
		const registeredTools = new Map<string, (input: ProducerToolActivityInput<unknown, unknown>) => ProducerActivity | undefined>();
		const registeredMessages = new Set<string>();
		const pi = {
			sendMessage: () => {},
			registerToolActivity: (name: string, provider: (input: ProducerToolActivityInput<unknown, unknown>) => ProducerActivity | undefined) => {
				registeredTools.set(name, provider);
				return () => {};
			},
			registerMessageActivity: (type: string) => {
				registeredMessages.add(type);
				return () => {};
			},
		} as unknown as ExtensionAPI;

		registerSubagentActivity(pi);

		for (const expected of [
			"subagent",
			"bg_wait",
			SUBAGENT_REPLY_TOOL_NAME,
			"subagent_status",
			"subagent_wait",
			"subagent_steer",
			"subagent_resume",
			"subagent_stop",
			"subagent_agents",
			"subagent_dismiss",
			"subagent_workflow",
			...TYPED_SUBAGENT_ACTIVITY_TOOLS,
		]) {
			assert.equal(registeredTools.has(expected), true, `expected ${expected} to be registered`);
		}

		assert.equal(registeredTools.get("subagent_reply")?.(toolInput({ replyTo: "r1", message: "yes" }))?.disposition, "communication");
		assert.equal(registeredTools.get("subagent_status")?.(toolInput({ id: "abcd1234" }))?.disposition, "activity");
		assert.equal(registeredTools.get("subagent_wait")?.(toolInput({ all: true }))?.disposition, "activity");

		for (const messageType of ROUTINE_SUBAGENT_MESSAGE_TYPES) {
			assert.equal(registeredMessages.has(messageType), true, `expected message ${messageType} to be registered`);
		}
	});
});
