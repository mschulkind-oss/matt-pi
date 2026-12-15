import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test } from "vitest";
import { type ResponseMetrics, responseMetricsView } from "../src/core/response-metrics.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

const facts = (overrides: Partial<ResponseMetrics>): ResponseMetrics => ({
	version: 1,
	startedAt: 1000,
	elapsedMs: 2000,
	endedAt: 3000,
	basis: "sdk-reported",
	phase: "finished",
	...overrides,
});

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		stopReason: "stop",
		timestamp: 1000,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function renderThinking(metrics?: ResponseMetrics): string {
	const component = new AssistantMessageComponent();
	if (metrics) component.setResponseMetricsProvider(() => responseMetricsView(metrics));
	component.updateContent(assistant([{ type: "thinking", thinking: "inspect the source" }]), false);
	return stripAnsi(
		component
			.getTranscriptParts()
			.flatMap((part) => part.render(120))
			.join("\n"),
	);
}

test("a thinking row shows the reported reasoning count with a distinct reasoning marker", () => {
	const rendered = renderThinking(facts({ outputTokens: 120, reasoningTokens: 4 }));
	expect(rendered).toContain("✻ 4");
	// The row must not be readable as the response's total output, and a reported
	// reasoning count is never an estimate.
	expect(rendered).not.toContain("↓ 120");
	expect(rendered).not.toContain("✻ ~");
});

test("without a reported reasoning count the thinking row keeps the owning output and its estimate marker", () => {
	expect(renderThinking(facts({ outputTokens: 120 }))).toContain("↓ 120");
	expect(renderThinking(facts({ outputTokens: 7, basis: "sdk-estimate" }))).toContain("↓ ~7");
});

test("a thinking row with neither a reasoning nor an output count keeps an empty token cell", () => {
	const rendered = renderThinking(facts({ basis: "unknown" }));
	expect(rendered).not.toContain("↓");
	expect(rendered).not.toContain("✻");
});

test("a reasoning count is surfaced on the response metrics view", () => {
	expect(responseMetricsView(facts({ outputTokens: 120, reasoningTokens: 4 })).facts.reasoningTokens).toBe(4);
});
