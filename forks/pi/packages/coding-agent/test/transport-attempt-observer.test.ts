import { createProvider, fauxAssistantMessage, type Model, type TransportAttemptEvent, type TransportPhaseEvent } from "@earendil-works/pi-ai";
import { createPerformanceTransportRequest } from "@earendil-works/pi-ai/api/performance";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

describe("H2 transport-attempt observer", () => {
	it("emits immutable TransportAttemptEvent structs, swallows observer errors, and allocates nothing with zero observers", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const model = runtime.getModel("openai", "gpt-4o")!;

		// Zero observers -> options.performance stays undefined
		const probeModel: Model<"openai-responses"> = {
			...model,
			provider: "probe-zero",
			api: "openai-responses",
			compat: undefined,
		};
		let sawPerformanceWithZeroObservers: unknown = "unset";
		const probeStream = (_m: Model<string>, _c: unknown, opts?: { performance?: unknown }) => {
			sawPerformanceWithZeroObservers = opts?.performance;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") }));
			return stream;
		};
		runtime.registerNativeProvider(
			createProvider({
				id: "probe-zero",
				models: [probeModel],
				auth: { apiKey: { name: "Probe", resolve: async () => ({ auth: { apiKey: "test" } }) } },
				api: { stream: probeStream, streamSimple: probeStream },
			}),
		);
		await runtime.streamSimple(probeModel, { messages: [] }, { apiKey: "test" }).result();
		expect(sawPerformanceWithZeroObservers).toBeUndefined();

		// Register throwing observer + recording observer
		const events: TransportAttemptEvent[] = [];
		const unsubThrowing = runtime.onTransportAttempt(() => {
			throw new Error("observer boom");
		});
		const unsub = runtime.onTransportAttempt((event) => {
			events.push(event);
		});

		const result = await runtime
			.streamSimple(
				model,
				{ messages: [] },
				{
					apiKey: "test",
					fetch: async () => new Response("error", { status: 400 }),
				},
			)
			.result();
		expect(result.stopReason).toBe("error");
		expect(events).toHaveLength(1);
		expect(Object.isFrozen(events[0])).toBe(true);
		expect(events[0].provider).toBe("openai");
		expect(events[0].outcome).toBe("error");
		expect(events[0].httpStatus).toBe(400);

		unsub();
		unsubThrowing();

		// After unsubscribe, zero observers again -> no new events
		await runtime
			.streamSimple(
				model,
				{ messages: [] },
				{
					apiKey: "test",
					fetch: async () => new Response("error", { status: 400 }),
				},
			)
			.result();
		expect(events).toHaveLength(1);
	});

	it("emits connect, reuse, and fallback phase transitions via onTransportPhase and swallows errors", () => {
		const phases: TransportPhaseEvent[] = [];
		const stream = new AssistantMessageEventStream();
		const { observer } = createPerformanceTransportRequest(
			{
				id: "gpt-5.6-luna",
				name: "Luna",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://codex.test",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				onTransportPhase: (event) => {
					phases.push(event);
					throw new Error("phase boom");
				},
			},
			stream,
		);
		expect(observer).toBeDefined();
		const conn = observer!.beginConnection("wss://codex.test/responses");
		expect(conn).toBeDefined();
		observer!.beginSend("codex.test", {}, conn!.connectionId, true);
		observer!.fallback(true);
		expect(phases.map((p) => p.phase)).toEqual(["connect", "reuse", "fallback"]);
		expect(phases.every((p) => Object.isFrozen(p))).toBe(true);
	});
});

describe("H2 transport-attempt observer immutability", () => {
	it("deeply freezes nested event data so a first observer cannot change what a second observer reads", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const model = runtime.getModel("openai", "gpt-4o")!;
		const firstSeen: TransportAttemptEvent[] = [];
		const secondSeen: TransportAttemptEvent[] = [];
		runtime.onTransportAttempt((event) => {
			firstSeen.push(event);
			try {
				(event.usage.rawReports as unknown as { x: number }[])[0] = { x: 1 } as never;
			} catch {
				/* frozen: the write is refused */
			}
			try {
				(event.timing as { startedAtMonotonicMs: number }).startedAtMonotonicMs = -1;
			} catch {
				/* frozen */
			}
		});
		runtime.onTransportAttempt((event) => secondSeen.push(event));
		await runtime
			.streamSimple(model, { messages: [] }, { apiKey: "test", fetch: async () => new Response("error", { status: 400 }) })
			.result();
		expect(secondSeen).toHaveLength(1);
		expect(Object.isFrozen(secondSeen[0].timing)).toBe(true);
		expect(Object.isFrozen(secondSeen[0].usage.rawReports)).toBe(true);
		expect(secondSeen[0].timing.startedAtMonotonicMs).toBeGreaterThanOrEqual(0);
		expect(firstSeen[0]).toBe(secondSeen[0]);
	});
});
