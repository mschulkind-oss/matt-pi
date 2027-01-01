import { type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { historyFixture } from "./fixtures/tool-history.ts";

beforeAll(() => initTheme("dark"));

test("1000 unchanged settled entries retain group identity and skip classification and omitted counting on widget ticks", () => {
	const { container, tools, widget } = historyFixture();
	container.render(100);
	const group = Reflect.get(container, "presentation").children[0];
	const classify = tools.map(({ tool }) => vi.spyOn(tool, "routineActivity"));
	const categorize = tools.map(({ tool }) => vi.spyOn(tool, "activityRowData"));
	widget.setText("widget tick 1");
	container.render(100);
	expect(Reflect.get(container, "presentation").children[0]).toBe(group);
	for (const spy of [...classify, ...categorize]) expect(spy).not.toHaveBeenCalled();
});

test("actual presentation snapshot changes invalidate settled classification and rows", () => {
	const { container, changeSettings } = historyFixture(12);
	const before = container.render(100);
	changeSettings();
	const after = container.render(100);
	expect(after).not.toEqual(before);
	// Legacy read calls expose their call path while output stays collapsed, matching renderer semantics.
	expect(after.join("\n")).toContain("/workspace/文件-5.ts");
	expect(after.length).toBeGreaterThan(before.length);
});

test("child mutation, growth/removal and head/tail settings cannot reuse stale groups", () => {
	const { container, tools } = historyFixture(12);
	container.render(100);
	tools[0].tool.setExpanded(true);
	expect(container.render(100).join("\n")).toContain("synthetic historical output");
	tools[0].tool.setExpanded(false);
	container.removeChild(tools[1].tool);
	expect(container.render(100).join("\n")).toContain("7 more");
	container.addChild(tools[1].tool);
	container.setActivityViewSettings({ restingMode: "head-tail", headRows: 1, tailRows: 1 });
	expect(container.render(100).join("\n")).toContain("9 more");
	for (const line of container.render(20)) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
});

test("settled tools without an owner revision are never cached", () => {
	const { container, tools } = historyFixture(12);
	Object.defineProperty(tools[5].tool, "getActivityRenderRevision", { value: undefined });
	container.render(100);
	const count = vi.spyOn(tools[5].tool, "activityRowData");
	container.render(100);
	expect(count).toHaveBeenCalled();
});

test("live tools remain conservative", () => {
	const { container, tools } = historyFixture(12, 3);
	expect(tools[3].tool.getActivityTiming().settled).toBe(false);
	const live = vi.spyOn(tools[3].tool, "routineActivity");
	container.render(100);
	live.mockClear();
	container.render(100);
	expect(live).toHaveBeenCalled();
});

test("hover, leave and clicks update cached block styling and inspection", () => {
	const { container } = historyFixture(12);
	const before = container.render(100);
	const event = {
		type: "move",
		button: "none",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 100,
		height: 5,
	} as TuiMouseEvent;
	const target = container.handleMouse(event)?.target?.component;
	expect(container.render(100)).not.toEqual(before);
	target?.handleMouseLeave?.();
	expect(container.render(100)).toEqual(before);
	container.handleMouse({ ...event, type: "click", button: "left" });
	expect(container.render(100).length).toBeGreaterThan(before.length);
});

test("theme replacement without explicit invalidation updates ANSI rows", () => {
	const { container } = historyFixture(12);
	const dark = container.render(100);
	initTheme("light");
	try {
		expect(container.render(100)).not.toEqual(dark);
	} finally {
		initTheme("dark");
	}
});

test("revisions, width, presentation and explicit invalidation rebuild rows", () => {
	const { container, tools } = historyFixture(12);
	const before = container.render(100);
	const count = vi.spyOn(tools[5].tool, "activityRowData");
	container.render(100);
	expect(count).not.toHaveBeenCalled();
	tools[5].mutate();
	expect(container.render(100)).toEqual(before);
	expect(count).toHaveBeenCalled();
	count.mockClear();
	container.render(80);
	expect(count).toHaveBeenCalled();
	count.mockClear();
	container.invalidate();
	container.render(80);
	expect(count).toHaveBeenCalled();
	container.setActivityPresentation("list");
	expect(container.render(100).length).toBeGreaterThan(before.length);
});
