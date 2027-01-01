import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import {
	SESSION_LIST_PREFIX_SCAN_BYTES,
	SESSION_LIST_TAIL_SCAN_BYTES,
	type SessionInfo,
	SessionManager,
} from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const TEST_CWD = "/test-cwd-bounded-scan";

function headerLine(id: string): string {
	return JSON.stringify({
		type: "session",
		id,
		version: 3,
		timestamp: new Date(0).toISOString(),
		cwd: TEST_CWD,
	});
}

function messageLine(role: "user" | "assistant", text: string, timestamp: number): string {
	return JSON.stringify({
		type: "message",
		id: `m-${timestamp}-${Math.random().toString(36).slice(2)}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role, content: text, timestamp },
	});
}

function renameLine(name: string): string {
	return JSON.stringify({
		type: "session_info",
		id: `n-${Math.random().toString(36).slice(2)}`,
		parentId: null,
		timestamp: new Date().toISOString(),
		name,
	});
}

async function flushLoads(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
	}
}

function makeInfo(id: string, path: string): SessionInfo {
	return {
		path,
		id,
		cwd: TEST_CWD,
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		firstMessage: "hello",
		allMessagesText: "hello",
	};
}

describe("session list bounded scan", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("exposes bounded scan caps", () => {
		expect(SESSION_LIST_PREFIX_SCAN_BYTES).toBe(64 * 1024);
		expect(SESSION_LIST_TAIL_SCAN_BYTES).toBe(64 * 1024);
	});

	it("lists small sessions exactly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-list-small-"));
		const filePath = join(dir, "small.jsonl");
		writeFileSync(
			filePath,
			`${[
				headerLine("small-session"),
				messageLine("user", "first question", 1000),
				messageLine("assistant", "an answer", 2000),
				renameLine("Small Name"),
			].join("\n")}\n`,
			"utf8",
		);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((s) => s.path === filePath);
		expect(session).toBeDefined();
		expect(session!.name).toBe("Small Name");
		expect(session!.firstMessage).toBe("first question");
		expect(session!.messageCount).toBe(2);
		expect(session!.allMessagesText).toBe("first question an answer");
		expect(session!.modified.getTime()).toBe(2000);
	});

	it("enumerates a multi-MB transcript from bounded reads", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-list-large-"));
		const filePath = join(dir, "large.jsonl");
		const lines: string[] = [headerLine("large-session")];
		lines.push(messageLine("user", "FIRST_MARKER early question", 1000));

		const filler = `filler text ${"x".repeat(1200)}`;
		const totalFiller = 4000;
		let totalMessages = 1;
		for (let i = 0; i < totalFiller; i++) {
			const text = i === 2000 ? `DEEP_MARKER ${filler}` : `${filler} ${i}`;
			lines.push(messageLine("assistant", text, 1001 + i));
			totalMessages++;
		}
		// Rename and fresh activity land at the end of the file, past the prefix cap.
		lines.push(renameLine("Tail Rename"));
		const tailTime = Date.now();
		lines.push(messageLine("user", "TAIL_MARKER final question", tailTime));
		totalMessages++;
		writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

		const fileSize = statSync(filePath).size;
		expect(fileSize).toBeGreaterThan(SESSION_LIST_PREFIX_SCAN_BYTES + SESSION_LIST_TAIL_SCAN_BYTES);

		const start = performance.now();
		const sessions = await SessionManager.list(TEST_CWD, dir);
		const elapsedMs = performance.now() - start;

		// Size-independent: a ~5MB transcript must enumerate promptly, not in
		// proportion to its full parse cost.
		expect(elapsedMs).toBeLessThan(3000);

		const session = sessions.find((s) => s.path === filePath);
		expect(session).toBeDefined();
		// Prefix-served UI fields stay correct.
		expect(session!.firstMessage).toContain("FIRST_MARKER");
		// Tail-served fields recover the end of the file.
		expect(session!.name).toBe("Tail Rename");
		expect(session!.modified.getTime()).toBe(tailTime);
		// The search snippet is prefix-bounded: the deep marker never loads.
		expect(session!.allMessagesText).toContain("FIRST_MARKER");
		expect(session!.allMessagesText).not.toContain("DEEP_MARKER");
		expect(session!.allMessagesText.length).toBeLessThanOrEqual(SESSION_LIST_PREFIX_SCAN_BYTES);
		// The middle gap degrades the count to a floor instead of a full parse.
		expect(session!.messageCount).toBeGreaterThanOrEqual(1);
		expect(session!.messageCount).toBeLessThan(totalMessages);
	});

	it("recovers a rename that lands in the middle gap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-list-midname-"));
		const filePath = join(dir, "midname.jsonl");
		const lines: string[] = [headerLine("midname-session")];
		lines.push(messageLine("user", "a first question", 1000));
		const filler = `filler text ${"x".repeat(1200)}`;
		for (let i = 0; i < 200; i++) lines.push(messageLine("assistant", `${filler} ${i}`, 1001 + i));
		// The rename lands past the prefix cap, with megabytes of transcript after
		// it, so neither the prefix nor the tail scan can see it. This is where a
		// real session's name lives: the namer fires after the first exchanges,
		// when the file is already past the prefix cap.
		lines.push(renameLine("Middle Name"));
		for (let i = 0; i < 2000; i++) lines.push(messageLine("assistant", `${filler} b${i}`, 2000 + i));
		writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
		expect(statSync(filePath).size).toBeGreaterThan(SESSION_LIST_PREFIX_SCAN_BYTES + SESSION_LIST_TAIL_SCAN_BYTES);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((s) => s.path === filePath);
		expect(session).toBeDefined();
		expect(session!.name).toBe("Middle Name");
	});
});

describe("session selector other-scope notice", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("names how many more sessions exist under All while showing current", async () => {
		const current = [makeInfo("a", "/tmp/a.jsonl")];
		const all = [makeInfo("a", "/tmp/a.jsonl"), makeInfo("b", "/tmp/b.jsonl"), makeInfo("c", "/tmp/c.jsonl")];
		const selector = new SessionSelectorComponent(
			async () => current,
			async () => all,
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings: new KeybindingsManager() },
		);
		await flushLoads();

		const output = selector.render(120).join("\n");
		expect(output).toContain("Current Folder");
		expect(output).toContain("+2 in All");
	});

	it("stays silent when every session is already in scope", async () => {
		const sessions = [makeInfo("a", "/tmp/a.jsonl")];
		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => sessions,
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings: new KeybindingsManager() },
		);
		await flushLoads();

		const output = selector.render(120).join("\n");
		expect(output).not.toContain("in All");
	});
});
