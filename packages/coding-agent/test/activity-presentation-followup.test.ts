import type { AssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test, vi } from "vitest";
import { NestedCallRecorder } from "../src/core/nested-tool-calls.ts";
import { formatActivityClock, formatActivityRow } from "../src/modes/interactive/components/activity-row.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { NestedActivityItem } from "../src/modes/interactive/components/nested-activity.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const start = new Date(2026, 9, 8, 17, 22, 14).getTime();
const render = (component: { render(width: number): readonly string[] }, width = 120) =>
	stripAnsi(component.render(width).join("\n"));
function message(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		stopReason: "stop",
		timestamp: start,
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

test("a recorded codemode child renders its actual start and end clocks on the same row", () => {
	const item = new NestedActivityItem({
		id: "root/1",
		name: "read",
		args: '{"path":"source.ts"}',
		status: "ok",
		durationMs: 9,
		startedAt: start,
		endedAt: start + 9,
	});
	const line = render(item);
	expect(line.startsWith(formatActivityClock(start))).toBe(true);
	expect(line.endsWith(formatActivityClock(start + 9))).toBe(true);
	expect(item.activityRowData().elapsedMs).toBe(9);
});

test("canonical nested-call snapshots preserve actual wall clocks, including unfinished starts", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(start);
		const recorder = new NestedCallRecorder();
		const call = recorder.start({ type: "toolCall", id: "root/1", name: "read", arguments: { path: "source.ts" } });
		expect(recorder.snapshot()?.calls[0]).toMatchObject({ startedAt: start, status: "unfinished" });
		expect(recorder.snapshot()?.calls[0].endedAt).toBeUndefined();
		vi.setSystemTime(start + 100);
		recorder.finish(call, false, "");
		expect(recorder.snapshot()?.calls[0]).toMatchObject({ startedAt: start, endedAt: start + 100, status: "ok" });
	} finally {
		vi.useRealTimers();
	}
});

test("truncated edit previews stay human-readable instead of flashing raw JSON", () => {
	const args = '{"path":"source.ts","edits":[{"oldText":"unfinished';
	const item = new NestedActivityItem({ id: "root/1", name: "edit", args, status: "running" });
	expect(item.activityRowData().description).toBe("source.ts");
	expect(render(item)).not.toContain("oldText");
	item.setExpanded(true);
	expect(render(item)).toContain(args);
	const unknown = new NestedActivityItem({
		id: "root/2",
		name: "custom",
		args: '{"secret":"private',
		status: "running",
	});
	expect(unknown.activityRowData().description).toBe("custom");
});

test("status uses only one cell before duration, preserving metadata detail beside the description", () => {
	const line = stripAnsi(
		formatActivityRow(
			{
				type: "read",
				description: "source.ts",
				metadata: "ok extra",
				elapsedMs: 9,
				startedAt: start,
				endedAt: start + 9,
			},
			120,
		),
	);
	expect(line).toMatch(/^\d\d:\d\d:\d\d [AP]M ✓ 9ms/);
	expect(line).toContain("extra");
});

test.each(["summary", "head-tail", "list", "full"] as const)(
	"unknown live response stays in the status strip, never transcript under %s",
	(view) => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(start + 2000);
			const empty = message([]);
			const canonical = JSON.stringify(empty);
			const component = new AssistantMessageComponent();
			component.setActivityStart(start);
			component.updateContent(empty, true);
			const transcript = new RoutineToolTranscriptContainer();
			transcript.addChild(component);
			transcript.setActivityPresentation(view);
			const line = render(transcript);
			expect(line).not.toContain(formatActivityClock(start));
			expect(line).not.toContain("2.0s");
			expect(line).not.toContain("waiting for response");
			expect(JSON.stringify(empty)).toBe(canonical);
			component.updateContent(message([{ type: "thinking", thinking: "", redacted: true }]), true);
			expect(render(transcript)).not.toContain("streaming response");
			component.updateContent(message([{ type: "text", text: "Here is the answer." }]), true);
			expect(render(transcript)).toContain("Here is the answer.");
			expect(render(transcript)).not.toMatch(/waiting for response|streaming response/);
			component.updateContent(message([{ type: "toolCall", id: "tool", name: "read", arguments: {} }]), true);
			expect(render(transcript)).not.toContain("streaming response");
			component.updateContent(empty, false);
			expect(render(transcript)).not.toMatch(/waiting for response|streaming response/);
		} finally {
			vi.useRealTimers();
		}
	},
);

test("historical nested durations alone do not fabricate wall clocks", () => {
	const item = new NestedActivityItem({ id: "old/1", name: "read", args: "{}", status: "ok", durationMs: 9 });
	expect(item.activityRowData().startedAt).toBeUndefined();
	expect(item.activityRowData().endedAt).toBeUndefined();
});
