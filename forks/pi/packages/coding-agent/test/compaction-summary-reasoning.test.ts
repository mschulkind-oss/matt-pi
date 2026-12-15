import { performance } from "node:perf_hooks";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, type Model, normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateBranchSummary } from "../src/core/compaction/branch-summarization.ts";
import {
	type CompactionPreparation,
	compact,
	completeSummarization,
	generateSummary,
	generateSummaryWithUsage,
} from "../src/core/compaction/index.ts";
import { SummaryRequestBudget } from "../src/core/compaction/summary-recovery.ts";

const { completeSimpleMock, perfMarkMock } = vi.hoisted(() => ({
	completeSimpleMock: vi.fn(),
	perfMarkMock: vi.fn(),
}));

vi.mock("../src/core/startup-perf.ts", () => ({ perfMark: perfMarkMock }));

vi.mock("@earendil-works/pi-ai/compat", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai/compat")>();
	return {
		...actual,
		completeSimple: completeSimpleMock,
	};
});

function createModel(
	reasoning: boolean,
	maxTokens = 8192,
	compat?: Model<"anthropic-messages">["compat"],
): Model<"anthropic-messages"> {
	return {
		id: reasoning ? "reasoning-model" : "non-reasoning-model",
		name: reasoning ? "Reasoning Model" : "Non-reasoning Model",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens,
		...(compat ? { compat } : {}),
	};
}

const mockSummaryResponse: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "## Goal\nTest summary" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	usage: {
		input: 10,
		output: 10,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 20,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: Date.now(),
};

const mockToolCallResponse: AssistantMessage = {
	...mockSummaryResponse,
	content: [{ type: "toolCall", id: "tool-call-1", name: "read", arguments: { path: "README.md" } }],
	stopReason: "toolUse",
};

const messages: AgentMessage[] = [{ role: "user", content: "Summarize this.", timestamp: Date.now() }];

describe("generateSummary reasoning options", () => {
	beforeEach(() => {
		completeSimpleMock.mockReset();
		perfMarkMock.mockReset();
		completeSimpleMock.mockResolvedValue(mockSummaryResponse);
	});

	afterEach(() => vi.restoreAllMocks());

	it("diagnoses length recovery followed by an unknown provider abort without accepting a checkpoint", async () => {
		let now = 0;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		completeSimpleMock.mockImplementationOnce(async () => {
			now = 50;
			return { ...mockSummaryResponse, stopReason: "length", errorMessage: "PRIVATE PROVIDER BODY" };
		});
		completeSimpleMock.mockImplementationOnce(async () => {
			now = 150;
			return { ...mockSummaryResponse, stopReason: "aborted" };
		});
		await expect(generateSummary(messages, createModel(false), 2000, "PRIVATE KEY")).rejects.toThrow(/abort/i);
		const starts = perfMarkMock.mock.calls.filter(([event]) => event === "summary_request_start");
		const ends = perfMarkMock.mock.calls.filter(([event]) => event === "summary_request_end");
		expect(starts.map(([, detail]) => [detail.stage, detail.mode, detail.requests])).toEqual([
			["history", "direct", 1],
			["history", "concise", 2],
		]);
		expect(ends.map(([, detail]) => [detail.stop, detail.cause, detail.elapsedMs, detail.output])).toEqual([
			["length", "length", 50, 10],
			["aborted", "response_aborted", 100, 10],
		]);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				stop: "failed",
				cause: "response_aborted",
				requests: 2,
				elapsedMs: 150,
			}),
		);
		expect(new Set(starts.map(([, detail]) => detail.operationId)).size).toBe(1);
		expect(JSON.stringify(perfMarkMock.mock.calls)).not.toMatch(/PRIVATE|Summarize this|Test summary|https/);
	});

	it("records thrown cancellation without usage and preserves the original abort reason", async () => {
		const controller = new AbortController();
		const reason = new DOMException("PRIVATE abort reason", "AbortError");
		completeSimpleMock.mockImplementationOnce(async () => {
			controller.abort(reason);
			throw reason;
		});
		await expect(
			generateSummary(messages, createModel(false), 2000, "key", undefined, controller.signal),
		).rejects.toBe(reason);
		expect(perfMarkMock).toHaveBeenCalledWith(
			"summary_request_end",
			expect.objectContaining({
				stop: "threw",
				cause: "signal_aborted",
				requests: 1,
			}),
		);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				stop: "failed",
				cause: "signal_aborted",
				requests: 1,
			}),
		);
		expect(JSON.stringify(perfMarkMock.mock.calls)).not.toContain("PRIVATE");
	});

	it("shares an operation across history and turn-prefix requests and records completion", async () => {
		await compact(
			{
				firstKeptEntryId: "keep",
				messagesToSummarize: messages,
				turnPrefixMessages: messages,
				isSplitTurn: true,
				tokensBefore: 100,
				fileOps: { read: new Set(), written: new Set(), edited: new Set() },
				settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
			},
			createModel(false),
			"key",
		);
		const starts = perfMarkMock.mock.calls.filter(([event]) => event === "summary_request_start");
		expect(starts.map(([, detail]) => detail.stage)).toEqual(["history", "turn_prefix"]);
		expect(new Set(starts.map(([, detail]) => detail.operationId)).size).toBe(1);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				stop: "completed",
				cause: "complete",
				requests: 2,
			}),
		);
	});

	it("keeps a response failure distinct from a signal that aborts before the caller handles it", async () => {
		const controller = new AbortController();
		const reason = new DOMException("PRIVATE cancellation", "AbortError");
		completeSimpleMock.mockImplementationOnce(async () => {
			controller.abort(reason);
			return { ...mockSummaryResponse, stopReason: "error", errorMessage: "PRIVATE failure" };
		});
		await expect(
			generateSummary(messages, createModel(false), 2000, "key", undefined, controller.signal),
		).rejects.toBe(reason);
		expect(perfMarkMock).toHaveBeenCalledWith(
			"summary_request_end",
			expect.objectContaining({
				stop: "error",
				cause: "provider_error",
				signalAborted: 1,
			}),
		);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				stop: "failed",
				cause: "provider_error",
				signalAborted: 1,
			}),
		);
		expect(JSON.stringify(perfMarkMock.mock.calls)).not.toContain("PRIVATE");
	});

	it("identifies refinement requests without recording their source fragments", async () => {
		await generateSummary(
			[{ role: "user", content: "PRIVATE".repeat(1000), timestamp: 0 }],
			{ ...createModel(false), contextWindow: 5000 },
			100,
			"key",
		);
		const starts = perfMarkMock.mock.calls.filter(([event]) => event === "summary_request_start");
		expect(starts.length).toBeGreaterThan(1);
		expect(starts.every(([, detail]) => detail.mode === "refine" && detail.requestedMaxTokens === 80)).toBe(true);
		expect(starts).toHaveLength(completeSimpleMock.mock.calls.length);
		expect(JSON.stringify(perfMarkMock.mock.calls)).not.toContain("PRIVATE");
	});

	it("does not label a failed refinement operation complete after an earlier fragment succeeded", async () => {
		completeSimpleMock.mockResolvedValue({
			...mockSummaryResponse,
			content: [{ type: "text", text: "rolling checkpoint".repeat(400) }],
		});
		await expect(
			generateSummary(
				[{ role: "user", content: "source".repeat(1000), timestamp: 0 }],
				{ ...createModel(false), contextWindow: 5000 },
				100,
				"key",
			),
		).rejects.toThrow("Previous checkpoint, summary contract, and next source fragment cannot fit physical capacity");
		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(perfMarkMock).toHaveBeenCalledWith(
			"summary_request_end",
			expect.objectContaining({
				mode: "refine",
				cause: "complete",
				requests: 1,
			}),
		);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				mode: "refine",
				stop: "failed",
				cause: "unknown",
				requests: 1,
			}),
		);
	});

	it("diagnoses failed branch summaries even when no usage was reported", async () => {
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			stopReason: "error",
			errorMessage: "PRIVATE deterministic failure",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const result = await generateBranchSummary(
			[
				{
					type: "message",
					id: "source",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: messages[0],
				},
			],
			{ model: createModel(false), signal: new AbortController().signal },
		);
		expect(result.summary).toBeUndefined();
		expect(result.summaryRequests).toBe(1);
		expect(perfMarkMock).toHaveBeenCalledWith(
			"summary_request_end",
			expect.objectContaining({
				stage: "branch",
				stop: "error",
				cause: "provider_error",
				usageReported: 0,
			}),
		);
		expect(perfMarkMock).toHaveBeenLastCalledWith(
			"summary_operation_end",
			expect.objectContaining({
				stage: "branch",
				stop: "failed",
				cause: "provider_error",
				requests: 1,
			}),
		);
		expect(JSON.stringify(perfMarkMock.mock.calls)).not.toContain("PRIVATE");
	});

	it("keeps summary output and effort independent of reserve and caller thinking", async () => {
		await generateSummaryWithUsage(
			messages,
			createModel(true, 65536),
			2000,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"high",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{ maxTokens: 24000, thinkingLevel: "off" },
		);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({ maxTokens: 24000, reasoning: undefined });
	});

	it("uses independent summary policy for branch summaries", async () => {
		await generateBranchSummary(
			[
				{
					type: "message",
					id: "source-1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: messages[0],
				},
			],
			{
				model: createModel(true, 65536),
				apiKey: "test-key",
				signal: new AbortController().signal,
				summaryOptions: { maxTokens: 24000, thinkingLevel: "off" },
			},
		);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({ maxTokens: 24000 });
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("uses the provided thinking level for reasoning-capable models", async () => {
		const result = await generateSummaryWithUsage(
			messages,
			createModel(true),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(result.text).toBe("## Goal\nTest summary");
		expect(result.usage).toEqual(mockSummaryResponse.usage);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			reasoning: "medium",
			apiKey: "test-key",
		});
	});

	it.each(["", " \n "])("rejects empty completed summaries (%j)", async (text) => {
		completeSimpleMock.mockResolvedValue({ ...mockSummaryResponse, content: [{ type: "text", text }] });
		await expect(generateSummary(messages, createModel(false), 2000, "test-key")).rejects.toThrow(
			/budget.*exhausted/,
		);
	});

	it("preserves the string result from generateSummary", async () => {
		await expect(generateSummary(messages, createModel(false), undefined, "test-key")).resolves.toBe(
			"## Goal\nTest summary",
		);
	});

	it("uses fresh routing sessions without prompt caching", async () => {
		await generateSummary(messages, createModel(false), undefined, "test-key");
		await generateSummary(messages, createModel(false), undefined, "test-key");

		const requestOptions = completeSimpleMock.mock.calls.map((call) => call[2]);
		expect(requestOptions).toHaveLength(2);
		expect(requestOptions.every((options) => options?.cacheRetention === "none")).toBe(true);

		const sessionIds = requestOptions.map((options) => options?.sessionId);
		expect(sessionIds[0]).not.toBe(sessionIds[1]);
	});

	it("counts transient retries against the shared summary operation budget", async () => {
		completeSimpleMock.mockResolvedValue({
			...mockSummaryResponse,
			stopReason: "error",
			errorMessage: "terminated",
			content: [],
		});
		const budget = new SummaryRequestBudget(2);
		await expect(
			completeSummarization(
				createModel(false),
				normalizeContext({ messages: [] }),
				{ maxTokens: 1024 },
				undefined,
				{ enabled: true, maxRetries: 10, baseDelayMs: 0, maxAgentDelayMs: 0 },
				undefined,
				budget,
			),
		).rejects.toThrow(/budget.*exhausted/i);
		expect(completeSimpleMock).toHaveBeenCalledTimes(2);
		expect(budget.used).toBe(2);
		const ends = perfMarkMock.mock.calls.filter(([event]) => event === "summary_request_end");
		expect(ends.map(([, detail]) => [detail.requests, detail.stop, detail.cause])).toEqual([
			[1, "error", "provider_error"],
			[2, "error", "provider_error"],
		]);
	});

	it("honors caller-supplied routing session and tool choice without prompt caching", async () => {
		await completeSummarization(createModel(false), normalizeContext({ systemPrompt: "Summarize", messages: [] }), {
			sessionId: "current-routing-session",
			cacheRetention: "long",
			toolChoice: "auto",
		});

		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			sessionId: "current-routing-session",
			cacheRetention: "none",
			toolChoice: "auto",
		});
	});

	it("preserves the previous summary without an empty history request for a split turn", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			previousSummary: "previous checkpoint",
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		const result = await compact(preparation, createModel(false), "test-key");

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(result.summary).toContain("previous checkpoint");
		const requestContext = completeSimpleMock.mock.calls[0][1] as TranscriptContext;
		const prompt = JSON.stringify(requestContext.messages);
		// Regression test for #9652: clear boundaries and continuation wording avoid the reasoning-extraction false positive.
		expect(prompt).toContain("# Conversation\\n[User]: Summarize this.");
		expect(prompt).toContain("# Instructions\\nThe messages above are earlier context from an ongoing conversation.");
	});

	it("applies custom instructions to split-turn summaries", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			previousSummary: "previous checkpoint",
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};
		await compact(preparation, createModel(false), "test-key", undefined, "keep migration decisions");
		const prompt = JSON.stringify(completeSimpleMock.mock.calls[0][1]);
		expect(prompt).toContain("Additional focus: keep migration decisions");
	});

	it("rejects an aborted summary even when it contains partial text", async () => {
		completeSimpleMock.mockResolvedValue({ ...mockSummaryResponse, stopReason: "aborted" });
		await expect(generateSummary(messages, createModel(false), 4096, "key")).rejects.toThrow(/abort/i);
	});

	it("rejects tool calls from conversation summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);

		await expect(generateSummaryWithUsage(messages, createModel(false), undefined, "test-key")).rejects.toThrow(
			"Summarization attempted to call a tool",
		);
	});

	it("rejects tool calls from split-turn summaries", async () => {
		completeSimpleMock.mockResolvedValueOnce(mockToolCallResponse);
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		await expect(compact(preparation, createModel(false), "test-key")).rejects.toThrow(
			"Turn prefix summarization attempted to call a tool",
		);
	});

	it("recovers from a length-limited history response without accepting its partial text", async () => {
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		});

		const result = await generateSummaryWithUsage(messages, createModel(false), 2000, "test-key");
		expect(result.text).toBe("## Goal\nTest summary");
		expect(result.recovery.mode).toBe("concise");
		expect(result.text).not.toContain("partial");
	});

	it("recovers a length-limited split-turn summary without storing the partial text", async () => {
		completeSimpleMock.mockResolvedValueOnce({
			...mockSummaryResponse,
			stopReason: "length",
			content: [{ type: "text", text: "partial" }],
		});
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: [],
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 2000, keepRecentTokens: 20 },
		};

		const result = await compact(preparation, createModel(false), "test-key");
		expect(result.summary).toContain("Test summary");
		expect(result.summary).not.toContain("partial");
		expect(result.details).toMatchObject({ summaryRecovery: { requests: 2, stages: [{ mode: "concise" }] } });
	});

	it("does not set reasoning when thinking is off", async () => {
		await generateSummary(
			messages,
			createModel(true),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"off",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("does not set reasoning for non-reasoning models", async () => {
		await generateSummary(
			messages,
			createModel(false),
			undefined,
			"test-key",
			undefined,
			undefined,
			undefined,
			undefined,
			"medium",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({
			apiKey: "test-key",
		});
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("reasoning");
	});

	it("leaves Anthropic refusal fallback handling to pi-ai model metadata", async () => {
		await generateSummary(
			messages,
			createModel(true, 8192, {
				allowedFallbackModels: [
					{
						provider: "anthropic",
						model: "claude-opus-4-8",
						cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
					},
				],
			}),
			undefined,
			"test-key",
		);

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("does not set Anthropic refusal fallback for models without allowed fallback targets", async () => {
		await generateSummary(messages, createModel(true), undefined, "test-key");

		expect(completeSimpleMock).toHaveBeenCalledTimes(1);
		expect(completeSimpleMock.mock.calls[0][2]).not.toHaveProperty("refusalFallbacks");
	});

	it("combines usage from split-turn summaries", async () => {
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "entry-keep",
			messagesToSummarize: messages,
			turnPrefixMessages: messages,
			isSplitTurn: true,
			tokensBefore: 600000,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		};

		const result = await compact(preparation, createModel(false), "test-key");

		expect(result.usage).toEqual({
			...mockSummaryResponse.usage,
			input: 20,
			output: 20,
			totalTokens: 40,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false },
		});
	});
});
