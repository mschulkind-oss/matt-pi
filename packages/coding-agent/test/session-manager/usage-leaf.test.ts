import { describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("SessionManager usage entries and the leaf", () => {
	it("appends usage without moving the leaf when advanceLeaf is false", () => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const leaf = session.getLeafId();

		const entry = session.appendUsage("compaction_failed", "faux", "faux-1", usage, "error", { advanceLeaf: false });

		expect(session.getLeafId()).toBe(leaf);
		expect(entry.parentId).toBe(leaf);
		expect(session.getEntries().some((candidate) => candidate.id === entry.id)).toBe(true);
	});

	it("moves the leaf to the usage entry by default", () => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		const entry = session.appendUsage("cache_warm", "faux", "faux-1", usage);

		expect(session.getLeafId()).toBe(entry.id);
	});
});
