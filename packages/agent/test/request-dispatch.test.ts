import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig } from "../src/types.ts";

test("request dispatch is observed after preflight but before any provider event, and persisted on the response", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(1000);
		const provider = createAssistantMessageEventStream();
		const context: AgentContext = { messages: [], tools: [] };
		const config: AgentLoopConfig = {
			model: {
				id: "fixture",
				name: "fixture",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 2048,
			},
			transformContext: async (messages) => {
				vi.setSystemTime(2000);
				return messages;
			},
			getApiKey: async () => {
				vi.setSystemTime(3000);
				return "fixture";
			},
			convertToLlm: () => [],
		};
		const stream = agentLoop(
			[{ role: "user", content: "go", timestamp: 1000 }],
			context,
			config,
			undefined,
			() => provider,
		);
		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
			if (event.type === "request_start") {
				expect(event.timestamp).toBe(3000);
				expect(events.some((seen) => seen.type === "message_start" && seen.message.role === "assistant")).toBe(
					false,
				);
				vi.setSystemTime(9000);
				provider.push({
					type: "done",
					reason: "stop",
					message: fauxAssistantMessage("answer", { timestamp: 9000 }),
				});
			}
		}
		const assistant = (await stream.result()).find((message) => message.role === "assistant");
		expect(assistant).toMatchObject({ requestStartedAt: 3000, timestamp: 9000 });
	} finally {
		vi.useRealTimers();
	}
});
