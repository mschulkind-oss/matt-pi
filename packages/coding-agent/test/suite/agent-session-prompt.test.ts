import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Model,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BeforeAgentStartEvent, ExtensionAPI, InputEvent } from "../../src/core/extensions/index.ts";
import type { PromptTemplate } from "../../src/core/prompt-templates.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const processImage = vi.hoisted(() =>
	vi.fn(async (_bytes: Uint8Array, mimeType: string) => ({
		ok: true as const,
		data: Buffer.from("normalized").toString("base64"),
		mimeType,
		hints: [],
	})),
);
vi.mock("../../src/utils/image-process.ts", () => ({ processImage }));

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

describe("AgentSession prompt characterization", () => {
	const harnesses: Harness[] = [];
	const tempDirs: string[] = [];

	afterEach(() => {
		processImage.mockClear();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
		while (tempDirs.length > 0) {
			const tempDir = tempDirs.pop();
			if (tempDir) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("prompts while idle and records a single text response", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hi");

		expect(harness.session.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(getMessageText(harness.session.messages[1]!)).toBe("hi");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("handles a tool call turn and waits for the follow-up LLM response", async () => {
		const toolRuns: string[] = [];
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				toolRuns.push(text);
				return {
					content: [{ type: "text", text: `echo:${text}` }],
					details: { text },
				};
			},
		};
		const harness = await createHarness({ tools: [echoTool] });
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("start");

		expect(toolRuns).toEqual(["hello"]);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(harness.session.messages[3]?.role).toBe("toolResult");
		expect(harness.session.messages[4]?.role).toBe("assistant");
	});

	it("executes multiple tool calls from one response and continues with a single follow-up response", async () => {
		const toolRuns: string[] = [];
		const makeTool = (name: string, delayMs: number): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: Type.Object({ value: Type.String() }),
			execute: async (_toolCallId, params) => {
				const value =
					typeof params === "object" && params !== null && "value" in params ? String(params.value) : "";
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				toolRuns.push(`${name}:${value}`);
				return {
					content: [{ type: "text", text: `${name}:${value}` }],
					details: { value },
				};
			},
		});
		const harness = await createHarness({ tools: [makeTool("slow", 25), makeTool("fast", 0)] });
		harnesses.push(harness);

		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("slow", { value: "a" }), fauxToolCall("fast", { value: "b" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				const toolResults = context.messages.filter((message) => message.role === "toolResult");
				return fauxAssistantMessage(`tool results: ${toolResults.length}`);
			},
		]);

		await harness.session.prompt("run tools");

		expect(toolRuns.sort()).toEqual(["fast:b", "slow:a"]);
		expect(harness.session.messages.filter((message) => message.role === "toolResult")).toHaveLength(2);
		expect(harness.session.messages[harness.session.messages.length - 1]?.role).toBe("assistant");
	});

	it("preserves image attachments in the provider context", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawImage = false;

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				sawImage =
					user?.role === "user" &&
					typeof user.content !== "string" &&
					user.content.some((part) => part.type === "image");
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("describe", {
			images: [
				{
					type: "image",
					mimeType: "image/png",
					data: "ZmFrZQ==",
				},
			],
		});

		expect(sawImage).toBe(true);
	});

	// Regression test for https://github.com/earendil-works/pi/issues/9631
	it("uses the model selected by before_agent_start for image normalization", async () => {
		let strictModel: Model<string> | undefined;
		const harness = await createHarness({
			models: [{ id: "wide" }, { id: "strict" }],
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						if (!strictModel) throw new Error("Expected strict model");
						await pi.setModel(strictModel);
					});
				},
			],
		});
		harnesses.push(harness);
		strictModel = harness.getModel("strict");
		if (!strictModel) throw new Error("Expected strict model");
		const resizeOptions = { maxWidth: 1000, maxHeight: 1000, maxBytes: 500000, jpegQuality: 70 };
		strictModel.inputLimits = { images: { resize: resizeOptions } };
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("inspect", {
			images: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
		});

		expect(harness.session.model?.id).toBe("strict");
		expect(processImage).toHaveBeenCalledWith(expect.any(Uint8Array), "image/png", {
			autoResizeImages: true,
			resizeOptions,
		});
		const userMessage = harness.session.messages.find((message) => message.role === "user");
		expect(userMessage?.content).toContainEqual({
			type: "image",
			data: Buffer.from("normalized").toString("base64"),
			mimeType: "image/png",
		});
	});

	it("expands skill commands before sending the prompt", async () => {
		const tempDir = join(tmpdir(), `pi-skill-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		tempDirs.push(tempDir);
		const skillPath = join(tempDir, "test-skill.md");
		writeFileSync(skillPath, "# Test Skill\n\nUse the skill body.");

		const resourceLoader = {
			...createTestResourceLoader(),
			getSkills: () => ({
				skills: [
					{
						name: "test",
						description: "Test skill",
						filePath: skillPath,
						disableModelInvocation: false,
						baseDir: tempDir,
						sourceInfo: createSyntheticSourceInfo(skillPath, {
							source: "local",
							scope: "project",
							origin: "top-level",
							baseDir: tempDir,
						}),
					},
				],
				diagnostics: [],
			}),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("/skill:test explain this");

		expect(expandedPrompt).toContain('<skill name="test" location="');
		expect(expandedPrompt).toContain("Use the skill body.");
		expect(expandedPrompt).toContain("explain this");
	});

	it("expands prompt templates before sending the prompt", async () => {
		const template: PromptTemplate = {
			name: "review",
			description: "Review template",
			content: "Review this code: $1",
			filePath: "/virtual/review.md",
			sourceInfo: createSyntheticSourceInfo("/virtual/review.md", {
				source: "local",
				scope: "temporary",
				origin: "top-level",
			}),
		};
		const resourceLoader = {
			...createTestResourceLoader(),
			getPrompts: () => ({ prompts: [template], diagnostics: [] }),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.prompt("/review src/index.ts");

		expect(expandedPrompt).toBe("Review this code: src/index.ts");
	});

	it("sendUserMessage can opt into prompt template expansion", async () => {
		const template: PromptTemplate = {
			name: "review",
			description: "Review template",
			content: "Review this code: $1",
			filePath: "/virtual/review.md",
			sourceInfo: createSyntheticSourceInfo("/virtual/review.md", {
				source: "local",
				scope: "temporary",
				origin: "top-level",
			}),
		};
		const resourceLoader = {
			...createTestResourceLoader(),
			getPrompts: () => ({ prompts: [template], diagnostics: [] }),
		};
		const harness = await createHarness({ resourceLoader });
		harnesses.push(harness);
		let expandedPrompt = "";

		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				expandedPrompt = user ? getMessageText(user) : "";
				return fauxAssistantMessage("ok");
			},
		]);

		await harness.session.sendUserMessage("/review src/index.ts", { expandPromptTemplates: true });

		expect(expandedPrompt).toBe("Review this code: src/index.ts");
	});

	it("dispatches extension commands without consuming a provider response", async () => {
		const commandRuns: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							commandRuns.push(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("should stay queued")]);

		await harness.session.prompt("/testcmd hello world");

		expect(commandRuns).toEqual(["hello world"]);
		expect(harness.session.messages).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("extension sendUserMessage can opt into extension command dispatch", async () => {
		let extensionApi: ExtensionAPI | undefined;
		let resolveCommandRun: (args: string) => void = () => {};
		const commandRun = new Promise<string>((resolve) => {
			resolveCommandRun = resolve;
		});
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.registerCommand("testcmd", {
						description: "Test command",
						handler: async (args) => {
							resolveCommandRun(args);
						},
					});
				},
			],
		});
		harnesses.push(harness);
		expect(extensionApi).toBeDefined();

		extensionApi?.sendUserMessage("/testcmd hello world", { expandPromptTemplates: true });

		await expect(commandRun).resolves.toBe("hello world");
		expect(harness.session.messages).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("sendUserMessage while idle triggers a turn", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		harness.setResponses([fauxAssistantMessage("response")]);

		await harness.session.sendUserMessage("from extension");

		expect(harness.session.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		expect(getMessageText(harness.session.messages[1]!)).toBe("from extension");
	});

	it("does not report streamingBehavior to input handlers while idle", async () => {
		const inputEvents: InputEvent[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("idle", { streamingBehavior: "followUp" });

		expect(inputEvents).toHaveLength(1);
		expect(inputEvents[0]?.streamingBehavior).toBeUndefined();
	});

	it("reports streamingBehavior to input handlers while streaming", async () => {
		let releaseToolExecution: (() => void) | undefined;
		const toolRelease = new Promise<void>((resolve) => {
			releaseToolExecution = resolve;
		});
		const inputEvents: InputEvent[] = [];
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await toolRelease;
				return {
					content: [{ type: "text", text: "released" }],
					details: {},
				};
			},
		};
		const harness = await createHarness({
			tools: [waitTool],
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => {
						inputEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const sawToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("start");
		await sawToolStart;
		await harness.session.prompt("queued", { streamingBehavior: "followUp" });

		expect(inputEvents.map((event) => event.streamingBehavior)).toEqual([undefined, "followUp"]);

		releaseToolExecution?.();
		await promptPromise;
	});

	it("throws when prompted during streaming without a streamingBehavior", async () => {
		let releaseToolExecution: (() => void) | undefined;
		const toolRelease = new Promise<void>((resolve) => {
			releaseToolExecution = resolve;
		});
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters: Type.Object({}),
			execute: async () => {
				await toolRelease;
				return {
					content: [{ type: "text", text: "released" }],
					details: {},
				};
			},
		};
		const harness = await createHarness({ tools: [waitTool] });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const sawToolStart = new Promise<void>((resolve) => {
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsubscribe();
					resolve();
				}
			});
		});

		const promptPromise = harness.session.prompt("start");
		await sawToolStart;

		await expect(harness.session.prompt("second")).rejects.toThrow(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);

		releaseToolExecution?.();
		await promptPromise;
	});

	// Issue #12186: two prompts reaching an idle session in the same tick both started a run.
	describe("concurrent prompts on an idle session", () => {
		it("queues the second prompt into the run the first one started", async () => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			let agentStarts = 0;
			harness.session.subscribe((event) => {
				if (event.type === "agent_start") agentStarts++;
			});
			const verdicts: string[] = [];

			await Promise.all([
				harness.session.prompt("first", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
				harness.session.prompt("second", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
			]);

			expect(verdicts.sort()).toEqual(["queued", "started"]);
			expect(agentStarts).toBe(1);
			expect(
				harness.session.messages
					.filter((message) => message.role === "user" || message.role === "assistant")
					.map(getMessageText),
			).toEqual(["first", "one", "second", "two"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		});

		it("queues prompts released together from async input handlers", async () => {
			let releaseInput = () => {};
			const inputReleased = new Promise<void>((resolve) => {
				releaseInput = resolve;
			});
			let heldInputs = 0;
			let markBothHeld = () => {};
			const bothHeld = new Promise<void>((resolve) => {
				markBothHeld = resolve;
			});
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("input", async () => {
							if (++heldInputs === 2) markBothHeld();
							await inputReleased;
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			const verdicts: string[] = [];

			const prompts = Promise.all([
				harness.session.prompt("first", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
				harness.session.prompt("second", {
					streamingBehavior: "followUp",
					preflightResult: (verdict) => verdicts.push(verdict),
				}),
			]);
			await bothHeld;
			releaseInput();
			await prompts;

			expect(verdicts.sort()).toEqual(["queued", "started"]);
			expect(harness.getPendingResponseCount()).toBe(0);
		});

		it("rejects the second prompt without a streamingBehavior and keeps the first run", async () => {
			const harness = await createHarness();
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("one")]);

			const [first, second] = await Promise.allSettled([
				harness.session.prompt("first"),
				harness.session.prompt("second"),
			]);

			expect(first.status).toBe("fulfilled");
			expect(second.status).toBe("rejected");
			expect((second as PromiseRejectedResult).reason).toBeInstanceOf(Error);
			expect(((second as PromiseRejectedResult).reason as Error).message).toBe(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
			expect(harness.session.isIdle).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(0);
		});
	});

	it("throws when prompted during manual compaction", async () => {
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "manual compacted",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const compactPromise = harness.session.compact();
		await compactionStarted;

		try {
			await expect(harness.session.prompt("third")).rejects.toThrow(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		} finally {
			releaseCompaction();
			await compactPromise;
		}
	});

	it("throws when prompting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.state.model = undefined as unknown as Model<any>;

		await expect(harness.session.prompt("hi")).rejects.toThrow("No model selected.");
	});

	it("throws when prompting without configured auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);

		await expect(harness.session.prompt("hi")).rejects.toThrow(
			`No API key found for ${harness.getModel().provider}.`,
		);
	});

	// Issue #10267, #5581: a run started by sendMessage(..., { triggerTurn: true }) skipped
	// before_agent_start, so its second request patched away the sections handlers had added.
	describe("runs started by a custom message", () => {
		it("rejects ordinary prompt acquisition while custom preparation retains all accepted messages", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const ordinaryEntered = Promise.withResolvers<void>();
			const releaseOrdinary = Promise.withResolvers<void>();
			const tool: AgentTool = {
				name: "ordinary_tool",
				label: "ordinary",
				description: "ordinary",
				parameters: Type.Object({}),
				execute: async () => {
					ordinaryEntered.resolve();
					await releaseOrdinary.promise;
					return { content: [{ type: "text", text: "ok" }], details: {} };
				},
			};
			const harness = await createHarness({
				tools: [tool],
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async (event) => {
							if (event.messageType === "custom") {
								entered.resolve();
								await release.promise;
							}
						});
					},
				],
			});
			harnesses.push(harness);
			const requests: TranscriptContext[] = [];
			const respond = (context: TranscriptContext) => {
				requests.push(context);
				return JSON.stringify(context.messages).includes("ordinary prompt")
					? fauxAssistantMessage(fauxToolCall("ordinary_tool", {}), { stopReason: "toolUse" })
					: fauxAssistantMessage("custom done");
			};
			harness.setResponses([respond, fauxAssistantMessage("done")]);
			const primary = harness.session
				.sendCustomMessage({ customType: "first", content: "first", display: true }, { triggerTurn: true })
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			await entered.promise;
			await harness.session.sendCustomMessage(
				{ customType: "second", content: "second", display: true },
				{ triggerTurn: true },
			);
			const ordinary = harness.session.prompt("ordinary prompt").then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				const outcome = await Promise.race([ordinary, ordinaryEntered.promise.then(() => "ordinary acquired")]);
				expect(outcome).toMatchObject({ name: "AgentBusyError" });
				expect(requests).toHaveLength(0);
				expect(
					harness.events.filter((event) => event.type === "agent_start" || event.type === "agent_settled"),
				).toHaveLength(0);
				await harness.session.sendCustomMessage(
					{ customType: "late", content: "late", display: true },
					{ triggerTurn: true },
				);
				release.resolve();
				expect(await primary).toBeUndefined();
				for (const type of ["first", "second", "late"]) {
					expect(
						harness.session.messages.filter((m) => m.role === "custom" && m.customType === type),
					).toHaveLength(1);
					expect(
						harness.sessionManager
							.getEntries()
							.filter((e) => e.type === "custom_message" && e.customType === type),
					).toHaveLength(1);
				}
				expect(requests).toHaveLength(1);
				expect(
					harness.session.messages.some((m) => m.role === "user" && getMessageText(m) === "ordinary prompt"),
				).toBe(false);
			} finally {
				release.resolve();
				releaseOrdinary.resolve();
				await Promise.all([primary, ordinary]);
			}
		});

		it.each(["draft-first", "custom-first"] as const)(
			"keeps draft prompt and tools through continuation when custom hook completes (%s)",
			async (order) => {
				const customEntered = Promise.withResolvers<void>();
				const releaseCustom = Promise.withResolvers<void>();
				const draftEntered = Promise.withResolvers<void>();
				const releaseDraft = Promise.withResolvers<void>();
				const toolEntered = Promise.withResolvers<AbortSignal | undefined>();
				const releaseTool = Promise.withResolvers<void>();
				const draftTool: AgentTool = {
					name: "draft_tool",
					label: "draft",
					description: "draft",
					parameters: Type.Object({}),
					execute: async (_id, _params, signal) => {
						toolEntered.resolve(signal);
						await releaseTool.promise;
						return { content: [{ type: "text", text: "draft succeeded" }], details: {} };
					},
				};
				const harness = await createHarness({
					tools: [draftTool, { ...draftTool, name: "custom_tool" }],
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", async (event) => {
								if (event.messageType === "custom") {
									customEntered.resolve();
									await releaseCustom.promise;
									event.systemPromptOptions.sections.extension_rules = "CUSTOM_RULE";
									event.systemPromptOptions.selectedTools = ["custom_tool"];
								} else {
									draftEntered.resolve();
									await releaseDraft.promise;
									event.systemPromptOptions.sections.extension_rules = "DRAFT_RULE";
									event.systemPromptOptions.selectedTools = ["draft_tool"];
								}
							});
						},
					],
				});
				harnesses.push(harness);
				const snapshots: { prompt: string; tools: string[]; text: string }[] = [];
				const record = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
					snapshots.push({
						prompt: getCurrentSystemPrompt(context.messages),
						tools: getCurrentTools(context.messages).map((t) => t.name),
						text: JSON.stringify(context.messages),
					});
					return response;
				};
				harness.setResponses([
					record(
						fauxAssistantMessage(fauxToolCall("draft_tool", {}, { id: "held-draft" }), { stopReason: "toolUse" }),
					),
					record(fauxAssistantMessage("draft done")),
					record(fauxAssistantMessage("custom done")),
				]);
				const primary = harness.session
					.sendCustomMessage({ customType: "first", content: "first", display: true }, { triggerTurn: true })
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				await customEntered.promise;
				await harness.session.sendCustomMessage(
					{ customType: "second", content: "second", display: true },
					{ triggerTurn: true },
				);
				const immediate = harness.session.sendImmediately("new draft");
				const outcome = immediate.then(
					() => undefined,
					(error: unknown) => error,
				);
				try {
					await draftEntered.promise;
					await harness.session.sendCustomMessage(
						{ customType: "late-before-ready", content: "late-before-ready", display: true },
						{ triggerTurn: true },
					);
					if (order === "custom-first") {
						releaseCustom.resolve();
						expect(await primary).toBeUndefined();
						await harness.session.sendCustomMessage(
							{ customType: "late-after-ready", content: "late-after-ready", display: true },
							{ triggerTurn: true },
						);
					}
					releaseDraft.resolve();
					const signal = await toolEntered.promise;
					expect(await immediate.delivery).toBe("delivered");
					releaseCustom.resolve();
					expect(await primary).toBeUndefined();
					expect(harness.session.systemPrompt).toContain("DRAFT_RULE");
					expect(harness.session.getActiveToolNames()).toEqual(["draft_tool"]);
					expect(signal?.aborted).toBe(false);
					expect(harness.events.filter((e) => e.type === "agent_settled")).toHaveLength(0);
					expect(harness.session.messages.filter((m) => m.role === "custom")).toHaveLength(0);
					await harness.session.sendCustomMessage(
						{ customType: "streaming-late", content: "streaming-late", display: true },
						{ triggerTurn: true },
					);
					releaseTool.resolve();
					expect(await outcome).toBeUndefined();
					expect(snapshots).toHaveLength(3);
					for (const snapshot of snapshots.slice(0, 2)) {
						expect(snapshot.prompt).toContain("DRAFT_RULE");
						expect(snapshot.prompt).not.toContain("CUSTOM_RULE");
						expect(snapshot.tools).toEqual(["draft_tool"]);
					}
					expect(snapshots[1].text).toContain("draft succeeded");
					expect(snapshots[1].text).toContain("streaming-late");
					expect(snapshots[2].prompt).toContain("CUSTOM_RULE");
					expect(snapshots[2].tools).toEqual(["custom_tool"]);
					for (const type of [
						"first",
						"second",
						"late-before-ready",
						"streaming-late",
						...(order === "custom-first" ? ["late-after-ready"] : []),
					]) {
						expect(
							harness.session.messages.filter((m) => m.role === "custom" && m.customType === type),
						).toHaveLength(1);
						expect(
							harness.sessionManager
								.getEntries()
								.filter((e) => e.type === "custom_message" && e.customType === type),
						).toHaveLength(1);
					}
					expect(harness.events.filter((e) => e.type === "agent_start")).toHaveLength(2);
					expect(harness.events.filter((e) => e.type === "agent_settled")).toHaveLength(2);
					expect(harness.getPendingResponseCount()).toBe(0);
					expect(harness.session.messages.some((m) => m.role === "assistant" && m.stopReason === "error")).toBe(
						false,
					);
				} finally {
					releaseCustom.resolve();
					releaseDraft.resolve();
					releaseTool.resolve();
					await Promise.all([primary, outcome]);
				}
			},
		);

		it.each(["success", "failure"] as const)(
			"fences handed-off auth preflight with explicit %s readiness",
			async (result) => {
				const authEntered = Promise.withResolvers<void>();
				const releaseAuth = Promise.withResolvers<void>();
				const toolEntered = Promise.withResolvers<void>();
				const releaseTool = Promise.withResolvers<void>();
				const customHook = vi.fn();
				const harness = await createHarness({
					tools: [
						{
							name: "held",
							label: "held",
							description: "held",
							parameters: Type.Object({}),
							execute: async () => {
								toolEntered.resolve();
								await releaseTool.promise;
								return { content: [{ type: "text", text: "ok" }], details: {} };
							},
						},
					],
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", (event) => {
								if (event.messageType === "custom") customHook();
							});
						},
					],
				});
				harnesses.push(harness);
				harness.setResponses([fauxAssistantMessage("seed")]);
				await harness.session.prompt("seed");
				const failure = new Error("explicit auth failure");
				vi.spyOn(harness.session.modelRuntime, "hasConfiguredAuth").mockReturnValueOnce(false);
				const authCheck = vi.spyOn(harness.session.modelRuntime, "checkAuth").mockImplementationOnce(async () => {
					authEntered.resolve();
					await releaseAuth.promise;
					if (result === "failure") throw failure;
					return { type: "api_key" };
				});
				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("held", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage("draft done"),
					...(result === "success" ? [fauxAssistantMessage("custom done")] : []),
				]);
				const primary = harness.session
					.sendCustomMessage(
						{ customType: "auth-primary", content: "auth-primary", display: true },
						{ triggerTurn: true },
					)
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				await authEntered.promise;
				const immediate = harness.session.sendImmediately("draft after auth");
				const outcome = immediate.then(
					() => undefined,
					(error: unknown) => error,
				);
				try {
					await toolEntered.promise;
					releaseAuth.resolve();
					// Observe completion of auth itself, not the ancestor immediate promise.
					await authCheck.mock.results[0]?.value.catch(() => undefined);
					expect(customHook).not.toHaveBeenCalled();
					expect(harness.session.isStreaming).toBe(true);
					releaseTool.resolve();
					expect(await primary).toBe(result === "failure" ? failure : undefined);
					if (result === "failure")
						expect(await outcome).toMatchObject({
							name: "ImmediatePromptError",
							message: failure.message,
							delivery: "delivered",
						});
					else expect(await outcome).toBeUndefined();
					expect(customHook).toHaveBeenCalledTimes(result === "success" ? 1 : 0);
					expect(
						harness.session.messages.filter((m) => m.role === "custom" && m.customType === "auth-primary"),
					).toHaveLength(result === "success" ? 1 : 0);
					expect(harness.events.filter((e) => e.type === "agent_settled")).toHaveLength(
						result === "success" ? 3 : 2,
					);
					expect(harness.getPendingResponseCount()).toBe(0);
					expect(harness.session.isIdle).toBe(true);
				} finally {
					releaseAuth.resolve();
					releaseTool.resolve();
					await Promise.all([primary, outcome]);
				}
			},
		);

		it("hands off a ready custom batch when a loadout callback starts an immediate draft", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let armed = false;
			let session: Harness["session"] | undefined;
			let immediate: Promise<unknown> | undefined;
			const harness = await createHarness({
				initialActiveToolNames: [],
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "handoff",
							label: "handoff",
							description: "handoff",
							parameters: Type.Object({}),
							prepareLoadout: () => {
								if (armed && session) {
									armed = false;
									immediate = session.sendImmediately("draft").then(
										() => undefined,
										(error: unknown) => error,
									);
								}
							},
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
						});
						pi.on("before_agent_start", async (event) => {
							if (event.messageType === "custom") {
								entered.resolve();
								await release.promise;
								event.systemPromptOptions.sections.extension_rules = "CUSTOM_RULE";
							} else {
								event.systemPromptOptions.sections.extension_rules = "DRAFT_RULE";
							}
						});
					},
				],
			});
			harnesses.push(harness);
			session = harness.session;
			await session.bindExtensions({});
			const requests: TranscriptContext[] = [];
			harness.setResponses(
				["draft done", "custom done"].map((text) => (context: TranscriptContext) => {
					requests.push(context);
					return fauxAssistantMessage(text);
				}),
			);
			const primary = session
				.sendCustomMessage(
					{ customType: "boundary-first", content: "boundary-first", display: true },
					{ triggerTurn: true },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			try {
				await entered.promise;
				await session.sendCustomMessage(
					{ customType: "boundary-second", content: "boundary-second", display: true },
					{ triggerTurn: true },
				);
				armed = true;
				release.resolve();
				expect(await primary).toBeUndefined();
				expect(immediate).toBeDefined();
				expect(await immediate).toBeUndefined();
				expect(requests).toHaveLength(2);
				expect(getCurrentSystemPrompt(requests[0]!.messages)).toContain("DRAFT_RULE");
				expect(getCurrentSystemPrompt(requests[0]!.messages)).not.toContain("CUSTOM_RULE");
				expect(getCurrentSystemPrompt(requests[1]!.messages)).toContain("CUSTOM_RULE");
				expect(JSON.stringify(requests[0]!.messages)).not.toContain("boundary-first");
				expect(JSON.stringify(requests[0]!.messages)).not.toContain("boundary-second");
				for (const type of ["boundary-first", "boundary-second"]) {
					expect(session.messages.filter((m) => m.role === "custom" && m.customType === type)).toHaveLength(1);
					expect(
						harness.sessionManager
							.getEntries()
							.filter((e) => e.type === "custom_message" && e.customType === type),
					).toHaveLength(1);
				}
				expect(session.messages.filter((m) => m.role === "user" && getMessageText(m) === "draft")).toHaveLength(1);
			} finally {
				release.resolve();
				await primary;
				await immediate;
			}
		});

		for (const messageType of ["user", "custom"] as const) {
			it(`preserves deferred inputs when ${messageType} system sections fail validation`, async () => {
				const harness = await createHarness({
					extensionFactories: [
						(pi) => {
							pi.on("before_agent_start", (event) => {
								if (
									(event.messageType === "user" && event.prompt === "invalid") ||
									event.messageType === "custom"
								) {
									event.systemPromptOptions.sections.INVALID = "refuse";
								}
							});
						},
					],
				});
				harnesses.push(harness);
				await harness.session.steer("retained steering");
				await harness.session.sendCustomMessage(
					{ customType: "retained-next", content: "retained next", display: true },
					{ deliverAs: "nextTurn" },
				);
				const rejected =
					messageType === "user"
						? harness.session.prompt("invalid")
						: harness.session.sendCustomMessage(
								{ customType: "invalid", content: "invalid", display: true },
								{ triggerTurn: true },
							);
				await expect(rejected).rejects.toThrow("Invalid system prompt section name: INVALID");
				expect(harness.events.filter((e) => e.type === "agent_start" || e.type === "agent_settled")).toHaveLength(
					0,
				);
				expect(harness.session.agent.state.isStreaming).toBe(false);
				expect(harness.session.agent.hasQueuedSteeringMessages()).toBe(true);
				expect(harness.session.messages).toHaveLength(0);
				const requests: TranscriptContext[] = [];
				harness.setResponses([
					(context) => {
						requests.push(context);
						return fauxAssistantMessage("fresh done");
					},
				]);
				await harness.session.prompt("fresh");
				expect(requests).toHaveLength(1);
				expect(
					requests[0]!.messages.filter((m) => m.role === "user" && getMessageText(m) === "retained steering"),
				).toHaveLength(1);
				expect(
					harness.session.messages.filter((m) => m.role === "user" && getMessageText(m) === "retained steering"),
				).toHaveLength(1);
				expect(
					harness.session.messages.filter((m) => m.role === "custom" && m.customType === "retained-next"),
				).toHaveLength(1);
				expect(
					harness.sessionManager
						.getEntries()
						.filter((e) => e.type === "custom_message" && e.customType === "retained-next"),
				).toHaveLength(1);
			});
		}

		it("rechecks loadout callback reentry before consuming inputs or installing draft options", async () => {
			let armed = false;
			let session: Harness["session"] | undefined;
			const harness = await createHarness({
				initialActiveToolNames: [],
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "reentry",
							label: "reentry",
							description: "reentry",
							parameters: Type.Object({}),
							prepareLoadout: () => {
								if (armed) {
									armed = false;
									session?.clearQueue();
								}
							},
							execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
						});
						pi.on("before_agent_start", (event) => {
							if (event.messageType === "user" && event.prompt === "canceled draft") {
								event.systemPromptOptions.sections.extension_rules = "REJECTED_RULE";
								pi.sendMessage(
									{ customType: "retained-input", content: "retained-input", display: true },
									{ deliverAs: "nextTurn" },
								);
							}
						});
					},
				],
			});
			harnesses.push(harness);
			session = harness.session;
			await session.bindExtensions({});
			const before = session.systemPrompt;
			armed = true;
			const immediate = session.sendImmediately("canceled draft");
			const error = await immediate.then(
				() => undefined,
				(failure: unknown) => failure,
			);
			expect(error).toMatchObject({ name: "ImmediatePromptCancelledError" });
			expect(session.systemPrompt).toBe(before);
			expect(harness.events.filter((e) => e.type === "agent_start" || e.type === "agent_settled")).toHaveLength(0);
			harness.setResponses([fauxAssistantMessage("fresh done")]);
			await session.prompt("fresh");
			expect(session.messages.filter((m) => m.role === "custom" && m.customType === "retained-input")).toHaveLength(
				1,
			);
		});

		it("keeps the same system prompt for every request of the run", async () => {
			const events: BeforeAgentStartEvent[] = [];
			const noopTool: AgentTool = {
				name: "noop",
				label: "Noop",
				description: "Does nothing",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			};
			const harness = await createHarness({
				tools: [noopTool],
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", (event) => {
							events.push(event);
							event.systemPromptOptions.sections.extension_rules = "Answer in one word.";
						});
					},
				],
			});
			harnesses.push(harness);
			const prompts: string[] = [];
			const record = (response: ReturnType<typeof fauxAssistantMessage>) => (context: TranscriptContext) => {
				prompts.push(getCurrentSystemPrompt(context.messages));
				return response;
			};
			harness.setResponses([
				record(fauxAssistantMessage("hi")),
				record(fauxAssistantMessage([fauxToolCall("noop", {})], { stopReason: "toolUse" })),
				record(fauxAssistantMessage("done")),
			]);

			await harness.session.prompt("hello");
			await harness.session.sendCustomMessage(
				{ customType: "task-done", content: "background task finished", display: true },
				{ triggerTurn: true },
			);

			expect(prompts).toHaveLength(3);
			expect(prompts[0]).toContain("Answer in one word.");
			expect(new Set(prompts).size).toBe(1);
			expect(events.map((event) => event.messageType)).toEqual(["user", "custom"]);
			const customEvent = events[1];
			expect(customEvent.messageType === "custom" && customEvent.message.customType).toBe("task-done");
		});

		it("queues a custom message sent while before_agent_start runs into the starting run", async () => {
			let releaseHandler: () => void = () => {};
			const handlerStarted = Promise.withResolvers<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async (event) => {
							if (event.messageType !== "custom" || event.message.customType !== "first") return;
							handlerStarted.resolve();
							await new Promise<void>((resolve) => {
								releaseHandler = resolve;
							});
						});
					},
				],
			});
			harnesses.push(harness);
			const settled: boolean[] = [];
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "agent_settled") settled.push(event.aborted);
			});
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("handled both");
				},
			]);

			const first = harness.session.sendCustomMessage(
				{ customType: "first", content: "task one finished", display: true },
				{ triggerTurn: true },
			);
			await handlerStarted.promise;
			expect(harness.session.isIdle).toBe(false);
			expect(harness.session.isStreaming).toBe(false);
			expect(settled).toEqual([]);
			const second = harness.session.sendCustomMessage(
				{ customType: "second", content: "task two finished", display: true },
				{ triggerTurn: true },
			);
			releaseHandler();
			await Promise.all([first, second]);
			unsubscribe();

			expect(settled).toEqual([false]);
			expect(requests).toHaveLength(1);
			const texts = requests[0].messages.flatMap((message) =>
				message.role === "user" && typeof message.content !== "string"
					? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
					: [],
			);
			expect(texts).toEqual(["task one finished", "task two finished"]);
		});

		it("includes a custom message sent without triggerTurn while the run starts in its first request", async () => {
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", () => {
							pi.sendMessage(
								{ customType: "note", content: "context from handler", display: true },
								{ triggerTurn: false },
							);
						});
					},
				],
			});
			harnesses.push(harness);
			const requests: TranscriptContext[] = [];
			harness.setResponses([
				(context) => {
					requests.push(context);
					return fauxAssistantMessage("done");
				},
			]);

			await harness.session.prompt("hello");

			expect(requests).toHaveLength(1);
			expect(JSON.stringify(requests[0].messages)).toContain("context from handler");
		});

		it("aborts a run when abort is requested while before_agent_start runs", async () => {
			let releaseHandler: () => void = () => {};
			const handlerStarted = Promise.withResolvers<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("before_agent_start", async () => {
							handlerStarted.resolve();
							await new Promise<void>((resolve) => {
								releaseHandler = resolve;
							});
						});
					},
				],
			});
			harnesses.push(harness);
			const settled: boolean[] = [];
			const unsubscribe = harness.session.subscribe((event) => {
				if (event.type === "agent_settled") settled.push(event.aborted);
			});
			harness.setResponses([fauxAssistantMessage("should not complete")]);

			const run = harness.session.sendCustomMessage(
				{ customType: "task-done", content: "background task finished", display: true },
				{ triggerTurn: true },
			);
			await handlerStarted.promise;
			expect(harness.session.isIdle).toBe(false);
			expect(harness.session.isStreaming).toBe(false);
			expect(settled).toEqual([]);
			await harness.session.sendCustomMessage(
				{ customType: "abort-second", content: "second", display: true },
				{ triggerTurn: true },
			);
			const abortStates: boolean[] = [];
			const actualAbort = harness.session.agent.abort.bind(harness.session.agent);
			vi.spyOn(harness.session.agent, "abort").mockImplementation(() => {
				abortStates.push(harness.session.agent.state.isStreaming);
				actualAbort();
			});
			const aborted = harness.session.abort();
			expect(abortStates).toEqual([]);
			releaseHandler();
			await Promise.all([run, aborted]);
			unsubscribe();

			const last = harness.session.messages.at(-1);
			expect(last?.role).toBe("assistant");
			expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
			expect(harness.session.isIdle).toBe(true);
			expect(settled).toEqual([true]);
			expect(abortStates).toEqual([true]);
			for (const type of ["task-done", "abort-second"]) {
				expect(harness.session.messages.filter((m) => m.role === "custom" && m.customType === type)).toHaveLength(
					1,
				);
				expect(
					harness.sessionManager.getEntries().filter((e) => e.type === "custom_message" && e.customType === type),
				).toHaveLength(1);
			}
		});
	});
});
