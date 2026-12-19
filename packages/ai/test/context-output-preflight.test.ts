import { describe, expect, it } from "vitest";
import { clampMaxTokensToContext } from "../src/api/simple-options.ts";
import type { Model, TranscriptContext } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "capacity",
	name: "Capacity",
	provider: "openai",
	api: "openai-responses",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 4096,
};
function context(text: string): TranscriptContext {
	return normalizeContext({ messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }] });
}
describe("physical request headroom", () => {
	it("fails preflight rather than reducing exhausted normal output to one token", () => {
		expect(() => clampMaxTokensToContext(model, context("x".repeat(40000)), 4096)).toThrow(/context capacity/i);
	});
	it("does not manufacture a tiny recovery allowance when only a few tokens remain", () => {
		expect(() => clampMaxTokensToContext(model, context("x".repeat(16000)), 4096)).toThrow(/context capacity/i);
	});
	it("allows a deliberately small output request when physical room exists", () => {
		expect(clampMaxTokensToContext(model, context("classify"), 1)).toBe(1);
	});
	it("fits output against physical capacity rather than a smaller working policy", () => {
		expect(
			clampMaxTokensToContext(
				{ ...model, contextWindow: 1050000, workingContextWindow: 272000 },
				context("x".repeat(1080000)),
				32768,
			),
		).toBe(32768);
	});
});
