import type { Usage } from "@earendil-works/pi-ai";
import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { AgentBusyError } from "../src/core/agent-session.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("InteractiveMode compaction events", () => {
	test("uses the compaction cost notice setting for compaction and branch summary costs", () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const addCompactionCostNotice = Reflect.get(InteractiveMode.prototype, "addCompactionCostNotice") as (
			this: { chatContainer: Container; settingsManager: { getNotices(): { compactionCosts: boolean } } },
			notice: {
				type: "compaction_cost";
				kind: "compaction" | "branch_summary";
				usage: Usage;
			},
		) => void;

		initTheme("dark");
		const enabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ compactionCosts: true }) },
		};
		addCompactionCostNotice.call(enabled, { type: "compaction_cost", kind: "compaction", usage });
		addCompactionCostNotice.call(enabled, {
			type: "compaction_cost",
			kind: "branch_summary",
			usage,
		});
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Compaction: 100 tokens billed (~$0.13)");
		expect(output).toContain("Branch summary: 100 tokens billed (~$0.13)");

		const disabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ compactionCosts: false }) },
		};
		addCompactionCostNotice.call(disabled, { type: "compaction_cost", kind: "compaction", usage });
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("renders each compaction cost after its summary", () => {
		const currentUsage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.04, total: 0.1 },
		};
		const previousUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
		};
		const entries: SessionEntry[] = [
			{
				type: "compaction",
				id: "current",
				parentId: "previous",
				timestamp: "2025-01-02T00:00:00Z",
				summary: "current summary",
				firstKeptEntryId: "kept",
				tokensBefore: 200,
				usage: currentUsage,
			},
			{
				type: "compaction",
				id: "previous",
				parentId: null,
				timestamp: "2025-01-01T00:00:00Z",
				summary: "previous summary",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
				usage: previousUsage,
			},
		];
		const fakeThis = { renderSessionItems: vi.fn() };
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof fakeThis,
			entries: SessionEntry[],
		) => void;

		renderSessionEntries.call(fakeThis, entries);

		expect(fakeThis.renderSessionItems).toHaveBeenCalledWith(
			[
				expect.objectContaining({ role: "compactionSummary", summary: "current summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: currentUsage },
				expect.objectContaining({ role: "compactionSummary", summary: "previous summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: previousUsage },
			],
			expect.any(Map),
			{},
		);
		const [items, messageMeta] = fakeThis.renderSessionItems.mock.calls[0] as [
			unknown[],
			Map<unknown, { id: string; timestamp: string }>,
		];
		expect(messageMeta.get(items[0])).toEqual({ id: "current", timestamp: "2025-01-02T00:00:00Z" });
		expect(messageMeta.get(items[2])).toEqual({ id: "previous", timestamp: "2025-01-01T00:00:00Z" });
	});

	test("renders complete chronological branch history after compaction without duplicate summary costs", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const latestCompaction: SessionEntry = {
			type: "compaction",
			id: "latest",
			parentId: "previous",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 123,
			usage,
		};
		const previousCompaction: SessionEntry = {
			type: "compaction",
			id: "previous",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			summary: "previous summary",
			firstKeptEntryId: "kept",
			tokensBefore: 100,
			usage,
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: { clear: vi.fn() },
			sessionManager: {
				buildContextEntries: vi.fn().mockReturnValue([latestCompaction, previousCompaction]),
				getBranch: vi.fn().mockReturnValue([previousCompaction, latestCompaction]),
			},
			renderSessionEntries: vi.fn(),
			addMessageToChat: vi.fn(),
			addCompactionCostNotice: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: { tokensBefore: number; summary: string; usage?: Usage } | undefined;
				aborted: boolean;
				willRetry: boolean;
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
				usage,
			},
			aborted: false,
			willRetry: false,
		});

		expect(fakeThis.chatContainer.clear).toHaveBeenCalledTimes(1);
		expect(fakeThis.renderSessionEntries).toHaveBeenCalledWith([previousCompaction, latestCompaction]);
		// Entry rendering owns each persisted summary and its cost in chronological order.
		expect(fakeThis.addMessageToChat).not.toHaveBeenCalled();
		expect(fakeThis.addCompactionCostNotice).not.toHaveBeenCalled();
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
	});

	test("puts a notice above the kept messages only when some are drawn", () => {
		const kept: SessionEntry = {
			type: "message",
			id: "kept",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: "kept", timestamp: 0 },
		};
		const renderKeptEntriesBelowNotice = Reflect.get(InteractiveMode.prototype, "renderKeptEntriesBelowNotice") as (
			this: { chatContainer: Container; outputPad: number; renderSessionEntries(entries: SessionEntry[]): void },
			entries: SessionEntry[],
			tokensBefore: number,
		) => void;
		const createFakeThis = () => {
			const chatContainer = new Container();
			return {
				chatContainer,
				outputPad: 1,
				renderSessionEntries: (entries: SessionEntry[]) => {
					for (const entry of entries) chatContainer.addChild(new Text(`entry ${entry.id}`, 0, 0));
				},
			};
		};

		initTheme("dark");
		const withKept = createFakeThis();
		renderKeptEntriesBelowNotice.call(withKept, [kept], 987_637);
		const output = stripAnsi(withKept.chatContainer.render(200).join("\n"));
		expect(output).toContain("[earlier messages compacted]");
		expect(output).toContain(
			`Messages before this point (${(987_637).toLocaleString()} tokens) were compacted into the summary below. /tree shows the full history.`,
		);
		expect(output.indexOf("[earlier messages compacted]")).toBeLessThan(output.indexOf("entry kept"));

		// Nothing kept: the summary drawn next is the top of the chat, so the notice would repeat it.
		const nothingKept = createFakeThis();
		renderKeptEntriesBelowNotice.call(nothingKept, [], 987_637);
		expect(nothingKept.chatContainer.children).toHaveLength(0);
	});

	test("renders complete chronological branch history when a compaction entry is appended at a turn boundary", async () => {
		const kept: SessionEntry = {
			type: "message",
			id: "kept",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: "kept", timestamp: 0 },
		};
		const compaction: SessionEntry = {
			type: "compaction",
			id: "compaction",
			parentId: "kept",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 456,
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			entriesRenderedByBoundaryCompaction: new Set<string>(),
			chatContainer: { clear: vi.fn() },
			sessionManager: {
				buildContextEntries: vi.fn().mockReturnValue([compaction, kept]),
				getBranch: vi.fn().mockReturnValue([kept, compaction]),
			},
			renderSessionEntries: vi.fn(),
			addMessageToChat: vi.fn(),
			addCompactionCostNotice: vi.fn(),
			ui: { requestRender: vi.fn() },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "entry_appended"; entry: SessionEntry },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "entry_appended", entry: compaction });

		expect(fakeThis.chatContainer.clear).toHaveBeenCalledTimes(1);
		expect(fakeThis.renderSessionEntries).toHaveBeenCalledWith([kept, compaction]);
		expect(fakeThis.addMessageToChat).not.toHaveBeenCalled();
		expect(fakeThis.addCompactionCostNotice).not.toHaveBeenCalled();
	});

	test("updates the working state when the same agent run resumes after compaction", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			activeStatusIndicator: undefined,
			workingVisible: true,
			showWorkingStatusIndicator: vi.fn(),
			clearStatusIndicator: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "turn_start" },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.ui.terminal.setProgress).toHaveBeenCalledWith(true);
		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(1);

		fakeThis.workingVisible = false;
		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(2);
	});

	// Regression test for #9340.
	test("routes interactive response aborts through AgentSession", () => {
		const abort = vi.fn(async () => {});
		const ui = {
			clearAllQueues: () => ({ steering: [], followUp: [] }),
			updatePendingMessagesDisplay: vi.fn(),
			session: { abort },
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof ui,
			options?: { abort?: boolean },
		) => number;

		restoreQueuedMessagesToEditor.call(ui, { abort: true });

		expect(abort).toHaveBeenCalledOnce();
	});

	test("preserves steering behavior when flushing into an active agent run", async () => {
		const fakeThis = {
			compactionQueuedMessages: [{ text: "change direction", mode: "steer" as const }],
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith("change direction", { streamingBehavior: "steer" });
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("flushes queued paste ranges into the prompt, steer and follow-up calls", async () => {
		const pasteRanges = [{ start: 0, end: 5 }];
		const fakeThis = {
			compactionQueuedMessages: [
				{ text: "first", mode: "steer" as const, pasteRanges },
				{ text: "second", mode: "followUp" as const, pasteRanges },
				{ text: "third", mode: "steer" as const, pasteRanges },
			],
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith("first", { streamingBehavior: "steer", pasteRanges });
		expect(fakeThis.session.followUp).toHaveBeenCalledWith("second", undefined, { pasteRanges });
		expect(fakeThis.session.steer).toHaveBeenCalledWith("third", undefined, { pasteRanges });
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("passes queued paste ranges when a retry is pending", async () => {
		const pasteRanges = [{ start: 0, end: 5 }];
		const fakeThis = {
			compactionQueuedMessages: [{ text: "retry me", mode: "steer" as const, pasteRanges }],
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: true });

		expect(fakeThis.session.steer).toHaveBeenCalledWith("retry me", undefined, { pasteRanges });
	});

	test("retries a drain the running turn refused when that turn ends", async () => {
		const prompt = vi.fn().mockRejectedValueOnce(new AgentBusyError()).mockResolvedValue(undefined);
		const fakeThis = {
			ui: { requestRender: vi.fn() },
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			compactionQueuedMessages: [{ text: "held", mode: "steer" as const }],
			compactionQueueRetryArmed: false,
			session: {
				isStreaming: true,
				isCompacting: false,
				clearQueue: vi.fn(),
				prompt,
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
		};
		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });
		await new Promise((resolve) => setTimeout(resolve, 0));

		// The refusal holds the message instead of dropping it, and says what happens next.
		expect(fakeThis.compactionQueuedMessages).toEqual([{ text: "held", mode: "steer" }]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
		expect(fakeThis.showStatus).toHaveBeenCalledWith(expect.stringContaining("it will be sent when this turn ends"));
		expect(fakeThis.compactionQueueRetryArmed).toBe(true);
		expect(prompt).toHaveBeenCalledTimes(1);

		// The turn boundary is the retry trigger: no poll, and no coincident later event.
		const retried = vi.fn().mockResolvedValue(undefined);
		Object.assign(fakeThis, {
			flushCompactionQueue: retried,
			checkShutdownRequested: vi.fn().mockResolvedValue(undefined),
			flushPendingBashComponents: vi.fn(),
		});
		fakeThis.session.isStreaming = false;
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "agent_settled"; aborted: boolean },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "agent_settled", aborted: false });

		expect(retried).toHaveBeenCalledWith({ willRetry: false });
	});

	test("retries at once when the blocking turn ended before the refusal was handled", async () => {
		const prompt = vi.fn().mockRejectedValueOnce(new AgentBusyError()).mockResolvedValue(undefined);
		const fakeThis = {
			compactionQueuedMessages: [{ text: "held", mode: "steer" as const }],
			compactionQueueRetryArmed: false,
			session: {
				isStreaming: false,
				isCompacting: false,
				clearQueue: vi.fn(),
				prompt,
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
		};
		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;
		// The retry re-enters the drain through `this`, as the live mode does.
		Object.assign(fakeThis, {
			flushCompactionQueue: (options?: { willRetry?: boolean }) => flushCompactionQueue.call(fakeThis, options),
		});

		await flushCompactionQueue.call(fakeThis, { willRetry: false });
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(prompt).toHaveBeenCalledTimes(2);
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("counts messages held for after compaction in the send-now hint", () => {
		const fakeThis = {
			pendingMessagesContainer: new Container(),
			pendingBashComponents: [],
			compactionQueuedMessages: [
				{ text: "first", mode: "steer" as const },
				{ text: "second", mode: "followUp" as const },
			],
			session: { getSteeringMessages: () => [], getFollowUpMessages: () => [] },
			getAppKeyDisplay: (action: string) => (action === "app.message.sendNow" ? "Ctrl+Enter" : "Alt+Up"),
		};
		const renderPendingDisplay = bindPendingDisplay(fakeThis);

		renderPendingDisplay();
		const output = stripAnsi(fakeThis.pendingMessagesContainer.render(120).join("\n"));

		expect(output).toContain("Ctrl+Enter to send all 2 queued now");
		expect(output).toContain("Alt+Up to edit all queued messages");
	});

	test("sends every queued message the send-now hint counts", async () => {
		const sent: string[] = [];
		const fakeThis = {
			immediatePromptInFlight: false,
			compactionQueuedMessages: [{ text: "held for compaction", mode: "steer" as const }],
			pendingMessagesContainer: new Container(),
			pendingBashComponents: [],
			editor: {
				getExpandedText: () => "",
				getText: () => "",
				setText: vi.fn(),
				addToHistory: vi.fn(),
			},
			session: {
				getSteeringMessages: () => [],
				getFollowUpMessages: () => ["queued follow-up"],
				hasQueuedUserMessage: () => true,
				sendAllQueuedNow: vi.fn(() => {
					sent.push("queued follow-up");
					// The real send reports delivery separately from the turn it starts.
					return Object.assign(Promise.resolve(), { delivery: Promise.resolve("delivered" as const) });
				}),
				isCompacting: false,
				prompt: vi.fn(async (text: string) => {
					sent.push(text);
				}),
				steer: vi.fn(async (text: string) => {
					sent.push(text);
				}),
				followUp: vi.fn(async (text: string) => {
					sent.push(text);
				}),
				clearQueue: vi.fn(),
			},
			getAppKeyDisplay: (action: string) => (action === "app.message.sendNow" ? "Ctrl+Enter" : "Alt+Up"),
			isExtensionCommand: () => false,
			showError: vi.fn(),
			showStatus: vi.fn(),
		};
		const renderPendingDisplay = bindPendingDisplay(fakeThis);
		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;
		Object.assign(fakeThis, {
			updatePendingMessagesDisplay: renderPendingDisplay,
			flushCompactionQueue: (options?: { willRetry?: boolean }) => flushCompactionQueue.call(fakeThis, options),
		});
		const handleSendNow = Reflect.get(InteractiveMode.prototype, "handleSendNow") as (
			this: typeof fakeThis,
		) => Promise<void>;

		renderPendingDisplay();
		const hint = stripAnsi(fakeThis.pendingMessagesContainer.render(120).join("\n"));
		const counted = Number(/send all (\d+) queued now/.exec(hint)?.[1]);

		await handleSendNow.call(fakeThis);
		await new Promise((resolve) => setTimeout(resolve, 0));

		// The hint's count is what the binding delivers: the session batch plus the held message.
		expect(counted).toBe(2);
		expect(sent).toEqual(["queued follow-up", "held for compaction"]);
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});
});

/**
 * The pending display reads both queues through prototype methods, so a fake object borrows them and
 * the rendered hint is the one the live mode shows.
 */
function bindPendingDisplay<T extends { compactionQueuedMessages: unknown[]; session: unknown }>(
	fakeThis: T,
): () => void {
	const getAllQueuedMessages = Reflect.get(InteractiveMode.prototype, "getAllQueuedMessages") as (this: T) => {
		steering: string[];
		followUp: string[];
	};
	const updatePendingMessagesDisplay = Reflect.get(InteractiveMode.prototype, "updatePendingMessagesDisplay") as (
		this: T,
	) => void;
	Object.assign(fakeThis, { getAllQueuedMessages: () => getAllQueuedMessages.call(fakeThis) });
	return () => updatePendingMessagesDisplay.call(fakeThis);
}
