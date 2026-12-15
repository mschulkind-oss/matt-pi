import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";

function writeLargeSession(dir: string, filename: string, title: string, padBytes: number): string {
	const filePath = join(dir, filename);
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: filename.replace(/\.jsonl$/, ""),
		timestamp: "2026-12-09T10:00:00.000Z",
		cwd: "/workspace",
	});
	const user = JSON.stringify({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2026-12-09T10:00:01.000Z",
		message: { role: "user", content: [{ type: "text", text: "Fix /resume lag" }] },
	});
	const rename = JSON.stringify({
		type: "session_info",
		id: "n1",
		parentId: "m1",
		timestamp: "2026-12-09T10:00:02.000Z",
		name: title,
	});
	const fillerLine = JSON.stringify({
		type: "message",
		id: "f",
		parentId: "n1",
		timestamp: "2026-12-09T10:00:03.000Z",
		message: { role: "assistant", content: [{ type: "text", text: "x".repeat(4000) }] },
	});
	const repeats = Math.max(1, Math.ceil(padBytes / (fillerLine.length + 1)));
	const lines = [header, user, ...Array(20).fill(fillerLine), rename, ...Array(repeats).fill(fillerLine)];
	writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
	return filePath;
}

describe("async /resume session listing and deferred all-scope loading", () => {
	it("yields to the event loop while scanning large sessions, recovers gap renames, and caches by (mtimeMs, size)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-resume-async-"));
		try {
			writeLargeSession(dir, "2026-12-09T10-00-00-000Z_s1.jsonl", "Async Resume Title", 4 * 1024 * 1024);

			let ticks = 0;
			let active = true;
			const pump = () => {
				if (!active) return;
				ticks++;
				setImmediate(pump);
			};
			setImmediate(pump);

			const first = await SessionManager.list("/workspace", dir);
			active = false;
			expect(first).toHaveLength(1);
			expect(first[0].name).toBe("Async Resume Title");
			expect(ticks).toBeGreaterThan(0);

			const t0 = performance.now();
			const second = await SessionManager.list("/workspace", dir);
			const cachedMs = performance.now() - t0;
			expect(second).toHaveLength(1);
			expect(second[0].name).toBe("Async Resume Title");
			expect(cachedMs).toBeLessThan(100);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not invoke allSessionsLoader on /resume open until scope is toggled", async () => {
		let currentCalls = 0;
		let allCalls = 0;
		const selector = new SessionSelectorComponent(
			async () => {
				currentCalls++;
				return [];
			},
			async () => {
				allCalls++;
				return [];
			},
			() => {},
			() => {},
			() => {},
			() => {},
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(currentCalls).toBe(1);
		expect(allCalls).toBe(0);

		// Press Tab to toggle to "all" scope
		selector.handleInput("\t");
		await new Promise((r) => setTimeout(r, 20));
		expect(allCalls).toBe(1);
	});
});
