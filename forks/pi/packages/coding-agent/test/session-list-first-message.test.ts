import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	SESSION_FIRST_MESSAGE_UNAVAILABLE,
	SESSION_LIST_FIRST_MESSAGE_SCAN_BYTES,
	SESSION_LIST_PREFIX_SCAN_BYTES,
	SessionManager,
} from "../src/core/session-manager.ts";

const TEST_CWD = "/test-cwd-first-message";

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

function writeSession(lines: string[]): { dir: string; path: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-first-message-"));
	const path = join(dir, "s.jsonl");
	writeFileSync(path, lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8");
	return { dir, path };
}

describe("first user message survives an inconclusive prefix scan", () => {
	it("finds the first user message behind one over-long first message line", async () => {
		// The preamble message alone outgrows the prefix scan window, so the
		// prefix holds the header plus one incomplete line it must drop.
		const preamble = `PREAMBLE ${"x".repeat(200 * 1024)}`;
		const { dir } = writeSession([
			headerLine("s"),
			messageLine("assistant", preamble, 1000),
			messageLine("user", "REAL_QUESTION what broke the picker", 2000),
			messageLine("assistant", "an answer", 3000),
		]);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "s")!;

		expect(session.firstMessage).toContain("REAL_QUESTION");
		expect(session.firstMessage).not.toBe("(no messages)");
		// The count is no longer 0 for a session with messages.
		expect(session.messageCount).toBeGreaterThanOrEqual(2);
		// The search snippet stays prefix-bounded; only the label scans further.
		expect(session.allMessagesText).not.toContain("REAL_QUESTION");
		expect(session.allMessagesText.length).toBeLessThanOrEqual(SESSION_LIST_PREFIX_SCAN_BYTES);
	});

	it("finds a first user message that is itself larger than the prefix", async () => {
		// The session opens with one user message longer than the prefix window, so
		// the prefix keeps the header and drops the line mid-way: the dropped line
		// continues past the scan cap into the tail window, and both scans have to
		// read it from its own start rather than from the cap.
		const question = `OVERSIZED_QUESTION ${`q`.repeat(100 * 1024)}`;
		const { dir } = writeSession([
			headerLine("oversized"),
			messageLine("user", question, 1000),
			messageLine("assistant", "an answer", 2000),
		]);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "oversized")!;

		expect(session.firstMessage).toContain("OVERSIZED_QUESTION");
		// The line is read once, from where the prefix stopped: neither scan
		// counts it twice.
		expect(session.messageCount).toBe(2);
	});

	it("finds a first user message whose line crosses into the tail window", async () => {
		// The line spans the tail window's start, which drops it as a partial line:
		// the gap scan has to own the whole line instead of stopping at the window
		// edge and leaving it unread by both scans.
		const question = `CROSSING_QUESTION ${`c`.repeat(100 * 1024)}`;
		const lines = [headerLine("crossing"), messageLine("user", question, 1000)];
		for (let i = 0; i < 40; i++) lines.push(messageLine("assistant", `${`a`.repeat(1000)} ${i}`, 2000 + i));
		const { dir } = writeSession(lines);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "crossing")!;

		expect(session.firstMessage).toContain("CROSSING_QUESTION");
		// The gap owns the crossing line and the tail still counts the 40 replies.
		expect(session.messageCount).toBe(41);
	});

	it("reports an unavailable preview instead of claiming a long session is empty", async () => {
		// The only user message sits in the unread middle, past the bounded
		// extension scan and outside the tail window: the label must not assert
		// emptiness, and the count stays a floor above zero.
		const preamble: string[] = [headerLine("long")];
		const totalMessages = 2100;
		const filler = "y".repeat(1000);
		for (let i = 0; i < totalMessages; i++) {
			if (i === 1200) preamble.push(messageLine("user", "LATE_QUESTION past the scan cap", 100000));
			preamble.push(messageLine("assistant", `${filler} ${i}`, 1000 + i));
		}
		const { dir } = writeSession(preamble);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "long")!;

		expect(session.firstMessage).toBe(SESSION_FIRST_MESSAGE_UNAVAILABLE);
		expect(session.firstMessage).not.toBe("(no messages)");
		expect(session.messageCount).toBeGreaterThan(0);
		expect(session.messageCount).toBeLessThan(totalMessages);
		expect(SESSION_LIST_FIRST_MESSAGE_SCAN_BYTES).toBe(1024 * 1024);
	});

	it("still says (no messages) for a session that truly has none", async () => {
		const { dir } = writeSession([headerLine("empty-body")]);

		const sessions = await SessionManager.list(TEST_CWD, dir);

		expect(sessions.find((entry) => entry.id === "empty-body")!.firstMessage).toBe("(no messages)");
	});

	it("says the preview is unavailable when the only user message has no text", async () => {
		// A user message carrying only an image has nothing to name the row with.
		// The message is real, so the label must not claim the session holds none.
		const { dir } = writeSession([
			headerLine("image-only"),
			JSON.stringify({
				type: "message",
				id: "m-image",
				parentId: null,
				timestamp: new Date(1000).toISOString(),
				message: {
					role: "user",
					content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
					timestamp: 1000,
				},
			}),
		]);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "image-only")!;

		expect(session.messageCount).toBe(1);
		expect(session.firstMessage).toBe(SESSION_FIRST_MESSAGE_UNAVAILABLE);
	});

	it("says the preview is unavailable when only assistant replies name the row", async () => {
		// No user message anywhere, but the session is not empty: the label follows
		// the count, not just the missing preview text.
		const { dir } = writeSession([
			headerLine("assistant-only"),
			messageLine("assistant", "a reply with no question", 1000),
		]);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions.find((entry) => entry.id === "assistant-only")!;

		expect(session.messageCount).toBe(1);
		expect(session.firstMessage).toBe(SESSION_FIRST_MESSAGE_UNAVAILABLE);
	});

	it("still reports an empty session file as unreadable", async () => {
		const { dir } = writeSession([]);

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const session = sessions[0]!;

		expect(session.unreadable).toMatch(/empty session file/);
		expect(session.firstMessage).toBe("(unreadable session file)");
		expect(session.firstMessage).not.toBe("(no messages)");
	});
});
