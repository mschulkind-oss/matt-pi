import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	type Model,
	type ProviderStreams,
	registerStreamBodyCompletion,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import {
	createActivityInvocationObserver,
	inspectActivityFactsForTest,
	setActivityCandidateLimitsForTest,
} from "../src/core/activity-facts.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import * as sdk from "../src/index.ts";

const model: Model<"openai-completions"> = {
	id: "activity-pressure",
	name: "Activity pressure test",
	provider: "activity-pressure",
	api: "openai-completions",
	baseUrl: "https://example.test",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it("does not flush invocation candidates on an unrelated assistant append", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-pressure-"));
	const manager = sdk.SessionManager.inMemory(dir);
	const { session } = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		sessionManager: manager,
		modelRuntime: await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
		settingsManager: sdk.SettingsManager.inMemory({ cacheWarming: "off" }),
		noTools: "all",
	});
	const observer = createActivityInvocationObserver(manager);
	try {
		for (let index = 0; index < 130; index++) {
			const snapshot = observer.capture();
			const attempt = observer.begin(snapshot, model);
			const stream = createAssistantMessageEventStream();
			registerStreamBodyCompletion(stream, Promise.resolve(), Promise.resolve());
			observer.returned(snapshot, attempt, model, stream);
		}
		manager.appendMessage(fauxAssistantMessage("unrelated checkpoint"));
		const facts = sdk.getActivityFacts(session, 1)!;
		const page = facts.readPage({ limit: 128 });
		expect(page.records).toEqual([]);
		expect(page.cursor).toBeNull();
		expect(
			manager.getBranch().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(false);
		expect(Object.isFrozen(page)).toBe(true);
	} finally {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

function openCandidate(observer: ReturnType<typeof createActivityInvocationObserver>): void {
	const snapshot = observer.capture();
	const attempt = observer.begin(snapshot, model);
	const stream = createAssistantMessageEventStream();
	registerStreamBodyCompletion(stream, Promise.resolve(), new Promise(() => {}));
	observer.returned(snapshot, attempt, model, stream);
}

it("refuses new invocation candidates beyond the count bound without displacing older ones", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-count-bound-"));
	const manager = sdk.SessionManager.inMemory(dir);
	const { session } = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		sessionManager: manager,
		modelRuntime: await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
		settingsManager: sdk.SettingsManager.inMemory({ cacheWarming: "off" }),
		noTools: "all",
	});
	const observer = createActivityInvocationObserver(manager);
	try {
		setActivityCandidateLimitsForTest(manager, { count: 2 });
		for (let index = 0; index < 3; index++) openCandidate(observer);
		await Promise.resolve();
		await Promise.resolve();
		const inspected = inspectActivityFactsForTest(manager);
		expect(inspected.pendingCandidates).toBe(2);
		expect(inspected.recordsLost).toBe(1);
		expect(inspected.reasonBits & (1 << 7)).not.toBe(0);
		expect(Object.isFrozen(inspected)).toBe(true);
	} finally {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("refuses by byte bound independently of count", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-byte-bound-"));
	const manager = sdk.SessionManager.inMemory(dir);
	const { session } = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		sessionManager: manager,
		modelRuntime: await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
		settingsManager: sdk.SettingsManager.inMemory({ cacheWarming: "off" }),
		noTools: "all",
	});
	const observer = createActivityInvocationObserver(manager);
	try {
		setActivityCandidateLimitsForTest(manager, { count: 128, bytes: 1 });
		openCandidate(observer);
		await Promise.resolve();
		const inspected = inspectActivityFactsForTest(manager);
		expect(inspected.pendingCandidates).toBe(0);
		expect(inspected.pendingCandidateBytes).toBe(0);
		expect(inspected.recordsLost).toBe(1);
		expect(inspected.reasonBits & (1 << 8)).not.toBe(0);
		expect(inspected.reasonBits & (1 << 7)).toBe(0);
	} finally {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("candidate overflow never loses already retained facts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-overflow-retained-"));
	const sessionDir = join(dir, "sessions");
	let releaseRetained!: () => void;
	const retainedBodyGate = new Promise<void>((resolve) => {
		releaseRetained = resolve;
	});
	const stream: ProviderStreams["streamSimple"] = () => {
		const events = createAssistantMessageEventStream();
		registerStreamBodyCompletion(events, Promise.resolve(), retainedBodyGate);
		queueMicrotask(() =>
			events.push({
				type: "done",
				reason: "stop",
				message: {
					...fauxAssistantMessage("retained response"),
					api: model.api,
					provider: model.provider,
					model: model.id,
				},
			}),
		);
		return events;
	};
	const runtime = await sdk.ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		refreshOnCreate: false,
	});
	runtime.registerNativeProvider(
		createProvider({
			id: model.provider,
			models: [model],
			auth: { apiKey: { name: "Local", resolve: async () => ({ auth: { apiKey: "test" } }) } },
			api: { stream, streamSimple: stream },
		}),
	);
	const manager = sdk.SessionManager.create(dir, sessionDir);
	const { session } = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		modelRuntime: runtime,
		sessionManager: manager,
		settingsManager: sdk.SettingsManager.inMemory({
			retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
			compaction: { enabled: false },
			cacheWarming: "off",
		}),
		noTools: "all",
	});
	try {
		const facts = sdk.getActivityFacts(session, 1)!;
		await session.prompt("offline request");
		const recordsBefore = facts.readPage({ limit: 128 }).records;
		const journalIdsBefore = manager
			.getBranch()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1")
			.map((entry) => entry.id);
		expect(recordsBefore.length).toBeGreaterThan(0);
		expect(journalIdsBefore.length).toBeGreaterThan(0);

		setActivityCandidateLimitsForTest(manager, { count: 1 });
		const observer = createActivityInvocationObserver(manager);
		for (let index = 0; index < 5; index++) openCandidate(observer);
		await Promise.resolve();

		expect(facts.readPage({ limit: 128 }).records).toEqual(recordsBefore);
		expect(
			manager
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1")
				.map((entry) => entry.id),
		).toEqual(journalIdsBefore);
		expect(inspectActivityFactsForTest(manager).recordsLost).toBeGreaterThanOrEqual(4);
	} finally {
		releaseRetained();
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
