import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * OpenAI models served through Bedrock Converse (e.g. `global.openai.gpt-5.6-terra`)
 * return encrypted reasoning as the opaque `redactedContent` member of
 * `reasoningContent`, not as `reasoningText`. The AWS SDK decodes the wire blob to
 * `Uint8Array`.
 * @see https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ReasoningContentBlockDelta.html
 */
const bedrockMock = vi.hoisted(() => {
	const redactedBase64 = "cnNuXzVaVnJpZjRKMGJYSXFtV2RsZWRqN1FJRmVOaWtSUWJF";
	return {
		redactedBase64,
		redactedBytes: new Uint8Array(Buffer.from(redactedBase64, "base64")),
		streamEvents: undefined as unknown[] | undefined,
	};
});

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}

	class BedrockRuntimeClient {
		// This conversion fixture has no HTTP body; accept SDK middleware registration.
		readonly middlewareStack = { add: vi.fn() };

		send(): Promise<unknown> {
			if (bedrockMock.streamEvents) {
				const events = bedrockMock.streamEvents;
				return Promise.resolve({
					$metadata: { httpStatusCode: 200 },
					stream: (async function* () {
						yield* events;
					})(),
				});
			}
			return Promise.reject(new Error("mock send"));
		}
	}

	class ConverseStreamCommand {
		readonly input: unknown;

		constructor(input: unknown) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: {
			END_TURN: "end_turn",
			STOP_SEQUENCE: "stop_sequence",
			MAX_TOKENS: "max_tokens",
			MODEL_CONTEXT_WINDOW_EXCEEDED: "model_context_window_exceeded",
			TOOL_USE: "tool_use",
		},
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import type { AssistantMessage, Context, Message, Model, ThinkingContent } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const gptModel: Model<"bedrock-converse-stream"> = {
	id: "global.openai.gpt-5.6-terra",
	name: "GPT-5.6 Terra (Global)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.ap-northeast-1.amazonaws.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

const emptyUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Mirrors the ConverseStream frames GPT-5.6 emits: encrypted reasoning, then text. */
function redactedReasoningEvents(): unknown[] {
	return [
		{ messageStart: { role: "assistant" } },
		{
			contentBlockDelta: {
				contentBlockIndex: 0,
				delta: { reasoningContent: { redactedContent: bedrockMock.redactedBytes } },
			},
		},
		{ contentBlockStop: { contentBlockIndex: 0 } },
		{ contentBlockDelta: { contentBlockIndex: 1, delta: { text: "done" } } },
		{ contentBlockStop: { contentBlockIndex: 1 } },
		{ messageStop: { stopReason: "end_turn" } },
	];
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: gptModel.id,
		usage: emptyUsage,
		stopReason,
		timestamp: Date.now(),
	};
}

const helloContext = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });

interface BedrockRequestPayload {
	messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
}

async function capturePayload(context: Context): Promise<BedrockRequestPayload> {
	let capturedPayload: BedrockRequestPayload | undefined;
	const s = streamBedrock(gptModel, normalizeContext(context), {
		cacheRetention: "none",
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			capturedPayload = payload as BedrockRequestPayload;
			return payload;
		},
	});
	for await (const event of s) {
		if (event.type === "error") break;
	}
	if (!capturedPayload) {
		throw new Error("Expected Bedrock payload to be captured before request abort");
	}
	return capturedPayload;
}

describe("Bedrock redacted reasoning", () => {
	beforeEach(() => {
		bedrockMock.streamEvents = undefined;
	});

	it("does not fail the stream when reasoning arrives as redactedContent", async () => {
		bedrockMock.streamEvents = redactedReasoningEvents();

		const response = await streamBedrock(gptModel, helloContext).result();

		expect(response.stopReason, response.errorMessage).not.toBe("error");
		// Reasoning precedes the answer, matching the order Bedrock streamed it.
		expect(response.content.map((c) => c.type)).toEqual(["thinking", "text"]);
		expect(response.content[1]).toEqual({ type: "text", text: "done" });
	});

	it("preserves the encrypted reasoning payload on the assistant message", async () => {
		bedrockMock.streamEvents = redactedReasoningEvents();

		const response = await streamBedrock(gptModel, helloContext).result();

		const thinking = response.content.find((c): c is ThinkingContent => c.type === "thinking");
		expect(thinking).toBeDefined();
		// Same representation Anthropic redacted thinking already uses: the opaque
		// payload rides in `thinkingSignature` with `redacted: true`.
		expect(thinking?.redacted).toBe(true);
		expect(thinking?.thinkingSignature).toBe(bedrockMock.redactedBase64);
		// The byte buffer is streaming scratch state: persisting it would bloat the
		// session, since a Uint8Array serializes to an index-keyed object.
		expect("redactedChunks" in thinking!).toBe(false);
	});

	it("joins many redacted deltas at one open content index into one block", async () => {
		const deltas = Array.from({ length: 1000 }, (_, index) => new Uint8Array([index % 251]));
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			...deltas.map((redactedContent) => ({
				contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent } } },
			})),
			{ contentBlockStop: { contentBlockIndex: 0 } },
			{ messageStop: { stopReason: "end_turn" } },
		];

		const response = await streamBedrock(gptModel, helloContext).result();

		const thinking = response.content.filter((block): block is ThinkingContent => block.type === "thinking");
		const expectedBytes = Buffer.concat(deltas.map((delta) => Buffer.from(delta)));
		expect(thinking).toHaveLength(1);
		expect(thinking[0].thinkingSignature).toBe(expectedBytes.toString("base64"));
		expect("redactedChunks" in thinking[0]).toBe(false);
		expect("index" in thinking[0]).toBe(false);
	});

	it("keeps many independently stopped redacted indices as separate blocks", async () => {
		const blockCount = 1000;
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			...Array.from({ length: blockCount }, (_, index) => [
				{
					contentBlockDelta: {
						contentBlockIndex: index,
						delta: { reasoningContent: { redactedContent: new Uint8Array([index % 251]) } },
					},
				},
				{ contentBlockStop: { contentBlockIndex: index } },
			]),
			{ messageStop: { stopReason: "end_turn" } },
		].flat();

		const response = await streamBedrock(gptModel, helloContext).result();

		const thinking = response.content.filter((block): block is ThinkingContent => block.type === "thinking");
		expect(thinking).toHaveLength(blockCount);
		expect(thinking.map((block) => block.thinkingSignature)).toEqual(
			Array.from({ length: blockCount }, (_, index) => Buffer.from([index % 251]).toString("base64")),
		);
		for (const block of thinking) {
			expect("redactedChunks" in block).toBe(false);
			expect("index" in block).toBe(false);
		}
	});

	it("does not replay redacted reasoning from a length-stopped assistant-only turn", async () => {
		const truncatedAssistant = assistantMessage(
			[{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true }],
			"length",
		);
		const savedAssistant = structuredClone(truncatedAssistant);
		const payload = await capturePayload({
			messages: [
				{ role: "user", content: "hello", timestamp: Date.now() },
				truncatedAssistant,
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		});

		expect(payload.messages).toEqual([
			{ role: "user", content: [{ text: "hello" }] },
			{ role: "user", content: [{ text: "continue" }] },
		]);
		expect(truncatedAssistant).toEqual(savedAssistant);
		expect(truncatedAssistant.content).toEqual([
			{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
		]);
	});

	it("preserves partial visible text while omitting length-stopped redacted reasoning", async () => {
		const truncatedAssistant = assistantMessage(
			[
				{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
				{ type: "text", text: "partial answer" },
			],
			"length",
		);
		const savedAssistant = structuredClone(truncatedAssistant);
		const payload = await capturePayload({
			messages: [
				{ role: "user", content: "hello", timestamp: Date.now() },
				truncatedAssistant,
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		});

		const assistant = payload.messages.find((message) => message.role === "assistant");
		expect(assistant?.content).toEqual([{ text: "partial answer" }]);
		expect(truncatedAssistant).toEqual(savedAssistant);
	});

	it.each(["error", "aborted"] as const)(
		"does not replay redacted reasoning from a %s assistant",
		async (stopReason) => {
			const failedAssistant = assistantMessage(
				[
					{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
					{ type: "text", text: "failed partial answer" },
				],
				stopReason,
			);
			const savedAssistant = structuredClone(failedAssistant);
			const payload = await capturePayload({
				messages: [
					{ role: "user", content: "hello", timestamp: Date.now() },
					failedAssistant,
					{ role: "user", content: "continue", timestamp: Date.now() },
				],
			});

			expect(payload.messages).toEqual([
				{ role: "user", content: [{ text: "hello" }] },
				{ role: "user", content: [{ text: "continue" }] },
			]);
			expect(failedAssistant).toEqual(savedAssistant);
		},
	);

	it("replays completed reasoning-only and independent redacted blocks unchanged", async () => {
		const secondBytes = new Uint8Array([0, 1, 127, 128, 255]);
		const secondSignature = Buffer.from(secondBytes).toString("base64");
		const reasoningOnly = assistantMessage([
			{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
		]);
		const twoBlocks = assistantMessage([
			{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
			{ type: "thinking", thinking: "", thinkingSignature: secondSignature, redacted: true },
		]);
		const payload = await capturePayload({
			messages: [
				{ role: "user", content: "hello", timestamp: Date.now() },
				reasoningOnly,
				twoBlocks,
				{ role: "user", content: "continue", timestamp: Date.now() },
			],
		});

		const assistants = payload.messages.filter((message) => message.role === "assistant");
		expect(assistants).toHaveLength(2);
		expect(assistants[0].content).toEqual([{ reasoningContent: { redactedContent: bedrockMock.redactedBytes } }]);
		expect(assistants[1].content).toEqual([
			{ reasoningContent: { redactedContent: bedrockMock.redactedBytes } },
			{ reasoningContent: { redactedContent: secondBytes } },
		]);
	});

	it("encodes the payload when the stream never sends contentBlockStop", async () => {
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			{
				contentBlockDelta: {
					contentBlockIndex: 0,
					delta: { reasoningContent: { redactedContent: bedrockMock.redactedBytes } },
				},
			},
			{ messageStop: { stopReason: "end_turn" } },
		];

		const response = await streamBedrock(gptModel, helloContext).result();

		const thinking = response.content.find((c): c is ThinkingContent => c.type === "thinking");
		expect(thinking?.thinkingSignature).toBe(bedrockMock.redactedBase64);
		// Streaming scratch state must not survive into the persisted message.
		expect("redactedChunks" in thinking!).toBe(false);
		expect("index" in thinking!).toBe(false);
	});

	it("joins encrypted reasoning split across deltas", async () => {
		const [head, tail] = [bedrockMock.redactedBytes.slice(0, 7), bedrockMock.redactedBytes.slice(7)];
		bedrockMock.streamEvents = [
			{ messageStart: { role: "assistant" } },
			{ contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: head } } } },
			{ contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { redactedContent: tail } } } },
			{ contentBlockStop: { contentBlockIndex: 0 } },
			{ messageStop: { stopReason: "end_turn" } },
		];

		const response = await streamBedrock(gptModel, helloContext).result();

		const thinking = response.content.find((c): c is ThinkingContent => c.type === "thinking");
		expect(thinking?.thinkingSignature).toBe(bedrockMock.redactedBase64);
		// The placeholder marks the block once, not once per delta.
		expect(thinking?.thinking).toBe("[Reasoning redacted]");
	});

	it("replays redacted reasoning as reasoningContent.redactedContent", async () => {
		const messages: Message[] = [
			{ role: "user", content: "hello", timestamp: Date.now() },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
					{ type: "text", text: "done" },
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: gptModel.id,
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: Date.now(),
			},
			{ role: "user", content: "continue", timestamp: Date.now() },
		];

		const payload = await capturePayload({ messages });

		const assistant = payload.messages.find((m) => m.role === "assistant");
		expect(assistant).toBeDefined();
		expect(assistant!.content).toEqual([
			{ reasoningContent: { redactedContent: bedrockMock.redactedBytes } },
			{ text: "done" },
		]);
	});

	it("replays redacted reasoning before the toolUse block it belongs to", async () => {
		// Bedrock rejects a tool continuation whose reasoning block is missing or
		// reordered, so the opaque payload must land ahead of the matching toolUse.
		const messages: Message[] = [
			{ role: "user", content: "read the file", timestamp: Date.now() },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: bedrockMock.redactedBase64, redacted: true },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "/tmp/a.txt" } },
				],
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				model: gptModel.id,
				usage: emptyUsage,
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "tool-1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: Date.now(),
			},
		];

		const payload = await capturePayload({ messages });

		const assistant = payload.messages.find((m) => m.role === "assistant");
		expect(assistant).toBeDefined();
		expect(assistant!.content).toEqual([
			{ reasoningContent: { redactedContent: bedrockMock.redactedBytes } },
			{ toolUse: { toolUseId: "tool-1", name: "read", input: { path: "/tmp/a.txt" } } },
		]);
	});
});
