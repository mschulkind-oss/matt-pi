import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	type Model,
	normalizeContext,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime, streamSimpleWithObserver } from "../src/core/model-runtime.ts";

const model: Model<"openai-completions"> = {
	id: "activity-observer",
	name: "Activity observer test",
	provider: "activity-observer",
	api: "openai-completions",
	baseUrl: "https://example.test",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it("keeps provider results unchanged when optional Core observer callbacks fail", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		const events = createAssistantMessageEventStream();
		queueMicrotask(() =>
			events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("observer did not alter provider result"),
					api: model.api,
					provider: model.provider,
					model: model.id,
				},
			}),
		);
		return events;
	};
	runtime.registerNativeProvider(
		createProvider({
			id: model.provider,
			models: [model],
			auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
			api: { stream, streamSimple: stream },
		}),
	);
	const observer = {
		capture: () => {
			throw new Error("capture observer failed");
		},
		begin: () => {
			throw new Error("begin observer failed");
		},
		returned: () => {
			throw new Error("return observer failed");
		},
		completed: () => {
			throw new Error("completion observer failed");
		},
		failed: () => {
			throw new Error("failure observer failed");
		},
	};
	const result = await streamSimpleWithObserver(
		runtime,
		model,
		normalizeContext({ messages: [{ role: "user", content: "offline", timestamp: 1 }] }),
		undefined,
		observer,
	).result();
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "text", text: "observer did not alter provider result" }]);
});

it("keeps the original synchronous provider error when observation also fails", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const failure = new Error("synchronous provider failure");
	let observedFailure: unknown;
	const stream: ProviderStreams["streamSimple"] = () => {
		throw failure;
	};
	runtime.registerNativeProvider(
		createProvider({
			id: model.provider,
			models: [model],
			auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
			api: { stream, streamSimple: stream },
		}),
	);
	const result = await streamSimpleWithObserver(
		runtime,
		model,
		normalizeContext({ messages: [{ role: "user", content: "offline", timestamp: 1 }] }),
		undefined,
		{
			capture: () => ({}),
			begin: () => ({}),
			returned: () => undefined,
			completed: () => undefined,
			failed: (_snapshot, _invocation, _model, error) => {
				observedFailure = error;
				throw new Error("failure observer failed");
			},
		},
	).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe(failure.message);
	expect(observedFailure).toBe(failure);
});
