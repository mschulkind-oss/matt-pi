import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const replay = vi.hoisted(() => ({ calls: 0, beforeSend: (_call: number) => {} }));
vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}
	class BedrockRuntimeClient {
		middlewareStack = { add: () => undefined };
		async send() {
			const call = ++replay.calls;
			replay.beforeSend(call);
			return {
				// Deliberately different from Pi's observed attempts: SDK retries are not receipts.
				$metadata: { httpStatusCode: 200, requestId: `aws-${call}`, attempts: 7 },
				stream: (async function* () {
					yield { messageStart: { role: "assistant" } };
					yield { metadata: { usage: { inputTokens: call * 10, outputTokens: call, totalTokens: call * 11 } } };
					if (call === 1)
						yield {
							serviceUnavailableException: {
								name: "ServiceUnavailableException",
								message: "recorded failure after usage",
							},
						};
					else yield { messageStop: { stopReason: "end_turn" } };
				})(),
			};
		}
	}
	class ConverseStreamCommand {
		constructor(readonlyInput: unknown) {
			this.input = readonlyInput;
		}
		readonly input: unknown;
	}
	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: { END_TURN: "end_turn" },
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { FIVE_MINUTES: "5m", ONE_HOUR: "1h" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: {},
		ToolResultStatus: {},
	};
});

import { bedrockConverseStreamApi } from "../../ai/src/api/bedrock-converse-stream.lazy.ts";
import type { AssistantMessage, Model } from "../../ai/src/types.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { type FileEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "us.recorded-model",
	name: "Recorded model",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
};
const dirs: string[] = [];
const sessions: AgentSession[] = [];
function directory() {
	const dir = mkdtempSync(join(tmpdir(), "billing-attempts-"));
	dirs.push(dir);
	return dir;
}
function entries(manager: SessionManager): FileEntry[] {
	return readFileSync(manager.getSessionFile()!, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}
function assistants(manager: SessionManager): AssistantMessage[] {
	return entries(manager).flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
	);
}
async function runReplay(onPayload?: () => void) {
	const dir = directory();
	replay.calls = 0;
	const manager = SessionManager.create(dir, join(dir, "sessions"));
	const auth = AuthStorage.inMemory({ "amazon-bedrock": { type: "api_key", key: "offline-test-key" } });
	const registry = await createModelRegistry(auth);
	const agent = new Agent({
		initialState: { model, systemPrompt: "Test", tools: [] },
		streamFn: (_model, context, options) =>
			bedrockConverseStreamApi().stream(model, context, {
				...options,
				env: { AWS_BEDROCK_SKIP_AUTH: "1" },
				cacheRetention: "none",
				onPayload,
			}),
	});
	const settings = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settingsManager: settings,
		cwd: dir,
		modelRuntime: getModelRuntime(registry),
		resourceLoader: createTestResourceLoader(),
	});
	sessions.push(session);
	replay.beforeSend = (call) => {
		if (call === 2) {
			const failed = assistants(manager).filter((message) => message.billing?.attempt !== null);
			expect(failed).toHaveLength(1);
			expect(failed[0]).toMatchObject({ stopReason: "error", usage: { input: 10, output: 1 } });
			expect(failed[0].billing).toMatchObject({ attempt: 1, awsRequestId: "aws-1", responseId: null });
		}
	};
	await session.prompt("Private test prompt");
	return { session, manager, agent };
}
afterEach(() => {
	for (const session of sessions.splice(0)) session.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	replay.beforeSend = () => {};
});
describe("session attempt receipts", () => {
	it("writes null for unknown facts on directly appended custom responses", () => {
		const dir = directory();
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.appendMessage({
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "error",
			timestamp: 0,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		expect(assistants(manager)[0].billing).toEqual({ responseId: null, attempt: null, awsRequestId: null });
	});
	it("writes usage before retry and numbers observed invocations rather than SDK retries", async () => {
		const { session, manager } = await runReplay();
		expect(replay.calls).toBe(2);
		const messages = assistants(manager);
		expect(messages).toHaveLength(2);
		expect(messages.map((message) => message.billing)).toMatchObject([
			{ attempt: 1, responseId: null, awsRequestId: "aws-1", rawUsage: { inputTokens: 10, outputTokens: 1 } },
			{ attempt: 2, responseId: null, awsRequestId: "aws-2", rawUsage: { inputTokens: 20, outputTokens: 2 } },
		]);
		expect(messages.map((message) => message.usage.input)).toEqual([10, 20]);
		expect(messages.map((message) => message.stopReason)).toEqual(["error", "stop"]);
		const billing = JSON.stringify(messages.map((message) => message.billing));
		expect(billing).not.toContain("Private test prompt");
		expect(billing).not.toContain("offline-test-key");
		replay.beforeSend = () => {};
		await session.prompt("Another logical request");
		expect(assistants(manager)[2].billing?.attempt).toBe(1);
	});
	it("does not turn an unsent adapter request into a counted attempt", async () => {
		const { manager } = await runReplay(() => {
			throw new Error("first preparation failed");
		});
		expect(replay.calls).toBe(0);
		expect(assistants(manager)).toHaveLength(1);
		expect(assistants(manager)[0].billing?.attempt).toBeNull();
	});
	it("keeps the sent count across a retry preparation failure", async () => {
		let preparations = 0;
		const { manager } = await runReplay(() => {
			if (++preparations === 2) throw new Error("ServiceUnavailableException: preparation failed");
		});
		expect(replay.calls).toBe(2);
		expect(assistants(manager).map((message) => message.billing?.attempt)).toEqual([1, null, 2]);
	});
	it("resumes with exactly the context that omitted the failed response before this change", async () => {
		const { manager } = await runReplay();
		const resumed = SessionManager.open(manager.getSessionFile()!);
		expect(resumed.buildSessionContext().messages).toEqual(
			JSON.parse(JSON.stringify(manager.buildSessionContext().messages)),
		);
		const legacy = entries(manager).map((entry) => {
			if (entry.type !== "message" || entry.message.role !== "assistant") return entry;
			const { billing: _billing, ...message } = entry.message;
			return { ...entry, message };
		});
		const previous = SessionManager.inMemory(manager.getCwd(), undefined, legacy).buildSessionContext().messages;
		const stripBilling = (messages: typeof previous) =>
			messages.map((message) => {
				if (message.role !== "assistant") return message;
				const { billing: _billing, ...rest } = message;
				return rest;
			});
		expect(stripBilling(resumed.buildSessionContext().messages)).toEqual(previous);
		expect(previous.filter((message) => message.role === "assistant")).toHaveLength(1);
	});
	it("counts both attempts once in token and cost totals", async () => {
		const { session, manager } = await runReplay();
		const messages = assistants(manager);
		expect(session.getSessionStats()).toMatchObject({
			assistantMessages: 2,
			tokens: { input: 30, output: 3, cacheRead: 0, cacheWrite: 0, total: 33 },
			cost: messages.reduce((sum, message) => sum + message.usage.cost.total, 0),
		});
	});
});
describe("session launch header", () => {
	it("copies only declared launch facts and cannot override the core header", () => {
		const dir = directory();
		const launch = { agentType: "worker", parentSession: "/wrong", id: "wrong", type: "wrong", content: "private" };
		const manager = SessionManager.create(dir, join(dir, "sessions"), {
			id: "original",
			parentSession: "/correct",
			launch,
		});
		manager.appendMessage({ role: "user", content: "test", timestamp: 0 });
		expect(entries(manager)[0]).toMatchObject({
			type: "session",
			id: "original",
			parentSession: "/correct",
			agentType: "worker",
		});
		expect(entries(manager)[0]).not.toHaveProperty("content");
		expect(entries(manager)[0]).not.toHaveProperty("depth");
		const fork = SessionManager.forkFrom(manager.getSessionFile()!, dir, join(dir, "forks"), {
			id: "forked",
			launch,
		});
		expect(fork.getHeader()).toMatchObject({
			type: "session",
			id: "forked",
			parentSession: manager.getSessionFile(),
			agentType: "worker",
		});
		expect(fork.getHeader()).not.toHaveProperty("content");
	});
	it("records only explicitly supplied launch facts and leaves parentSession unchanged", () => {
		const dir = directory();
		const launch = {
			parentSessionId: "parent-id",
			parentRunId: "run-id",
			agentType: "worker",
			depth: 1,
			requestedModel: "alias",
			requestedEffort: "medium",
			launchedAt: "2026-11-18T00:00:00.123Z",
		};
		const options = { id: "launched", parentSession: "/original/session.jsonl", launch };
		const manager = SessionManager.create(dir, join(dir, "sessions"), options);
		manager.appendMessage({ role: "user", content: "test", timestamp: 0 });
		expect(entries(manager)[0]).toMatchObject({ id: "launched", parentSession: options.parentSession, ...launch });
		expect(SessionManager.open(manager.getSessionFile()!).getHeader()).toMatchObject(launch);
		const ordinary = SessionManager.create(dir, join(dir, "sessions"));
		ordinary.appendMessage({ role: "user", content: "test", timestamp: 0 });
		for (const key of Object.keys(launch)) expect(entries(ordinary)[0]).not.toHaveProperty(key);
		manager.newSession({ id: "next", launch: { agentType: "scout" } });
		expect(manager.getHeader()).toMatchObject({ id: "next", agentType: "scout" });
		expect(manager.getHeader()).not.toHaveProperty("parentSessionId");
	});
});
