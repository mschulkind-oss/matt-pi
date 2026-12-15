import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	inputs: [] as unknown[],
	respond: undefined as ((attempt: number) => Promise<unknown>) | undefined,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {
		constructor(options: { name: string; message: string }) {
			super(options.message);
			this.name = options.name;
		}
	}

	class BedrockRuntimeClient {
		readonly middlewareStack = { add: vi.fn() };

		send(command: { input: unknown }): Promise<unknown> {
			bedrockMock.inputs.push(structuredClone(command.input));
			return bedrockMock.respond!(bedrockMock.inputs.length);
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
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";
import { bedrockConverseStreamApi } from "../src/api/bedrock-converse-stream.lazy.ts";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-opus-5-5",
	name: "Claude Opus 5.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
	compat: { supportsStrictMode: true },
};

// Observed from live Bedrock with 20 optional parameters across strict tools.
const unionLimitMessage =
	"The model returned the following errors: Schemas contains too many parameters with union types (20 parameters with type arrays or anyOf). This causes exponential compilation cost. Reduce the number of nullable or union-typed parameters (limit: 16 parameters with unions).";

type ToolSpecInput = { toolSpec: { name: string; strict?: boolean; inputSchema: { json: unknown } } };
type CommandInput = { toolConfig: { tools: ToolSpecInput[] }; requestMetadata?: Record<string, string> };

function tool(name: string, strict?: "prefer" | "require"): Tool {
	return {
		name,
		description: "Look up a value",
		parameters: Type.Object({ value: Type.String(), optional: Type.Optional(Type.Number()) }),
		...(strict ? { constrainedSampling: { type: "json_schema", strict } } : {}),
	};
}

function sdkError(name: string, message: string): Error {
	return new BedrockRuntimeServiceException({ name, message, $fault: "client", $metadata: { httpStatusCode: 400 } });
}

function successResponse(): Promise<unknown> {
	return Promise.resolve({
		$metadata: { httpStatusCode: 200 },
		stream: (async function* () {
			yield { messageStart: { role: "assistant" } };
			yield { messageStop: { stopReason: "end_turn" } };
		})(),
	});
}

function run(tools: Tool[], onPayload?: (payload: unknown) => unknown, sessionId?: string) {
	return streamBedrock(
		model,
		normalizeContext({ tools, messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
		{ cacheRetention: "none", onPayload, sessionId },
	).result();
}

function strictFlags(): (boolean | undefined)[][] {
	return (bedrockMock.inputs as CommandInput[]).map((input) =>
		input.toolConfig.tools.map((tool) => tool.toolSpec.strict),
	);
}

// Regression tests for https://github.com/earendil-works/pi/issues/11416.
describe("Bedrock preferred strict tool fallback", () => {
	beforeEach(() => {
		bedrockMock.inputs = [];
	});

	afterEach(() => cleanupSessionResources());

	it("retries a strict tool limit rejection with preferred tools non-strict and keeps required tools strict", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();
		const onPayload = vi.fn((payload: unknown) => ({ ...(payload as object), requestMetadata: { team: "a" } }));

		const result = await run([tool("preferred", "prefer"), tool("required", "require"), tool("ordinary")], onPayload);

		expect(result.stopReason).toBe("stop");
		expect(onPayload).toHaveBeenCalledTimes(2);
		const [first, second] = bedrockMock.inputs as CommandInput[];
		expect(first.toolConfig.tools[0].toolSpec).toMatchObject({
			strict: true,
			inputSchema: {
				json: {
					required: ["value", "optional"],
					properties: { optional: { anyOf: [{ type: "number" }, { type: "null" }] } },
				},
			},
		});
		expect(second.toolConfig.tools[0].toolSpec.strict).toBeUndefined();
		expect(second.toolConfig.tools[0].toolSpec.inputSchema.json).toEqual({
			type: "object",
			properties: { value: { type: "string" }, optional: { type: "number" } },
			required: ["value"],
		});
		expect(second.toolConfig.tools[1]).toEqual(first.toolConfig.tools[1]);
		expect(second.toolConfig.tools[1].toolSpec.strict).toBe(true);
		expect(second.toolConfig.tools[2]).toEqual(first.toolConfig.tools[2]);
		expect(second.requestMetadata).toEqual({ team: "a" });
		expect(result.diagnostics?.filter((diagnostic) => diagnostic.type === "bedrock_strict_tools_fallback")).toEqual([
			expect.objectContaining({
				type: "bedrock_strict_tools_fallback",
				error: { message: unionLimitMessage },
				details: { reason: "strict_tool_limits_exceeded" },
			}),
		]);
	});

	it("counts the observed strict-schema retry without inventing a failed usage line", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();
		const result = await bedrockConverseStreamApi()
			.stream(
				model,
				normalizeContext({
					tools: [tool("preferred", "prefer")],
					messages: [{ role: "user", content: "Hello", timestamp: 1 }],
				}),
				{ cacheRetention: "none" },
			)
			.result();
		expect(result.stopReason).toBe("stop");
		expect(result.billing).toMatchObject({ attempt: 2, responseId: null, awsRequestId: null, rawUsage: null });
		expect(bedrockMock.inputs).toHaveLength(2);
	});

	it("leaves the attempt unknown when preparation fails before the first send", async () => {
		bedrockMock.respond = () => successResponse();
		const result = await bedrockConverseStreamApi()
			.stream(model, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }), {
				cacheRetention: "none",
				onPayload: () => {
					throw new Error("first preparation failed");
				},
			})
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.billing).toMatchObject({ attempt: null, awsRequestId: null });
		expect(bedrockMock.inputs).toHaveLength(0);
	});

	it("does not count a fallback preparation that fails before the second send", async () => {
		bedrockMock.respond = () =>
			Promise.reject(
				Object.assign(sdkError("ValidationException", unionLimitMessage), {
					$metadata: { requestId: "aws-first" },
				}),
			);
		let preparations = 0;
		const result = await bedrockConverseStreamApi()
			.stream(
				model,
				normalizeContext({
					tools: [tool("preferred", "prefer")],
					messages: [{ role: "user", content: "Hello", timestamp: 1 }],
				}),
				{
					cacheRetention: "none",
					onPayload: () => {
						if (++preparations === 2) throw new Error("fallback preparation failed");
					},
				},
			)
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.billing).toMatchObject({ attempt: 1, awsRequestId: "aws-first" });
		expect(bedrockMock.inputs).toHaveLength(1);
	});

	it("records the SDK request id on a failure before streaming", async () => {
		bedrockMock.respond = () =>
			Promise.reject(
				Object.assign(sdkError("ServiceUnavailableException", "recorded unavailable"), {
					$metadata: { requestId: "aws-failure", attempts: 9 },
				}),
			);
		const result = await bedrockConverseStreamApi()
			.stream(model, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }), {
				cacheRetention: "none",
			})
			.result();
		expect(result.stopReason).toBe("error");
		expect(result.billing).toMatchObject({ attempt: 1, responseId: null, awsRequestId: "aws-failure" });
	});

	it("does not retry without preferred strict tools", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", unionLimitMessage));

		const result = await run([tool("required", "require"), tool("ordinary")]);

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(`Validation error: ${unionLimitMessage}`);
		expect(bedrockMock.inputs).toHaveLength(1);
	});

	it("does not retry other validation errors", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", "messages: field required"));

		const result = await run([tool("preferred", "prefer")]);

		expect(result.stopReason).toBe("error");
		expect(bedrockMock.inputs).toHaveLength(1);
	});

	it("retries only once", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", unionLimitMessage));

		const result = await run([tool("preferred", "prefer")]);

		expect(result.stopReason).toBe("error");
		expect(bedrockMock.inputs).toHaveLength(2);
	});

	it("does not remember a rejection without a session", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();

		await run([tool("preferred", "prefer")]);
		await run([tool("preferred", "prefer")]);

		expect(strictFlags()).toEqual([[true], [undefined], [true]]);
	});

	// Regression tests for https://github.com/earendil-works/pi/issues/11626.
	it("sends preferred tools non-strict right away on later requests of a rejected session", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();
		const tools = [tool("preferred", "prefer"), tool("required", "require")];

		await run(tools, undefined, "rejected");
		const second = await run(tools, undefined, "rejected");
		await run(tools, undefined, "other");

		expect(second.stopReason).toBe("stop");
		// The fork records every settled stream, even when no strict-tool retry occurs.
		expect(second.diagnostics).toEqual([expect.objectContaining({ type: "bedrock_stream_observation" })]);
		expect(strictFlags()).toEqual([
			[true, true],
			[undefined, true],
			[undefined, true],
			[true, true],
		]);
	});

	it("tries strict sampling again after the session's resources are cleaned up", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();

		await run([tool("preferred", "prefer")], undefined, "cleaned");
		cleanupSessionResources("cleaned");
		await run([tool("preferred", "prefer")], undefined, "cleaned");

		expect(strictFlags()).toEqual([[true], [undefined], [true]]);
	});
});
