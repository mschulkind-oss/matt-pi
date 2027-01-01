import type { AssistantMessage, NestedToolCalls } from "@earendil-works/pi-ai";
import { Text, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { serializeConversation } from "../src/core/compaction/utils.ts";
import { convertToLlm } from "../src/core/messages.ts";
import { NestedCallRecorder } from "../src/core/nested-tool-calls.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { RecordedCodemodeOrigins } from "../src/modes/interactive/components/codemode-origin.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const ui = { requestRender() {} } as unknown as TUI;
function assistant(id: string, script = "ORIGINAL SCRIPT"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "codemode", arguments: { code: script }, thoughtSignature: "OPAQUE" }],
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		stopReason: "toolUse",
		timestamp: 1,
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}
function recorded(parent: string): NestedToolCalls {
	const recorder = new NestedCallRecorder();
	for (const [index, name] of ["read", "bash"].entries()) {
		const row = recorder.start({
			type: "toolCall",
			id: `${parent}/${index + 1}`,
			name,
			arguments: { path: "界🙂 é", command: "ORIGINAL COMMAND" },
		});
		recorder.finish(row, false, "");
	}
	return recorder.snapshot()!;
}
function row(id: string) {
	return new ToolExecutionComponent(
		"codemode",
		id,
		{ code: "ORIGINAL SCRIPT" },
		{},
		{
			renderCall: () => new Text("ORIGINAL SCRIPT", 0, 0),
			renderResult: () => new Text("ORIGINAL PARENT RESULT", 0, 0),
		},
		ui,
		process.cwd(),
	);
}
const lines = (group: RoutineToolTranscriptContainer, width = 120) => group.render(width).map(stripAnsi);
function click(group: RoutineToolTranscriptContainer, y: number) {
	const rendered = group.render(120);
	return group.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width: 120,
		height: rendered.length,
	} as TuiMouseEvent);
}
test("recorded parents with repeated toolCallId across distinct entries retain distinct stable CM tags and real child types", () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage(assistant("same"));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "same",
		toolName: "codemode",
		content: [{ type: "text", text: "ORIGINAL PARENT RESULT" }],
		isError: false,
		nestedCalls: recorded("same"),
		timestamp: 2,
	});
	const second = manager.appendMessage(assistant("same"));
	const origins = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
	const group = new RoutineToolTranscriptContainer();
	const one = row("same"),
		two = row("same");
	one.setCodemodeOrigin(origins.get(first, "same"));
	two.setCodemodeOrigin(origins.get(second, "same"));
	one.setRecordedNestedCalls(recorded("same"));
	two.setRecordedNestedCalls(recorded("same"));
	one.updateResult({ content: [], isError: false });
	two.updateResult({ content: [], isError: false });
	group.addChild(one);
	group.addChild(two);
	expect(lines(group).join()).toMatch(/2\s+calls/);
	group.setActivityPresentation("list");
	const initial = lines(group);
	expect(initial.filter((line) => line.includes("CM1") && /read|bash/.test(line))).toHaveLength(2);
	expect(initial.filter((line) => line.includes("CM2") && /read|bash/.test(line))).toHaveLength(2);
	const next = recorded("same");
	next.calls.push({ id: "same/3", name: "write", arguments: { path: "late.ts" }, status: "unfinished" });
	two.setRecordedNestedCalls(next);
	expect(lines(group).filter((line) => line.includes("CM2") && /read|bash|write/.test(line))).toHaveLength(3);
	const rebuild = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
	expect(rebuild.get(first, "same")).toEqual(origins.get(first, "same"));
	click(group, 0);
	expect(lines(group).join("\n")).toContain("ORIGINAL SCRIPT");
	expect(lines(group).join("\n")).toContain("ORIGINAL PARENT RESULT");
});
test.each([80, 120])("tagged and untagged rows share every fixed column at %i columns", (w) => {
	const manager = SessionManager.inMemory();
	const entry = manager.appendMessage(assistant("c1"));
	const origins = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
	const group = new RoutineToolTranscriptContainer();
	const plainBash = new ToolExecutionComponent(
		"bash",
		"plain",
		{ command: "echo plain" },
		{ transcriptPresentation: () => normalizeTranscriptPresentation(undefined) },
		createAllToolRenderers().bash,
		ui,
		"/workspace",
	);
	const at = new Date(2026, 9, 8, 13, 42, 7).getTime();
	plainBash.setAccountedStart(at);
	plainBash.setRecordedEnd(at + 1000);
	plainBash.updateResult({ content: [{ type: "text", text: "DETAIL" }], isError: false });
	const tagged = row("c1");
	tagged.setCodemodeOrigin(origins.get(entry, "c1"));
	tagged.setRecordedNestedCalls(recorded("c1"));
	group.addChild(plainBash);
	group.addChild(tagged);
	group.setActivityPresentation("list");
	// Start clock (12) + status glyph (1) + gap (1) + duration (7) + gap (1).
	const typeAt = 12 + 1 + 1 + 10 + 1 + 9 + 1;
	const rows = lines(group, w).filter((line) => /\b(bash|read|codemode)\b/.test(line));
	expect(rows.length).toBeGreaterThanOrEqual(3);
	for (const line of rows) {
		// An unknown start clock is an empty cell (11 spaces), not a "?" placeholder.
		expect(line.slice(0, typeAt)).toMatch(/^(\d\d:\d\d:\d\d [AP]M| {11}) .{1} .{10} .{9} $/);
	}
	for (const line of rows.filter((line) => line.includes("CM1"))) {
		expect(line.indexOf("CM1")).toBeGreaterThanOrEqual(typeAt + 11);
	}
});
test.each([1, 2, 23, 24, 40, 80, 120])(
	"fixed origin cells fit %s columns through digit growth, Unicode and resize",
	(width) => {
		const manager = SessionManager.inMemory();
		const entries: string[] = [];
		for (let i = 0; i < 100; i++) entries.push(manager.appendMessage(assistant(`call${i}`)));
		const origins = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
		const group = new RoutineToolTranscriptContainer();
		for (const i of [0, 8, 9, 98, 99]) {
			const item = row(`call${i}`);
			item.setCodemodeOrigin(origins.get(entries[i], `call${i}`));
			item.setRecordedNestedCalls(recorded(`call${i}`));
			group.addChild(item);
		}
		group.setActivityPresentation("list");
		const wide = lines(group, 120);
		expect(
			new Set(
				wide
					.filter((line) => line.includes("read"))
					.map((line) => visibleWidth(line.slice(0, line.indexOf("read")))),
			).size,
		).toBe(1);
		for (const line of group.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(lines(group, 120)).toEqual(wide);
	},
);
test("unproven/ambiguous legacy ownership stays untagged; branch switches cannot borrow parents", () => {
	const manager = SessionManager.inMemory();
	const first = manager.appendMessage(assistant("repeated"));
	const item = row("repeated");
	item.setRecordedNestedCalls(recorded("repeated"));
	const group = new RoutineToolTranscriptContainer();
	group.addChild(item);
	group.setActivityPresentation("list");
	expect(lines(group).join()).not.toContain("CM");
	manager.resetLeaf();
	const other = manager.appendMessage(assistant("repeated"));
	const origins = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
	expect(origins.get(first, "repeated")).toBeUndefined();
	item.setCodemodeOrigin(origins.get(first, "repeated"));
	expect(lines(group).join()).not.toContain("CM");
	item.setCodemodeOrigin(origins.get(other, "repeated"));
	expect(lines(group).join()).toContain("CM1");
	const duplicate = assistant("duplicate");
	duplicate.content.push(duplicate.content[0]);
	const ambiguous = manager.appendMessage(duplicate);
	expect(
		new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch()).get(ambiguous, "duplicate"),
	).toBeUndefined();
});
test("proven recorded nested-codemode chain has an honest parent chain, no fabricated results or inflated calls", () => {
	const manager = SessionManager.inMemory();
	const entry = manager.appendMessage(assistant("root"));
	const item = row("root");
	item.setCodemodeOrigin(new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch()).get(entry, "root"));
	item.setRecordedNestedCalls({
		complete: false,
		calls: [
			{ id: "root/1", name: "codemode", status: "ok" },
			{ id: "root/1/1", name: "read", status: "unfinished" },
			{ id: "legacy", name: "bash", status: "ok" },
		],
	});
	const group = new RoutineToolTranscriptContainer();
	group.addChild(item);
	expect(lines(group).join()).toMatch(/1\s+call/);
	group.setActivityPresentation("list");
	expect(lines(group).find((line) => line.includes("read"))).toContain("CM1>1");
	click(
		group,
		lines(group).findIndex((line) => line.includes("read")),
	);
	expect(lines(group).join("\n")).toContain("Nested result output is not retained");
	expect(lines(group).join("\n")).not.toMatch(/Duration:|Cost:/);
});
test("actual historical adapter proves entry ownership and leaves canonical serialization and model inputs unchanged", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant("same"));
	manager.appendMessage({
		role: "toolResult",
		toolName: "codemode",
		toolCallId: "same",
		content: [
			{ type: "text", text: "PARENT OUTPUT", textSignature: "RESULT SIGNATURE" },
			{ type: "image", data: "IMAGE", mimeType: "image/png" },
		],
		isError: false,
		nestedCalls: recorded("same"),
		timestamp: 2,
	});
	const raw = JSON.stringify(manager.getBranch()),
		llm = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
	const serial = serializeConversation(convertToLlm(manager.buildSessionContext().messages));
	const group = new RoutineToolTranscriptContainer();
	const fake = {
		programStatus: { handleEvent() {} },
		pendingTools: new Map(),
		chatContainer: group,
		sessionManager: manager,
		session: { extensionRunner: { getToolActivity: () => undefined }, modelRuntime: {} },
		settingsManager: {
			getShowCacheMissNotices: () => false,
			getShowImages: () => false,
			getImageWidthCells: () => 60,
		},
		getRegisteredToolDefinition: () => undefined,
		getMarkdownThemeWithSettings: () => undefined,
		getMarkdownTransformers: () => [],
		toolOutputExpanded: false,
		ui,
		addMessageToChat: () => {},
		addCacheWarmingUsage: () => {},
		addCustomEntryToChat: () => {},
	};
	for (const method of ["renderSessionItems"] as const)
		Object.assign(fake, { [method]: Reflect.get(InteractiveMode.prototype, method) });
	const render = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
		this: typeof fake,
		entries: ReturnType<SessionManager["getBranch"]>,
	) => void;
	render.call(fake, manager.getBranch());
	group.setActivityPresentation("list");
	expect(lines(group).join()).toContain("CM1");
	group.setActivityPresentation("full");
	expect(lines(group).join()).toContain("ORIGINAL SCRIPT");
	expect(lines(group).join()).toContain("PARENT OUTPUT");
	expect(JSON.stringify(manager.getBranch())).toBe(raw);
	expect(JSON.stringify(convertToLlm(manager.buildSessionContext().messages))).toBe(llm);
	expect(serializeConversation(convertToLlm(manager.buildSessionContext().messages))).toBe(serial);
});

// The assistant is already persisted before execution starts; streaming rows alone cannot establish ownership.
test("actual live execution events retain recorded parent identity across reused IDs and late child metadata", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant("reused"));
	const one = row("reused"),
		two = row("reused");
	const group = new RoutineToolTranscriptContainer();
	group.addChild(one);
	const mode = {
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		pendingTools: new Map([["reused", one]]),
		chatContainer: group,
		sessionManager: manager,
		ui,
	};
	const event = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: typeof mode,
		event: { type: "tool_execution_start"; toolName: string; toolCallId: string; args: Record<string, string> },
	) => Promise<void>;
	await event.call(mode, {
		type: "tool_execution_start",
		toolName: "codemode",
		toolCallId: "reused",
		args: { code: "ORIGINAL SCRIPT" },
	});
	one.setRecordedNestedCalls(recorded("reused"));
	one.updateResult({ content: [], isError: false });
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "reused",
		toolName: "codemode",
		content: [],
		isError: false,
		timestamp: 2,
	});
	manager.appendMessage(assistant("reused"));
	group.addChild(two);
	Reflect.set(mode, "pendingTools", new Map([["reused", two]]));
	await event.call(mode, {
		type: "tool_execution_start",
		toolName: "codemode",
		toolCallId: "reused",
		args: { code: "ORIGINAL SCRIPT" },
	});
	two.setRecordedNestedCalls(recorded("reused"));
	group.setActivityPresentation("list");
	expect(lines(group).filter((line) => line.includes("CM1") && /read|bash/.test(line))).toHaveLength(2);
	expect(lines(group).filter((line) => line.includes("CM2") && /read|bash/.test(line))).toHaveLength(2);
});

test("codemode tool_execution_start on a long session performs zero branch walks and preserves CM tags", async () => {
	const manager = SessionManager.inMemory();
	const priorCodemodeTurns = 500;
	for (let i = 0; i < 2000; i++) {
		if (i < priorCodemodeTurns) {
			const id = `prior-${i}`;
			manager.appendMessage(assistant(id));
			manager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "codemode",
				content: [],
				isError: false,
				timestamp: i + 1,
			});
		} else {
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `turn ${i}` }],
				timestamp: i + 1,
			});
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `reply ${i}` }],
				api: "openai-responses",
				provider: "openai",
				model: "fixture",
				stopReason: "stop",
				timestamp: i + 1,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		}
	}

	const multiTurn = assistant("call-a");
	multiTurn.content.push({
		type: "toolCall",
		id: "call-b",
		name: "codemode",
		arguments: { code: "ORIGINAL SCRIPT" },
		thoughtSignature: "OPAQUE",
	});
	const turnId = manager.appendMessage(multiTurn);

	const one = row("call-a");
	const two = row("call-b");
	const group = new RoutineToolTranscriptContainer();
	group.addChild(one);
	group.addChild(two);
	const mode = {
		isInitialized: true,
		footer: { invalidate() {} },
		programStatus: { handleEvent() {} },
		pendingTools: new Map([
			["call-a", one],
			["call-b", two],
		]),
		chatContainer: group,
		sessionManager: manager,
		ui,
	};
	const event = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: typeof mode,
		event: { type: "tool_execution_start"; toolName: string; toolCallId: string; args: Record<string, string> },
	) => Promise<void>;

	const getBranchSpy = vi.spyOn(manager, "getBranch");
	await event.call(mode, {
		type: "tool_execution_start",
		toolName: "codemode",
		toolCallId: "call-a",
		args: { code: "ORIGINAL SCRIPT" },
	});
	// Second codemode start in the same revision hits the per-turn cache.
	await event.call(mode, {
		type: "tool_execution_start",
		toolName: "codemode",
		toolCallId: "call-b",
		args: { code: "ORIGINAL SCRIPT" },
	});
	// A third start after a toolResult advances the revision still resolves in O(1) without getBranch().
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-a",
		toolName: "codemode",
		content: [],
		isError: false,
		timestamp: 9999,
	});
	const three = row("call-b");
	group.addChild(three);
	mode.pendingTools.set("call-b", three);
	await event.call(mode, {
		type: "tool_execution_start",
		toolName: "codemode",
		toolCallId: "call-b",
		args: { code: "ORIGINAL SCRIPT" },
	});
	expect(getBranchSpy).toHaveBeenCalledTimes(0);

	one.setRecordedNestedCalls(recorded("call-a"));
	two.setRecordedNestedCalls(recorded("call-b"));
	three.setRecordedNestedCalls(recorded("call-b"));
	group.setActivityPresentation("list");
	const rendered = lines(group);
	expect(rendered.filter((line) => line.includes("CM501") && /read|bash/.test(line))).toHaveLength(2);
	expect(rendered.filter((line) => line.includes("CM502") && /read|bash/.test(line))).toHaveLength(4);
	const expectedOrigins = new RecordedCodemodeOrigins(manager.getSessionId(), manager.getBranch());
	expect(expectedOrigins.get(turnId, "call-a")?.tag).toBe("CM501");
	expect(expectedOrigins.get(turnId, "call-b")?.tag).toBe("CM502");
});
