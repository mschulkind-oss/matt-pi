import type { Component, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stampRenderRevision } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { BashExecutionComponent } from "../src/modes/interactive/components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../src/modes/interactive/components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { NestedActivityItem } from "../src/modes/interactive/components/nested-activity.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));

class CountingComponent implements Component {
	renders = 0;
	lines: string[];
	private revision = stampRenderRevision();
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(_width: number): string[] {
		this.renders++;
		return this.lines;
	}
	renderVersion(): number {
		return this.revision;
	}
	invalidate(): void {
		this.revision = stampRenderRevision();
	}
	bump(lines: string[] = this.lines): void {
		this.lines = lines;
		this.revision = stampRenderRevision();
	}
}

class UnversionedComponent implements Component {
	renders = 0;
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(_width: number): string[] {
		this.renders++;
		return this.lines;
	}
	invalidate(): void {}
}

function history(count: number): CountingComponent[] {
	return Array.from(
		{ length: count },
		(_, index) => new CountingComponent([`\x1b[31mhistory ${index}\x1b[0m`, "", `  detail ${index}`]),
	);
}

test("an unchanged transcript is rendered once and then reused", () => {
	const container = new RoutineToolTranscriptContainer();
	const children = history(200);
	for (const child of children) container.addChild(child);
	const first = container.render(80);
	expect(children.every((child) => child.renders === 1)).toBe(true);
	const second = container.render(80);
	expect(children.every((child) => child.renders === 1)).toBe(true);
	expect(second).toBe(first);
});

test("a changed child is the only one re-rendered", () => {
	const container = new RoutineToolTranscriptContainer();
	const children = history(50);
	for (const child of children) container.addChild(child);
	container.render(80);
	children[17].bump(["\x1b[32mrevised\x1b[0m"]);
	const lines = container.render(80);
	expect(children[17].renders).toBe(2);
	expect(children.filter((_, index) => index !== 17).every((child) => child.renders === 1)).toBe(true);
	expect(lines.join("\n")).toContain("revised");
});

test("a width change re-renders every child", () => {
	const container = new RoutineToolTranscriptContainer();
	const children = history(10);
	for (const child of children) container.addChild(child);
	container.render(80);
	container.render(100);
	expect(children.every((child) => child.renders === 2)).toBe(true);
});

test("a versioned transcript reports a revision that moves with its children", () => {
	const container = new RoutineToolTranscriptContainer();
	const child = new CountingComponent(["\x1b[31mone\x1b[0m"]);
	container.addChild(child);
	const before = container.renderVersion();
	expect(before).toBeTypeOf("number");
	child.bump(["\x1b[31mtwo\x1b[0m"]);
	const after = container.renderVersion();
	expect(after).toBeTypeOf("number");
	expect(after!).toBeGreaterThan(before!);
});

test("an unversioned child disables the transcript revision instead of freezing it", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(new CountingComponent(["\x1b[31mversioned\x1b[0m"]));
	expect(container.renderVersion()).toBeTypeOf("number");
	container.addChild(new UnversionedComponent(["\x1b[31munversioned\x1b[0m"]));
	expect(container.renderVersion()).toBeUndefined();
});

test("a blank rendered child is skipped without re-deriving its blankness every frame", () => {
	const container = new RoutineToolTranscriptContainer();
	const blank = new CountingComponent(["\x1b[0m", "   ", ""]);
	const content = new CountingComponent(["\x1b[31mcontent\x1b[0m"]);
	container.addChild(blank);
	container.addChild(content);
	const first = container.render(80);
	expect(first.join("\n")).toContain("content");
	expect(first.join("\n")).not.toContain("\x1b[0m\x1b[0m");
	const second = container.render(80);
	expect(blank.renders).toBe(1);
	expect(content.renders).toBe(1);
	expect(second).toBe(first);
});

const toolRenderers = createAllToolRenderers();
const stubUi = { requestRender() {} } as unknown as TUI;

function makeTool(command: string, settled = true): ToolExecutionComponent {
	const row = new ToolExecutionComponent("bash", command, { command }, {}, toolRenderers.bash, stubUi, "/workspace");
	row.setArgsComplete();
	row.markExecutionStarted();
	if (settled) {
		row.updateResult({ content: [{ type: "text", text: `output for ${command}` }], isError: false });
	}
	return row;
}

test("NestedActivityItem reports undefined renderVersion while running and a stable revision once settled", () => {
	const item = new NestedActivityItem({ id: "root/1", name: "read", args: '{"path":"a.ts"}', status: "running" });
	expect(item.renderVersion()).toBeUndefined();

	item.update({ id: "root/1", name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 12 });
	const settled = item.renderVersion();
	expect(settled).toBeTypeOf("number");

	// Repeating identical updates/metadata does not bump the revision.
	item.update({ id: "root/1", name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 12 });
	item.setOrigin(undefined);
	item.setOwnerResponseOutput(undefined, false);
	expect(item.renderVersion()).toBe(settled);

	// Meaningful state changes bump the revision.
	item.setExpanded(true);
	const afterExpand = item.renderVersion()!;
	expect(afterExpand).toBeGreaterThan(settled!);

	item.setOrigin("subagent");
	const afterOrigin = item.renderVersion()!;
	expect(afterOrigin).toBeGreaterThan(afterExpand);

	item.setOwnerResponseOutput(120, false);
	const afterOutput = item.renderVersion()!;
	expect(afterOutput).toBeGreaterThan(afterOrigin);

	item.invalidate();
	expect(item.renderVersion()!).toBeGreaterThan(afterOutput);
});

test.each(["list", "full"] as const)(
	"an activity group expanded to %s during a live turn skips unchanged rows and re-renders changed ones",
	(view) => {
		const container = new RoutineToolTranscriptContainer();
		const settled1 = makeTool("echo one", true);
		const settled2 = makeTool("echo two", true);
		const live = makeTool("echo live", false);
		container.addChild(settled1);
		container.addChild(settled2);
		container.addChild(live);
		container.setActivityPresentation(view);

		const method = view === "full" ? "render" : "renderActivityRow";
		const spy1 = vi.spyOn(settled1, method);
		const spy2 = vi.spyOn(settled2, method);
		const spyLive = vi.spyOn(live, method);

		container.render(100);
		expect(spy1).toHaveBeenCalledTimes(1);
		expect(spy2).toHaveBeenCalledTimes(1);
		expect(spyLive).toHaveBeenCalledTimes(1);

		// Redraw during the live turn: unchanged settled rows are not re-rendered.
		container.render(100);
		expect(spy1).toHaveBeenCalledTimes(1);
		expect(spy2).toHaveBeenCalledTimes(1);
		expect(spyLive).toHaveBeenCalledTimes(2);

		// Mutate settled2: only settled2 (and the live row) re-render.
		settled2.updateResult({ content: [{ type: "text", text: "updated output" }], isError: false });
		container.render(100);
		expect(spy1).toHaveBeenCalledTimes(1);
		expect(spy2).toHaveBeenCalledTimes(2);
		expect(spyLive).toHaveBeenCalledTimes(3);
	},
);

test("nested activity rows in an expanded list during a live turn skip unchanged rows and re-render changed ones", () => {
	const container = new RoutineToolTranscriptContainer();
	const calls = [
		{ id: "cm/1", name: "read", args: '{"path":"a.ts"}', status: "ok" as const, durationMs: 5 },
		{ id: "cm/2", name: "read", args: '{"path":"b.ts"}', status: "ok" as const, durationMs: 7 },
		{ id: "cm/3", name: "bash", args: '{"command":"sleep 1"}', status: "running" as const },
	];
	const codemode = new ToolExecutionComponent(
		"codemode",
		"cm",
		{ code: "await tools.read({path:'a.ts'})" },
		{},
		undefined,
		stubUi,
		"/workspace",
	);
	codemode.setArgsComplete();
	codemode.markExecutionStarted();
	codemode.updateResult({ content: [{ type: "text", text: "running" }], isError: false, details: { calls } }, true);
	container.addChild(codemode);
	container.setActivityPresentation("list");

	const items = codemode.getActivityItems() as NestedActivityItem[];
	expect(items).toHaveLength(3);
	const spy0 = vi.spyOn(items[0]!, "renderActivityRow");
	const spy1 = vi.spyOn(items[1]!, "renderActivityRow");
	const spy2 = vi.spyOn(items[2]!, "renderActivityRow");

	container.render(100);
	expect(spy0).toHaveBeenCalledTimes(1);
	expect(spy1).toHaveBeenCalledTimes(1);
	expect(spy2).toHaveBeenCalledTimes(1);

	// Redraw while cm/3 is still running: cm/1 and cm/2 are cached.
	container.render(100);
	expect(spy0).toHaveBeenCalledTimes(1);
	expect(spy1).toHaveBeenCalledTimes(1);
	expect(spy2).toHaveBeenCalledTimes(2);

	// Update cm/2: cm/1 stays cached, cm/2 re-renders.
	const updatedCalls = [calls[0]!, { ...calls[1]!, status: "error" as const, error: "boom" }, calls[2]!];
	codemode.updateResult(
		{ content: [{ type: "text", text: "running" }], isError: false, details: { calls: updatedCalls } },
		true,
	);
	container.render(100);
	expect(spy0).toHaveBeenCalledTimes(1);
	expect(spy1).toHaveBeenCalledTimes(2);
	expect(spy2).toHaveBeenCalledTimes(3);
});

test("settled head-tail groups with thinking and tools skip renderHeadTail during live-turn redraws and mouse moves", () => {
	const container = new RoutineToolTranscriptContainer();
	container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });

	const assistant = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
	assistant.updateContent(
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Settled thinking block." },
				{ type: "text", text: "Settled narration." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1700000000000,
		},
		false,
	);
	container.addChild(assistant);

	const settledTools = Array.from({ length: 6 }, (_, index) => makeTool(`echo settled-${index}`, true));
	for (const tool of settledTools) container.addChild(tool);
	container.addChild(new CountingComponent(["next turn readable text"]));

	const liveTool = makeTool("echo live", false);
	container.addChild(liveTool);

	const itemSpies = settledTools.map((tool) => vi.spyOn(tool, "getActivityItems"));
	const rowSpies = settledTools.map((tool) => vi.spyOn(tool, "renderActivityRow"));

	const firstLines = container.render(100);
	const initialItemCalls = itemSpies.map((spy) => spy.mock.calls.length);
	const initialRowCalls = rowSpies.map((spy) => spy.mock.calls.length);
	expect(initialItemCalls.every((count) => count === 1)).toBe(true);

	// Repeated live-turn redraws must not re-run head-tail layout on the settled group.
	for (let frame = 0; frame < 5; frame++) container.render(100);
	expect(itemSpies.map((spy) => spy.mock.calls.length)).toEqual(initialItemCalls);
	expect(rowSpies.map((spy) => spy.mock.calls.length)).toEqual(initialRowCalls);

	// Mouse moves over the settled head-tail group must not recompute renderHeadTail.
	for (let y = 0; y < Math.min(5, firstLines.length); y++) {
		container.handleMouse({
			type: "move",
			button: "none",
			x: 4,
			y,
			screenX: 4,
			screenY: y,
			width: 100,
			height: firstLines.length,
			shift: false,
			alt: false,
			ctrl: false,
		} as TuiMouseEvent);
	}
	expect(itemSpies.map((spy) => spy.mock.calls.length)).toEqual(initialItemCalls);
	expect(rowSpies.map((spy) => spy.mock.calls.length)).toEqual(initialRowCalls);
});

test("AssistantMessageComponent.getTranscriptParts reuses stable part identities across frames", () => {
	const assistant = new AssistantMessageComponent(undefined, false, getMarkdownTheme());
	assistant.updateContent(
		{
			role: "assistant",
			content: [{ type: "text", text: "Stable response text." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1700000000000,
		},
		false,
	);
	const first = assistant.getTranscriptParts();
	const second = assistant.getTranscriptParts();
	expect(second).toBe(first);
});

test("renderVirtual reuses frozen prefix on tail updates and appends without cutting off history", () => {
	const container = new RoutineToolTranscriptContainer();
	const children: CountingComponent[] = [];
	for (let i = 0; i < 300; i++) {
		const child = new CountingComponent([`message ${i} line 0`, `message ${i} line 1`]);
		children.push(child);
		container.addChild(child);
	}
	expect(container.getHistoryWindowLimit()).toBeUndefined();
	expect(container.getHiddenHistoryCount()).toBe(0);

	const v1 = container.renderVirtual(80);
	const flat1 = container.render(80);
	expect(v1.length).toBe(flat1.length);
	expect(v1.getLine(0)).toBe(flat1[0]);
	expect(v1.getLine(v1.length - 1)).toBe(flat1[flat1.length - 1]);

	const rendersAfterInit = children.map((c) => c.renders);
	expect(rendersAfterInit.every((n) => n === 1)).toBe(true);

	// Live tail update re-renders only the tail child and preserves all earlier children.
	const tail = children[children.length - 1]!;
	tail.bump(["message 299 updated 0", "message 299 updated 1", "message 299 updated 2"]);
	const v2 = container.renderVirtual(80);
	expect(v2.length).toBe(v1.length + 1);
	expect(v2.getLine(v2.length - 1)).toBe("message 299 updated 2");
	expect(children.slice(0, -1).every((c) => c.renders === 1)).toBe(true);
	expect(tail.renders).toBe(2);

	// Appending a new message keeps the frozen prefix untouched.
	const added = new CountingComponent(["message 300 line 0"]);
	container.addChild(added);
	const v3 = container.renderVirtual(80);
	expect(v3.length).toBe(v2.length + 1);
	expect(v3.getLine(v3.length - 1)).toBe("message 300 line 0");
	expect(children.slice(0, -1).every((c) => c.renders === 1)).toBe(true);
	expect(added.renders).toBe(1);

	// Mutating an earlier historical child invalidates cleanly and reflects the new output.
	children[10]!.bump(["message 10 mutated"]);
	const v4 = container.renderVirtual(80);
	expect(v4.length).toBe(v3.length - 1);
	expect(v4.getLine(20)).toBe("message 10 mutated");
});

test("settled real transcript component types all report a defined renderVersion so typing never rebuilds history", () => {
	const ui = { requestRender: () => {} } as unknown as TUI;
	const mdTheme = getMarkdownTheme();
	const toolRenderers = createAllToolRenderers();
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);

	// Entry 0: compaction summary (as in every compacted live session)
	container.addChild(
		new CompactionSummaryMessageComponent(
			{ role: "compactionSummary", summary: "Earlier work summary", tokensBefore: 50_000, timestamp: 1 },
			mdTheme,
		),
	);
	container.addChild(
		new BranchSummaryMessageComponent(
			{ role: "branchSummary", summary: "Branch summary", fromId: "entry-1", timestamp: 2 },
			mdTheme,
		),
	);
	container.addChild(new UserMessageComponent("hello", mdTheme));

	// Settled ResponseWaitingComponent (present on every turn in live sessions)
	container.addChild(
		new ResponseWaitingComponent(100, "waiting for response", () => ({
			label: "1.2s · 40 tok/s",
			rate: "40 tok/s",
			clock: "1.2s",
			facts: {
				version: 1,
				startedAt: 100,
				elapsedMs: 1200,
				endedAt: 1300,
				basis: "sdk-reported",
				phase: "finished",
			},
		})),
	);

	// Settled ToolExecutionComponent
	const tool = new ToolExecutionComponent(
		"bash",
		"call-1",
		{ command: "echo ok" },
		{},
		toolRenderers.bash,
		ui,
		"/workspace",
	);
	tool.setArgsComplete();
	tool.markExecutionStarted();
	tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	container.addChild(tool);

	// Settled BashExecutionComponent
	const bash = new BashExecutionComponent("echo hi", ui);
	bash.appendOutput("hi\n");
	bash.setComplete(0, false);
	container.addChild(bash);

	// Settled AssistantMessageComponent
	const assistant = new AssistantMessageComponent(undefined, false, mdTheme);
	assistant.updateContent(
		{
			role: "assistant",
			content: [{ type: "text", text: "Done." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 3,
		},
		false,
	);
	container.addChild(assistant);

	// Every historical child must report a defined renderVersion, otherwise typing rebuilds the entire transcript.
	for (const child of container.children) {
		expect(child.renderVersion?.(), `${child.constructor.name} must report renderVersion()`).toBeDefined();
	}
	const version = container.renderVersion();
	expect(version).toBeDefined();

	const first = container.renderVirtual(100, { scrollTop: 0, viewportHeight: 40, followEnd: true });
	const second = container.renderVirtual(100, { scrollTop: 0, viewportHeight: 40, followEnd: true });
	// Identical source object proves buildPresentation() was completely skipped on unchanged frames (e.g. Editor keystrokes).
	expect(second).toBe(first);

	// External sibling revision stamps (e.g. Editor.bumpRenderVersion()) must be O(1) with ZERO child renderVersion() calls.
	let childVersionCalls = 0;
	const spy = {
		rev: stampRenderRevision(),
		renderVersion() {
			childVersionCalls++;
			return this.rev;
		},
		render() {
			return ["spy"];
		},
		invalidate() {},
	};
	container.addChild(spy);
	expect(container.renderVersion()).toBeDefined();
	childVersionCalls = 0;
	const fakeEditor = {};
	for (let i = 0; i < 10; i++) {
		stampRenderRevision(fakeEditor);
		expect(container.renderVersion()).toBeDefined();
	}
	expect(childVersionCalls).toBe(0);
});

test("unversioned extension card at index 0 does not force buildPresentation() on subsequent frames", () => {
	const container = new RoutineToolTranscriptContainer(
		() => {},
		() => false,
	);
	let cardLabel = "extension-v1";
	const unversionedCard: Component = {
		render: () => [cardLabel],
		invalidate: () => {},
	};
	container.addChild(unversionedCard);

	const children: CountingComponent[] = [];
	for (let i = 0; i < 200; i++) {
		const c = new CountingComponent([`row ${i}a`, `row ${i}b`]);
		children.push(c);
		container.addChild(c);
	}

	// First render at the bottom (extension card at index 0 is off-screen)
	const v1 = container.renderVirtual(80, { scrollTop: 350, viewportHeight: 40, followEnd: true });
	expect(v1.length).toBeGreaterThan(300);

	// Typing in an external sibling (Editor) must NOT rebuild presentation or re-render off-screen children
	const rendersBefore = children.map((c) => c.renders);
	const fakeEditor = {};
	for (let i = 0; i < 5; i++) {
		stampRenderRevision(fakeEditor);
		container.renderVirtual(80, { scrollTop: 350, viewportHeight: 40, followEnd: true });
	}
	expect(children.map((c) => c.renders)).toEqual(rendersBefore);

	// Scrolling up to index 0 still dynamically re-renders the visible unversioned extension card
	cardLabel = "extension-v2";
	const vTop = container.renderVirtual(80, { scrollTop: 0, viewportHeight: 40, followEnd: false });
	expect(vTop.getLine(0)).toBe("extension-v2");
});

test("frozenPrefix resumes across hiddenCount > 0 and unversioned extension cards during tail streaming", () => {
	const container = new RoutineToolTranscriptContainer();
	container.setHistoryWindowLimit(10);
	// Add >10 children so hiddenCount > 0
	for (let i = 0; i < 15; i++) {
		container.addChild(new CountingComponent([`older-${i}`]));
	}
	// Add an unversioned non-activity extension card inside the visible window
	container.addChild({
		render: () => ["visible-extension-card"],
		invalidate: () => {},
	});
	const visibleSettled: CountingComponent[] = [];
	for (let i = 0; i < 5; i++) {
		const c = new CountingComponent([`recent-${i}`]);
		visibleSettled.push(c);
		container.addChild(c);
	}
	const tail = new CountingComponent(["tail-0"]);
	container.addChild(tail);

	// Initial render populates frozenPrefix with hiddenCount > 0
	container.renderVirtual(80, { scrollTop: 0, viewportHeight: 40, followEnd: true });
	const settledRendersBefore = visibleSettled.map((c) => c.renders);

	// Tail streams 10 updates: frozenPrefix must resume (cleanViewPrefix > 0) without re-rendering settled prefix
	for (let i = 1; i <= 10; i++) {
		tail.lines = [`tail-${i}`];
		tail.invalidate();
		container.renderVirtual(80, { scrollTop: 0, viewportHeight: 40, followEnd: true });
	}
	expect(visibleSettled.map((c) => c.renders)).toEqual(settledRendersBefore);
	expect(
		(container as unknown as { frozenPrefix?: { hiddenCount: number; childCount: number } }).frozenPrefix
			?.hiddenCount,
	).toBeGreaterThan(0);
});

test("RoutineToolGroup with settled ResponseWaitingComponent caches renderVersion() and does not re-render on scroll", () => {
	const container = new RoutineToolTranscriptContainer();
	const now = Date.now() - 10_000;
	const settledWait = new ResponseWaitingComponent(now, "waiting for response", () => ({
		facts: {
			version: 1,
			startedAt: now,
			elapsedMs: 500,
			endedAt: now + 500,
			basis: "sdk-reported",
			phase: "finished",
		},
		clock: "0.5s",
		rate: "100 tok/s",
		label: "done",
	}));
	const waitRenderSpy = vi.spyOn(settledWait, "render");
	const tool = new ToolExecutionComponent(
		"bash",
		"tc-settled-wait",
		{ command: "echo ok" },
		{},
		undefined,
		{ requestRender() {} } as unknown as TUI,
		"/workspace",
	);
	tool.updateResult({ content: [{ type: "text", text: "ok" }], details: {}, isError: false }, false);
	container.addChild(settledWait);
	container.addChild(tool);
	for (let i = 0; i < 40; i++) {
		container.addChild(new CountingComponent([`filler-${i}`]));
	}

	// Warmup render
	container.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: false });
	const callsAfterWarmup = waitRenderSpy.mock.calls.length;

	// Scroll down and back up: the settled RoutineToolGroup must stay cached
	container.renderVirtual(80, { scrollTop: 25, viewportHeight: 20, followEnd: false });
	container.renderVirtual(80, { scrollTop: 0, viewportHeight: 20, followEnd: false });
	expect(waitRenderSpy.mock.calls.length).toBe(callsAfterWarmup);
});
