import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { beforeAll, expect, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const call = {
	...fauxAssistantMessage([{ type: "toolCall" as const, id: "launch", name: "subagent", arguments: {} }]),
	stopReason: "toolUse" as const,
};
const empty = () => ({ ...fauxAssistantMessage([]), stopReason: "stop" as const });
function harness() {
	const chatContainer = new RoutineToolTranscriptContainer();
	chatContainer.setActivityPresentation("list");
	const mode: any = {
		isInitialized: true,
		programStatus: { handleEvent() {} },
		footer: { invalidate() {} },
		chatContainer,
		pendingTools: new Map(),
		ui: { requestRender() {} },
		settingsManager: {
			getShowTerminalProgress: () => false,
			getShowCacheMissNotices: () => false,
			getShowImages: () => false,
			getImageWidthCells: () => undefined,
		},
		session: { modelRuntime: {} },
		sessionManager: SessionManager.inMemory(),
		getRegisteredToolDefinition: () => undefined,
		clearStatusIndicator() {},
		maybeSuggestBugReport() {},
		maybeShowThinkingDropNotice() {},
		maybeShowCacheMissNotice() {},
		getMarkdownThemeWithSettings: getMarkdownTheme,
		getMarkdownTransformers: () => [],
		getUserMessageText: () => "request",
		getUserMessageFoldOptions: () => ({}),
		updatePendingMessagesDisplay() {},
		toolOutputExpanded: false,
	};
	for (const name of ["handleEvent", "renderSessionItems", "addMessageToChat"])
		mode[name] = Reflect.get(InteractiveMode.prototype, name);
	return { mode, text: () => stripAnsi(chatContainer.render(160).join("\n")) };
}
for (const path of ["live", "replay"] as const) {
	async function render(messages: any[]) {
		const h = harness();
		if (path === "replay") h.mode.renderSessionItems(messages);
		else
			for (const message of messages) {
				await h.mode.handleEvent({ type: "message_start", message });
				await h.mode.handleEvent({ type: "message_end", message });
			}
		return h.text();
	}
	test(`${path}: earlier delegation tool followed by empty stop is not a missing reply`, async () => {
		const output = await render([call, empty()]);
		expect(output).not.toMatch(/No answer text|Model ended without a reply/);
	});
	test.each(["length", "error", "aborted"] as const)(
		`${path}: tool-only turn retains %s failure`,
		async (stopReason) => {
			const output = await render([call, { ...empty(), stopReason, errorMessage: "provider failure" }]);
			expect(output).toContain(
				stopReason === "length"
					? "Response was truncated"
					: stopReason === "error"
						? "Error: provider failure"
						: path === "live"
							? "Operation aborted"
							: "provider failure",
			);
		},
	);
	test(`${path}: previous completed tool turn cannot hide a genuine missing reply`, async () => {
		const output = await render([call, empty(), empty()]);
		expect(output).toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});
	test(`${path}: new user turn resets tool context`, async () => {
		const output = await render([call, { role: "user", content: "new request", timestamp: 1 }, empty()]);
		expect(output).toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});
}
