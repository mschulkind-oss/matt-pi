import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import { beforeAll, expect, test, vi } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ModelRegistry } from "../src/core/model-registry.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { ActivityCache } from "../src/core/transcript-presentation.ts";
import type { ExtensionAPI, MessageActivityProvider, ToolActivityProvider, TranscriptActivity } from "../src/index.ts";
import { CustomEntryComponent } from "../src/modes/interactive/components/custom-entry.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const ui = { requestRender() {} } as unknown as TUI;
const activity: TranscriptActivity = {
	disposition: "activity",
	origin: "extension",
	reason: "observation",
	label: "Recorded observation",
};
const message = {
	role: "custom" as const,
	customType: "notice",
	content: "ORIGINAL COMMUNICATION",
	details: { value: 1 },
	display: true,
	timestamp: 100,
};
const output = (container: RoutineToolTranscriptContainer) => stripAnsi(container.render(200).join("\n"));
/** A local-time clock, so the rendered wall time is stable in any test timezone. */
const clock = (hours: number, minutes: number, seconds: number) =>
	new Date(2026, 9, 9, hours, minutes, seconds).getTime();
async function registered(factory: (pi: ExtensionAPI) => void) {
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(factory, process.cwd(), createEventBus(), runtime);
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);
	return { runner, runtime, extension };
}
function custom(runner: ExtensionRunner, input: Omit<typeof message, "details"> & { details?: unknown } = message) {
	return new CustomMessageComponent(
		input,
		() => new Text(input.content, 0, 0),
		undefined,
		0,
		{},
		undefined,
		undefined,
		undefined,
		undefined,
		runner.getMessageActivity(input.customType),
	);
}
function tool(runner?: ExtensionRunner) {
	return new ToolExecutionComponent(
		"receipt",
		"call",
		{ action: "reply" },
		{ activityProvider: runner?.getToolActivity("receipt") },
		{ renderCall: () => new Text("ORIGINAL CALL", 0, 0), renderResult: () => new Text("ORIGINAL ERROR", 0, 0) },
		ui,
		process.cwd(),
	);
}
test("validated raw-entry activity overrides legacy renderer style without a producer-name exception", async () => {
	const customType = "fixture.coordination.reply";
	const { runner } = await registered((pi) =>
		pi.registerEntryActivity(customType, () => ({ ...activity, origin: "supervisor", reason: "receipt" })),
	);
	const entry = {
		type: "custom" as const,
		id: "reply",
		parentId: null,
		timestamp: "2026-10-09T13:23:47Z",
		customType,
		data: { text: "FULL INTERNAL REPLY" },
	};
	const row = new CustomEntryComponent(
		entry,
		() => new Text(entry.data.text, 0, 0),
		{
			transcriptPresentation: () => ({
				mode: "compact",
				maxLines: 2,
				exceptions: [{ kind: "entry", name: customType, mode: "legacy", maxLines: 2 }],
			}),
		},
		undefined,
		runner.getEntryActivity(customType),
		0,
	);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	expect(output(container)).toContain("1 receipt");
	expect(output(container)).not.toContain(entry.data.text);
	container.setActivityPresentation("list");
	expect(output(container)).toContain(activity.label);
	container.setActivityPresentation("full");
	expect(output(container)).toContain(entry.data.text);
	expect(entry.data.text).toBe("FULL INTERNAL REPLY");
});
test("a supervisor request receipt carries its persisted clock and invents no duration", async () => {
	const customType = "subagent_supervisor_request";
	const { runner } = await registered((pi) =>
		pi.registerMessageActivity(customType, () => ({
			disposition: "activity",
			origin: "supervisor",
			reason: "receipt",
			label: "? worker → supervisor · decision · REAL QUESTION",
			status: "info",
		})),
	);
	const row = custom(runner, { ...message, customType, timestamp: clock(9, 42, 17) });
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	const data = row.activityRowData();
	expect(data.startedAt).toBe(clock(9, 42, 17));
	// One recorded instant with no separately recorded end: no duration is fabricated.
	expect(data.endedAt).toBeUndefined();
	expect(data.elapsedMs).toBeUndefined();
	expect(stripAnsi(row.renderActivityRow(100)[0]!)).toMatch(/^09:42:17 AM /);
});
test("a supervisor reply receipt entry carries its persisted clock and invents no duration", async () => {
	const customType = "subagent_supervisor_reply";
	const { runner } = await registered((pi) =>
		pi.registerEntryActivity(customType, () => ({
			disposition: "activity",
			origin: "supervisor",
			reason: "receipt",
			label: "↩ supervisor → worker · decision · ANSWER",
			status: "info",
		})),
	);
	const entry = {
		type: "custom" as const,
		id: "reply",
		parentId: null,
		timestamp: new Date(clock(9, 42, 17)).toISOString(),
		customType,
		data: { text: "FULL INTERNAL REPLY" },
	};
	const row = new CustomEntryComponent(
		entry,
		() => new Text("FULL INTERNAL REPLY", 0, 0),
		{ transcriptPresentation: () => ({ mode: "compact", maxLines: 2, exceptions: [] }) },
		undefined,
		runner.getEntryActivity(customType),
		0,
	);
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	const data = row.activityRowData();
	expect(data.startedAt).toBe(clock(9, 42, 17));
	expect(data.endedAt).toBeUndefined();
	expect(data.elapsedMs).toBeUndefined();
	expect(stripAnsi(row.renderActivityRow(100)[0]!)).toMatch(/^09:42:17 AM /);
});
const readableEntryClassifications: (TranscriptActivity | undefined)[] = [
	undefined,
	{ disposition: "communication", origin: "supervisor", reason: "dialogue" },
];
test.each(readableEntryClassifications)(
	"unclassified or human-facing legacy raw entries remain readable: %j",
	async (classification) => {
		const customType = "fixture.coordination.reply";
		const { runner } = await registered((pi) => pi.registerEntryActivity(customType, () => classification));
		const entry = {
			type: "custom" as const,
			id: "reply",
			parentId: null,
			timestamp: "2026-10-09T13:23:47Z",
			customType,
			data: { text: "ORIGINAL READABLE REPORT" },
		};
		const row = new CustomEntryComponent(
			entry,
			() => new Text(entry.data.text, 0, 0),
			{
				transcriptPresentation: () => ({
					mode: "compact",
					maxLines: 2,
					exceptions: [{ kind: "entry", name: customType, mode: "legacy", maxLines: 2 }],
				}),
			},
			undefined,
			runner.getEntryActivity(customType),
			0,
		);
		const container = new RoutineToolTranscriptContainer();
		container.addChild(row);
		expect(row.routineActivity(true)).toBeUndefined();
		expect(output(container)).toContain(entry.data.text);
	},
);
test("public dedicated registration reaches loader, runner, cache, custom component and real group without fake calls/tasks", async () => {
	const provider = vi.fn(() => activity);
	const { runner } = await registered((pi) => pi.registerMessageActivity("notice", provider));
	const row = custom(runner);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	expect(output(container)).toContain("1 observation");
	expect(output(container)).not.toMatch(/call|task|wake|\/|ms|100/);
	container.setActivityPresentation("list");
	expect(output(container)).toContain("Recorded observation");
	container.setActivityPresentation("full");
	expect(output(container)).toContain("ORIGINAL COMMUNICATION");
	container.render(80);
	row.invalidate();
	container.render(40);
	expect(provider).toHaveBeenCalledTimes(1);
	expect(message.details.value).toBe(1);
});
test.each([
	undefined,
	{ ...activity, disposition: "communication", reason: "actionable" },
	{ ...activity, origin: "unknown" },
	{ ...activity, label: "x".repeat(161) },
	{ ...activity, elapsedMs: -1 },
])("registered invalid/communication result stays outside group: %j", async (value) => {
	const { runner } = await registered((pi) =>
		pi.registerMessageActivity("notice", (() => value) as MessageActivityProvider),
	);
	const row = custom(runner);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	expect(row.routineActivity(true)).toBeUndefined();
	expect(output(container)).toContain("notice");
	row.setExpanded(true);
	expect(output(container)).toContain(message.content);
});
test("absent and legacy hints-only API do not prove activity; throwing callback retains safe ordinary detail", async () => {
	for (const factory of [
		() => {},
		(pi: ExtensionAPI) => pi.registerMessageHints("notice", () => ({ label: "legacy" })),
		(pi: ExtensionAPI) =>
			pi.registerMessageActivity("notice", () => {
				throw Error("PRIVATE");
			}),
	]) {
		const { runner } = await registered(factory);
		const row = custom(runner);
		const container = new RoutineToolTranscriptContainer();
		container.addChild(row);
		expect(row.routineActivity(true)).toBeUndefined();
		expect(output(container)).not.toContain("observation");
		row.setExpanded(true);
		expect(output(container)).toContain(message.content);
	}
});
test("unsupported/rejected idle notice uses ordinary renderer, never the old muted inference", async () => {
	const input = {
		...message,
		customType: "subagent_control_notice",
		details: {
			value: 1,
			event: { source: "async", type: "needs_attention", reason: "idle", agent: "worker", elapsedMs: 1000 },
		},
	};
	const { runner } = await registered(() => {});
	const row = custom(runner, input);
	expect(stripAnsi(row.render(200).join("\n"))).not.toContain("no observed activity");
	row.setExpanded(true);
	expect(stripAnsi(row.render(200).join("\n"))).toContain(message.content);
});
test("tool receipts have separate counters, operational errors stay activity; explicit communication overrides native default", async () => {
	const { runner } = await registered((pi) =>
		pi.registerToolActivity("receipt", () => ({ ...activity, reason: "receipt", status: "error" })),
	);
	const row = tool(runner);
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL ERROR" }], isError: true });
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	expect(output(container)).toContain("1 receipt");
	expect(output(container)).not.toMatch(/call|task|\/|completed/);
	container.setActivityPresentation("full");
	expect(output(container)).toContain("ORIGINAL ERROR");
	const communication = await registered((pi) =>
		pi.registerToolActivity("receipt", () => ({
			disposition: "communication",
			origin: "supervisor",
			reason: "dialogue",
		})),
	);
	expect(tool(communication.runner).routineActivity(true)).toBeUndefined();
	expect(tool().routineActivity(true)?.kind).toBe("tool");
});
test("a tool receipt derives its duration from the tool's accounted start to its recorded end", async () => {
	const { runner } = await registered((pi) =>
		pi.registerToolActivity("receipt", () => ({
			disposition: "activity",
			origin: "supervisor",
			reason: "receipt",
			label: "supervisor · reply",
			status: "info",
		})),
	);
	const row = tool(runner);
	row.setAccountedStart(clock(9, 42, 17));
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL" }], isError: false });
	row.setRecordedEnd(clock(9, 42, 21));
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	const data = row.activityRowData();
	expect(data.startedAt).toBe(clock(9, 42, 17));
	expect(data.endedAt).toBe(clock(9, 42, 21));
	expect(data.elapsedMs).toBe(4000);
	expect(stripAnsi(row.renderActivityRow(100)[0]!)).toContain("4.0s");
});
test("a tool receipt with no accounted start invents no duration", async () => {
	const { runner } = await registered((pi) =>
		pi.registerToolActivity("receipt", () => ({ ...activity, reason: "receipt" })),
	);
	const row = tool(runner);
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL" }], isError: false });
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	expect(row.activityRowData().elapsedMs).toBeUndefined();
});
test("a tool receipt with no recorded end invents no duration", async () => {
	const { runner } = await registered((pi) =>
		pi.registerToolActivity("receipt", () => ({ ...activity, reason: "receipt" })),
	);
	const row = tool(runner);
	row.setAccountedStart(clock(9, 42, 17));
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL" }], isError: false });
	expect(row.routineActivity(true)?.kind).toBe("receipt");
	expect(row.activityRowData().elapsedMs).toBeUndefined();
});
test.each([undefined, { ...activity, reason: "unknown" }, { ...activity, elapsedMs: Infinity }, "throws"])(
	"registered invalid tool classification falls back to ordinary native activity: %j",
	async (value) => {
		const { runner } = await registered((pi) =>
			pi.registerToolActivity("receipt", (() => {
				if (value === "throws") throw Error("PRIVATE");
				return value;
			}) as ToolActivityProvider),
		);
		const row = tool(runner);
		expect(row.routineActivity(true)?.kind).toBe("tool");
		const container = new RoutineToolTranscriptContainer();
		container.addChild(row);
		expect(output(container)).toContain("call");
		row.setExpanded(true);
		expect(output(container)).toContain("ORIGINAL CALL");
	},
);
test("immutable validated cache isolates producer and consumer mutation and refreshes only accepted input updates", async () => {
	const mutable = { ...activity, summary: "before" };
	const provider: MessageActivityProvider<{ value: number }> = vi.fn((input) => {
		input.details.value = 99;
		return mutable;
	});
	const { runner } = await registered((pi) => pi.registerMessageActivity("notice", provider));
	const row = custom(runner);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	container.setActivityPresentation("list");
	mutable.label = "mutated";
	expect(output(container)).toContain("Recorded observation");
	expect(message.details.value).toBe(1);
	row.updateMessage({ ...message, details: { value: 2 } });
	expect(output(container)).toContain("mutated");
	expect(provider).toHaveBeenCalledTimes(2);
	const cache = new ActivityCache();
	cache.update(() => activity, message);
	expect(Object.isFrozen(cache.activity)).toBe(true);
	expect(() => Object.assign(cache.activity!, { label: "bad" })).toThrow();
});
test("terminal/control/OSC8 data is sanitized, accessor/oversize/unknown input cannot hide content", () => {
	const cache = new ActivityCache();
	cache.update(
		() => ({ ...activity, label: "\x1b]8;;https://bad\x07界👩‍💻\x1b]8;;\x07\n\x1b[31mtest\u202e" }),
		message,
	);
	expect(cache.activity?.disposition === "activity" && cache.activity.label).toBe("界👩‍💻 test");
	let read = false;
	const bad = {
		...activity,
		get label() {
			read = true;
			return "bad";
		},
	};
	cache.update(() => bad, message);
	expect(cache.activity).toBeUndefined();
	expect(read).toBe(false);
});
test("registration collisions and disposal/reload cannot silently choose a classification", async () => {
	let pi!: ExtensionAPI;
	let dispose!: () => void;
	const first = await registered((api) => {
		pi = api;
		dispose = api.registerMessageActivity("notice", () => activity);
	});
	expect(() => pi.registerMessageActivity("notice", () => activity)).toThrow();
	dispose();
	expect(first.runner.getMessageActivity("notice")).toBeUndefined();
	pi.registerMessageActivity("notice", () => activity);
	const other = await loadExtensionFromFactory(
		(api) => {
			api.registerMessageActivity("notice", () => activity);
		},
		process.cwd(),
		createEventBus(),
		first.runtime,
		"<other>",
	);
	const runner = new ExtensionRunner(
		[first.extension, other],
		first.runtime,
		process.cwd(),
		SessionManager.inMemory(),
		{} as ModelRegistry,
	);
	expect(custom(runner).routineActivity(true)).toBeUndefined();
	first.runtime.invalidate();
	expect(() => pi.registerMessageActivity("other", () => activity)).toThrow();
	expect(custom(first.runner).routineActivity(true)).toBeUndefined();
});

test("unregistered callbacks held by existing components cannot run again or borrow a replacement registration", async () => {
	let disposeMessage!: () => void;
	let disposeTool!: () => void;
	let api!: ExtensionAPI;
	const messageProvider = vi.fn(() => activity);
	const toolProvider = vi.fn(() => ({ ...activity, reason: "receipt" as const }));
	const { runner } = await registered((pi) => {
		api = pi;
		disposeMessage = pi.registerMessageActivity("notice", messageProvider);
		disposeTool = pi.registerToolActivity("receipt", toolProvider);
	});
	const messageRow = custom(runner),
		toolRow = tool(runner);
	disposeMessage();
	disposeMessage();
	disposeTool();
	disposeTool();
	api.registerMessageActivity("notice", () => activity);
	api.registerToolActivity("receipt", () => activity);
	messageRow.updateMessage({ ...message, details: { value: 2 } });
	toolRow.updateResult({ content: [], isError: false });
	expect(messageRow.routineActivity(true)).toBeUndefined();
	expect(toolRow.routineActivity(true)?.kind).toBe("tool");
	expect(messageProvider).toHaveBeenCalledTimes(1);
	expect(toolProvider).toHaveBeenCalledTimes(1);
});
test("real tool receipt input updates isolate arguments, signatures, images and output mutations from producer copies", async () => {
	const args = { action: "reply" },
		result = {
			content: [
				{ type: "text", text: "ORIGINAL", textSignature: "OPAQUE" },
				{ type: "image", data: "IMAGE", mimeType: "image/png" },
			],
			details: { count: 2 },
			isError: true,
		};
	const before = JSON.stringify({ args, result });
	const returned = { ...activity, reason: "receipt" as const, status: "error" as const };
	const provider: ToolActivityProvider<{ action: string }, { count: number }> = vi.fn((input) => {
		input.args.action = "MUTATED";
		for (const block of input.result?.content ?? []) {
			if (block.type === "text") {
				block.text = "MUTATED";
				block.textSignature = "MUTATED";
			} else block.data = "MUTATED";
		}
		if (input.result) input.result.details.count = 99;
		return returned;
	});
	const { runner } = await registered((pi) => {
		pi.registerToolActivity("receipt", provider);
	});
	const row = new ToolExecutionComponent(
		"receipt",
		"recorded",
		args,
		{ activityProvider: runner.getToolActivity("receipt") },
		undefined,
		ui,
		process.cwd(),
	);
	row.updateResult(result);
	expect(JSON.stringify({ args, result })).toBe(before);
	returned.label = "later";
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	container.setActivityPresentation("list");
	expect(output(container)).toContain("Recorded observation");
	const count = vi.mocked(provider).mock.calls.length;
	container.render(40);
	row.invalidate();
	container.render(120);
	expect(provider).toHaveBeenCalledTimes(count);
	row.updateResult(result);
	expect(output(container)).toContain("later");
	expect(JSON.stringify({ args, result })).toBe(before);
});

test("async idle observation uses its recorded publication clock live and after session reload", async () => {
	const { runner } = await registered((pi) =>
		pi.registerMessageActivity("subagent_control_notice", () => ({
			...activity,
			origin: "async",
			label: "worker · no observed activity",
		})),
	);
	const notice = {
		...message,
		customType: "subagent_control_notice",
		timestamp: clock(16, 1, 45),
		details: {
			source: "async",
			event: { ts: clock(16, 1, 44), reason: "idle" },
			activity: { version: 1, disposition: "activity", origin: "async", reason: "observation" },
		},
	};
	const dir = mkdtempSync(join(tmpdir(), "observation-clock-"));
	let restored: typeof notice;
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(notice.timestamp);
		const manager = SessionManager.create("/tmp", dir);
		manager.appendMessage({ role: "user", content: "request", timestamp: notice.timestamp - 1000 });
		manager.appendCustomMessageEntry(notice.customType, notice.content, notice.display, notice.details);
		// Reopen the actual persisted session, then reconstruct the UI message through Core.
		vi.setSystemTime(notice.timestamp + 60000);
		restored = SessionManager.open(manager.getSessionFile()!)
			.buildSessionContext()
			.messages.find((m) => m.role === "custom") as typeof notice;
	} finally {
		vi.useRealTimers();
		rmSync(dir, { recursive: true, force: true });
	}
	for (const input of [notice, restored]) {
		const component = custom(runner, input);
		expect(component.activityRowData().startedAt).toBe(notice.timestamp);
		expect(stripAnsi(component.renderActivityRow(160).join("\n"))).toContain("04:01:45 PM");
	}
	for (const timestamp of [undefined, NaN, Infinity, -1]) {
		const component = custom(runner, { ...notice, timestamp } as typeof notice);
		expect(component.activityRowData().startedAt).toBeUndefined();
		expect(stripAnsi(component.renderActivityRow(160).join("\n"))).not.toMatch(/\d\d:\d\d:\d\d [AP]M/);
	}
});
