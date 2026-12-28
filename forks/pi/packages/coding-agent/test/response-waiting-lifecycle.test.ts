import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
test.each(["summary", "head-tail", "list", "full"] as const)(
	"live request shows model waiting row and cleans up on visible content and completion under %s",
	async (view) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const chatContainer = new RoutineToolTranscriptContainer();
			chatContainer.setActivityPresentation(view);
			const mode = {
				isInitialized: true,
				programStatus: { handleEvent() {} },
				footer: { invalidate() {} },
				chatContainer,
				pendingTools: new Map(),
				ui: { requestRender() {} },
				settingsManager: {
					getShowTerminalProgress: () => false,
					getShowImages: () => false,
					getImageWidthCells: () => undefined,
				},
				session: {},
				sessionManager: { getCwd: () => "/workspace" },
				getRegisteredToolDefinition: () => undefined,
				clearStatusIndicator() {},
				maybeShowThinkingDropNotice() {},
				maybeShowCacheMissNotice() {},
				getMarkdownThemeWithSettings: getMarkdownTheme,
				getMarkdownTransformers: () => [],
				toolOutputExpanded: false,
			};
			const handle = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
				this: typeof mode,
				event: AgentSessionEvent,
			) => Promise<void>;
			const text = () => stripAnsi(chatContainer.render(120).join("\n"));
			const at = new Date(2026, 9, 8, 10, 0, 0).getTime();
			vi.setSystemTime(at);
			await handle.call(mode, { type: "request_start", timestamp: at });
			vi.setSystemTime(at + 5000);
			expect(text()).toContain("model");
			expect(text()).toContain("waiting on model");
			expect(text()).toContain("5.0s");
			const message = { ...fauxAssistantMessage([]), requestStartedAt: at, timestamp: at + 5000 };
			await handle.call(mode, { type: "message_start", message });
			expect(text()).toContain("waiting on model");
			const redacted = { ...message, content: [{ type: "thinking" as const, thinking: "", redacted: true }] };
			await handle.call(mode, {
				type: "message_update",
				message: redacted,
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: redacted },
			});
			expect(text()).not.toContain("waiting on model");
			await handle.call(mode, { type: "message_end", message: redacted });
			chatContainer.clear();
			await handle.call(mode, { type: "request_start", timestamp: at });
			expect(text()).toContain("waiting on model");
			const call = { ...message, content: [{ type: "toolCall" as const, id: "live", name: "read", arguments: {} }] };
			const frames: string[] = [];
			mode.ui.requestRender = () => {
				frames.push(text());
			};
			await handle.call(mode, { type: "message_start", message: call });
			expect(frames.length).toBeGreaterThan(0);
			for (const frame of frames) {
				expect(frame).not.toContain("waiting on model");
			}
			expect(text()).toMatch(/activity|read/);
			expect(text()).not.toContain("waiting on model");
			await handle.call(mode, { type: "message_end", message: call });
			expect(text()).not.toContain("waiting on model");
			mode.pendingTools.clear();
			chatContainer.clear();
			await handle.call(mode, { type: "agent_end", messages: [], willRetry: false });
			expect(text()).not.toContain("waiting on model");
			await handle.call(mode, { type: "request_start", timestamp: at + 6000 });
			expect(text()).toContain("waiting on model");
			await handle.call(mode, { type: "agent_end", messages: [], willRetry: false });
			expect(chatContainer.children).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	},
);
