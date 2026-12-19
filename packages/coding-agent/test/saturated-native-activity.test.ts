import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { formatActivityClock } from "../src/modes/interactive/components/activity-row.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
test.each([48, 120])(
	"every requested native frame shares saturated geometry, narration boundary and recorded clock at %i",
	async (width) => {
		const at = Date.UTC(2026, 9, 9, 12, 34, 56);
		const chatContainer = new RoutineToolTranscriptContainer();
		chatContainer.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		chatContainer.addChild(
			new AssistantMessageComponent(fauxAssistantMessage([{ type: "text", text: "Genuine narration." }])),
		);
		for (let i = 0; i < 8; i++) {
			const item = new ToolExecutionComponent(
				"read",
				`seed-${i}`,
				{ path: `seed-${i}` },
				{},
				undefined,
				{ requestRender() {} } as never,
				"/tmp",
			);
			item.updateResult({ content: [{ type: "text", text: `DETAIL ${i}` }], isError: false });
			chatContainer.addChild(item);
		}
		chatContainer.addChild(
			new CompactionSummaryMessageComponent({
				role: "compactionSummary",
				summary: "original summary",
				tokensBefore: 258000,
				timestamp: at,
			}),
		);
		const frames: (readonly string[])[] = [];
		const raw = () => chatContainer.render(width);
		const height = raw().length;
		const mode = {
			isInitialized: true,
			programStatus: { handleEvent() {} },
			footer: { invalidate() {} },
			chatContainer,
			pendingTools: new Map(),
			ui: {
				requestRender() {
					frames.push(raw());
				},
			},
			settingsManager: {
				getShowTerminalProgress: () => false,
				getShowImages: () => false,
				getImageWidthCells: () => undefined,
			},
			session: {},
			sessionManager: { getCwd: () => "/tmp" },
			getRegisteredToolDefinition: () => undefined,
			clearStatusIndicator() {},
			maybeShowThinkingDropNotice() {},
			maybeShowCacheMissNotice() {},
			getMarkdownThemeWithSettings: getMarkdownTheme,
			getMarkdownTransformers: () => [],
			toolOutputExpanded: false,
		};
		const handle = Reflect.get(InteractiveMode.prototype, "handleEvent");
		await handle.call(mode, { type: "request_start", timestamp: at });
		const message = { ...fauxAssistantMessage([]), requestStartedAt: at, timestamp: at + 1000 };
		await handle.call(mode, { type: "message_start", message });
		const stream = { ...message, content: [{ type: "thinking", thinking: "" }] };
		await handle.call(mode, {
			type: "message_update",
			message: stream,
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: stream },
		});
		expect(frames.length).toBeGreaterThan(2);
		for (const rows of frames) {
			expect(rows).toHaveLength(height);
			const plain = rows.map(stripAnsi);
			const narration = plain.findIndex((line) => line.trim() === "Genuine narration.");
			expect(plain[narration + 1].trim()).toBe("");
			expect(plain[narration + 2].trim()).not.toBe("");
			expect(rows[narration + 1]).not.toMatch(/\x1b\[(?:4[0-9]|48|10[0-7])(?:;\d+)*m/);
			expect(plain.join("\n")).toContain(formatActivityClock(at));
			expect(plain.at(-1)).toMatch(width < 64 ? /compa…/ : /compaction/);
			expect(plain.join("\n")).not.toMatch(/waiting for response|streaming response/);
		}
		const call = {
			...message,
			content: [{ type: "toolCall", id: "actual-arrival", name: "read", arguments: { path: "actual" } }],
		};
		await handle.call(mode, {
			type: "message_update",
			message: call,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: call },
		});
		expect(raw()).toHaveLength(height);
		expect(raw().map(stripAnsi).join("\n")).not.toMatch(/waiting for response|streaming response/);
		const rows = raw();
		const omission = rows.map(stripAnsi).findIndex((line) => line.includes("…"));
		chatContainer.handleMouse({
			type: "click",
			button: "left",
			x: 0,
			y: omission,
			screenX: 0,
			screenY: omission,
			width,
			height: rows.length,
		} as never);
		chatContainer.render(width);
		expect(
			chatContainer.children
				.filter((child) => child instanceof ToolExecutionComponent)
				.every((child) => !child.getExpanded()),
		).toBe(true);
	},
);
