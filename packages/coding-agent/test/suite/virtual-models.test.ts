import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../../src/core/extensions/index.ts";
import { type ModelRoute, type ModelRouteRequest, VIRTUAL_MODEL_STATE_ENTRY } from "../../src/core/virtual-models.ts";
import { FooterComponent } from "../../src/modes/interactive/components/footer.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const echoTool: AgentTool = {
	name: "echo",
	label: "Echo",
	description: "Echo text back",
	parameters: Type.Object({ text: Type.String() }),
	execute: async () => ({ content: [{ type: "text", text: "echoed" }], details: {} }),
};

type Route = (request: ModelRouteRequest, ctx: ExtensionContext) => ModelRoute;

/** Router used by these tests: new user turns pick by thinking level, everything else stays put. */
const defaultRoute: Route = (request, ctx) => {
	const find = (id: string) => ctx.modelRegistry.find("faux", id)!;
	if (request.reason === "direct") return { model: find("large"), thinkingLevel: "low" };
	const sticky = request.failed ?? request.previous;
	if (request.reason !== "user" && sticky) {
		return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "high" };
	}
	return request.thinkingLevel === "high"
		? { model: find("large"), thinkingLevel: "high" }
		: { model: find("small"), thinkingLevel: "off" };
};

describe("AgentSession virtual models", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function createRoutedHarness(
		route: Route = defaultRoute,
		options: HarnessOptions = {},
		virtualContextWindow = 1000,
	) {
		const requests: ModelRouteRequest[] = [];
		const harness = await createHarness({
			...options,
			settings: {
				...options.settings,
				compaction: { reserveTokens: 0, keepRecentTokens: 1, ...options.settings?.compaction },
			},
			models: [
				{ id: "small", contextWindow: 128000, workingContextWindow: 1000, maxTokens: 100 },
				{ id: "large", contextWindow: 50_000, maxTokens: 4000, reasoning: true },
			],
			tools: [echoTool],
			extensionFactories: [
				...(options.extensionFactories ?? []),
				(pi) => {
					pi.registerVirtualModel({
						provider: "router",
						id: "auto",
						name: "Auto",
						thinkingLevels: ["low", "high"],
						contextWindow: virtualContextWindow,
						route(request, ctx) {
							requests.push(request);
							return route(request, ctx);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		// Stream through the runtime, which records the thinking level on responses.
		const runtime = harness.session.modelRuntime;
		harness.session.agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options);
		await harness.session.setModel(runtime.getModel("router", "auto")!);
		harness.session.setThinkingLevel("high");
		const reasons = () => requests.map((request) => request.reason);
		/** Physical model and thinking level recorded on each response. */
		const dispatched = () =>
			harness.session.messages.flatMap((message) =>
				message.role === "assistant" ? [`${message.provider}/${message.model}:${message.thinkingLevel}`] : [],
			);
		return { harness, requests, reasons, dispatched };
	}

	it("reads virtual routing and footer context without traversing history, including after appends", async () => {
		const {
			harness: { session, sessionManager: manager, tempDir },
		} = await createRoutedHarness();
		initTheme(undefined, false);
		const footer = new FooterComponent(session, {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		});
		const root = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
		const refresh = () => {
			session.agent.state.messages = manager.buildSessionProjection().messages;
		};
		for (let i = 0; i < 500; i++) manager.appendMessage({ role: "user", content: "history", timestamp: i + 2 });
		refresh();
		let roleReads = 0;
		session.agent.state.messages = session.agent.state.messages.map(
			(message) =>
				new Proxy(message, {
					get(target, key, receiver) {
						if (key === "role") roleReads++;
						return Reflect.get(target, key, receiver);
					},
				}),
		);
		const readStatus = () => {
			for (let i = 0; i < 2; i++) {
				expect(session.getContextUsage()?.contextWindow).toBe(1000);
				expect(footer.render(120)[1]).toContain("1.0k");
			}
		};
		readStatus();
		const next = { role: "user" as const, content: "another turn", timestamp: 502 };
		manager.appendMessage(next);
		session.agent.state.messages.push(next);
		readStatus();
		expect(roleReads).toBe(0);

		const routed = manager.appendMessage({
			...fauxAssistantMessage("answer"),
			role: "assistant",
			api: "faux",
			provider: "faux",
			model: "large",
			thinkingLevel: "high",
		});
		manager.appendMessage({
			...fauxAssistantMessage("", { stopReason: "error" }),
			role: "assistant",
			api: "faux",
			provider: "faux",
			model: "small",
		});
		refresh();
		const resolvePhysical = vi.spyOn(session.modelRuntime, "getPhysicalModel");
		try {
			const readRoutedStatus = () => {
				expect(session.routedModel).toMatchObject({ model: { id: "large" }, thinkingLevel: "high" });
				expect(session.getContextUsage()?.contextWindow).toBe(50_000);
				expect(footer.render(120)[1]).toContain("/50k");
			};
			readRoutedStatus();
			readRoutedStatus();
			expect(resolvePhysical).toHaveBeenCalledTimes(1);

			const followUp = { role: "user" as const, content: "follow-up", timestamp: 503 };
			manager.appendMessage(followUp);
			session.agent.state.messages.push(followUp);
			readRoutedStatus();
			readRoutedStatus();
			expect(resolvePhysical).toHaveBeenCalledTimes(2);

			const revision = manager.getRevision();
			await session.modelRuntime.refresh({ allowNetwork: false });
			expect(manager.getRevision()).toBe(revision);
			readRoutedStatus();
			readRoutedStatus();
			expect(resolvePhysical).toHaveBeenCalledTimes(3);
		} finally {
			resolvePhysical.mockRestore();
		}
		const file = join(tempDir, "routed.jsonl");
		writeFileSync(
			file,
			`${[manager.getHeader(), ...manager.getEntries()].map((row) => JSON.stringify(row)).join("\n")}\n`,
		);
		manager.appendContextEdit(routed, null);
		refresh();
		expect(session.routedModel).toBeUndefined();
		manager.branch(routed);
		refresh();
		expect(session.routedModel?.model.id).toBe("large");
		manager.appendCompaction("summary", null, 100);
		refresh();
		expect(session.routedModel).toBeUndefined();
		manager.branch(root);
		refresh();
		expect(session.routedModel).toBeUndefined();
		manager.setSessionFile(file);
		refresh();
		expect(session.routedModel?.model.id).toBe("large");
	});

	it("routes each request, including retries, while the selection stays virtual", async () => {
		const { harness, requests, reasons, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("hello");

		expect(reasons()).toEqual(["user", "retry", "continuation"]);
		expect(requests[1].failed?.message.errorMessage).toBe("overloaded_error");
		expect(requests[2].previous?.model.id).toBe("large");
		expect(dispatched()).toEqual(["faux/large:high", "faux/large:high"]);
		expect(harness.session.model).toMatchObject({ provider: "router", id: "auto" });
		expect(harness.session.thinkingLevel).toBe("high");
		// Limits come from the physical model that produced the latest response, not the virtual model.
		expect(harness.session.getContextUsage()?.contextWindow).toBe(50_000);
	});

	it("retries the first request of a turn on the model routed for that turn", async () => {
		const { harness, requests, reasons, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harness.session.setThinkingLevel("low");
		harness.setResponses([
			fauxAssistantMessage("easy answer"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("hard answer"),
		]);
		await harness.session.prompt("easy");
		harness.session.setThinkingLevel("high");

		await harness.session.prompt("hard");

		expect(reasons()).toEqual(["user", "user", "retry"]);
		// The retry reports the failed request on large next to the small response of the previous turn.
		expect(requests[2].failed?.model.id).toBe("large");
		expect(requests[2].previous?.model.id).toBe("small");
		expect(dispatched()).toEqual(["faux/small:off", "faux/large:high"]);
	});

	it("routes the compact-and-retry after a truncated response as a retry", async () => {
		const { harness, requests, reasons } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "overflow compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harness.setResponses([
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["overflow"]);
		// Compaction may fold the prompt into the summary, so the retry is not a new user turn.
		expect(reasons()).toEqual(["user", "retry"]);
		expect(requests[1].failed?.model.id).toBe("large");
		expect(requests[1].failed?.message.stopReason).toBe("length");
	});

	it("routes requests after extension messages as continuations", async () => {
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			extensionFactories: [
				(pi) => {
					let continued = false;
					pi.on("agent_before_settle", () => {
						if (continued) return undefined;
						continued = true;
						return {
							entries: [{ type: "custom_message", customType: "nudge", content: "Keep going.", display: false }],
							continue: true,
						};
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

		await harness.session.prompt("hello");

		// The hidden custom message becomes a user message for the model, but the user did not write it.
		expect(reasons()).toEqual(["user", "continuation"]);
	});

	it("routes the first request of a prompt as a user turn when extension messages follow the prompt", async () => {
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => ({
						message: { customType: "context", content: "Extra context.", display: false },
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

		await harness.session.prompt("hello");
		await harness.session.prompt("again");

		// The context ends with the extension message, but the request answers the user's prompt.
		expect(harness.session.messages.at(-2)?.role).toBe("custom");
		expect(reasons()).toEqual(["user", "user"]);
	});

	it("ends the run with an error response when routing fails and keeps the last physical limits", async () => {
		let fail = false;
		const { harness } = await createRoutedHarness((request, ctx) => {
			if (fail) throw new Error("router unavailable");
			return defaultRoute(request, ctx);
		});
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("hello");

		fail = true;
		await harness.session.prompt("again");

		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			provider: "router",
			model: "auto",
			stopReason: "error",
			errorMessage: expect.stringContaining("router unavailable"),
		});
		expect(harness.faux.state.callCount).toBe(1);
		// The failed attempt names the virtual model, whose declared window is 1k; the large model's 50k applies.
		expect(harness.session.getContextUsage()?.contextWindow).toBe(50_000);
	});

	it("checks compaction against the physical model that produced the response", async () => {
		const { harness } = await createRoutedHarness();
		harness.setResponses([fauxAssistantMessage("short answer"), fauxAssistantMessage("long answer")]);
		await harness.session.prompt("hello");

		// About 20k tokens exceed the virtual model's declared 1k window but fit the large model's 50k.
		await harness.session.prompt("x".repeat(80_000));

		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("compacts before a request routed to a model with a smaller window", async () => {
		const { harness, dispatched } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		let compactedBeforeSmall = false;
		harness.setResponses([
			fauxAssistantMessage("y".repeat(8000)),
			() => {
				compactedBeforeSmall = harness.eventsOfType("compaction_end").length === 1;
				return fauxAssistantMessage("small answer");
			},
		]);
		await harness.session.prompt("hello");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);

		// About 2k tokens fit the large model that answered last, but not the small model's 1k window.
		harness.session.setThinkingLevel("low");
		await harness.session.prompt("next");

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(compactedBeforeSmall).toBe(true);
		expect(dispatched().at(-1)).toBe("faux/small:off");
	});

	it("compacts between turns of a run when the next request is routed to a smaller window", async () => {
		const route: Route = (request, ctx) =>
			request.reason === "continuation"
				? { model: ctx.modelRegistry.find("faux", "small")!, thinkingLevel: "off" }
				: defaultRoute(request, ctx);
		const { harness, dispatched } = await createRoutedHarness(route, {
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: "compacted", firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		let compactedBeforeSmall = false;
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			() => {
				compactedBeforeSmall = harness.eventsOfType("compaction_end").length === 1;
				return fauxAssistantMessage("small answer");
			},
		]);

		// About 2k tokens fit the large model of the first turn, but not the small model of the second.
		await harness.session.prompt("x".repeat(8000));

		expect(harness.eventsOfType("compaction_start").map((event) => event.reason)).toEqual(["threshold"]);
		expect(compactedBeforeSmall).toBe(true);
		expect(dispatched()).toEqual(["faux/large:high", "faux/small:off"]);
	});

	it("projects the session once per request under a virtual selection", async () => {
		const { harness } = await createRoutedHarness();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const projections = vi.spyOn(harness.sessionManager, "buildSessionProjection");

		await harness.session.prompt("hello");

		// One per request and one between turns. The final compaction check reads the running count.
		expect(projections).toHaveBeenCalledTimes(3);
	});

	it("stores router state on the branch and passes it to later requests", async () => {
		const states: unknown[] = [];
		const { harness, reasons } = await createRoutedHarness(
			(request, ctx) => {
				states.push(request.state);
				const turns = (request.state as { turns: number } | undefined)?.turns ?? 0;
				const route = defaultRoute(request, ctx);
				// Returning request.state keeps it without storing it again. Direct requests neither get nor store state.
				if (request.reason === "continuation") return { ...route, state: request.state };
				return { ...route, state: { turns: turns + 1 } };
			},
			{ settings: { compaction: { keepRecentTokens: 1 } } },
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hi" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("summary"),
			fauxAssistantMessage("summary"),
		]);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const stored = () =>
			harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY ? [entry.data] : [],
				);
		expect(stored()).toEqual([
			{ provider: "router", modelId: "auto", state: { turns: 1 } },
			{ provider: "router", modelId: "auto", state: { turns: 2 } },
		]);

		await harness.session.compact();

		expect(reasons()).toEqual(["user", "continuation", "user", "direct"]);
		expect(states).toEqual([undefined, { turns: 1 }, { turns: 1 }, undefined]);
		expect(stored()).toHaveLength(2);
	});

	it("does not route compactions that an extension supplies", async () => {
		const route: Route = (request, ctx) => {
			if (request.reason === "direct") throw new Error("router unavailable");
			return defaultRoute(request, ctx);
		};
		const longSummary = "VALID FACT ".repeat(600);
		const { harness, reasons } = await createRoutedHarness(route, {
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
						compaction: { summary: longSummary, firstKeptEntryId, tokensBefore },
					}));
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const result = await harness.session.compact();

		expect(result.summary).toBe(longSummary);
		expect(reasons()).toEqual(["user", "user"]);
	});

	it.each(["manual", "post-run"])(
		"validates %s checkpoints against their concrete summarizer, not virtual display limits",
		async (mode) => {
			const { harness, reasons } = await createRoutedHarness();
			const summary = "VALID FACT ".repeat(600);
			harness.setResponses([
				fauxAssistantMessage("first answer"),
				fauxAssistantMessage("second answer"),
				fauxAssistantMessage(summary),
				fauxAssistantMessage(summary),
			]);
			await harness.session.prompt("first");
			await harness.session.prompt("second");
			if (mode === "manual") await harness.session.compact();
			else
				await (
					harness.session as unknown as {
						_runAutoCompaction: (reason: "threshold", retry: boolean) => Promise<boolean>;
					}
				)._runAutoCompaction("threshold", false);
			expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toBeUndefined();
			expect(harness.sessionManager.getBranch().findLast((entry) => entry.type === "compaction")?.summary).toContain(
				summary,
			);
			expect(reasons()).toEqual(["user", "user", "direct"]);
		},
	);

	it("does not bypass checkpoint fitting for an unknown virtual display window", async () => {
		const summary = "UNUSABLE FACT ".repeat(20000);
		const { harness, reasons } = await createRoutedHarness(
			defaultRoute,
			{
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
							compaction: { summary, firstKeptEntryId, tokensBefore },
						}));
					},
				],
			},
			0,
		);
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		const originalLeaf = harness.sessionManager.getLeafId();
		await expect(harness.session.compact()).rejects.toThrow(/does not fit/);
		expect(harness.sessionManager.getLeafId()).toBe(originalLeaf);
		expect(reasons()).toEqual(["user", "user"]);
	});

	it.each([1000, 0])(
		"uses the last known physical limits for extension compaction after routing failure with display window %s",
		async (window) => {
			let fail = false;
			const summary = "VALID FACT ".repeat(600);
			const { harness, reasons } = await createRoutedHarness(
				(request, ctx) => {
					if (fail) throw new Error("router unavailable");
					return defaultRoute(request, ctx);
				},
				{
					// Isolate manual recovery from post-run automatic compaction.
					settings: { compaction: { enabled: false } },
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
								compaction: { summary, firstKeptEntryId, tokensBefore },
							}));
						},
					],
				},
				window,
			);
			harness.setResponses([fauxAssistantMessage("answer")]);
			await harness.session.prompt("hello");
			fail = true;
			await harness.session.prompt("again");
			expect(harness.session.messages.at(-1)).toMatchObject({
				provider: "router",
				model: "auto",
				stopReason: "error",
			});
			const result = await harness.session.compact();
			expect(result.summary).toBe(summary);
			expect(reasons()).toEqual(["user", "user"]);
		},
	);

	it.each([1000, 0])(
		"refuses an extension checkpoint when only virtual display limits %s are known",
		async (window) => {
			const { harness, reasons } = await createRoutedHarness(
				defaultRoute,
				{
					extensionFactories: [
						(pi) => {
							pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => ({
								compaction: { summary: "summary", firstKeptEntryId, tokensBefore },
							}));
						},
					],
				},
				window,
			);
			harness.sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			harness.sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
			harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
			const leaf = harness.sessionManager.getLeafId();
			await expect(harness.session.compact()).rejects.toThrow(/known resolved model limits/);
			expect(harness.sessionManager.getLeafId()).toBe(leaf);
			expect(reasons()).toEqual([]);
		},
	);

	it("routes compaction summaries before sizing them", async () => {
		const summaries: string[] = [];
		const { harness, reasons } = await createRoutedHarness(defaultRoute, {
			settings: { compaction: { keepRecentTokens: 1 } },
		});
		const summary: FauxResponseStep = (_context, options, _state, model) => {
			summaries.push(`${model.id}:${options?.reasoning ?? "off"}:${options?.maxTokens}`);
			return fauxAssistantMessage("summary");
		};
		// Compaction summarizes the history and the split turn prefix with one routed model.
		harness.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			summary,
			summary,
		]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary");
		expect(reasons()).toEqual(["user", "user", "direct"]);
		// Summary effort is independent of normal routing; the routed model supplies the output cap.
		expect(summaries).toEqual(["large:off:4000", "large:off:4000"]);
	});

	it("isolates the cached routedModel wrapper from caller mutation without re-reading history", async () => {
		const { harness } = await createRoutedHarness();
		harness.setResponses([fauxAssistantMessage("answer")]);
		await harness.session.prompt("hello");

		const revision = harness.sessionManager.getRevision();
		const initialUsage = harness.session.getContextUsage();
		expect(initialUsage?.contextWindow).toBe(50_000);

		const routed = harness.session.routedModel;
		expect(routed).toBeDefined();
		routed!.model = { ...routed!.model, contextWindow: 7 };

		const spies = [
			vi.spyOn(harness.sessionManager, "getEntries"),
			vi.spyOn(harness.sessionManager, "getBranch"),
			vi.spyOn(harness.sessionManager, "buildSessionProjection"),
		];
		const afterMutation = harness.session.getContextUsage();
		expect(harness.sessionManager.getRevision()).toBe(revision);
		expect(afterMutation?.contextWindow).toBe(50_000);
		expect(afterMutation?.percent).toBe(initialUsage?.percent);
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	});
});
