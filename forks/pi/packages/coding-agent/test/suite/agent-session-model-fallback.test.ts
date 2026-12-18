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

describe("AgentSession model fallback (H5 model_error)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("switches to the fallback returned by model_error once and retries a refused turn", async () => {
		const observedEvents: Array<{ modelId: string; reason: string; visited: string[] }> = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("model_error", (event) => {
						observedEvents.push({
							modelId: event.model.id,
							reason: event.reason,
							visited: [...event.visited],
						});
						if (event.model.id === "faux-1") {
							return { fallbackModels: ["faux/faux-2"] };
						}
						return undefined;
					});
				},
			],
		});
		harnesses.push(harness);
		expect(harness.session.model?.id).toBe("faux-1");
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("fallback done"),
		]);
		await harness.session.prompt("continue");
		expect(harness.session.model?.id).toBe("faux-2");
		expect(observedEvents).toEqual([
			{
				modelId: "faux-1",
				reason: "content-policy-refusal",
				visited: ["faux/faux-1"],
			},
		]);
		expect(harness.eventsOfType("model_fallback")).toHaveLength(1);
		expect(harness.eventsOfType("model_fallback")[0]).toMatchObject({
			reason: "content-policy-refusal",
			fromModel: { id: "faux-1" },
			toModel: { id: "faux-2" },
		});
		expect(harness.getPendingResponseCount()).toBe(0);
		const assistantMessages = harness.session.messages.filter((message) => message.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(JSON.stringify(assistantMessages[0]?.content)).toContain("fallback done");
	});

	it("uses the fallback model from model_error to recover automatic compaction before the normal request", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			settings: {
				compaction: { reserveTokens: 10, keepRecentTokens: 150 },
			},
			extensionFactories: [
				(pi) => {
					pi.on("model_error", (event) => {
						if (event.model.id === "faux-1") {
							return { fallbackModel: "faux/faux-2" };
						}
						return undefined;
					});
				},
			],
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

	it("runs handlers in registration order, skips unknown/visited candidates, and caps at maxFallbackHops=3", async () => {
		const callOrder: string[] = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-3", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-4", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-5", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("model_error", () => {
						callOrder.push("h1-unknown");
						return { fallbackModel: "faux/does-not-exist" };
					});
					pi.on("model_error", (event) => {
						callOrder.push(`h2-${event.model.id}`);
						const nextMap: Record<string, string[]> = {
							"faux-1": ["faux/faux-1", "faux/faux-2"],
							"faux-2": ["faux/faux-3"],
							"faux-3": ["faux/faux-4"],
							"faux-4": ["faux/faux-5"],
						};
						return { fallbackModels: nextMap[event.model.id] ?? [] };
					});
					pi.on("model_error", () => {
						callOrder.push("h3-should-not-run-when-h2-wins");
						return { fallbackModel: "faux/faux-5" };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
		]);
		await harness.session.prompt("continue");
		expect(harness.session.model?.id).toBe("faux-4");
		expect(harness.eventsOfType("model_fallback")).toHaveLength(3);
		expect(callOrder).toEqual(["h1-unknown", "h2-faux-1", "h1-unknown", "h2-faux-2", "h1-unknown", "h2-faux-3"]);
	});

	it("catches and logs throwing model_error handlers so the original error surfaces verbatim", async () => {
		const runnerErrors: Array<{ event: string; error: string }> = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 },
				{ id: "faux-2", contextWindow: 128000, workingContextWindow: 4000 },
			],
			tools: [],
			extensionFactories: [
				(pi) => {
					pi.on("model_error", () => {
						throw new Error("handler exploded");
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.extensionRunner.onError((err) => {
			runnerErrors.push({ event: err.event, error: err.error });
		});
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: stepfunRefusal }),
		]);
		await harness.session.prompt("continue");
		expect(harness.session.model?.id).toBe("faux-1");
		expect(runnerErrors).toEqual([{ event: "model_error", error: "handler exploded" }]);
		const last = harness.session.messages.filter((m) => m.role === "assistant").at(-1);
		expect(last?.stopReason).toBe("error");
		expect(last?.errorMessage).toBe(stepfunRefusal);
	});
});
