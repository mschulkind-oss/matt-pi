import { Text, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { formatActivityRow } from "../src/modes/interactive/components/activity-row.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
function effectiveBackgrounds(line: string): string[] {
	let background = "";
	let offset = 0;
	const result: string[] = [];
	const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)/g;
	for (const match of line.matchAll(ansi)) {
		for (let i = offset; i < match.index; i++) result.push(background);
		if (match[0].startsWith("\x1b[") && match[0].endsWith("m")) {
			const params = match[0].slice(2, -1).split(/[;:]/).map(Number);
			for (let i = 0; i < params.length; i++) {
				const code = params[i];
				if (code === 0 || code === 49) background = "";
				else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) background = String(code);
				else if (code === 48) {
					const length = params[i + 1] === 5 ? 2 : params[i + 1] === 2 ? 4 : 0;
					background = params.slice(i, i + length + 1).join(";");
					i += length;
				}
			}
		}
		offset = match.index + match[0].length;
	}
	for (let i = offset; i < line.length; i++) result.push(background);
	return result;
}
function selectedBackgroundKey(): string {
	const line = `${theme.getBgAnsi("selectedBg")}x`;
	return effectiveBackgrounds(line)[0];
}
function fixture(pending = false) {
	const changed = vi.fn();
	const container = new RoutineToolTranscriptContainer(changed);
	const item = new ToolExecutionComponent(
		"bash",
		"call",
		{ command: "echo hello" },
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		createAllToolRenderers().bash,
		{ requestRender() {} } as any,
		"/workspace",
	);
	if (!pending) item.updateResult({ content: [{ type: "text", text: "DETAIL LINE" }], isError: false });
	container.addChild(item);
	return { container, changed, item };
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
test("queued subagent steering receipts join activity while worker dialogue remains readable", () => {
	const item = new ToolExecutionComponent(
		"subagent",
		"steer-call",
		{ action: "steer", id: "run-id", message: "Continue the task" },
		{ transcriptPresentation: () => normalizeTranscriptPresentation() },
		{
			renderCall: () => new Text("subagent steer"),
			renderResult: () => new Text("Steering queued for async run run-id"),
		},
		{ requestRender() {} } as unknown as TUI,
		"/workspace",
	);
	item.setAccountedStart(1000);
	item.setRecordedEnd(2000);
	item.updateResult({ content: [{ type: "text", text: "Steering queued for async run run-id" }], isError: false });
	expect(item.routineActivity(true)?.kind).toBe("agent");
	const group = new RoutineToolTranscriptContainer();
	group.addChild(item);
	expect(stripAnsi(group.render(120).join("\n"))).not.toContain("Steering queued");
	group.setActivityPresentation("list");
	expect(stripAnsi(group.render(120).join("\n"))).toContain("subagent steer");
	group.setActivityPresentation("full");
	expect(stripAnsi(group.render(120).join("\n"))).toContain("Steering queued");
	const dialogue = new ToolExecutionComponent(
		"subagent_supervisor",
		"reply",
		{ action: "reply", message: "Actual worker dialogue" },
		{
			activityProvider: () => ({ disposition: "communication", origin: "supervisor", reason: "dialogue" }),
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({
					mode: "compact",
					exceptions: [{ kind: "tool", name: "subagent_supervisor", mode: "legacy" }],
				}),
		},
		{ renderCall: () => new Text("Actual worker dialogue") },
		{ requestRender() {} } as unknown as TUI,
		"/workspace",
	);
	expect(dialogue.routineActivity(true)).toBeUndefined();
});

test("producer progress sits beside the description, separate from the tool-call outcome", () => {
	const item = new ToolExecutionComponent(
		"generic-progress",
		"call",
		{},
		{},
		{
			getCompactHints: () => ({ label: "Todos", progress: { completed: 3, total: 4 } }),
		} as any,
		{ requestRender() {} } as any,
		"/workspace",
	);
	item.updateResult({ content: [{ type: "text", text: "PRIVATE RESULT" }], isError: false });
	expect(item.activityRowData().description).toBe("Todos · 3/4");
	expect(item.activityRowData().metadata).toBe("done");
	const row = item.renderActivityRow(120).map(stripAnsi).join("\n");
	// The outcome glyph leads the row, so it precedes the description and its progress.
	expect(row).toContain("\u2713");
	expect(row).toContain("Todos · 3/4");
	expect(row.indexOf("\u2713")).toBeLessThan(row.indexOf("Todos · 3/4"));
	expect(row).not.toContain("PRIVATE RESULT");
	item.updateResult({ content: [{ type: "text", text: "PRIVATE FAILURE" }], isError: true });
	expect(item.activityRowData().metadata).toBe("error");
});

test("owned inspection descriptions grow on resize without clipping at the compact label limit", () => {
	const command = `echo ${"x".repeat(300)} END-OF-COMMAND`;
	const item = new ToolExecutionComponent(
		"bash",
		"wide",
		{ command },
		{},
		createAllToolRenderers().bash,
		{ requestRender() {} } as any,
		"/workspace",
	);
	item.setArgsComplete();
	item.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	const narrow = item.renderActivityRow(80).map(stripAnsi).join("\n");
	const wide = item.renderActivityRow(400).map(stripAnsi).join("\n");
	expect(narrow).toContain("…");
	expect(narrow).not.toContain("END-OF-COMMAND");
	expect(wide).toContain(command);
	expect(wide).toContain("\u2713");
	expect(wide).not.toContain("PRIVATE OUTPUT");
	expect(visibleWidth(wide)).toBeLessThanOrEqual(400);
	expect(item.renderActivityRow(80).map(stripAnsi).join("\n")).toBe(narrow);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(item);
	container.setActivityPresentation("list");
	expect(container.render(80).map(stripAnsi).join("\n")).not.toContain("END-OF-COMMAND");
	expect(container.render(400).map(stripAnsi).join("\n")).toContain(command);
	const compact = item.render(400).map(stripAnsi).join("\n");
	expect(compact).not.toContain("END-OF-COMMAND");
	expect(compact).toContain("…");
});

test("producer safety clipping is explicit and does not split a Unicode pair", () => {
	const command = `${"a".repeat(4092)}🙂TAIL`;
	const item = new ToolExecutionComponent(
		"bash",
		"bounded",
		{ command },
		{},
		createAllToolRenderers().bash,
		{ requestRender() {} } as any,
		"/workspace",
	);
	const description = item.activityRowData().description;
	expect(description.length).toBeLessThanOrEqual(4096);
	expect(description).toMatch(/a…$/);
	expect(description).not.toMatch(/[\uD800-\uDFFF]/);
	expect(item.renderActivityRow(5000).map(stripAnsi).join("\n")).toContain("a…");
});

test("inspection rerenders cached producer data without executing the producer again", () => {
	const producer = vi.fn(() => ({ label: "short", inspectionLabel: `full ${"long ".repeat(60)}` }));
	const item = new ToolExecutionComponent(
		"explicit-producer",
		"cache",
		{},
		{},
		{ getCompactHints: producer } as any,
		{ requestRender() {} } as any,
		"/workspace",
	);
	const calls = producer.mock.calls.length;
	for (const width of [40, 100, 400, 50, 400]) item.renderActivityRow(width);
	expect(producer).toHaveBeenCalledTimes(calls);
	expect(item.render(400).map(stripAnsi).join("\n")).not.toContain("full long");
});

test("wide inspection retains unknown-tool privacy and redacting renderer ownership", () => {
	const renderers = createAllToolRenderers().bash;
	for (const [name, definition] of [
		["private-unknown", undefined],
		["bash", { ...renderers, renderCall: () => ({ render: () => ["REDACTED"] }) }],
	] as const) {
		const item = new ToolExecutionComponent(
			name,
			"private",
			{ command: "PRIVATE COMMAND" },
			{},
			definition as any,
			{ requestRender() {} } as any,
			"/workspace",
		);
		expect(item.renderActivityRow(500).map(stripAnsi).join("\n")).not.toContain("PRIVATE COMMAND");
	}
});

test("elapsed timing replaces action text", () => {
	const row = stripAnsi(
		formatActivityRow({ type: "shell", description: "example", metadata: "running", elapsedMs: 2500 }, 100),
	);
	expect(row).toContain("2.5s");
	expect(row).not.toMatch(/\b(open|close)\b/);
});
test.each(["list", "full"] as const)("expanded %s entries close from the body without a footer", (view) => {
	const { container } = fixture();
	container.setActivityPresentation(view);
	if (view === "list") mouse(container, 0);
	const rows = container.render(100).map(stripAnsi);
	expect(rows.join("\n")).toContain("DETAIL LINE");
	expect(rows.join("\n")).not.toContain("close shell");
	mouse(
		container,
		rows.findIndex((row) => row.includes("DETAIL LINE")),
	);
	expect(container.render(100).map(stripAnsi).join("\n")).not.toContain("DETAIL LINE");
});
test("count row opens inspection and explicitly collapses the whole block", () => {
	const { container } = fixture();
	mouse(container, 0);
	expect(container.getActivityPresentation()).toBe("summary");
	expect(container.render(100)).toHaveLength(2);
	expect(container.render(100).map(stripAnsi)[0]).toContain("collapse");
	mouse(container, 0);
	expect(container.getActivityPresentation()).toBe("summary");
	expect(container.render(100)).toHaveLength(1);
});
test("running elapsed time advances and freezes at completion", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(1000);
		const { container, item } = fixture(true);
		item.setArgsComplete();
		item.markExecutionStarted();
		container.setActivityPresentation("list");
		vi.setSystemTime(3500);
		expect(container.render(100).map(stripAnsi).join("\n")).toContain("2.5s");
		vi.setSystemTime(4100);
		item.updateResult({ content: [{ type: "text", text: "done" }], isError: false });
		vi.setSystemTime(50000);
		expect(container.render(100).map(stripAnsi).join("\n")).toContain("3.1s");
	} finally {
		vi.useRealTimers();
	}
});

test("activity type, description and status have consistent columns and restrained color", () => {
	const rows = ["shell", "read", "task"].map((type) =>
		formatActivityRow({ type, description: "example", metadata: "done" }, 80),
	);
	expect(new Set(rows.map((row) => stripAnsi(row).indexOf("example"))).size).toBe(1);
	expect(new Set(rows.map((row) => stripAnsi(row).indexOf("\u2713"))).size).toBe(1);
	expect(rows[0]).toContain(theme.fg("accent", "shell".padEnd(10)));
	expect(rows[0]).toContain(theme.fg("text", "example"));
	expect(stripAnsi(rows[0])).not.toMatch(/[▸▾▶]/);
	expect(stripAnsi(rows[0])).not.toMatch(/\b(open|close)\b/);
});
test("status and timer lead the summary at fixed offsets", () => {
	const short = stripAnsi(
		formatActivityRow({ type: "shell", description: "short", metadata: "done", elapsedMs: 95 }, 120),
	);
	const long = stripAnsi(
		formatActivityRow(
			{ type: "shell", description: "a much longer command line", metadata: "done", elapsedMs: 12500 },
			120,
		),
	);
	// A wider timer changes nothing about where the summary starts.
	expect(short.indexOf("short")).toBe(long.indexOf("a much longer command line"));
	expect(short).toContain("95ms");
	expect(long).toContain("12.5s");
	expect(short.indexOf("\u2713")).toBeLessThan(short.indexOf("95ms"));
	expect(short.indexOf("95ms")).toBeLessThan(short.indexOf("shell"));
	expect(short.indexOf("shell")).toBeLessThan(short.indexOf("short"));
	// Nothing is right-justified: the row ends where its summary does.
	expect(short.trimEnd().length).toBeLessThan(120);
	expect(long.trimEnd().length).toBeLessThan(120);
});
test.each([1, 10, 40, 80])("inspection rows fit %s columns and sanitize unsafe text", (width) => {
	const row = formatActivityRow(
		{ type: "shell", description: "界🙂 é\n\x1b[31munsafe", metadata: "running" },
		width,
		true,
		true,
	);
	expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	expect(row).not.toContain("\n");
	expect(row).not.toContain("\x1b[31m");
});
test("unchanged hover does not request another repaint", () => {
	const { container } = fixture();
	for (const view of ["summary", "list"] as const) {
		container.setActivityPresentation(view);
		mouse(container, 0, "move");
		expect(mouse(container, 0, "move")?.render).toBe(false);
	}
});

test("hover highlights closed headers and summary; moving away clears the highlight", () => {
	const { container, changed } = fixture();
	const original = container.render(100)[0];
	const result = mouse(container, 0, "move");
	expect(container.render(100)[0]).not.toBe(original);
	expect(changed).toHaveBeenCalled();
	result?.target.component.handleMouseLeave?.();
	expect(container.render(100)[0]).toBe(original);
	container.setActivityPresentation("list");
	const plain = container.render(100)[0];
	const row = mouse(container, 0, "move");
	expect(container.render(100)[0]).not.toBe(plain);
	row?.target.component.handleMouseLeave?.();
	expect(container.render(100)[0]).toBe(plain);
});
test("hover keeps the selected background through generic ANSI detail styles", () => {
	const width = 100;
	const content =
		"\x1b[31;44mRED INNER BACKGROUND\x1b[0m \x1b[38;5;123mFOREGROUND " +
		"\x1b]8;;https://example.com\x07LINK\x1b]8;;\x07";
	const item = new ToolExecutionComponent(
		"bash",
		"generic-hover-test",
		{ command: "generic-hover-test" },
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		{
			renderShell: "default",
			renderCall: () => new Text(content, 0, 0),
			renderResult: () => new Text("GENERIC RESULT", 0, 0),
		},
		{ requestRender() {} } as unknown as TUI,
		"/workspace",
	);
	item.updateResult({ content: [{ type: "text", text: "result" }], isError: false });
	const container = new RoutineToolTranscriptContainer();
	container.addChild(item);
	container.setActivityPresentation("list");
	mouse(container, 0);
	const original = container.render(width);
	const body = original.findIndex((line) => stripAnsi(line).includes("RED INNER BACKGROUND"));
	expect(body).toBeGreaterThan(0);
	const moved = container.handleMouse({
		type: "move",
		button: "none",
		x: 0,
		y: body,
		screenX: 0,
		screenY: body,
		width,
		height: original.length,
	} as TuiMouseEvent);
	const hovered = container.render(width);
	expect(effectiveBackgrounds(hovered[body])).toEqual(Array(width).fill(selectedBackgroundKey()));
	expect(hovered[body]).toContain("\x1b[38;5;123m");
	expect(hovered[body]).toContain("\x1b]8;;https://example.com\x07");
	expect(stripAnsi(hovered[body])).toBe(stripAnsi(original[body]).padEnd(width));
	moved?.target.component.handleMouseLeave?.();
	expect(container.render(width)).toEqual(original);
});
test("aligned metadata retains producer warnings without disclosing diagnostic text", () => {
	const item = new ToolExecutionComponent(
		"example",
		"id",
		{},
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		{
			getCompactHints: () => ({
				label: "safe description",
				status: "warning" as const,
				error: "PRIVATE DIAGNOSTIC",
			}),
		},
		{ requestRender() {} } as any,
		"/workspace",
	);
	item.updateResult({ content: [{ type: "text", text: "result" }], isError: false });
	const row = stripAnsi(item.renderActivityRow(100)[0]);
	// The status is a glyph now, but a producer warning must still be visible.
	expect(row).toContain("?");
	expect(row).not.toContain("PRIVATE DIAGNOSTIC");
});

test.each(["dark", "light"])("inspection remains readable in the %s theme", (name) => {
	initTheme(name);
	try {
		const row = formatActivityRow({ type: "read", description: "source.ts", metadata: "done" }, 80);
		expect(row).toContain(theme.fg("text", "source.ts"));
		expect(row).toContain(theme.fg("accent", "read".padEnd(10)));
	} finally {
		initTheme("dark");
	}
});

test.each([12, 100])("inspection at %s columns uses status, not a play-like expansion arrow", (width) => {
	for (const expanded of [false, true]) {
		const row = stripAnsi(
			formatActivityRow({ type: "shell", description: "command", metadata: "running" }, width, expanded),
		);
		expect(row).not.toMatch(/[▸▾▶]/);
	}
});

test("expanded body hover highlights the complete close target and clears on leave", () => {
	const { container } = fixture();
	container.setActivityPresentation("list");
	mouse(container, 0);
	const original = container.render(100);
	const body = original.findIndex((line) => stripAnsi(line).includes("DETAIL LINE"));
	const result = mouse(container, body, "move");
	expect(result?.handled).toBe(true);
	const hovered = container.render(100);
	expect(hovered[body]).not.toBe(original[body]);
	expect(stripAnsi(hovered[body])).toBe(stripAnsi(original[body]).padEnd(100));
	expect(hovered[0]).not.toBe(original[0]);
	expect(mouse(container, body, "move")?.render).toBe(false);
	result?.target.component.handleMouseLeave?.();
	expect(container.render(100)).toEqual(original);
});

test("body close targets follow live output growth without a stale footer", () => {
	const { container, item } = fixture();
	container.setActivityPresentation("list");
	mouse(container, 0);
	const original = container.render(100);
	mouse(container, original.length - 1, "move");
	item.updateResult({ content: [{ type: "text", text: "DETAIL LINE\nnew line\nmore output" }], isError: false });
	const grown = container.render(100);
	expect(grown.length).toBeGreaterThan(original.length);
	expect(grown.map(stripAnsi).join("\n")).not.toContain("close shell");
	mouse(container, grown.length - 1);
	expect(container.render(100)).toHaveLength(1);
});

const clockAt = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
const CLOCK = /\d\d:\d\d:\d\d [AP]M/g;
test("activity rows lead with a start clock and append the end clock after the description", () => {
	const start = clockAt(9, 42, 17);
	const end = clockAt(9, 42, 21);
	const base = { type: "shell", description: "bun test", metadata: "done", elapsedMs: 4000 };
	const started = stripAnsi(formatActivityRow({ ...base, startedAt: start }, 100));
	expect(started.startsWith("09:42:17 AM")).toBe(true);
	expect(started.match(CLOCK)).toHaveLength(1);
	const settled = stripAnsi(formatActivityRow({ ...base, startedAt: start, endedAt: end }, 100));
	expect(settled.match(CLOCK)).toHaveLength(2);
	expect(settled.endsWith("09:42:21 AM")).toBe(true);
	// The end clock is appended, so the description keeps its index and text.
	const at = (line: string) => line.indexOf("bun test");
	expect(at(settled)).toBe(at(started));
	expect(settled.trimEnd().endsWith("09:42:21 AM")).toBe(true);
});

test("rows without a start keep a blank 11-cell clock column, aligned with timed rows", () => {
	const base = { type: "shell", description: "bun test", metadata: "done", elapsedMs: 4000 };
	const untimed = stripAnsi(formatActivityRow(base, 100));
	const timed = stripAnsi(formatActivityRow({ ...base, startedAt: clockAt(9, 42, 17) }, 100));
	expect(untimed.match(CLOCK)).toBeNull();
	expect(untimed.indexOf("bun test")).toBe(timed.indexOf("bun test"));
});

test("clocks are omitted below the 48-cell width, and long descriptions still fit", () => {
	const data = {
		type: "shell",
		description: "x".repeat(200),
		metadata: "done",
		startedAt: clockAt(9, 42, 17),
		endedAt: clockAt(9, 42, 21),
	};
	expect(stripAnsi(formatActivityRow(data, 40))).not.toMatch(CLOCK);
	for (const width of [60, 90]) {
		const line = formatActivityRow(data, width);
		expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(stripAnsi(line).match(CLOCK)).toHaveLength(width >= 96 ? 2 : 1);
	}
	// At 48 cells the fixed columns leave no room for the end clock, so it is clipped, never wrapped.
	const narrow = formatActivityRow(data, 48);
	expect(visibleWidth(narrow)).toBeLessThanOrEqual(48);
	expect(stripAnsi(narrow).startsWith("09:42:17 AM")).toBe(true);
});

test("an opened live item splits its time into wait, args and run; a closed row stays compact", () => {
	const now = vi.spyOn(Date, "now");
	try {
		const item = new ToolExecutionComponent(
			"generic-progress",
			"call",
			{},
			{},
			{ getCompactHints: () => ({ label: "Work" }) } as any,
			{ requestRender() {} } as any,
			"/workspace",
		);
		now.mockReturnValue(clockAt(9, 0, 0));
		item.setAccountedStart(clockAt(9, 0, 0));
		now.mockReturnValue(clockAt(9, 0, 2));
		item.markArgsStreaming();
		now.mockReturnValue(clockAt(9, 0, 3));
		item.markExecutionStarted();
		now.mockReturnValue(clockAt(9, 0, 7));
		item.setRecordedEnd(clockAt(9, 0, 7));
		item.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		item.setExpanded(true);
		const opened = stripAnsi(formatActivityRow(item.activityRowData(), 120));
		expect(opened).toContain("wait 2.0s");
		expect(opened).toContain("args 1.0s");
		expect(opened).toContain("run 4.0s");
		item.setExpanded(false);
		expect(stripAnsi(formatActivityRow(item.activityRowData(), 120))).not.toContain("wait ");
	} finally {
		now.mockRestore();
	}
});

test("a reserved end clock stays visible without reflowing a long description", () => {
	const clock = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
	const base = { type: "shell", description: "y".repeat(300), metadata: "done", reserveEnd: true };
	const before = stripAnsi(formatActivityRow(base, 100));
	const after = stripAnsi(formatActivityRow({ ...base, endedAt: clock(9, 0, 5) }, 100));
	expect(after.endsWith("09:00:05 AM")).toBe(true);
	expect(after.replace(/ \d\d:\d\d:\d\d [AP]M$/, "")).toBe(before);
	expect(visibleWidth(before)).toBeLessThanOrEqual(100);
	expect(visibleWidth(after)).toBeLessThanOrEqual(100);
	const plain = { type: "shell", description: "y".repeat(300), metadata: "done" };
	expect(formatActivityRow(plain, 100)).toBe(formatActivityRow({ ...plain, reserveEnd: false }, 100));
});
