import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function makeAssistant(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

type RpcResponseRecord = {
	id?: string;
	type: string;
	command?: string;
	success?: boolean;
	data?: { messages: Array<Record<string, unknown>> };
};

function parseResponses(lines: string[], id: string): RpcResponseRecord[] {
	return lines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as RpcResponseRecord)
		.filter((rec) => rec.id === id && rec.type === "response" && rec.command === "get_messages");
}

describe("RPC get_messages includePreCompaction", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("returns full chronological branch when includePreCompaction is true, and active context by default", async () => {
		const tempDir = join(tmpdir(), `pi-rpc-get-messages-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		const sessionPath = join(tempDir, "compacted.jsonl");

		const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
		const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();

		const entries = [
			{ type: "session", version: 3, id: "sess-compacted", timestamp: iso(0), cwd: tempDir },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: iso(1),
				message: { role: "user", content: "pre-compaction question", timestamp: t0 + 1000 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: iso(2),
				message: makeAssistant("pre-compaction answer", t0 + 2000),
				responseMetrics: {
					version: 1,
					basis: "sdk-reported",
					phase: "finished",
					outputTokens: 20,
					startedAt: t0 + 1500,
					elapsedMs: 500,
					endedAt: t0 + 2000,
				},
				thinkingTimings: {
					v: 1,
					parts: [{ index: 0, startedAt: t0 + 1500, endedAt: t0 + 1700 }],
				},
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: "a1",
				timestamp: iso(3),
				customType: "note",
				content: "pre-compaction custom notice",
				display: true,
			},
			{
				type: "message",
				id: "u2",
				parentId: "cm1",
				timestamp: iso(4),
				message: {
					role: "user",
					content: [
						{ type: "text", text: "kept question before compaction" },
						{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" },
					],
					timestamp: t0 + 4000,
				},
			},
			{
				type: "message",
				id: "a2",
				parentId: "u2",
				timestamp: iso(5),
				message: makeAssistant("kept answer before compaction", t0 + 5000),
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: iso(10),
				summary: "Summary of pre-compaction turns",
				firstKeptEntryId: "u2",
				tokensBefore: 48000,
				startedAt: t0 + 7000,
				durationMs: 3000,
				contextTokenFacts: {
					version: 1,
					before: { tokens: 48000, estimated: false, basis: "provider-usage" },
					after: { tokens: 6000, estimated: true, basis: "sdk-message-estimator" },
				},
			},
			{
				type: "branch_summary",
				id: "b1",
				parentId: "c1",
				timestamp: iso(11),
				fromId: "a1",
				summary: "Notes from earlier branch",
			},
			{
				type: "message",
				id: "u3",
				parentId: "b1",
				timestamp: iso(12),
				message: { role: "user", content: "post-compaction question", timestamp: t0 + 12000 },
			},
			{
				type: "message",
				id: "a3",
				parentId: "u3",
				timestamp: iso(13),
				message: makeAssistant("post-compaction answer", t0 + 13000),
			},
		];
		writeFileSync(sessionPath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);

		const model = getModel("anthropic", "claude-sonnet-4-6");
		if (!model) throw new Error("Test model not found");

		const sessionManager = SessionManager.open(sessionPath, tempDir);
		const context = sessionManager.buildSessionContext();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: "Test",
				tools: [],
				messages: context.messages,
			},
		});
		const settingsManager = SettingsManager.create(tempDir, tempDir);
		const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
		const modelRegistry = await createInMemoryModelRegistry(authStorage);

		const session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd: tempDir,
			modelRuntime: getModelRuntime(modelRegistry),
			resourceLoader: createTestResourceLoader(),
		});

		const runtimeHost = {
			session,
			newSession: vi.fn(async () => ({ cancelled: true })),
			switchSession: vi.fn(async () => ({ cancelled: true })),
			fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
			dispose: vi.fn(async () => {}),
			setRebindSession: vi.fn(),
		} as unknown as AgentSessionRuntime;

		try {
			void runRpcMode(runtimeHost);
			await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
			const send = rpcIo.lineHandler!;

			// 1. Default get_messages (omitted includePreCompaction) -> active post-compaction context only
			send(JSON.stringify({ id: "m-default", type: "get_messages" }));
			await vi.waitFor(() => expect(parseResponses(rpcIo.outputLines, "m-default")).toHaveLength(1));
			const defaultMsgs = parseResponses(rpcIo.outputLines, "m-default")[0].data!.messages;
			expect(defaultMsgs.filter((m) => m.role !== "system").map((m) => m.role)).toEqual([
				"compactionSummary",
				"user",
				"assistant",
				"branchSummary",
				"user",
				"assistant",
			]);
			expect(defaultMsgs.some((m) => m.content === "pre-compaction question")).toBe(false);

			// 2. Explicit includePreCompaction: false -> identical to default
			send(JSON.stringify({ id: "m-false", type: "get_messages", includePreCompaction: false }));
			await vi.waitFor(() => expect(parseResponses(rpcIo.outputLines, "m-false")).toHaveLength(1));
			const falseMsgs = parseResponses(rpcIo.outputLines, "m-false")[0].data!.messages;
			expect(falseMsgs).toEqual(defaultMsgs);

			// 3. includePreCompaction: true -> full chronological branch including pre-compaction turns
			send(JSON.stringify({ id: "m-full", type: "get_messages", includePreCompaction: true }));
			await vi.waitFor(() => expect(parseResponses(rpcIo.outputLines, "m-full")).toHaveLength(1));
			const fullMsgs = parseResponses(rpcIo.outputLines, "m-full")[0].data!.messages;
			expect(fullMsgs.map((m) => m.role)).toEqual([
				"user",
				"assistant",
				"custom",
				"user",
				"assistant",
				"compactionSummary",
				"branchSummary",
				"user",
				"assistant",
			]);

			// Verify chronological order and preserved metadata
			expect(fullMsgs[0].content).toBe("pre-compaction question");
			expect((fullMsgs[1].content as Array<{ text: string }>)[0].text).toBe("pre-compaction answer");
			expect(fullMsgs[1].responseMetrics).toMatchObject({ basis: "sdk-reported", outputTokens: 20 });
			expect(fullMsgs[1].thinkingTimings).toEqual({
				v: 1,
				parts: [{ index: 0, startedAt: t0 + 1500, endedAt: t0 + 1700 }],
			});
			expect(fullMsgs[2]).toMatchObject({
				role: "custom",
				customType: "note",
				content: "pre-compaction custom notice",
				display: true,
			});
			// Base64 image blobs must be stripped from full-branch hydration payloads so multi-day
			// sessions with pasted screenshots never blow past NDJSON frame bounds.
			const u2Parts = fullMsgs[3].content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
			expect(u2Parts[0]).toEqual({ type: "text", text: "kept question before compaction" });
			expect(u2Parts[1]).toEqual({ type: "image", mimeType: "image/png", data: "" });
			expect(fullMsgs[5]).toMatchObject({
				role: "compactionSummary",
				summary: "Summary of pre-compaction turns",
				tokensBefore: 48000,
				startedAt: t0 + 7000,
				durationMs: 3000,
				timestamp: t0 + 10000,
				contextTokenFacts: {
					version: 1,
					before: { tokens: 48000, estimated: false, basis: "provider-usage" },
					after: { tokens: 6000, estimated: true, basis: "sdk-message-estimator" },
				},
			});
			expect(fullMsgs[6]).toMatchObject({
				role: "branchSummary",
				summary: "Notes from earlier branch",
				fromId: "a1",
			});
			expect(fullMsgs[7].content).toBe("post-compaction question");
			expect((fullMsgs[8].content as Array<{ text: string }>)[0].text).toBe("post-compaction answer");
		} finally {
			session.dispose();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
