import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import {
	hasAnswerContent,
	preStreamPhaseLabel,
	type ResponseMetrics,
	ResponseMetricsTracker,
	responseMetricsView,
	validResponseMetrics,
} from "../src/core/response-metrics.ts";
import { formatActivityElapsed } from "../src/modes/interactive/components/activity-row.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

const EPOCH = Date.UTC(2026, 9, 16, 10, 0, 0);
/** A request's facts at one instant. `over` states only what the case is about. */
function facts(over: Partial<ResponseMetrics> = {}): ResponseMetrics {
	return { version: 1, startedAt: EPOCH, elapsedMs: 0, basis: "unknown", phase: "waiting", ...over };
}

test("the request phases read in order, and the row's time is the shared elapsed column", () => {
	// Requesting: no response yet, so the row names only the phase; the shared column carries the wait.
	expect(preStreamPhaseLabel(facts({ elapsedMs: 1100 }))).toBe("awaiting first token");
	expect(formatActivityElapsed(1100)).toBe("1.1s");
	// The response opened, so the two phases are told apart; the shared column carries the total.
	expect(preStreamPhaseLabel(facts({ elapsedMs: 12000, connectMs: 1200, responseAt: EPOCH + 1200 }))).toBe(
		"connecting · awaiting first token",
	);
	expect(formatActivityElapsed(12000)).toBe("12.0s");
	// Reasoning with no answer yet reports the only progress it has, and never a token count.
	expect(preStreamPhaseLabel(facts({ elapsedMs: 3000, connectMs: 1200, reasoningDeltas: 412 }))).toBe(
		"thinking · 412",
	);
	// A minute-long wait names the same phase; the shared column keeps its own shape.
	expect(preStreamPhaseLabel(facts({ elapsedMs: 65000 }))).toBe("awaiting first token");
	expect(formatActivityElapsed(65000)).toBe("1m5s");
	expect(
		preStreamPhaseLabel(facts({ elapsedMs: 13000, connectMs: 1200, responseAt: EPOCH + 1200, phase: "streaming" })),
	).toBe("connecting · awaiting first token");
});

test("the phase label clears the moment an answer arrives or the request ends", () => {
	const answered = facts({ elapsedMs: 4000, connectMs: 1200, answerAt: EPOCH + 4000 });
	expect(hasAnswerContent(fauxAssistantMessage([{ type: "text", text: "answer" }]))).toBe(true);
	expect(hasAnswerContent(fauxAssistantMessage([{ type: "toolCall", id: "c", name: "read", arguments: {} }]))).toBe(
		true,
	);
	expect(hasAnswerContent(fauxAssistantMessage([{ type: "thinking", thinking: "reasoning" }]))).toBe(false);
	expect(hasAnswerContent(fauxAssistantMessage([{ type: "thinking", thinking: "", redacted: true }]))).toBe(false);
	for (const end of [
		{ answerAt: EPOCH + 4000 },
		{ endedAt: EPOCH + 4000, phase: "error" as const },
		{ endedAt: EPOCH + 4000, phase: "aborted" as const },
		{ endedAt: EPOCH + 4000, phase: "finished" as const },
	]) {
		expect(preStreamPhaseLabel(facts({ elapsedMs: 4000, connectMs: 1200, ...end }))).toBeUndefined();
	}
	expect(validResponseMetrics(answered)).toBe(true);
});

test("the tracker records each phase boundary and counts reasoning deltas only", () => {
	let now = 0;
	const tracker = new ResponseMetricsTracker(
		() => now,
		() => EPOCH + now,
	);
	tracker.begin(EPOCH);
	now = 1100;
	expect(preStreamPhaseLabel(tracker.snapshot()!)).toBe("awaiting first token");
	now = 1200;
	tracker.markResponse();
	expect(tracker.snapshot()!.connectMs).toBe(1200);
	expect(tracker.snapshot()!.responseAt).toBe(EPOCH + 1200);
	expect(preStreamPhaseLabel(tracker.snapshot()!)).toBe("connecting · awaiting first token");
	// A second report cannot move the connection boundary.
	now = 2000;
	tracker.markResponse();
	expect(tracker.snapshot()!.connectMs).toBe(1200);
	// Reasoning delta: it counts, and it does not answer.
	tracker.observe(fauxAssistantMessage([{ type: "thinking", thinking: "hmm" }]), true);
	tracker.observeReasoningDelta();
	tracker.observeReasoningDelta();
	now = 13000;
	expect(preStreamPhaseLabel(tracker.snapshot()!)).toBe("thinking · 2");
	const answered = fauxAssistantMessage([{ type: "text", text: "answer" }]);
	tracker.observe(answered, true);
	expect(tracker.snapshot()!.answerAt).toBe(EPOCH + 13000);
	expect(preStreamPhaseLabel(tracker.snapshot()!)).toBeUndefined();
	// A finished request freezes with no phase left to report.
	tracker.observe({ ...answered, stopReason: "stop" }, false, true);
	const frozen = tracker.snapshot()!;
	expect(frozen.phase).toBe("finished");
	expect(preStreamPhaseLabel(frozen)).toBeUndefined();
	expect(validResponseMetrics(frozen)).toBe(true);
	// Encrypted reasoning reports no deltas at all.
	const encrypted = tracker.snapshot()!;
	expect(encrypted.reasoningDeltas).toBe(2);
});

test("the phase row shows the phase in its body and the wait in the shared elapsed column", () => {
	let factsNow: ResponseMetrics = {
		version: 1,
		startedAt: EPOCH,
		elapsedMs: 1200,
		connectMs: 1200,
		responseAt: EPOCH + 1200,
		basis: "unknown",
		phase: "waiting",
	};
	const row = new ResponseWaitingComponent(EPOCH, "waiting for response", () => responseMetricsView({ ...factsNow }));
	const line = () => stripAnsi(row.render(120)[0]);
	expect(line()).toContain("connecting · awaiting first token");
	expect(line()).toContain("1.2s");
	expect(line()).not.toContain("0.0s");
	// Same second: a repaint (the spinner paints far more often than once a second) shows the same text.
	factsNow = { ...factsNow, elapsedMs: 1900 };
	expect(line()).toContain("connecting · awaiting first token");
	// Next second: a new reading, so the shared column moves with it; no split span is embedded.
	factsNow = { ...factsNow, elapsedMs: 13000 };
	expect(line()).toContain("connecting · awaiting first token");
	expect(line()).toContain("13.0s");
	expect(line()).not.toContain("11.8s");
	// Reasoning with no answer: the count stands in the body, and the elapsed cell follows the total.
	factsNow = { ...factsNow, elapsedMs: 14000, reasoningDeltas: 3 };
	expect(line()).toContain("thinking · 3");
	expect(line()).toContain("14.0s");
	// Answer content: the phase is over, and the request's own rate takes the row back.
	factsNow = { ...factsNow, answerAt: EPOCH + 13000, outputTokens: 40, basis: "sdk-reported", phase: "streaming" };
	expect(line()).toContain("2.9 tok/s");
	expect(line()).not.toContain("thinking");
});

/** A live request whose facts the test advances by hand, as the real tracker does. */
function liveMode(now: { ms: number }) {
	const tracker = new ResponseMetricsTracker(
		() => now.ms,
		() => EPOCH + now.ms,
	);
	tracker.begin(EPOCH);
	const chatContainer = new RoutineToolTranscriptContainer();
	let renders = 0;
	const mode = {
		isInitialized: true,
		programStatus: { handleEvent() {} },
		footer: { invalidate() {} },
		chatContainer,
		pendingTools: new Map(),
		ui: {
			requestRender() {
				renders++;
			},
		},
		settingsManager: {
			getShowTerminalProgress: () => false,
			getShowImages: () => false,
			getImageWidthCells: () => undefined,
		},
		session: {
			getResponseMetrics: () => {
				const snapshot = tracker.snapshot();
				return snapshot ? responseMetricsView(snapshot) : undefined;
			},
			extensionRunner: undefined,
		},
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
	const phaseRows = () => chatContainer.children.filter((child) => child instanceof ResponseWaitingComponent).length;
	return { mode, handle, text, phaseRows, tracker, now, renders: () => renders };
}

afterEach(() => vi.useRealTimers());

test("a live request paints one phase row in the transcript, hands over at its first answer, and stops", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const now = { ms: 0 };
	const live = liveMode(now);
	const message = { ...fauxAssistantMessage([]), requestStartedAt: EPOCH, timestamp: EPOCH };

	await live.handle.call(live.mode, { type: "request_start", timestamp: EPOCH });
	expect(live.phaseRows()).toBe(1);
	now.ms = 1100;
	await vi.advanceTimersByTimeAsync(1000);
	expect(live.text()).toContain("awaiting first token");
	expect(live.text()).toContain("1.1s");

	// The response opened: the same row now names both phases, without a second line or a jump.
	now.ms = 1200;
	live.tracker.markResponse();
	await live.handle.call(live.mode, { type: "message_start", message: { ...message, stopReason: "pending" } });
	now.ms = 13000;
	await vi.advanceTimersByTimeAsync(1000);
	expect(live.phaseRows()).toBe(1);
	expect(live.text()).toContain("connecting · awaiting first token");
	expect(live.text()).toContain("13.0s");
	expect(live.text()).not.toContain("11.8s");

	// Reasoning alone keeps the phase row, counting it.
	const thinking = fauxAssistantMessage([{ type: "thinking", thinking: "reasoning" }]);
	live.tracker.observe(thinking, true);
	live.tracker.observeReasoningDelta();
	now.ms = 14000;
	await live.handle.call(live.mode, {
		type: "message_update",
		message: thinking,
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial: thinking },
	} as AgentSessionEvent);
	expect(live.text()).toContain("thinking · 1");

	// The first answer token: the phase row is gone, the streamed answer is in its place.
	const answered = fauxAssistantMessage([{ type: "text", text: "the answer" }]);
	now.ms = 15000;
	await live.handle.call(live.mode, {
		type: "message_update",
		message: answered,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "the answer", partial: answered },
	} as AgentSessionEvent);
	expect(live.phaseRows()).toBe(0);
	expect(live.text()).not.toContain("awaiting first token");
	const settled = live.renders();
	await vi.advanceTimersByTimeAsync(5000);
	expect(live.renders()).toBe(settled);
});

test("a request that fails before any token leaves no phase row and no running timer", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const now = { ms: 0 };
	const live = liveMode(now);
	await live.handle.call(live.mode, { type: "request_start", timestamp: EPOCH });
	expect(live.phaseRows()).toBe(1);
	now.ms = 1200;
	await vi.advanceTimersByTimeAsync(1000);
	expect(live.text()).toContain("awaiting first token");
	const aborted = { ...fauxAssistantMessage([]), stopReason: "aborted" as const, requestStartedAt: EPOCH };
	live.tracker.observe(aborted, false, true);
	await live.handle.call(live.mode, { type: "message_end", message: aborted } as AgentSessionEvent);
	expect(live.phaseRows()).toBe(0);
	expect(live.text()).not.toContain("awaiting first token");
	const settled = live.renders();
	await vi.advanceTimersByTimeAsync(5000);
	expect(live.renders()).toBe(settled);
	await live.handle.call(live.mode, { type: "agent_end", messages: [], willRetry: false } as AgentSessionEvent);
	expect(live.phaseRows()).toBe(0);
});
