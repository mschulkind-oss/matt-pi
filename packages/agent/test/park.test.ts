import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { Agent, type AgentEvent, type AgentTool, type StreamFn } from "../src/index.ts";

describe("parked tool calls", () => {
	it.each(["sequential", "parallel"] as const)(
		"keeps a %s call unanswered and finishes siblings without another request or turn hook",
		async (toolExecution) => {
			const calls = [fauxToolCall("park", {}), fauxToolCall("sibling", {})];
			let requests = 0;
			const stream: StreamFn = vi.fn(() => {
				const events = createAssistantMessageEventStream();
				const message =
					++requests === 1
						? fauxAssistantMessage(calls, { stopReason: "toolUse" })
						: fauxAssistantMessage([], { stopReason: "stop" });
				queueMicrotask(() => {
					events.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
					events.end(message);
				});
				return events;
			});
			const tools: AgentTool[] = [
				{
					name: "park",
					label: "Park",
					description: "Park",
					parameters: obj({}),
					execute: async () => ({ content: [], details: {}, park: true }),
				},
				{
					name: "sibling",
					label: "Sibling",
					description: "Sibling",
					parameters: obj({}),
					execute: async () => ({ content: [], details: {} }),
				},
			];
			const agent = new Agent({
				streamFn: stream,
				toolExecution,
				initialState: { tools, model: getModel("openai", "gpt-4o-mini") },
			});
			const events: AgentEvent[] = [];
			agent.subscribe((event) => {
				events.push(event);
			});
			agent.finishTurn = vi.fn();
			agent.afterToolCall = vi.fn();
			await agent.prompt("start");
			expect(stream).toHaveBeenCalledTimes(1);
			expect(agent.finishTurn).not.toHaveBeenCalled();
			expect(agent.afterToolCall).toHaveBeenCalledTimes(1);
			expect(agent.afterToolCall).toHaveBeenCalledWith(
				expect.objectContaining({ toolCall: calls[1] }),
				expect.anything(),
			);
			expect(agent.state.messages.filter((message) => message.role === "toolResult")).toMatchObject([
				{ toolCallId: calls[1].id },
			]);
			expect(events).toContainEqual({ type: "parked", toolCallId: calls[0].id, toolName: "park" });
			expect(agent.hasPendingToolCalls()).toBe(true);
		},
	);
});
