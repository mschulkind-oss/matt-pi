import { Text, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const renderers = createAllToolRenderers();
const ui = { requestRender() {} } as unknown as TUI;
function tool(command: string, done = true) {
	const row = new ToolExecutionComponent("bash", command, { command }, {}, renderers.bash, ui, "/workspace");
	row.setArgsComplete();
	row.markExecutionStarted();
	if (done)
		row.updateResult({ content: [{ type: "text", text: `DETAIL ${command}\nsecond output line` }], isError: false });
	return row;
}
test("summary retains new globally expanded calls while plugin detail state is independent", () => {
	const container = new RoutineToolTranscriptContainer();
	const row = tool("new-call");
	row.setExpanded(true);
	container.addChild(row);
	const summary = lines(container).join("\n");
	expect(summary).toContain("1 call");
	expect(summary).not.toContain("DETAIL new-call");
	click(container, 0);
	expect(lines(container).join("\n")).toContain("new-call");
	expect(container.getActivityPresentation()).toBe("summary");
});

function completion(renderSuffix = () => "") {
	const tasks = [
		{ id: "opaque-first", name: "First task", status: "completed", exitCode: 0, output: "FIRST DETAIL" },
		{ id: "opaque-second", name: "Second task", status: "failed", exitCode: 1, output: "SECOND DETAIL" },
	];
	const message = {
		role: "custom" as const,
		customType: "background-task-completion",
		timestamp: 0,
		display: true,
		content: "ORIGINAL MODEL CONTENT",
		details: { tasks, omitted: 0 },
	};
	const row = new CustomMessageComponent(
		message,
		(m) =>
			new Text(
				(m.details as typeof message.details).tasks.map((t) => `${t.output}${renderSuffix()}`).join("\n"),
				0,
				0,
			),
		undefined,
		0,
		{
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({
					exceptions: [{ kind: "message", name: message.customType, mode: "legacy" }],
				}),
		},
		undefined,
		[],
		undefined,
		undefined,
		(m) => {
			const details = m.details as typeof message.details;
			return {
				disposition: "activity",
				origin: "background",
				reason: "event",
				label: `BG tasks (${details.tasks.length})`,
				status: "completed",
				items: details.tasks.map((task) => ({
					label: task.name,
					summary: `exit ${task.exitCode}`,
					status: task.status === "failed" ? "error" : "completed",
					details: { ...details, tasks: [task] },
				})),
			};
		},
	);
	return { row, message };
}
// Mouse coordinates refer directly to the visible transcript rows.
function click(container: RoutineToolTranscriptContainer, y: number, width = 120) {
	const lines = container.render(width);
	return container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width,
		height: lines.length,
	} as TuiMouseEvent);
}
const lines = (container: RoutineToolTranscriptContainer, width = 120) =>
	container.render(width).map((line) => stripAnsi(line).trimEnd());

test.each(["CI_UPDATE", "CI_UPDATE: build passed"])(
	"trigger markers and meaningful watch summaries both roll up: %s",
	(output) => {
		const container = new RoutineToolTranscriptContainer();
		const message = {
			role: "custom" as const,
			customType: "background-task-watch",
			display: true,
			timestamp: 0,
			content: "ORIGINAL WATCH CONTENT",
			details: { watches: [{ taskName: "CI watcher", condition: "output", pattern: "CI_UPDATE", output }] },
		};
		const watchActivity = (m: { details?: unknown }) => {
			const watch = (m.details as typeof message.details).watches[0];
			let summary = watch.output.split(/\r?\n/, 1)[0] ?? "";
			if (watch.pattern && summary.startsWith(`${watch.pattern} `))
				summary = summary.slice(watch.pattern.length + 1);
			if (summary === watch.pattern) summary = "";
			return {
				disposition: "activity" as const,
				origin: "background" as const,
				reason: "event" as const,
				label: watch.taskName,
				...(summary.trim() ? { summary: summary.trim() } : {}),
				status: "completed" as const,
				items: [
					{
						label: watch.taskName,
						...(summary.trim() ? { summary: summary.trim() } : {}),
						status: "completed" as const,
						details: { watches: [watch] },
					},
				],
			};
		};
		const row = new CustomMessageComponent(
			message,
			() => new Text("READABLE WATCH REPORT", 0, 0),
			undefined,
			0,
			{
				transcriptPresentation: () =>
					normalizeTranscriptPresentation({
						exceptions: [{ kind: "message", name: message.customType, mode: "legacy" }],
					}),
			},
			undefined,
			[],
			undefined,
			undefined,
			watchActivity,
		);
		container.addChild(row);
		expect(lines(container)).toHaveLength(1);
		expect(lines(container)[0]).toContain("1 event");
		expect(lines(container)[0]).not.toContain("READABLE");
		container.setActivityPresentation("list");
		expect(lines(container)[0]).toContain("CI watcher");
		if (output !== "CI_UPDATE") expect(lines(container)[0]).toContain("build passed");
		container.setActivityPresentation("full");
		expect(lines(container).join("\n")).toContain("READABLE WATCH REPORT");
		expect(message.content).toBe("ORIGINAL WATCH CONTENT");
	},
);

test("older watch records still collapse without explicit summary metadata", () => {
	const container = new RoutineToolTranscriptContainer();
	const message = {
		role: "custom" as const,
		customType: "background-task-watch",
		display: true,
		timestamp: 0,
		content: "OLD WATCH CONTENT",
		details: {
			watches: [{ taskName: "CI watcher", condition: "output", output: "CI_UPDATE", startByte: 10, nextByte: 19 }],
		},
	};
	container.addChild(
		new CustomMessageComponent(
			message,
			() => new Text("OLD WATCH CARD", 0, 0),
			undefined,
			0,
			{
				transcriptPresentation: () =>
					normalizeTranscriptPresentation({
						exceptions: [{ kind: "message", name: message.customType, mode: "legacy" }],
					}),
			},
			undefined,
			[],
			undefined,
			undefined,
			(m) => {
				const watch = (m.details as typeof message.details).watches[0];
				return {
					disposition: "activity",
					origin: "background",
					reason: "event",
					label: watch.taskName,
					status: "completed",
				};
			},
		),
	);
	expect(lines(container)).toHaveLength(1);
	expect(lines(container)[0]).toContain("1 event");
	expect(message.content).toBe("OLD WATCH CONTENT");
});

test.each(["resume", "stop", "interrupt"])("subagent %s receipts are activity, not reports", (action) => {
	const container = new RoutineToolTranscriptContainer();
	const row = new ToolExecutionComponent(
		"subagent",
		"agent",
		{ action, id: "PRIVATE UUID" },
		{
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({ exceptions: [{ kind: "tool", name: "subagent", mode: "legacy" }] }),
			activityProvider: () => ({
				disposition: "activity",
				origin: "async",
				reason: "receipt",
				label: `subagent ${action}`,
				status: "completed",
			}),
		},
		undefined,
		ui,
		"/workspace",
	);
	row.updateResult({ content: [{ type: "text", text: "PRIVATE RECEIPT" }], isError: false });
	container.addChild(row);
	expect(lines(container)).toHaveLength(1);
	expect(lines(container)[0]).toContain("1 receipt");
	expect(lines(container).join("\n")).not.toContain("PRIVATE");
	container.setActivityPresentation("list");
	expect(lines(container)[0]).toContain(`subagent ${action}`);
});

test.each([1, 10, 40])("pending summaries remain a single count row at %s columns", (width) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("echo alpha", false));
	container.addChild(tool("echo beta", false));
	expect(container.render(width)).toHaveLength(1);
});

test("summary, dense list, and full detail show the same original activities", () => {
	const container = new RoutineToolTranscriptContainer();
	const first = tool("echo alpha");
	const second = tool("echo beta");
	const result = completion();
	container.addChild(first);
	container.addChild(second);
	container.addChild(result.row);
	expect(lines(container)).toHaveLength(1);
	expect(lines(container)[0].replace(/\s+/g, " ")).toContain("2 calls · 2 events");
	container.setActivityPresentation("list");
	const list = lines(container);
	expect(list).toHaveLength(4);
	expect(list.join("\n")).not.toContain("collapse");
	expect(list.every((line) => line.trim().length > 0)).toBe(true);
	expect(list[0]).toContain("echo alpha");
	expect(list[1]).toContain("echo beta");
	expect(list[2]).toContain("First task");
	expect(list[3]).toContain("Second task");
	expect(list.join("\n")).not.toContain("opaque-");
	expect(list.join("\n")).not.toContain("second output line");
	container.setActivityPresentation("full");
	const full = lines(container).join("\n");
	expect(full).toContain("DETAIL echo alpha");
	expect(full).toContain("DETAIL echo beta");
	expect(full).toContain("FIRST DETAIL");
	expect(full).toContain("SECOND DETAIL");
	container.setActivityPresentation("summary");
	expect(lines(container)).toHaveLength(1);
	expect(container.children).toEqual([first, second, result.row]);
	expect(result.message.content).toBe("ORIGINAL MODEL CONTENT");
});

test.each(["2 calls", "3 calls"])("clicking %s expands only that block and its collapse control is local", (count) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("echo alpha"));
	container.addChild(tool("echo beta"));
	container.addChild(new Text("Between", 0, 0));
	container.addChild(tool("echo gamma"));
	container.addChild(tool("echo delta"));
	container.addChild(tool("echo epsilon"));
	const selected = count === "2 calls" ? "echo alpha" : "echo gamma";
	const other = count === "2 calls" ? "echo gamma" : "echo alpha";
	expect(
		click(
			container,
			lines(container).findIndex((row) => row.includes(count)),
		)?.handled,
	).toBe(true);
	expect(container.getActivityPresentation()).toBe("summary");
	expect(lines(container).join("\n")).toContain(selected);
	expect(lines(container).join("\n")).not.toContain(other);
	expect(lines(container).filter((row) => row.includes("collapse"))).toHaveLength(1);
	const collapse = lines(container).findIndex((row) => row.includes("collapse"));
	expect(click(container, collapse)?.handled).toBe(true);
	expect(lines(container).join("\n")).not.toContain(selected);
	expect(lines(container).filter((row) => row.includes("calls"))).toHaveLength(2);
});

test("collapsing one locally inspected block preserves another block's open details", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("echo alpha"));
	container.addChild(new Text("Between", 0, 0));
	container.addChild(tool("echo beta"));
	click(container, 0);
	click(
		container,
		lines(container).findIndex((row) => row.includes("1 call") && !row.includes("collapse")),
	);
	click(
		container,
		lines(container).findIndex((row) => row.includes("echo alpha")),
	);
	click(
		container,
		lines(container).findIndex((row) => row.includes("echo beta")),
	);
	expect(lines(container).join("\n")).toContain("DETAIL echo alpha");
	expect(lines(container).join("\n")).toContain("DETAIL echo beta");
	click(
		container,
		lines(container).findIndex((row) => row.includes("collapse")),
	);
	const output = lines(container).join("\n");
	expect(output).not.toContain("echo alpha");
	expect(output).toContain("DETAIL echo beta");
	expect(lines(container).filter((row) => row.includes("collapse"))).toHaveLength(1);
});

test("new calls and result updates stay in the locally inspected block", () => {
	const container = new RoutineToolTranscriptContainer();
	const first = tool("echo alpha");
	container.addChild(first);
	click(container, 0);
	click(container, 1);
	const pending = tool("echo later", false);
	container.addChild(pending);
	expect(lines(container).join("\n")).toContain("2 calls");
	expect(lines(container).join("\n")).toContain("echo later");
	first.updateResult({ content: [{ type: "text", text: "UPDATED ALPHA" }], isError: false });
	expect(lines(container).join("\n")).toContain("UPDATED ALPHA");
	pending.updateResult({ content: [{ type: "text", text: "later done" }], isError: false });
	expect(pending.routineActivity(true)?.status).toBe("completed");
	click(container, 0);
	expect(lines(container)).toHaveLength(1);
	click(container, 0);
	expect(lines(container)).toHaveLength(3);
	expect(lines(container).join("\n")).not.toContain("UPDATED ALPHA");
});

test("global list expansion replaces local choices and has no count or collapse rows", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("echo alpha"));
	container.addChild(new Text("Between", 0, 0));
	container.addChild(tool("echo beta"));
	click(container, 0);
	container.setActivityPresentation("list");
	const rows = lines(container);
	expect(rows.join("\n")).toContain("echo alpha");
	expect(rows.join("\n")).toContain("echo beta");
	expect(rows.join("\n")).not.toMatch(/collapse|\bcall[s]?\b/);
	expect(rows).toHaveLength(5);
	container.setActivityPresentation("summary");
	expect(lines(container).join("\n")).not.toMatch(/echo alpha|echo beta|collapse/);
});

test("a summary click opens the list, and an item click only opens that item", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("echo alpha"));
	container.addChild(tool("echo beta"));
	expect(click(container, 0)?.handled).toBe(true);
	expect(container.getActivityPresentation()).toBe("summary");
	expect(lines(container)).toHaveLength(3);
	expect(click(container, 2)?.handled).toBe(true);
	expect(lines(container).join("\n")).toContain("DETAIL echo beta");
	expect(lines(container).join("\n")).not.toContain("DETAIL echo alpha");
	expect(click(container, 2)?.handled).toBe(true);
	expect(lines(container)).toHaveLength(3);
});

test("open item output keeps original mouse routing below its header", () => {
	const container = new RoutineToolTranscriptContainer();
	const item = tool("echo alpha");
	container.addChild(item);
	container.setActivityPresentation("list");
	click(container, 0);
	const handleMouse = vi
		.spyOn(item, "handleMouse")
		.mockReturnValue({ handled: true, target: { component: item, originX: 0, originY: 1, width: 120, height: 5 } });
	click(container, 2);
	expect(handleMouse).toHaveBeenCalledWith(expect.objectContaining({ y: 1, screenY: 2 }));
});

test("batched task results can be individually inspected without changing the original message", () => {
	const container = new RoutineToolTranscriptContainer();
	const result = completion();
	container.addChild(result.row);
	container.setActivityPresentation("list");
	expect(lines(container)).toHaveLength(2);
	click(container, 1);
	const expanded = lines(container).join("\n");
	expect(expanded).toContain("SECOND DETAIL");
	expect(expanded).not.toContain("FIRST DETAIL");
	expect(result.message.details.tasks).toHaveLength(2);
	expect(result.message.content).toBe("ORIGINAL MODEL CONTENT");
	click(container, 1);
	expect(lines(container)).toHaveLength(2);
});

test("invalidation refreshes cached per-task details while preserving individual expansion", () => {
	let suffix = "";
	const container = new RoutineToolTranscriptContainer();
	const result = completion(() => suffix);
	container.addChild(result.row);
	container.setActivityPresentation("list");
	click(container, 1);
	expect(lines(container).join("\n")).toContain("SECOND DETAIL");
	suffix = " [UPDATED]";
	result.row.invalidate();
	expect(lines(container).join("\n")).toContain("SECOND DETAIL [UPDATED]");
	expect(lines(container).join("\n")).not.toContain("FIRST DETAIL");
});

test("list blocks retain blank boundaries but never insert gaps between closed items", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(new Text("Before", 0, 0));
	container.addChild(tool("echo alpha"));
	container.addChild(tool("echo beta"));
	container.addChild(new Text("After", 0, 0));
	container.setActivityPresentation("list");
	const output = lines(container).map((line) => line.trim());
	expect(output).toHaveLength(6);
	expect(output[0]).toBe("Before");
	expect(output[1]).toBe("");
	expect(output[2]).toContain("echo alpha");
	expect(output[3]).toContain("echo beta");
	expect(output[4]).toBe("");
	expect(output[5]).toBe("After");
});

test("new and pending calls inherit list presentation and update in place", () => {
	const container = new RoutineToolTranscriptContainer();
	const pending = tool("echo alpha", false);
	container.addChild(pending);
	container.setActivityPresentation("list");
	expect(pending.getExpanded()).toBe(false);
	expect(pending.routineActivity(true)?.status).toBe("running");
	expect(lines(container)[0]).toContain("echo alpha");
	container.addChild(tool("echo beta"));
	expect(lines(container)).toHaveLength(2);
	pending.updateResult({ content: [{ type: "text", text: "done" }], isError: true });
	expect(pending.routineActivity(true)?.status).toBe("completed");
	expect(lines(container)).toHaveLength(2);
});

test("new calls inherit full detail and collapse again with the whole block", () => {
	const container = new RoutineToolTranscriptContainer();
	container.setActivityPresentation("full");
	container.addChild(tool("echo later"));
	expect(lines(container).join("\n")).toContain("DETAIL echo later");
	container.setActivityPresentation("summary");
	expect(lines(container)).toHaveLength(1);
	expect(lines(container).join("\n")).not.toContain("DETAIL");
});

test("list inspection never invokes an unknown detail renderer until the item is opened", () => {
	const renderCall = vi.fn(() => new Text("PRIVATE RENDERER", 0, 0));
	const container = new RoutineToolTranscriptContainer();
	container.addChild(
		new ToolExecutionComponent(
			"unknown-tool",
			"unknown",
			{ secret: "PRIVATE" },
			{},
			{ renderCall },
			ui,
			"/workspace",
		),
	);
	container.setActivityPresentation("list");
	lines(container);
	expect(renderCall).not.toHaveBeenCalled();
	click(container, 0);
	expect(lines(container).join("\n")).toContain("PRIVATE RENDERER");
	expect(renderCall).toHaveBeenCalled();
});

test.each([1, 10, 40, 80])("list rows fit %s columns and keep unknown arguments private", (width) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(
		new ToolExecutionComponent(
			"unknown-tool",
			"unknown",
			{ secret: "PRIVATE ARGUMENT" },
			{},
			undefined,
			ui,
			"/workspace",
		),
	);
	container.addChild(tool("echo 中文 🦀"));
	container.setActivityPresentation("list");
	for (const line of container.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	expect(lines(container, width).join("\n")).not.toContain("PRIVATE ARGUMENT");
});
