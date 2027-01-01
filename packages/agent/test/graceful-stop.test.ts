import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { Agent, type AgentTool, type StreamFn } from "../src/index.ts";

function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function toolStream(names: string[]): StreamFn {
	return () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message = fauxAssistantMessage(
				names.map((name) => fauxToolCall(name, {})),
				{ stopReason: "toolUse" },
			);
			stream.push({ type: "done", reason: "toolUse", message });
			stream.end(message);
		});
		return stream;
	};
}

describe("Agent graceful stop", () => {
	it("waits for all started parallel calls without aborting or draining queued prompts", async () => {
		const entered = deferred();
		const first = deferred();
		const second = deferred();
		let started = 0;
		const tools: AgentTool[] = [first, second].map((gate, index) => ({
			name: `step${index}`,
			label: "Step",
			description: "A step",
			parameters: obj({}),
			execute: async (_id, _args, signal) => {
				if (++started === 2) entered.resolve();
				await gate.promise;
				expect(signal?.aborted).toBe(false);
				return { content: [{ type: "text", text: `result${index}` }], details: {} };
			},
		}));
		const stream = vi.fn(toolStream(tools.map((tool) => tool.name)));
		const agent = new Agent({ streamFn: stream, initialState: { tools, model: getModel("openai", "gpt-4o-mini") } });
		const run = agent.prompt("start");
		await entered.promise;
		agent.steer({ role: "user", content: "queued steer", timestamp: Date.now() });
		agent.followUp({ role: "user", content: "queued follow-up", timestamp: Date.now() });
		agent.requestStop();
		agent.requestStop();
		second.resolve();
		await Promise.resolve();
		expect(agent.state.isStreaming).toBe(true);
		first.resolve();
		await run;
		await agent.waitForIdle();
		expect(agent.state.messages.filter((message) => message.role === "toolResult")).toHaveLength(2);
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "toolResult", isError: false });
		expect(stream).toHaveBeenCalledTimes(1);
		expect(agent.hasQueuedMessages()).toBe(true);
		await expect(agent.prompt("new")).rejects.toThrow("Agent has been stopped");
	});

	it("starts no model request when stopped during request preparation", async () => {
		const stream = vi.fn(toolStream([]));
		const agent = new Agent({ streamFn: stream });
		agent.prepareRequest = async () => {
			agent.requestStop();
		};
		await agent.prompt("start");
		expect(stream).not.toHaveBeenCalled();
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "user" });
		expect(agent.state.isStreaming).toBe(false);
	});

	it("starts no model request when stopped while resolving authentication", async () => {
		const stream = vi.fn(toolStream([]));
		const agent = new Agent({ streamFn: stream });
		agent.getApiKey = async () => {
			agent.requestStop();
			return "unused";
		};
		await agent.prompt("start");
		expect(stream).not.toHaveBeenCalled();
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "user" });
	});
});
