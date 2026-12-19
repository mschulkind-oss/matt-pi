import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
const at = Date.UTC(2026, 9, 9, 10, 20);
function tool(id: string) {
	const item = new ToolExecutionComponent(
		"read",
		id,
		{ path: id },
		{},
		undefined,
		{ requestRender() {} } as never,
		"/tmp",
	);
	item.updateResult({ content: [{ type: "text", text: id }], isError: false });
	return item;
}
const compaction = (timestamp: number) =>
	new CompactionSummaryMessageComponent({
		role: "compactionSummary",
		summary: "ORIGINAL SUMMARY",
		tokensBefore: 4000,
		timestamp,
	} as never);
test.each(["waiting for response", "streaming response"] as const)(
	"head-tail shares bounded visual slots with %s and recorded compaction",
	(description) => {
		const group = new RoutineToolTranscriptContainer();
		group.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		for (let i = 0; i < 7; i++) group.addChild(tool(`call-${i}`));
		group.addChild(compaction(at));
		const before = group.render(120).length;
		group.addChild(new ResponseWaitingComponent(at + 1000, description));
		const lines = group.render(120).map(stripAnsi);
		expect(lines).toHaveLength(before);
		expect(lines.at(-1)).toContain(description);
		expect(lines.at(-2)).toContain("compaction");
		expect(lines.join("\n")).not.toContain("call-6");
		group.setActivityPresentation("summary");
		expect(group.render(120).map(stripAnsi).join("\n")).toContain("7");
		expect(group.children).toHaveLength(9);
	},
);
test("head-tail keeps its budget through actual empty envelopes, streaming and arriving tools", () => {
	const group = new RoutineToolTranscriptContainer();
	group.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
	for (let i = 0; i < 8; i++) group.addChild(tool(`source-${i}`));
	group.addChild(compaction(at));
	const response = new AssistantMessageComponent();
	response.setActivityStart(at);
	response.updateContent(fauxAssistantMessage([]), true);
	const expected = group.render(120).length;
	group.addChild(response);
	expect(group.render(120)).toHaveLength(expected);
	response.updateContent(fauxAssistantMessage([{ type: "thinking", thinking: "", redacted: true }]), true);
	expect(group.render(120)).toHaveLength(expected);
	expect(group.render(120).map(stripAnsi).at(-1)).not.toContain("streaming response");
	response.updateContent(
		fauxAssistantMessage([{ type: "toolCall", id: "source-arrived", name: "read", arguments: { path: "actual" } }]),
		true,
	);
	group.addChild(tool("source-arrived"));
	expect(group.render(120)).toHaveLength(expected);
	expect(group.render(120).map(stripAnsi).join("\n")).not.toMatch(/waiting for response|streaming response/);
	group.setActivityPresentation("full");
	expect(group.render(120).map(stripAnsi).join("\n")).toContain("ORIGINAL SUMMARY");
});

test("compaction uses only its recorded event clock, never invented start or duration", () => {
	expect(compaction(at).activityRowData()).toMatchObject({ endedAt: at });
	expect(compaction(at).activityRowData().startedAt).toBeUndefined();
	expect(compaction(at).activityRowData().elapsedMs).toBeUndefined();
	for (const invalid of [NaN, Infinity, -1]) expect(compaction(invalid).activityRowData().endedAt).toBeUndefined();
});
test("reloaded actual compaction is inspectable without an added count notice", () => {
	const entries = [{ type: "compaction", timestamp: new Date(at).toISOString() }];
	const mode = {
		sessionManager: { getBranch: () => entries, getEntries: () => entries },
		renderSessionEntries() {},
		renderProjectTrustWarningIfNeeded() {},
		showStatus() {
			throw new Error("duplicate notice");
		},
	};
	(InteractiveMode.prototype as unknown as { renderInitialMessages(this: unknown): void }).renderInitialMessages.call(
		mode,
	);
});
test("ordinary communication has exactly one normal-background boundary before bounded live activity", () => {
	const group = new RoutineToolTranscriptContainer();
	group.addChild(new Text("ACTUAL NARRATION", 0, 0));
	group.addChild(tool("actual"));
	group.addChild(new ResponseWaitingComponent(at));
	const lines = group.render(120).map(stripAnsi);
	expect(lines[0].trimEnd()).toBe("ACTUAL NARRATION");
	expect(lines[1].trim()).toBe("");
	expect(lines[2].trim()).not.toBe("");
});
