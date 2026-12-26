import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	createProvider,
	fauxAssistantMessage,
	getStreamBodyCompletion,
	type Model,
	type ProviderStreams,
	registerStreamBodyCompletion,
} from "@earendil-works/pi-ai";
import { expect, expectTypeOf, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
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

it("retains a Core-produced original-content binding after an actual root SDK response", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-activity-facts-"));
	const sessionDir = join(dir, "sessions");
	const model: Model<"openai-completions"> = {
		id: "activity-local",
		name: "Activity local",
		provider: "activity-local",
		api: "openai-completions",
		baseUrl: "https://example.test",
		input: ["text"],
		reasoning: true,
		contextWindow: 100000,
		maxTokens: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	let releaseBody!: () => void;
	let bodySettled = false;
	const bodyGate = new Promise<void>((resolve) => {
		releaseBody = resolve;
	});
	let returnedStream: ReturnType<ProviderStreams["streamSimple"]> | undefined;
	const stream: ProviderStreams["streamSimple"] = () => {
		const events = createAssistantMessageEventStream();
		registerTestStreamBodyCompletion(events, bodyGate);
		returnedStream = events;
		const response = {
			...fauxAssistantMessage("retained response"),
			content: [
				{ type: "thinking" as const, thinking: "private reasoning", signature: "opaque-signature" },
				{ type: "text" as const, text: "retained response" },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		queueMicrotask(() => events.push({ type: "done", reason: "stop", message: response }));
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
	const { session, extensionsResult } = await sdk.createAgentSession({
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
	expectTypeOf<sdk.ActivityPayloadV1["kind"]>().toEqualTypeOf<
		| "origin"
		| "binding"
		| "input-regions"
		| "workflow"
		| "clock"
		| "attribution"
		| "usage"
		| "usage-projection"
		| "coverage"
		| "terminal-claim"
	>();
	expectTypeOf<sdk.ActivityLossReasonV1>().toEqualTypeOf<
		| "absent"
		| "null-report"
		| "invalid"
		| "unsafe"
		| "serialization"
		| "raw-limit"
		| "record-limit"
		| "count-pressure"
		| "byte-pressure"
		| "unknown-association"
		| "unknown-transform"
		| "no-io"
		| "scope-lost"
		| "unsupported"
		| "write-error"
		| "poisoned"
	>();
	expectTypeOf<sdk.ActivityEnvelopeV1["association"]>().toEqualTypeOf<sdk.ActivityAssociationV1>();
	expectTypeOf<Parameters<sdk.ActivityFactsV1["submit"]>[0]["kind"]>().toEqualTypeOf<
		"usage" | "usage-projection" | "input-regions" | "workflow" | "terminal-claim"
	>();
	const publications: string[] = [];
	const publicationStates: sdk.ActivityBindingStateV1[] = [];
	const invocations: string[] = [];
	const invocationHandles: sdk.ActivityInvocationHandleV1[] = [];
	const activityFacts = sdk.getActivityFacts(session, 1);
	const unsubscribe = activityFacts?.onPublication((content, state) => {
		publicationStates.push(state);
		if (state.kind === "published") publications.push(`${content.id}:${state.entryId}`);
	});
	const invocationListener = (handle: sdk.ActivityInvocationHandleV1, origin: sdk.ActivityOriginV1) => {
		invocationHandles.push(handle);
		invocations.push(`${handle.id}:${origin.originKind}`);
	};
	const unsubscribeInvocation = activityFacts?.onInvocation(invocationListener);
	const unsubscribeDuplicateInvocation = activityFacts?.onInvocation(invocationListener);
	const unsubscribeAggregate = activityFacts?.onAggregate(() => {});
	const extensionContext = extensionsResult.runtime.createContext();
	expect(Reflect.ownKeys(activityFacts ?? {}).sort()).toEqual([
		"capabilities",
		"lookupContent",
		"onAggregate",
		"onInvocation",
		"onPublication",
		"readPage",
		"submit",
	]);
	expect(Object.isFrozen(activityFacts)).toBe(true);
	expect(activityFacts && "manager" in activityFacts).toBe(false);
	expect(extensionContext.activityFacts).not.toBe(activityFacts);
	expect(extensionContext.activityFacts?.capabilities).toEqual(activityFacts?.capabilities);
	try {
		await session.prompt("offline request");
		expect(activityFacts?.capabilities).toMatchObject({
			schema: "pi.activity-facts",
			versions: [1],
			nonModel: true,
			publicationBinding: true,
			essentialAttribution: false,
			usageRevisions: false,
			aggregateEvidenceRevisions: false,
			tierObservations: false,
			tierProfiles: [],
			originalScopeSettlement: false,
			inputEnvelope: false,
			rawPermissions: [],
		});
		expect(Object.isFrozen(activityFacts?.capabilities)).toBe(true);
		expect(Object.isFrozen(activityFacts?.capabilities.versions)).toBe(true);
		expect(Object.isFrozen(activityFacts?.capabilities.tierProfiles)).toBe(true);
		expect(Object.isFrozen(activityFacts?.capabilities.rawPermissions)).toBe(true);
		const bodyCompletion = returnedStream
			? getStreamBodyCompletion(returnedStream)
			: { state: "unsupported" as const };
		expect(bodyCompletion.state).toBe("registered");
		if (bodyCompletion.state === "registered") {
			bodyCompletion.body.then(() => {
				bodySettled = true;
			});
			await Promise.resolve();
			expect(bodySettled).toBe(false);
			releaseBody();
			settleTestStreamBody(bodyGate);
			await bodyCompletion.body;
			expect(bodySettled).toBe(true);
		}
		const facts = manager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1");
		expect(facts.length).toBeGreaterThan(0);
		const binding = facts
			.map((entry) => (entry.type === "custom" ? entry.data : undefined))
			.find((data) => {
				return (
					typeof data === "object" &&
					data !== null &&
					"payload" in data &&
					typeof data.payload === "object" &&
					data.payload !== null &&
					"kind" in data.payload &&
					data.payload.kind === "binding"
				);
			});
		expect(binding).toMatchObject({
			payload: {
				entryId: expect.any(String),
				parts: [
					{ partIndex: 0, partType: "thinking" },
					{ partIndex: 1, partType: "text" },
				],
			},
		});
		const assistantEntry = manager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(assistantEntry?.type).toBe("message");
		if (assistantEntry?.type === "message") {
			expect(activityFacts?.lookupContent(assistantEntry.id, 0)?.id).toMatch(/^[0-9a-f-]{36}$/);
		}
		const page = activityFacts?.readPage({});
		expect(page?.records).toHaveLength(2);
		expect(page?.records.map((record) => record.payload.kind)).toEqual(["origin", "binding"]);
		expect(JSON.stringify(page?.records)).not.toContain("private reasoning");
		expect(JSON.stringify(page?.records)).not.toContain("opaque-signature");
		expect(Object.isFrozen(page?.records[0]?.payload)).toBe(true);
		for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const nonFinitePage = activityFacts?.readPage({ limit });
			expect(nonFinitePage?.records).toHaveLength(2);
			expect(nonFinitePage?.cursor).toBeNull();
			expect(Object.isFrozen(nonFinitePage)).toBe(true);
		}
		const firstPage = activityFacts?.readPage({ limit: 1 });
		expect(firstPage?.records.map((record) => record.payload.kind)).toEqual(["origin"]);
		expect(firstPage?.cursor).toBeTruthy();
		const clampedPage = activityFacts?.readPage({ limit: -10 });
		expect(clampedPage?.records.map((record) => record.payload.kind)).toEqual(["origin"]);
		expect(clampedPage?.cursor).toBe(firstPage?.cursor);
		const secondPage = activityFacts?.readPage({ cursor: firstPage!.cursor!, limit: 1 });
		expect(secondPage?.records.map((record) => record.payload.kind)).toEqual(["binding"]);
		expect(secondPage?.cursor).toBeNull();
		const baseCursor = { session: manager.getSessionId(), generation: manager.getCoreTelemetryGeneration() };
		for (const cursor of [
			Buffer.from(JSON.stringify({ ...baseCursor, offset: -1 })).toString("base64url"),
			Buffer.from(JSON.stringify({ ...baseCursor, offset: 3 })).toString("base64url"),
			"not-a-cursor",
			"x".repeat(257),
		]) {
			expect(activityFacts?.readPage({ cursor })).toMatchObject({
				records: [],
				cursor: null,
				coverage: "unavailable",
			});
		}
		expect(invocations).toHaveLength(2);
		expect(invocations[0]).toMatch(/^[0-9a-f-]{36}:invocation$/);
		expect(invocations[1]).toBe(invocations[0]);
		expect(publications).toHaveLength(2);
		expect(Object.isFrozen(page)).toBe(true);
		expect(Object.isFrozen(page?.records)).toBe(true);
		expect(Object.isFrozen(page?.records[0]?.association)).toBe(true);
		const forged = activityFacts?.submit({
			kind: "terminal-claim",
			invocation: { id: randomUUID() },
			content: null,
			elapsedMs: null,
		});
		expect(Object.isFrozen(forged)).toBe(true);
		expect(Object.isFrozen(forged?.binding)).toBe(true);
		expect(Object.isFrozen(await forged!.whenSettled)).toBe(true);
		expect(forged!.whenSettled).toBe(forged!.whenSettled);
		expect((await forged!.whenSettled).kind).toBe("dropped");
		let getterCalls = 0;
		const getterSubmission = Object.defineProperty({}, "kind", {
			get() {
				getterCalls++;
				throw new Error("must not read submission getters");
			},
		}) as unknown as sdk.ActivitySubmissionV1;
		const getterReceipt = activityFacts?.submit(getterSubmission);
		expect(getterCalls).toBe(0);
		expect((await getterReceipt!.whenSettled).kind).toBe("dropped");
		const proxySubmission = new Proxy(
			{},
			{
				getOwnPropertyDescriptor() {
					throw new Error("proxy descriptor failure");
				},
			},
		) as unknown as sdk.ActivitySubmissionV1;
		const proxyReceipt = activityFacts?.submit(proxySubmission);
		expect((await proxyReceipt!.whenSettled).kind).toBe("dropped");
		const validUnsupportedReceipt = activityFacts?.submit({
			kind: "terminal-claim",
			invocation: invocationHandles[0]!,
			content: null,
			elapsedMs: null,
		});
		expect(validUnsupportedReceipt?.state).toBe("settled");
		expect(Object.isFrozen(validUnsupportedReceipt)).toBe(true);
		expect(Object.isFrozen(validUnsupportedReceipt?.binding)).toBe(true);
		expect(validUnsupportedReceipt?.whenSettled).not.toBe(forged?.whenSettled);
		expect(Object.isFrozen(await validUnsupportedReceipt!.whenSettled)).toBe(true);
		expect((await validUnsupportedReceipt!.whenSettled).kind).toBe("dropped");
		expect(publicationStates).toHaveLength(2);
		expect(publicationStates.every((state) => Object.isFrozen(state))).toBe(true);
		expect(
			publicationStates.every(
				(state) =>
					state.kind !== "published" ||
					(Object.isFrozen(state.parts) && state.parts.every((part) => Object.isFrozen(part))),
			),
		).toBe(true);
		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBeTruthy();
		const journal = readFileSync(sessionFile!, "utf8");
		expect(journal).toContain("pi.activity-facts.v1");
		expect(journal).toContain("opaque-signature");
		const reopened = sdk.SessionManager.open(sessionFile!, sessionDir, dir);
		expect(
			reopened.getBranch().some((entry) => entry.type === "custom" && entry.customType === "pi.activity-facts.v1"),
		).toBe(true);
	} finally {
		unsubscribe?.();
		unsubscribeInvocation?.();
		unsubscribeDuplicateInvocation?.();
		unsubscribeAggregate?.();
		releaseBody();
		settleTestStreamBody(bodyGate);
		session.dispose();
		expect(sdk.getActivityFacts(session, 1)).toBeUndefined();
		expect(extensionContext.activityFacts).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
	}
});
