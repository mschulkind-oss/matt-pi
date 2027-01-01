import { describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import type { PerformanceAttemptRecord } from "../src/api/performance.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "selected",
	name: "Test",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.test/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 1000000, output: 2000000, cacheRead: 500000, cacheWrite: 3000000 },
	contextWindow: 10000,
	maxTokens: 100,
};
const context = normalizeContext({ messages: [{ role: "user", content: "SECRET PROMPT", timestamp: 0 }] });
function sse(events: unknown[]): Response {
	return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}
const okUsage = {
	prompt_tokens: 4,
	completion_tokens: 3,
	total_tokens: 7,
};
function okFetch(): Promise<Response> {
	return Promise.resolve(
		sse([
			{ choices: [{ delta: { content: "SECRET ANSWER" } }] },
			{ choices: [{ delta: {}, finish_reason: "stop" }], usage: okUsage },
		]),
	);
}

describe("api attempt purpose default", () => {
	it("stamps an unstated purpose as greppable 'unspecified', never silent 'unknown'", async () => {
		const records: PerformanceAttemptRecord[] = [];
		const result = await stream(model, context, {
			apiKey: "local-test",
			performance: { record: (record) => void records.push(record) },
			fetch: okFetch,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(records).toHaveLength(1);
		expect(records[0].purpose).toBe("unspecified");
	});
});

describe("api attempt cost", () => {
	it("records the session-grade costUsd from the terminal usage", async () => {
		const records: PerformanceAttemptRecord[] = [];
		const result = await stream(model, context, {
			apiKey: "local-test",
			performance: {
				record: (record) => void records.push(record),
				sessionId: "session",
				purpose: "assistant",
			},
			fetch: okFetch,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(records).toHaveLength(1);
		// input 4 @ $1/MTok + output 3 @ $2/MTok, the same calculateCost total sessions report.
		expect(records[0].cost).toEqual({ usd: 10, absentReason: null });
	});

	it("names the reason when a failed attempt carries no cost", async () => {
		const records: PerformanceAttemptRecord[] = [];
		const result = await stream(model, context, {
			apiKey: "local-test",
			maxRetries: 0,
			performance: { record: (record) => void records.push(record) },
			fetch: async () => new Response("boom", { status: 500 }),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(records).toHaveLength(1);
		expect(records[0].outcome).toBe("error");
		expect(records[0].cost).toEqual({ usd: null, absentReason: "error_or_aborted" });
	});
});

describe("api attempt content boundary", () => {
	it("persists token counts and timing but never message content", async () => {
		const records: PerformanceAttemptRecord[] = [];
		await stream(model, context, {
			apiKey: "local-test",
			performance: { record: (record) => void records.push(record) },
			fetch: okFetch,
		}).result();
		expect(records).toHaveLength(1);
		const json = JSON.stringify(records[0]);
		expect(json).not.toContain("SECRET ANSWER");
		expect(json).not.toContain("SECRET PROMPT");
		// Counts survive: the attempt still reports what the session needs for cost.
		expect(records[0].usage).toMatchObject({ output: 3, total: 7 });
	});
});
