import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import type { EventLoopLagSummary } from "../src/core/event-loop-lag.ts";
import { formatCompactProviderError, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const RAW_OR_429 =
	'429: {"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"{\\"error\\":\\"overloaded\\"}","provider_name":"Morph","provider_error_code":"service_overloaded","limit_source":"upstream_provider_shared_pool","retry_after_seconds":2}}}';

function createInteractiveHarness() {
	const chatContainer = new Container();
	const defaultEditor = { onEscape: vi.fn() };
	const fakeThis: any = {
		isInitialized: true,
		chatContainer,
		defaultEditor,
		outputPad: 1,
		isAutoRetrying: false,
		pendingEventLoopLagWarning: undefined,
		streamingComponent: undefined,
		streamingMessage: undefined,
		turnHadToolCalls: false,
		pendingTools: new Map(),
		footer: { invalidate: vi.fn() },
		ui: { requestRender: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		session: {
			isStreaming: false,
			isRetrying: false,
			retryAttempt: 0,
			abortRetry: vi.fn(),
			getResponseMetrics: () => undefined,
		},
		showWarning: vi.fn(),
		showError: vi.fn(),
		showStatusIndicator: vi.fn(),
		clearStatusIndicator: vi.fn(),
		maybeSuggestBugReport: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		compactionQueuedMessages: [],
		compactionQueueRetryArmed: false,
	};
	for (const name of [
		"handleEvent",
		"handleEventLoopLagWarning",
	]) {
		fakeThis[name] = (InteractiveMode as any).prototype[name].bind(fakeThis);
	}
	return fakeThis;
}

describe("formatCompactProviderError", () => {
	test("formats structured OpenRouter 429 metadata into a concise one-line summary", () => {
		const formatted = formatCompactProviderError(RAW_OR_429);
		expect(formatted).toBe(
			"429 Provider returned error (Morph, service_overloaded, upstream_provider_shared_pool, retry after 2s)",
		);
		expect(formatted).not.toContain("{");
		expect(formatted).not.toContain("\n");
	});

	test("formats generic JSON provider errors and leaves plain text untouched", () => {
		expect(formatCompactProviderError('{"error":{"message":"Overloaded","code":529}}')).toBe("529 Overloaded");
		expect(formatCompactProviderError("Connection error.: fetch failed")).toBe("Connection error.: fetch failed");
		expect(formatCompactProviderError("429: {not json")).toBe("429: {not json");
	});
});

describe("InteractiveMode retry error and lag coalescing", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	test("defers and coalesces event loop lag warnings while auto-retry is active", async () => {
		const fakeThis = createInteractiveHarness();
		const lag1: EventLoopLagSummary = { avgMs: 80, worstMs: 120, samples: 10, over50Ms: 2, over100Ms: 1 };
		const lag2: EventLoopLagSummary = { avgMs: 95, worstMs: 180, samples: 12, over50Ms: 3, over100Ms: 2 };

		await fakeThis.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1000,
			errorMessage: RAW_OR_429,
		});

		fakeThis.handleEventLoopLagWarning(lag1);
		fakeThis.handleEventLoopLagWarning(lag2);
		expect(fakeThis.showWarning).not.toHaveBeenCalled();

		await fakeThis.handleEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: RAW_OR_429,
		});

		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
		expect(fakeThis.showWarning.mock.calls[0][0]).toContain("180");

		// Subsequent agent_settled must not emit a duplicate lag warning.
		await fakeThis.handleEvent({ type: "agent_settled", aborted: false });
		expect(fakeThis.showWarning).toHaveBeenCalledTimes(1);
	});

	test("formats auto_retry_end error concisely and suppresses intermediate retry error blocks", async () => {
		const fakeThis = createInteractiveHarness();

		await fakeThis.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1000,
			errorMessage: RAW_OR_429,
		});

		const streamingComponent = {
			updateContent: vi.fn(),
			setResponseMetricsProvider: vi.fn(),
			setTurnHadToolCalls: vi.fn(),
			render: () => [],
			invalidate: () => {},
		};
		fakeThis.chatContainer.addChild(streamingComponent);
		fakeThis.streamingComponent = streamingComponent;

		await fakeThis.handleEvent({
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: RAW_OR_429,
			},
		});

		expect(fakeThis.chatContainer.children).not.toContain(streamingComponent);
		expect(streamingComponent.updateContent).not.toHaveBeenCalled();
		expect(fakeThis.maybeSuggestBugReport).not.toHaveBeenCalled();

		await fakeThis.handleEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: RAW_OR_429,
		});

		expect(fakeThis.showError).toHaveBeenCalledTimes(1);
		const shown = fakeThis.showError.mock.calls[0][0];
		expect(shown).toContain("Retry failed after 3 attempts:");
		expect(shown).toContain("Morph");
		expect(shown).toContain("service_overloaded");
		expect(shown).not.toContain('"raw"');
	});
});
