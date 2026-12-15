import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import {
	AssistantMessageComponent,
	WorkflowSourceActivityItem,
} from "../src/modes/interactive/components/assistant-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const renderers = createAllToolRenderers();
const ui = { requestRender() {} } as unknown as TUI;
const source = "const results = await runs.all([]);\nreturn results;";

/** One assistant text block: the tagged fence alone, or surrounded by narration. */
function message({ surround = false, closed = true } = {}): AssistantMessage {
	const fence = `\`\`\`js workflow\n${source}${closed ? "\n```" : ""}`;
	return {
		role: "assistant",
		content: [{ type: "text", text: surround ? `Before.\n\n${fence}\n\nAfter.` : fence }],
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as AssistantMessage;
}

function tool(name: "read" | "bash") {
	const row = new ToolExecutionComponent(
		name,
		name,
		{ path: "/workspace/file.ts", command: "PRIVATE COMMAND", content: "hello" },
		{},
		renderers[name],
		ui,
		"/workspace",
	);
	row.setArgsComplete();
	row.markExecutionStarted();
	row.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	return row;
}

const text = (group: RoutineToolTranscriptContainer, width = 100) => stripAnsi(group.render(width).join("\n"));

/** A routine group whose folded workflow source sits directly between two tool calls. */
function workflowBetweenTools(assistant: AssistantMessageComponent): RoutineToolTranscriptContainer {
	const group = new RoutineToolTranscriptContainer();
	group.addChild(tool("read"));
	group.addChild(assistant);
	group.addChild(tool("bash"));
	return group;
}

function workflowItem(assistant: AssistantMessageComponent): WorkflowSourceActivityItem {
	const item = assistant
		.getTranscriptParts()
		.find((part): part is WorkflowSourceActivityItem => part instanceof WorkflowSourceActivityItem);
	if (!item) throw new Error("no workflow activity item");
	return item;
}

test("a folded workflow source joins the group and is counted in its summary", () => {
	const group = workflowBetweenTools(new AssistantMessageComponent(message()));
	group.setActivityPresentation("summary");
	const summary = text(group)
		.split("\n")
		.find((line) => line.includes("activity"))!;
	// Workflow source counts as its own category and adds no call.
	expect(summary).toContain("2 calls");
	expect(summary).toContain("1 source");
	expect(summary).toContain("1 file");
	expect(summary).toContain("1 shell");
	// The row itself is collapsed into the group summary, exactly like its neighbours' rows.
	expect(text(group)).not.toContain("workflow code");
	expect(text(group)).not.toContain("const results");
});

test("the folded row lists with its neighbours and keeps the message's accounted clock", () => {
	const start = new Date(2026, 9, 8, 9, 42, 17).getTime();
	const assistant = new AssistantMessageComponent(message());
	assistant.setActivityStart(start);
	const group = workflowBetweenTools(assistant);
	group.setActivityPresentation("head-tail");
	expect(text(group)).toContain("workflow code · 2 lines");
	group.setActivityPresentation("list");
	const body = text(group);
	expect(body).toContain("workflow code · 2 lines");
	expect(body).toContain("09:42:17 AM");
	expect(body).not.toContain("const results");
});

test("clicking the folded row expands and collapses it through the real transcript container", () => {
	const group = workflowBetweenTools(new AssistantMessageComponent(message()));
	group.setActivityPresentation("list");
	const click = () => {
		const lines = group.render(100);
		const y = lines.findIndex((line) => stripAnsi(line).includes("workflow code"));
		expect(y).toBeGreaterThanOrEqual(0);
		return group.handleMouse({
			type: "click",
			button: "left",
			x: 1,
			y,
			screenX: 1,
			screenY: y,
			width: 100,
			height: lines.length,
		} as TuiMouseEvent);
	};
	expect(click()?.handled).toBe(true);
	expect(text(group)).toContain("const results");
	expect(click()?.handled).toBe(true);
	expect(text(group)).not.toContain("const results");
});

test("narration around the fence stays readable and the row keeps its own group", () => {
	const original = message({ surround: true });
	const canonical = JSON.stringify(original);
	const group = new RoutineToolTranscriptContainer();
	group.addChild(new AssistantMessageComponent(original));
	group.setActivityPresentation("summary");
	const body = text(group);
	expect(body).toContain("Before.");
	expect(body).toContain("After.");
	expect(body).toContain("1 source");
	expect(body).not.toContain("const results");
	expect(JSON.stringify(original)).toBe(canonical);
});

test("a streaming draft stays folded in the group and closes to the final label", () => {
	const assistant = new AssistantMessageComponent();
	assistant.updateContent(message({ closed: false }), true);
	const group = new RoutineToolTranscriptContainer();
	group.addChild(assistant);
	group.setActivityPresentation("list");
	expect(text(group)).toContain("workflow code · draft · 2 lines");
	expect(text(group)).not.toContain("const results");
	assistant.updateContent(message(), false);
	expect(text(group)).toContain("workflow code · 2 lines");
});

test("a fence closed while streaming keeps its observed end; a rebuilt row keeps no duration", () => {
	const now = vi.spyOn(Date, "now");
	const start = new Date(2026, 9, 8, 9, 42, 17).getTime();

	const live = new AssistantMessageComponent();
	live.setActivityStart(start);
	now.mockReturnValue(start + 1000);
	live.updateContent(message({ closed: false }), true);
	now.mockReturnValue(start + 9600);
	live.updateContent(message(), true);
	const liveData = workflowItem(live).activityRowData();
	expect(liveData.startedAt).toBe(start);
	expect(liveData.endedAt).toBe(start + 9600);
	expect(liveData.elapsedMs).toBe(9600);

	const rebuilt = new AssistantMessageComponent();
	rebuilt.setActivityStart(start);
	rebuilt.updateContent(message(), false);
	const rebuiltData = workflowItem(rebuilt).activityRowData();
	expect(rebuiltData.startedAt).toBe(start);
	expect(rebuiltData.endedAt).toBeUndefined();
	expect(rebuiltData.elapsedMs).toBeUndefined();
	now.mockRestore();
});
