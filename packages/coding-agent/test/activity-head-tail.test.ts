import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { NestedActivityItem } from "../src/modes/interactive/components/nested-activity.ts";
import {
	nextActivityPresentation,
	RoutineToolTranscriptContainer,
	sampleHeadTail,
} from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

function tool(i: number, pending = false): ToolExecutionComponent {
	const item = new ToolExecutionComponent(
		"bash",
		`call-${i}`,
		{ command: `echo item-${i}` },
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		createAllToolRenderers().bash,
		{ requestRender() {} } as any,
		"/workspace",
	);
	if (!pending) item.updateResult({ content: [{ type: "text", text: `DETAIL ${i}` }], isError: false });
	return item;
}

function headTailContainer(count: number, changed = vi.fn()) {
	const container = new RoutineToolTranscriptContainer(changed);
	container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
	for (let i = 0; i < count; i++) container.addChild(tool(i));
	return { container, changed };
}

function mouse(container: RoutineToolTranscriptContainer, y: number, type: "move" | "click" = "click") {
	const rows = container.render(100);
	return container.handleMouse({
		type,
		button: type === "move" ? "none" : "left",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width: 100,
		height: rows.length,
	} as TuiMouseEvent);
}

function plain(container: RoutineToolTranscriptContainer): string[] {
	return container.render(100).map((line) => stripAnsi(line).trimEnd());
}

describe("sampleHeadTail", () => {
	const items = Array.from({ length: 10 }, (_, i) => i);
	const cases: [number, number[], number, number[]][] = [
		[0, [], 0, []],
		[1, [0], 0, []],
		[4, [0, 1, 2, 3], 0, []],
		[5, [0, 1, 2, 3, 4], 0, []],
		[6, [0, 1], 2, [4, 5]],
		[10, [0, 1], 6, [8, 9]],
	];
	test.each(cases)("n=%i with head=2 tail=2", (n, head, omitted, tail) => {
		const sample = sampleHeadTail(items.slice(0, n), 2, 2);
		expect(sample).toEqual({ head, omitted, tail });
		expect(sample.head.length + sample.omitted + sample.tail.length).toBe(n);
		expect(new Set([...sample.head, ...sample.tail]).size).toBe(sample.head.length + sample.tail.length);
	});

	test("head=1 tail=1 never collapses to hide exactly one", () => {
		expect(sampleHeadTail([0, 1, 2], 1, 1)).toEqual({ head: [0, 1, 2], omitted: 0, tail: [] });
		expect(sampleHeadTail([0, 1, 2, 3], 1, 1)).toEqual({ head: [0], omitted: 2, tail: [3] });
	});

	test("head=3 tail=1 over 10 items", () => {
		expect(sampleHeadTail(items, 3, 1)).toEqual({ head: [0, 1, 2], omitted: 6, tail: [9] });
	});

	test("tail=0 never returns the whole array", () => {
		expect(sampleHeadTail(items, 2, 0)).toEqual({ head: [0, 1], omitted: 8, tail: [] });
	});
});

describe("head-tail rendering", () => {
	test("the middle summarizes only hidden rows, including nested calls and unknown tools", () => {
		const { container } = headTailContainer(0);
		const wrapper = tool(0);
		const names = ["edit", "edit", "read", "write", "read", "bash", "powershell", "unknown_tool", "edit", "edit"];
		vi.spyOn(wrapper, "getActivityItems").mockReturnValue(
			names.map(
				(name, i) =>
					new NestedActivityItem({
						id: `nested-${i}`,
						name,
						args: "{}",
						status: "ok",
					}),
			),
		);
		container.addChild(wrapper);
		expect(plain(container)[2]).toBe("  … 6 more · 2 reads · 1 write · 2 commands · 1 other item");
		for (const width of [1, 12, 32, 100]) {
			const rows = container.render(width);
			expect(rows).toHaveLength(5);
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
		}
		container.setActivityViewSettings({ restingMode: "head-tail", headRows: 3, tailRows: 2 });
		expect(plain(container)[3]).toBe("  … 5 more · 1 read · 1 write · 2 commands · 1 other item");
	});
	test.each([
		[0, []],
		[1, 1],
		[4, 4],
		[5, 5],
		[6, 5],
		[10, 5],
	])("n=%i renders the right number of lines", (n, lines) => {
		const { container } = headTailContainer(n as number);
		const rendered = container.render(100);
		if (n === 0) expect(rendered).toEqual([]);
		else expect(rendered.length).toBe(lines);
	});

	test("notification rows and nested memory calls use readable categories in stable order", () => {
		const { container } = headTailContainer(0);
		const wrapper = tool(0);
		vi.spyOn(wrapper, "getActivityItems").mockReturnValue(
			["edit", "edit", "watch", "memory_write", "task", "edit", "edit"].map(
				(name, i) => new NestedActivityItem({ id: `nested-${i}`, name, args: "{}", status: "ok" }),
			),
		);
		container.addChild(wrapper);
		expect(plain(container)[2]).toBe("  … 3 more · 1 memory operation · 1 result update · 1 watch update");
	});

	test("n=5 renders all five rows with no middle row", () => {
		const { container } = headTailContainer(5);
		const rows = plain(container);
		expect(rows).toHaveLength(5);
		const text = rows.join("\n");
		for (let i = 0; i < 5; i++) expect(text.split(`item-${i}`).length - 1).toBe(1);
		expect(text).not.toContain("more");
	});

	test.each([1, 4])("n=%i shows every row once with no middle row", (n) => {
		const { container } = headTailContainer(n);
		const text = plain(container).join("\n");
		for (let i = 0; i < n; i++) expect(text.split(`item-${i}`).length - 1).toBe(1);
		expect(text).not.toContain("more item");
	});

	test("n=6 shows two omitted items and omits the middle", () => {
		const { container } = headTailContainer(6);
		const text = plain(container).join("\n");
		expect(text).toMatch(/… 2 more · 2 commands$/m);
		for (const i of [0, 1, 4, 5]) expect(text.split(`item-${i}`).length - 1).toBe(1);
		expect(text).not.toContain("item-2");
		expect(text).not.toContain("item-3");
	});

	test("n=10 shows six omitted items", () => {
		const { container } = headTailContainer(10);
		const text = plain(container).join("\n");
		expect(text).toMatch(/… 6 more · 6 commands$/m);
		for (const i of [0, 1, 8, 9]) expect(text.split(`item-${i}`).length - 1).toBe(1);
		for (let i = 2; i <= 7; i++) expect(text).not.toContain(`item-${i}`);
	});
});

describe("head-tail streaming", () => {
	test("a new item replaces the tail and keeps five lines", () => {
		const { container } = headTailContainer(5);
		expect(container.render(100).length).toBe(5);
		container.addChild(tool(5));
		const lines = plain(container);
		expect(lines.length).toBe(5);
		expect(lines[2]).toMatch(/… 2 more · 2 commands$/);
		expect(lines[4]).toContain("item-5");
		expect(lines[3]).toContain("item-4");
	});

	test("a pending sixth item keeps five lines, and completing it keeps the count", () => {
		const { container } = headTailContainer(5);
		const pending = tool(5, true);
		container.addChild(pending);
		expect(container.render(100).length).toBe(5);
		pending.updateResult({ content: [{ type: "text", text: "DETAIL 5" }], isError: false });
		expect(container.render(100).length).toBe(5);
		expect(plain(container)[2]).toMatch(/… 2 more · 2 commands$/);
	});
});

describe("head-tail mouse and keyboard", () => {
	test.each([1, 2, 3, 4])("n=%i first click opens only the selected item's details", (n) => {
		const { container } = headTailContainer(n);
		mouse(container, n - 1);
		const text = plain(container).join("\n");
		expect(text).toContain(`DETAIL ${n - 1}`);
		for (let i = 0; i < n - 1; i++) expect(text).not.toContain(`DETAIL ${i}`);
		expect(text).toContain("collapse");
		mouse(container, 0);
		expect(plain(container).join("\n")).not.toContain("DETAIL");
	});

	test("the first click honors configured head/tail limits", () => {
		const { container } = headTailContainer(6);
		container.setActivityViewSettings({ restingMode: "head-tail", headRows: 3, tailRows: 3 });
		mouse(container, 4);
		expect(plain(container).join("\n")).toContain("DETAIL 4");
	});

	test.each([0, 1, 2, 3, 4])("with an omitted middle, click row %i reveals all rows before opening details", (y) => {
		const { container } = headTailContainer(6);
		mouse(container, y, "move");
		const selected = theme.getBgAnsi("selectedBg");
		expect(container.render(100).every((line) => line.includes(selected))).toBe(true);
		mouse(container, y);
		const rows = plain(container);
		expect(rows).toHaveLength(7);
		for (let i = 0; i < 6; i++) expect(rows.join("\n")).toContain(`item-${i}`);
		expect(rows.join("\n")).not.toContain("DETAIL");
		mouse(container, 3, "move");
		expect(container.render(100).filter((line) => line.includes(selected))).toHaveLength(1);
		mouse(container, 3);
		expect(plain(container).join("\n")).toContain("DETAIL 2");
	});

	test("without an omitted middle, hover targets only the row that will open", () => {
		const { container } = headTailContainer(4);
		const result = mouse(container, 2, "move");
		const selected = theme.getBgAnsi("selectedBg");
		expect(container.render(100).filter((line) => line.includes(selected))).toHaveLength(1);
		expect(result?.target?.height).toBe(1);
		expect(result?.target?.originY).toBe(2);
		mouse(container, 2);
		expect(plain(container).join("\n")).toContain("DETAIL 2");
	});

	test("hovering any line highlights the whole block", () => {
		const { container } = headTailContainer(6);
		mouse(container, 2, "move");
		const selected = theme.getBgAnsi("selectedBg");
		expect(container.render(100).every((line) => line.includes(selected))).toBe(true);
	});

	test("an omission click opens the full list locally, then items, then the count row returns to head-tail", () => {
		const { container } = headTailContainer(6);
		mouse(container, 2);
		expect(container.getActivityPresentation()).toBe("head-tail");
		const opened = plain(container);
		expect(opened.length).toBe(7);
		expect(opened[0]).toMatch(/collapse/);
		expect(opened.join("\n")).not.toContain("DETAIL");

		mouse(container, 2);
		expect(plain(container).join("\n")).toContain("DETAIL 1");

		mouse(container, 0);
		const back = plain(container);
		expect(back.length).toBe(5);
		expect(back.join("\n")).not.toContain("DETAIL");
	});

	test("nextActivityPresentation keeps the resting view semantics", () => {
		expect(nextActivityPresentation("head-tail", "head-tail")).toBe("list");
		expect(nextActivityPresentation("summary", "head-tail")).toBe("list");
		expect(nextActivityPresentation("list", "head-tail")).toBe("head-tail");
		expect(nextActivityPresentation("full", "head-tail")).toBe("head-tail");
		expect(nextActivityPresentation("list")).toBe("summary");
	});

	test("list and back leaves no local overrides", () => {
		const { container } = headTailContainer(6);
		container.setActivityPresentation("list");
		container.setActivityPresentation("head-tail");
		expect(container.render(100).length).toBe(5);
	});

	test("changing the resting mode while resting switches the presentation", () => {
		const { container } = headTailContainer(6);
		expect(container.getRestingActivityPresentation()).toBe("head-tail");
		container.setActivityViewSettings({ restingMode: "summary", headRows: 2, tailRows: 2 });
		expect(container.getActivityPresentation()).toBe("summary");
		expect(container.render(100).length).toBe(1);
	});

	test("changing the resting mode while in list keeps list", () => {
		const { container } = headTailContainer(6);
		container.setActivityPresentation("list");
		container.setActivityViewSettings({ restingMode: "summary", headRows: 2, tailRows: 2 });
		expect(container.getActivityPresentation()).toBe("list");
	});
});

test("the SDK default stays a single summary line", () => {
	const container = new RoutineToolTranscriptContainer(() => {});
	for (let i = 0; i < 6; i++) container.addChild(tool(i));
	expect(container.getActivityPresentation()).toBe("summary");
	expect(container.render(100).length).toBe(1);
});

describe("head/tail rows match the list", () => {
	const clock = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
	const CLOCK = /\d\d:\d\d:\d\d [AP]M/g;
	function settle(t: ToolExecutionComponent, start: number, end: number) {
		t.setAccountedStart(start);
		t.setRecordedEnd(end);
		t.updateResult({ content: [{ type: "text", text: "x" }], isError: false });
	}
	function commandTool(command: string, pending = false): ToolExecutionComponent {
		const item = new ToolExecutionComponent(
			"bash",
			`call-${command.length}`,
			{ command },
			{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
			createAllToolRenderers().bash,
			{ requestRender() {} } as any,
			"/workspace",
		);
		if (!pending) item.updateResult({ content: [{ type: "text", text: "DETAIL" }], isError: false });
		return item;
	}

	test.each([80, 120])("head/tail rows are byte-identical to the list rows at %i columns", (w) => {
		const container = new RoutineToolTranscriptContainer();
		container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		const tools = Array.from({ length: 6 }, (_, i) => tool(i, true));
		for (const t of tools) container.addChild(t);
		tools.forEach((t, i) => {
			settle(t, clock(9, 0, i), clock(9, 1, i));
		});

		const ht = container.render(w);
		container.setActivityPresentation("list");
		const list = container.render(w);
		expect(list.length).toBe(6);
		expect(ht.length).toBe(5);
		expect(ht.slice(0, 2)).toEqual(list.slice(0, 2));
		expect(ht.slice(3)).toEqual(list.slice(4));
		expect(stripAnsi(ht[2]).trimEnd()).toBe("  … 2 more · 2 commands");
		for (const line of [...ht.slice(0, 2), ...ht.slice(3)]) {
			expect(stripAnsi(line).match(CLOCK)).toHaveLength(w >= 96 ? 2 : 1);
		}
		expect(stripAnsi(ht[0]).startsWith("09:00:00 AM")).toBe(true);

		container.setActivityPresentation("summary");
		const summary = plain(container);
		expect(summary.flatMap((line) => line.match(CLOCK) ?? [])).toEqual(["09:00:00 AM", "09:01:05 AM"]);
	});

	test("a row's later end clock never reflows its description", () => {
		const container = new RoutineToolTranscriptContainer();
		container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		const first = tool(0, true);
		const second = tool(1, true);
		const last = commandTool(`echo ${"x".repeat(200)}`, true);
		container.addChild(first);
		container.addChild(second);
		container.addChild(last);
		settle(first, clock(9, 0, 0), clock(9, 0, 1));
		settle(second, clock(9, 0, 0), clock(9, 0, 2));
		last.setAccountedStart(clock(9, 0, 0));

		const before = plain(container)[2];
		expect(Math.max(...container.render(100).map((line) => visibleWidth(line)))).toBeLessThanOrEqual(100);
		const column = before.indexOf("$ echo");
		expect(column).toBeGreaterThan(0);

		settle(last, clock(9, 0, 0), clock(9, 0, 30));
		const after = plain(container);
		expect(after[2].endsWith("09:00:30 AM")).toBe(true);
		const description = (line: string) =>
			line
				.slice(column)
				.replace(/ \d\d:\d\d:\d\d [AP]M$/, "")
				.trimEnd();
		expect(description(after[2])).toBe(description(before));
		for (const line of after) expect(line.indexOf("$ echo")).toBe(column);
		expect(Math.max(...container.render(100).map((line) => visibleWidth(line)))).toBeLessThanOrEqual(100);
	});

	test("no clocks at narrow width", () => {
		const container = new RoutineToolTranscriptContainer();
		container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		const tools = Array.from({ length: 6 }, (_, i) => tool(i, true));
		for (const t of tools) container.addChild(t);
		tools.forEach((t, i) => {
			settle(t, clock(9, 0, 0), clock(9, 0, 10 + i));
		});
		const narrow = container.render(40).map((line) => stripAnsi(line));
		for (const line of narrow) expect(line.match(CLOCK)).toBeNull();
	});
});
