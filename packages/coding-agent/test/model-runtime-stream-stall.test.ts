import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	isRetryableAssistantError,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import type { StreamStallLimits } from "../src/core/provider-stream-stall-guard.ts";

const MODEL: Model<Api> = {
	id: "stall-runtime-model",
	name: "Stall Runtime Model",
	api: "openai-completions",
	provider: "stall-runtime-provider",
	baseUrl: "https://stall-runtime.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function message(stopReason: AssistantMessage["stopReason"], text = ""): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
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
		stopReason,
		timestamp: Date.now(),
	};
}

/**
 * A registry whose provider runs `behavior` for each request. The behavior gets the stream it fills
 * and the signal the runtime gave the provider, so it can answer, stay silent, or honor an abort.
 */
async function registryWith(
	limits: StreamStallLimits,
	behavior: (
		stream: ReturnType<typeof createAssistantMessageEventStream>,
		options: SimpleStreamOptions | undefined,
	) => void,
): Promise<ModelRegistry> {
	const credentials = AuthStorage.inMemory();
	await credentials.modify(MODEL.provider, async () => ({ type: "api_key", key: "test-api-key" }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
		streamStallLimits: () => limits,
	});
	const registry = new ModelRegistry(runtime);
	registry.registerProvider(MODEL.provider, {
		api: MODEL.api,
		streamSimple: (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			behavior(stream, options);
			return stream;
		},
	});
	return registry;
}

function run(registry: ModelRegistry, options?: SimpleStreamOptions) {
	return registry.streamSimple(MODEL, normalizeContext({ messages: [] }), options);
}

/** A provider that accepts the request and never answers, but ends with an abort, as a well-behaved adapter does. */
function silentUntilAborted(
	stream: ReturnType<typeof createAssistantMessageEventStream>,
	options: SimpleStreamOptions | undefined,
): void {
	options?.signal?.addEventListener("abort", () => {
		stream.push({ type: "error", reason: "aborted", error: message("aborted") });
	});
}

describe("a provider response that stalls", () => {
	it("ends with a retryable timeout when the provider never answers", async () => {
		let providerSignal: AbortSignal | undefined;
		const registry = await registryWith({ firstByteTimeoutMs: 30, idleTimeoutMs: 0 }, (_stream, options) => {
			providerSignal = options?.signal;
		});
		const result = await run(registry).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out");
		expect(isRetryableAssistantError(result)).toBe(true);
		// The guard closes the connection, so the adapter sees its signal aborted.
		expect(providerSignal?.aborted).toBe(true);
	});

	it("keeps a stall distinct from a caller's abort, so an aborted request is never retried", async () => {
		const registry = await registryWith({ firstByteTimeoutMs: 0, idleTimeoutMs: 0 }, silentUntilAborted);
		const caller = new AbortController();
		const stream = run(registry, { signal: caller.signal });
		setTimeout(() => caller.abort(), 10);
		const result = await stream.result();
		expect(result.stopReason).toBe("aborted");
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	it("recovers after Ctrl+Enter: the interrupted response is an abort, and the new prompt's silent first attempt is a retryable timeout", async () => {
		let attempt = 0;
		const registry = await registryWith({ firstByteTimeoutMs: 30, idleTimeoutMs: 0 }, (stream, options) => {
			attempt++;
			if (attempt === 1) {
				// The interrupted response had started streaming before the user pressed Ctrl+Enter.
				stream.push({ type: "start", partial: message("stop", "") });
				silentUntilAborted(stream, options);
				return;
			}
			// The new prompt's request: the provider accepts it and then says nothing.
		});
		const caller = new AbortController();
		const interrupted = run(registry, { signal: caller.signal });
		await waitForEvent(interrupted, "start");
		caller.abort();
		const aborted = await interrupted.result();
		expect(aborted.stopReason).toBe("aborted");
		expect(isRetryableAssistantError(aborted)).toBe(false);

		// Each request has its own clock, so the new request is not charged for the interrupted one.
		const next = await run(registry).result();
		expect(next.stopReason).toBe("error");
		expect(next.errorMessage).toBe("Provider stream timed out: no response after 30ms (streamFirstByteTimeoutMs)");
		expect(isRetryableAssistantError(next)).toBe(true);
	});

	it("passes a response that finishes in time through unchanged", async () => {
		const registry = await registryWith({ firstByteTimeoutMs: 1000, idleTimeoutMs: 1000 }, (stream) => {
			stream.push({ type: "done", reason: "stop", message: message("stop", "ok") });
		});
		const result = await run(registry).result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "ok" }]);
	});

	it("is not timed out when both limits are disabled", async () => {
		const registry = await registryWith({ firstByteTimeoutMs: 0, idleTimeoutMs: 0 }, (stream) => {
			setTimeout(() => stream.push({ type: "done", reason: "stop", message: message("stop", "late") }), 60);
		});
		const result = await run(registry).result();
		expect(result.stopReason).toBe("stop");
	});
});

/** Resolves when the stream emits an event of `type`, so the test can act once the response has started. */
async function waitForEvent(
	stream: ReturnType<ModelRegistry["streamSimple"]>,
	type: AssistantMessageEvent["type"],
): Promise<void> {
	for await (const event of stream) {
		if (event.type === type) return;
	}
}
