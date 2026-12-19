import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findMostRecentSession, SessionManager } from "../src/core/session-manager.ts";

const TEST_CWD = "/test-cwd-sidecar";
const SESSION_ID = "2f7d1c1a-0b6e-4b62-9c6f-5a1d2e3f4a5b";
const FILE_STEM = `2026-10-20T12-00-00-000Z_${SESSION_ID}`;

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

/** First line the recap extension writes to `<session>.recap-usage.jsonl`. */
function recapAuxiliaryLine(): string {
	return JSON.stringify({ version: 2, kind: "recap_auxiliary", attempts: 3, sessionId: SESSION_ID });
}

function writeSessionFile(dir: string, id: string): string {
	const path = join(dir, `${id}.jsonl`);
	writeFileSync(path, `${[headerLine(id), messageLine("user", "real question", 1000)].join("\n")}\n`, "utf8");
	return path;
}

/**
 * One session and the receipt sidecar the recap extension writes beside it.
 * The sidecar is written after the session ends, so its mtime is newer.
 */
function writeSessionWithSidecar(): { dir: string; sessionPath: string; sidecarPath: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-sidecar-"));
	const sessionPath = join(dir, `${FILE_STEM}.jsonl`);
	writeFileSync(
		sessionPath,
		`${[headerLine(SESSION_ID), messageLine("user", "real question", 1000)].join("\n")}\n`,
		"utf8",
	);
	const sidecarPath = `${sessionPath}.recap-usage.jsonl`;
	writeFileSync(sidecarPath, `${recapAuxiliaryLine()}\n`, "utf8");
	const newer = new Date(Date.now() + 60_000);
	utimesSync(sidecarPath, newer, newer);
	return { dir, sessionPath, sidecarPath };
}

describe("session discovery ignores recap receipt sidecars", () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;

	afterEach(() => {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	});

	it("lists the session alone, not the sidecar that ends in .jsonl beside it", async () => {
		const { dir, sessionPath } = writeSessionWithSidecar();

		const sessions = await SessionManager.list(TEST_CWD, dir);

		expect(sessions.map((session) => session.path)).toEqual([sessionPath]);
		expect(sessions[0]!.id).toBe(SESSION_ID);
		expect(sessions[0]!.unreadable).toBeUndefined();
	});

	it("does not hand --continue a newer sidecar as the most recent session", () => {
		const { dir, sessionPath } = writeSessionWithSidecar();

		expect(findMostRecentSession(dir)).toBe(sessionPath);
		expect(findMostRecentSession(dir, TEST_CWD)).toBe(sessionPath);
	});

	it("finds a session by exact id without matching its sidecar", () => {
		const { dir, sessionPath } = writeSessionWithSidecar();

		expect(SessionManager.findById(TEST_CWD, SESSION_ID, dir)).toBe(sessionPath);
	});

	it("keeps sidecars out of the per-directory listing behind listAll", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-sidecar-"));
		const projectDir = join(agentDir, "sessions", `--${TEST_CWD.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
		mkdirSync(projectDir, { recursive: true });
		const sessionPath = writeSessionFile(projectDir, SESSION_ID);
		const sidecarPath = `${sessionPath}.recap-usage.jsonl`;
		writeFileSync(sidecarPath, `${recapAuxiliaryLine()}\n`, "utf8");
		process.env.PI_CODING_AGENT_DIR = agentDir;

		const sessions = await SessionManager.listAll();

		expect(sessions.map((session) => session.path)).toEqual([sessionPath]);
	});

	it("still surfaces a corrupt session file whose first line is not a header", async () => {
		const { dir, sessionPath } = writeSessionWithSidecar();
		// Same content as a sidecar, but named as a session: the exclusion is
		// by sidecar name, so a broken session file stays visible.
		writeFileSync(join(dir, "corrupt.jsonl"), `${recapAuxiliaryLine()}\n`, "utf8");

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const corrupt = sessions.find((session) => session.id === "corrupt");

		expect(sessions).toHaveLength(2);
		expect(sessions.find((session) => session.id === SESSION_ID)!.path).toBe(sessionPath);
		expect(corrupt).toBeDefined();
		expect(corrupt!.unreadable).toMatch(/session header/);
		expect(corrupt!.firstMessage).toBe("(unreadable session file)");
	});
});
