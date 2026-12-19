import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Spacer, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { createCodemodeToolDefinition } from "../src/extensions/codemode/tool.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const plain = (container: RoutineToolTranscriptContainer) => container.render(100).map(stripAnsi);
const mouse = (container: RoutineToolTranscriptContainer, y: number) =>
	container.handleMouse({
		type: "click",
		button: "left",
		x: 0,
		y,
		screenX: 0,
		screenY: y,
		width: 100,
		height: container.render(100).length,
	} as TuiMouseEvent);
test("assistant default padding keeps prose inset but fenced code flush-left", () => {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Prose\n\n```sh\nfirst\n  nested\n```" }],
		api: "openai-responses",
		provider: "openai",
		model: "test",
		timestamp: 0,
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const rows = new AssistantMessageComponent(message).render(80).map((line) => stripAnsi(line).trimEnd());
	expect(rows).toContain(" Prose");
	expect(rows).toContain("```sh");
	expect(rows).toContain("first");
	expect(rows).toContain("  nested");
});
test("consecutive prompts have exactly one normal-background separator", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(new UserMessageComponent("first"));
	container.addChild(new Spacer(1));
	container.addChild(new UserMessageComponent("second"));
	const rows = container.render(100);
	const text = rows.map((line) => stripAnsi(line).trim());
	const first = text.indexOf("first"),
		second = text.indexOf("second");
	expect(second - first).toBe(2);
	expect(rows[first + 1]).not.toContain(theme.getBgAnsi("userMessageBg"));
});
test("watch summaries join bulk activity, list one line, and retain expandable details", () => {
	const message = {
		role: "custom" as const,
		customType: "background-task-watch",
		timestamp: 0,
		display: true,
		content: "ORIGINAL MODEL WAKE",
		details: {
			watches: [
				{
					condition: "output",
					taskName: "CI",
					pattern: "CI_UPDATE",
					output: "CI_UPDATE Linux tests failed\njob=unit-tests\nPRIVATE LOG DETAIL",
				},
			],
		},
	};
	const container = new RoutineToolTranscriptContainer();
	container.addChild(
		new CustomMessageComponent(message, () => new Text("PRIVATE LOG DETAIL", 0, 0), undefined, 1, {
			transcriptPresentation: () =>
				normalizeTranscriptPresentation({
					exceptions: [{ kind: "message", name: message.customType, mode: "legacy" }],
				}),
		}),
	);
	expect(plain(container)).toHaveLength(1);
	expect(plain(container)[0]).toContain("1 wake-up");
	container.setActivityPresentation("list");
	expect(plain(container)).toHaveLength(1);
	expect(plain(container)[0]).toContain("CI · Linux tests failed");
	expect(plain(container)[0]).not.toContain("PRIVATE");
	mouse(container, 0);
	expect(plain(container).join("\n")).toContain("PRIVATE LOG DETAIL");
	expect(message.content).toBe("ORIGINAL MODEL WAKE");
	expect(message.details.watches[0].output).toContain("PRIVATE LOG DETAIL");
});
test.each(["idle", "supervisor_request"])(
	"unregistered %s control communication retains native rendering instead of guessed idle classification",
	(reason) => {
		const message = {
			role: "custom" as const,
			customType: "subagent_control_notice",
			timestamp: 0,
			display: true,
			content: "ORIGINAL CONTROL GUIDANCE",
			details: {
				event: { type: "needs_attention", reason, agent: "worker", elapsedMs: 120000, runId: "PRIVATE UUID" },
			},
		};
		const container = new RoutineToolTranscriptContainer();
		container.addChild(
			new CustomMessageComponent(
				message,
				() => new Text("FULL GUIDANCE\nRECOVERY COMMAND\nPRIVATE UUID", 0, 0),
				undefined,
				1,
				{
					transcriptPresentation: () =>
						normalizeTranscriptPresentation({
							exceptions: [{ kind: "message", name: message.customType, mode: "legacy" }],
						}),
				},
			),
		);
		const rows = plain(container);
		expect(rows.join("\n")).toContain("FULL GUIDANCE");
		expect(rows.join("\n")).toContain("RECOVERY COMMAND");
		expect(rows.join("\n")).not.toContain("2m");
		expect(message.content).toBe("ORIGINAL CONTROL GUIDANCE");
	},
);
test("list inspection splits actual codemode calls, keeps identity on updates, and preserves parent detail", () => {
	const row = new ToolExecutionComponent(
		"codemode",
		"script",
		{ code: "ORIGINAL SCRIPT" },
		{},
		createCodemodeToolDefinition(),
		{ requestRender() {} } as never,
		"/workspace",
	);
	row.setArgsComplete();
	row.markExecutionStarted();
	const calls = [
		{
			id: "script/0",
			name: "read",
			args: JSON.stringify({ path: "/workspace/example.ts" }),
			status: "running" as const,
		},
		{ id: "script/1", name: "bash", args: JSON.stringify({ command: "npm test" }), status: "ok" as const },
	];
	const result = { content: [{ type: "text", text: "ORIGINAL PARENT OUTPUT" }], details: { calls }, isError: false };
	row.updateResult(result, true);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	expect(plain(container)).toHaveLength(1);
	container.setActivityPresentation("list");
	expect(plain(container)).toHaveLength(2);
	expect(plain(container)[0]).toContain("example.ts");
	expect(plain(container)[1]).toContain("npm test");
	mouse(container, 0);
	expect(plain(container).join("\n")).toContain("Arguments (recorded preview)");
	row.updateResult({
		...result,
		details: { calls: [{ ...calls[0], status: "error", error: "ORIGINAL ERROR" }, calls[1]] },
	});
	expect(plain(container).join("\n")).toContain("ORIGINAL ERROR");
	container.setActivityPresentation("full");
	const full = plain(container).join("\n");
	expect(full).toContain("ORIGINAL SCRIPT");
	expect(full).toContain("ORIGINAL PARENT OUTPUT");
	expect(result.details.calls[0].status).toBe("running");
});

test("persisted nested-call records remain inspectable without producer details or reconstructed results", () => {
	const row = new ToolExecutionComponent(
		"codemode",
		"history",
		{ code: "UNPARSED SCRIPT" },
		{},
		createCodemodeToolDefinition(),
		{ requestRender() {} } as never,
		"/workspace",
	);
	row.updateResult({ content: [{ type: "text", text: "ORIGINAL OUTPUT" }], isError: true });
	const record = {
		calls: [
			{
				id: "history/0",
				name: "read",
				arguments: { path: "/workspace/saved.ts" },
				status: "ok" as const,
				durationMs: 2300,
			},
			{ id: "history/1", name: "bash", argumentsBytes: 12345, status: "unfinished" as const },
		],
		complete: false,
	};
	row.setRecordedNestedCalls(record);
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);
	container.setActivityPresentation("list");
	const rows = plain(container);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toContain("incomplete");
	expect(rows[0]).toContain("saved.ts");
	expect(rows[0]).toContain("2.3s");
	expect(rows[1].trimStart()).toMatch(/^\?/);
	mouse(container, 1);
	const detail = plain(container).join("\n");
	expect(detail).toContain("Status: unfinished");
	expect(detail).toContain("12345");
	expect(detail).toContain("not retained");
	expect(detail).not.toContain("0ms");
	row.setRecordedNestedCalls({ ...record, complete: true });
	expect(plain(container)[0]).not.toContain("incomplete");
	row.setRecordedNestedCalls(record);
	expect(plain(container)[0]).toContain("incomplete");
	container.setActivityPresentation("full");
	expect(plain(container).join("\n")).toContain("UNPARSED SCRIPT");
	expect(record.calls[1].status).toBe("unfinished");
});

test("final nested metadata hydrates the displayed component even after its pending entry is removed", async () => {
	const row = new ToolExecutionComponent(
		"codemode",
		"finished",
		{ code: "SCRIPT" },
		{},
		createCodemodeToolDefinition(),
		{ requestRender() {} } as never,
		"/workspace",
	);
	row.updateResult({ content: [{ type: "text", text: "OUTPUT" }], isError: false });
	const chat = new RoutineToolTranscriptContainer();
	chat.addChild(row);
	chat.setActivityPresentation("list");
	const mode = Object.create(InteractiveMode.prototype) as any;
	mode.programStatus = { handleEvent() {} };
	mode.isInitialized = true;
	mode.pendingTools = new Map();
	mode.chatContainer = chat;
	mode.footer = { invalidate() {} };
	mode.ui = { requestRender() {} };
	await mode.handleEvent({
		type: "message_start",
		message: {
			role: "toolResult",
			toolCallId: "finished",
			toolName: "codemode",
			content: [{ type: "text", text: "OUTPUT" }],
			isError: false,
			timestamp: 0,
			nestedCalls: {
				calls: [
					{ id: "finished/0", name: "read", arguments: { path: "AFTER END.ts" }, status: "ok", durationMs: 1234 },
				],
				complete: true,
			},
		},
	});
	expect(plain(chat).join("\n")).toContain("AFTER END.ts");
	expect(plain(chat).join("\n")).toContain("1.2s");
});

test("compaction is one quiet row until expanded", () => {
	const row = new CompactionSummaryMessageComponent({
		role: "compactionSummary",
		summary: "PRIVATE COMPACTION SUMMARY",
		tokensBefore: 261450,
		timestamp: 0,
	});
	const closed = row.render(80);
	expect(closed).toHaveLength(1);
	expect(stripAnsi(closed[0])).toContain("261,450");
	expect(closed[0]).not.toContain(theme.getBgAnsi("customMessageBg"));
	row.setExpanded(true);
	expect(row.render(80).map(stripAnsi).join("\n")).toContain("PRIVATE COMPACTION SUMMARY");
});
