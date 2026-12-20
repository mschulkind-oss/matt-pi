import { beforeEach, describe, expect, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	responders: [] as Array<() => Promise<unknown>>,
	middlewares: [] as Array<(next: (args: unknown) => Promise<unknown>) => (args: unknown) => Promise<unknown>>,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {
		$metadata: { httpStatusCode?: number };
		constructor(options: { name: string; message: string; httpStatusCode?: number; $metadata?: { httpStatusCode?: number } }) {
			super(options.message);
			this.name = options.name;
			this.$metadata = { httpStatusCode: options.$metadata?.httpStatusCode ?? options.httpStatusCode };
		}
	}

	class BedrockRuntimeClient {
		readonly middlewareStack = {
			add: (middleware: never) => {
				bedrockMock.middlewares.push(middleware);
			},
		};

		// Runs the registered deserialize middleware once per SDK attempt, retrying failed attempts
		// the way the SDK retry layer does: each attempt is a fresh invocation of the chain.
		async send(command: { input: unknown }): Promise<unknown> {
			let lastError: unknown;
			for (const respond of bedrockMock.responders) {
				const baseNext: (args: unknown) => Promise<unknown> = async () => {
					const output = await respond();
					return { output, response: { statusCode: 200 } };
				};
				const chain = bedrockMock.middlewares.reduceRight(
					(next, middleware) => middleware(next),
					baseNext,
				);
				try {
					const result = (await chain({ input: command.input })) as { output: unknown };
					return result.output;
				} catch (error) {
					lastError = error;
				}
			}
			throw lastError;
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
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import type { Model } from "../src/types.ts";
import type { PerformanceAttemptRecord } from "../src/api/performance.ts";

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
};

function completedStream() {
	return {
		$metadata: { httpStatusCode: 200, requestId: "req-ok" },
		stream: (async function* () {
			yield { messageStart: { role: "assistant" } };
			yield { messageStop: { stopReason: "end_turn" } };
		})(),
	};
}

function streamFailsAfterHeaders() {
	return {
		$metadata: { httpStatusCode: 200, requestId: "req-broken" },
		stream: (async function* () {
			yield { messageStart: { role: "assistant" } };
			throw new Error("connection reset mid-stream");
		})(),
	};
}

describe("Bedrock transport attempts are reported with their settled outcome", () => {
	beforeEach(() => {
		bedrockMock.responders = [];
		bedrockMock.middlewares = [];
	});

	it("reports a stream that fails after headers as an error, not a success", async () => {
		bedrockMock.responders = [async () => streamFailsAfterHeaders()];
		const records: PerformanceAttemptRecord[] = [];
		const result = await streamBedrock(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
			{ performance: { record: (r: PerformanceAttemptRecord) => records.push(r) } } as never,
		).result();
		expect(result.stopReason).toBe("error");
		expect(records).toHaveLength(1);
		expect(records[0].outcome).toBe("error");
	});

	it("reports each SDK-internal retry as its own attempt with its own outcome", async () => {
		bedrockMock.responders = [
			async () => {
				throw new BedrockRuntimeServiceException({
					name: "ThrottlingException",
					message: "slow down",
					$fault: "server",
					$metadata: { httpStatusCode: 503 },
				});
			},
			async () => completedStream(),
		];
		const records: PerformanceAttemptRecord[] = [];
		await streamBedrock(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never,
			{ performance: { record: (r: PerformanceAttemptRecord) => records.push(r) } } as never,
		).result();
		expect(records.map((r) => r.outcome)).toEqual(["error", "success"]);
		expect(records[0].httpStatus).toBe(503);
	});
});
