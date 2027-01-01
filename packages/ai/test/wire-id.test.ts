import { describe, expect, it } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels, type Provider } from "../src/models.ts";
import type { Api, Context, Model, SimpleStreamOptions, StreamOptions } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { toWireModel } from "../src/utils/model-operations.ts";

function chatModel(provider: string, id: string, wireId?: string): Model<Api> {
	return {
		id,
		name: id,
		...(wireId ? { wireId } : {}),
		api: "test-chat",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

describe("wire model ids", () => {
	it("leaves ordinary models untouched by reference", () => {
		const model = chatModel("test", "real-id");
		expect(toWireModel(model)).toBe(model);
		expect(toWireModel(chatModel("test", "real-id", "real-id"))).toMatchObject({ id: "real-id" });
	});

	it("maps a Pi-only selection id to the provider id", () => {
		const model = chatModel("test", "synthetic[200k]", "real-id");
		const wired = toWireModel(model);
		expect(wired).not.toBe(model);
		expect(wired.id).toBe("real-id");
		// Display and routing facts stay the picker's.
		expect(wired.name).toBe("synthetic[200k]");
		expect(wired.provider).toBe("test");
	});

	it("sends the wire id on streamSimple", async () => {
		const synthetic = chatModel("test", "synthetic[200k]", "real-id");
		const plain = chatModel("test", "real-id");
		const seen: string[] = [];
		const models = createModels({ credentials: new InMemoryCredentialStore() });
		const respond = (model: Model<Api>) => {
			seen.push(model.id);
			const stream = new AssistantMessageEventStream();
			const message = {
				role: "assistant" as const,
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		};
		const provider: Provider = {
			id: "test",
			name: "test",
			auth: { apiKey: { name: "Ambient", resolve: async () => ({ auth: {} }) } },
			getModels: () => [synthetic, plain],
			stream: (model: Model<Api>, _context: Context, _options: StreamOptions | undefined) => respond(model),
			streamSimple: (model: Model<Api>, _context: Context, _options: SimpleStreamOptions | undefined) =>
				respond(model),
		};
		models.setProvider(provider);

		await models.streamSimple(synthetic, { messages: [] }).result();
		await models.streamSimple(plain, { messages: [] }).result();
		expect(seen).toEqual(["real-id", "real-id"]);
	});
});
