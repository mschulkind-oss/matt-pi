import type { AssistantMessage, ThinkingContent } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AssistantMessageComponent,
	ThinkingActivityItem,
} from "../src/modes/interactive/components/assistant-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

function redacted(index: number): ThinkingContent {
	return { type: "thinking", thinking: "[Reasoning redacted]", redacted: true, thinkingSignature: `opaque-${index}` };
}

function message(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		model: "global.openai.gpt-6.1-sol",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1000,
	};
}

function thinkingItems(component: AssistantMessageComponent): ThinkingActivityItem[] {
	return component
		.getTranscriptParts()
		.filter((part): part is ThinkingActivityItem => part instanceof ThinkingActivityItem);
}

describe("redacted thinking activity runs", () => {
	beforeEach(() => {
		initTheme("dark");
		vi.spyOn(Date, "now").mockReturnValue(9000);
	});
	afterEach(() => vi.restoreAllMocks());

	it("shows one row for adjacent encrypted blocks without changing the saved message", () => {
		const response = message([
			...Array.from({ length: 14 }, (_, index) => redacted(index)),
			{ type: "text", text: "answer" },
		]);
		const original = structuredClone(response);
		const component = new AssistantMessageComponent(response);
		component.applyThinkingTimings({
			v: 1,
			parts: Array.from({ length: 14 }, (_, index) => ({ index, startedAt: 1000, endedAt: 2000 + index * 100 })),
		});
		component.updateContent(response, false);
		const items = thinkingItems(component);
		expect(items).toHaveLength(1);
		expect(items[0].activityRowData()).toMatchObject({
			description: "Reasoning redacted",
			startedAt: 1000,
			endedAt: 3300,
			elapsedMs: 2300,
		});
		expect(response).toEqual(original);
	});

	it("keeps one row and its expansion while streaming later encrypted blocks", () => {
		const response = message([redacted(0)]);
		const component = new AssistantMessageComponent();
		component.setActivityStart(1000);
		component.updateContent(response, true);
		const first = thinkingItems(component)[0];
		first.setExpanded(true);
		component.markThinkingEnded(0, 2000);
		expect(first.activityRowData().endedAt).toBe(2000);
		response.content.push(redacted(1));
		component.updateContent(response, true);
		expect(thinkingItems(component)).toEqual([first]);
		expect(first.getExpanded()).toBe(true);
		expect(first.activityRowData()).toMatchObject({ elapsedMs: 8000 });
		expect(first.activityRowData().endedAt).toBeUndefined();
		// A delayed earlier block's end must not finish the growing run.
		component.markThinkingEnded(0, 2500);
		expect(first.activityRowData().endedAt).toBeUndefined();
		component.markThinkingEnded(1, 4000);
		expect(first.activityRowData()).toMatchObject({ endedAt: 4000, elapsedMs: 3000 });
		component.updateContent(response, false);
		expect(thinkingItems(component)).toEqual([first]);
		expect(first.activityRowData().elapsedMs).toBe(3000);
	});

	it("does not invent an end when a later saved block has no timing", () => {
		const response = message([redacted(0), redacted(1)]);
		const component = new AssistantMessageComponent(response);
		component.applyThinkingTimings({ v: 1, parts: [{ index: 0, startedAt: 1000, endedAt: 2000 }] });
		component.updateContent(response, false);
		expect(thinkingItems(component)).toHaveLength(1);
		expect(thinkingItems(component)[0].activityRowData().elapsedMs).toBeUndefined();
	});

	it.each([
		{ type: "text", text: "answer" } as const,
		{ type: "thinking", thinking: "Readable reasoning" } as const,
		{ type: "toolCall", id: "call-1", name: "read", arguments: {} } as const,
	])("keeps runs separate across a $type block", (boundary) => {
		const component = new AssistantMessageComponent(
			message([redacted(0), redacted(1), boundary, redacted(3), redacted(4)]),
		);
		const items = thinkingItems(component);
		expect(items.filter((item) => item.activityRowData().description === "Reasoning redacted")).toHaveLength(2);
		if (boundary.type === "thinking") expect(items).toHaveLength(3);
	});
});
