import { afterEach, describe, expect, it, vi } from "vitest";
import { BillingCapture } from "../src/api/lazy.ts";
import type { AssistantMessage, Model, StreamOptions } from "../src/types.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "us.model",
	name: "test",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100,
	maxTokens: 10,
};
function message(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}
async function captureUsage(usage: unknown, options?: StreamOptions, id = model.id) {
	const capture = new BillingCapture({ ...model, id }, options);
	capture.bedrockContext(
		"us-west-2",
		{ accessKeyId: "sdk-id", secretAccessKey: "sdk-secret", sessionToken: "sdk-token" },
		"bearer-token",
	);
	const hooks = capture.options(options);
	await hooks.onPayload?.({ modelId: id }, model);
	await hooks.onProviderStreamEvent?.({ metadata: { usage } }, model);
	const result = message();
	capture.finish(result);
	return result.billing;
}
afterEach(() => vi.restoreAllMocks());
describe("billing capture", () => {
	it("records response ids, unknown ids, and observed adapter retries", () => {
		const capture = new BillingCapture(model);
		const result = message();
		capture.finish(result);
		expect(result.billing).toMatchObject({ responseId: null, awsRequestId: null, attempt: null });
		capture.send();
		expect(result.billing?.attempt).toBe(1);
		result.responseId = "response-1";
		capture.bedrockRequestId("aws-1");
		capture.send();
		capture.finish(result);
		expect(result.billing).toMatchObject({ responseId: "response-1", awsRequestId: "aws-1", attempt: 2 });
	});
	it.each([
		"request-secret",
		"arn:aws:bedrock:us-east-1:123456789012:inference-profile/private",
		"AKIAABCDEFGHIJKLMNOP",
	])("withholds private response and AWS ids: %s", (id) => {
		const capture = new BillingCapture(model, { apiKey: "request-secret" });
		const result = { ...message(), responseId: id };
		capture.bedrockRequestId(id);
		capture.finish(result);
		expect(result.billing).toMatchObject({ responseId: null, awsRequestId: null });
	});
	it.each([
		["ARN at depth", { nested: ["arn:aws-us-gov:bedrock:us-gov-west-1:987654321098:foundation-model/foo"] }],
		["ARN in a key", { "arn:aws:bedrock:us-east-1:987654321098:inference-profile/foo": 1 }],
		["configured account in a string", { unknown: "prefix123456789012suffix" }],
		["configured account in a key", { "123456789012": 1 }],
		["access key shape", { unknown: "prefixAKIAABCDEFGHIJKLMNOPsuffix" }],
		["session access key shape", { unknown: "ASIA0123456789ABCDEF" }],
		["API key", { unknown: "api-secret" }],
		["header bearer", { unknown: "header-token" }],
		["SDK access key", { unknown: "sdk-id" }],
		["SDK secret", { unknown: "sdk-secret" }],
		["SDK session token", { unknown: "sdk-token" }],
		["Bedrock bearer", { unknown: "bearer-token" }],
	])("withholds %s whole", async (_name, usage) => {
		const billing = await captureUsage(
			{ inputTokens: 1, ...usage },
			{ apiKey: "api-secret", headers: { Authorization: "Bearer header-token" } },
			"arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.model",
		);
		expect(billing).toMatchObject({ rawUsage: null, rawUsageWithheld: true });
	});
	it("does not withhold an unused environment key or an account only named by a hook-rewritten ARN", async () => {
		const wireModel = { ...model, api: "openai-completions", provider: "openai" };
		const capture = new BillingCapture(wireModel, { apiKey: "active-key", env: { OPENAI_API_KEY: "unused-key" } });
		const hooks = capture.options();
		await hooks.onPayload?.(
			{ model: "arn:aws:bedrock:us-east-1:987654321098:inference-profile/us.model" },
			wireModel,
		);
		const usage = { extra: ["unused-key", "987654321098"] };
		await hooks.onProviderStreamEvent?.({ usage }, wireModel);
		const result = message();
		capture.finish(result);
		expect(result.billing).toMatchObject({ rawUsage: usage, rawUsageWithheld: false, modelId: "us.model" });
	});
	it("does not infer privacy from numbers, arbitrary strings, key names, or account-free ARNs", async () => {
		const usage = {
			account: 123456789012,
			secret: "unrelated",
			header: "harmless",
			model: "arn:aws:bedrock:us-east-1::foundation-model/foo",
		};
		expect(
			await captureUsage(usage, undefined, "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.model"),
		).toMatchObject({ rawUsage: usage, rawUsageWithheld: false });
	});
	it("uses post-hook replacement or mutation and does not infer a tier or a model sent on the wire", async () => {
		const capture = new BillingCapture(model);
		const hooks = capture.options<StreamOptions>({
			onPayload: (body) => {
				Object.assign(body as object, { modelId: "global.wire-model", serviceTier: { type: "priority" } });
			},
		});
		await hooks.onPayload?.({ modelId: "ignored" }, model);
		const result = message();
		capture.finish(result);
		expect(result.billing).toMatchObject({
			modelRequested: "us.model",
			modelId: "global.wire-model",
			inferenceProfile: "global.",
			tierRequested: "priority",
			tierApplied: null,
			endedAt: null,
		});
		const empty = new BillingCapture(model);
		const without = message();
		empty.finish(without);
		expect(without.billing).toMatchObject({
			modelId: null,
			tierRequested: null,
			rawUsage: null,
			rawUsageWithheld: false,
			region: null,
			endedAt: null,
		});
	});
	it("records final usage arrival, not stream termination or observer completion, and snapshots before observer mutation", async () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
		const capture = new BillingCapture(model);
		const usage = { inputTokens: 9, extra: { count: 3 } };
		const hooks = capture.options<StreamOptions>({
			onProviderStreamEvent: () => {
				clock.mockReturnValue(9000);
				usage.extra.count = 99;
			},
		});
		clock.mockReturnValue(2000);
		await hooks.onProviderStreamEvent?.({ metadata: { usage } }, model);
		clock.mockReturnValue(10000);
		await hooks.onProviderStreamEvent?.({ messageStop: { stopReason: "end_turn" } }, model);
		const result = message();
		capture.finish(result);
		expect(result.billing).toMatchObject({
			startedAt: "1970-01-01T00:00:01.000Z",
			endedAt: "1970-01-01T00:00:02.000Z",
			rawUsage: { inputTokens: 9, extra: { count: 3 } },
		});
	});
	it.each([
		[
			"anthropic-messages",
			{
				type: "message_start",
				message: {
					usage: {
						input_tokens: 10,
						service_tier: "standard",
						cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 11 },
					},
				},
			},
			{ type: "message_delta", usage: { output_tokens: 2 } },
			"standard",
		],
		[
			"openai-completions",
			{ usage: { prompt_tokens: 10 } },
			{ service_tier: "flex", usage: { completion_tokens: 2, unmodeled: [42] } },
			"flex",
		],
		[
			"openai-responses",
			{},
			{ type: "response.completed", response: { service_tier: "priority", usage: { input_tokens: 10 } } },
			"priority",
		],
		[
			"azure-openai-responses",
			{},
			{ type: "response.completed", response: { service_tier: "default", usage: { input_tokens: 10 } } },
			"default",
		],
		[
			"openai-codex-responses",
			{},
			{ type: "response.completed", response: { service_tier: "default", usage: { input_tokens: 10 } } },
			"default",
		],
		["google-generative-ai", {}, { usageMetadata: { promptTokenCount: 10 } }, null],
		["google-vertex", {}, { usageMetadata: { promptTokenCount: 10 } }, null],
		["mistral-conversations", {}, { usage: { prompt_tokens: 10 } }, null],
	] as const)("keeps the final %s usage object", async (api, first, last, tier) => {
		const wireModel = { ...model, api };
		const capture = new BillingCapture(wireModel);
		const hooks = capture.options();
		await hooks.onProviderStreamEvent?.(first, wireModel);
		await hooks.onProviderStreamEvent?.(last, wireModel);
		const result = message();
		capture.finish(result);
		const event = last as Record<string, unknown>;
		const raw = api.includes("responses")
			? (event.response as Record<string, unknown>).usage
			: (event.usageMetadata ?? event.usage);
		expect(result.billing).toMatchObject({ rawUsage: raw, rawUsageWithheld: false, tierApplied: tier });
		if (api === "anthropic-messages")
			expect(result.billing?.cacheWrites).toEqual({ ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 11 });
	});
	it("retains all TTL spellings, repeated counts, and zero without assuming a split", async () => {
		expect(
			(
				await captureUsage({
					cacheDetails: [
						{ ttl: "30m", inputTokens: 0 },
						{ ttl: "__proto__", inputTokens: 8 },
						{ ttl: "30m", inputTokens: 7 },
					],
				})
			)?.cacheWrites,
		).toEqual(JSON.parse('{"30m":7,"__proto__":8}'));
		expect((await captureUsage({ cacheWriteInputTokens: 9 }))?.cacheWrites).toBeNull();
	});
});
