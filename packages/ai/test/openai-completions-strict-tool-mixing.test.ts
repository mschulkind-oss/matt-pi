import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import { resetStrictToolMixingRejectedForModel } from "../src/api/strict-tool-limits.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Regression for a live 2026-11-12 failure: Ionstream (a LiteLLM front end) answers a request whose tool array mixes
// strict and non-strict definitions with 400 "Cannot use strict tool with non-strict tool in the same request". The
// same request succeeds through Morph, DeepInfra and PrimeIntellect.
const mixingError = "Cannot use strict tool with non-strict tool in the same request";

// Measured 2026-11-13 through OpenRouter: StepFun refuses the same pi-shaped body with a generic
// `type: "input_invalid"` and no mention of tools at all. Removing every `strict` key makes it answer 200.
function stepfunInputInvalid(providerName = "StepFun"): { status: number; message: string; body: string } {
	return {
		status: 400,
		message: "400 Provider returned error",
		body: JSON.stringify({
			message: "Provider returned error",
			code: 400,
			metadata: {
				raw: JSON.stringify({ error: { message: "The input you provided is invalid", type: "input_invalid" } }),
				provider_name: providerName,
			},
		}),
	};
}

const mockState = vi.hoisted(() => ({
	/** Payloads of every request the adapter sent, in order. */
	params: [] as Array<{ tools?: Array<{ function?: { strict?: unknown } }> }>,
	/** Status and message the next request fails with; consumed once per attempt. */
	failures: [] as Array<{ status?: number; message: string; statusInMessageOnly?: boolean; body?: unknown }>,
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: (params: unknown) => {
					mockState.params.push(params as (typeof mockState.params)[number]);
					const failure = mockState.failures.shift();
					const stream = {
						async *[Symbol.asyncIterator]() {
							yield {
								id: "chatcmpl-test",
								choices: [{ index: 0, delta: { content: "ok" } }],
							};
							yield {
								id: "chatcmpl-test",
								choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
							};
						},
					};
					const promise = Promise.resolve(stream) as Promise<typeof stream> & {
						withResponse: () => Promise<{
							data: typeof stream;
							response: { status: number; headers: Headers };
						}>;
					};
					promise.withResponse = async () => {
						if (failure) {
							const error = failure.statusInMessageOnly
								? new Error(failure.message)
								: Object.assign(new Error(failure.message), { status: failure.status });
							if (failure.body !== undefined) Object.assign(error, { body: failure.body });
							throw error;
						}
						return { data: stream, response: { status: 200, headers: new Headers() } };
					};
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

const model: Model<"openai-completions"> = {
	id: "deepseek-v4.1-flash",
	name: "Test Model",
	api: "openai-completions",
	provider: "openrouter",
	baseUrl: "https://openrouter.ai/api/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 100,
	compat: { supportsStrictMode: true },
};

function strictTool(): Tool {
	return {
		name: "preferred",
		description: "Look up a value",
		parameters: Type.Object({ value: Type.String() }),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
	};
}

function ordinaryTool(): Tool {
	return {
		name: "ordinary",
		description: "Do something else",
		parameters: Type.Object({ value: Type.String() }),
	};
}

function context(tools: Tool[]) {
	return normalizeContext({
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
		tools,
	});
}

async function consume(tools: Tool[], sessionId?: string) {
	const stream = streamOpenAICompletions(model, context(tools), { apiKey: "test", sessionId });
	for await (const _event of stream) {
		void _event;
	}
	return stream.result();
}

/** The `strict` value of every function tool in a recorded request, `undefined` where the key is absent. */
function strictValues(index: number): unknown[] {
	return (mockState.params[index].tools ?? []).map((tool) => tool.function?.strict);
}

describe("openai-completions strict tool mixing", () => {
	beforeEach(() => {
		mockState.params = [];
		mockState.failures = [];
		// The model-keyed memory outlives a session by design, so a test that exercises it would
		// otherwise change what the next test sends.
		resetStrictToolMixingRejectedForModel(`openrouter/${model.id}`);
	});

	afterEach(() => cleanupSessionResources());

	it("omits strict on ordinary tools and sends strict: true only when requested", async () => {
		await consume([strictTool(), ordinaryTool()]);
		expect(strictValues(0)).toEqual([true, undefined]);
	});

	it("retries once without any strict key and keeps every schema non-strict", async () => {
		mockState.failures = [{ status: 400, message: mixingError }];
		const result = await consume([strictTool(), ordinaryTool()], "mixing");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(0)).toEqual([true, undefined]);
		expect(strictValues(1)).toEqual([undefined, undefined]);
		expect(mockState.params[1].tools?.[0].function).toMatchObject({
			parameters: { type: "object", properties: { value: { type: "string" } } },
		});
		expect(result.diagnostics?.[0]).toMatchObject({
			type: "openai_strict_tool_mixing_fallback",
			details: { reason: "strict_tool_mixing_rejected" },
		});
	});

	it("retries even when no tool is strict, because the provider's complaint outranks our reading", async () => {
		// Measured 2026-11-12 against Ionstream (LiteLLM over DeepSeek): it rejected a request for mixing
		// strict and non-strict tools while every tool in that request was non-strict. The guard used to
		// require a strict tool, concluded there was nothing to fix, and re-threw; this pins that the
		// provider's complaint is what decides, not our own detection.
		mockState.failures = [{ status: 400, message: mixingError }];
		const result = await consume([ordinaryTool()], "no-strict-tool");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(0)).toEqual([undefined]);
		expect(strictValues(1)).toEqual([undefined]);
		expect(result.diagnostics?.[0]).toMatchObject({
			type: "openai_strict_tool_mixing_fallback",
			details: { reason: "strict_tool_mixing_rejected" },
		});
	});

	it("retries OpenRouter strict-tool 404 once with every strict key stripped and remembers the route", async () => {
		mockState.failures = [
			{
				status: 404,
				message: "404 No endpoints found",
				body: JSON.stringify({
					error: {
						message: "No endpoints found. Filter by Strict Tool Compatibility: 0",
						code: 404,
					},
				}),
			},
		];
		const result = await consume([strictTool(), ordinaryTool()], "openrouter-404");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(0)).toEqual([true, undefined]);
		expect(strictValues(1)).toEqual([undefined, undefined]);

		mockState.params = [];
		await consume([strictTool(), ordinaryTool()], "openrouter-404-other-session");
		expect(mockState.params).toHaveLength(1);
		expect(strictValues(0)).toEqual([undefined, undefined]);
	});

	it("does not retry a mixing complaint on a request with no tools at all", async () => {
		mockState.failures = [{ status: 400, message: mixingError }];
		const result = await consume([], "no-tools");

		expect(result.stopReason).toBe("error");
		expect(mockState.params).toHaveLength(1);
	});

	it("skips strict right away afterwards, for the session and for the route", async () => {
		// The rejection is a property of the gateway, not of the conversation: once this model has
		// been refused, every later request through it in this process goes out non-strict on its
		// first attempt. A fleet starts a session per subagent run, so session-scoped memory alone
		// made each run pay the same wasted round trip.
		mockState.failures = [{ status: 400, message: mixingError }];
		await consume([strictTool(), ordinaryTool()], "remembered");
		await consume([strictTool(), ordinaryTool()], "remembered");
		await consume([strictTool(), ordinaryTool()], "other");

		expect(mockState.params).toHaveLength(4);
		expect(strictValues(2)).toEqual([undefined, undefined]);
		expect(strictValues(3)).toEqual([undefined, undefined]);
	});

	const failuresThatMustNotRetry = [
		{ name: "an unrelated 400", status: 400, message: "Invalid tool schema" },
		{ name: "a 500 carrying the mixing text", status: 500, message: mixingError },
	];
	it.each(failuresThatMustNotRetry)("does not retry $name", async ({ status, message }) => {
		mockState.failures = [{ status, message }];
		const result = await consume([strictTool(), ordinaryTool()], "unretried");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(message);
		expect(mockState.params).toHaveLength(1);
	});

	it("pays the retry once per route, not once per session", async () => {
		// A fleet starts a session per subagent run. With session-only memory every run paid the
		// same wasted round trip against a gateway whose behaviour had not changed, so the second
		// run here must go out non-strict on its FIRST attempt: one request, no retry.
		const rejection = {
			status: 400,
			message: "400 Provider returned error",
			body: JSON.stringify({
				message: "Provider returned error",
				metadata: { raw: JSON.stringify({ error: { message: mixingError } }) },
			}),
		};

		mockState.failures = [rejection];
		const first = await consume([strictTool(), ordinaryTool()], "session-a");
		expect(first.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);

		mockState.params = [];
		const second = await consume([strictTool(), ordinaryTool()], "session-b");
		expect(second.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(1);
		expect(strictValues(0)).toEqual([undefined, undefined]);
	});

	it("retries when the complaint is in the body rather than the message", async () => {
		// Measured 2026-11-12 through the OpenRouter upstream fronted by LiteLLM: the SDK threw an
		// error whose message was the gateway's generic "Provider returned error" and whose body
		// held the actual complaint. `formatProviderError` renders that as `400: <body>`, which is
		// how the real failure reads — and why searching the message alone never matched.
		mockState.failures = [
			{
				status: 400,
				message: "400 Provider returned error",
				body: JSON.stringify({
					message: "Provider returned error",
					code: 400,
					metadata: { raw: JSON.stringify({ error: { message: mixingError } }) },
				}),
			},
		];
		const result = await consume([strictTool(), ordinaryTool()], "complaint-in-body");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(1)).toEqual([undefined, undefined]);
	});

	it("retries when the status survives only in the rendered message", async () => {
		// Measured 2026-11-12 on an OpenRouter upstream fronted by LiteLLM: the rejection reached the
		// adapter as a plain Error whose message was the rendered "400: {...}" and which carried no
		// numeric `status`. Requiring `status === 400` therefore skipped a retry the message predicate
		// had already recognised, which looked exactly like the retry never running.
		mockState.failures = [
			{
				statusInMessageOnly: true,
				message: `400: ${JSON.stringify({ message: "Provider returned error", code: 400, raw: mixingError })}`,
			},
		];
		const result = await consume([strictTool(), ordinaryTool()], "status-in-message");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(1)).toEqual([undefined, undefined]);
	});

	it("retries StepFun's generic input_invalid with every strict key stripped", async () => {
		// StepFun does not implement strict tool schemas and refuses the whole request instead of ignoring the key;
		// its error names no tool, so only the measured provider behaviour can recognise it.
		mockState.failures = [stepfunInputInvalid()];
		const result = await consume([strictTool(), ordinaryTool()], "stepfun");

		expect(result.stopReason).toBe("stop");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(0)).toEqual([true, undefined]);
		expect(strictValues(1)).toEqual([undefined, undefined]);
		expect(result.diagnostics?.[0]).toMatchObject({
			type: "openai_strict_tool_mixing_fallback",
			details: { reason: "strict_tool_mixing_rejected" },
		});
	});

	it("does not retry an input_invalid from a provider not measured to refuse strict tools", async () => {
		// A generic invalid-input body is not evidence about strict tools on its own: only a provider measured to
		// refuse them earns the retry, so this one surfaces its own message after a single request.
		mockState.failures = [stepfunInputInvalid("DeepInfra")];
		const result = await consume([strictTool(), ordinaryTool()], "unmeasured");

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("The input you provided is invalid");
		expect(mockState.params).toHaveLength(1);
	});

	it("does not retry a generic input_invalid on a request with no tools at all", async () => {
		mockState.failures = [stepfunInputInvalid()];
		const result = await consume([], "stepfun-no-tools");

		expect(result.stopReason).toBe("error");
		expect(mockState.params).toHaveLength(1);
	});

	it("remembers a generic rejection for the session and the route", async () => {
		mockState.failures = [stepfunInputInvalid()];
		await consume([strictTool(), ordinaryTool()], "stepfun-remembered");

		mockState.params = [];
		await consume([strictTool(), ordinaryTool()], "stepfun-other-session");

		expect(mockState.params).toHaveLength(1);
		expect(strictValues(0)).toEqual([undefined, undefined]);
	});

	it("surfaces a second generic rejection rather than retrying again", async () => {
		mockState.failures = [stepfunInputInvalid(), stepfunInputInvalid()];
		const result = await consume([strictTool(), ordinaryTool()], "stepfun-twice");

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("already sent this request with every tool non-strict");
		expect(mockState.params).toHaveLength(2);
	});

	it("says in the error that the retry already happened, so the two failures can be told apart", async () => {
		// Without this, "we never retried" and "we retried and the gateway refused again" look identical
		// from outside: the diagnostic lands on an assistant message that a failed turn never persists.
		mockState.failures = [
			{ status: 400, message: mixingError },
			{ status: 400, message: mixingError },
		];
		const result = await consume([strictTool(), ordinaryTool()], "annotated");

		expect(result.stopReason).toBe("error");
		expect(mockState.params).toHaveLength(2);
		expect(strictValues(1)).toEqual([undefined, undefined]);
		expect(result.errorMessage).toContain("already sent this request with every tool non-strict");
	});

	it("surfaces a second rejection rather than retrying again", async () => {
		mockState.failures = [
			{ status: 400, message: mixingError },
			{ status: 400, message: mixingError },
		];
		const result = await consume([strictTool(), ordinaryTool()], "twice");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(mixingError);
		expect(mockState.params).toHaveLength(2);
	});
});
