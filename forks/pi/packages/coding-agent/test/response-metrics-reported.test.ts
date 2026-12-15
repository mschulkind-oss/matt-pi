import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { ResponseMetricsTracker, validResponseMetrics } from "../src/core/response-metrics.ts";

test("raw total output presence distinguishes reported zero from normalized missing zero", () => {
	const tracker = new ResponseMetricsTracker(
		() => 1,
		() => 100,
	);
	const message = fauxAssistantMessage("");
	tracker.begin(100);
	tracker.observe(message);
	expect(tracker.snapshot()?.outputTokens).toBeUndefined();
	message.usage.provider = { raw: { input_tokens: 0 } };
	tracker.observe(message);
	expect(tracker.snapshot()?.outputTokens).toBeUndefined();
	message.usage.provider = { raw: { output_tokens: 0 } };
	tracker.observe(message, false, true);
	expect(tracker.snapshot()?.outputTokens).toBe(0);
	expect(tracker.snapshot()?.basis).toBe("sdk-reported");
});
test("reported output already includes reasoning; new metadata cannot capture content", () => {
	const tracker = new ResponseMetricsTracker(
		() => 1,
		() => 100,
	);
	const message = fauxAssistantMessage("PRIVATE");
	message.usage.output = 10;
	message.usage.reasoning = 4;
	tracker.begin(100);
	tracker.observe(message, true, true);
	expect(tracker.snapshot()?.outputTokens).toBe(10);
	expect(JSON.stringify(tracker.snapshot())).not.toContain("PRIVATE");
	expect(validResponseMetrics({ ...tracker.snapshot(), content: "PRIVATE" })).toBe(false);
});
