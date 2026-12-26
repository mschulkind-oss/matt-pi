import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	getCurrentSystemMessage,
	InMemoryModelsStore,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "../../ai/src/providers/faux.ts";
import { afterEach, describe, it } from "node:test";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	attemptCachedCompaction,
	buildCachedSummaryInstruction,
	LastRequestCapture,
	resolveRuntimeBuildId,
} from "../src/core/compaction/cached-executor.ts";
import {
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
} from "../src/core/compaction/cached-planner.ts";
import { computeRouteFingerprint, RuntimeRouteSuspension } from "../src/core/compaction/cached-route.ts";
import type { CompactionDetails } from "../src/core/compaction/compaction.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession, type ExtensionFactory } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function makeUsage(input: number, cacheRead: number, output = 40) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMsg(
	model: Model<string>,
	text: string,
	options: {
		usage?: AssistantMessage["usage"];
		stopReason?: AssistantMessage["stopReason"];
		content?: AssistantMessage["content"];
	} = {},
): AssistantMessage {
	const base = fauxAssistantMessage(text, { stopReason: options.stopReason ?? "stop" });
	return {
		...base,
		...(options.content ? { content: options.content } : {}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: options.usage ?? makeUsage(100, 900),
	};
}

describe("cached-compaction executor & session invariants", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			rmSync(tempDirs.pop()!, { recursive: true, force: true });
		}
	});

	async function setupSession(options: {
		cachedEnabled?: boolean;
		approveRoute?: boolean;
		triggers?: Array<"manual" | "threshold">;
		contextWindow?: number;
		keepRecentTokens?: number;
		reserveTokens?: number;
		extensionFactories?: ExtensionFactory[];
		ttlMs?: number;
	} = {}) {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-cc-sess-"));
		tempDirs.push(tempDir);
		const agentDir = join(tempDir, "agent");
		const routesPath = join(tempDir, "cached-compaction-routes.json");
		const telemetryDir = join(tempDir, "telemetry");

		const faux = fauxProvider({
			models: [
				{
					id: "faux-cached-1",
					contextWindow: options.contextWindow ?? 8000,
					maxTokens: 1024,
					input: ["text"],
					cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
				},
			],
		});
		const model = faux.getModel();

		if (options.approveRoute) {
			const route = computeRouteFingerprint(model, model);
			writeFileSync(
				routesPath,
				JSON.stringify({
					approvals: [
						{
							approvalId: "approval-test-1",
							routeFingerprint: route.fingerprint,
							routeId: route.routeId,
							provider: route.provider,
							api: route.api,
							selectorId: route.selectorId,
							physicalModelId: route.physicalModelId,
							wireId: route.wireId,
							buildId: resolveRuntimeBuildId(),
							strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
							serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
							triggers: options.triggers ?? ["manual", "threshold"],
							...(options.ttlMs ? { ttlMs: options.ttlMs, ttlSource: "approval_evidence" } : {}),
						},
					],
				}),
			);
		}

		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				compaction: {
					enabled: true,
					keepRecentTokens: options.keepRecentTokens ?? 160,
					reserveTokens: options.reserveTokens ?? 1000,
					cached: {
						enabled: options.cachedEnabled ?? false,
						routesPath,
						telemetryDir,
					},
				},
			}),
		);

		const settingsManager = SettingsManager.create(tempDir, agentDir);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify("faux", async () => ({ type: "api_key", key: "test-key" }));
		const runtime = await ModelRuntime.create({
			credentials: authStorage,
			modelsStore: new InMemoryModelsStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerNativeProvider(faux.provider);
		await runtime.refresh({ allowNetwork: false });

		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			noExtensions: !options.extensionFactories?.length,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: options.extensionFactories,
		});
		await resourceLoader.reload();

		const sessionManager = SessionManager.inMemory(tempDir);
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: runtime.getModel(model.provider, model.id)!,
			settingsManager,
			sessionManager,
			modelRuntime: runtime,
			resourceLoader,
		});
		if (options.extensionFactories?.length) {
			await session.bindExtensions({});
		}

		return { session, faux, model: runtime.getModel(model.provider, model.id)!, sessionManager, tempDir };
	}

	async function seedTwoTurns(
		session: Awaited<ReturnType<typeof setupSession>>["session"],
		faux: ReturnType<typeof fauxProvider>,
		model: Model<string>,
	) {
		const seenPayloads: Array<{ payload: any; purpose?: string }> = [];
		const capturePayload = (opts: any) => {
			const origOnPayload = opts?.onPayload;
			return async (payload: any, pm: any) => {
				const out = origOnPayload ? await origOnPayload(payload, pm) : payload;
				seenPayloads.push({
					payload: structuredClone(out === undefined ? payload : out),
					purpose: opts?.performanceCorrelation?.purpose,
				});
				return out;
			};
		};
		faux.setResponses([
			() =>
				assistantMsg(model, "First reply with enough words to fill context. " + "detail ".repeat(80), {
					usage: makeUsage(200, 800, 30),
				}),
			() =>
				assistantMsg(model, "Second reply with enough words to fill context. " + "context ".repeat(80), {
					usage: makeUsage(200, 1000, 30),
				}),
			() =>
				assistantMsg(model, "UNIQUE_KEPT_ANCHOR_TURN_3 third reply kept verbatim. " + "kept ".repeat(80), {
					usage: makeUsage(200, 1200, 30),
				}),
		]);

		const origStream = session.agent.streamFunction;
		session.agent.streamFunction = (m, ctx, opts) => {
			return origStream(m, ctx, {
				...opts,
				onPayload: capturePayload(opts),
			});
		};

		await session.prompt(
			"Turn one user message with enough text to summarize earlier history. " + "history ".repeat(80),
		);
		await session.prompt(
			"Turn two user message with additional context to summarize. " + "summary ".repeat(80),
		);
		await session.prompt(
			"Turn three user message UNIQUE_KEPT_ANCHOR_TURN_3 kept verbatim. " + "recent ".repeat(40),
		);
		return seenPayloads;
	}

	it("appends one trailing user message with boundary anchor and never inserts a system message", () => {
		const msg = buildCachedSummaryInstruction({
			boundaryAnchor: "ANCHOR_FIRST_KEPT_LINE",
			customInstructions: "Focus on API changes",
		});
		assert.equal(msg.role, "user");
		const text =
			typeof msg.content === "string"
				? msg.content
				: msg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
		assert.ok(text.includes("ANCHOR_FIRST_KEPT_LINE"));
		assert.ok(text.includes("Focus on API changes"));
		assert.match(text, /do not call (any )?tools/i);
	});

	it("skips before send on prefix mismatch and never calls streamFn", async () => {
		let sentRequests = 0;
		const capture = new LastRequestCapture();
		capture.recordLiveSuccess({
			branchLeafId: "leaf-1",
			routeFingerprint: "fp-1",
			thinkingLevel: "low",
			cacheRetention: "short",
			sessionId: "sess-1",
			serializedPayload: {
				model: "m1",
				system: "SYS_A",
				tools: [{ name: "read" }],
				messages: [{ role: "user", content: "hi" }],
			},
			contextSnapshot: {
				systemPrompt: "SYS_A",
				tools: [{ name: "read" } as any],
				messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
			},
			usage: makeUsage(100, 900, 50),
			capturedAtMs: 1_000,
		});
		const res = await attemptCachedCompaction({
			capture,
			candidatePayloadMutator: (p: any) => ({ ...p, system: "SYS_DRIFTED" }),
			streamFn: async () => {
				sentRequests++;
				throw new Error("must not send on prefix mismatch");
			},
		} as any);
		assert.equal(res.outcome, "skipped");
		assert.equal(res.reason, "prefix_mismatch");
		assert.equal(sentRequests, 0);
	});

	it("keeps disabled and unapproved compaction identical to standalone", async () => {
		// 1. Disabled
		const disabled = await setupSession({ cachedEnabled: false, approveRoute: true });
		await seedTwoTurns(disabled.session, disabled.faux, disabled.model);
		let capturedStandaloneCtx: TranscriptContext | undefined;
		disabled.faux.setResponses([
			(ctx) => {
				capturedStandaloneCtx = ctx;
				return assistantMsg(disabled.model, "## Goal\nStandalone summary.");
			},
		]);
		const disabledRes = await disabled.session.compact();
		assert.equal((disabledRes.details as CompactionDetails | undefined)?.cachedSummary, undefined);
		assert.ok(capturedStandaloneCtx);
		const sysText = getCurrentSystemMessage(capturedStandaloneCtx.messages)?.content;
		assert.ok(typeof sysText === "string" && sysText.includes("context summarization"));
		disabled.session.dispose();

		// 2. Enabled but unapproved route
		const unapproved = await setupSession({ cachedEnabled: true, approveRoute: false });
		await seedTwoTurns(unapproved.session, unapproved.faux, unapproved.model);
		unapproved.faux.setResponses([assistantMsg(unapproved.model, "## Goal\nStandalone unapproved.")]);
		const unapprovedRes = await unapproved.session.compact();
		const details = unapprovedRes.details as CompactionDetails;
		assert.equal(details.cachedSummary?.strategy, "standalone");
		assert.equal(details.cachedSummary?.outcome, "skipped");
		assert.equal(details.cachedSummary?.fallbackReason, "route_unapproved");
		unapproved.session.dispose();
	});

	it("executes manual and threshold cached hits with exact prefix, trailing user message, and no system message", async () => {
		const { session, faux, model } = await setupSession({ cachedEnabled: true, approveRoute: true });
		const seenPayloads = await seedTwoTurns(session, faux, model);
		const lastLivePayload = seenPayloads[seenPayloads.length - 1]!.payload;

		faux.setResponses([
			(ctx) => {
				// No mid-conversation system or developer message
				assert.equal(
					ctx.messages.slice(1).some((m) => (m as any).role === "system" || (m as any).role === "developer"),
					false,
				);
				assert.equal(ctx.messages[ctx.messages.length - 1]!.role, "user");
				return assistantMsg(model, "## Goal\nCached summary from manual compact.", {
					usage: makeUsage(50, 1350, 60),
				});
			},
		]);

		const manualResult = await session.compact("Focus on decisions");
		const manualDetails = manualResult.details as CompactionDetails;
		assert.equal(manualDetails.cachedSummary?.strategy, "cached");
		assert.equal(manualDetails.cachedSummary?.outcome, "committed_cached");

		const cachedReq = seenPayloads.find((p) => p.purpose === "compaction_cached");
		assert.ok(cachedReq, "expected compaction_cached request payload");
		assert.equal(cachedReq.payload.messages.length, lastLivePayload.messages.length + 1);
		assert.deepEqual(
			cachedReq.payload.messages.slice(0, lastLivePayload.messages.length),
			lastLivePayload.messages,
		);
		assert.equal(cachedReq.payload.messages[cachedReq.payload.messages.length - 1].role, "user");
		assert.ok(getCurrentSystemMessage(lastLivePayload.messages), "expected system message in live prefix");
		assert.equal(cachedReq.payload.system, lastLivePayload.system);
		assert.deepEqual(cachedReq.payload.tools, lastLivePayload.tools);

		// Threshold compaction via _runDefaultCompaction
		faux.setResponses([
			assistantMsg(model, "Turn 4 reply " + "extra ".repeat(60), { usage: makeUsage(100, 1400, 30) }),
			assistantMsg(model, "Turn 5 UNIQUE_KEPT_ANCHOR_TURN_5 " + "kept ".repeat(80), {
				usage: makeUsage(100, 1500, 30),
			}),
			assistantMsg(model, "## Goal\nCached summary from threshold.", { usage: makeUsage(50, 1600, 50) }),
		]);
		await session.prompt("Turn 4 prompt " + "more ".repeat(60));
		await session.prompt("Turn 5 prompt UNIQUE_KEPT_ANCHOR_TURN_5 " + "recent ".repeat(40));
		const { prepareCompaction } = await import("../src/core/compaction/index.ts");
		const prep = prepareCompaction(
			session.sessionManager.getBranch(),
			session.settingsManager.getCompactionSettings(model),
		)!;
		assert.ok(prep);
		const thresholdRes = await (session as any)._runDefaultCompaction(
			prep,
			model,
			undefined,
			new AbortController().signal,
			"threshold",
		);
		assert.equal((thresholdRes.details as CompactionDetails).cachedSummary?.outcome, "committed_cached");
		session.dispose();
	});

	it("skips overflow compaction and uses standalone", async () => {
		const { session, faux, model } = await setupSession({ cachedEnabled: true, approveRoute: true });
		await seedTwoTurns(session, faux, model);
		const { prepareCompaction } = await import("../src/core/compaction/index.ts");
		const prep = prepareCompaction(
			session.sessionManager.getBranch(),
			session.settingsManager.getCompactionSettings(model),
		)!;
		faux.setResponses([assistantMsg(model, "## Goal\nStandalone overflow summary.")]);
		const res = await (session as any)._runDefaultCompaction(
			prep,
			model,
			undefined,
			new AbortController().signal,
			"overflow",
		);
		const details = res.details as CompactionDetails;
		assert.equal(details.cachedSummary?.strategy, "standalone");
		assert.equal(details.cachedSummary?.outcome, "skipped");
		assert.equal(details.cachedSummary?.fallbackReason, "overflow");
		session.dispose();
	});

	it("skips before send on extension prefix drift and falls back to standalone", async () => {
		let drift = false;
		const { session, faux, model } = await setupSession({
			cachedEnabled: true,
			approveRoute: true,
			extensionFactories: [
				(pi) => {
					pi.on("before_provider_request", (event) => {
						if (drift) {
							return { ...(event.payload as any), system: "DRIFTED_SYSTEM_PROMPT" };
						}
						return event.payload;
					});
				},
			],
		});
		await seedTwoTurns(session, faux, model);
		drift = true;

		let requestsDuringCompact = 0;
		faux.setResponses([
			() => {
				requestsDuringCompact++;
				return assistantMsg(model, "## Goal\nStandalone after prefix mismatch.");
			},
		]);
		const res = await session.compact();
		const details = res.details as CompactionDetails;
		assert.equal(requestsDuringCompact, 1, "only standalone request should be sent");
		assert.equal(details.cachedSummary?.strategy, "standalone");
		assert.equal(details.cachedSummary?.outcome, "skipped");
		assert.equal(details.cachedSummary?.fallbackReason, "prefix_mismatch");
		session.dispose();
	});

	it("falls back on bad output (tool call / length / empty) and records combined usage once", async () => {
		const { session, faux, model } = await setupSession({ cachedEnabled: true, approveRoute: true });
		await seedTwoTurns(session, faux, model);

		let cachedAttemptUsage: AssistantMessage["usage"] | undefined;
		let fallbackUsage: AssistantMessage["usage"] | undefined;
		faux.setResponses([
			// 1st request: cached attempt returns a tool call -> rejected
			() => {
				const msg = assistantMsg(model, "", {
					stopReason: "toolUse",
					content: [fauxToolCall("read", { path: "foo.ts" })],
				});
				return msg;
			},
			// 2nd request: standalone fallback succeeds
			() => assistantMsg(model, "## Goal\nFallback standalone summary."),
		]);

		const origStreamForUsage = session.agent.streamFunction;
		let callIdx = 0;
		session.agent.streamFunction = async (m, ctx, opts) => {
			const stream = await origStreamForUsage(m, ctx, opts);
			const origResult = stream.result.bind(stream);
			stream.result = async () => {
				const msg = await origResult();
				if (callIdx === 0) cachedAttemptUsage = msg.usage;
				else fallbackUsage = msg.usage;
				callIdx++;
				return msg;
			};
			return stream;
		};

		const res = await session.compact();
		const details = res.details as CompactionDetails;
		assert.equal(details.cachedSummary?.strategy, "standalone");
		assert.equal(details.cachedSummary?.outcome, "committed_standalone");
		assert.equal(details.cachedSummary?.fallbackReason, "tool_call_returned");
		// Combined usage includes both the failed cached attempt and the standalone fallback
		assert.ok(cachedAttemptUsage && fallbackUsage);
		assert.equal(res.usage?.input, cachedAttemptUsage.input + fallbackUsage.input);
		assert.equal(res.usage?.cacheRead, cachedAttemptUsage.cacheRead + fallbackUsage.cacheRead);
		assert.equal(res.usage?.output, cachedAttemptUsage.output + fallbackUsage.output);
		// Route must NOT be suspended on validation failure
		assert.equal((session as any)._routeSuspension.isSuspended(computeRouteFingerprint(model, model).fingerprint), false);
		session.dispose();
	});

	it("extends freshness on same-route warm refresh and suspends after 2 warm misses", async () => {
		const { session, faux, model } = await setupSession({
			cachedEnabled: true,
			approveRoute: true,
			ttlMs: 5_000,
		});
		await seedTwoTurns(session, faux, model);
		const routeFp = computeRouteFingerprint(model, model).fingerprint;

		// Wrap streamFunction so we can deterministically inject < 0.80 cacheReadRatio on compaction attempts
		let overrideUsage: AssistantMessage["usage"] | undefined;
		const origStream = session.agent.streamFunction;
		session.agent.streamFunction = async (m, ctx, opts) => {
			const stream = await origStream(m, ctx, opts);
			if (!overrideUsage) return stream;
			const injected = overrideUsage;
			const origResult = stream.result.bind(stream);
			stream.result = async () => {
				const msg = await origResult();
				return { ...msg, usage: injected };
			};
			return stream;
		};

		// Simulate time passing beyond 5s TTL, then warm refresh on same route extends freshness
		const capture: LastRequestCapture = (session as any)._lastRequestCapture;
		const prevCaptured = capture.getCaptured()!;
		capture.recordLiveSuccess({ ...prevCaptured, capturedAtMs: Date.now() - 20_000 });
		(session as any)._recordCacheWarmRefresh({ provider: model.provider, model: model.id });

		// Miss 1: cacheReadRatio = 0.2 (< 0.80), still valid summary
		overrideUsage = makeUsage(800, 200, 40);
		faux.setResponses([assistantMsg(model, "## Goal\nCached summary with low cache read 1.")]);
		const r1 = await session.compact();
		assert.equal(
			(r1.details as CompactionDetails).cachedSummary?.outcome,
			"committed_cached",
			`unexpected r1: ${JSON.stringify((r1.details as CompactionDetails).cachedSummary)}`,
		);
		assert.equal((session as any)._routeSuspension.isSuspended(routeFp), false);

		// Add unique turns and miss 2: cacheReadRatio = 0.1 (< 0.80) -> suspends route
		overrideUsage = undefined;
		faux.setResponses([
			assistantMsg(model, "Round 2 reply 1 " + "alpha ".repeat(80)),
			assistantMsg(model, "ROUND_2_UNIQUE_ANCHOR reply 2 " + "beta ".repeat(80)),
		]);
		await session.prompt("Round 2 prompt 1 " + "gamma ".repeat(80));
		await session.prompt("Round 2 prompt 2 ROUND_2_UNIQUE_ANCHOR " + "delta ".repeat(40));

		overrideUsage = makeUsage(900, 100, 40);
		faux.setResponses([assistantMsg(model, "## Goal\nCached summary with low cache read 2.")]);
		const r2 = await session.compact();
		assert.equal(
			(r2.details as CompactionDetails).cachedSummary?.outcome,
			"committed_cached",
			`unexpected r2: ${JSON.stringify((r2.details as CompactionDetails).cachedSummary)}`,
		);
		assert.equal((session as any)._routeSuspension.isSuspended(routeFp), true);

		// 3rd compaction must skip with route_suspended and run standalone
		overrideUsage = undefined;
		faux.setResponses([
			assistantMsg(model, "Round 3 reply 1 " + "epsilon ".repeat(80)),
			assistantMsg(model, "ROUND_3_UNIQUE_ANCHOR reply 2 " + "zeta ".repeat(80)),
		]);
		await session.prompt("Round 3 prompt 1 " + "eta ".repeat(80));
		await session.prompt("Round 3 prompt 2 ROUND_3_UNIQUE_ANCHOR " + "theta ".repeat(40));

		faux.setResponses([assistantMsg(model, "## Goal\nStandalone after suspension.")]);
		const r3 = await session.compact();
		const d3 = r3.details as CompactionDetails;
		assert.equal(d3.cachedSummary?.outcome, "skipped");
		assert.equal(d3.cachedSummary?.fallbackReason, "route_suspended");
		session.dispose();
	});

	it("preserves wire-formatted tools, system, and reasoning without false prefix_mismatch", async () => {
		const capture = new LastRequestCapture();
		const wireSystem = [{ type: "text", text: "You are Pi.", cache_control: { type: "ephemeral" } }];
		const wireTools = [
			{
				type: "function",
				function: {
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			},
		];
		const wireReasoning = { effort: "medium" };
		const piTools = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } as any }];

		capture.recordLiveSuccess({
			branchLeafId: "leaf-wire-1",
			routeFingerprint: "fp-wire-1",
			thinkingLevel: "medium",
			cacheRetention: "short",
			sessionId: "sess-wire-1",
			model: {
				id: "claude-sonnet-4",
				wireId: "claude-sonnet-4",
				provider: "anthropic",
				api: "anthropic-messages",
				baseUrl: "https://api.anthropic.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200000,
				maxTokens: 8192,
			} as any,
			serializedPayload: {
				model: "claude-sonnet-4",
				system: wireSystem,
				tools: wireTools,
				reasoning: wireReasoning,
				messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
			},
			contextSnapshot: {
				systemPrompt: "You are Pi.",
				tools: piTools,
				messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
			},
			usage: makeUsage(100, 900),
			capturedAtMs: Date.now(),
		});

		let sentWirePayload: any;
		const res = await attemptCachedCompaction({
			capture,
			boundaryAnchor: "ANCHOR_WIRE",
			currentContextOverrides: {
				model: "claude-sonnet-4",
				systemPrompt: "You are Pi.",
				tools: piTools,
				reasoning: "medium",
			},
			streamFn: (async (model: any, _ctx: any, opts: any) => {
				const wirePayload = {
					model: "claude-sonnet-4",
					system: wireSystem,
					tools: wireTools,
					reasoning: wireReasoning,
					messages: [
						{ role: "user", content: [{ type: "text", text: "hello" }] },
						{ role: "user", content: [{ type: "text", text: "summary" }] },
					],
				};
				sentWirePayload = wirePayload;
				await opts?.onPayload?.(wirePayload, model);
				const msg = assistantMsg(model, "## Goal\nWire-preserving cached summary.");
				return {
					async *[Symbol.asyncIterator]() {},
					result: async () => msg,
				} as any;
			}) as any,
		});

		assert.equal(res.outcome, "committed_cached");
		assert.deepEqual(sentWirePayload.system, wireSystem);
		assert.deepEqual(sentWirePayload.tools, wireTools);
		assert.deepEqual(sentWirePayload.reasoning, wireReasoning);
	});

	it("classifies wire-level onPayload mismatch as prefix_mismatch without counting a warm miss when stream resolves error", async () => {
		const capture = new LastRequestCapture();
		const suspension = new RuntimeRouteSuspension();
		const route = {
			fingerprint: "fp-wire-mismatch",
			routeId: "openrouter/r1",
			provider: "openrouter",
			api: "openai-completions",
			selectorId: "r1",
			physicalModelId: "r1",
			wireId: "w1",
			baseUrl: "https://openrouter.ai/api/v1",
			compat: {},
		};
		const model = {
			id: "r1",
			wireId: "w1",
			provider: "openrouter",
			api: "openai-completions",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
			contextWindow: 128000,
			maxTokens: 4096,
		} as any;

		capture.recordLiveSuccess({
			branchLeafId: "leaf-mm-1",
			routeFingerprint: route.fingerprint,
			thinkingLevel: "off",
			cacheRetention: "short",
			sessionId: "sess-mm-1",
			model,
			serializedPayload: {
				model: "w1",
				tools: [{ type: "function", function: { name: "read" } }],
				messages: [{ role: "user", content: "hello" }],
			},
			contextSnapshot: {
				messages: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
			},
			usage: makeUsage(100, 900),
			capturedAtMs: Date.now(),
		});

		const res = await attemptCachedCompaction({
			capture,
			route,
			routeSuspension: suspension,
			boundaryAnchor: "ANCHOR_MM",
			streamFn: (async (m: any, _ctx: any, opts: any) => {
				// Simulate real Pi stream contract: onPayload throws inside async task, stream.result() resolves error AssistantMessage
				let caught: unknown;
				try {
					await opts?.onPayload?.(
						{
							model: "w1",
							tools: [{ type: "function", function: { name: "write" } }],
							messages: [
								{ role: "user", content: "hello" },
								{ role: "user", content: "summary" },
							],
						},
						m,
					);
				} catch (err) {
					caught = err;
				}
				const errorMsg = {
					...assistantMsg(m, "", { stopReason: "error", usage: makeUsage(0, 0, 0) }),
					errorMessage: caught instanceof Error ? caught.message : String(caught),
				};
				return {
					async *[Symbol.asyncIterator]() {},
					result: async () => errorMsg,
				} as any;
			}) as any,
		});

		assert.equal(res.outcome, "skipped");
		assert.equal(res.reason, "prefix_mismatch");
		if (res.outcome === "skipped") {
			assert.equal(res.mismatchCategory, "tools");
		}
		assert.equal(suspension.isSuspended(route.fingerprint), false);
		assert.equal(suspension.recordWarmOutcome(route.fingerprint, { cacheReadRatio: 0.1, usageReported: true }), false);
	});
});
