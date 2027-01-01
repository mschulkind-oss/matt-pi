import type { TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
afterEach(() => vi.useRealTimers());

const renderers = createAllToolRenderers();
const ui = { requestRender() {} } as unknown as TUI;
const at = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();
/** Any elapsed duration in the shape the shared clock helper prints: `250ms`, `5.0s`, `1m30s`. */
const DURATION = /\d+(?:\.\d+)?m?s\b/;
const transcript = (container: RoutineToolTranscriptContainer) => stripAnsi(container.render(100).join("\n"));

function runningBash() {
	const row = new ToolExecutionComponent(
		"bash",
		"bash",
		{ command: "sleep 30" },
		{},
		renderers.bash,
		ui,
		"/workspace",
	);
	row.setArgsComplete();
	row.setAccountedStart(at(9, 42, 0));
	row.markExecutionStarted();
	return row;
}

test("the transcript names the in-flight tool and its elapsed time", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(at(9, 42, 0));
	const row = runningBash();
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);

	vi.setSystemTime(at(9, 42, 5));
	const line = transcript(container);
	expect(line).toContain("shell");
	expect(line).toContain("running");
	expect(line).toMatch(DURATION);
});

test("the elapsed time clears when the tool returns", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(at(9, 42, 0));
	const row = runningBash();
	const container = new RoutineToolTranscriptContainer();
	container.addChild(row);

	vi.setSystemTime(at(9, 42, 5));
	expect(transcript(container)).toMatch(DURATION);

	vi.setSystemTime(at(9, 42, 10));
	row.setRecordedEnd(at(9, 42, 10));
	row.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	const settled = transcript(container);
	expect(settled).toContain("completed");
	expect(settled).not.toMatch(DURATION);
});

test("a running compact tool row carries its own elapsed time beside the state", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(at(9, 42, 0));
	const row = runningBash();

	vi.setSystemTime(at(9, 42, 5));
	const live = stripAnsi(row.render(100).join("\n"));
	expect(live).toContain("running");
	expect(live).toContain("5.0s");

	vi.setSystemTime(at(9, 42, 10));
	row.setRecordedEnd(at(9, 42, 10));
	row.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	expect(stripAnsi(row.render(100).join("\n"))).not.toMatch(DURATION);
});

test("one shared tick serves an in-flight tool row and does not change the request counter", async () => {
	vi.useFakeTimers();
	try {
		const chatContainer = new RoutineToolTranscriptContainer();
		const mode = {
			isInitialized: true,
			programStatus: { handleEvent() {} },
			footer: { invalidate() {} },
			chatContainer,
			pendingTools: new Map<string, ToolExecutionComponent>(),
			requestWaitingComponent: undefined,
			requestWaitingTicker: undefined,
			ui: { requestRender: vi.fn() },
			settingsManager: {
				getShowTerminalProgress: () => false,
				getShowImages: () => false,
				getImageWidthCells: () => undefined,
			},
			session: {},
			sessionManager: { getCwd: () => "/workspace" },
			getRegisteredToolDefinition: () => undefined,
			maybeShowInstallChangeWarning: () => {},
			clearStatusIndicator() {},
			maybeShowThinkingDropNotice() {},
			maybeShowCacheMissNotice() {},
			getMarkdownTransformers: () => [],
			toolOutputExpanded: false,
		};
		const handle = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof mode,
			event: AgentSessionEvent,
		) => Promise<void>;

		// With no live response facts the request counter adds no row and starts no tick.
		await handle.call(mode, { type: "request_start", timestamp: at(9, 42, 0) });
		expect(mode.requestWaitingTicker).toBeUndefined();

		await handle.call(mode, {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "sleep 30" },
		});
		expect(mode.pendingTools.size).toBe(1);
		const ticker = mode.requestWaitingTicker;
		expect(ticker).toBeDefined();
		const renders = mode.ui.requestRender.mock.calls.length;
		vi.advanceTimersByTime(1000);
		expect(mode.ui.requestRender.mock.calls.length).toBeGreaterThan(renders);
		// The running row reuses the same tick; a second tool starts no second timer.
		await handle.call(mode, {
			type: "tool_execution_start",
			toolCallId: "t2",
			toolName: "read",
			args: { path: "/workspace/file.ts" },
		});
		expect(mode.requestWaitingTicker).toBe(ticker);

		await handle.call(mode, {
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "ok" }] },
			isError: false,
			durationMs: 10,
		});
		await handle.call(mode, {
			type: "tool_execution_end",
			toolCallId: "t2",
			toolName: "read",
			result: { content: [{ type: "text", text: "ok" }] },
			isError: false,
			durationMs: 10,
		});
		expect(mode.pendingTools.size).toBe(0);
		vi.advanceTimersByTime(3000);
		expect(mode.requestWaitingTicker).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});
