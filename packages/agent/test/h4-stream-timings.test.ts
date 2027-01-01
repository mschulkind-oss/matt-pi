import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig } from "../src/types.ts";

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

describe("H4 stream-timing timestamps", () => {
	it("stamps monotonic timestamps on request_start, message_update, and message_end without firing answerAtMs on reasoning", async () => {
		const context: AgentContext = { messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (msgs) => msgs as any,
		};

		const events: AgentEvent[] = [];
		const streamFn = () => {
			const stream = createAssistantMessageEventStream();
			const partial: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: createUsage(),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: { ...partial } });
				const thinkingPartial: AssistantMessage = {
					...partial,
					content: [{ type: "thinking", thinking: "hmm" }],
				};
				stream.push({ type: "thinking_start", contentIndex: 0, partial: thinkingPartial });
				stream.push({ type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: thinkingPartial });
				stream.push({ type: "thinking_end", contentIndex: 0, content: "hmm", partial: thinkingPartial });
				const textPartial: AssistantMessage = {
					...partial,
					content: [
						{ type: "thinking", thinking: "hmm" },
						{ type: "text", text: "hi" },
					],
				};
				stream.push({ type: "text_start", contentIndex: 1, partial: textPartial });
				stream.push({ type: "text_delta", contentIndex: 1, delta: "hi", partial: textPartial });
				stream.push({ type: "done", reason: "stop", message: textPartial });
			});
			return stream;
		};

		const loop = agentLoop(
			[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() }],
			context,
			config,
			undefined,
			streamFn as any,
		);
		for await (const event of loop) events.push(event);

		const reqStart = events.find((e) => e.type === "request_start") as Extract<AgentEvent, { type: "request_start" }>;
		expect(reqStart).toBeDefined();
		expect(reqStart.requestStartedAtMs).toBeGreaterThan(0);

		const updates = events.filter((e) => e.type === "message_update") as Array<
			Extract<AgentEvent, { type: "message_update" }>
		>;
		const thinkingDelta = updates.find((u) => u.assistantMessageEvent.type === "thinking_delta");
		expect(thinkingDelta?.responseAtMs).toBeGreaterThan(0);
		expect(thinkingDelta?.thinkingStartedAtMs).toBeGreaterThan(0);
		expect(thinkingDelta?.firstDeltaAtMs).toBeGreaterThan(0);
		expect(thinkingDelta?.answerAtMs).toBeUndefined();
		expect(thinkingDelta?.thinkingEndedAtMs).toBeUndefined();

		const textDelta = updates.find((u) => u.assistantMessageEvent.type === "text_delta");
		expect(textDelta?.thinkingEndedAtMs).toBeGreaterThan(0);
		expect(textDelta?.answerAtMs).toBeGreaterThan(0);

		const msgEnd = events.find(
			(e) => e.type === "message_end" && e.message.role === "assistant",
		) as Extract<AgentEvent, { type: "message_end" }>;
		expect(msgEnd.requestStartedAtMs).toBe(reqStart.requestStartedAtMs);
		expect(msgEnd.responseAtMs).toBeGreaterThan(0);
		expect(msgEnd.firstDeltaAtMs).toBeGreaterThan(0);
		expect(msgEnd.answerAtMs).toBeGreaterThan(0);
		expect(msgEnd.thinkingStartedAtMs).toBeGreaterThan(0);
		expect(msgEnd.thinkingEndedAtMs).toBeGreaterThan(0);
	});

	it("leaves unreached timestamps undefined when a stream finishes without start or deltas", async () => {
		const context: AgentContext = { messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: createModel(),
			convertToLlm: (msgs) => msgs as any,
		};

		const events: AgentEvent[] = [];
		const streamFn = () => {
			const stream = createAssistantMessageEventStream();
			const finalMessage: AssistantMessage = {
				role: "assistant",
				content: [],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: createUsage(),
				stopReason: "aborted",
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "error", reason: "aborted", error: finalMessage });
			});
			return stream;
		};

		const loop = agentLoop(
			[{ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() }],
			context,
			config,
			undefined,
			streamFn as any,
		);
		for await (const event of loop) events.push(event);

		const msgEnd = events.find(
			(e) => e.type === "message_end" && e.message.role === "assistant",
		) as Extract<AgentEvent, { type: "message_end" }>;
		expect(msgEnd.requestStartedAtMs).toBeGreaterThan(0);
		expect(msgEnd.responseAtMs).toBeUndefined();
		expect(msgEnd.firstDeltaAtMs).toBeUndefined();
		expect(msgEnd.answerAtMs).toBeUndefined();
		expect(msgEnd.thinkingStartedAtMs).toBeUndefined();
		expect(msgEnd.thinkingEndedAtMs).toBeUndefined();
	});
});
