import type { TUI } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { serializeConversation } from "../src/core/compaction/utils.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const ui = { requestRender() {} } as unknown as TUI;
const renderers = createAllToolRenderers();
function call(name = "read", done = true) {
	const row = new ToolExecutionComponent(
		name,
		name,
		{},
		{},
		renderers[name as keyof typeof renderers],
		ui,
		process.cwd(),
	);
	row.setArgsComplete();
	if (done) row.updateResult({ content: [], isError: false });
	return row;
}
const text = (group: RoutineToolTranscriptContainer, width = 240) => stripAnsi(group.render(width).join("\n"));
test("aggregate anchor, count/category cells and right suffix remain fixed through digits, plurals, lifecycle and overtake", () => {
	const group = new RoutineToolTranscriptContainer();
	const running = call("bash", false);
	group.addChild(running);
	for (let i = 0; i < 8; i++) group.addChild(call());
	const positions = (line: string) => [
		line.indexOf("call"),
		line.indexOf("file"),
		line.indexOf("shell"),
		line.indexOf("preparing"),
		line.indexOf("/"),
	];
	const first = text(group);
	expect(first.startsWith("· activity")).toBe(true);
	const offsets = positions(first);
	group.addChild(call());
	expect(positions(text(group))).toEqual(offsets);
	for (let i = 0; i < 90; i++) group.addChild(call());
	expect(positions(text(group))).toEqual(offsets);
	for (let i = 0; i < 110; i++) group.addChild(call("bash"));
	expect(text(group).indexOf("file")).toBe(offsets[1]);
	expect(text(group).indexOf("shell")).toBe(offsets[2]);
	running.markExecutionStarted();
	const active = text(group);
	expect(active.indexOf("running")).toBe(offsets[3]);
	running.updateResult({ content: [], isError: true });
	expect(text(group).indexOf("completed")).toBe(offsets[3]);
	expect(text(group)).toContain("210");
	expect(text(group)).not.toContain("-1/");
});
test("deterministic bounded category list keeps exact remainder available in list", () => {
	const group = new RoutineToolTranscriptContainer();
	for (const name of ["memory_read", "codemode", "manage_todo_list", "read", "bash", "background_task"])
		group.addChild(call(name));
	const line = text(group);
	expect(line.indexOf("file")).toBeLessThan(line.indexOf("code"));
	expect(line.indexOf("code")).toBeLessThan(line.indexOf("todo"));
	expect(line).toMatch(/3\s+more/);
	group.setActivityPresentation("list");
	expect(group.render(200)).toHaveLength(6);
});
test.each([1, 2, 23, 24, 40, 80, 120])(
	"summary and native compaction fit %i cells and original summary stays inspectable",
	(width) => {
		const message = {
			role: "compactionSummary" as const,
			summary: "界👩‍💻 é [original link](https://example.test)",
			tokensBefore: 123456,
			timestamp: 999999,
		};
		const row = new CompactionSummaryMessageComponent(message);
		const group = new RoutineToolTranscriptContainer();
		group.addChild(row);
		group.addChild(call());
		for (const line of group.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(group.render(200)).toHaveLength(1);
		expect(text(group)).toMatch(/1\s+compaction/);
		group.setActivityPresentation("list");
		expect(text(group)).toContain("123,456 tokens");
		expect(text(group)).not.toMatch(/999999|ms/);
		group.setActivityPresentation("full");
		expect(text(group)).toContain("original link");
		expect(message.summary).toContain("https://example.test");
	},
);
test("real native entry adapter groups compaction once and preserves raw serialization/model projection and branch summaries", () => {
	const manager = SessionManager.inMemory();
	const kept = manager.appendMessage({ role: "user", content: "KEEP", timestamp: 1 });
	manager.appendCompaction("ORIGINAL SUMMARY", kept, 120000);
	const branch = manager.getBranch();
	const canonical = JSON.stringify(branch);
	const projection = JSON.stringify(manager.buildSessionContext());
	const serial = serializeConversation(convertToLlm(manager.buildSessionContext().messages));
	const group = new RoutineToolTranscriptContainer();
	const fake = {
		chatContainer: group,
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
		toolOutputExpanded: false,
	};
	const add = Reflect.get(InteractiveMode.prototype, "addMessageToChat") as (
		this: typeof fake,
		message: unknown,
	) => void;
	const message = manager.buildSessionContext().messages.find((m) => m.role === "compactionSummary")!;
	add.call(fake, message);
	group.addChild(call());
	expect(group.render(200)).toHaveLength(1);
	expect(group.children.filter((c) => c instanceof CompactionSummaryMessageComponent)).toHaveLength(1);
	group.setActivityPresentation("list");
	expect(text(group)).toContain("120,000 tokens");
	group.setActivityPresentation("full");
	expect(text(group)).toContain("ORIGINAL SUMMARY");
	fake.toolOutputExpanded = true;
	add.call(fake, { role: "branchSummary", summary: "SEPARATE BRANCH SUMMARY", timestamp: 1, fromId: null });
	expect(text(group)).toContain("SEPARATE BRANCH SUMMARY");
	expect(JSON.stringify(branch)).toBe(canonical);
	expect(JSON.stringify(manager.buildSessionContext())).toBe(projection);
	expect(serializeConversation(convertToLlm(manager.buildSessionContext().messages))).toBe(serial);
});
