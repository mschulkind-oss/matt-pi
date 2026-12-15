import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import type { ToolDefinition } from "../../src/core/extensions/types.ts";
import { RoutineToolTranscriptContainer } from "../../src/modes/interactive/components/routine-tool-transcript.ts";
import type { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createHarness } from "./harness.ts";

beforeAll(() => initTheme("dark"));
afterEach(() => vi.useRealTimers());

const CLOCK = /\d\d:\d\d:\d\d [AP]M/g;
const clocks = (chat: RoutineToolTranscriptContainer) =>
	chat
		.render(140)
		.filter((line) => !stripAnsi(line).includes("response"))
		.flatMap((line) => stripAnsi(line).match(CLOCK) ?? []);

test("live and rebuilt activity clocks agree, chain across steps, and restart per run", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	const at = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
	vi.setSystemTime(at(9, 42, 0));
	// Each tool finishes at the time the test schedules, so every boundary is exact.
	const finishes = [at(9, 42, 10), at(9, 42, 20), at(9, 43, 5)];
	const tool: ToolDefinition = {
		name: "private",
		label: "private",
		description: "private",
		parameters: Type.Object({}),
		getCompactHints: ({ result }) => ({ summary: result ? "safe completion" : "safe pending" }),
		execute: async () => {
			vi.setSystemTime(finishes.shift()!);
			return { content: [{ type: "text", text: "PRIVATE RESULT" }], details: {} };
		},
	};
	const harness = await createHarness({ extensionFactories: [(pi) => pi.registerTool(tool)] });
	const chatContainer = new RoutineToolTranscriptContainer();
	const prototype = InteractiveMode.prototype as unknown as {
		handleEvent(this: unknown, event: AgentSessionEvent): Promise<void>;
		renderSessionItems(this: unknown, items: readonly unknown[]): void;
		getRegisteredToolDefinition(this: unknown, name: string): ConstructorParameters<typeof ToolExecutionComponent>[4];
	};
	const mode = {
		programStatus: { handleEvent() {} },
		footer: { invalidate() {} },
		chatContainer,
		loadedResourcesContainer: new Container(),
		pendingMessagesContainer: new Container(),
		pendingTools: new Map<string, ToolExecutionComponent>(),
		ui: { requestRender: vi.fn() } as unknown as TUI,
		settingsManager: harness.settingsManager,
		sessionManager: harness.sessionManager,
		session: harness.session,
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		isInitialized: true,
		getRegisteredToolDefinition: prototype.getRegisteredToolDefinition,
		getMarkdownThemeWithSettings: getMarkdownTheme,
		getMarkdownTransformers: () => [],
		maybeShowThinkingDropNotice: vi.fn(),
		maybeShowCacheMissNotice: vi.fn(),
		showStatus: vi.fn(),
		clearStatusIndicator: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		flushPendingBashComponents: vi.fn(),
		maybeShowAssistantDiagnostics: vi.fn(),
		addMessageToChat: () => {},
		updateThinkingBlockVisibility: () => {},
	};
	const work: Promise<void>[] = [];
	harness.session.subscribe((event) => {
		work.push(prototype.handleEvent.call(mode, event));
	});
	const expectedFirstRun = ["09:42:00 AM", "09:42:10 AM", "09:42:10 AM", "09:42:20 AM"];
	try {
		// Persisted request timestamps: each model request is dispatched when the previous step's results land.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("private", {}, { id: "one" })], { timestamp: at(9, 42, 0) }),
			fauxAssistantMessage([fauxToolCall("private", {}, { id: "two" })], { timestamp: at(9, 42, 10) }),
			fauxAssistantMessage("done", { timestamp: at(9, 42, 20) }),
		]);
		await harness.session.prompt("run");
		await Promise.all(work);
		chatContainer.setActivityPresentation("list");
		// Start A, end A, start B, end B: B starts exactly when A's result landed.
		const live = clocks(chatContainer);
		expect(chatContainer.render(140).filter((line) => stripAnsi(line).includes("response"))).toHaveLength(0);
		// Only the visible final answer owns metrics; intermediate tool steps stay activity.
		const rendered = chatContainer.render(140).map(stripAnsi);
		const metricsLines = rendered.filter((line) => line.includes("tok/s"));
		expect(metricsLines).toHaveLength(1);
		expect(rendered.findIndex((line) => line.includes("tok/s"))).toBeGreaterThan(
			rendered.findIndex((line) => line.includes("done")),
		);
		const savedRequests = harness.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.responseMetrics);
		expect(savedRequests).toHaveLength(3);
		expect(live).toEqual(expectedFirstRun);

		chatContainer.clear();
		prototype.renderSessionItems.call(mode, harness.session.messages);
		chatContainer.setActivityPresentation("list");
		expect(clocks(chatContainer)).toEqual(live);

		// A second run starts at its own request dispatch, never at the previous run's end.
		vi.setSystemTime(at(9, 43, 0));
		chatContainer.clear();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("private", {}, { id: "three" })], { timestamp: at(9, 43, 0) }),
			fauxAssistantMessage("again", { timestamp: at(9, 43, 5) }),
		]);
		await harness.session.prompt("second");
		await Promise.all(work);
		chatContainer.setActivityPresentation("list");
		const secondLive = clocks(chatContainer);
		expect(secondLive).toEqual(["09:43:00 AM", "09:43:05 AM"]);

		chatContainer.clear();
		prototype.renderSessionItems.call(mode, harness.session.messages);
		chatContainer.setActivityPresentation("list");
		// The full history rebuilds to the same clocks the live session showed, run by run.
		expect(clocks(chatContainer)).toEqual([...expectedFirstRun, ...secondLive]);
	} finally {
		harness.cleanup();
	}
});
