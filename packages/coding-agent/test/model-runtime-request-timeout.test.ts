import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	normalizeContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const MODEL: Model<Api> = {
	id: "capture-model",
	name: "Capture Model",
	api: "openai-completions",
	provider: "capture-provider",
	baseUrl: "https://capture.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function doneMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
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
		timestamp: Date.now(),
	};
}

/**
 * A registry whose provider records the options a request carried, plus the runtime behind it so a
 * test can change what the runtime reports per request.
 */
async function captureRegistry(
	defaultRequestTimeoutMs?: () => number | undefined,
): Promise<{ registry: ModelRegistry; captured: () => SimpleStreamOptions | undefined }> {
	// A registered provider is only usable with a credential for it; the value is never sent, since
	// the provider below answers without a request.
	const credentials = AuthStorage.inMemory();
	await credentials.modify(MODEL.provider, async () => ({ type: "api_key", key: "test-api-key" }));
	const runtime = await ModelRuntime.create({
		credentials,
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
		defaultRequestTimeoutMs,
	});
	const registry = new ModelRegistry(runtime);
	let captured: SimpleStreamOptions | undefined;
	registry.registerProvider(MODEL.provider, {
		api: MODEL.api,
		streamSimple: (_model, _context, options) => {
			captured = options;
			const stream = createAssistantMessageEventStream();
			stream.end(doneMessage());
			return stream;
		},
	});
	return { registry, captured: () => captured };
}

async function request(registry: ModelRegistry, options?: SimpleStreamOptions): Promise<void> {
	await registry.streamSimple(MODEL, normalizeContext({ messages: [] }), options).result();
}

describe("a provider request that names no timeout", () => {
	/**
	 * The judge and the namer call the registry directly instead of going through the agent loop,
	 * so they never received the session's request timeout. On a `platform: "aws-bedrock"` session
	 * that left the request with no transport bound at all.
	 */
	it("carries the runtime's configured timeout", async () => {
		const { registry, captured } = await captureRegistry(() => 1_234);
		await request(registry);
		expect(captured()?.timeoutMs).toBe(1_234);
	});

	it("keeps a timeout the caller named", async () => {
		const { registry, captured } = await captureRegistry(() => 1_234);
		await request(registry, { timeoutMs: 99 });
		expect(captured()?.timeoutMs).toBe(99);
	});

	it("adds nothing when the runtime has no configured timeout", async () => {
		const { registry, captured } = await captureRegistry();
		await request(registry);
		expect(captured()?.timeoutMs).toBeUndefined();
	});

	it("reads the configured timeout on every request, so a settings change applies at once", async () => {
		let configured: number | undefined = 1_000;
		const { registry, captured } = await captureRegistry(() => configured);
		await request(registry);
		expect(captured()?.timeoutMs).toBe(1_000);
		configured = 0;
		await request(registry);
		expect(captured()?.timeoutMs).toBe(0);
	});
});
