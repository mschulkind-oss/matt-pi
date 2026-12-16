import { describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";

describe("SessionManager.buildSessionProjection memoization", () => {
	it("returns equivalent projections without corrupting cache on caller mutation and invalidates on append", () => {
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });

		const p1 = sm.buildSessionProjection();
		expect(p1.messages).toHaveLength(1);

		// Caller mutating returned array must not corrupt the cached projection.
		p1.messages.push({ role: "user", content: "mutated", timestamp: Date.now() });
		const p2 = sm.buildSessionProjection();
		expect(p2.messages).toHaveLength(1);

		// Appending a new message bumps revision and invalidates the cache.
		sm.appendMessage({ role: "user", content: "world", timestamp: Date.now() });
		const p3 = sm.buildSessionProjection();
		expect(p3.messages).toHaveLength(2);
	});
});
