import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const recorded = vi.hoisted(() => ({ usage: {} as Record<string, unknown>, tier: "flex" }));
vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {}
	class BedrockRuntimeClient {
		middlewareStack = { add: () => undefined };
		async send() {
			return {
				$metadata: { httpStatusCode: 200 },
				stream: (async function* () {
					yield { messageStart: { role: "assistant" } };
					yield { messageStop: { stopReason: "end_turn" } };
					yield { metadata: { usage: recorded.usage, serviceTier: { type: recorded.tier } } };
				})(),
			};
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
		StopReason: { END_TURN: "end_turn" },
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { FIVE_MINUTES: "5m", ONE_HOUR: "1h" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: {},
		ToolResultStatus: {},
	};
});

import { anthropicMessagesApi } from "../../ai/src/api/anthropic-messages.lazy.ts";
import { bedrockConverseStreamApi } from "../../ai/src/api/bedrock-converse-stream.lazy.ts";
import { stream as legacyStream } from "../../ai/src/api/bedrock-converse-stream.ts";
import { openAIResponsesApi } from "../../ai/src/api/openai-responses.lazy.ts";
import type { AssistantMessage, Model } from "../../ai/src/types.ts";
import { normalizeContext } from "../../ai/src/utils/transcript.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "global.anthropic.claude-test",
	name: "Recorded model",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
};
const context = normalizeContext({ messages: [{ role: "user", content: "private prompt", timestamp: 0 }] });
const usage = {
	inputTokens: 100,
	outputTokens: 5,
	totalTokens: 1000105,
	cacheWriteInputTokens: 1000000,
	cacheDetails: [
		{ ttl: "1h", inputTokens: 150000 },
		{ ttl: "5m", inputTokens: 600000 },
		{ ttl: "1h", inputTokens: 250000 },
	],
	unmodeled: { count: 42 },
};
function writeMessage(message: AssistantMessage): AssistantMessage {
	const dir = mkdtempSync(join(tmpdir(), "billing-session-"));
	try {
		const manager = SessionManager.create(dir, join(dir, "sessions"));
		manager.appendMessage(message);
		const file = manager.getSessionFile();
		if (!file) throw new Error("No session file");
		const entries = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		return entries.find((entry) => entry.type === "message").message;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
async function response(id = model.id) {
	return writeMessage(
		await bedrockConverseStreamApi()
			.stream({ ...model, id }, context, {
				env: { AWS_BEDROCK_SKIP_AUTH: "1" },
				cacheRetention: "none",
				apiKey: "request-secret",
				onPayload: (payload) => ({
					...(payload as Record<string, unknown>),
					serviceTier: { type: "flex" },
					requestMetadata: { model: id, credential: "AKIAABCDEFGHIJKLMNOP" },
				}),
			})
			.result(),
	);
}
afterEach(() => vi.restoreAllMocks());
describe("assistant billing session lines", () => {
	it("preserves every pre-existing field and records all reported TTLs and raw usage", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1795000000123);
		vi.spyOn(performance, "now").mockReturnValue(0);
		recorded.usage = usage;
		const { billing: _legacyBilling, ...before } = writeMessage(
			await legacyStream(model, context, { env: { AWS_BEDROCK_SKIP_AUTH: "1" }, cacheRetention: "none" }).result(),
		);
		const after = await response();
		const { billing, ...oldFields } = after;
		expect(oldFields).toEqual(before);
		expect(billing).toMatchObject({
			tierRequested: "flex",
			tierApplied: "flex",
			cacheWrites: { "1h": 400000, "5m": 600000 },
			rawUsage: usage,
			rawUsageWithheld: false,
			modelRequested: model.id,
			modelId: model.id,
			inferenceProfile: "global.",
			region: "us-east-1",
			endpoint: "bedrock",
			startedAt: "2026-11-18T11:06:40.123Z",
			endedAt: "2026-11-18T11:06:40.123Z",
		});
	});
	it("leaves a non-Bedrock preparation failure uncounted", async () => {
		const openai: Model<"openai-responses"> = {
			...model,
			id: "gpt-test",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		};
		const fetch = vi.fn(() => Promise.reject(new Error("unexpected send")));
		const result = writeMessage(
			await openAIResponsesApi()
				.stream(openai, context, {
					apiKey: "offline-secret",
					fetch,
					onPayload: () => {
						throw new Error("preparation failed");
					},
				})
				.result(),
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("error");
		expect(result.billing?.attempt).toBeNull();
	});
	it("writes real Anthropic SSE usage, including both cache lifetimes, and keeps the final delta whole", async () => {
		const claude: Model<"anthropic-messages"> = {
			...model,
			id: "claude-test",
			api: "anthropic-messages",
			compat: undefined,
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
		};
		const finalUsage = {
			output_tokens: 2,
			service_tier: "standard",
			cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 11 },
			extra: { count: 9 },
		};
		const events = [
			{
				type: "message_start",
				message: {
					id: "msg_recorded",
					model: claude.id,
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_creation_input_tokens: 18,
						cache_creation: finalUsage.cache_creation,
					},
				},
			},
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: finalUsage },
			{ type: "message_stop" },
		];
		const result = writeMessage(
			await anthropicMessagesApi()
				.stream(claude, context, {
					apiKey: "offline-secret",
					cacheRetention: "none",
					fetch: async () =>
						new Response(
							events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
							{ headers: { "content-type": "text/event-stream" } },
						),
					onPayload: (body) => ({ ...(body as Record<string, unknown>), service_tier: "auto" }),
				})
				.result(),
		);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(result.billing).toMatchObject({
			rawUsage: finalUsage,
			rawUsageWithheld: false,
			tierRequested: "auto",
			tierApplied: "standard",
			cacheWrites: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 11 },
			responseId: "msg_recorded",
			attempt: null,
			awsRequestId: null,
		});
		expect(result.usage.provider?.raw).not.toEqual(finalUsage);
	});
	it("writes real OpenAI response events without substituting the requested tier for the applied tier", async () => {
		const openai: Model<"openai-responses"> = {
			...model,
			id: "gpt-test",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		};
		const rawUsage = {
			input_tokens: 10,
			output_tokens: 2,
			total_tokens: 12,
			input_tokens_details: { cached_tokens: 3, cache_write_tokens: 7 },
			extra: { count: 9 },
		};
		const event = {
			type: "response.completed",
			response: { id: "resp_recorded", status: "completed", output: [], usage: rawUsage },
		};
		const result = writeMessage(
			await openAIResponsesApi()
				.stream(openai, context, {
					apiKey: "offline-secret",
					cacheRetention: "none",
					fetch: async () =>
						new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
							headers: { "content-type": "text/event-stream" },
						}),
					onPayload: (body) => ({ ...(body as Record<string, unknown>), service_tier: "flex" }),
				})
				.result(),
		);
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(result.billing).toMatchObject({
			rawUsage,
			rawUsageWithheld: false,
			tierRequested: "flex",
			tierApplied: null,
			cacheWrites: null,
			responseId: "resp_recorded",
			attempt: null,
			awsRequestId: null,
		});
		expect(result.usage.provider?.raw).toEqual(rawUsage);
	});
	it("records Kimi flex from the post-hook payload, not a configured tier", async () => {
		recorded.usage = { inputTokens: 8, outputTokens: 3, totalTokens: 11 };
		expect((await response("moonshot.kimi-k3")).billing).toMatchObject({
			tierRequested: "flex",
			tierApplied: "flex",
			cacheWrites: null,
		});
	});
	it("does not replace OpenAI-on-Bedrock provider numbers with normalized cache writes", async () => {
		recorded.usage = {
			...usage,
			cacheWriteInputTokens: 94370000,
			cacheDetails: [{ ttl: "5m", inputTokens: 91630000 }],
		};
		const result = await response("openai.gpt-test");
		expect(result.billing?.rawUsage).toEqual(recorded.usage);
		expect(result.billing?.cacheWrites).toEqual({ "5m": 91630000 });
		expect(result.usage.cacheWrite).toBe(94370000);
	});
	it("keeps account ARNs and request metadata out of billing, but leaves message.model unchanged", async () => {
		recorded.usage = usage;
		const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-test";
		const result = await response(arn);
		expect(result.model).toBe(arn);
		expect(result.billing).toMatchObject({
			modelRequested: model.id,
			modelId: model.id,
			inferenceProfile: "global.",
		});
		expect(JSON.stringify(result.billing)).not.toMatch(
			/123456789012|arn:|AKIAABCDEFGHIJKLMNOP|request-secret|private prompt/,
		);
	});
	it("does not guess a model from an opaque application profile ARN", async () => {
		recorded.usage = usage;
		const result = await response("arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/opaque123");
		expect(result.billing).toMatchObject({ modelRequested: null, modelId: null, inferenceProfile: null });
	});
	it("withholds the whole raw usage object but keeps numeric facts, then retains clean usage verbatim", async () => {
		recorded.usage = {
			...usage,
			unmodeled: { nested: ["arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.model"] },
		};
		expect((await response()).billing).toMatchObject({
			rawUsage: null,
			rawUsageWithheld: true,
			cacheWrites: { "1h": 400000, "5m": 600000 },
		});
		recorded.usage = usage;
		expect((await response()).billing).toMatchObject({ rawUsage: usage, rawUsageWithheld: false });
	});
});
