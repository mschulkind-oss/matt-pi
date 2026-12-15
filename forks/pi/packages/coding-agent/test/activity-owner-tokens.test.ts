import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test } from "vitest";
import { responseMetricsView } from "../src/core/response-metrics.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { NestedActivityItem } from "../src/modes/interactive/components/nested-activity.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

const owner120 = responseMetricsView({
	version: 1,
	startedAt: 1000,
	elapsedMs: 2000,
	endedAt: 3000,
	outputTokens: 120,
	basis: "sdk-reported",
	phase: "finished",
});

function tool(): ToolExecutionComponent {
	return new ToolExecutionComponent(
		"read",
		"call-1",
		{ path: "source.ts" },
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		createAllToolRenderers().read,
		{ requestRender() {} } as any,
		"/workspace",
	);
}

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

test("a tool row shows the owning response's output tokens once it is known", () => {
	const row = tool();
	expect(stripAnsi(row.renderActivityRow(120)[0])).not.toContain("↓");
	row.setOwnerResponseOutput(120, false);
	expect(row.activityRowData().outputTokens).toBe(120);
	expect(stripAnsi(row.renderActivityRow(120)[0])).toContain("↓ 120");
	// An SDK-estimated count keeps the ~ prefix.
	row.setOwnerResponseOutput(120, true);
	expect(stripAnsi(row.renderActivityRow(120)[0])).toContain("↓ ~120");
	row.setOwnerResponseOutput(undefined, false);
	expect(row.activityRowData().outputTokens).toBeUndefined();
	expect(stripAnsi(row.renderActivityRow(120)[0])).not.toContain("↓");
});

test("a thinking row carries the output tokens of the response that emitted it", () => {
	const component = new AssistantMessageComponent();
	component.setResponseMetricsProvider(() => owner120);
	component.updateContent(assistant([{ type: "thinking", thinking: "inspect the source" }]), false);
	const rendered = stripAnsi(
		component
			.getTranscriptParts()
			.flatMap((part) => part.render(120))
			.join("\n"),
	);
	expect(rendered).toContain("↓ 120");
});

test("a thinking row without recorded request facts has no output cell", () => {
	const component = new AssistantMessageComponent();
	component.updateContent(assistant([{ type: "thinking", thinking: "inspect the source" }]), false);
	const rendered = stripAnsi(
		component
			.getTranscriptParts()
			.flatMap((part) => part.render(120))
			.join("\n"),
	);
	expect(rendered).not.toContain("↓");
});

test("a nested codemode child inherits the parent request's output tokens", () => {
	const item = new NestedActivityItem({ id: "root/1", name: "read", args: '{"path":"source.ts"}', status: "ok" });
	item.setOwnerResponseOutput(120, false);
	expect(item.activityRowData().outputTokens).toBe(120);
	expect(stripAnsi(item.renderActivityRow(120)[0])).toContain("↓ 120");
	item.setOwnerResponseOutput(undefined, false);
	expect(item.activityRowData().outputTokens).toBeUndefined();
});
