import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	lazyStream,
	type Model,
	normalizeContext,
	type ProviderStreams,
	registerStreamBodyCompletion,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createActivityInvocationObserver, inspectActivityFactsForTest } from "../src/core/activity-facts.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { streamSimpleWithObserver } from "../src/core/model-runtime.ts";
import * as sdk from "../src/index.ts";

const testSettlements = new WeakMap<Promise<unknown>, () => void>();
function registerTestStreamBodyCompletion(
	stream: Parameters<typeof registerStreamBodyCompletion>[0],
	body: Promise<unknown>,
): void {
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => {
		settle = resolve;
	});
	registerStreamBodyCompletion(stream, body, settled);
	testSettlements.set(body, settle);
}
function settleTestStreamBody(body: Promise<unknown>): void {
	testSettlements.get(body)?.();
}

function testModel(provider: string): Model<"openai-completions"> {
	return {
		id: provider,
		name: "Activity lifecycle test",
		provider,
		api: "openai-completions",
		baseUrl: "https://example.test",
		input: ["text"],
		reasoning: false,
		contextWindow: 10000,
		maxTokens: 512,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

async function createTestSession(model: Model<"openai-completions">, dir: string, runtime: sdk.ModelRuntime) {
	const sessionManager = sdk.SessionManager.create(dir, join(dir, "sessions"));
	const result = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		modelRuntime: runtime,
		sessionManager,
		settingsManager: sdk.SettingsManager.inMemory({
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
			compaction: { enabled: false },
			cacheWarming: "off",
		}),
		noTools: "all",
	});
	return { manager: sessionManager, ...result };
}

it("refuses a prepared invocation whose captured session was replaced before provider dispatch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-stale-invocation-"));
	let signalAuthStarted!: () => void;
	let releaseAuth!: () => void;
	const authStarted = new Promise<void>((resolve) => {
		signalAuthStarted = resolve;
	});
	const authGate = new Promise<void>((resolve) => {
		releaseAuth = resolve;
	});
	let releaseBody!: () => void;
	const bodyGate = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	let providerInvocations = 0;
	const model = testModel("activity-stale-dispatch");
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		providerInvocations++;
		const events = createAssistantMessageEventStream();
		registerTestStreamBodyCompletion(events, bodyGate);
		queueMicrotask(() =>
			events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("stale destination response"),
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
	const runtimeInternals = runtime as unknown as Record<string, unknown>;
	const prepareRequest = runtimeInternals.prepareRequest;
	if (typeof prepareRequest !== "function") throw new Error("ModelRuntime prepareRequest seam is unavailable");
	runtimeInternals.prepareRequest = async (...args: unknown[]) => {
		const prepared = await Reflect.apply(prepareRequest, runtime, args);
		signalAuthStarted();
		await authGate;
		return prepared;
	};
	const { manager, session } = await createTestSession(model, dir, runtime);
	const originalSessionId = manager.getSessionId();
	const activityFacts = sdk.getActivityFacts(session, 1);
	const invocations: string[] = [];
	const unsubscribe = activityFacts?.onInvocation((handle) => invocations.push(handle.id));
	try {
		const prompt = session.prompt("hold request preparation");
		await authStarted;
		manager.newSession();
		expect(manager.getSessionId()).not.toBe(originalSessionId);
		releaseAuth();
		await prompt;
		expect(providerInvocations).toBe(1);
		expect(manager.getEntries().some((entry) => entry.type === "message" && entry.message.role === "assistant")).toBe(
			true,
		);
		expect(
			manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(false);
		expect(invocations).toEqual([]);
	} finally {
		unsubscribe?.();
		releaseAuth();
		releaseBody();
		settleTestStreamBody(bodyGate);
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("retains an invoked body lease only at its original destination until actual body settlement", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-original-lease-"));
	let releaseBody!: () => void;
	const bodyGate = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	let releaseTerminal!: () => void;
	const terminalGate = new Promise<void>((resolve) => {
		releaseTerminal = resolve;
	});
	let signalInvocation!: () => void;
	const invocationObserved = new Promise<void>((resolve) => {
		signalInvocation = resolve;
	});
	let bodySettled = false;
	const model = testModel("activity-original-lease");
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		const events = createAssistantMessageEventStream();
		registerTestStreamBodyCompletion(events, bodyGate);
		void terminalGate.then(() =>
			events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("late original response"),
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
	const { manager, session } = await createTestSession(model, dir, runtime);
	const originalSessionFile = manager.getSessionFile();
	const activityFacts = sdk.getActivityFacts(session, 1);
	const unsubscribe = activityFacts?.onInvocation(() => signalInvocation());
	try {
		const prompt = session.prompt("invoke before switching destination");
		await invocationObserved;
		const stagedOrigin = manager
			.getBranch()
			.find((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1");
		expect(stagedOrigin).toBeUndefined();
		releaseTerminal();
		await prompt;
		const storedOrigin = manager
			.getBranch()
			.find((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1");
		expect(storedOrigin?.type).toBe("custom");
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);
		bodyGate.then(() => {
			bodySettled = true;
		});
		await Promise.resolve();
		expect(bodySettled).toBe(false);
		manager.newSession();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);
		const newSessionFile = manager.getSessionFile();
		expect(newSessionFile).not.toBe(originalSessionFile);
		expect(
			manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(false);
		expect(readFileSync(originalSessionFile!, "utf8")).toContain("pi.activity-facts.v1");
		releaseBody();
		settleTestStreamBody(bodyGate);
		await bodyGate;
		await Promise.resolve();
		expect(bodySettled).toBe(true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(0);
		expect(
			manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(false);
	} finally {
		unsubscribe?.();
		releaseTerminal();
		releaseBody();
		settleTestStreamBody(bodyGate);
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("revalidates original scope when a pending lazy association becomes registered", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-pending-scope-"));
	let signalSetupStarted!: () => void;
	let releaseSetup!: () => void;
	const setupStarted = new Promise<void>((resolve) => {
		signalSetupStarted = resolve;
	});
	const setupGate = new Promise<void>((resolve) => {
		releaseSetup = resolve;
	});
	let releaseBody!: () => void;
	const bodyGate = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	let providerInvocations = 0;
	const model = testModel("activity-pending-scope");
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		providerInvocations++;
		return lazyStream(model, async () => {
			signalSetupStarted();
			await setupGate;
			const events = createAssistantMessageEventStream();
			registerTestStreamBodyCompletion(events, bodyGate);
			queueMicrotask(() =>
				events.push({
					type: "done",
					reason: "stop",
					message: {
						...fauxAssistantMessage("pending scope response"),
						api: model.api,
						provider: model.provider,
						model: model.id,
					},
				}),
			);
			return events;
		});
	};
	runtime.registerNativeProvider(
		createProvider({
			id: model.provider,
			models: [model],
			auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
			api: { stream, streamSimple: stream },
		}),
	);
	const { manager, session } = await createTestSession(model, dir, runtime);
	const activityFacts = sdk.getActivityFacts(session, 1);
	const invocations: string[] = [];
	const unsubscribe = activityFacts?.onInvocation((handle) => invocations.push(handle.id));
	try {
		const prompt = session.prompt("wait for inner completion association");
		await setupStarted;
		manager.newSession();
		releaseSetup();
		await prompt;
		expect(providerInvocations).toBe(1);
		expect(manager.getEntries().some((entry) => entry.type === "message" && entry.message.role === "assistant")).toBe(
			true,
		);
		expect(
			manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(false);
		expect(invocations).toEqual([]);
	} finally {
		unsubscribe?.();
		releaseSetup();
		releaseBody();
		settleTestStreamBody(bodyGate);
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("does not re-admit a previously returned stream object on a later provider dispatch", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-reused-stream-"));
	const model = testModel("activity-reused-stream");
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const events = createAssistantMessageEventStream();
	registerStreamBodyCompletion(events, Promise.resolve(), Promise.resolve());
	let providerCalls = 0;
	const stream: ProviderStreams["streamSimple"] = () => {
		providerCalls++;
		if (providerCalls === 1)
			queueMicrotask(() =>
				events.push({
					type: "done",
					reason: "stop",
					message: {
						...fauxAssistantMessage("one reusable result"),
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
	const { manager, session } = await createTestSession(model, dir, runtime);
	const facts = sdk.getActivityFacts(session, 1)!;
	const invocations: string[] = [];
	const unsubscribe = facts.onInvocation((handle) => invocations.push(handle.id));
	const observer = createActivityInvocationObserver(manager);
	const context = normalizeContext({ messages: [{ role: "user", content: "reused stream", timestamp: Date.now() }] });
	try {
		await streamSimpleWithObserver(runtime, model, context, undefined, observer).result();
		await streamSimpleWithObserver(runtime, model, context, undefined, observer).result();
		expect(providerCalls).toBe(2);
		expect(invocations).toHaveLength(1);
	} finally {
		unsubscribe();
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps concurrent scoped invocation leases separate on one shared ModelRuntime", async () => {
	const firstDir = mkdtempSync(join(tmpdir(), "pi-activity-shared-runtime-a-"));
	const secondDir = mkdtempSync(join(tmpdir(), "pi-activity-shared-runtime-b-"));
	const releases: Array<() => void> = [];
	const bodies: Promise<void>[] = [];
	let invocationCount = 0;
	const model = testModel("activity-shared-runtime");
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		invocationCount++;
		let release!: () => void;
		const body = new Promise<void>((resolve) => {
			release = resolve;
		});
		bodies.push(body);
		releases.push(release);
		const events = createAssistantMessageEventStream();
		registerTestStreamBodyCompletion(events, body);
		queueMicrotask(() =>
			events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage(`shared response ${invocationCount}`),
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
	const first = await createTestSession(model, firstDir, runtime);
	const second = await createTestSession(model, secondDir, runtime);
	const firstFacts = sdk.getActivityFacts(first.session, 1);
	const secondFacts = sdk.getActivityFacts(second.session, 1);
	try {
		await Promise.all([
			first.session.prompt("first concurrent request"),
			second.session.prompt("second concurrent request"),
		]);
		expect(invocationCount).toBe(2);
		const firstOrigin = firstFacts?.readPage({}).records.find((record) => record.payload.kind === "origin");
		const secondOrigin = secondFacts?.readPage({}).records.find((record) => record.payload.kind === "origin");
		expect(firstOrigin?.scope.session).toBe(first.manager.getSessionId());
		expect(secondOrigin?.scope.session).toBe(second.manager.getSessionId());
		expect(firstOrigin?.payload.kind === "origin" ? firstOrigin.payload.id : undefined).not.toBe(
			secondOrigin?.payload.kind === "origin" ? secondOrigin.payload.id : undefined,
		);
	} finally {
		for (const release of releases) release();
		for (const body of bodies) settleTestStreamBody(body);
		await Promise.all(bodies);
		first.session.dispose();
		second.session.dispose();
		rmSync(firstDir, { recursive: true, force: true });
		rmSync(secondDir, { recursive: true, force: true });
	}
});
