import { beforeAll, expect, test, vi } from "vitest";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { historyFixture } from "./fixtures/tool-history.ts";

beforeAll(() => initTheme("dark"));

const WIDTH = 100;
const MIDDLE = [2, 3, 4, 5, 6, 7];

function omittedLine(lines: readonly string[]): string {
	const found = lines.filter((line) => line.includes("more ·"));
	expect(found).toHaveLength(1);
	return found[0];
}

/** Live tail keeps the settled middle intact but defeats the whole-group cache. */
test("live-tail ticks rescan 0 omitted-middle rows while the omitted line stays identical", () => {
	const { container, tools, widget } = historyFixture(500, 499);
	const middle = MIDDLE.map((index) => tools[index].tool);
	container.render(WIDTH);
	const spies = middle.map((tool) => vi.spyOn(tool, "activityRowData"));
	const before = container.render(WIDTH);
	const beforeLine = omittedLine(before);
	for (const spy of spies) spy.mockClear();
	for (let tick = 1; tick <= 5; tick++) {
		widget.setText(`widget tick ${tick}`);
		const lines = container.render(WIDTH);
		expect(omittedLine(lines)).toBe(beforeLine);
		for (const spy of spies) expect(spy).not.toHaveBeenCalled();
	}
	for (const spy of spies) spy.mockRestore();
});

test("every row-affecting mutation path advances the middle revision token", () => {
	const { container, tools, changeSettings } = historyFixture(12);
	container.render(WIDTH);
	const target = tools[5].tool;
	const bumped = (mutate: () => void): number => {
		const before = target.getActivityRenderRevision();
		mutate();
		const after = target.getActivityRenderRevision();
		expect(after).toBeGreaterThan(before);
		return after;
	};
	bumped(() => target.setRecordedNestedCalls({ complete: true, calls: [] }));
	bumped(() => target.updateResult({ content: [{ type: "text", text: "changed output" }], isError: false }));
	bumped(() => target.setRecordedEnd(Date.now()));
	bumped(() => target.setOwnerResponseOutput(7, false));
	bumped(() => target.setExpanded(true));
	target.setExpanded(false);
	bumped(() => target.setOutputPad(3));
	bumped(() => changeSettings());
});

test("nested record publication invalidates the omitted line and its breakdown updates", () => {
	const { container, tools } = historyFixture(12);
	container.render(WIDTH);
	const middle = tools[5].tool;
	const spy = vi.spyOn(middle, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	const before = omittedLine(container.render(WIDTH));
	middle.setRecordedNestedCalls({ complete: true, calls: [] });
	const after = container.render(WIDTH);
	expect(spy).toHaveBeenCalled();
	expect(omittedLine(after)).toBe(before);
	spy.mockClear();
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	spy.mockRestore();
});

test("clock change invalidates the omitted line without changing it", () => {
	const { container, tools } = historyFixture(12);
	const before = omittedLine(container.render(WIDTH));
	const middle = tools[6].tool;
	const spy = vi.spyOn(middle, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	middle.setRecordedEnd(Date.now());
	const after = container.render(WIDTH);
	expect(spy).toHaveBeenCalled();
	expect(omittedLine(after)).toBe(before);
	spy.mockRestore();
});

test("output change invalidates the omitted line without changing it", () => {
	const { container, tools } = historyFixture(12);
	const before = omittedLine(container.render(WIDTH));
	const middle = tools[4].tool;
	const spy = vi.spyOn(middle, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	middle.updateResult({ content: [{ type: "text", text: "revised output" }], isError: false });
	const after = container.render(WIDTH);
	expect(spy).toHaveBeenCalled();
	expect(omittedLine(after)).toBe(before);
	spy.mockRestore();
});

test("membership append/remove invalidates the omitted line and its count updates", () => {
	const { container, tools, widget } = historyFixture(12);
	expect(omittedLine(container.render(WIDTH))).toContain("8 more");
	const middle = tools[5].tool;
	const spy = vi.spyOn(middle, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	container.removeChild(tools[3].tool);
	expect(omittedLine(container.render(WIDTH))).toContain("7 more");
	expect(spy).toHaveBeenCalled();
	spy.mockClear();
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	// Re-adding appends after the widget in its own group, so this group's middle is
	// genuinely unchanged and the cached line is correctly reused without rescanning.
	container.addChild(tools[3].tool);
	expect(omittedLine(container.render(WIDTH))).toContain("7 more");
	expect(spy).not.toHaveBeenCalled();
	// Moving the widget last puts tools[3] back into the group middle: rescan, count restored.
	container.removeChild(widget);
	container.addChild(widget);
	expect(omittedLine(container.render(WIDTH))).toContain("8 more");
	expect(spy).toHaveBeenCalled();
	spy.mockRestore();
});

test("resize invalidates the omitted line", () => {
	const { container, tools } = historyFixture(12);
	container.render(WIDTH);
	const spy = vi.spyOn(tools[5].tool, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	const narrow = container.render(80);
	expect(spy).toHaveBeenCalled();
	expect(omittedLine(narrow)).toContain("more ·");
	spy.mockRestore();
});

test("theme change invalidates the omitted line", () => {
	const { container, tools } = historyFixture(12);
	const dark = container.render(WIDTH);
	const spy = vi.spyOn(tools[5].tool, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	initTheme("light");
	try {
		const light = container.render(WIDTH);
		expect(spy).toHaveBeenCalled();
		expect(light).not.toEqual(dark);
	} finally {
		initTheme("dark");
	}
	spy.mockRestore();
});

test("expansion toggle invalidates the omitted line without changing it", () => {
	const { container, tools } = historyFixture(12);
	const before = omittedLine(container.render(WIDTH));
	const middle = tools[5].tool;
	const spy = vi.spyOn(middle, "activityRowData");
	container.render(WIDTH);
	expect(spy).not.toHaveBeenCalled();
	// An expanded member dissolves head-tail into full rows; collapsing it back restores the identical line.
	middle.setExpanded(true);
	const expanded = container.render(WIDTH);
	expect(expanded.filter((line) => line.includes("more ·"))).toHaveLength(0);
	expect(expanded.join("\n")).toContain("synthetic historical output");
	middle.setExpanded(false);
	expect(omittedLine(container.render(WIDTH))).toBe(before);
	expect(spy).toHaveBeenCalled();
	spy.mockRestore();
});

test("an unsettled middle entry keeps the omitted line uncached", () => {
	const { container, tools } = historyFixture(12, 5);
	expect(tools[5].tool.getActivityTiming().settled).toBe(false);
	container.render(WIDTH);
	const spy = vi.spyOn(tools[4].tool, "activityRowData");
	container.render(WIDTH);
	spy.mockClear();
	container.render(WIDTH);
	expect(spy).toHaveBeenCalled();
	spy.mockRestore();
});
