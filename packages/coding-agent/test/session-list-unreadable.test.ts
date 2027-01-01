import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SESSION_LIST_PREFIX_SCAN_BYTES, type SessionInfo, SessionManager } from "../src/core/session-manager.ts";
import { SessionSelectorComponent } from "../src/modes/interactive/components/session-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const TEST_CWD = "/test-cwd-unreadable";
const OTHER_CWD = "/other-cwd-unreadable";

function headerLine(id: string, cwd: string): string {
	return JSON.stringify({
		type: "session",
		id,
		version: 3,
		timestamp: new Date(0).toISOString(),
		cwd,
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

async function flushLoads(): Promise<void> {
	for (let i = 0; i < 20; i++) {
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
	}
}

function makeInfo(id: string, path: string, unreadable?: string): SessionInfo {
	return {
		path,
		id,
		cwd: TEST_CWD,
		name: id,
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		firstMessage: "hello",
		allMessagesText: "hello",
		...(unreadable === undefined ? {} : { unreadable }),
	};
}

/** Five sessions: two healthy, one corrupt header, one empty, one multi-MB body. */
function writeMixedDir(): { dir: string; totalHugeMessages: number } {
	const dir = mkdtempSync(join(tmpdir(), "pi-list-unreadable-"));
	writeFileSync(
		join(dir, "ok-a.jsonl"),
		`${[headerLine("ok-a", TEST_CWD), messageLine("user", "healthy question", 1000)].join("\n")}\n`,
		"utf8",
	);
	writeFileSync(
		join(dir, "ok-b.jsonl"),
		`${[headerLine("ok-b", OTHER_CWD), messageLine("user", "other folder question", 1000)].join("\n")}\n`,
		"utf8",
	);
	writeFileSync(
		join(dir, "corrupt.jsonl"),
		`${["this is not json", messageLine("user", "orphaned body text", 1000)].join("\n")}\n`,
		"utf8",
	);
	writeFileSync(join(dir, "empty.jsonl"), "", "utf8");

	const hugeLines: string[] = [headerLine("huge", TEST_CWD)];
	hugeLines.push(messageLine("user", "EARLY_MARKER first question", 1000));
	const filler = `filler text ${"y".repeat(1200)}`;
	const totalFiller = 1500;
	for (let i = 0; i < totalFiller; i++) {
		const text = i === 750 ? `DEEP_MARKER ${filler}` : `${filler} ${i}`;
		hugeLines.push(messageLine("assistant", text, 1001 + i));
	}
	writeFileSync(join(dir, "huge.jsonl"), `${hugeLines.join("\n")}\n`, "utf8");
	return { dir, totalHugeMessages: totalFiller + 1 };
}

describe("session list surfaces unreadable files", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("names every session file, flagging corrupt headers instead of omitting them", async () => {
		const { dir } = writeMixedDir();

		const sessions = await SessionManager.listAll(dir);
		const byId = new Map(sessions.map((s) => [s.id, s]));

		// All five files are reachable by name; none vanishes silently.
		expect([...byId.keys()].sort()).toEqual(["corrupt", "empty", "huge", "ok-a", "ok-b"]);

		const corrupt = byId.get("corrupt")!;
		expect(corrupt.unreadable).toMatch(/session header/);
		expect(corrupt.name).toBe("corrupt");
		expect(corrupt.path.endsWith("corrupt.jsonl")).toBe(true);

		const empty = byId.get("empty")!;
		expect(empty.unreadable).toMatch(/empty session file/);
		expect(empty.name).toBe("empty");

		// Healthy sessions carry no unreadable flag.
		expect(byId.get("ok-a")!.unreadable).toBeUndefined();
		expect(byId.get("huge")!.unreadable).toBeUndefined();

		// The unreadable count the header renders is derivable from the list.
		expect(sessions.filter((s) => s.unreadable !== undefined)).toHaveLength(2);
	});

	it("keeps unreadable rows in cwd-scoped listing while healthy outsiders stay out", async () => {
		const { dir } = writeMixedDir();

		const sessions = await SessionManager.list(TEST_CWD, dir);
		const byId = new Map(sessions.map((s) => [s.id, s]));

		// Unreadable files have no known cwd, so the scope filter keeps them
		// rather than silently dropping what it cannot place.
		expect(byId.get("corrupt")).toBeDefined();
		expect(byId.get("empty")).toBeDefined();
		expect(byId.get("ok-a")).toBeDefined();
		expect(byId.get("huge")).toBeDefined();
		// A healthy session from another folder stays out of this scope.
		expect(byId.get("ok-b")).toBeUndefined();
	});

	it("enumerates a huge body from bounded reads, independent of transcript size", async () => {
		const { dir, totalHugeMessages } = writeMixedDir();

		const sessions = await SessionManager.listAll(dir);
		const huge = sessions.find((s) => s.id === "huge");
		expect(huge).toBeDefined();
		expect(huge!.unreadable).toBeUndefined();
		// Prefix-served fields stay correct while the deep body never loads.
		expect(huge!.firstMessage).toContain("EARLY_MARKER");
		expect(huge!.allMessagesText).toContain("EARLY_MARKER");
		expect(huge!.allMessagesText).not.toContain("DEEP_MARKER");
		expect(huge!.allMessagesText.length).toBeLessThanOrEqual(SESSION_LIST_PREFIX_SCAN_BYTES);
		// The unscanned middle degrades the count to a floor, not a full parse.
		expect(huge!.messageCount).toBeGreaterThanOrEqual(1);
		expect(huge!.messageCount).toBeLessThan(totalHugeMessages);
	});
});

describe("session selector unreadable notice", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("shows the unreadable row by name with its error and counts it", async () => {
		const current = [
			makeInfo("ok-a", "/tmp/ok-a.jsonl"),
			makeInfo("bad1", "/tmp/bad1.jsonl", "no session header found"),
		];
		const all = [...current, makeInfo("bad2", "/tmp/bad2.jsonl", "empty session file")];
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
		expect(output).toContain("bad1");
		expect(output).toContain("unreadable");
		expect(output).toContain("no session header found");
		expect(output).toContain("1 unreadable");
	});

	it("stays silent when every listed session parses", async () => {
		const sessions = [makeInfo("ok-a", "/tmp/ok-a.jsonl")];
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
		expect(output).not.toContain("unreadable");
	});
});
