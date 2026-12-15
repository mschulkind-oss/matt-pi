import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const stepfunRefusal =
	'451: {"message":"Provider returned error","code":451,"metadata":{"raw":"{\\"error\\":{\\"message\\":\\"The content you provided or machine outputted is blocked.\\",\\"type\\":\\"censorship_blocked\\"}}","provider_name":"StepFun","is_byok":false}}';

function seedOverThreshold(harness: Harness): void {
	const model = harness.session.model!;
	for (const label of ["old", "recent"]) {
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: label.padEnd(400, "x") }],
			timestamp: Date.now() - 2000,
		});
		const assistant = fauxAssistantMessage(label.padEnd(400, "y"), { timestamp: Date.now() - 1000 });
		harness.sessionManager.appendMessage({
			...assistant,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...assistant.usage, input: 5000, totalTokens: 5000 },
		});
	}
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

describe("AgentSession model fallback", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("switches to the configured fallback once and retries a refused turn", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			settings: {
				modelFallbacks: { "faux/faux-1": ["faux/faux-2"] },
			},
		});
		harnesses.push(harness);
		expect(harness.session.model?.id).toBe("faux-1");
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("fallback done"),
		]);
		await harness.session.prompt("continue");
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.eventsOfType("model_fallback")).toHaveLength(1);
		expect(harness.eventsOfType("model_fallback")[0]).toMatchObject({
			reason: "content-policy-refusal",
			fromModel: { id: "faux-1" },
			toModel: { id: "faux-2" },
		});
		expect(harness.getPendingResponseCount()).toBe(0);
		const last = harness.session.messages.filter((message) => message.role === "assistant").at(-1);
		expect(JSON.stringify(last?.content)).toContain("fallback done");
	});

	it("uses the fallback model to recover automatic compaction before the normal request", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			settings: {
				compaction: { reserveTokens: 10, keepRecentTokens: 150 },
				modelFallbacks: { "faux/faux-1": ["faux/faux-2"] },
			},
		});
		harnesses.push(harness);
		seedOverThreshold(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("fallback summary"),
			fauxAssistantMessage("recovered normal response"),
		]);
		await harness.session.prompt("continue");
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.eventsOfType("model_fallback")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
			aborted: false,
			willRetry: false,
			result: { summary: "fallback summary" },
		});
		expect(harness.getPendingResponseCount()).toBe(0);
	});
});
