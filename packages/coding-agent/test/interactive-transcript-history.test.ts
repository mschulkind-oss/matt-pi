import type { AssistantMessage } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

function history() {
	const manager = SessionManager.inMemory();
	const answer = (text: string, timestamp: number): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	});
	manager.appendMessage({ role: "user", content: "first response please", timestamp: 1 });
	manager.appendMessage(answer("original first answer", 1));
	manager.appendMessage({ role: "user", content: "second response please", timestamp: 2 });
	manager.appendMessage(answer("original second answer", 2));
	const kept = manager.appendMessage({ role: "user", content: "recent work", timestamp: 3 });
	manager.appendCompaction("older context summarized", kept, 200000);
	return manager;
}

for (const method of ["renderInitialMessages", "rebuildChatFromMessages"] as const) {
	test(`${method} retains branch history outside compacted model context`, () => {
		const sessionManager = history();
		const fake = {
			sessionManager,
			chatContainer: { clear: vi.fn() },
			renderSessionEntries: vi.fn(),
			renderProjectTrustWarningIfNeeded: vi.fn(),
			showStatus: vi.fn(),
		};
		const render = Reflect.get(InteractiveMode.prototype, method) as (this: typeof fake) => void;
		render.call(fake);
		expect(fake.renderSessionEntries.mock.calls[0][0]).toEqual(sessionManager.getBranch());
		expect(sessionManager.buildContextEntries()).not.toEqual(sessionManager.getBranch());
		expect(JSON.stringify(sessionManager.buildSessionContext().messages)).not.toContain("original first answer");
		expect(JSON.stringify(fake.renderSessionEntries.mock.calls[0][0])).toContain("original first answer");
	});
}

test("persisted compaction redraw retains older responses and preserves boundary-entry deduplication", async () => {
	const sessionManager = history();
	const compaction = sessionManager.getBranch().at(-1)!;
	const after = sessionManager.appendCustomEntry("late entry", { observed: true });
	const fake = {
		programStatus: { handleEvent: vi.fn() },
		isInitialized: true,
		sessionManager,
		entriesRenderedByBoundaryCompaction: new Set<string>(),
		chatContainer: { clear: vi.fn() },
		renderSessionEntries: vi.fn(),
		addMessageToChat: vi.fn(),
		addCompactionCostNotice: vi.fn(),
		addCustomEntryToChat: vi.fn(),
		footer: { invalidate: vi.fn() },
		ui: { requestRender: vi.fn() },
	};
	const handle = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: typeof fake,
		event: unknown,
	) => Promise<void>;
	await handle.call(fake, { type: "entry_appended", entry: compaction });
	const rendered = fake.renderSessionEntries.mock.calls.flatMap(([entries]) => entries);
	expect(rendered.filter((entry) => entry.type === "message")).toEqual(
		sessionManager.getBranch().filter((entry) => entry.type === "message"),
	);
	await handle.call(fake, { type: "entry_appended", entry: sessionManager.getEntry(after) });
	expect(fake.addCustomEntryToChat).not.toHaveBeenCalled();
});
