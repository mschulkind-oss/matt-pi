import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import {
	AgentSession,
	ImmediatePromptCancelledError,
	ImmediatePromptError,
	type ImmediatePromptSend,
} from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { type CustomMessage, convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { InteractiveMode, sendNowUnsettledStatus } from "../src/modes/interactive/interactive-mode.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

/**
 * A queued image survives delivery, but the resize pass re-encodes it, so its bytes are not the
 * bytes that were queued. Compare the kind of block, not the payload.
 */
function expectImageBlock(content: unknown, image: ImageContent): void {
	expect(content).toContainEqual(expect.objectContaining({ type: "image", mimeType: image.mimeType }));
}

// The journal stores the JSON payload, not the live message object.
function matchesSavedMessage(saved: AgentMessage, live: AgentMessage): boolean {
	return isDeepStrictEqual(saved, JSON.parse(JSON.stringify(live)));
}

function bounded<T>(promise: Promise<T>, timeoutMs = 750): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

type ImmediateControllerContext = {
	immediatePromptInFlight: boolean;
	editor: {
		getText(): string;
		getExpandedText?(): string;
		getExpandedTextWithPasteRanges?(): { text: string; pasteRanges: { start: number; end: number }[] };
		setText(text: string): void;
		addToHistory(text: string): void;
	};
	session: AgentSession;
	compactionQueuedMessages: Array<{
		text: string;
		mode: "steer" | "followUp";
		pasteRanges?: { start: number; end: number }[];
	}>;
	updatePendingMessagesDisplay(): void;
	showStatus(message: string): void;
	showError(message: string): void;
};

const handleSendNow = Reflect.get(InteractiveMode.prototype, "handleSendNow") as (
	this: ImmediateControllerContext,
) => Promise<void>;

function createInteractiveController(session: AgentSession, initialText = "") {
	let editorText = initialText;
	const actions = new Map<string, () => void>();
	const editor = {
		getText: () => editorText,
		setText: (text: string) => {
			editorText = text;
		},
		addToHistory: () => {},
		onAction: (name: string, handler: () => void) => actions.set(name, handler),
	} as {
		getText(): string;
		setText(text: string): void;
		addToHistory(text: string): void;
		onAction(name: string, handler: () => void): void;
		onEscape?: () => void;
		onCtrlD?: () => void;
		onChange?: (text: string) => void;
		onPasteImage?: () => void;
	};
	const controller = Object.create(InteractiveMode.prototype) as ImmediateControllerContext & {
		defaultEditor: typeof editor;
		ui: { onDebug?: () => void };
		isBashMode: boolean;
		lastEscapeTime: number;
		settingsManager: { getDoubleEscapeAction(): "none" };
		showStatus(message: string): void;
	};
	Object.defineProperties(controller, {
		session: { value: session, configurable: true },
		editor: { value: editor, configurable: true },
		defaultEditor: { value: editor, configurable: true },
		ui: { value: {}, configurable: true },
		immediatePromptInFlight: { value: false, writable: true, configurable: true },
		compactionQueuedMessages: { value: [], writable: true, configurable: true },
		updatePendingMessagesDisplay: { value: () => {}, configurable: true },
		showError: { value: () => {}, configurable: true },
		isBashMode: { value: false, writable: true, configurable: true },
		lastEscapeTime: { value: 0, writable: true, configurable: true },
		settingsManager: { value: { getDoubleEscapeAction: () => "none" }, configurable: true },
		showStatus: { value: () => {}, configurable: true },
	});
	const setupKeyHandlers = Reflect.get(InteractiveMode.prototype, "setupKeyHandlers") as (
		this: typeof controller,
	) => void;
	setupKeyHandlers.call(controller);

	let immediatePrompt: ImmediatePromptSend | undefined;
	const sendImmediately = session.sendImmediately.bind(session);
	session.sendImmediately = (text?: string, options?: Parameters<AgentSession["sendImmediately"]>[1]) => {
		immediatePrompt = sendImmediately(text, options);
		return immediatePrompt;
	};
	const sendAllQueuedNow = session.sendAllQueuedNow.bind(session);
	session.sendAllQueuedNow = () => {
		immediatePrompt = sendAllQueuedNow();
		return immediatePrompt;
	};
	return {
		controller,
		actions,
		editor,
		getText: () => editorText,
		getImmediatePrompt: () => immediatePrompt,
	};
}

describe("AgentSession immediate prompt", () => {
	let session: AgentSession | undefined;
	let tempDir: string | undefined;

	afterEach(() => {
		session?.dispose();
		session = undefined;
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	async function createSession(resourceLoader = createTestResourceLoader()) {
		tempDir = mkdtempSync(join(tmpdir(), "pi-immediate-prompt-"));
		const model = {
			id: "test-model",
			name: "Test model",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text", "image"] as ("text" | "image")[],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 1024,
		};
		const toolStarted = deferred();
		const deliveredDraftToolStarted = deferred();
		const competingToolStarted = deferred();
		const promotedToolStarted = deferred();
		const handoffToolStarted = deferred();
		const detachedFinished = deferred();
		let releaseDetached!: () => void;
		const parentSignals = new Map<string, AbortSignal | undefined>();
		let competingToolHasStarted = false;
		const detachedWork = new Promise<void>((resolve) => {
			releaseDetached = resolve;
		}).then(() => detachedFinished.resolve());
		const tool = {
			name: "hold",
			label: "hold",
			description: "Hold until the parent request is cancelled",
			parameters: Type.Object({}),
			execute: async (toolCallId: string, _params: unknown, signal?: AbortSignal) => {
				parentSignals.set(toolCallId, signal);
				if (toolCallId === "hold-call") toolStarted.resolve();
				if (toolCallId === "delivered-draft-call") deliveredDraftToolStarted.resolve();
				if (toolCallId === "competing-hold-call") {
					competingToolHasStarted = true;
					competingToolStarted.resolve();
				}
				if (toolCallId === "promoted-hold-call") promotedToolStarted.resolve();
				if (toolCallId === "held-wake-call") handoffToolStarted.resolve();
				void detachedWork;
				await new Promise<never>((_resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("parent tool aborted"));
						return;
					}
					signal?.addEventListener("abort", () => reject(new Error("parent tool aborted")), { once: true });
				});
				return { content: [], details: {} };
			},
		};
		const seenRequests: Array<{ users: string[]; images: ImageContent[] }> = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [tool] },
			streamFn: (_model, context, options) => {
				const users = context.messages
					.filter((message) => message.role === "user")
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content
									.filter((part) => part.type === "text")
									.map((part) => part.text)
									.join("\n"),
					);
				const images = context.messages.flatMap((message) =>
					message.role === "user" && Array.isArray(message.content)
						? message.content.filter((part): part is ImageContent => part.type === "image")
						: [],
				);
				seenRequests.push({ users, images });

				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.signal?.aborted) {
						stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("cancelled") });
						return;
					}
					if (
						users.includes("delivered draft") &&
						!context.messages.some(
							(message) => message.role === "toolResult" && message.toolCallId === "delivered-draft-call",
						)
					) {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "delivered-draft-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
						return;
					}
					if (
						users.includes("promoted tool request") &&
						!context.messages.some(
							(message) => message.role === "toolResult" && message.toolCallId === "promoted-hold-call",
						)
					) {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "promoted-hold-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
						return;
					}
					const competingToolFinished = context.messages.some(
						(message) => message.role === "toolResult" && message.toolCallId === "competing-hold-call",
					);
					if (users.includes("competing prompt") && !competingToolFinished) {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "competing-hold-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
						return;
					}
					const hasToolResult = context.messages.some((message) => message.role === "toolResult");
					if (!hasToolResult && users.includes("original prompt")) {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "hold-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
						return;
					}
					stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
				});
				return stream;
			},
		});

		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		const modelRuntime = getModelRuntime(modelRegistry);
		const sessionManager = SessionManager.inMemory(tempDir);
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime,
			resourceLoader,
			baseToolsOverride: { hold: tool },
		});
		return {
			session,
			sessionManager,
			settingsManager,
			toolStarted,
			deliveredDraftToolStarted,
			competingToolStarted,
			promotedToolStarted,
			handoffToolStarted,
			hasCompetingToolStarted: () => competingToolHasStarted,
			detachedFinished,
			releaseDetached,
			seenRequests,
			modelRuntime,
			getParentSignal: (toolCallId = "hold-call") => parentSignals.get(toolCallId),
		};
	}

	type Fixture = Awaited<ReturnType<typeof createSession>>;
	type QueueMode = "steer" | "followUp";
	type QueuePair = {
		originalQueues: ReturnType<AgentSession["agent"]["takeAllQueuedMessages"]>;
		queueName: "steering" | "followUp";
		selected: NonNullable<ReturnType<AgentSession["agent"]["takeAllQueuedMessages"]>["steering"][number]>;
		sibling: NonNullable<ReturnType<AgentSession["agent"]["takeAllQueuedMessages"]>["steering"][number]>;
		image: ImageContent;
	};

	async function queuePromptPair(
		fixture: Fixture,
		mode: QueueMode,
		selectedText: string,
		siblingText: string,
	): Promise<QueuePair> {
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt(selectedText, { streamingBehavior: mode, images: [image], display: false });
		await fixture.session.prompt(siblingText, { streamingBehavior: mode, images: [image], display: false });
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const queueName = mode === "steer" ? "steering" : "followUp";
		const selected = originalQueues[queueName][0];
		const sibling = originalQueues[queueName][1];
		if (!selected || selected.role !== "user" || !sibling) throw new Error("expected queued user objects");
		return { originalQueues, queueName, selected, sibling, image };
	}

	function expectQueuePairRestored(fixture: Fixture, pair: QueuePair): void {
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored).toEqual(pair.originalQueues);
		expect(restored[pair.queueName][0]).toBe(pair.selected);
		expect(restored[pair.queueName][1]).toBe(pair.sibling);
		expect(pair.selected).toMatchObject({ display: false });
		expect(pair.sibling).toMatchObject({ display: false });
		for (const message of [pair.selected, pair.sibling]) {
			if (message.role === "user" && Array.isArray(message.content)) expectImageBlock(message.content, pair.image);
		}
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(2);
	}

	function expectSiblingRestored(fixture: Fixture, pair: QueuePair): void {
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored[pair.queueName]).toEqual([pair.sibling]);
		expect(restored[pair.queueName][0]).toBe(pair.sibling);
		for (const mode of ["steering", "followUp"] as const) {
			if (mode !== pair.queueName) expect(restored[mode]).toEqual(pair.originalQueues[mode]);
		}
		expect(pair.sibling).toMatchObject({ display: false });
		if (pair.sibling.role === "user" && Array.isArray(pair.sibling.content)) {
			expectImageBlock(pair.sibling.content, pair.image);
		}
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(1);
	}

	async function createHandoffFixture(
		action: "custom" | "prompt",
		name: string,
		shouldRun: () => boolean = () => true,
	) {
		let sessionRef: AgentSession | undefined;
		let requested = false;
		const lifecycle: string[] = [];
		const extensionsResult = await createTestExtensionsResult([
			(pi: ExtensionAPI) => {
				pi.on("agent_settled", async () => {
					lifecycle.push("settled-one");
					if (requested || !shouldRun()) return;
					requested = true;
					if (action === "custom") {
						await sessionRef!.sendCustomMessage(
							{
								customType: `${name}-wake`,
								content: "wake payload",
								display: false,
								details: { source: name },
							},
							{ triggerTurn: true },
						);
					} else {
						await sessionRef!.prompt(`${name} public wake`);
					}
					lifecycle.push("settled-one-done");
				});
				pi.on("agent_settled", () => {
					lifecycle.push("settled-two");
				});
			},
		]);
		const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
		sessionRef = fixture.session;
		fixture.session.subscribe((event) => {
			if (event.type === "agent_start") lifecycle.push("agent-start");
		});
		return { fixture, lifecycle };
	}

	function holdNextAgentEnd(fixture: Fixture) {
		const started = deferred();
		const release = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emit = extensionRunner.emit.bind(extensionRunner);
		let held = false;
		extensionRunner.emit = (async (event: Parameters<typeof extensionRunner.emit>[0]) => {
			if (event.type === "agent_end" && !held) {
				held = true;
				started.resolve();
				await release.promise;
			}
			return await emit(event);
		}) as typeof extensionRunner.emit;
		return { started: started.promise, release: () => release.resolve() };
	}

	it("interrupts a running tool, records its failure result, sends the draft first, and retains queued prompts", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.steer("older steering", [image]);
		await fixture.session.followUp("older follow-up");

		let editorText = "urgent draft";
		const controller: ImmediateControllerContext = {
			immediatePromptInFlight: false,
			editor: {
				getText: () => editorText,
				setText: (text) => {
					editorText = text;
				},
				addToHistory: () => {},
			},
			session: fixture.session,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
			showError: (message) => {
				throw new Error(message);
			},
		};
		await handleSendNow.call(controller);
		expect(editorText).toBe("");
		await firstRun;

		const transcript = fixture.session.agent.state.messages;
		const toolResult = transcript.find((message) => message.role === "toolResult");
		expect(toolResult).toMatchObject({
			role: "toolResult",
			toolCallId: "hold-call",
			toolName: "hold",
			isError: true,
		});
		expect(
			fixture.sessionManager
				.getEntries()
				.some((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toBe(true);
		const immediateRequest = fixture.seenRequests.find((request) => request.users.includes("urgent draft"));
		expect(immediateRequest).toBeDefined();
		expect(immediateRequest?.users.indexOf("urgent draft")).toBeLessThan(
			immediateRequest?.users.indexOf("older steering") ?? -1,
		);
		expectImageBlock(immediateRequest?.images, image);
		expect(fixture.seenRequests.some((request) => request.users.includes("older follow-up"))).toBe(true);
		expect(fixture.session.pendingMessageCount).toBe(0);

		let childFinished = false;
		void fixture.detachedFinished.promise.then(() => {
			childFinished = true;
		});
		await Promise.resolve();
		expect(childFinished).toBe(false);
		fixture.releaseDetached();
		await fixture.detachedFinished.promise;
		expect(childFinished).toBe(true);
	});

	it.each(["custom-first", "draft-first"] as const)(
		"hands off pending custom preparation to an immediate draft (%s hook release)",
		async (releaseOrder) => {
			const fixture = await createSession();
			const customStarted = deferred();
			const releaseCustom = deferred();
			const draftStarted = deferred();
			const releaseDraft = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const agentLifecycle: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") agentLifecycle.push(event.type);
			});
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "custom" && trigger.message.customType === "pending-primary") {
					customStarted.resolve();
					await releaseCustom.promise;
				}
				if (trigger.messageType === "user" && trigger.prompt === "new draft") {
					draftStarted.resolve();
					await releaseDraft.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const primary = fixture.session.sendCustomMessage(
				{ customType: "pending-primary", content: "primary payload", display: false },
				{ triggerTurn: true },
			);
			const primaryOutcome = primary.then(
				() => undefined,
				(error: unknown) => error,
			);
			await bounded(customStarted.promise, 2_000);
			const secondOutcome = await fixture.session
				.sendCustomMessage(
					{ customType: "pending-second", content: "second payload", display: false },
					{ triggerTurn: true },
				)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(secondOutcome).toBeUndefined();

			const immediate = fixture.session.sendImmediately("new draft");
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				await bounded(draftStarted.promise, 2_000);
				expect(fixture.session.isIdle).toBe(false);
				expect(fixture.session.isStreaming).toBe(false);
				expect(agentLifecycle).toEqual([]);
				if (releaseOrder === "custom-first") {
					releaseCustom.resolve();
					await bounded(primaryOutcome, 2_000);
					releaseDraft.resolve();
				} else {
					releaseDraft.resolve();
					await bounded(immediate.delivery, 2_000);
					releaseCustom.resolve();
				}
				await bounded(Promise.all([immediateOutcome, primaryOutcome]), 2_000);

				expect(await immediateOutcome).toBeUndefined();
				expect(await primaryOutcome).toBeUndefined();
				expect(await immediate.delivery).toBe("delivered");
				const draftRequest = fixture.seenRequests.findIndex((request) => request.users.includes("new draft"));
				expect(draftRequest).toBe(0);
				expect(fixture.seenRequests).toHaveLength(2);
				const primaryMessage = fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === "pending-primary",
				);
				const secondMessage = fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === "pending-second",
				);
				expect(primaryMessage).toHaveLength(1);
				expect(secondMessage).toHaveLength(1);
				expect(agentLifecycle.filter((event) => event === "agent_start")).toHaveLength(2);
				expect(agentLifecycle.filter((event) => event === "agent_settled")).toHaveLength(2);
				const customRunIndex = fixture.seenRequests.findIndex((_, index) => index > draftRequest);
				expect(customRunIndex).toBeGreaterThan(draftRequest);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "pending-primary"),
				).toHaveLength(1);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "custom_message" && entry.customType === "pending-second"),
				).toHaveLength(1);
			} finally {
				releaseCustom.resolve();
				releaseDraft.resolve();
				await Promise.all([immediateOutcome, primaryOutcome]);
			}
		},
	);

	it.each(["clear", "escape"] as const)(
		"does not resurrect immediate queues after %s during custom-preparation handoff",
		async (invalidation) => {
			const fixture = await createSession();
			await fixture.session.steer("queued before custom preparation");
			await fixture.session.followUp("follow-up before custom preparation");
			const customStarted = deferred();
			const releaseCustom = deferred();
			const draftStarted = deferred();
			const releaseDraft = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const agentSettlements: boolean[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_settled") agentSettlements.push(event.aborted);
			});
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "custom" && trigger.message.customType === "pending-primary") {
					customStarted.resolve();
					await releaseCustom.promise;
				}
				if (trigger.messageType === "user" && trigger.prompt === "new draft") {
					draftStarted.resolve();
					await releaseDraft.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const primary = fixture.session.sendCustomMessage(
				{ customType: "pending-primary", content: "primary payload", display: false },
				{ triggerTurn: true },
			);
			await bounded(customStarted.promise, 2_000);
			await fixture.session.sendCustomMessage(
				{ customType: "pending-second", content: "second payload", display: false },
				{ triggerTurn: true },
			);

			const ui = invalidation === "escape" ? createInteractiveController(fixture.session, "new draft") : undefined;
			const sendNow = ui ? handleSendNow.call(ui.controller) : undefined;
			const immediate = ui?.getImmediatePrompt() ?? fixture.session.sendImmediately("new draft");
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				await bounded(draftStarted.promise, 2_000);
				await fixture.session.sendCustomMessage(
					{ customType: "pending-late", content: "late payload", display: false },
					{ triggerTurn: true },
				);
				if (invalidation === "clear") {
					expect(fixture.session.clearQueue()).toEqual({
						steering: ["queued before custom preparation"],
						followUp: ["follow-up before custom preparation"],
					});
				} else {
					ui?.editor.onEscape?.();
				}
				releaseCustom.resolve();
				releaseDraft.resolve();
				await bounded(Promise.all([immediateOutcome, primary, sendNow]), 2_000);

				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				expect(await immediate.delivery).toBe("undelivered");
				expect(fixture.session.pendingMessageCount).toBe(0);
				expect(
					fixture.seenRequests.some((request) => request.users.includes("queued before custom preparation")),
				).toBe(false);
				expect(fixture.seenRequests.some((request) => request.users.includes("new draft"))).toBe(false);
				if (ui)
					expect(ui.getText()).toBe(
						"new draft\n\nqueued before custom preparation\n\nfollow-up before custom preparation",
					);
				expect(agentSettlements).toEqual(invalidation === "escape" ? [true] : [false]);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "pending-primary",
					),
				).toHaveLength(1);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "pending-second",
					),
				).toHaveLength(1);
				for (const customType of ["pending-primary", "pending-second", "pending-late"]) {
					expect(
						fixture.session.messages.filter(
							(message) => message.role === "custom" && message.customType === customType,
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "custom_message" && entry.customType === customType),
					).toHaveLength(1);
				}
				await fixture.session.prompt("fresh sentinel");
				for (const removed of [
					"queued before custom preparation",
					"follow-up before custom preparation",
					"new draft",
				]) {
					expect(fixture.seenRequests.some((request) => request.users.includes(removed))).toBe(false);
					expect(
						fixture.session.messages.some(
							(message) => message.role === "user" && JSON.stringify(message.content).includes(removed),
						),
					).toBe(false);
				}
			} finally {
				releaseCustom.resolve();
				releaseDraft.resolve();
				await Promise.all([immediateOutcome, primary, sendNow]);
			}
		},
	);

	it("runs before_agent_start for promoted messages and preserves the prepared user message exactly", async () => {
		const fixture = await createSession();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		let beforeStartCount = 0;
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			beforeStartCount++;
			const afterStart = await emitBeforeAgentStart(trigger, options);
			afterStart.systemPromptOptions.sections.plan_mode = "Immediate turn setup.";
			return {
				...afterStart,
				messages: [
					...afterStart.messages,
					{ customType: "immediate-hook", content: "injected", display: true, details: { injected: true } },
				],
			};
		};

		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("exact queued prompt", {
			streamingBehavior: "steer",
			images: [image],
			display: false,
		});
		const queuedMessage = fixture.session.agent
			.peekQueuedMessages()
			.find(
				(message) =>
					message.role === "user" &&
					typeof message.content !== "string" &&
					message.content.some((part) => part.type === "text" && part.text === "exact queued prompt"),
			);
		expect(queuedMessage).toBeDefined();

		const controller: ImmediateControllerContext = {
			immediatePromptInFlight: false,
			editor: { getText: () => "", setText: () => {}, addToHistory: () => {} },
			session: fixture.session,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
			showError: (message) => {
				throw new Error(message);
			},
		};
		await handleSendNow.call(controller);
		await firstRun;

		const sentMessage = fixture.session.agent.state.messages.find(
			(message) =>
				message.role === "user" &&
				typeof message.content !== "string" &&
				message.content.some((part) => part.type === "text" && part.text === "exact queued prompt"),
		);
		expect(sentMessage).toBe(queuedMessage);
		expect(sentMessage).toMatchObject({ display: false });
		if (sentMessage?.role === "user" && typeof sentMessage.content !== "string") {
			expectImageBlock(sentMessage.content, image);
		}
		expect(beforeStartCount).toBe(2);
		expect(fixture.session.agent.state.systemPrompt).toContain("Immediate turn setup.");
		expect(
			fixture.session.agent.state.messages.filter(
				(message) => message.role === "custom" && message.customType === "immediate-hook",
			),
		).toHaveLength(2);
	});

	it("retains the promoted prompt when model authentication validation fails", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("auth retained prompt");
		const originalHasConfiguredAuth = fixture.modelRuntime.hasConfiguredAuth.bind(fixture.modelRuntime);
		const originalCheckAuth = fixture.modelRuntime.checkAuth.bind(fixture.modelRuntime);
		fixture.modelRuntime.hasConfiguredAuth = () => false;
		fixture.modelRuntime.checkAuth = async () => undefined;

		let shownError = "";
		const controller: ImmediateControllerContext = {
			immediatePromptInFlight: false,
			editor: { getText: () => "", setText: () => {}, addToHistory: () => {} },
			session: fixture.session,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
			showError: (message) => {
				shownError = message;
			},
		};
		await handleSendNow.call(controller);
		await firstRun;

		expect(shownError).toMatch(/API key/i);
		expect(fixture.session.hasQueuedUserMessage()).toBe(true);
		fixture.modelRuntime.hasConfiguredAuth = originalHasConfiguredAuth;
		fixture.modelRuntime.checkAuth = originalCheckAuth;
		await fixture.session.sendImmediately();
		expect(fixture.seenRequests.some((request) => request.users.includes("auth retained prompt"))).toBe(true);
	});

	it("cancels manual compaction through its safe settle path before sending and keeps queued input", async () => {
		const fixture = await createSession();
		fixture.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
		const model = fixture.session.model!;
		const now = Date.now();
		fixture.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "history to compact" }],
			timestamp: now - 1000,
		});
		fixture.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "historical answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 100,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: now - 500,
		});
		fixture.session.agent.state.messages = fixture.sessionManager.buildSessionContext().messages;

		const compactionStarted = deferred();
		let waitForCompactionAbort = true;
		fixture.session.agent.streamFunction = (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			if (waitForCompactionAbort) {
				waitForCompactionAbort = false;
				compactionStarted.resolve();
				const failAsAborted = () =>
					stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("compaction cancelled") });
				if (options?.signal?.aborted) failAsAborted();
				else options?.signal?.addEventListener("abort", failAsAborted, { once: true });
			} else {
				queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") }));
			}
			return stream;
		};

		const controller = Object.assign(
			{},
			{
				immediatePromptInFlight: false,
				editor: { getText: () => "", setText: () => {}, addToHistory: () => {} },
				session: fixture.session,
				compactionQueuedMessages: [
					{ text: "urgent after compaction", mode: "steer" as const },
					{ text: "later compaction prompt", mode: "followUp" as const },
				],
				updatePendingMessagesDisplay: () => {},
				showStatus: () => {},
				showError: (message: string) => {
					throw new Error(message);
				},
				isExtensionCommand: () => false,
				flushCompactionQueue: async () => {},
			},
		) as ImmediateControllerContext & {
			isExtensionCommand(text: string): boolean;
			flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void>;
		};
		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: ImmediateControllerContext,
			options?: { willRetry?: boolean },
		) => Promise<void>;
		controller.flushCompactionQueue = (options) => flushCompactionQueue.call(controller, options);
		const laterPromptStarted = deferred();
		fixture.session.subscribe((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				typeof event.message.content !== "string" &&
				event.message.content.some((part) => part.type === "text" && part.text === "later compaction prompt")
			) {
				laterPromptStarted.resolve();
			}
		});
		fixture.session.subscribe(async (event) => {
			if (event.type === "compaction_end") {
				await controller.flushCompactionQueue({ willRetry: event.willRetry });
			}
		});

		const compaction = fixture.session.compact().catch((error: unknown) => error);
		await compactionStarted.promise;
		await handleSendNow.call(controller);
		const compactionError = await compaction;
		expect(compactionError).toBeInstanceOf(Error);
		expect((compactionError as Error).message).toMatch(/abort/i);
		await laterPromptStarted.promise;
		await fixture.session.waitForIdle();

		expect(fixture.session.isCompacting).toBe(false);
		expect(fixture.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		const userTexts = fixture.session.agent.state.messages.flatMap((message) => {
			if (message.role !== "user") return [];
			if (typeof message.content === "string") return [message.content];
			return message.content.filter((part) => part.type === "text").map((part) => part.text);
		});
		expect(userTexts.indexOf("urgent after compaction")).toBeGreaterThanOrEqual(0);
		expect(userTexts.indexOf("urgent after compaction")).toBeLessThan(userTexts.indexOf("later compaction prompt"));
		expect(controller.compactionQueuedMessages).toEqual([]);
	});

	it.each(["newer image path", "empty", "same text"] as const)(
		"Escape returns canceled compaction input to the editor without flushing it (%s)",
		async (newerEditorState) => {
			const fixture = await createSession();
			fixture.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			const model = fixture.session.model!;
			const now = Date.now();
			fixture.sessionManager.appendMessage({
				role: "user",
				content: [{ type: "text", text: "history to compact" }],
				timestamp: now - 1000,
			});
			fixture.sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "historical answer" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 100,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: now - 500,
			});
			fixture.session.agent.state.messages = fixture.sessionManager.buildSessionContext().messages;

			const compactionStarted = deferred();
			let firstCompactionRequest = true;
			fixture.session.agent.streamFunction = (_model, _context, options) => {
				const stream = createAssistantMessageEventStream();
				if (firstCompactionRequest) {
					firstCompactionRequest = false;
					compactionStarted.resolve();
					const failAsAborted = () =>
						stream.push({
							type: "error",
							reason: "aborted",
							error: fauxAssistantMessage("compaction cancelled"),
						});
					if (options?.signal?.aborted) failAsAborted();
					else options?.signal?.addEventListener("abort", failAsAborted, { once: true });
				} else {
					queueMicrotask(() =>
						stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") }),
					);
				}
				return stream;
			};
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "cancel compaction input") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const ui = createInteractiveController(fixture.session);
			if (!tempDir) throw new Error("expected the test session temp directory");
			const pendingImagePath = join(tempDir, "pending-image.png");
			writeFileSync(
				pendingImagePath,
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S7sAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const flushTasks: Promise<void>[] = [];
			const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
				this: object,
				options?: { willRetry?: boolean },
			) => Promise<void>;
			Object.defineProperty(ui.controller, "flushCompactionQueue", {
				configurable: true,
				value: (options?: { willRetry?: boolean }) => {
					const task = flushCompactionQueue.call(ui.controller, options);
					flushTasks.push(task);
					return task;
				},
			});
			const queueCompactionMessage = Reflect.get(InteractiveMode.prototype, "queueCompactionMessage") as (
				this: object,
				text: string,
				mode: "steer" | "followUp",
			) => void;
			queueCompactionMessage.call(ui.controller, "cancel compaction input", "steer");

			const compaction = fixture.session.compact().catch((error: unknown) => error);
			await compactionStarted.promise;
			const send = handleSendNow.call(ui.controller);
			await beforeStart.promise;
			ui.editor.onEscape?.();
			const newerText =
				newerEditorState === "empty"
					? ""
					: newerEditorState === "same text"
						? "cancel compaction input"
						: `new editor input ${pendingImagePath}`;
			ui.editor.setText(newerText);
			releaseBeforeStart.resolve();
			await send;
			await compaction;
			const laterFlush = flushCompactionQueue.call(ui.controller, { willRetry: false });
			flushTasks.push(laterFlush);
			await laterFlush;
			await Promise.all(flushTasks);

			expect(fixture.seenRequests.some((request) => request.users.includes("cancel compaction input"))).toBe(false);
			expect(ui.controller.compactionQueuedMessages).toEqual([]);
			expect(ui.getText()).toBe(newerText ? `cancel compaction input\n\n${newerText}` : "cancel compaction input");
			expect(flushTasks).toHaveLength(1);
		},
	);

	it("Escape after an immediate draft is recorded does not restore it beside newer editor text", async () => {
		const fixture = await createSession();
		const ui = createInteractiveController(fixture.session, "delivered draft");
		const errors: string[] = [];
		Object.defineProperty(ui.controller, "showError", {
			configurable: true,
			value: (error: string) => errors.push(error),
		});
		const send = handleSendNow.call(ui.controller);
		await fixture.deliveredDraftToolStarted.promise;

		ui.editor.onEscape?.();
		ui.editor.setText("newer editor text");
		await send;
		await fixture.session.waitForIdle();

		const deliveredDrafts = fixture.session.agent.state.messages.filter(
			(message) =>
				message.role === "user" &&
				Array.isArray(message.content) &&
				message.content.some((part) => part.type === "text" && part.text === "delivered draft"),
		);
		expect(deliveredDrafts).toHaveLength(1);
		expect(ui.getText()).toBe("newer editor text");
		expect(errors).toEqual([]);
		expect(fixture.session.agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "delivered-draft-call", isError: true }),
		);
	});

	it("uses message-end receipt, not run acquisition, when Escape races immediate delivery", async () => {
		const fixture = await createSession();
		const messageStart = deferred();
		const releaseMessageStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emit = extensionRunner.emit.bind(extensionRunner);
		extensionRunner.emit = (async (event: Parameters<typeof extensionRunner.emit>[0]) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				Array.isArray(event.message.content) &&
				event.message.content.some((part) => part.type === "text" && part.text === "message edge draft")
			) {
				messageStart.resolve();
				await releaseMessageStart.promise;
			}
			return emit(event);
		}) as typeof extensionRunner.emit;
		const ui = createInteractiveController(fixture.session, "message edge draft");
		const send = handleSendNow.call(ui.controller);
		await messageStart.promise;

		ui.editor.onEscape?.();
		ui.editor.setText("new editor text");
		releaseMessageStart.resolve();
		await send;
		await fixture.session.waitForIdle();

		expect(
			fixture.session.agent.state.messages.filter(
				(message) =>
					message.role === "user" &&
					Array.isArray(message.content) &&
					message.content.some((part) => part.type === "text" && part.text === "message edge draft"),
			),
		).toHaveLength(1);
		expect(ui.getText()).toBe("new editor text");
	});

	it("public abort during promoted preflight restores the selected message by identity and original position", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const internal = {
			role: "custom" as const,
			customType: "queued-internal",
			content: [],
			display: false,
			timestamp: Date.now(),
		};
		fixture.session.agent.steer(internal);
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("selected with metadata", {
			streamingBehavior: "steer",
			images: [image],
			display: false,
		});
		await fixture.session.followUp("remaining follow-up");
		const before = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(before);
		const selected = before.steering.find((message) => message.role === "user");
		expect(selected).toBeDefined();
		if (!selected) throw new Error("selected prompt was not queued");

		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "selected with metadata") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		await beforeStart.promise;
		const abort = fixture.session.abort();
		releaseBeforeStart.resolve();
		await Promise.all([abort, immediate.catch(() => {})]);
		await firstRun;

		const restored = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(restored.steering.filter((message) => message === selected)).toHaveLength(1);
		expect(restored.steering).toEqual([internal, selected]);
		expect(restored.followUp.map((message) => (message.role === "user" ? message.content : message))).toContainEqual([
			{ type: "text", text: "remaining follow-up" },
		]);
		expect(selected).toMatchObject({ display: false });
		if (selected.role === "user" && Array.isArray(selected.content)) expectImageBlock(selected.content, image);
		expect(fixture.seenRequests.some((request) => request.users.includes("selected with metadata"))).toBe(false);
		expect(fixture.session.agent.state.messages).not.toContain(selected);
	});
	it.each(["draft", "promotion"] as const)(
		"runs public prompts requested by settled handlers after immediate %s input",
		async (kind) => {
			let sessionRef: AgentSession | undefined;
			let requested = false;
			const lifecycle: string[] = [];
			const extensionsResult = await createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					pi.on("agent_start", () => {
						lifecycle.push("start");
					});
					pi.on("agent_settled", async () => {
						lifecycle.push("settled-handler-enter");
						if (requested) return;
						requested = true;
						await sessionRef!.prompt("settled follow-up");
						lifecycle.push("settled-handler-return");
					});
					pi.on("agent_settled", () => {
						lifecycle.push("settled-handler-two");
					});
				},
			]);
			const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
			sessionRef = fixture.session;
			if (kind === "promotion") await fixture.session.steer("promoted immediate input");
			const immediate = fixture.session.sendImmediately(kind === "draft" ? "immediate draft" : undefined);
			await bounded(immediate);

			expect(fixture.seenRequests).toHaveLength(2);
			expect(fixture.seenRequests[0]?.users).toContain(
				kind === "draft" ? "immediate draft" : "promoted immediate input",
			);
			expect(fixture.seenRequests[1]?.users).toContain("settled follow-up");
			expect(lifecycle.indexOf("settled-handler-two")).toBeLessThan(lifecycle.lastIndexOf("start"));
			expect(
				fixture.session.agent.state.messages.filter(
					(message) =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "text" && part.text === "settled follow-up"),
				),
			).toHaveLength(1);
		},
	);

	it.each(["draft", "promotion"] as const)(
		"preserves triggerTurn custom wake after settled handlers for immediate %s input",
		async (kind) => {
			let requested = false;
			const lifecycle: string[] = [];
			const extensionsResult = await createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					pi.on("agent_start", () => {
						lifecycle.push("agent_start");
					});
					pi.on("agent_settled", async () => {
						lifecycle.push("settled-handler-one");
						if (requested) return;
						requested = true;
						await pi.sendMessage(
							{
								customType: "settled-wake",
								content: "wake payload",
								display: false,
								details: { source: "settle" },
							},
							{ triggerTurn: true },
						);
					});
					pi.on("agent_settled", () => {
						lifecycle.push("settled-handler-two");
					});
				},
			]);
			const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
			if (kind === "promotion") await fixture.session.steer("promoted immediate input");
			await bounded(fixture.session.sendImmediately(kind === "draft" ? "immediate draft" : undefined));

			expect(fixture.seenRequests).toHaveLength(2);
			expect(lifecycle.indexOf("settled-handler-two")).toBeLessThan(lifecycle.lastIndexOf("agent_start"));
			const wakes = fixture.session.agent.state.messages.filter(
				(message): message is CustomMessage => message.role === "custom" && message.customType === "settled-wake",
			);
			expect(wakes).toHaveLength(1);
			expect(wakes[0]).toMatchObject({ display: false, details: { source: "settle" } });
			expect(wakes[0]?.content).toBe("wake payload");
		},
	);

	it("runs settled-handler prompts after the immediate draft wins the original interruption", async () => {
		let sessionRef: AgentSession | undefined;
		let requested = false;
		const lifecycle: string[] = [];
		const extensionsResult = await createTestExtensionsResult([
			(pi: ExtensionAPI) => {
				pi.on("agent_settled", async () => {
					lifecycle.push("settled-one");
					if (requested) return;
					requested = true;
					await sessionRef!.prompt("settled wake");
				});
				pi.on("agent_settled", () => {
					lifecycle.push("settled-two");
				});
			},
		]);
		const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
		sessionRef = fixture.session;
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await bounded(Promise.all([fixture.session.sendImmediately("immediate draft"), firstRun]));

		const immediateIndex = fixture.seenRequests.findIndex((request) => request.users.includes("immediate draft"));
		const wakeIndex = fixture.seenRequests.findIndex((request) => request.users.includes("settled wake"));
		expect(immediateIndex).toBeGreaterThan(0);
		expect(wakeIndex).toBeGreaterThan(immediateIndex);
		expect(lifecycle.filter((event) => event === "settled-two").length).toBe(3);
	});

	it.each(["steer", "followUp"] as const)(
		"preserves a custom wake requested during canceled immediate preflight (%s)",
		async (mode) => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("canceled promotion", {
				streamingBehavior: mode,
				images: [image],
				display: false,
			});
			await fixture.session.prompt("remaining queued prompt", { streamingBehavior: mode });
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const selected = originalQueues[mode === "steer" ? "steering" : "followUp"][0];
			if (!selected || selected.role !== "user") throw new Error("expected a queued user message");

			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "canceled promotion") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await beforeStart.promise;
			const callsBeforeWake = fixture.seenRequests.length;
			await fixture.session.sendCustomMessage(
				{ customType: "preflight-wake", content: "wake payload", display: false, details: { cause: "cancel" } },
				{ triggerTurn: true },
			);
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await Promise.all([abort, immediateOutcome, firstRun]);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.seenRequests.some((request) => request.users.includes("canceled promotion"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("remaining queued prompt"))).toBe(false);
			expect(fixture.seenRequests).toHaveLength(callsBeforeWake + 1);
			expect(fixture.session.agent.state.messages).not.toContain(selected);
			const restored = fixture.session.agent.takeAllQueuedMessages();
			expect(restored).toEqual(originalQueues);
			expect(restored[mode === "steer" ? "steering" : "followUp"][0]).toBe(selected);
			fixture.session.agent.restoreQueuedMessages(restored);
			expect(fixture.session.pendingMessageCount).toBe(2);
			expect(selected).toMatchObject({ display: false });
			if (Array.isArray(selected.content)) expectImageBlock(selected.content, image);
			expect(
				fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === "preflight-wake",
				),
			).toHaveLength(1);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"keeps a deferred public prompt from consuming canceled promoted input (%s)",
		async (mode) => {
			let sessionRef: AgentSession | undefined;
			let requested = false;
			const lifecycle: string[] = [];
			const extensionsResult = await createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					pi.on("agent_settled", async () => {
						lifecycle.push("settled-one");
						if (!requested) {
							requested = true;
							await sessionRef!.prompt("deferred public wake");
						}
						lifecycle.push("settled-one-done");
					});
					pi.on("agent_settled", () => {
						lifecycle.push("settled-two");
					});
				},
			]);
			const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
			sessionRef = fixture.session;
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start") lifecycle.push("agent-start");
			});
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("canceled promotion", {
				streamingBehavior: mode,
				images: [image],
				display: false,
			});
			await fixture.session.prompt("remaining queued prompt", { streamingBehavior: mode });
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const selected = originalQueues[mode === "steer" ? "steering" : "followUp"][0];
			if (!selected || selected.role !== "user") throw new Error("expected a queued user message");

			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "canceled promotion") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await beforeStart.promise;
			const settledHandlerOrder = lifecycle.indexOf("settled-two") > lifecycle.indexOf("settled-one-done");
			const callsBeforeWake = fixture.seenRequests.length;
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await Promise.all([abort, immediateOutcome, firstRun]);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(settledHandlerOrder).toBe(true);
			expect(fixture.seenRequests.some((request) => request.users.includes("canceled promotion"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("remaining queued prompt"))).toBe(false);
			expect(fixture.seenRequests).toHaveLength(callsBeforeWake + 1);
			expect(fixture.seenRequests[fixture.seenRequests.length - 1]?.users).toContain("deferred public wake");
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			expect(fixture.session.agent.state.messages).not.toContain(selected);
			expect(
				fixture.session.agent.state.messages.filter(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "deferred public wake"),
				),
			).toHaveLength(1);
			const restored = fixture.session.agent.takeAllQueuedMessages();
			expect(restored).toEqual(originalQueues);
			expect(restored[mode === "steer" ? "steering" : "followUp"][0]).toBe(selected);
			fixture.session.agent.restoreQueuedMessages(restored);
			expect(fixture.session.pendingMessageCount).toBe(2);
			expect(selected).toMatchObject({ display: false });
			if (Array.isArray(selected.content)) expectImageBlock(selected.content, image);
		},
	);

	it.each([
		{ action: "custom", mode: "steer" },
		{ action: "custom", mode: "followUp" },
		{ action: "prompt", mode: "steer" },
		{ action: "prompt", mode: "followUp" },
	] as const)(
		"keeps queued users out of a $action handoff canceled during initial cleanup ($mode)",
		async ({ action, mode }) => {
			let sessionRef: AgentSession | undefined;
			let requested = false;
			const lifecycle: string[] = [];
			const extensionsResult = await createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					pi.on("agent_settled", async () => {
						lifecycle.push("settled-one");
						if (!requested) {
							requested = true;
							if (action === "custom") {
								await sessionRef!.sendCustomMessage(
									{
										customType: "initial-cleanup-wake",
										content: "wake payload",
										display: false,
										details: { source: "initial-cleanup" },
									},
									{ triggerTurn: true },
								);
							} else {
								await sessionRef!.prompt("initial-cleanup public wake");
							}
						}
						lifecycle.push("settled-one-done");
					});
					pi.on("agent_settled", () => {
						lifecycle.push("settled-two");
					});
				},
			]);
			const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
			sessionRef = fixture.session;
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start") lifecycle.push("agent-start");
			});
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("initial-cleanup queued", {
				streamingBehavior: mode,
				images: [image],
				display: false,
			});
			await fixture.session.prompt("initial-cleanup sibling", { streamingBehavior: mode });
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const queueName = mode === "steer" ? "steering" : "followUp";
			const selected = originalQueues[queueName][0];
			const sibling = originalQueues[queueName][1];
			if (!selected || selected.role !== "user" || !sibling) throw new Error("expected queued user objects");

			const cleanupStarted = deferred();
			const releaseCleanup = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emit = extensionRunner.emit.bind(extensionRunner);
			let blocked = false;
			extensionRunner.emit = (async (event: Parameters<typeof extensionRunner.emit>[0]) => {
				if (event.type === "agent_end" && !blocked) {
					blocked = true;
					cleanupStarted.resolve();
					await releaseCleanup.promise;
				}
				return await emit(event);
			}) as typeof extensionRunner.emit;
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			let publicAbort: Promise<void> | undefined;
			try {
				await bounded(cleanupStarted.promise, 2_000);
				const callsBeforeWake = fixture.seenRequests.length;
				publicAbort = fixture.session.abort();
				releaseCleanup.resolve();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);

				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				expect(fixture.seenRequests.some((request) => request.users.includes("initial-cleanup queued"))).toBe(
					false,
				);
				expect(fixture.seenRequests.some((request) => request.users.includes("initial-cleanup sibling"))).toBe(
					false,
				);
				expect(fixture.seenRequests).toHaveLength(callsBeforeWake + 1);
				if (action === "prompt") {
					expect(fixture.seenRequests.at(-1)?.users).toContain("initial-cleanup public wake");
					expect(
						fixture.session.agent.state.messages.filter(
							(message) =>
								message.role === "user" &&
								typeof message.content !== "string" &&
								message.content.some(
									(part) => part.type === "text" && part.text === "initial-cleanup public wake",
								),
						),
					).toHaveLength(1);
				} else {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "custom" && message.customType === "initial-cleanup-wake",
						),
					).toHaveLength(1);
				}
				expect(lifecycle.indexOf("settled-one-done")).toBeLessThan(lifecycle.indexOf("settled-two"));
				expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
				expect(fixture.session.agent.state.messages).not.toContain(selected);
				const restored = fixture.session.agent.takeAllQueuedMessages();
				expect(restored).toEqual(originalQueues);
				expect(restored[queueName][0]).toBe(selected);
				expect(restored[queueName][1]).toBe(sibling);
				fixture.session.agent.restoreQueuedMessages(restored);
				expect(fixture.session.pendingMessageCount).toBe(2);
				expect(selected).toMatchObject({ display: false });
				if (Array.isArray(selected.content)) expectImageBlock(selected.content, image);
			} finally {
				releaseCleanup.resolve();
				const cleanupAbort = fixture.session.abort();
				await bounded(Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun]), 2_000);
			}
		},
	);

	it.each([
		{ action: "custom", mode: "steer" },
		{ action: "custom", mode: "followUp" },
		{ action: "prompt", mode: "steer" },
		{ action: "prompt", mode: "followUp" },
	] as const)(
		"isolates retained queues when a queue_update listener cancels before promotion ($action, $mode)",
		async ({ action, mode }) => {
			const { fixture, lifecycle } = await createHandoffFixture(action, "queue-update");
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const pair = await queuePromptPair(fixture, mode, "queue-update selected", "queue-update sibling");

			const queueUpdated = deferred();
			let abortPromise: Promise<void> | undefined;
			let aborted = false;
			fixture.session.subscribe((event) => {
				if (event.type === "queue_update" && !aborted) {
					aborted = true;
					abortPromise = fixture.session.abort();
					queueUpdated.resolve();
				}
			});
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await queueUpdated.promise;
			const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
			await Promise.all([abortPromise, immediateOutcome, firstRun]);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
			expect(fixture.seenRequests.some((request) => request.users.includes("queue-update selected"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("queue-update sibling"))).toBe(false);
			expect(fixture.session.agent.state.messages).not.toContain(pair.selected);
			if (action === "custom") {
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "queue-update-wake",
					),
				).toHaveLength(1);
			} else {
				expect(fixture.seenRequests.at(-1)?.users).toContain("queue-update public wake");
				expect(
					fixture.session.agent.state.messages.filter(
						(message) =>
							message.role === "user" &&
							Array.isArray(message.content) &&
							message.content.some((part) => part.type === "text" && part.text === "queue-update public wake"),
					),
				).toHaveLength(1);
			}
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			expectQueuePairRestored(fixture, pair);
		},
	);

	it.each([
		{ action: "custom", mode: "steer" },
		{ action: "custom", mode: "followUp" },
		{ action: "prompt", mode: "steer" },
		{ action: "prompt", mode: "followUp" },
	] as const)(
		"isolates retained queues when an immediate draft is canceled in before_agent_start ($action, $mode)",
		async ({ action, mode }) => {
			const { fixture, lifecycle } = await createHandoffFixture(action, "draft-preflight");
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const pair = await queuePromptPair(fixture, mode, "draft-preflight selected", "draft-preflight sibling");
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "canceled immediate draft") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const immediate = fixture.session.sendImmediately("canceled immediate draft");
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await beforeStart.promise;
			const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await Promise.all([abort, immediateOutcome, firstRun]);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
			expect(fixture.seenRequests.some((request) => request.users.includes("canceled immediate draft"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("draft-preflight selected"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("draft-preflight sibling"))).toBe(false);
			expect(fixture.session.agent.state.messages).not.toContain(pair.selected);
			if (action === "custom") {
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "draft-preflight-wake",
					),
				).toHaveLength(1);
			} else {
				expect(fixture.seenRequests.at(-1)?.users).toContain("draft-preflight public wake");
				expect(
					fixture.session.agent.state.messages.filter(
						(message) =>
							message.role === "user" &&
							Array.isArray(message.content) &&
							message.content.some(
								(part) => part.type === "text" && part.text === "draft-preflight public wake",
							),
					),
				).toHaveLength(1);
			}
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			expectQueuePairRestored(fixture, pair);
		},
	);

	it.each([
		{ action: "custom", mode: "steer" },
		{ action: "custom", mode: "followUp" },
		{ action: "prompt", mode: "steer" },
		{ action: "prompt", mode: "followUp" },
	] as const)(
		"isolates undelivered siblings after promoted input is delivered then canceled ($action, $mode)",
		async ({ action, mode }) => {
			let allowWake = false;
			const { fixture, lifecycle } = await createHandoffFixture(action, "delivered", () => allowWake);
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const pair = await queuePromptPair(fixture, mode, "promoted tool request", "delivered sibling");
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await fixture.promotedToolStarted.promise;
			expect(fixture.session.agent.state.messages).toContain(pair.selected);
			const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
			allowWake = true;
			const abort = fixture.session.abort();
			await Promise.all([abort, immediateOutcome, firstRun]);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
			expect(fixture.seenRequests.some((request) => request.users.includes("delivered sibling"))).toBe(false);
			expect(fixture.seenRequests.at(-1)?.users).not.toContain("delivered sibling");
			expect(fixture.session.agent.state.messages.filter((message) => message === pair.selected)).toHaveLength(1);
			expect(fixture.session.agent.state.messages).not.toContain(pair.sibling);
			expect(
				fixture.session.agent.state.messages.filter(
					(message) =>
						message.role === "toolResult" && message.toolCallId === "promoted-hold-call" && message.isError,
				),
			).toHaveLength(1);
			if (action === "custom") {
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "delivered-wake",
					),
				).toHaveLength(1);
			} else {
				expect(fixture.seenRequests.at(-1)?.users).toContain("delivered public wake");
				expect(
					fixture.session.agent.state.messages.filter(
						(message) =>
							message.role === "user" &&
							Array.isArray(message.content) &&
							message.content.some((part) => part.type === "text" && part.text === "delivered public wake"),
					),
				).toHaveLength(1);
			}
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			expectSiblingRestored(fixture, pair);
		},
	);

	it("keeps late steering priority when a selected user arrives during successful initial cleanup", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("older retained follow-up", {
			streamingBehavior: "followUp",
			images: [image],
			display: false,
		});
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const older = originalQueues.followUp[0];
		if (!older || older.role !== "user") throw new Error("expected original follow-up object");

		const cleanup = holdNextAgentEnd(fixture);
		const immediate = fixture.session.sendImmediately();
		await bounded(cleanup.started, 2_000);
		await fixture.session.prompt("successful late steering", {
			streamingBehavior: "steer",
			images: [image],
			display: false,
		});
		const lateQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(lateQueues);
		const selected = lateQueues.steering[0];
		if (!selected || selected.role !== "user") throw new Error("expected late steering object");
		cleanup.release();
		await bounded(Promise.all([immediate, firstRun]), 2_000);

		const selectedRequest = fixture.seenRequests.find((request) =>
			request.users.includes("successful late steering"),
		);
		expect(selectedRequest).toBeDefined();
		expect(selectedRequest?.users).not.toContain("older retained follow-up");
		expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
		expect(fixture.session.agent.state.messages).not.toContain(older);
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored.steering).toEqual([]);
		expect(restored.followUp).toEqual([older]);
		expect(restored.followUp[0]).toBe(older);
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(1);
		expect(fixture.session.getSteeringMessages()).toEqual([]);
		expect(fixture.session.getFollowUpMessages()).toContain("older retained follow-up");
		expect(selected).toMatchObject({ display: false });
		if (selected.role === "user" && Array.isArray(selected.content)) expectImageBlock(selected.content, image);
	});

	it("restores the same selected object once in each queue kind when it has cross-queue duplicates", async () => {
		const { fixture, lifecycle } = await createHandoffFixture("custom", "duplicate-owner");
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("same-reference selection", {
			streamingBehavior: "steer",
			images: [image],
			display: false,
		});
		const steering = fixture.session.agent.takeAllQueuedMessages();
		const selected = steering.steering[0];
		if (!selected || selected.role !== "user") throw new Error("expected selected user object");
		fixture.session.agent.restoreQueuedMessages(steering);
		fixture.session.agent.followUp(selected);
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);

		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "same-reference selection") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		await bounded(beforeStart.promise, 2_000);
		const abort = fixture.session.abort();
		releaseBeforeStart.resolve();
		await bounded(Promise.all([abort, immediateOutcome, firstRun]), 2_000);

		expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
		expect(fixture.seenRequests.some((request) => request.users.includes("same-reference selection"))).toBe(false);
		expect(fixture.session.agent.state.messages).not.toContain(selected);
		expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored.steering).toEqual([selected]);
		expect(restored.followUp).toEqual([selected]);
		expect(restored.steering[0]).toBe(selected);
		expect(restored.followUp[0]).toBe(selected);
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(selected).toMatchObject({ display: false });
		if (selected.role === "user" && Array.isArray(selected.content)) expectImageBlock(selected.content, image);
	});

	it("enrolls a late steering selection by its mode when it shares an original follow-up object", async () => {
		const { fixture, lifecycle } = await createHandoffFixture("custom", "same-ref-late");
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("same-reference late selection", {
			streamingBehavior: "followUp",
			images: [image],
			display: false,
		});
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const selected = originalQueues.followUp[0];
		if (!selected || selected.role !== "user") throw new Error("expected original follow-up object");

		const cleanup = holdNextAgentEnd(fixture);
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "same-reference late selection") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		let abort: Promise<void> | undefined;
		try {
			await bounded(cleanup.started, 2_000);
			fixture.session.agent.steer(selected);
			const lateQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(lateQueues);
			expect(lateQueues.steering).toEqual([selected]);
			cleanup.release();
			await bounded(beforeStart.promise, 2_000);
			abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(Promise.all([abort, immediateOutcome, firstRun]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.seenRequests.some((request) => request.users.includes("same-reference late selection"))).toBe(
				false,
			);
			expect(fixture.session.agent.state.messages).not.toContain(selected);
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			const restored = fixture.session.agent.takeAllQueuedMessages();
			expect(restored.steering).toEqual([selected]);
			expect(restored.followUp).toEqual([selected]);
			expect(restored.steering[0]).toBe(selected);
			expect(restored.followUp[0]).toBe(selected);
			fixture.session.agent.restoreQueuedMessages(restored);
			expect(selected).toMatchObject({ display: false });
			if (selected.role === "user" && Array.isArray(selected.content)) expectImageBlock(selected.content, image);
		} finally {
			cleanup.release();
			releaseBeforeStart.resolve();
			const cleanupAbort = fixture.session.abort();
			await bounded(Promise.allSettled([cleanupAbort, abort, immediateOutcome, firstRun]), 2_000);
		}
	});

	it.each(
		(["followUp", "steer"] as const).flatMap((recordedMode) =>
			(["custom", "prompt"] as const).flatMap((action) =>
				([2, 3] as const).flatMap((occurrences) =>
					(["clear", "dequeue"] as const).map((editorAction) => ({
						recordedMode,
						action,
						occurrences,
						editorAction,
					})),
				),
			),
		),
	)(
		"retires successful same-reference duplicate projections ($recordedMode, $action, $occurrences, $editorAction)",
		async ({ recordedMode, action, occurrences, editorAction }) => {
			const fixture = await createSession();
			fixture.session.agent.convertToLlm = convertToLlm;
			const lifecycle: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			const text = "successful same-reference user";
			await fixture.session.prompt(text, { streamingBehavior: recordedMode, images: [image], display: false });
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const selected = originalQueues[recordedMode === "steer" ? "steering" : "followUp"][0];
			if (!selected || selected.role !== "user") throw new Error("expected original queued user object");
			const starts: AgentMessage[] = [];
			const ends: AgentMessage[] = [];
			const projectionAtStart: number[] = [];
			let wake: Promise<void> | undefined;
			let callbackCalls = 0;
			fixture.session.subscribe((event) => {
				if (event.type === "message_start" && event.message === selected) {
					starts.push(event.message);
					projectionAtStart.push(fixture.session.pendingMessageCount);
				}
				if (event.type === "message_end" && event.message === selected) ends.push(event.message);
				if (
					event.type !== "queue_update" ||
					callbackCalls !== 0 ||
					!fixture.session.agent.state.messages.includes(selected) ||
					!fixture.session.agent.peekQueuedMessages().includes(selected)
				)
					return;
				callbackCalls++;
				const retainedQueues = fixture.session.agent.takeAllQueuedMessages();
				fixture.session.agent.restoreQueuedMessages(retainedQueues);
				expect(retainedQueues.steering).toEqual([]);
				expect(retainedQueues.followUp).toHaveLength(occurrences - 1);
				for (const message of retainedQueues.followUp) expect(message).toBe(selected);
				// The selected occurrence has delivered once; the same object is still queued.
				expect(ends).toEqual([selected]);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
				).toHaveLength(1);
				expect(fixture.session.isImmediatePromptPending).toBe(true);
				expect(fixture.session.isStreaming).toBe(false);
				expect(fixture.session.pendingMessageCount).toBe(recordedMode === "followUp" ? 1 : 0);
				// Only the session-created occurrence has a projection. Direct Agent arrivals add none.
				wake =
					action === "custom"
						? fixture.session.sendCustomMessage(
								{
									customType: "successful-duplicate-wake",
									content: "successful duplicate wake",
									display: false,
									details: { source: "duplicate-projection" },
								},
								{ triggerTurn: true },
							)
						: fixture.session.prompt("successful duplicate wake", { display: false });
			});
			const cleanup = holdNextAgentEnd(fixture);
			const immediate = fixture.session.sendImmediately();
			try {
				await bounded(cleanup.started, 2_000);
				// Steering priority makes selection steer in both real orientations. The opposite
				// occurrence is unprojected when it was queued directly through Agent.
				if (recordedMode === "followUp") fixture.session.agent.steer(selected);
				else fixture.session.agent.followUp(selected);
				if (occurrences === 3) fixture.session.agent.followUp(selected);
				const selectionQueues = fixture.session.agent.takeAllQueuedMessages();
				fixture.session.agent.restoreQueuedMessages(selectionQueues);
				expect(selectionQueues.steering).toEqual(recordedMode === "followUp" ? [selected] : []);
				if (recordedMode === "followUp") expect(selectionQueues.steering[0]).toBe(selected);
				expect(selectionQueues.followUp).toHaveLength(occurrences - (recordedMode === "followUp" ? 2 : 1));
				for (const message of selectionQueues.followUp) expect(message).toBe(selected);
				cleanup.release();
				await bounded(Promise.all([immediate, firstRun]), 2_000);
				expect(callbackCalls).toBe(1);
				if (!wake) throw new Error("expected successful accepted wake");
				await bounded(wake, 2_000);
				expect(starts).toHaveLength(occurrences);
				expect(ends).toHaveLength(occurrences);
				for (const message of [...starts, ...ends]) expect(message).toBe(selected);
				expect
					.soft(projectionAtStart)
					.toEqual([recordedMode === "followUp" ? 1 : 0, ...Array.from({ length: occurrences - 1 }, () => 0)]);
				expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(
					occurrences,
				);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
				).toHaveLength(occurrences);
				expect(selected).toMatchObject({ display: false });
				if (Array.isArray(selected.content)) expectImageBlock(selected.content, image);
				expect(fixture.seenRequests.at(-1)?.users.filter((user) => user === text)).toHaveLength(occurrences);
				expect(fixture.seenRequests.at(-1)?.users).toContain("successful duplicate wake");
				if (action === "custom") {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "custom" && message.customType === "successful-duplicate-wake",
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) => entry.type === "custom_message" && entry.customType === "successful-duplicate-wake",
							),
					).toHaveLength(1);
				} else {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) =>
								message.role === "user" &&
								Array.isArray(message.content) &&
								message.content.some(
									(part) => part.type === "text" && part.text === "successful duplicate wake",
								),
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									Array.isArray(entry.message.content) &&
									entry.message.content.some(
										(part) => part.type === "text" && part.text === "successful duplicate wake",
									),
							),
					).toHaveLength(1);
				}
				expect(lifecycle.filter((event) => event === "agent_start")).toHaveLength(3);
				expect(lifecycle.filter((event) => event === "agent_settled")).toHaveLength(3);
				expect(fixture.getParentSignal()?.aborted).toBe(true);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "toolResult" && message.toolCallId === "hold-call" && message.isError,
					),
				).toHaveLength(1);
				const finalQueues = fixture.session.agent.takeAllQueuedMessages();
				expect(finalQueues).toEqual({ steering: [], followUp: [] });
				fixture.session.agent.restoreQueuedMessages(finalQueues);
				expect.soft(fixture.session.pendingMessageCount).toBe(0);
				expect.soft(fixture.session.getSteeringMessages()).toEqual([]);
				expect.soft(fixture.session.getFollowUpMessages()).toEqual([]);
				const ui = createInteractiveController(fixture.session);
				const dequeue = ui.actions.get("app.message.dequeue");
				if (!dequeue) throw new Error("expected registered dequeue action");
				if (editorAction === "dequeue") {
					dequeue();
					expect.soft(ui.getText()).toBe("");
				}
				expect.soft(fixture.session.clearQueue()).toEqual({ steering: [], followUp: [] });
				if (editorAction === "clear") {
					dequeue();
					expect(ui.getText()).toBe("");
				}
				expect(fixture.session.isImmediatePromptPending).toBe(false);
				expect(fixture.session.isStreaming).toBe(false);
				expect(fixture.session.isIdle).toBe(true);
			} finally {
				cleanup.release();
				await bounded(Promise.allSettled([fixture.session.abort(), immediate, firstRun, wake]), 2_000);
			}
		},
	);

	it("retains a cross-queue duplicate of a delivered late selection until after the transition wake", async () => {
		const { fixture, lifecycle } = await createHandoffFixture("custom", "late-cross-queue-delivery");
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("promoted tool request", {
			streamingBehavior: "followUp",
			images: [image],
			display: false,
		});
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		const selected = originalQueues.followUp[0];
		if (!selected || selected.role !== "user") throw new Error("expected queued follow-up object");
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const cleanup = holdNextAgentEnd(fixture);
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		await bounded(cleanup.started, 2_000);
		fixture.session.agent.steer(selected);
		const lateQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(lateQueues);
		cleanup.release();

		await bounded(fixture.promotedToolStarted.promise, 2_000);
		expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
		const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
		const abort = fixture.session.abort();
		await bounded(Promise.all([abort, immediateOutcome, firstRun]), 2_000);

		expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
		expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
		expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
		expect(
			fixture.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
		).toHaveLength(1);
		expect(
			fixture.session.agent.state.messages.filter(
				(message) =>
					message.role === "toolResult" && message.toolCallId === "promoted-hold-call" && message.isError,
			),
		).toHaveLength(1);
		expect(
			fixture.session.agent.state.messages.filter(
				(message) => message.role === "custom" && message.customType === "late-cross-queue-delivery-wake",
			),
		).toHaveLength(1);
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored.steering).toEqual([]);
		expect(restored.followUp).toEqual([selected]);
		expect(restored.followUp[0]).toBe(selected);
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(1);
		expect(fixture.session.getSteeringMessages()).toEqual([]);
		expect(fixture.session.getFollowUpMessages()).toEqual(["promoted tool request"]);
	});

	it.each(["custom", "prompt"] as const)(
		"retains newer steering selected during initial cleanup when promotion is canceled (%s)",
		async (action) => {
			const { fixture, lifecycle } = await createHandoffFixture(action, "newer-selected");
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("original retained follow-up", {
				streamingBehavior: "followUp",
				images: [image],
				display: false,
			});
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const older = originalQueues.followUp[0];
			if (!older || older.role !== "user") throw new Error("expected original follow-up object");

			const cleanupStarted = deferred();
			const releaseCleanup = deferred();
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emit = extensionRunner.emit.bind(extensionRunner);
			let cleanupHeld = false;
			extensionRunner.emit = (async (event: Parameters<typeof extensionRunner.emit>[0]) => {
				if (event.type === "agent_end" && !cleanupHeld) {
					cleanupHeld = true;
					cleanupStarted.resolve();
					await releaseCleanup.promise;
				}
				return emit(event);
			}) as typeof extensionRunner.emit;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "newer selected steering") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			let publicAbort: Promise<void> | undefined;
			try {
				await bounded(cleanupStarted.promise, 2_000);
				await fixture.session.prompt("newer selected steering", {
					streamingBehavior: "steer",
					images: [image],
					display: false,
				});
				const newerQueues = fixture.session.agent.takeAllQueuedMessages();
				fixture.session.agent.restoreQueuedMessages(newerQueues);
				const selected = newerQueues.steering[0];
				if (!selected || selected.role !== "user") throw new Error("expected newer steering object");
				releaseCleanup.resolve();
				await bounded(beforeStart.promise, 2_000);
				const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
				publicAbort = fixture.session.abort();
				releaseBeforeStart.resolve();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);

				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
				for (const text of ["newer selected steering", "original retained follow-up"]) {
					expect(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
				}
				expect(fixture.session.agent.state.messages).not.toContain(selected);
				expect(fixture.session.agent.state.messages).not.toContain(older);
				for (const message of [selected, older]) {
					expect(
						fixture.sessionManager
							.getEntries()
							.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, message)),
					).toBe(false);
					expect(message).toMatchObject({ display: false });
					if (Array.isArray(message.content)) expectImageBlock(message.content, image);
				}
				if (action === "custom") {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "custom" && message.customType === "newer-selected-wake",
						),
					).toHaveLength(1);
				} else {
					expect(fixture.seenRequests.at(-1)?.users).toContain("newer-selected public wake");
				}
				expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
				const restored = fixture.session.agent.takeAllQueuedMessages();
				fixture.session.agent.restoreQueuedMessages(restored);
				expect(restored.followUp).toEqual([older]);
				expect(restored.followUp[0]).toBe(older);
				expect(fixture.session.pendingMessageCount).toBe(2);
				expect(fixture.session.getSteeringMessages()).toEqual(["newer selected steering"]);
				expect(fixture.session.getFollowUpMessages()).toEqual(["original retained follow-up"]);
				expect(restored.steering).toEqual([selected]);
				expect(restored.steering[0]).toBe(selected);
			} finally {
				releaseCleanup.resolve();
				releaseBeforeStart.resolve();
				const cleanupAbort = fixture.session.abort();
				await bounded(Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun]), 2_000);
			}
		},
	);

	it("keeps unrelated newer follow-up input live while isolating a newer canceled selection", async () => {
		const { fixture, lifecycle } = await createHandoffFixture("custom", "unrelated-newer");
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const image = {
			type: "image" as const,
			data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
			mimeType: "image/png",
		};
		await fixture.session.prompt("original retained follow-up", {
			streamingBehavior: "followUp",
			images: [image],
			display: false,
		});
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const older = originalQueues.followUp[0];
		if (!older || older.role !== "user") throw new Error("expected original follow-up object");

		const cleanup = holdNextAgentEnd(fixture);
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "newer selected steering") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		await bounded(cleanup.started, 2_000);
		await fixture.session.prompt("newer selected steering", {
			streamingBehavior: "steer",
			images: [image],
			display: false,
		});
		await fixture.session.prompt("unrelated newer follow-up", {
			streamingBehavior: "followUp",
			images: [image],
			display: false,
		});
		const newerQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(newerQueues);
		const selected = newerQueues.steering[0];
		const unrelated = newerQueues.followUp[0];
		if (!selected || selected.role !== "user" || !unrelated || unrelated.role !== "user") {
			throw new Error("expected late selected and unrelated user objects");
		}
		cleanup.release();
		await bounded(beforeStart.promise, 2_000);
		const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
		const abort = fixture.session.abort();
		releaseBeforeStart.resolve();
		await bounded(Promise.all([abort, immediateOutcome, firstRun]), 2_000);

		expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
		expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
		for (const text of ["newer selected steering", "original retained follow-up"]) {
			expect(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
		}
		expect(fixture.seenRequests.some((request) => request.users.includes("unrelated newer follow-up"))).toBe(true);
		expect(fixture.session.agent.state.messages.filter((message) => message === unrelated)).toHaveLength(1);
		expect(
			fixture.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, unrelated)),
		).toHaveLength(1);
		expect(fixture.session.agent.state.messages).not.toContain(selected);
		expect(fixture.session.agent.state.messages).not.toContain(older);
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored.steering).toEqual([selected]);
		expect(restored.followUp).toEqual([older]);
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(2);
		expect(fixture.session.getSteeringMessages()).toEqual(["newer selected steering"]);
		expect(fixture.session.getFollowUpMessages()).toEqual(["original retained follow-up"]);
		expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
	});

	it.each(["custom", "prompt"] as const)(
		"keeps a delivered newer selected prompt out of restoration and preserves its tool error (%s)",
		async (action) => {
			let allowWake = false;
			const { fixture, lifecycle } = await createHandoffFixture(action, "delivered-newer", () => allowWake);
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("original retained follow-up", {
				streamingBehavior: "followUp",
				images: [image],
				display: false,
			});
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const older = originalQueues.followUp[0];
			if (!older || older.role !== "user") throw new Error("expected original follow-up object");

			const cleanup = holdNextAgentEnd(fixture);
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await bounded(cleanup.started, 2_000);
			await fixture.session.prompt("promoted tool request", {
				streamingBehavior: "steer",
				images: [image],
				display: false,
			});
			const newerQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(newerQueues);
			const selected = newerQueues.steering[0];
			if (!selected || selected.role !== "user") throw new Error("expected late selected user object");
			cleanup.release();
			await bounded(fixture.promotedToolStarted.promise, 2_000);
			expect(fixture.session.agent.state.messages).toContain(selected);
			const startsBeforeWake = lifecycle.filter((event) => event === "agent-start").length;
			allowWake = true;
			const abort = fixture.session.abort();
			await bounded(Promise.all([abort, immediateOutcome, firstRun]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(lifecycle.filter((event) => event === "agent-start")).toHaveLength(startsBeforeWake + 1);
			expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
			expect(fixture.session.agent.state.messages).not.toContain(older);
			expect(
				fixture.sessionManager
					.getEntries()
					.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
			).toHaveLength(1);
			expect(
				fixture.session.agent.state.messages.filter(
					(message) =>
						message.role === "toolResult" && message.toolCallId === "promoted-hold-call" && message.isError,
				),
			).toHaveLength(1);
			expect(fixture.seenRequests.some((request) => request.users.includes("original retained follow-up"))).toBe(
				false,
			);
			if (action === "custom") {
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "delivered-newer-wake",
					),
				).toHaveLength(1);
			} else {
				expect(fixture.seenRequests.at(-1)?.users).toContain("delivered-newer public wake");
				expect(
					fixture.session.agent.state.messages.filter(
						(message) =>
							message.role === "user" &&
							Array.isArray(message.content) &&
							message.content.some(
								(part) => part.type === "text" && part.text === "delivered-newer public wake",
							),
					),
				).toHaveLength(1);
			}
			expect(lifecycle.indexOf("settled-two")).toBeLessThan(lifecycle.lastIndexOf("agent-start"));
			const restored = fixture.session.agent.takeAllQueuedMessages();
			expect(restored.steering).toEqual([]);
			expect(restored.followUp).toEqual([older]);
			expect(restored.followUp[0]).toBe(older);
			fixture.session.agent.restoreQueuedMessages(restored);
			expect(fixture.session.pendingMessageCount).toBe(1);
			expect(fixture.session.getSteeringMessages()).toEqual([]);
			expect(fixture.session.getFollowUpMessages()).toContain("original retained follow-up");
			expect(selected).toMatchObject({ display: false });
			if (selected.role === "user" && Array.isArray(selected.content)) expectImageBlock(selected.content, image);
		},
	);

	it.each(["clear", "dequeue"] as const)(
		"does not restore a staged newer selection after %s invalidates the queue epoch",
		async (invalidation) => {
			const { fixture } = await createHandoffFixture("custom", `invalidate-${invalidation}`);
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("original retained follow-up", {
				streamingBehavior: "followUp",
				images: [image],
				display: false,
			});
			const cleanup = holdNextAgentEnd(fixture);
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "newer selected steering") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const ui = createInteractiveController(fixture.session);
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await bounded(cleanup.started, 2_000);
			await fixture.session.prompt("newer selected steering", {
				streamingBehavior: "steer",
				images: [image],
				display: false,
			});
			const newerQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(newerQueues);
			const selected = newerQueues.steering[0];
			if (!selected || selected.role !== "user") throw new Error("expected late selected user object");
			cleanup.release();
			await bounded(beforeStart.promise, 2_000);
			fixture.session.agent.streamFunction = (_model, _context, options) => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.signal?.aborted) {
						stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("cancelled") });
					} else {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "held-wake-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
					}
				});
				return stream;
			};
			const initialAbort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(fixture.handoffToolStarted.promise, 2_000);
			await firstRun;

			if (invalidation === "clear") {
				expect(fixture.session.clearQueue()).toEqual({
					steering: ["newer selected steering"],
					followUp: ["original retained follow-up"],
				});
			} else {
				ui.actions.get("app.message.dequeue")?.();
				expect(ui.getText()).toBe("newer selected steering\n\noriginal retained follow-up");
			}
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
			const handoffAbort = fixture.session.abort();
			await bounded(Promise.all([initialAbort, handoffAbort, immediateOutcome]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(fixture.session.agent.state.messages).not.toContain(selected);
			expect(fixture.seenRequests.some((request) => request.users.includes("newer selected steering"))).toBe(false);
			expect(fixture.session.agent.state.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolCallId: "held-wake-call", isError: true }),
			);
		},
	);

	it("does not consume a user queued after clear invalidates the initial transition epoch", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.prompt("cleared original follow-up", { streamingBehavior: "followUp" });
		const cleanup = holdNextAgentEnd(fixture);
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		await bounded(cleanup.started, 2_000);
		expect(fixture.session.clearQueue()).toEqual({ steering: [], followUp: ["cleared original follow-up"] });
		await fixture.session.prompt("queued after clear", { streamingBehavior: "steer" });
		const afterClear = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(afterClear);
		const selected = afterClear.steering[0];
		if (!selected || selected.role !== "user") throw new Error("expected post-clear queued object");
		cleanup.release();
		await bounded(Promise.all([immediateOutcome, firstRun]), 2_000);

		expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
		expect(fixture.seenRequests.some((request) => request.users.includes("queued after clear"))).toBe(false);
		expect(fixture.session.agent.state.messages).not.toContain(selected);
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored.steering).toEqual([selected]);
		expect(restored.steering[0]).toBe(selected);
		expect(restored.followUp).toEqual([]);
		fixture.session.agent.restoreQueuedMessages(restored);
		expect(fixture.session.pendingMessageCount).toBe(1);
		expect(fixture.session.getSteeringMessages()).toContain("queued after clear");
	});

	it.each([
		{ queueMode: "steer", action: "custom" },
		{ queueMode: "steer", action: "prompt" },
		{ queueMode: "followUp", action: "custom" },
		{ queueMode: "followUp", action: "prompt" },
	] as const)(
		"isolates canceled input from a final-restoration queue_update subscriber handoff ($queueMode, $action)",
		async ({ queueMode, action }) => {
			const fixture = await createSession();
			const lifecycle: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const pair = await queuePromptPair(
				fixture,
				queueMode,
				"final-restoration selected",
				"final-restoration sibling",
			);
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "final-restoration selected") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			let publicAbort: Promise<void> | undefined;
			let wakeOutcome: Promise<unknown> | undefined;
			let subscriberCalls = 0;
			let callbackWasPending = false;
			let callbackWasStreaming = true;
			let callbackQueue: ReturnType<AgentSession["agent"]["peekQueuedMessages"]> = [];
			try {
				await bounded(beforeStart.promise, 2_000);
				const requestsBeforeWake = fixture.seenRequests.length;
				const startsBeforeWake = lifecycle.filter((event) => event === "agent_start").length;
				// Install after promotion starts: staging emits with an empty live queue,
				// while final restoration emits with the retained user objects live again.
				fixture.session.subscribe((event) => {
					if (
						event.type !== "queue_update" ||
						subscriberCalls !== 0 ||
						!fixture.session.agent.hasQueuedUserMessage()
					) {
						return;
					}
					subscriberCalls++;
					callbackWasPending = fixture.session.isImmediatePromptPending;
					callbackWasStreaming = fixture.session.isStreaming;
					callbackQueue = fixture.session.agent.peekQueuedMessages();
					lifecycle.push("restoration-subscriber");
					const wake =
						action === "custom"
							? fixture.session.sendCustomMessage(
									{
										customType: "final-restoration-wake",
										content: "wake payload",
										display: false,
										details: { source: "final-restoration" },
									},
									{ triggerTurn: true },
								)
							: fixture.session.prompt("final-restoration public wake");
					// Never await an ancestor transition from its synchronous callback.
					wakeOutcome = wake.then(
						() => undefined,
						(error: unknown) => error,
					);
				});
				publicAbort = fixture.session.abort();
				releaseBeforeStart.resolve();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);
				expect(subscriberCalls).toBe(1);
				expect(callbackWasPending).toBe(true);
				expect(callbackWasStreaming).toBe(false);
				expect(callbackQueue).toEqual([pair.selected]);
				expect(callbackQueue[0]).toBe(pair.selected);
				expect(wakeOutcome).toBeDefined();
				if (!wakeOutcome) throw new Error("final restoration did not request a handoff");
				expect(await bounded(wakeOutcome, 2_000)).toBeUndefined();
				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				for (const text of ["final-restoration selected", "final-restoration sibling"]) {
					expect.soft(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
				}
				for (const message of [pair.selected, pair.sibling]) {
					expect.soft(fixture.session.agent.state.messages).not.toContain(message);
					expect
						.soft(
							fixture.sessionManager
								.getEntries()
								.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, message)),
						)
						.toBe(false);
				}
				if (action === "custom") {
					const wakes = fixture.session.agent.state.messages.filter(
						(message) => message.role === "custom" && message.customType === "final-restoration-wake",
					);
					expect.soft(wakes).toHaveLength(1);
					expect
						.soft(
							fixture.sessionManager
								.getEntries()
								.filter(
									(entry) => entry.type === "custom_message" && entry.customType === "final-restoration-wake",
								),
						)
						.toHaveLength(1);
				} else {
					expect(fixture.seenRequests.at(-1)?.users).toContain("final-restoration public wake");
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									Array.isArray(entry.message.content) &&
									entry.message.content.some(
										(part) => part.type === "text" && part.text === "final-restoration public wake",
									),
							),
					).toHaveLength(1);
				}
				expect.soft(fixture.seenRequests).toHaveLength(requestsBeforeWake + 1);
				expect.soft(lifecycle.filter((event) => event === "agent_start")).toHaveLength(startsBeforeWake + 1);
				expect.soft(lifecycle.filter((event) => event === "agent_settled")).toHaveLength(startsBeforeWake + 1);
				expect(fixture.session.agent.state.messages).toContainEqual(
					expect.objectContaining({ role: "toolResult", toolCallId: "hold-call", isError: true }),
				);
				expectQueuePairRestored(fixture, pair);
				expect(fixture.session.getSteeringMessages()).toEqual(
					queueMode === "steer" ? ["final-restoration selected", "final-restoration sibling"] : [],
				);
				expect(fixture.session.getFollowUpMessages()).toEqual(
					queueMode === "followUp" ? ["final-restoration selected", "final-restoration sibling"] : [],
				);
			} finally {
				releaseBeforeStart.resolve();
				const cleanupAbort = fixture.session.abort();
				await bounded(
					Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun, wakeOutcome]),
					2_000,
				);
			}
		},
	);

	it.each(
		(
			[
				{ queueMode: "steer", action: "custom" },
				{ queueMode: "steer", action: "prompt" },
				{ queueMode: "followUp", action: "custom" },
				{ queueMode: "followUp", action: "prompt" },
			] as const
		).flatMap((scenario) =>
			(["abort", "subscriber-throw", "cleanup-reject"] as const).map((failureMode) => ({
				...scenario,
				failureMode,
			})),
		),
	)(
		"isolates initial-cleanup restoration subscriber handoffs ($queueMode, $action, $failureMode)",
		async ({ queueMode, action, failureMode }) => {
			const fixture = await createSession();
			const lifecycle: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const pair = await queuePromptPair(
				fixture,
				queueMode,
				"initial-notification selected",
				"initial-notification sibling",
			);
			const notificationError = new Error("initial restoration subscriber failed");
			if (failureMode === "cleanup-reject") {
				const waitForIdle = fixture.session.waitForIdle.bind(fixture.session);
				let rejected = false;
				fixture.session.waitForIdle = async () => {
					await waitForIdle();
					if (!rejected) {
						rejected = true;
						throw notificationError;
					}
				};
			}
			let publicAbort: Promise<void> | undefined;
			let wakeOutcome: Promise<unknown> | undefined;
			let subscriberCalls = 0;
			let requestsAtCallback = 0;
			let startsAtCallback = 0;
			let settledAtCallback = 0;
			fixture.session.subscribe((event) => {
				if (
					event.type !== "queue_update" ||
					subscriberCalls !== 0 ||
					(failureMode !== "cleanup-reject" && !fixture.session.agent.peekQueuedMessages().includes(pair.selected))
				)
					return;
				subscriberCalls++;
				if (failureMode === "cleanup-reject") expect(fixture.session.agent.hasQueuedUserMessage()).toBe(false);
				expect(fixture.session.isImmediatePromptPending).toBe(true);
				expect(fixture.session.isStreaming).toBe(false);
				requestsAtCallback = fixture.seenRequests.length;
				startsAtCallback = lifecycle.filter((entry) => entry === "agent_start").length;
				settledAtCallback = lifecycle.filter((entry) => entry === "agent_settled").length;
				if (failureMode === "abort") publicAbort = fixture.session.abort();
				const wake =
					action === "custom"
						? fixture.session.sendCustomMessage(
								{ customType: "initial-notification-wake", content: "wake payload", display: false },
								{ triggerTurn: true },
							)
						: fixture.session.prompt("initial-notification public wake");
				// Capture callback intent; awaiting the ancestor here would be a cycle.
				wakeOutcome = wake.then(
					() => undefined,
					(error: unknown) => error,
				);
				if (failureMode === "subscriber-throw") throw notificationError;
			});
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				await bounded(Promise.all([immediateOutcome, firstRun]), 2_000);
				expect(subscriberCalls).toBe(1);
				if (!wakeOutcome) throw new Error("initial restoration did not request a handoff");
				expect(await bounded(wakeOutcome, 2_000)).toBeUndefined();
				if (failureMode === "abort") {
					await bounded(publicAbort!, 2_000);
					expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
					expect(await immediateOutcome).toMatchObject({ delivery: "undelivered" });
				} else {
					expect(await immediateOutcome).toBe(notificationError);
				}
				for (const [message, text] of [
					[pair.selected, "initial-notification selected"],
					[pair.sibling, "initial-notification sibling"],
				] as const) {
					expect.soft(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
					expect.soft(fixture.session.agent.state.messages).not.toContain(message);
					expect
						.soft(
							fixture.sessionManager
								.getEntries()
								.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, message)),
						)
						.toBe(false);
				}
				if (action === "custom") {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "custom" && message.customType === "initial-notification-wake",
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) => entry.type === "custom_message" && entry.customType === "initial-notification-wake",
							),
					).toHaveLength(1);
				} else {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) =>
								message.role === "user" &&
								Array.isArray(message.content) &&
								message.content.some(
									(part) => part.type === "text" && part.text === "initial-notification public wake",
								),
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									Array.isArray(entry.message.content) &&
									entry.message.content.some(
										(part) => part.type === "text" && part.text === "initial-notification public wake",
									),
							),
					).toHaveLength(1);
				}
				expect.soft(fixture.seenRequests).toHaveLength(requestsAtCallback + 1);
				expect(lifecycle.filter((entry) => entry === "agent_start")).toHaveLength(startsAtCallback + 1);
				expect(lifecycle.filter((entry) => entry === "agent_settled")).toHaveLength(settledAtCallback + 1);
				expect(fixture.getParentSignal()?.aborted).toBe(true);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "toolResult" && message.toolCallId === "hold-call" && message.isError,
					),
				).toHaveLength(1);
				expectQueuePairRestored(fixture, pair);
				expect(fixture.session.getSteeringMessages()).toEqual(
					queueMode === "steer" ? ["initial-notification selected", "initial-notification sibling"] : [],
				);
				expect(fixture.session.getFollowUpMessages()).toEqual(
					queueMode === "followUp" ? ["initial-notification selected", "initial-notification sibling"] : [],
				);
			} finally {
				await bounded(
					Promise.allSettled([fixture.session.abort(), publicAbort, immediateOutcome, firstRun, wakeOutcome]),
					2_000,
				);
			}
		},
	);

	it.each([
		{ queueMode: "steer", action: "custom" },
		{ queueMode: "steer", action: "prompt" },
		{ queueMode: "followUp", action: "custom" },
		{ queueMode: "followUp", action: "prompt" },
	] as const)(
		"isolates canceled siblings from a delivered-promotion restoration subscriber ($queueMode, $action)",
		async ({ queueMode, action }) => {
			const fixture = await createSession();
			const lifecycle: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const pair = await queuePromptPair(
				fixture,
				queueMode,
				"promoted tool request",
				"delivered-restoration sibling",
			);
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			let publicAbort: Promise<void> | undefined;
			let wakeOutcome: Promise<unknown> | undefined;
			let subscriberCalls = 0;
			let requestsAtCallback = 0;
			let startsAtCallback = 0;
			let settledAtCallback = 0;
			let callbackWasPending = false;
			let callbackWasStreaming = true;
			try {
				await bounded(fixture.promotedToolStarted.promise, 2_000);
				expect(fixture.session.agent.state.messages.filter((message) => message === pair.selected)).toHaveLength(1);
				// This first sibling restoration notification comes from the promoted run's
				// finally, before central cancellation staging and final restoration.
				fixture.session.subscribe((event) => {
					if (
						event.type !== "queue_update" ||
						subscriberCalls !== 0 ||
						!fixture.session.agent.peekQueuedMessages().includes(pair.sibling)
					) {
						return;
					}
					subscriberCalls++;
					requestsAtCallback = fixture.seenRequests.length;
					startsAtCallback = lifecycle.filter((entry) => entry === "agent_start").length;
					settledAtCallback = lifecycle.filter((entry) => entry === "agent_settled").length;
					callbackWasPending = fixture.session.isImmediatePromptPending;
					callbackWasStreaming = fixture.session.isStreaming;
					const wake =
						action === "custom"
							? fixture.session.sendCustomMessage(
									{
										customType: "delivered-restoration-wake",
										content: "wake payload",
										display: false,
										details: { source: "delivered-restoration" },
									},
									{ triggerTurn: true },
								)
							: fixture.session.prompt("delivered-restoration public wake");
					// Capture, but never await the ancestor operation from its callback.
					wakeOutcome = wake.then(
						() => undefined,
						(error: unknown) => error,
					);
				});
				publicAbort = fixture.session.abort();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);
				expect(subscriberCalls).toBe(1);
				expect(callbackWasPending).toBe(true);
				expect(callbackWasStreaming).toBe(false);
				if (!wakeOutcome) throw new Error("delivered promotion did not request a restoration handoff");
				expect(await bounded(wakeOutcome, 2_000)).toBeUndefined();
				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				expect(await immediateOutcome).toMatchObject({ delivery: "delivered" });
				expect(fixture.session.agent.state.messages.filter((message) => message === pair.selected)).toHaveLength(1);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, pair.selected)),
				).toHaveLength(1);
				expect(pair.selected).toMatchObject({ display: false });
				if (pair.selected.role === "user" && Array.isArray(pair.selected.content)) {
					expectImageBlock(pair.selected.content, pair.image);
				}
				for (const toolCallId of ["hold-call", "promoted-hold-call"]) {
					expect(fixture.getParentSignal(toolCallId)?.aborted).toBe(true);
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "toolResult" && message.toolCallId === toolCallId && message.isError,
						),
					).toHaveLength(1);
				}
				if (action === "custom") {
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "custom" && message.customType === "delivered-restoration-wake",
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) => entry.type === "custom_message" && entry.customType === "delivered-restoration-wake",
							),
					).toHaveLength(1);
				} else {
					expect(fixture.seenRequests.at(-1)?.users).toContain("delivered-restoration public wake");
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									Array.isArray(entry.message.content) &&
									entry.message.content.some(
										(part) => part.type === "text" && part.text === "delivered-restoration public wake",
									),
							),
					).toHaveLength(1);
				}
				expect
					.soft(fixture.seenRequests.some((request) => request.users.includes("delivered-restoration sibling")))
					.toBe(false);
				expect.soft(fixture.session.agent.state.messages).not.toContain(pair.sibling);
				expect
					.soft(
						fixture.sessionManager
							.getEntries()
							.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, pair.sibling)),
					)
					.toBe(false);
				expect.soft(fixture.seenRequests).toHaveLength(requestsAtCallback + 1);
				expect(lifecycle.filter((entry) => entry === "agent_start")).toHaveLength(startsAtCallback + 1);
				expect(lifecycle.filter((entry) => entry === "agent_settled")).toHaveLength(settledAtCallback + 1);
				expectSiblingRestored(fixture, pair);
				expect(fixture.session.getSteeringMessages()).toEqual(
					queueMode === "steer" ? ["delivered-restoration sibling"] : [],
				);
				expect(fixture.session.getFollowUpMessages()).toEqual(
					queueMode === "followUp" ? ["delivered-restoration sibling"] : [],
				);
			} finally {
				const cleanupAbort = fixture.session.abort();
				await bounded(
					Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun, wakeOutcome]),
					2_000,
				);
			}
		},
	);

	it.each(
		(["steer", "followUp"] as const).flatMap(
			(primaryMode) =>
				[
					{ primaryMode, first: "custom", second: "custom", cancelAfterFirst: true, cancelAt: "tool" },
					{ primaryMode, first: "custom", second: "prompt", cancelAfterFirst: true, cancelAt: "tool" },
					{ primaryMode, first: "prompt", second: "custom", cancelAfterFirst: true, cancelAt: "tool" },
					{ primaryMode, first: "prompt", second: "prompt", cancelAfterFirst: true, cancelAt: "tool" },
					{ primaryMode, first: "prompt", second: "custom", cancelAfterFirst: true, cancelAt: "preflight" },
					{ primaryMode, first: "prompt", second: "prompt", cancelAfterFirst: true, cancelAt: "preflight" },
					{ primaryMode, first: "custom", second: "prompt", cancelAfterFirst: true, cancelAt: "clear" },
					{ primaryMode, first: "custom", second: "prompt", cancelAfterFirst: true, cancelAt: "dequeue" },
					{ primaryMode, first: "custom", second: "prompt", cancelAfterFirst: false, cancelAt: "none" },
				] as const,
		),
	)(
		"rechecks cancellation between successful-primary handoffs ($primaryMode, $first, $second, $cancelAt)",
		async ({ primaryMode, first, second, cancelAfterFirst, cancelAt }) => {
			const holdsTool = cancelAt !== "none" && cancelAt !== "preflight";
			const retainsSibling = cancelAfterFirst && cancelAt !== "clear" && cancelAt !== "dequeue";
			const fixture = await createSession();
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (
					cancelAt === "preflight" &&
					trigger.messageType === "user" &&
					trigger.prompt === "first intentional handoff"
				) {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const lifecycle: string[] = [];
			const deliveryOrder: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
				if (event.type === "message_end") {
					for (const name of ["first", "second"] as const) {
						const message = event.message;
						if (
							(message.role === "custom" && message.customType === `handoff-cancel-${name}`) ||
							(message.role === "user" &&
								Array.isArray(message.content) &&
								message.content.some(
									(part) => part.type === "text" && part.text === `${name} intentional handoff`,
								))
						)
							deliveryOrder.push(name);
					}
				}
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("successful primary selected", {
				streamingBehavior: primaryMode,
				images: [image],
				display: false,
			});
			// Follow-up can remain undelivered while the first handoff holds a tool.
			// Steering would normally deliver before that tool, so is not a negative oracle here.
			await fixture.session.prompt("successful-primary retained sibling", {
				streamingBehavior: "followUp",
				images: [image],
				display: false,
			});
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const selected = originalQueues[primaryMode === "steer" ? "steering" : "followUp"][0];
			const sibling = originalQueues.followUp.at(-1);
			if (!selected || !sibling || selected === sibling) throw new Error("expected distinct original users");
			let callbackCalls = 0;
			let firstWake: Promise<void> | undefined;
			let secondWake: Promise<void> | undefined;
			let publicAbort: Promise<void> | undefined;
			let firstHandoffRequest = true;
			let requestsAtCallback = 0;
			let startsAtCallback = 0;
			let settledAtCallback = 0;
			fixture.session.subscribe((event) => {
				if (
					event.type !== "queue_update" ||
					callbackCalls !== 0 ||
					!fixture.session.agent.state.messages.includes(selected) ||
					!fixture.session.agent.peekQueuedMessages().includes(sibling)
				)
					return;
				callbackCalls++;
				expect(fixture.session.isImmediatePromptPending).toBe(true);
				expect(fixture.session.isStreaming).toBe(false);
				requestsAtCallback = fixture.seenRequests.length;
				startsAtCallback = lifecycle.filter((entry) => entry === "agent_start").length;
				settledAtCallback = lifecycle.filter((entry) => entry === "agent_settled").length;
				fixture.session.agent.streamFunction = (_model, context, options) => {
					fixture.seenRequests.push({
						users: context.messages
							.filter((message) => message.role === "user")
							.map((message) =>
								typeof message.content === "string"
									? message.content
									: message.content
											.filter((part) => part.type === "text")
											.map((part) => part.text)
											.join("\n"),
							),
						images: context.messages.flatMap((message) =>
							message.role === "user" && Array.isArray(message.content)
								? message.content.filter((part): part is ImageContent => part.type === "image")
								: [],
						),
					});
					const hold = firstHandoffRequest && holdsTool;
					firstHandoffRequest = false;
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						if (options?.signal?.aborted) {
							stream.push({
								type: "error",
								reason: "aborted",
								error: { ...fauxAssistantMessage("cancelled"), stopReason: "aborted" },
							});
						} else if (hold) {
							stream.push({
								type: "done",
								reason: "toolUse",
								message: {
									...fauxAssistantMessage("working"),
									stopReason: "toolUse",
									content: [{ type: "toolCall", id: "held-wake-call", name: "hold", arguments: {} }],
								},
							});
						} else {
							stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
						}
					});
					return stream;
				};
				// Both intentional actions are accepted without awaiting this ancestor callback.
				firstWake =
					first === "custom"
						? fixture.session.sendCustomMessage(
								{
									customType: "handoff-cancel-first",
									content: "first intentional handoff",
									display: false,
								},
								{ triggerTurn: true },
							)
						: fixture.session.prompt("first intentional handoff", { display: false });
				secondWake =
					second === "custom"
						? fixture.session.sendCustomMessage(
								{
									customType: "handoff-cancel-second",
									content: "second intentional handoff",
									display: false,
								},
								{ triggerTurn: true },
							)
						: fixture.session.prompt("second intentional handoff", { display: false });
			});
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				if (cancelAfterFirst) {
					await bounded(holdsTool ? fixture.handoffToolStarted.promise : beforeStart.promise, 2_000);
					expect(callbackCalls).toBe(1);
					expect(fixture.session.agent.state.messages).toContain(selected);
					expect(fixture.session.agent.state.messages).not.toContain(sibling);
					expect(fixture.session.agent.hasQueuedUserMessage()).toBe(true);
					expect(
						fixture.seenRequests.some((request) => request.users.includes("successful-primary retained sibling")),
					).toBe(false);
					expect(deliveryOrder).toEqual(holdsTool ? ["first"] : []);
					if (holdsTool) {
						expect(fixture.session.isStreaming).toBe(true);
						expect(fixture.session.isIdle).toBe(false);
						expect(fixture.getParentSignal("held-wake-call")?.aborted).toBe(false);
					}
					// Primary success permits queue progression only until this fresh public cancel.
					// The second accepted intention survives; undelivered original input must not ride it.
					if (cancelAt === "clear") {
						expect(fixture.session.clearQueue()).toEqual({
							steering: [],
							followUp: ["successful-primary retained sibling"],
						});
					} else if (cancelAt === "dequeue") {
						const ui = createInteractiveController(fixture.session);
						ui.actions.get("app.message.dequeue")?.();
						expect(ui.getText()).toBe("successful-primary retained sibling");
						expect(fixture.session.pendingMessageCount).toBe(0);
					}
					publicAbort = fixture.session.abort();
					releaseBeforeStart.resolve();
				}
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun, firstWake, secondWake]), 2_000);
				expect(callbackCalls).toBe(1);
				expect(deliveryOrder).toEqual(["first", "second"]);
				if (cancelAfterFirst) {
					expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
					expect(await immediateOutcome).toMatchObject({ delivery: "delivered" });
					expect
						.soft(
							fixture.seenRequests.some((request) =>
								request.users.includes("successful-primary retained sibling"),
							),
						)
						.toBe(false);
					expect.soft(fixture.session.agent.state.messages).not.toContain(sibling);
					expect
						.soft(
							fixture.sessionManager
								.getEntries()
								.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, sibling)),
						)
						.toBe(false);
				} else {
					// No cancellation: normal successful follow-up consumption is required, not a leak.
					expect(await immediateOutcome).toBeUndefined();
					expect(
						fixture.seenRequests.some((request) => request.users.includes("successful-primary retained sibling")),
					).toBe(true);
					expect(fixture.session.agent.state.messages.filter((message) => message === sibling)).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, sibling)),
					).toHaveLength(1);
				}
				for (const [name, action] of [
					["first", first],
					["second", second],
				] as const) {
					const messages = fixture.session.agent.state.messages.filter((message) =>
						action === "custom"
							? message.role === "custom" && message.customType === `handoff-cancel-${name}`
							: message.role === "user" &&
								Array.isArray(message.content) &&
								message.content.some(
									(part) => part.type === "text" && part.text === `${name} intentional handoff`,
								),
					);
					expect(messages).toHaveLength(1);
					expect(messages[0]).toMatchObject({ display: false });
					expect(
						fixture.sessionManager
							.getEntries()
							.filter((entry) =>
								action === "custom"
									? entry.type === "custom_message" && entry.customType === `handoff-cancel-${name}`
									: entry.type === "message" && matchesSavedMessage(entry.message, messages[0]),
							),
					).toHaveLength(1);
				}
				expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
				).toHaveLength(1);
				for (const message of [selected, sibling]) {
					expect(message).toMatchObject({ display: false });
					if (message.role === "user" && Array.isArray(message.content)) expectImageBlock(message.content, image);
				}
				for (const toolCallId of holdsTool ? ["hold-call", "held-wake-call"] : ["hold-call"]) {
					expect(fixture.getParentSignal(toolCallId)?.aborted).toBe(true);
					expect(
						fixture.session.agent.state.messages.filter(
							(message) =>
								message.role === "assistant" &&
								message.content.some((part) => part.type === "toolCall" && part.id === toolCallId),
						),
					).toHaveLength(1);
					expect(
						fixture.session.agent.state.messages.filter(
							(message) => message.role === "toolResult" && message.toolCallId === toolCallId && message.isError,
						),
					).toHaveLength(1);
					expect(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "toolResult" &&
									entry.message.toolCallId === toolCallId &&
									entry.message.isError,
							),
					).toHaveLength(1);
				}
				expect(lifecycle.filter((entry) => entry === "agent_start")).toHaveLength(startsAtCallback + 2);
				expect(lifecycle.filter((entry) => entry === "agent_settled")).toHaveLength(settledAtCallback + 2);
				// A turn the cancel cuts short issues no follow-up request on its aborted
				// signal, so a cancel after the run starts costs the same two requests as a
				// preflight one. Only the run that is never cancelled reaches the third.
				expect.soft(fixture.seenRequests).toHaveLength(requestsAtCallback + (cancelAt === "none" ? 3 : 2));
				const queues = fixture.session.agent.takeAllQueuedMessages();
				expect.soft(queues).toEqual({ steering: [], followUp: retainsSibling ? [sibling] : [] });
				if (retainsSibling) expect.soft(queues.followUp[0]).toBe(sibling);
				fixture.session.agent.restoreQueuedMessages(queues);
				expect.soft(fixture.session.pendingMessageCount).toBe(retainsSibling ? 1 : 0);
				expect.soft(fixture.session.getSteeringMessages()).toEqual([]);
				expect
					.soft(fixture.session.getFollowUpMessages())
					.toEqual(retainsSibling ? ["successful-primary retained sibling"] : []);
				expect(fixture.session.isImmediatePromptPending).toBe(false);
				expect(fixture.session.isStreaming).toBe(false);
				expect(fixture.session.isIdle).toBe(true);
			} finally {
				releaseBeforeStart.resolve();
				await bounded(
					Promise.allSettled([
						fixture.session.abort(),
						publicAbort,
						immediateOutcome,
						firstRun,
						firstWake,
						secondWake,
					]),
					2_000,
				);
			}
		},
	);

	it.each(
		(["steer", "followUp"] as const).flatMap((primaryMode) =>
			(["notification", "nested-notification", "unsafe-quarantine", "preflight", "model-acquisition"] as const).map(
				(fault) => ({
					primaryMode,
					fault,
				}),
			),
		),
	)(
		"preserves authorized acquisition intentions across notification faults ($primaryMode, $fault)",
		async ({ primaryMode, fault }) => {
			const fixture = await createSession();
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const notificationFault = fault === "notification" || fault === "nested-notification";
			// Match production custom-message serialization; Agent's default converter omits custom messages.
			fixture.session.agent.convertToLlm = convertToLlm;
			const faultError = new Error(`acquisition ${fault} failed once`);
			let faultCount = 0;
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "first intentional acquisition") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
					if (fault === "preflight") {
						faultCount++;
						throw faultError;
					}
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const lifecycle: string[] = [];
			const deliveryOrder: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
				if (event.type === "message_end") {
					const message = event.message;
					if (message.role === "custom" && message.customType === "second-acquisition-intention")
						deliveryOrder.push("second");
					if (
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "text" && part.text === "first intentional acquisition")
					)
						deliveryOrder.push("first");
				}
			});
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.prompt("successful acquisition selected", {
				streamingBehavior: primaryMode,
				images: [image],
				display: false,
			});
			await fixture.session.prompt("acquisition retained sibling", {
				streamingBehavior: "followUp",
				images: [image],
				display: false,
			});
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const selected = originalQueues[primaryMode === "steer" ? "steering" : "followUp"][0];
			const sibling = originalQueues.followUp.at(-1);
			if (!selected || !sibling || selected === sibling) throw new Error("expected distinct queued users");
			let callbackCalls = 0;
			let firstWake: Promise<void> | undefined;
			let secondWake: Promise<void> | undefined;
			let publicAbort: Promise<void> | undefined;
			let abortError: unknown;
			let requestsAtCallback = 0;
			let startsAtCallback = 0;
			let settledAtCallback = 0;
			fixture.session.subscribe((event) => {
				if (
					event.type !== "queue_update" ||
					callbackCalls !== 0 ||
					!fixture.session.agent.state.messages.includes(selected) ||
					!fixture.session.agent.peekQueuedMessages().includes(sibling)
				)
					return;
				callbackCalls++;
				expect(fixture.session.isImmediatePromptPending).toBe(true);
				expect(fixture.session.isStreaming).toBe(false);
				requestsAtCallback = fixture.seenRequests.length;
				startsAtCallback = lifecycle.filter((entry) => entry === "agent_start").length;
				settledAtCallback = lifecycle.filter((entry) => entry === "agent_settled").length;
				fixture.session.agent.streamFunction = (_model, context) => {
					fixture.seenRequests.push({
						users: context.messages
							.filter((message) => message.role === "user")
							.map((message) =>
								typeof message.content === "string"
									? message.content
									: message.content
											.filter((part) => part.type === "text")
											.map((part) => part.text)
											.join("\n"),
							),
						images: context.messages.flatMap((message) =>
							message.role === "user" && Array.isArray(message.content)
								? message.content.filter((part): part is ImageContent => part.type === "image")
								: [],
						),
					});
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() =>
						stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") }),
					);
					return stream;
				};
				// Accept without awaiting an ancestor; first public preflight actually suspends.
				firstWake = fixture.session.prompt("first intentional acquisition", { display: false });
				secondWake = fixture.session.sendCustomMessage(
					{
						customType: "second-acquisition-intention",
						content: "second intentional acquisition",
						display: false,
						details: { source: "acquisition-notification" },
					},
					{ triggerTurn: true },
				);
			});
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			try {
				await bounded(beforeStart.promise, 2_000);
				expect(callbackCalls).toBe(1);
				expect(deliveryOrder).toEqual([]);
				expect(fixture.session.agent.state.messages).toContain(selected);
				expect(fixture.session.agent.state.messages).not.toContain(sibling);
				expect(fixture.session.agent.hasQueuedUserMessage()).toBe(true);
				let nestedNotification = false;
				if (notificationFault) {
					fixture.session.subscribe((event) => {
						if (
							event.type !== "queue_update" ||
							faultCount !== 0 ||
							fixture.session.agent.peekQueuedMessages().includes(sibling)
						)
							return;
						if (fault === "nested-notification" && !nestedNotification) {
							nestedNotification = true;
							// Real nested notification; clear's epoch invalidation remains authoritative.
							fixture.session.clearQueue();
							return;
						}
						faultCount++;
						// This is the committed quarantine, not a replacement ownership helper.
						expect(fixture.session.agent.takeAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
						expect(fixture.session.agent.state.messages).not.toContain(sibling);
						throw faultError;
					});
				} else if (fault === "unsafe-quarantine") {
					const restoreQueuedMessages = fixture.session.agent.restoreQueuedMessages.bind(fixture.session.agent);
					fixture.session.agent.restoreQueuedMessages = (queues) => {
						if (faultCount === 0) {
							faultCount++;
							throw faultError;
						}
						return restoreQueuedMessages(queues);
					};
				} else if (fault === "model-acquisition") {
					const agentPrompt = fixture.session.agent.prompt.bind(fixture.session.agent);
					fixture.session.agent.prompt = (
						input: string | AgentMessage | AgentMessage[],
						images?: ImageContent[],
					) => {
						if (faultCount === 0) {
							faultCount++;
							throw faultError;
						}
						return typeof input === "string" ? agentPrompt(input, images) : agentPrompt(input);
					};
				}
				publicAbort = fixture.session.abort().catch((error: unknown) => {
					abortError = error;
				});
				releaseBeforeStart.resolve();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun, firstWake, secondWake]), 2_000);
				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptError);
				expect(await immediateOutcome).toMatchObject({ message: faultError.message, delivery: "delivered" });
				expect(abortError).toBe(await immediateOutcome);
				expect(faultCount).toBe(1);
				expect.soft(deliveryOrder).toEqual(notificationFault ? ["first", "second"] : ["second"]);
				const firstMessages = fixture.session.agent.state.messages.filter(
					(message) =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "text" && part.text === "first intentional acquisition"),
				);
				expect.soft(firstMessages).toHaveLength(notificationFault ? 1 : 0);
				expect
					.soft(fixture.seenRequests.some((request) => request.users.includes("first intentional acquisition")))
					.toBe(notificationFault);
				expect
					.soft(
						fixture.sessionManager
							.getEntries()
							.filter(
								(entry) =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									Array.isArray(entry.message.content) &&
									entry.message.content.some(
										(part) => part.type === "text" && part.text === "first intentional acquisition",
									),
							),
					)
					.toHaveLength(notificationFault ? 1 : 0);
				if (notificationFault) expect.soft(firstMessages[0]).toMatchObject({ display: false });
				const secondMessages = fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === "second-acquisition-intention",
				);
				expect(secondMessages).toHaveLength(1);
				expect(secondMessages[0]).toMatchObject({
					display: false,
					details: { source: "acquisition-notification" },
				});
				expect(fixture.seenRequests.at(-1)?.users).toContain("second intentional acquisition");
				expect(
					fixture.sessionManager
						.getEntries()
						.filter(
							(entry) => entry.type === "custom_message" && entry.customType === "second-acquisition-intention",
						),
				).toHaveLength(1);
				expect(fixture.session.agent.state.messages.filter((message) => message === selected)).toHaveLength(1);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter((entry) => entry.type === "message" && matchesSavedMessage(entry.message, selected)),
				).toHaveLength(1);
				for (const message of [selected, sibling]) {
					expect(message).toMatchObject({ display: false });
					if (message.role === "user" && Array.isArray(message.content)) expectImageBlock(message.content, image);
				}
				expect(fixture.seenRequests.some((request) => request.users.includes("acquisition retained sibling"))).toBe(
					false,
				);
				expect(fixture.session.agent.state.messages).not.toContain(sibling);
				expect(
					fixture.sessionManager
						.getEntries()
						.some((entry) => entry.type === "message" && matchesSavedMessage(entry.message, sibling)),
				).toBe(false);
				expect(fixture.getParentSignal()?.aborted).toBe(true);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) =>
							message.role === "assistant" &&
							message.content.some((part) => part.type === "toolCall" && part.id === "hold-call"),
					),
				).toHaveLength(1);
				expect(
					fixture.session.agent.state.messages.filter(
						(message) => message.role === "toolResult" && message.toolCallId === "hold-call" && message.isError,
					),
				).toHaveLength(1);
				expect(
					fixture.sessionManager
						.getEntries()
						.filter(
							(entry) =>
								entry.type === "message" &&
								entry.message.role === "toolResult" &&
								entry.message.toolCallId === "hold-call" &&
								entry.message.isError,
						),
				).toHaveLength(1);
				const actionCount = notificationFault ? 2 : 1;
				expect
					.soft(lifecycle.filter((entry) => entry === "agent_start"))
					.toHaveLength(startsAtCallback + actionCount);
				expect
					.soft(lifecycle.filter((entry) => entry === "agent_settled"))
					.toHaveLength(settledAtCallback + actionCount);
				expect.soft(fixture.seenRequests).toHaveLength(requestsAtCallback + actionCount);
				const queues = fixture.session.agent.takeAllQueuedMessages();
				const retainsSibling = fault !== "nested-notification";
				expect(queues).toEqual({ steering: [], followUp: retainsSibling ? [sibling] : [] });
				if (retainsSibling) expect(queues.followUp[0]).toBe(sibling);
				fixture.session.agent.restoreQueuedMessages(queues);
				expect(fixture.session.pendingMessageCount).toBe(retainsSibling ? 1 : 0);
				expect(fixture.session.getSteeringMessages()).toEqual([]);
				expect(fixture.session.getFollowUpMessages()).toEqual(
					retainsSibling ? ["acquisition retained sibling"] : [],
				);
				expect(fixture.session.isImmediatePromptPending).toBe(false);
				expect(fixture.session.isStreaming).toBe(false);
				expect(fixture.session.isIdle).toBe(true);
			} finally {
				releaseBeforeStart.resolve();
				await bounded(
					Promise.allSettled([
						fixture.session.abort(),
						publicAbort,
						immediateOutcome,
						firstRun,
						firstWake,
						secondWake,
					]),
					2_000,
				);
			}
		},
	);

	it("isolates retained input through two successive final-restoration handoffs", async () => {
		const fixture = await createSession();
		const lifecycle: string[] = [];
		fixture.session.subscribe((event) => {
			if (event.type === "agent_start" || event.type === "agent_settled") lifecycle.push(event.type);
		});
		const firstRun = fixture.session.prompt("original prompt");
		await bounded(fixture.toolStarted.promise, 2_000);
		const pair = await queuePromptPair(
			fixture,
			"steer",
			"successive-restoration selected",
			"successive-restoration sibling",
		);
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "successive-restoration selected") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		let publicAbort: Promise<void> | undefined;
		let firstWake: Promise<void> | undefined;
		let secondWake: Promise<void> | undefined;
		let restorationNotifications = 0;
		let firstCallbackCalls = 0;
		let secondCallbackCalls = 0;
		const handoffOrder: string[] = [];
		try {
			await bounded(beforeStart.promise, 2_000);
			const requestsBeforeWake = fixture.seenRequests.length;
			const startsBeforeWake = lifecycle.filter((event) => event === "agent_start").length;
			const settledBeforeWake = lifecycle.filter((event) => event === "agent_settled").length;
			fixture.session.subscribe((event) => {
				if (
					event.type === "queue_update" &&
					fixture.session.agent.peekQueuedMessages().some((message) => message === pair.selected)
				) {
					restorationNotifications++;
				}
			});
			fixture.session.subscribe((event) => {
				if (event.type !== "queue_update" || restorationNotifications !== 1 || firstCallbackCalls > 0) return;
				firstCallbackCalls++;
				handoffOrder.push("first-restoration-callback");
				firstWake = fixture.session.sendCustomMessage(
					{
						customType: "successive-restoration-custom-wake",
						content: "first wake",
						display: false,
						details: { source: "successive-restoration" },
					},
					{ triggerTurn: true },
				);
			});
			fixture.session.subscribe((event) => {
				if (event.type === "agent_start" || event.type === "agent_settled") handoffOrder.push(event.type);
			});
			fixture.session.subscribe((event) => {
				if (event.type !== "queue_update" || restorationNotifications !== 2 || secondCallbackCalls > 0) return;
				secondCallbackCalls++;
				handoffOrder.push("second-restoration-callback");
				secondWake = fixture.session.prompt("successive-restoration public wake");
			});

			publicAbort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);
			await bounded(Promise.all([firstWake, secondWake]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(restorationNotifications).toBe(3);
			expect(firstCallbackCalls).toBe(1);
			expect(secondCallbackCalls).toBe(1);
			expect(handoffOrder).toEqual([
				"first-restoration-callback",
				"agent_start",
				"agent_settled",
				"second-restoration-callback",
				"agent_start",
				"agent_settled",
			]);
			expect(fixture.seenRequests).toHaveLength(requestsBeforeWake + 2);
			for (const text of ["successive-restoration selected", "successive-restoration sibling"]) {
				expect(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
			}
			expect(
				fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === "successive-restoration-custom-wake",
				),
			).toHaveLength(1);
			expect(
				fixture.sessionManager
					.getEntries()
					.filter(
						(entry) =>
							entry.type === "custom_message" && entry.customType === "successive-restoration-custom-wake",
					),
			).toHaveLength(1);
			expect(fixture.seenRequests.at(-1)?.users).toContain("successive-restoration public wake");
			expect(fixture.session.agent.state.messages.filter((message) => message === pair.selected)).toHaveLength(0);
			expect(fixture.session.agent.state.messages.filter((message) => message === pair.sibling)).toHaveLength(0);
			expect(lifecycle.filter((event) => event === "agent_start")).toHaveLength(startsBeforeWake + 2);
			expect(lifecycle.filter((event) => event === "agent_settled")).toHaveLength(settledBeforeWake + 2);
			expect(fixture.session.agent.state.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolCallId: "hold-call", isError: true }),
			);
			expectQueuePairRestored(fixture, pair);
		} finally {
			releaseBeforeStart.resolve();
			const cleanupAbort = fixture.session.abort();
			await bounded(
				Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun, firstWake, secondWake]),
				2_000,
			);
		}
	});

	it.each(["clear", "dequeue"] as const)(
		"honors %s during final restoration without losing newer independent input",
		async (invalidation) => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await bounded(fixture.toolStarted.promise, 2_000);
			const pair = await queuePromptPair(
				fixture,
				"steer",
				`final-notification ${invalidation} selected`,
				`final-notification ${invalidation} sibling`,
			);
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === `final-notification ${invalidation} selected`) {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			const ui = invalidation === "dequeue" ? createInteractiveController(fixture.session) : undefined;
			let publicAbort: Promise<void> | undefined;
			let newerInput: Promise<unknown> | undefined;
			let subscriberCalls = 0;
			let cleared: { steering: string[]; followUp: string[] } | undefined;
			try {
				await bounded(beforeStart.promise, 2_000);
				fixture.session.subscribe((event) => {
					if (
						event.type !== "queue_update" ||
						subscriberCalls > 0 ||
						!fixture.session.agent.peekQueuedMessages().some((message) => message === pair.selected)
					) {
						return;
					}
					subscriberCalls++;
					if (invalidation === "clear") {
						cleared = fixture.session.clearQueue();
					} else {
						ui?.actions.get("app.message.dequeue")?.();
					}
					newerInput = fixture.session.steer(`newer independent after ${invalidation}`);
				});
				publicAbort = fixture.session.abort();
				releaseBeforeStart.resolve();
				await bounded(Promise.all([publicAbort, immediateOutcome, firstRun]), 2_000);
				if (!newerInput) throw new Error("final-restoration invalidation did not queue newer input");
				expect(await bounded(newerInput, 2_000)).toBe("queued");

				expect(subscriberCalls).toBe(1);
				expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
				if (invalidation === "clear") {
					expect(cleared).toEqual({
						steering: [`final-notification clear selected`, `final-notification clear sibling`],
						followUp: [],
					});
				} else {
					expect(ui?.getText()).toBe("final-notification dequeue selected\n\nfinal-notification dequeue sibling");
				}
				for (const text of [
					`final-notification ${invalidation} selected`,
					`final-notification ${invalidation} sibling`,
				]) {
					expect(fixture.seenRequests.some((request) => request.users.includes(text))).toBe(false);
				}
				expect(fixture.session.agent.state.messages).not.toContain(pair.selected);
				expect(fixture.session.agent.state.messages).not.toContain(pair.sibling);
				const live = fixture.session.agent.takeAllQueuedMessages();
				expect(live.steering).toHaveLength(1);
				const newer = live.steering[0];
				expect(newer?.role).toBe("user");
				if (newer?.role === "user" && Array.isArray(newer.content)) {
					expect(newer.content).toContainEqual({ type: "text", text: `newer independent after ${invalidation}` });
				}
				expect(live.followUp).toEqual([]);
				fixture.session.agent.restoreQueuedMessages(live);
				expect(fixture.session.getSteeringMessages()).toEqual([`newer independent after ${invalidation}`]);
				expect(fixture.session.getFollowUpMessages()).toEqual([]);
				expect(fixture.session.pendingMessageCount).toBe(1);
			} finally {
				releaseBeforeStart.resolve();
				const cleanupAbort = fixture.session.abort();
				await bounded(
					Promise.allSettled([cleanupAbort, publicAbort, immediateOutcome, firstRun, newerInput]),
					2_000,
				);
			}
		},
	);

	it("keeps a canceled promotion isolated across repeated transition handoffs", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("canceled promotion");
		const originalQueues = fixture.session.agent.takeAllQueuedMessages();
		fixture.session.agent.restoreQueuedMessages(originalQueues);
		const selected = originalQueues.steering[0];
		if (!selected || selected.role !== "user") throw new Error("expected a queued user message");

		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "canceled promotion") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const immediate = fixture.session.sendImmediately();
		const immediateOutcome = immediate.then(
			() => undefined,
			(error: unknown) => error,
		);
		await beforeStart.promise;
		const callsBeforeWake = fixture.seenRequests.length;
		for (const customType of ["first-preflight-wake", "second-preflight-wake"]) {
			await fixture.session.sendCustomMessage(
				{ customType, content: customType, display: false, details: { source: "repeated-cancel" } },
				{ triggerTurn: true },
			);
		}
		const abort = fixture.session.abort();
		releaseBeforeStart.resolve();
		await Promise.all([abort, immediateOutcome, firstRun]);

		expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
		expect(fixture.seenRequests).toHaveLength(callsBeforeWake + 2);
		expect(fixture.seenRequests.some((request) => request.users.includes("canceled promotion"))).toBe(false);
		const restored = fixture.session.agent.takeAllQueuedMessages();
		expect(restored).toEqual(originalQueues);
		expect(restored.steering[0]).toBe(selected);
		fixture.session.agent.restoreQueuedMessages(restored);
		for (const customType of ["first-preflight-wake", "second-preflight-wake"]) {
			expect(
				fixture.session.agent.state.messages.filter(
					(message) => message.role === "custom" && message.customType === customType,
				),
			).toHaveLength(1);
		}
	});

	it.each([
		{ invalidation: "clear", mode: "steer" },
		{ invalidation: "clear", mode: "followUp" },
		{ invalidation: "dequeue", mode: "steer" },
		{ invalidation: "dequeue", mode: "followUp" },
	] as const)(
		"does not restore canceled promoted input after $invalidation invalidates its $mode queue during a held handoff",
		async ({ invalidation, mode }) => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.prompt("canceled promotion", { streamingBehavior: mode });
			await fixture.session.prompt("remaining queued prompt", { streamingBehavior: mode });
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "canceled promotion") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const wakeRequests: string[][] = [];
			const heldWakeStream: typeof fixture.session.agent.streamFunction = (_model, context, options) => {
				wakeRequests.push(
					context.messages
						.filter((message) => message.role === "user")
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content
										.filter((part) => part.type === "text")
										.map((part) => part.text)
										.join("\n"),
						),
				);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					if (options?.signal?.aborted) {
						stream.push({ type: "error", reason: "aborted", error: fauxAssistantMessage("cancelled") });
					} else {
						stream.push({
							type: "done",
							reason: "toolUse",
							message: {
								...fauxAssistantMessage("working"),
								content: [{ type: "toolCall", id: "held-wake-call", name: "hold", arguments: {} }],
								stopReason: "toolUse",
							},
						});
					}
				});
				return stream;
			};
			let settledCount = 0;
			fixture.session.subscribe((event) => {
				if (event.type === "agent_settled") settledCount++;
			});
			const ui = createInteractiveController(fixture.session);
			const immediate = fixture.session.sendImmediately();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			let immediateFinished = false;
			void immediateOutcome.then(() => {
				immediateFinished = true;
			});
			await beforeStart.promise;
			fixture.session.agent.streamFunction = heldWakeStream;
			await fixture.session.sendCustomMessage(
				{ customType: "held-preflight-wake", content: "wake payload", display: false, details: {} },
				{ triggerTurn: true },
			);
			const initialAbort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await fixture.handoffToolStarted.promise;
			await firstRun;
			const settledBeforeRelease = settledCount;

			expect(fixture.session.pendingMessageCount).toBe(2);
			expect(wakeRequests).toHaveLength(1);
			expect(wakeRequests[0]).not.toContain("canceled promotion");
			expect(wakeRequests[0]).not.toContain("remaining queued prompt");
			expect(fixture.session.isStreaming).toBe(true);
			expect(fixture.session.isIdle).toBe(false);
			expect(immediateFinished).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("canceled promotion"))).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("remaining queued prompt"))).toBe(false);
			expect(settledCount).toBe(settledBeforeRelease);
			expect(fixture.getParentSignal("held-wake-call")?.aborted).toBe(false);

			if (invalidation === "clear") {
				expect(fixture.session.clearQueue()).toEqual({
					steering: mode === "steer" ? ["canceled promotion", "remaining queued prompt"] : [],
					followUp: mode === "followUp" ? ["canceled promotion", "remaining queued prompt"] : [],
				});
			} else {
				ui.actions.get("app.message.dequeue")?.();
				expect(ui.getText()).toBe("canceled promotion\n\nremaining queued prompt");
			}
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);

			const handoffAbort = fixture.session.abort();
			await Promise.all([initialAbort, handoffAbort, immediateOutcome]);
			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.session.isStreaming).toBe(false);
			expect(fixture.session.isIdle).toBe(true);
			expect(settledCount).toBe(settledBeforeRelease + 1);
			expect(fixture.getParentSignal("held-wake-call")?.aborted).toBe(true);
			const wakeToolCall = fixture.session.agent.state.messages.find(
				(message) =>
					message.role === "assistant" &&
					message.content.some((part) => part.type === "toolCall" && part.id === "held-wake-call"),
			);
			expect(wakeToolCall).toBeDefined();
			expect(fixture.session.agent.state.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolCallId: "held-wake-call", isError: true }),
			);
			expect(
				fixture.session.agent.state.messages.some(
					(message) =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "text" && part.text === "canceled promotion"),
				),
			).toBe(false);
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
		},
	);

	it("keeps canceled immediate input undelivered when a settled prompt runs afterward", async () => {
		let sessionRef: AgentSession | undefined;
		let requested = false;
		const extensionsResult = await createTestExtensionsResult([
			(pi: ExtensionAPI) => {
				pi.on("agent_settled", async () => {
					if (requested) return;
					requested = true;
					await sessionRef!.prompt("settled action");
				});
			},
		]);
		const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
		sessionRef = fixture.session;
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "cancelled immediate draft") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		const ui = createInteractiveController(fixture.session, "cancelled immediate draft");
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		const immediate = handleSendNow.call(ui.controller);
		await beforeStart.promise;
		ui.editor.onEscape?.();
		ui.editor.setText("newer editor text");
		releaseBeforeStart.resolve();
		await immediate;
		await firstRun;

		expect(ui.getText()).toBe("cancelled immediate draft\n\nnewer editor text");
		expect(fixture.seenRequests.some((request) => request.users.includes("cancelled immediate draft"))).toBe(false);
		expect(fixture.seenRequests.some((request) => request.users.includes("settled action"))).toBe(true);
	});
	it("dequeue during initial cancellation cleanup does not resurrect detached queue snapshots", async () => {
		const fixture = await createSession();
		const cleanupStarted = deferred();
		const releaseCleanup = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emit = extensionRunner.emit.bind(extensionRunner);
		let blocked = false;
		extensionRunner.emit = (async (event: Parameters<typeof extensionRunner.emit>[0]) => {
			if (event.type === "agent_end" && !blocked) {
				blocked = true;
				cleanupStarted.resolve();
				await releaseCleanup.promise;
			}
			return await emit(event);
		}) as typeof extensionRunner.emit;

		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("older steering");
		await fixture.session.followUp("older follow-up");
		const ui = createInteractiveController(fixture.session, "urgent draft");
		ui.actions.get("app.message.sendNow")?.();
		const immediate = ui.getImmediatePrompt();
		expect(immediate).toBeDefined();
		await cleanupStarted.promise;

		ui.actions.get("app.message.dequeue")?.();
		expect(ui.getText()).toContain("older steering");
		expect(ui.getText()).toContain("older follow-up");
		releaseCleanup.resolve();
		await immediate?.catch(() => {});
		await firstRun;

		expect(ui.getText()).toBe("urgent draft\n\nolder steering\n\nolder follow-up");
		expect(fixture.seenRequests.some((request) => request.users.includes("urgent draft"))).toBe(false);
		expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
	});

	it("Escape during immediate preflight cancels the detached prompt and returns it to the editor", async () => {
		const fixture = await createSession();
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "promoted prompt") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};

		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("promoted prompt");
		await fixture.session.followUp("older follow-up");
		const ui = createInteractiveController(fixture.session);
		ui.actions.get("app.message.sendNow")?.();
		const immediate = ui.getImmediatePrompt();
		expect(immediate).toBeDefined();
		await beforeStart.promise;
		expect(fixture.session.isStreaming).toBe(false);
		expect(fixture.session.isImmediatePromptPending).toBe(true);

		ui.editor.onEscape?.();
		expect(ui.getText()).toContain("promoted prompt");
		expect(ui.getText()).toContain("older follow-up");
		releaseBeforeStart.resolve();
		await immediate?.catch(() => {});
		await firstRun;

		expect(fixture.seenRequests.some((request) => request.users.includes("promoted prompt"))).toBe(false);
		expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
		expect(fixture.session.pendingMessageCount).toBe(0);
	});

	it("Escape during a promoted tool cancels deferred queue restoration", async () => {
		const fixture = await createSession();
		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("promoted tool request");
		await fixture.session.followUp("older follow-up");
		const ui = createInteractiveController(fixture.session);
		// The empty-editor send-now key now promotes the whole queue; this case pins the single
		// promotion's deferred-restoration behavior, so it drives that API directly.
		const immediate = fixture.session.sendImmediately();
		expect(immediate).toBeDefined();
		await fixture.promotedToolStarted.promise;

		ui.editor.onEscape?.();
		expect(ui.getText()).toContain("older follow-up");
		await immediate?.catch(() => {});
		await firstRun;

		expect(fixture.getParentSignal("promoted-hold-call")?.aborted).toBe(true);
		expect(fixture.session.agent.peekQueuedMessages()).toEqual([]);
		expect(fixture.session.hasQueuedUserMessage()).toBe(false);
		expect(fixture.session.agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "promoted-hold-call", isError: true }),
		);
		expect(fixture.seenRequests.some((request) => request.users.includes("older follow-up"))).toBe(false);
	});

	it("serializes API prompts across immediate preflight and does not settle a competing held run", async () => {
		const fixture = await createSession();
		const beforeStart = deferred();
		const releaseBeforeStart = deferred();
		const extensionRunner = fixture.session.extensionRunner;
		const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
		extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
			if (trigger.messageType === "user" && trigger.prompt === "promoted prompt") {
				beforeStart.resolve();
				await releaseBeforeStart.promise;
			}
			return emitBeforeAgentStart(trigger, options);
		};
		let settledCount = 0;
		fixture.session.subscribe((event) => {
			if (event.type === "agent_settled") settledCount++;
		});

		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await fixture.session.steer("promoted prompt");
		const immediate = fixture.session.sendImmediately();
		await beforeStart.promise;
		const settledBeforeCompetition = settledCount;
		const competingPrompt = fixture.session.prompt("competing prompt");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(fixture.hasCompetingToolStarted()).toBe(false);

		releaseBeforeStart.resolve();
		await immediate;
		await fixture.competingToolStarted.promise;
		expect(fixture.session.isStreaming).toBe(true);
		expect(settledCount).toBe(settledBeforeCompetition + 1);
		expect(fixture.session.agent.state.isStreaming).toBe(true);
		expect(fixture.session.agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "hold-call", isError: true }),
		);

		const settledWhileCompeting = settledCount;
		await fixture.session.abort();
		await Promise.all([firstRun, competingPrompt]);
		expect(settledCount).toBe(settledWhileCompeting + 1);
		expect(fixture.session.agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "competing-hold-call", isError: true }),
		);
		const toolCallIds = fixture.session.agent.state.messages.flatMap((message) =>
			message.role === "assistant" && Array.isArray(message.content)
				? message.content.filter((part) => part.type === "toolCall").map((part) => part.id)
				: [],
		);
		const toolResultIds = fixture.session.agent.state.messages.flatMap((message) =>
			message.role === "toolResult" ? [message.toolCallId] : [],
		);
		expect(toolResultIds.sort()).toEqual(toolCallIds.sort());
		expect(fixture.session.isStreaming).toBe(false);
	});
	it("promotes exactly one queued user prompt and does not abort when no prompt is pending", async () => {
		const fixture = await createSession();
		const controller: ImmediateControllerContext = {
			immediatePromptInFlight: false,
			editor: { getText: () => "", setText: () => {}, addToHistory: () => {} },
			session: fixture.session,
			compactionQueuedMessages: [],
			updatePendingMessagesDisplay: () => {},
			showStatus: () => {},
			showError: (message) => {
				throw new Error(message);
			},
		};
		await handleSendNow.call(controller);
		expect(fixture.session.isStreaming).toBe(false);
		await fixture.session.steer("idle queued prompt");
		await fixture.session.sendImmediately();
		expect(
			fixture.session.agent.state.messages.some(
				(message) =>
					message.role === "user" &&
					typeof message.content !== "string" &&
					message.content.some((part) => part.type === "text" && part.text === "idle queued prompt"),
			),
		).toBe(true);
		await fixture.session.sendImmediately("idle draft");
		expect(fixture.seenRequests.some((request) => request.users.includes("idle draft"))).toBe(true);

		const firstRun = fixture.session.prompt("original prompt");
		await fixture.toolStarted.promise;
		await handleSendNow.call(controller);
		expect(fixture.session.isStreaming).toBe(true);
		expect(fixture.getParentSignal()?.aborted).toBe(false);
		fixture.session.agent.steer({
			role: "custom",
			customType: "internal",
			content: [],
			display: false,
			timestamp: Date.now(),
		});
		await fixture.session.steer("queued prompt");
		controller.editor.getText = () => "";
		const immediate = handleSendNow.call(controller);
		const repeated = handleSendNow.call(controller);
		await expect(repeated).resolves.toBeUndefined();
		const repeatedSessionCall = fixture.session.sendImmediately();
		expect(fixture.session.sendImmediately()).toBe(repeatedSessionCall);
		await immediate;
		await repeatedSessionCall;
		await firstRun;
		const queuedPrompts = fixture.session.agent.state.messages.filter(
			(message) =>
				message.role === "user" &&
				(typeof message.content === "string"
					? message.content === "queued prompt"
					: message.content.some((part) => part.type === "text" && part.text === "queued prompt")),
		);
		expect(queuedPrompts).toHaveLength(1);
		expect(
			fixture.session.agent
				.peekQueuedMessages()
				.some((message) => message.role === "custom" && message.customType === "internal"),
		).toBe(true);
	});

	describe("paste ranges on send-now", () => {
		const content = Array.from({ length: 15 }, (_, i) => `p${i}`).join("\n");
		const canonical = `before ${content}`;
		const range = { start: 7, end: 7 + content.length };
		const markerText = "before [paste #1 +15 lines]";

		function userText(message: { role: string; content?: unknown }): string | undefined {
			if (message.role !== "user") return undefined;
			const body = message.content;
			if (typeof body === "string") return body;
			if (!Array.isArray(body)) return undefined;
			return body
				.filter((part): part is { type: "text"; text: string } => part?.type === "text")
				.map((part) => part.text)
				.join("");
		}

		it("sends the expanded paste and its ranges on Ctrl+Enter", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;

			let editorText = markerText;
			const controller: ImmediateControllerContext = {
				immediatePromptInFlight: false,
				editor: {
					getText: () => editorText,
					getExpandedText: () => canonical,
					getExpandedTextWithPasteRanges: () => ({ text: canonical, pasteRanges: [range] }),
					setText: (text) => {
						editorText = text;
					},
					addToHistory: () => {},
				},
				session: fixture.session,
				compactionQueuedMessages: [],
				updatePendingMessagesDisplay: () => {},
				showStatus: () => {},
				showError: (message) => {
					throw new Error(message);
				},
			};
			await handleSendNow.call(controller);
			await firstRun;

			expect(fixture.seenRequests.some((request) => request.users.includes(canonical))).toBe(true);
			expect(fixture.seenRequests.some((request) => request.users.some((text) => text.includes("[paste #1")))).toBe(
				false,
			);
			const userMessage = fixture.session.agent.state.messages.find((message) => userText(message) === canonical);
			expect(userMessage).toMatchObject({ pasteRanges: [range] });
			const persisted = fixture.sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && userText(entry.message) === canonical);
			expect(persisted).toMatchObject({ message: { pasteRanges: [range] } });
		});

		it("promotes a queued compaction message with its paste ranges", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;

			let editorText = "";
			const controller: ImmediateControllerContext = {
				immediatePromptInFlight: false,
				editor: {
					getText: () => editorText,
					getExpandedText: () => "",
					getExpandedTextWithPasteRanges: () => ({ text: "", pasteRanges: [] }),
					setText: (text) => {
						editorText = text;
					},
					addToHistory: () => {},
				},
				session: fixture.session,
				compactionQueuedMessages: [{ text: canonical, mode: "steer", pasteRanges: [range] }],
				updatePendingMessagesDisplay: () => {},
				showStatus: () => {},
				showError: (message) => {
					throw new Error(message);
				},
			};
			await handleSendNow.call(controller);
			await firstRun;

			expect(controller.compactionQueuedMessages).toHaveLength(0);
			const userMessage = fixture.session.agent.state.messages.find((message) => userText(message) === canonical);
			expect(userMessage).toMatchObject({ pasteRanges: [range] });
		});

		it("restores the expanded draft when the immediate send is undelivered", async () => {
			let editorText = markerText;
			const errors: string[] = [];
			const controller: ImmediateControllerContext = {
				immediatePromptInFlight: false,
				editor: {
					getText: () => editorText,
					getExpandedText: () => canonical,
					getExpandedTextWithPasteRanges: () => ({ text: canonical, pasteRanges: [range] }),
					setText: (text) => {
						editorText = text;
					},
					addToHistory: () => {},
				},
				session: {
					hasQueuedUserMessage: () => false,
					sendImmediately: () =>
						Object.assign(Promise.reject(new ImmediatePromptError("boom", "undelivered")), {
							delivery: Promise.resolve("undelivered" as const),
						}),
				} as unknown as AgentSession,
				compactionQueuedMessages: [],
				updatePendingMessagesDisplay: () => {},
				showStatus: () => {},
				showError: (message) => {
					errors.push(message);
				},
			};
			await handleSendNow.call(controller);

			expect(errors).toHaveLength(1);
			expect(editorText).toBe(canonical);
			expect(editorText).not.toContain("[paste #1");
		});

		it("sendImmediately keeps paste ranges, and drops them when trimming shifts the offsets", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.sendImmediately(canonical, { pasteRanges: [range] });
			await firstRun;
			const kept = fixture.session.agent.state.messages.find((message) => userText(message) === canonical);
			expect(kept).toMatchObject({ pasteRanges: [range] });
			fixture.session.dispose();

			const trimmed = await createSession();
			const trimmedRun = trimmed.session.prompt("original prompt");
			await trimmed.toolStarted.promise;
			await trimmed.session.sendImmediately(`  ${canonical}`, { pasteRanges: [range] });
			await trimmedRun;
			const dropped = trimmed.session.agent.state.messages.find((message) => userText(message) === canonical);
			expect(dropped).toBeDefined();
			expect(dropped).not.toHaveProperty("pasteRanges");
		});
	});

	describe("send all queued prompts", () => {
		it("sends every queued user prompt as one ordered batch and preserves their objects", async () => {
			const fixture = await createSession();
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			const internal = {
				role: "custom" as const,
				customType: "batch-internal",
				content: [],
				display: false,
				timestamp: Date.now(),
			};
			fixture.session.agent.steer(internal);
			const hidden = {
				role: "user" as const,
				content: [{ type: "text" as const, text: "batch hidden steering" }],
				display: false,
				timestamp: 11,
			};
			fixture.session.agent.steer(hidden);
			await fixture.session.steer("batch steering with image", [image]);
			await fixture.session.followUp("batch follow-up");

			await fixture.session.sendAllQueuedNow();

			const request = fixture.seenRequests[0];
			expect(request?.users).toEqual(["batch hidden steering", "batch steering with image", "batch follow-up"]);
			expectImageBlock(request?.images, image);
			const delivered = fixture.session.agent.state.messages;
			expect(delivered).toContain(hidden);
			expect(hidden).toMatchObject({ display: false });
			expect(
				delivered.some(
					(message) =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some((part) => part.type === "image" && part.mimeType === image.mimeType),
				),
			).toBe(true);
			expect(fixture.session.pendingMessageCount).toBe(0);
			expect(fixture.session.agent.peekQueuedMessages()).toEqual([internal]);
		});

		it("restores an undelivered batch at its original positions and order", async () => {
			const fixture = await createSession();
			const internal = {
				role: "custom" as const,
				customType: "batch-restore-internal",
				content: [],
				display: false,
				timestamp: Date.now(),
			};
			fixture.session.agent.steer(internal);
			const image = {
				type: "image" as const,
				data: "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC",
				mimeType: "image/png",
			};
			await fixture.session.steer("batch restore steering", [image]);
			await fixture.session.followUp("batch restore follow-up");
			const originalQueues = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(originalQueues);
			const steeringUser = originalQueues.steering.find((message) => message.role === "user");
			const followUpUser = originalQueues.followUp.find((message) => message.role === "user");
			if (!steeringUser || !followUpUser) throw new Error("expected queued user objects");

			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const immediate = fixture.session.sendAllQueuedNow();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await bounded(beforeStart.promise, 2_000);
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(Promise.all([abort, immediateOutcome]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.seenRequests).toEqual([]);
			const restored = fixture.session.agent.takeAllQueuedMessages();
			expect(restored).toEqual(originalQueues);
			expect(restored.steering[0]).toBe(internal);
			expect(restored.steering[1]).toBe(steeringUser);
			expect(restored.followUp[0]).toBe(followUpUser);
			fixture.session.agent.restoreQueuedMessages(restored);
			expect(fixture.session.pendingMessageCount).toBe(2);
		});

		it("does not resurrect a canceled batch after the queues are cleared", async () => {
			const fixture = await createSession();
			await fixture.session.steer("batch epoch steering");
			await fixture.session.followUp("batch epoch follow-up");

			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const immediate = fixture.session.sendAllQueuedNow();
			const immediateOutcome = immediate.then(
				() => undefined,
				(error: unknown) => error,
			);
			await bounded(beforeStart.promise, 2_000);
			expect(fixture.session.clearQueue()).toEqual({
				steering: ["batch epoch steering"],
				followUp: ["batch epoch follow-up"],
			});
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(Promise.all([abort, immediateOutcome]), 2_000);

			expect(await immediateOutcome).toBeInstanceOf(ImmediatePromptCancelledError);
			expect(fixture.session.agent.takeAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
			expect(fixture.session.pendingMessageCount).toBe(0);
		});

		it("delivers the same queued object once when it sits in both queues", async () => {
			const fixture = await createSession();
			const shared = {
				role: "user" as const,
				content: [{ type: "text" as const, text: "batch shared object" }],
				timestamp: 7,
			};
			fixture.session.agent.steer(shared);
			fixture.session.agent.followUp(shared);

			await fixture.session.sendAllQueuedNow();

			expect(fixture.seenRequests[0]?.users).toEqual(["batch shared object"]);
			expect(fixture.session.agent.state.messages.filter((message) => message === shared)).toHaveLength(1);
			expect(fixture.session.agent.takeAllQueuedMessages()).toEqual({ steering: [], followUp: [] });
			expect(fixture.session.pendingMessageCount).toBe(0);
		});

		it("sends only a non-empty draft and leaves the queued prompts queued", async () => {
			const fixture = await createSession();
			await fixture.session.steer("draft-kept queued steering");
			await fixture.session.followUp("draft-kept queued follow-up");

			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user" && trigger.prompt === "draft-kept draft") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};

			const immediate = fixture.session.sendImmediately("draft-kept draft");
			await bounded(beforeStart.promise, 2_000);
			const whileDrafting = fixture.session.agent.takeAllQueuedMessages();
			fixture.session.agent.restoreQueuedMessages(whileDrafting);
			expect(whileDrafting.steering).toHaveLength(1);
			expect(whileDrafting.followUp).toHaveLength(1);
			expect(fixture.session.pendingMessageCount).toBe(2);

			releaseBeforeStart.resolve();
			await bounded(immediate, 2_000);
			expect(fixture.seenRequests[0]?.users[0]).toBe("draft-kept draft");
		});

		it("routes the empty-editor send-now key to the batch", async () => {
			const fixture = await createSession();
			await fixture.session.steer("key batch steering");
			await fixture.session.followUp("key batch follow-up");

			let batch: ImmediatePromptSend | undefined;
			const originalSendAllQueuedNow = fixture.session.sendAllQueuedNow.bind(fixture.session);
			fixture.session.sendAllQueuedNow = () => {
				batch = originalSendAllQueuedNow();
				return batch;
			};
			const ui = createInteractiveController(fixture.session);
			ui.actions.get("app.message.sendNow")?.();
			expect(batch).toBeDefined();
			expect(ui.getImmediatePrompt()).toBe(batch);
			await bounded(batch ?? Promise.resolve(), 2_000);
			expect(fixture.seenRequests[0]?.users).toEqual(["key batch steering", "key batch follow-up"]);
		});
	});

	describe("send-now delivery state", () => {
		function statusesOf(ui: ReturnType<typeof createInteractiveController>): string[] {
			const statuses: string[] = [];
			Object.defineProperty(ui.controller, "showStatus", {
				value: (message: string) => statuses.push(message),
				configurable: true,
			});
			return statuses;
		}

		it("releases the send-now guard as soon as delivery succeeds and avoids transcript status spam", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.steer("promoted tool request");
			await fixture.session.steer("guard sibling steering");
			const ui = createInteractiveController(fixture.session);
			const statuses = statusesOf(ui);

			ui.actions.get("app.message.sendNow")?.();
			const immediate = ui.getImmediatePrompt();
			// The promoted turn is running its tool: delivery happened, the turn has not settled.
			await bounded(fixture.promotedToolStarted.promise, 2_000);

			expect(fixture.session.isStreaming).toBe(true);
			expect(fixture.session.isImmediatePromptPending).toBe(true);
			// The guard follows delivery, not the lifetime of the newly started turn: once the
			// messages are in the transcript, the guard releases immediately and no chatty status
			// lines are appended into the scrolling transcript.
			expect(ui.controller.immediatePromptInFlight).toBe(false);
			expect(fixture.session.isImmediatePromptDelivering).toBe(false);
			expect(statuses).toEqual([]);

			await fixture.session.abort();
			await bounded(immediate?.catch(() => {}) ?? Promise.resolve(), 2_000);
			await bounded(firstRun, 2_000);
			expect(ui.controller.immediatePromptInFlight).toBe(false);
		});

		it("allows a second send-now while the first send's turn is running instead of rejecting it as in-flight", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.steer("promoted tool request");
			await fixture.session.steer("first send sibling");
			const ui = createInteractiveController(fixture.session);
			const statuses = statusesOf(ui);

			ui.actions.get("app.message.sendNow")?.();
			const firstSend = ui.getImmediatePrompt();
			await bounded(fixture.promotedToolStarted.promise, 2_000);
			expect(ui.controller.immediatePromptInFlight).toBe(false);

			await fixture.session.steer("second send steering");
			ui.actions.get("app.message.sendNow")?.();
			const secondSend = ui.getImmediatePrompt();
			// Because the first send already delivered, the second Ctrl+Enter starts a fresh send-now
			// cancelling the running turn immediately rather than printing "already in flight".
			expect(secondSend).not.toBe(firstSend);
			expect(statuses.some((status) => status.includes("already in flight"))).toBe(false);

			await bounded(secondSend?.catch(() => {}) ?? Promise.resolve(), 2_000);
			await bounded(firstSend?.catch(() => {}) ?? Promise.resolve(), 2_000);
			expect(ui.controller.immediatePromptInFlight).toBe(false);
			expect(fixture.seenRequests.some((request) => request.users.includes("second send steering"))).toBe(true);
			expect(fixture.session.pendingMessageCount).toBe(0);
			await bounded(firstRun, 2_000);
		});

		it("keeps a batch the abort cancelled before delivery and surfaces the retry notice ephemerally", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.steer("cancelled batch steering");
			await fixture.session.followUp("cancelled batch follow-up");
			const beforeStart = deferred();
			const releaseBeforeStart = deferred();
			const extensionRunner = fixture.session.extensionRunner;
			const emitBeforeAgentStart = extensionRunner.emitBeforeAgentStart.bind(extensionRunner);
			extensionRunner.emitBeforeAgentStart = async (trigger, options) => {
				if (trigger.messageType === "user") {
					beforeStart.resolve();
					await releaseBeforeStart.promise;
				}
				return emitBeforeAgentStart(trigger, options);
			};
			const ui = createInteractiveController(fixture.session);
			const statuses = statusesOf(ui);

			ui.actions.get("app.message.sendNow")?.();
			const immediate = ui.getImmediatePrompt();
			await bounded(beforeStart.promise, 2_000);
			const abort = fixture.session.abort();
			releaseBeforeStart.resolve();
			await bounded(Promise.all([abort, immediate?.catch(() => {})]), 2_000);
			await bounded(firstRun, 2_000);

			expect(fixture.seenRequests.some((request) => request.users.includes("cancelled batch steering"))).toBe(false);
			expect(fixture.session.hasQueuedUserMessage()).toBe(true);
			expect(ui.controller.immediatePromptInFlight).toBe(false);
			// Failure notice lives in the ephemeral above-editor state, not scrolling transcript statuses.
			expect(statuses).toEqual([]);
			const notice = (ui.controller as unknown as { sendNowNotice?: string }).sendNowNotice ?? "";
			expect(notice).toContain("still queued");
			expect(notice).toContain("Press Ctrl+Enter to retry");
		});

		it("never says the messages are still queued when the queue is empty", () => {
			expect(sendNowUnsettledStatus(true)).toContain("still queued");
			expect(sendNowUnsettledStatus(false)).not.toContain("still queued");
			expect(sendNowUnsettledStatus(false)).toContain("whether it delivered is unknown");
		});
	});

	describe("turn termination drain", () => {
		it("delivers a prompt queued while a send-now interrupt is in flight", async () => {
			let sessionRef: AgentSession | undefined;
			let queued = false;
			const extensionsResult = await createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					pi.on("agent_end", async () => {
						if (queued || !sessionRef) return;
						queued = true;
						sessionRef.agent.followUp({
							role: "user",
							content: [{ type: "text", text: "survivor follow-up" }],
							timestamp: Date.now(),
						});
					});
				},
			]);
			const fixture = await createSession(createTestResourceLoader({ extensionsResult }));
			sessionRef = fixture.session;
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.sendImmediately("urgent draft");
			await bounded(firstRun, 2_000);
			expect(fixture.seenRequests.some((request) => request.users.includes("survivor follow-up"))).toBe(true);
			expect(fixture.session.pendingMessageCount).toBe(0);
		});

		it("delivers every queued prompt through a batch send-now interrupt", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.steer("survivor steering");
			await fixture.session.followUp("survivor follow-up");
			await fixture.session.sendAllQueuedNow();
			await bounded(firstRun, 2_000);
			expect(fixture.seenRequests.some((request) => request.users.includes("survivor steering"))).toBe(true);
			expect(fixture.seenRequests.some((request) => request.users.includes("survivor follow-up"))).toBe(true);
			expect(fixture.session.pendingMessageCount).toBe(0);
		});

		it("names why a queued prompt is held when a no-text send promotes only one", async () => {
			const fixture = await createSession();
			const firstRun = fixture.session.prompt("original prompt");
			await fixture.toolStarted.promise;
			await fixture.session.steer("promoted prompt");
			await fixture.session.steer("held sibling");
			const notices: string[] = [];
			fixture.session.subscribe((event) => {
				if (event.type === "queue_update" && event.notice) notices.push(event.notice);
			});
			await bounded(fixture.session.sendImmediately(), 2_000);
			await bounded(firstRun, 2_000);

			expect(fixture.seenRequests.some((request) => request.users.includes("promoted prompt"))).toBe(true);
			expect(fixture.seenRequests.some((request) => request.users.includes("held sibling"))).toBe(false);
			expect(fixture.session.pendingMessageCount).toBe(1);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatch(/^Held 1 queued message after the immediate send/);
			expect(notices[0]).toMatch(/next turn/);
		});
	});
});
