import type { AssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { ResponseMetricsTracker, responseMetricsView, validResponseMetrics } from "../src/core/response-metrics.ts";

const message = (output = 0, content: AssistantMessage["content"] = []): AssistantMessage => ({
	role: "assistant",
	api: "openai-responses",
	provider: "fixture",
	model: "fixture",
	content,
	usage: {
		input: 0,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	timestamp: 100,
	stopReason: "stop",
});
test("waiting, delta, cumulative replacements, final freezing and retry/reset boundaries", () => {
	let now = 0;
	const tracker = new ResponseMetricsTracker(
		() => now,
		() => 100 + now,
	);
	tracker.begin(100);
	now = 1000;
	expect(responseMetricsView(tracker.snapshot()!).label).toBe("1.0s ↓ ? ? tok/s");
	tracker.observe(message(12), true);
	now = 2000;
	tracker.observe(message(12));
	expect(tracker.snapshot()!.outputTokens).toBe(12);
	expect(responseMetricsView(tracker.snapshot()!).rate).toBe("6.0 tok/s");
	tracker.observe(message(20), false, true);
	const frozen = tracker.snapshot();
	now = 99999;
	expect(tracker.snapshot()).toEqual(frozen);
	expect(validResponseMetrics(frozen)).toBe(true);
	tracker.begin(300);
	expect(tracker.snapshot()!.outputTokens).toBeUndefined();
	expect(tracker.snapshot()!.firstDeltaAt).toBeUndefined();
	tracker.reset();
	expect(tracker.snapshot()).toBeUndefined();
});
test("normalized zero stays unknown, observable text is explicit SDK estimate, opaque reasoning stays unknown", () => {
	const tracker = new ResponseMetricsTracker(
		() => 0,
		() => 100,
	);
	tracker.begin(100);
	tracker.observe(message());
	expect(tracker.snapshot()!.basis).toBe("unknown");
	tracker.observe(message(0, [{ type: "text", text: "observed text" }]), true);
	expect(responseMetricsView(tracker.snapshot()!).clock).toContain("↓ ~");
	tracker.observe(message(0, [{ type: "thinking", thinking: "", thinkingSignature: "opaque" }]));
	expect(tracker.snapshot()!.outputTokens).toBeUndefined();
	expect(validResponseMetrics(undefined)).toBe(false);
});
test("captures the provider's reasoning count without disturbing output or the opaque path", () => {
	const withReasoning = (
		output: number,
		reasoning: number,
		content: AssistantMessage["content"] = [],
	): AssistantMessage => {
		const built = message(output, content);
		return { ...built, usage: { ...built.usage, reasoning } };
	};
	const tracker = new ResponseMetricsTracker(
		() => 0,
		() => 100,
	);
	tracker.begin(100);
	tracker.observe(withReasoning(12, 4), true);
	expect(tracker.snapshot()!.reasoningTokens).toBe(4);
	expect(tracker.snapshot()!.outputTokens).toBe(12);
	expect(tracker.snapshot()!.basis).toBe("sdk-reported");
	// A reasoning count is independent of the output attestation: the opaque path still
	// drops outputTokens, while the provider's reported reasoning count survives.
	const opaqueTracker = new ResponseMetricsTracker(
		() => 0,
		() => 100,
	);
	opaqueTracker.begin(100);
	opaqueTracker.observe(
		withReasoning(0, 4, [
			{ type: "thinking", thinking: "", thinkingSignature: "opaque" },
			{ type: "text", text: "observed answer" },
		]),
		false,
		true,
	);
	expect(opaqueTracker.snapshot()!.outputTokens).toBeUndefined();
	expect(opaqueTracker.snapshot()!.basis).toBe("unknown");
	expect(opaqueTracker.snapshot()!.reasoningTokens).toBe(4);
	expect(validResponseMetrics(tracker.snapshot())).toBe(true);
	expect(validResponseMetrics({ ...tracker.snapshot(), reasoningTokens: -1 })).toBe(false);
	expect(validResponseMetrics({ ...tracker.snapshot(), reasoningTokens: 1.5 })).toBe(false);
});
for (const reason of ["error", "aborted"] as const)
	test(`preserves partial reported output on ${reason} with missing final usage`, () => {
		let now = 0;
		const tracker = new ResponseMetricsTracker(
			() => now,
			() => 100 + now,
		);
		tracker.begin(100);
		tracker.observe(message(9), true);
		now = 1000;
		tracker.observe({ ...message(), stopReason: reason }, false, true);
		expect(tracker.snapshot()!.outputTokens).toBe(9);
		expect(tracker.snapshot()!.phase).toBe(reason);
		expect(responseMetricsView(tracker.snapshot()!).rate).toBe("9.0 tok/s");
	});
test("holds ? tok/s until a full second elapses, for reported output", () => {
	let now = 0;
	const tracker = new ResponseMetricsTracker(
		() => now,
		() => 100 + now,
	);
	tracker.begin(100);
	// Reported usage landing 50ms in: 42 tokens over 50ms would read 840 tok/s.
	tracker.observe(message(42), true);
	now = 50;
	tracker.observe(message(42));
	expect(responseMetricsView(tracker.snapshot()!).rate).toBe("? tok/s");
	now = 999;
	tracker.observe(message(42));
	expect(responseMetricsView(tracker.snapshot()!).rate).toBe("? tok/s");
	now = 1000;
	tracker.observe(message(42));
	expect(responseMetricsView(tracker.snapshot()!).rate).toBe("42.0 tok/s");
});
test("holds the estimate display until a sane elapsedMs, prefix and all", () => {
	let now = 0;
	const tracker = new ResponseMetricsTracker(
		() => now,
		() => 100 + now,
	);
	tracker.begin(100);
	tracker.observe(message(0, [{ type: "text", text: "observed text" }]), true);
	now = 50;
	tracker.observe(message(0, [{ type: "text", text: "observed text" }]));
	expect(tracker.snapshot()!.basis).toBe("sdk-estimate");
	// An estimate over tens of ms would explode with a "~" prefix and look measured.
	expect(responseMetricsView(tracker.snapshot()!).rate).toBe("? tok/s");
});
