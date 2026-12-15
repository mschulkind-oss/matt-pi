import { type AssistantMessage, fauxAssistantMessage, fauxThinking } from "@earendil-works/pi-ai";
import { Spacer, Text, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { formatActivityRow } from "../src/modes/interactive/components/activity-row.ts";
import { formatActivitySummary } from "../src/modes/interactive/components/activity-summary.ts";
import {
	AssistantMessageComponent,
	ThinkingActivityItem,
} from "../src/modes/interactive/components/assistant-message.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";

beforeAll(() => initTheme("dark"));
const renderers = createAllToolRenderers();
const ui = { requestRender() {} } as unknown as TUI;
function tool(name: "read" | "write" | "edit" | "bash", done = true) {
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
	if (done) row.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	return row;
}
const text = (container: RoutineToolTranscriptContainer, width = 100) => stripAnsi(container.render(width).join("\n"));

function completion(tasks: object[], customType = "background-task-completion", display = true) {
	const message = {
		role: "custom" as const,
		customType,
		display,
		timestamp: 0,
		content: "PRIVATE COMPLETION DETAILS",
		details: { tasks, omitted: 0 },
	};
	const row = new CustomMessageComponent(message, () => new Text(message.content, 0, 0), undefined, 0, {
		transcriptPresentation: () =>
			normalizeTranscriptPresentation({ exceptions: [{ kind: "message", name: customType, mode: "legacy" }] }),
	});
	return { row, message };
}

test.each([
	{ status: "completed", exitCode: 0 },
	{ status: "failed", exitCode: 1 },
])("ordinary task result %j joins calls without changing original messages", (task) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	const { row, message } = completion([task]);
	container.addChild(row);
	container.addChild(tool("bash"));
	const lines = container.render(120).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0].replace(/\s+/g, " ")).toContain("2 calls · 1 task result");
	expect(lines[0]).not.toMatch(/PRIVATE|failed|exit/);
	expect(message.content).toBe("PRIVATE COMPLETION DETAILS");
	expect(message.details.tasks).toEqual([task]);
	row.setExpanded(true);
	expect(text(container)).toContain("PRIVATE COMPLETION DETAILS");
});

test("batched lifecycle results count tasks, not messages or tool calls", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(
		completion([
			{ status: "completed", exitCode: 0 },
			{ status: "failed", exitCode: 2 },
		]).row,
	);
	expect(text(container)).toContain("2 task results");
	expect(text(container)).not.toContain("calls");
});

test("clicking a mixed summary opens a dense list before individual details", () => {
	let changed = 0;
	const container = new RoutineToolTranscriptContainer(() => changed++);
	container.addChild(tool("bash"));
	container.addChild(completion([{ status: "failed", exitCode: 1 }]).row);
	container.render(100);
	const result = container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 100,
		height: 1,
	} as TuiMouseEvent);
	expect(result?.handled).toBe(true);
	expect(changed).toBe(1);
	expect(text(container)).toContain("PRIVATE COMMAND");
	expect(text(container)).not.toContain("PRIVATE COMPLETION DETAILS");
	container.render(100);
	container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y: 2,
		screenX: 0,
		screenY: 2,
		width: 100,
		height: 3,
	} as TuiMouseEvent);
	expect(text(container)).toContain("PRIVATE COMPLETION DETAILS");
});

test("hidden lifecycle messages are neither counted nor group boundaries", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(completion([{ status: "completed", exitCode: 0 }], "background-task-completion", false).row);
	container.addChild(tool("bash"));
	const lines = container.render(100).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("2 calls");
	expect(lines[0]).not.toContain("task result");
});

test("lifecycle results do not inflate pending call progress", () => {
	const container = new RoutineToolTranscriptContainer();
	const pending = tool("bash", false);
	container.addChild(pending);
	container.addChild(
		completion([
			{ status: "completed", exitCode: 0 },
			{ status: "failed", exitCode: 1 },
		]).row,
	);
	expect(text(container)).toContain("running");
	expect(text(container).replace(/\s+/g, " ")).toContain("1 call · 2 task results");
	pending.updateResult({ content: [], isError: true });
	expect(text(container)).not.toContain("running");
	expect(text(container).replace(/\s+/g, " ")).toContain("1 call · 2 task results");
});

test.each([
	{ status: "failed", exitCode: null, error: "spawn ENOENT" },
	{ status: "stopped", error: "timed out" },
	{ status: "completed", exitCode: 0, outputError: "recording lost" },
	{ status: "unknown", exitCode: 0 },
])("infrastructure and unknown task results remain readable: %j", (task) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(completion([task]).row);
	container.addChild(tool("bash"));
	expect(text(container)).toContain("PRIVATE COMPLETION DETAILS");
	expect(text(container)).not.toContain("task result");
});

test.each(["background-task-watch", "subagent-notify", "unknown-message"])(
	"%s never becomes lifecycle activity",
	(type) => {
		const container = new RoutineToolTranscriptContainer();
		container.addChild(tool("read"));
		container.addChild(completion([{ status: "completed", exitCode: 0 }], type).row);
		container.addChild(tool("bash"));
		const lines = container.render(120).map((line) => stripAnsi(line).trim());
		const index = lines.indexOf("PRIVATE COMPLETION DETAILS");
		expect(index).toBeGreaterThan(0);
		expect(lines[index - 1]).toBe("");
		expect(lines[index + 1]).toBe("");
	},
);

test("large mixed groups have a total and a compact file-operation breakdown", () => {
	const container = new RoutineToolTranscriptContainer();
	for (let i = 0; i < 11; i++) container.addChild(tool("bash"));
	for (let i = 0; i < 14; i++) container.addChild(tool("edit"));
	for (let i = 0; i < 6; i++) container.addChild(tool("read"));
	const lines = container.render(100).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("31 calls");
	expect(lines[0]).toContain("11 shell");
	expect(lines[0]).toContain("20 files");
	expect(lines[0]).not.toMatch(/file edits|file reads|shell commands/);
});

test("consecutive routine tools aggregate counts without exposing commands or output", () => {
	const container = new RoutineToolTranscriptContainer();
	for (const name of ["bash", "bash", "bash", "read", "read", "read", "read", "write"] as const)
		container.addChild(tool(name));
	const output = text(container);
	expect(output).toContain("3 shell");
	expect(output).toContain("5 files");
	expect(output).toContain("8 calls");
	expect(output).not.toContain("PRIVATE");
	expect(container.children).toHaveLength(8);
});

test("routine summaries are muted so messages have stronger visual emphasis", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("bash"));
	container.addChild(tool("bash"));
	for (const line of container.render(80)) expect(line).toBe(theme.fg("muted", stripAnsi(line)));
});

test("counts update as a group grows and pending work finishes", () => {
	const container = new RoutineToolTranscriptContainer();
	const running = tool("bash", false);
	container.addChild(tool("read"));
	container.addChild(running);
	expect(text(container)).toContain("running");
	running.updateResult({ content: [], isError: false });
	expect(text(container)).not.toContain("running");
	container.addChild(tool("read"));
	expect(text(container)).toContain("2 files");
});

test("visible messages break groups and empty spacers do not", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(new Spacer(1));
	container.addChild(tool("read"));
	container.addChild(new Text("CI update: build passed", 0, 0));
	container.addChild(tool("read"));
	container.addChild(tool("read"));
	const output = text(container);
	expect(output.match(/2 files/g)).toHaveLength(2);
	expect(output).toContain("CI update: build passed");
});

test.each(["Useful thinking", "Assistant message", "Subagent report", "Background update", "User message"])(
	"a blank line separates routine activity from %s on both sides",
	(message) => {
		const container = new RoutineToolTranscriptContainer();
		container.addChild(tool("read"));
		container.addChild(tool("read"));
		container.addChild(new Text(message, 0, 0));
		container.addChild(tool("bash"));
		const lines = container.render(100).map((line) => stripAnsi(line).trim());
		const index = lines.indexOf(message);
		expect(index).toBeGreaterThan(0);
		expect(lines[index - 1]).toBe("");
		expect(lines[index + 1]).toBe("");
		expect(lines[index + 2]).toContain("1 shell");
	},
);

test("useful assistant thinking folds into the routine group instead of splitting it", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("Useful reasoning.")])));
	container.addChild(tool("bash"));
	const lines = container.render(100).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("2 calls");
	expect(lines[0]).toContain("1 thought");
	expect(lines[0]).not.toContain("Useful reasoning");
});

test("routine failures and warnings stay in the quiet group without changing results", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(tool("read"));
	const failed = tool("bash");
	const result = { content: [{ type: "text", text: "runner failed" }], isError: true };
	failed.updateResult(result);
	container.addChild(failed);
	const warning = tool("read");
	warning.updateResult({ content: [], isError: false, details: { truncation: { truncated: true } } });
	container.addChild(warning);
	container.addChild(tool("read"));
	container.addChild(tool("read"));
	const output = text(container);
	expect(output).toContain("5 files");
	expect(output).toContain("1 shell");
	expect(output).not.toMatch(/runner failed|truncated|error|warning/);
	expect(result.isError).toBe(true);
	failed.setExpanded(true);
	expect(text(container)).toContain("runner failed");
});

test("a single failed routine call is also a neutral count", () => {
	const container = new RoutineToolTranscriptContainer();
	const failed = tool("bash");
	failed.updateResult({ content: [{ type: "text", text: "build failed" }], isError: true });
	container.addChild(failed);
	expect(text(container)).toContain("1 shell");
	expect(text(container)).not.toMatch(/error|failed|PRIVATE COMMAND/);
});

test("expanded tools retain their own components and full detail", () => {
	const container = new RoutineToolTranscriptContainer();
	const first = tool("bash");
	const second = tool("bash");
	container.addChild(first);
	container.addChild(second);
	expect(text(container)).toContain("2 shell");
	for (const row of [first, second]) row.setExpanded(true);
	expect(text(container)).not.toContain("2 shell");
	expect(text(container)).toContain("PRIVATE COMMAND");
});

test("all compact tool activity rolls up together without exposing names, arguments or output", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	for (const name of ["codemode", "manage_todo_list", "background_task", "memory_write", "unknown-private-tool"]) {
		const row = new ToolExecutionComponent(
			name,
			name,
			{ secret: "PRIVATE ARGUMENT" },
			{},
			undefined,
			ui,
			"/workspace",
		);
		row.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: true });
		container.addChild(row);
	}
	container.addChild(tool("bash"));
	const lines = container.render(200).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("7 calls");
	expect(lines[0]).toContain("1 file");
	expect(lines[0]).toContain("1 code");
	expect(lines[0]).toContain("1 todo");
	expect(lines[0]).toContain("4 more");
	expect(lines[0]).not.toMatch(/PRIVATE|unknown-private-tool|error|failed/);
	for (const child of container.children) if (child instanceof ToolExecutionComponent) child.setExpanded(true);
	expect(text(container)).toContain("PRIVATE OUTPUT");
});

test.each([
	...["list", "guide", "models", "status"].map((action) => ["subagent", action]),
	...["list", "pending", "status"].map((action) => ["subagent_supervisor", action]),
])("%s %s is bookkeeping even with readable agent rendering", (toolName, action) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	const row = new ToolExecutionComponent(
		toolName,
		"agent",
		{ action, topic: "PRIVATE TOPIC" },
		{
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({ exceptions: [{ kind: "tool", name: toolName, mode: "legacy" }] }),
		},
		undefined,
		ui,
		"/workspace",
	);
	row.updateResult({ content: [{ type: "text", text: "PRIVATE GUIDE" }], isError: false });
	container.addChild(row);
	container.addChild(tool("bash"));
	const lines = container.render(150).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("1 agent");
	expect(lines[0]).not.toContain("PRIVATE");
	row.setExpanded(true);
	expect(text(container)).toContain("PRIVATE GUIDE");
});

test.each(["subagent", "subagent_supervisor"])(
	"explicitly readable %s communication remains outside routine groups",
	(toolName) => {
		const container = new RoutineToolTranscriptContainer();
		container.addChild(tool("read"));
		container.addChild(tool("read"));
		container.addChild(
			new ToolExecutionComponent(
				toolName,
				"agent",
				{ task: "PRIVATE TASK", action: "reply", message: "ACTUAL REPLY" },
				{
					activityProvider: () => ({ disposition: "communication", origin: "supervisor", reason: "dialogue" }),
					transcriptPresentation: () =>
						normalizeTranscriptPresentation({ exceptions: [{ kind: "tool", name: toolName, mode: "legacy" }] }),
				},
				undefined,
				ui,
				"/workspace",
			),
		);
		container.addChild(tool("read"));
		container.addChild(tool("read"));
		const output = text(container);
		expect(output.match(/2 files/g)).toHaveLength(2);
		expect(output).toContain(toolName);
		if (toolName === "subagent_supervisor") expect(output).toContain("ACTUAL REPLY");
	},
);

test.each([
	{ async: true, isError: false, mode: "compact" as const, compact: true },
	{ async: false, isError: false, mode: "compact" as const, compact: true },
	{ async: true, isError: true, mode: "compact" as const, compact: true },
	{ async: true, isError: false, mode: "legacy" as const, compact: false },
])("async launch receipt presentation: %j", ({ async, isError, mode, compact }) => {
	const row = new ToolExecutionComponent(
		"subagent",
		"launch",
		{ workflow: "review", async },
		{
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({ mode, exceptions: [{ kind: "tool", name: "subagent", mode: "legacy" }] }),
		},
		{ renderCall: () => new Text("FULL LAUNCH PLAN", 0, 0) },
		ui,
		"/workspace",
	);
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL LAUNCH RESULT" }], isError });
	expect(row.render(120).map(stripAnsi).join("\n").includes("FULL LAUNCH PLAN")).toBe(!compact);
	if (compact) expect(row.routineActivity()).toBeDefined();
	row.setExpanded(true);
	expect(row.render(120).map(stripAnsi).join("\n")).toContain("FULL LAUNCH PLAN");
});

test("encrypted-only assistant preambles do not split a routine group", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	const message = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
			{ type: "toolCall", id: "two", name: "read", arguments: {} },
		],
		stopReason: "toolUse",
	} as AssistantMessage;
	container.addChild(new AssistantMessageComponent(message));
	container.addChild(tool("read"));
	expect(text(container)).toContain("2 files");
	expect(text(container)).not.toContain("redacted");
});

test("summary click expands original members and requests a render", () => {
	let changed = 0;
	const container = new RoutineToolTranscriptContainer(() => changed++);
	container.addChild(tool("bash"));
	container.addChild(tool("bash"));
	container.render(80);
	const result = container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 80,
		height: 1,
	} as TuiMouseEvent);
	expect(result?.handled).toBe(true);
	expect(changed).toBe(1);
	expect(text(container)).toContain("PRIVATE COMMAND");
});

test.each([1, 10, 40, 80])("summary fits %s columns", (width) => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("bash"));
	container.addChild(tool("read"));
	for (const line of container.render(width)) expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
});

const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse") =>
	({ role: "assistant", content, stopReason }) as AssistantMessage;
const thinking = (text: string) => ({ type: "thinking" as const, thinking: text });
const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "read", arguments: {} });
const narration = (text: string) => ({ type: "text" as const, text });
const clickRow = (container: RoutineToolTranscriptContainer, y: number) => {
	container.render(100);
	return container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width: 100,
		height: 3,
	} as TuiMouseEvent);
};

test("tools -> thinking-only -> tools renders as one block", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("Useful reasoning.")])));
	container.addChild(tool("bash"));
	const lines = container.render(100).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("2 calls");
	expect(lines[0]).toContain("1 thought");
	expect(lines[0]).not.toContain("Useful reasoning");
});

test("thinking in the same message as a toolCall joins the group", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("plan"), toolCall("two")])));
	container.addChild(tool("read"));
	const lines = container.render(100).map((line) => stripAnsi(line));
	expect(lines).toHaveLength(1);
	expect(lines[0]).toContain("2 calls");
	expect(lines[0]).toContain("1 thought");
});

test("narration keeps its order with one blank boundary on both sides", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(
		new AssistantMessageComponent(
			assistant([thinking("A"), narration("Narration one"), thinking("B"), toolCall("x")]),
		),
	);
	container.addChild(tool("bash"));
	const lines = container.render(100).map((line) => stripAnsi(line).trim());
	expect(lines).toHaveLength(5);
	expect(lines[0]).toContain("1 file");
	expect(lines[0]).toContain("1 thought");
	expect(lines[1]).toBe("");
	expect(lines[2]).toBe("Narration one");
	expect(lines[3]).toBe("");
	expect(lines[4]).toContain("1 thought");
	expect(lines[4]).toContain("1 shell");
});

test("redacted thinking adds an item and count, while empty non-redacted thinking adds none", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(
		new AssistantMessageComponent(
			assistant([
				{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
				thinking(""),
				thinking("C"),
			]),
		),
	);
	container.addChild(tool("read"));
	const output = text(container);
	expect(output).toContain("2 thoughts");
	expect(output).not.toContain("3 thoughts");
	expect(output.replace(/\s+/g, " ")).toContain("2 files");
});

test("adjacent readable thinking blocks are separate items", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("A"), thinking("B")])));
	container.addChild(tool("read"));
	expect(text(container)).toContain("2 thoughts");
});

test("list view shows a thinking row closed by default and opens it on click", () => {
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("line one\nline two")])));
	container.addChild(tool("bash"));
	container.setActivityPresentation("list");
	const closed = text(container);
	expect(closed).toContain("thinking");
	expect(closed).toContain("line one");
	expect(closed).not.toContain("line two");
	expect(clickRow(container, 1)?.handled).toBe(true);
	expect(text(container)).toContain("line two");
});

test("list view opens thinking rows by default when the getter allows it", () => {
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => true,
	);
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("line one\nline two")])));
	container.addChild(tool("bash"));
	container.setActivityPresentation("list");
	expect(text(container)).toContain("line two");
});

test("refreshThinkingInspection re-evaluates the open rule for thinking rows", () => {
	let open = false;
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => open,
	);
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("line one\nline two")])));
	container.addChild(tool("bash"));
	container.setActivityPresentation("list");
	expect(text(container)).not.toContain("line two");
	open = true;
	container.refreshThinkingInspection();
	expect(text(container)).toContain("line two");
	open = false;
	container.refreshThinkingInspection();
	expect(text(container)).not.toContain("line two");
});

test("full view opens thinking rows", () => {
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([thinking("line one\nline two")])));
	container.addChild(tool("bash"));
	container.setActivityPresentation("full");
	expect(text(container)).toContain("line two");
});

test("streaming updates keep the thinking row item and its open state", () => {
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);
	const component = new AssistantMessageComponent();
	component.updateContent(assistant([thinking("par")]), true);
	container.addChild(tool("read"));
	container.addChild(component);
	container.addChild(tool("bash"));
	container.setActivityPresentation("list");
	const before = component.getTranscriptParts()[0];
	expect(clickRow(container, 1)?.handled).toBe(true);
	component.updateContent(assistant([thinking("partial more")]), true);
	expect(component.getTranscriptParts()[0]).toBe(before);
	component.updateContent(assistant([thinking("partial more, final text")]), false);
	expect(component.getTranscriptParts()[0]).toBe(before);
	expect(text(container)).toContain("partial more, final text");
});

test("rendering and toggling never mutates canonical assistant content", () => {
	const message = assistant([
		{ type: "thinking", thinking: "line one\nline two", thinkingSignature: "sig-1" },
		{ type: "thinking", thinking: "[redacted]", redacted: true, thinkingSignature: "sig-2" },
		narration("Narration"),
		toolCall("c1"),
	]);
	const clone = structuredClone(message);
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(message));
	container.addChild(tool("bash"));
	container.render(100);
	container.setActivityPresentation("list");
	container.render(100);
	clickRow(container, 1);
	container.render(100);
	container.setActivityPresentation("full");
	container.render(100);
	container.setActivityPresentation("summary");
	container.render(100);
	expect(message).toEqual(clone);
});

test("narration-only assistant text keeps one blank boundary before subsequent tools", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("read"));
	container.addChild(tool("read"));
	container.addChild(new AssistantMessageComponent(assistant([narration("Narration only")])));
	container.addChild(tool("bash"));
	const lines = container.render(100).map((line) => stripAnsi(line).trim());
	const index = lines.indexOf("Narration only");
	expect(index).toBeGreaterThan(0);
	expect(lines[index - 1]).toBe("");
	expect(lines[index + 1]).toBe("");
	expect(lines[index + 2]).toContain("1 shell");
});

test("thinking counts as a total, never as a call or pending progress", () => {
	const line = stripAnsi(
		formatActivitySummary(
			[
				{ kind: "thinking", count: 1, status: "info" },
				{ kind: "read", status: "running" },
			],
			120,
			{ widths: new Map() },
		),
	);
	expect(line).toContain("1 thought");
	expect(line).toContain("1 call");
	expect(line).toContain("0/  1");
});

const clock = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
const CLOCK_PATTERN = /\d\d:\d\d:\d\d [AP]M/g;
test("a summary block shows its start, and an end only after every member settles", () => {
	const container = new RoutineToolTranscriptContainer();
	const first = tool("read", false);
	const second = tool("bash", false);
	first.setAccountedStart(clock(9, 42, 17));
	second.setAccountedStart(clock(9, 42, 17));
	container.addChild(first);
	container.addChild(second);
	const summaryLine = () => text(container).split("\n")[0];

	expect(summaryLine().match(CLOCK_PATTERN)).toHaveLength(1);
	expect(summaryLine().startsWith("09:42:17 AM")).toBe(true);

	// The later-started member finishes first; no block end until both settle.
	second.setRecordedEnd(clock(9, 42, 25));
	second.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	expect(summaryLine().match(CLOCK_PATTERN)).toHaveLength(1);

	first.setRecordedEnd(clock(9, 42, 30));
	first.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	const settled = summaryLine();
	expect(settled.match(CLOCK_PATTERN)).toHaveLength(2);
	expect(settled.startsWith("09:42:17 AM")).toBe(true);
	expect(settled.trimEnd().endsWith("09:42:30 AM")).toBe(true);
});

test("a running member gives the block no end clock", () => {
	const container = new RoutineToolTranscriptContainer();
	const done = tool("read", false);
	const running = tool("bash", false);
	done.setAccountedStart(clock(10, 0, 0));
	done.setRecordedEnd(clock(10, 0, 3));
	done.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	running.setAccountedStart(clock(10, 0, 0));
	container.addChild(done);
	container.addChild(running);
	expect(text(container).split("\n")[0].match(CLOCK_PATTERN)).toHaveLength(1);
});

test("expanded list body lines carry no clocks", () => {
	const container = new RoutineToolTranscriptContainer();
	const item = tool("bash", false);
	item.setAccountedStart(clock(11, 0, 0));
	item.setRecordedEnd(clock(11, 0, 2));
	item.updateResult({ content: [{ type: "text", text: "PRIVATE OUTPUT" }], isError: false });
	container.addChild(item);
	container.setActivityPresentation("list");
	const lines = text(container).split("\n");
	const clocked = lines.filter((line) => /\d\d:\d\d:\d\d [AP]M/.test(line));
	expect(clocked.length).toBeGreaterThan(0);
	const bodyLines = lines.slice(clocked.length > 0 ? lines.indexOf(clocked[0]) + 1 : 0);
	for (const line of bodyLines) expect(line).not.toMatch(/\d\d:\d\d:\d\d [AP]M/);
});

test("a thinking row shows its message's accounted start and invents no duration without an end", () => {
	const msg = new AssistantMessageComponent(assistant([thinking("plan"), toolCall("x")]));
	msg.setActivityStart(clock(9, 42, 17));
	const item = msg.getTranscriptParts().find((p) => p instanceof ThinkingActivityItem) as ThinkingActivityItem;
	expect(item.activityRowData().startedAt).toBe(clock(9, 42, 17));
	expect(item.activityRowData().endedAt).toBeUndefined();
	// No end was recorded and the message is not streaming, so no duration is derived.
	expect(item.activityRowData().elapsedMs).toBeUndefined();
	const row = stripAnsi(formatActivityRow(item.activityRowData(), 100));
	expect(row.startsWith("09:42:17 AM")).toBe(true);
	expect(row.match(CLOCK_PATTERN)).toHaveLength(1);
	msg.setActivityStart(clock(9, 50, 0));
	const again = msg.getTranscriptParts().find((p) => p instanceof ThinkingActivityItem) as ThinkingActivityItem;
	expect(again.activityRowData().startedAt).toBe(clock(9, 42, 17));
});

test("a thinking row gains its end clock only from its own thinking_end", () => {
	const msg = new AssistantMessageComponent(assistant([thinking("A"), thinking("B")]));
	msg.setActivityStart(clock(10, 0, 0));
	msg.markThinkingEnded(0, clock(10, 0, 4));
	const [a, b] = msg.getTranscriptParts() as ThinkingActivityItem[];
	expect(a).toBeInstanceOf(ThinkingActivityItem);
	const rowA = stripAnsi(formatActivityRow(a.activityRowData(), 100)).trimEnd();
	const rowB = stripAnsi(formatActivityRow(b.activityRowData(), 100)).trimEnd();
	expect(rowA.endsWith("10:00:04 AM")).toBe(true);
	expect(rowA.match(CLOCK_PATTERN)).toHaveLength(2);
	expect(rowB.match(CLOCK_PATTERN)).toHaveLength(1);
	msg.updateContent(assistant([thinking("A, grown longer"), thinking("B")]), true);
	const [a2] = msg.getTranscriptParts() as ThinkingActivityItem[];
	expect(a2).toBe(a);
	expect(a2.activityRowData().startedAt).toBe(clock(10, 0, 0));
	expect(a2.activityRowData().endedAt).toBe(clock(10, 0, 4));
});

test("a thinking row's duration runs from the request start to its own thinking_end", () => {
	const msg = new AssistantMessageComponent(assistant([thinking("A"), thinking("B")]));
	msg.setActivityStart(clock(10, 0, 0));
	msg.markThinkingEnded(0, clock(10, 0, 4));
	const [a, b] = msg.getTranscriptParts() as ThinkingActivityItem[];
	expect(a.activityRowData().elapsedMs).toBe(4000);
	expect(stripAnsi(formatActivityRow(a.activityRowData(), 100))).toContain("4.0s");
	// B has no recorded end and is not streaming, so it shows no duration rather than a guess.
	expect(b.activityRowData().elapsedMs).toBeUndefined();
});

test("a redacted thinking row carries its request-start clock, its own end, and a redacted label", () => {
	// The block's presence is the report that reasoning happened; the row does not
	// depend on the provider writing any placeholder text into it.
	const msg = new AssistantMessageComponent(assistant([{ type: "thinking", thinking: "", redacted: true }]));
	msg.setActivityStart(clock(9, 42, 17));
	const item = msg.getTranscriptParts().find((p) => p instanceof ThinkingActivityItem) as ThinkingActivityItem;
	expect(item).toBeInstanceOf(ThinkingActivityItem);
	// The label says so plainly, so the row cannot be mistaken for readable reasoning.
	expect(item.activityRowData().description).toContain("redacted");
	expect(item.activityRowData().startedAt).toBe(clock(9, 42, 17));
	// No end was recorded and the message is not streaming: no duration is invented.
	expect(item.activityRowData().endedAt).toBeUndefined();
	expect(item.activityRowData().elapsedMs).toBeUndefined();
	msg.markThinkingEnded(0, clock(9, 42, 22));
	expect(item.activityRowData().endedAt).toBe(clock(9, 42, 22));
	expect(item.activityRowData().elapsedMs).toBe(5000);
});

test("a streaming thinking row runs its duration and its thinking_end freezes it", () => {
	const msg = new AssistantMessageComponent(assistant([thinking("live")]));
	msg.setActivityStart(clock(12, 0, 0));
	msg.updateContent(assistant([thinking("live")]), true);
	const item = msg.getTranscriptParts()[0] as ThinkingActivityItem;
	const spy = vi.spyOn(Date, "now").mockReturnValue(clock(12, 0, 5));
	try {
		expect(item.activityRowData().elapsedMs).toBe(5000);
	} finally {
		spy.mockRestore();
	}
	msg.markThinkingEnded(0, clock(12, 0, 3));
	expect(item.activityRowData().elapsedMs).toBe(3000);
});

test("an end recorded before the item exists is applied when it appears", () => {
	const msg = new AssistantMessageComponent();
	msg.setActivityStart(clock(11, 0, 0));
	msg.markThinkingEnded(0, clock(11, 0, 2));
	msg.updateContent(assistant([thinking("late")]), true);
	const item = msg.getTranscriptParts()[0] as ThinkingActivityItem;
	expect(item.activityRowData().startedAt).toBe(clock(11, 0, 0));
	expect(item.activityRowData().endedAt).toBe(clock(11, 0, 2));
});

const sessionUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const fullAssistantMessage = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider: "openai",
	model: "fixture",
	usage: sessionUsage,
	stopReason: "toolUse",
	timestamp,
});
const readToolCall = (id: string) => ({
	type: "toolCall" as const,
	id,
	name: "read",
	arguments: { path: `/workspace/${id}.ts` },
});
const readToolResult = (id: string, timestamp: number) => ({
	role: "toolResult" as const,
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text" as const, text: "PRIVATE OUTPUT" }],
	isError: false,
	timestamp,
});
/** Rebuilds a session branch exactly as /resume does, from entries alone and no live stream event. */
function renderSessionBranch(manager: SessionManager, group: RoutineToolTranscriptContainer): void {
	const fake = {
		pendingTools: new Map(),
		chatContainer: group,
		sessionManager: manager,
		session: { extensionRunner: { getToolActivity: () => undefined }, modelRuntime: {} },
		settingsManager: {
			getShowCacheMissNotices: () => false,
			getShowImages: () => false,
			getImageWidthCells: () => 60,
			getTranscriptPresentation: () => normalizeTranscriptPresentation({}),
		},
		hideThinkingBlock: false,
		hiddenThinkingLabel: undefined,
		outputPad: 1,
		thinkingSummaryProvider: undefined,
		getRegisteredToolDefinition: () => undefined,
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
		toolOutputExpanded: false,
		showWarning: () => {},
		getUserMessageText: (message: { content: unknown }) =>
			typeof message.content === "string" ? message.content : "",
		getUserMessageFoldOptions: () => undefined,
		ui,
		addCacheWarmingUsage: () => {},
		addCustomEntryToChat: () => {},
	};
	for (const method of ["renderSessionItems", "addMessageToChat"] as const)
		Object.assign(fake, { [method]: Reflect.get(InteractiveMode.prototype, method) });
	const render = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
		this: typeof fake,
		entries: ReturnType<SessionManager["getBranch"]>,
	) => void;
	render.call(fake, manager.getBranch());
}

test("rebuilt history gives thinking rows the same chained start as the tool calls of their step", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "go", timestamp: clock(9, 0, 0) });
	manager.appendMessage(fullAssistantMessage([readToolCall("a")], clock(9, 0, 1)));
	manager.appendMessage(readToolResult("a", clock(9, 0, 5)));
	manager.appendMessage(fullAssistantMessage([thinking("second plan"), readToolCall("b")], clock(9, 0, 6)));
	manager.appendMessage(readToolResult("b", clock(9, 0, 9)));
	const group = new RoutineToolTranscriptContainer();
	renderSessionBranch(manager, group);
	group.setActivityPresentation("list");
	const lines = text(group).split("\n");
	const thinkingLine = lines.find((line) => line.includes("second plan")) ?? "";
	const toolLine = lines.find((line) => line.includes("09:00:09 AM")) ?? "";
	expect(thinkingLine.startsWith("09:00:05 AM")).toBe(true);
	expect(thinkingLine.match(CLOCK_PATTERN)).toHaveLength(1);
	expect(toolLine.startsWith("09:00:05 AM")).toBe(true);
});

test("a rebuilt thinking row replays the duration its live session recorded", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "go", timestamp: clock(9, 0, 0) });
	manager.appendMessage(fullAssistantMessage([thinking("second plan")], clock(9, 0, 1)), undefined, {
		v: 1,
		parts: [{ index: 0, startedAt: clock(9, 0, 1), endedAt: clock(9, 0, 5) }],
	});
	const group = new RoutineToolTranscriptContainer();
	renderSessionBranch(manager, group);
	group.setActivityPresentation("list");
	const line =
		text(group)
			.split("\n")
			.find((l) => l.includes("second plan")) ?? "";
	// The persisted pair survives the rebuild: same start, its own end, and the same 4.0s.
	expect(line.startsWith("09:00:01 AM")).toBe(true);
	expect(line).toContain("4.0s");
	expect(line.trimEnd().endsWith("09:00:05 AM")).toBe(true);
});

test("a live thinking block's clocks persist on its session message", async () => {
	const harness = await createHarness();
	harness.setResponses([fauxAssistantMessage([fauxThinking("live plan")])]);
	await harness.session.prompt("go");
	const entry = harness.sessionManager
		.getBranch()
		.find((candidate) => candidate.type === "message" && candidate.message.role === "assistant");
	expect(entry?.type).toBe("message");
	const timings = entry?.type === "message" ? entry.thinkingTimings : undefined;
	expect(timings?.v).toBe(1);
	expect(timings?.parts).toHaveLength(1);
	expect(timings?.parts[0]?.index).toBe(0);
	expect(timings?.parts[0]?.startedAt).toBeGreaterThan(0);
	expect(timings?.parts[0]?.endedAt).toBeGreaterThan(0);
});

test("a live thinking_end sets the streaming thinking row's end", async () => {
	const group = new RoutineToolTranscriptContainer();
	const msg = assistant([thinking("live")]);
	const mode = {
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		pendingTools: new Map(),
		chatContainer: group,
		ui,
		hideThinkingBlock: false,
		hiddenThinkingLabel: undefined,
		outputPad: 1,
		thinkingSummaryProvider: undefined,
		toolOutputExpanded: false,
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
	};
	const event = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: typeof mode,
		event: object,
	) => Promise<void>;
	await event.call(mode, { type: "message_start", message: { ...msg, timestamp: clock(12, 0, 0) } });
	const spy = vi.spyOn(Date, "now").mockReturnValue(clock(12, 0, 3));
	try {
		await event.call(mode, {
			type: "message_update",
			message: msg,
			assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "live", partial: msg },
		});
	} finally {
		spy.mockRestore();
	}
	group.setActivityPresentation("list");
	const line =
		text(group)
			.split("\n")
			.find((l) => l.includes("live")) ?? "";
	expect(line.startsWith("12:00:00 PM")).toBe(true);
	expect(line.trimEnd().endsWith("12:00:03 PM")).toBe(true);
});
