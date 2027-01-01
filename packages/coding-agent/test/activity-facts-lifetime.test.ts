import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type Model,
	registerStreamBodyCompletion,
} from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createActivityInvocationObserver, inspectActivityFactsForTest } from "../src/core/activity-facts.ts";
import * as sdk from "../src/index.ts";

const model: Model<"openai-completions"> = {
	id: "activity-lifetime",
	name: "Activity lifetime test",
	provider: "activity-lifetime",
	api: "openai-completions",
	baseUrl: "https://example.test",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function createSession(dir: string) {
	const manager = sdk.SessionManager.inMemory(dir);
	const result = await sdk.createAgentSession({
		cwd: dir,
		agentDir: join(dir, "agent"),
		model,
		sessionManager: manager,
		modelRuntime: await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }),
		settingsManager: sdk.SettingsManager.inMemory({ cacheWarming: "off" }),
		noTools: "all",
	});
	return { manager, ...result };
}

function dispatchObservedBody(manager: sdk.SessionManager, settled: Promise<void> = Promise.resolve()): void {
	const observer = createActivityInvocationObserver(manager);
	const snapshot = observer.capture();
	const attempt = observer.begin(snapshot, model);
	const stream = createAssistantMessageEventStream();
	registerStreamBodyCompletion(stream, Promise.resolve(), settled);
	observer.returned(snapshot, attempt, model, stream);
}

it("revokes acquired extension activity facades on actual reload without settling the body", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-context-revoke-"));
	const { manager, session, extensionsResult } = await createSession(dir);
	const context = extensionsResult.runtime.createContext();
	const acquired = context.activityFacts;
	const publicFacts = sdk.getActivityFacts(session, 1);
	const staleCalls: string[] = [];
	const activeCalls: string[] = [];
	const staleUnsubscribe = acquired?.onInvocation((handle) => staleCalls.push(handle.id));
	const activeUnsubscribe = publicFacts?.onInvocation((handle) => activeCalls.push(handle.id));
	try {
		expect(acquired).toBeDefined();
		expect(publicFacts).toBeDefined();
		let settleOriginalBody!: () => void;
		let originalBodySettled = false;
		const originalBodySettlement = new Promise<void>((resolve) => {
			settleOriginalBody = resolve;
		});
		originalBodySettlement.then(() => {
			originalBodySettled = true;
		});
		dispatchObservedBody(manager, originalBodySettlement);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(staleCalls).toHaveLength(1);
		expect(activeCalls).toHaveLength(1);
		const currentRunner = () =>
			(session as unknown as { _extensionRunner: { runtime: { createContext(): typeof context } } })
				._extensionRunner;
		await session.reload();
		expect(originalBodySettled).toBe(false);
		const newContext = currentRunner().runtime.createContext();
		const newCalls: string[] = [];
		const newUnsubscribe = newContext.activityFacts?.onInvocation((handle) => newCalls.push(handle.id));
		expect(newContext.activityFacts).toBeDefined();
		expect(context.activityFacts).toBeUndefined();
		expect(acquired?.readPage({}).coverage).toBe("unavailable");
		const lateUnsubscribe = acquired?.onInvocation(() => staleCalls.push("late"));
		dispatchObservedBody(manager);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(staleCalls).toHaveLength(1);
		expect(activeCalls).toHaveLength(2);
		expect(newCalls).toHaveLength(1);
		newUnsubscribe?.();
		settleOriginalBody();
		await originalBodySettlement;
		expect(originalBodySettled).toBe(true);
		expect(() => acquired?.onAggregate(() => {})).not.toThrow();
		lateUnsubscribe?.();

		const aggregateSubscriptions = Array.from({ length: 127 }, () => publicFacts!.onAggregate(() => {}));
		expect(() => publicFacts!.onPublication(() => {})).toThrow(/listener limit/);
		for (const unsubscribe of aggregateSubscriptions) unsubscribe();
	} finally {
		staleUnsubscribe?.();
		activeUnsubscribe?.();
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("contains a rejected producer settlement signal without creating an unhandled metadata rejection", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-rejected-settlement-"));
	const { manager, session } = await createSession(dir);
	const observer = createActivityInvocationObserver(manager);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const snapshot = observer.capture();
		const attempt = observer.begin(snapshot, model);
		const stream = createAssistantMessageEventStream();
		registerStreamBodyCompletion(stream, Promise.resolve(), Promise.reject(new Error("invalid settlement signal")));
		observer.returned(snapshot, attempt, model, stream);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(unhandled).toEqual([]);
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("holds a body lease until settled fulfills and releases it exactly once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-lease-once-"));
	const { manager, session } = await createSession(dir);
	const observer = createActivityInvocationObserver(manager);
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	let resolveBody!: () => void;
	const body = new Promise<void>((resolve) => {
		resolveBody = resolve;
	});
	let resolveSettled!: () => void;
	const settled = new Promise<void>((resolve) => {
		resolveSettled = resolve;
	});
	try {
		const snapshot = observer.capture();
		const attempt = observer.begin(snapshot, model);
		const stream = createAssistantMessageEventStream();
		registerStreamBodyCompletion(stream, body, settled);
		observer.returned(snapshot, attempt, model, stream);
		await flush();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);

		resolveBody();
		await flush();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);

		observer.returned(snapshot, attempt, model, stream);
		observer.completed(snapshot, attempt, fauxAssistantMessage("terminal does not release"));
		await flush();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(1);

		resolveSettled();
		await flush();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(0);

		resolveSettled();
		await flush();
		expect(inspectActivityFactsForTest(manager).outstandingLeases).toBe(0);
	} finally {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resets duplicate listener registrations by generation without old unsubscribe debiting new slots", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-listener-generation-"));
	const { manager, session } = await createSession(dir);
	const facts = sdk.getActivityFacts(session, 1)!;
	const calls: string[] = [];
	const listener = (handle: sdk.ActivityInvocationHandleV1) => calls.push(handle.id);
	const unsubscribeOld = facts.onInvocation(listener);
	const unsubscribeDuplicate = facts.onInvocation(listener);
	try {
		manager.newSession();
		facts.readPage({});
		const unsubscribeCurrent = facts.onInvocation(listener);
		unsubscribeOld();
		dispatchObservedBody(manager);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(calls).toHaveLength(1);
		const more = Array.from({ length: 127 }, () => facts.onAggregate(() => {}));
		expect(() => facts.onPublication(() => {})).toThrow(/listener limit/);
		unsubscribeCurrent();
		unsubscribeDuplicate();
		for (const unsubscribe of more) unsubscribe();
	} finally {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
