import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { guardProviderStream } from "../src/core/provider-stream-stall-guard.ts";

const MODEL: Model<Api> = {
	id: "stall-model",
	name: "Stall Model",
	api: "openai-completions",
	provider: "stall-provider",
	baseUrl: "https://stall.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function partialMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: MODEL.api,
		provider: MODEL.provider,
		model: MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A provider stream the test drives by hand, with a counter for how often the guard aborted it. */
function manualStream(): { stream: AssistantMessageEventStream; push: (event: AssistantMessageEvent) => void } {
	const stream = createAssistantMessageEventStream();
	return { stream, push: (event) => stream.push(event) };
}

async function collect(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("provider stream stall guard", () => {
	it("ends a response that sends nothing before the first-byte limit, as a retryable timeout", async () => {
		const provider = manualStream();
		let aborts = 0;
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 30, idleTimeoutMs: 0 },
			abortProvider: () => {
				aborts++;
			},
		});
		const result = await guarded.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Provider stream timed out: no response after 30ms (streamFirstByteTimeoutMs)");
		expect(aborts).toBe(1);
	});

	it("ends a response that goes silent after its first event, as an idle timeout, keeping the partial text", async () => {
		const provider = manualStream();
		let aborts = 0;
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 1000, idleTimeoutMs: 40 },
			abortProvider: () => {
				aborts++;
			},
		});
		provider.push({ type: "start", partial: partialMessage("") });
		provider.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: partialMessage("partial") });
		const events = await collect(guarded);
		const last = events[events.length - 1];
		expect(last?.type).toBe("error");
		if (last?.type !== "error") throw new Error("expected an error event");
		expect(last.error.stopReason).toBe("error");
		expect(last.error.errorMessage).toBe("Provider stream timed out: no data for 40ms (streamIdleTimeoutMs)");
		expect(last.error.content).toEqual([{ type: "text", text: "partial" }]);
		expect(aborts).toBe(1);
	});

	it("does not end a response that keeps producing events, however long it runs", async () => {
		const provider = manualStream();
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 40, idleTimeoutMs: 40 },
			abortProvider: () => {
				throw new Error("a healthy response must not be aborted");
			},
		});
		const feed = (async () => {
			for (let i = 0; i < 8; i++) {
				await wait(15);
				provider.push({ type: "text_delta", contentIndex: 0, delta: "x", partial: partialMessage("x") });
			}
			provider.push({ type: "done", reason: "stop", message: partialMessage("done") });
		})();
		const events = await collect(guarded);
		await feed;
		expect(events[events.length - 1]?.type).toBe("done");
	});

	it("passes a provider's own error through without reporting a timeout", async () => {
		const provider = manualStream();
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 },
			abortProvider: () => {
				throw new Error("a provider's own error must not abort the request again");
			},
		});
		provider.push({
			type: "error",
			reason: "aborted",
			error: { ...partialMessage(""), stopReason: "aborted", errorMessage: "Request was aborted" },
		});
		const result = await guarded.result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
	});

	it("never times out when both limits are disabled", async () => {
		const provider = manualStream();
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 0, idleTimeoutMs: 0 },
			abortProvider: () => {
				throw new Error("a disabled limit must never abort");
			},
		});
		await wait(60);
		provider.push({ type: "done", reason: "stop", message: partialMessage("late") });
		expect((await guarded.result()).content).toEqual([{ type: "text", text: "late" }]);
	});

	it("ignores events a provider sends after its response has been ended by a timeout", async () => {
		const provider = manualStream();
		const guarded = guardProviderStream(provider.stream, {
			model: MODEL,
			limits: { firstByteTimeoutMs: 20, idleTimeoutMs: 0 },
			abortProvider: () => {},
		});
		const result = await guarded.result();
		expect(result.stopReason).toBe("error");
		provider.push({ type: "done", reason: "stop", message: partialMessage("too late") });
		expect(await guarded.result()).toBe(result);
	});
});
