import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { type CustomEntry, SessionManager, type SessionMessageEntry } from "../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function largeToolResult(id: string, payload: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [
			{ type: "text", text: payload },
			{ type: "image", data: payload, mimeType: "image/png" },
		],
		details: { large: payload },
		isError: false,
		timestamp: Date.now(),
	};
}

describe("SessionManager pre-compaction dehydration", () => {
	it("retains pre-compaction payloads by default for interactive/in-memory sessions", () => {
		const session = SessionManager.inMemory();
		const oldUser = session.appendMessage(userMsg("original prompt"));
		const oldTool = session.appendMessage(largeToolResult("call-0", "kept-payload"));
		const keptUser = session.appendMessage(userMsg("kept-user"));

		session.appendCompaction("compaction summary", keptUser, 10_000);

		const oldUserEntry = session.getEntry(oldUser) as SessionMessageEntry;
		expect(oldUserEntry.message.role).toBe("user");
		if (oldUserEntry.message.role === "user") {
			expect(oldUserEntry.message.content).toBe("original prompt");
		}
		const oldToolEntry = session.getEntry(oldTool) as SessionMessageEntry;
		expect(oldToolEntry.message.role).toBe("toolResult");
		if (oldToolEntry.message.role === "toolResult") {
			expect(oldToolEntry.message.content).toHaveLength(2);
			expect(oldToolEntry.message.details).toEqual({ large: "kept-payload" });
		}
	});

	it("releases pre-compaction tool/message payloads when enabled while preserving custom entries, kept entries, and context settings", () => {
		const session = SessionManager.inMemory();
		session.setDehydrateOnCompaction(true);
		const big = "x".repeat(16_384);

		const oldUser = session.appendMessage(userMsg(`old-${big}`));
		const oldAssistant = session.appendMessage(assistantMsg(`reply-${big}`));
		const oldTool = session.appendMessage(largeToolResult("call-1", big));
		const customId = session.appendCustomEntry("codemode-state", { runCount: 3, notes: "keep-me" });
		const keptUser = session.appendMessage(userMsg("kept-user"));
		const keptAssistant = session.appendMessage(assistantMsg("kept-assistant"));

		session.appendCompaction("compaction summary", keptUser, 50_000);

		const oldToolEntry = session.getEntry(oldTool) as SessionMessageEntry;
		expect(oldToolEntry.type).toBe("message");
		if (oldToolEntry.message.role === "toolResult") {
			expect(oldToolEntry.message.content).toEqual([]);
			expect(oldToolEntry.message.details).toBeUndefined();
		}

		const oldAssistantEntry = session.getEntry(oldAssistant) as SessionMessageEntry;
		if (oldAssistantEntry.message.role === "assistant") {
			expect(oldAssistantEntry.message.content).toEqual([]);
			expect(oldAssistantEntry.message.provider).toBe("anthropic");
			expect(oldAssistantEntry.message.model).toBe("test");
		}

		const oldUserEntry = session.getEntry(oldUser) as SessionMessageEntry;
		if (oldUserEntry.message.role === "user") {
			expect(oldUserEntry.message.content).toBe("");
		}

		const customEntry = session.getEntry(customId) as CustomEntry;
		expect(customEntry.type).toBe("custom");
		expect(customEntry.data).toEqual({ runCount: 3, notes: "keep-me" });

		const keptUserEntry = session.getEntry(keptUser) as SessionMessageEntry;
		if (keptUserEntry.message.role === "user") {
			expect(keptUserEntry.message.content).toBe("kept-user");
		}
		const keptAssistantEntry = session.getEntry(keptAssistant) as SessionMessageEntry;
		expect(keptAssistantEntry.id).toBe(keptAssistant);

		const context = session.buildSessionContext();
		expect(context.model).toEqual({ provider: "anthropic", modelId: "test" });
		expect(context.messages.map((m) => m.role)).toEqual(["compactionSummary", "user", "assistant"]);
	});

	it("preserves shared prefix before a branch point", () => {
		const session = SessionManager.inMemory();
		session.setDehydrateOnCompaction(true);

		const sharedUser = session.appendMessage(userMsg("shared-prefix"));
		session.appendMessage(assistantMsg("sibling-branch"));
		session.branch(sharedUser);
		const branchTool = session.appendMessage(largeToolResult("call-branch", "heavy"));
		const keptUser = session.appendMessage(userMsg("kept-on-branch"));

		session.appendCompaction("summary", keptUser, 20_000);

		const sharedEntry = session.getEntry(sharedUser) as SessionMessageEntry;
		if (sharedEntry.message.role === "user") {
			expect(sharedEntry.message.content).toBe("shared-prefix");
		}
		const branchToolEntry = session.getEntry(branchTool) as SessionMessageEntry;
		if (branchToolEntry.message.role === "toolResult") {
			expect(branchToolEntry.message.content).toEqual([]);
		}
	});

	it("preserves full pre-compaction history on disk, reloads it for createBranchedSession, and resets on newSession", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-session-dehydrate-"));
		try {
			const session = SessionManager.create(dir, dir);
			session.setDehydrateOnCompaction(true);
			const big = "y".repeat(8_192);
			const oldUser = session.appendMessage(userMsg("initial-prompt"));
			const oldTool = session.appendMessage(largeToolResult("call-2", big));
			const keptUser = session.appendMessage(userMsg("kept-turn"));
			session.appendCompaction("summary", keptUser, 20_000);

			// In-memory entry is dehydrated after flush.
			const inMemTool = session.getEntry(oldTool) as SessionMessageEntry;
			if (inMemTool.message.role === "toolResult") {
				expect(inMemTool.message.content).toEqual([]);
			}

			// Branching reloads full entries from the persisted JSONL file.
			const branchedFile = session.createBranchedSession(keptUser);
			expect(branchedFile).toBeTruthy();
			const branched = SessionManager.open(branchedFile!, dir);
			const restoredUser = branched.getEntry(oldUser) as SessionMessageEntry;
			const restoredTool = branched.getEntry(oldTool) as SessionMessageEntry;
			expect(restoredUser.message.role).toBe("user");
			if (restoredUser.message.role === "user") {
				expect(restoredUser.message.content).toBe("initial-prompt");
			}
			expect(restoredTool.message.role).toBe("toolResult");
			if (restoredTool.message.role === "toolResult") {
				expect(restoredTool.message.content).toHaveLength(2);
			}

			// Resetting to a new session clears dehydrated state cleanly.
			session.newSession();
			const freshUser = session.appendMessage(userMsg("fresh-session"));
			const freshEntry = session.getEntry(freshUser) as SessionMessageEntry;
			if (freshEntry.message.role === "user") {
				expect(freshEntry.message.content).toBe("fresh-session");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
