import { Container } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import type { EventLoopLagSummary } from "../src/core/event-loop-lag.ts";
import {
	AssistantMessageComponent,
	formatCompactRetryError,
	RetryActivityComponent,
} from "../src/modes/interactive/components/assistant-message.ts";
import { formatCompactProviderError, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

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

	test("suppresses event loop lag transcript warnings instead of spamming chat", async () => {
		const fakeThis = createInteractiveHarness();
		const lag1: EventLoopLagSummary = { avgMs: 80, worstMs: 120, samples: 10, elapsedMs: 1000 };
		const lag2: EventLoopLagSummary = { avgMs: 95, worstMs: 180, samples: 12, elapsedMs: 2000 };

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

		expect(fakeThis.showWarning).not.toHaveBeenCalled();

		await fakeThis.handleEvent({ type: "agent_settled", aborted: false });
		expect(fakeThis.showWarning).not.toHaveBeenCalled();
	});

	test("condenses retries into one in-place retry activity row and suppresses standalone Error paragraphs", async () => {
		const fakeThis = createInteractiveHarness();
		const transientErr = "HTTP 503 Service Unavailable";

		expect(formatCompactRetryError(transientErr, formatCompactProviderError)).toBe(transientErr);

		// Attempt 1 fails with empty content before auto_retry_start fires.
		const attempt1Comp = new AssistantMessageComponent();
		fakeThis.chatContainer.addChild(attempt1Comp);
		fakeThis.streamingComponent = attempt1Comp;
		await fakeThis.handleEvent({
			type: "message_end",
			message: { role: "assistant", content: [], stopReason: "error", errorMessage: transientErr },
		});
		await fakeThis.handleEvent({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 1000,
			errorMessage: transientErr,
		});

		// Attempt 1's standalone Error component was removed and replaced by ONE live retry row.
		expect(fakeThis.chatContainer.children).not.toContain(attempt1Comp);
		const retryRows1 = fakeThis.chatContainer.children.filter((c: unknown) => c instanceof RetryActivityComponent);
		expect(retryRows1).toHaveLength(1);
		expect(stripAnsi(retryRows1[0].renderActivityRow(120).join("\n"))).toContain(
			"HTTP 503 Service Unavailable · retry 1/3",
		);

		// Attempts 2 and 3 fail and update the exact same retry row in place.
		for (const attempt of [2, 3]) {
			const comp = new AssistantMessageComponent();
			fakeThis.chatContainer.addChild(comp);
			fakeThis.streamingComponent = comp;
			await fakeThis.handleEvent({
				type: "message_end",
				message: { role: "assistant", content: [], stopReason: "error", errorMessage: transientErr },
			});
			expect(fakeThis.chatContainer.children).not.toContain(comp);
			await fakeThis.handleEvent({
				type: "auto_retry_start",
				attempt,
				maxAttempts: 3,
				delayMs: 2000,
				errorMessage: transientErr,
			});
		}
		const retryRows3 = fakeThis.chatContainer.children.filter((c: unknown) => c instanceof RetryActivityComponent);
		expect(retryRows3).toHaveLength(1);
		expect(stripAnsi(retryRows3[0].renderActivityRow(120).join("\n"))).toContain(
			"HTTP 503 Service Unavailable · retry 3/3",
		);

		// Exhaustion transitions in-place to ✗ ... ×3 · failed with raw error on expand, and no duplicate showError.
		await fakeThis.handleEvent({
			type: "auto_retry_end",
			success: false,
			attempt: 3,
			finalError: transientErr,
		});
		expect(fakeThis.showError).not.toHaveBeenCalled();
		const failedHeader = stripAnsi(retryRows3[0].renderActivityRow(120).join("\n"));
		expect(failedHeader).toContain("✗");
		expect(failedHeader).toContain("retry");
		expect(failedHeader).toContain("HTTP 503 Service Unavailable ×3 · failed");
		retryRows3[0].setExpanded(true);
		expect(stripAnsi(retryRows3[0].render(120).join("\n"))).toContain(transientErr);

		// Unlimited retries (maxAttempts: 0) render `#attempt` without `/0`.
		const fakeUnlimited = createInteractiveHarness();
		for (const attempt of [1, 2, 3, 4]) {
			await fakeUnlimited.handleEvent({
				type: "auto_retry_start",
				attempt,
				maxAttempts: 0,
				delayMs: 2000,
				errorMessage: "overloaded_error",
			});
		}
		const unlimitedRows = fakeUnlimited.chatContainer.children.filter(
			(c: unknown) => c instanceof RetryActivityComponent,
		);
		expect(unlimitedRows).toHaveLength(1);
		const unlimitedHeader = stripAnsi(unlimitedRows[0].renderActivityRow(120).join("\n"));
		expect(unlimitedHeader).toContain("overloaded_error · retry #4");
		expect(unlimitedHeader).not.toContain("/0");

		// Recovery scenario: transitions in-place to ✓ ... ×3 · recovered.
		const fakeRecover = createInteractiveHarness();
		for (const attempt of [1, 2, 3]) {
			await fakeRecover.handleEvent({
				type: "auto_retry_start",
				attempt,
				maxAttempts: 3,
				delayMs: 1000,
				errorMessage: RAW_OR_429,
			});
		}
		await fakeRecover.handleEvent({
			type: "auto_retry_end",
			success: true,
			attempt: 3,
		});
		const recoveredRows = fakeRecover.chatContainer.children.filter(
			(c: unknown) => c instanceof RetryActivityComponent,
		);
		expect(recoveredRows).toHaveLength(1);
		const recoveredHeader = stripAnsi(recoveredRows[0].renderActivityRow(180).join("\n"));
		expect(recoveredHeader).toContain("✓");
		expect(recoveredHeader).toContain("retry");
		expect(recoveredHeader).toContain("×3 · recovered");
		expect(recoveredHeader).not.toContain('"raw"');
	});
});
