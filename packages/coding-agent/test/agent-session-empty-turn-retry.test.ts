import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSession, isEmptyAssistantTurn } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

function makeAssistantMessage(
	content: AssistantMessage["content"],
	overrides?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("AgentSession empty assistant turn retry (PI-2)", () => {
	let session: AgentSession;
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-empty-turn-retry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		if (session) session.dispose();
		if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	it("classifies empty vs non-empty assistant turns accurately", () => {
		expect(isEmptyAssistantTurn(makeAssistantMessage([]))).toBe(true);
		expect(isEmptyAssistantTurn(makeAssistantMessage([{ type: "text", text: "   \n  " }]))).toBe(true);
		expect(isEmptyAssistantTurn(makeAssistantMessage([{ type: "thinking", thinking: "hmm" }]))).toBe(true);
		expect(isEmptyAssistantTurn(makeAssistantMessage([{ type: "text", text: "hello" }]))).toBe(false);
		expect(
			isEmptyAssistantTurn(
				makeAssistantMessage([{ type: "toolCall", id: "t1", name: "read", arguments: {} }], {
					stopReason: "toolUse",
				}),
			),
		).toBe(false);
		expect(isEmptyAssistantTurn(makeAssistantMessage([], { stopReason: "error", errorMessage: "boom" }))).toBe(false);
		expect(isEmptyAssistantTurn(makeAssistantMessage([], { stopReason: "aborted" }))).toBe(false);
	});

	async function createSessionWithResponses(responses: AssistantMessage[]) {
		let callCount = 0;
		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: "Test", tools: [] },
			streamFn: () => {
				const msg = responses[Math.min(callCount, responses.length - 1)]!;
				callCount++;
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: msg });
					stream.push({ type: "done", reason: msg.stopReason === "length" ? "length" : "stop", message: msg });
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 5, provider: { maxRetryDelayMs: 5 } },
		});
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createModelRegistry(authStorage, tempDir);
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));

		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			resourceLoader: createTestResourceLoader(),
			modelRuntime: getModelRuntime(modelRegistry),
		});

		return { getCallCount: () => callCount };
	}

	it("retries once when a provider returns a single empty assistant turn and recovers", async () => {
		const { getCallCount } = await createSessionWithResponses([
			makeAssistantMessage([]),
			makeAssistantMessage([{ type: "text", text: "Recovered answer" }]),
		]);

		const events: Array<{ type: string; success?: boolean; attempt?: number }> = [];
		session.subscribe((ev) => {
			if (ev.type === "auto_retry_start" || ev.type === "auto_retry_end") {
				events.push({
					type: ev.type,
					success: "success" in ev ? ev.success : undefined,
					attempt: ev.attempt,
				});
			}
		});

		await session.prompt("Say hi");

		expect(getCallCount()).toBe(2);
		expect(events).toEqual([
			{ type: "auto_retry_start", success: undefined, attempt: 1 },
			{ type: "auto_retry_end", success: true, attempt: 1 },
		]);
		const lastMsg = session.messages[session.messages.length - 1] as AssistantMessage;
		expect(lastMsg.role).toBe("assistant");
		expect(lastMsg.content).toEqual([{ type: "text", text: "Recovered answer" }]);
	});

	it("bounds empty-turn retry to 1 attempt when consecutive turns stay empty", async () => {
		const { getCallCount } = await createSessionWithResponses([
			makeAssistantMessage([]),
			makeAssistantMessage([{ type: "text", text: "   " }]),
			makeAssistantMessage([{ type: "text", text: "Should never be reached" }]),
		]);

		const events: Array<{ type: string; success?: boolean; attempt?: number }> = [];
		session.subscribe((ev) => {
			if (ev.type === "auto_retry_start" || ev.type === "auto_retry_end") {
				events.push({
					type: ev.type,
					success: "success" in ev ? ev.success : undefined,
					attempt: ev.attempt,
				});
			}
		});

		await session.prompt("Say hi");

		expect(getCallCount()).toBe(2);
		expect(events).toEqual([
			{ type: "auto_retry_start", success: undefined, attempt: 1 },
			{ type: "auto_retry_end", success: false, attempt: 1 },
		]);
	});

	it("still retries an empty assistant turn when maxRetries is 0 (unlimited)", async () => {
		const { getCallCount } = await createSessionWithResponses([
			makeAssistantMessage([]),
			makeAssistantMessage([{ type: "text", text: "Recovered under unlimited" }]),
		]);
		session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } });

		await session.prompt("Say hi");

		expect(getCallCount()).toBe(2);
		const lastMsg = session.messages[session.messages.length - 1] as AssistantMessage;
		expect(lastMsg.content).toEqual([{ type: "text", text: "Recovered under unlimited" }]);
	});
});
