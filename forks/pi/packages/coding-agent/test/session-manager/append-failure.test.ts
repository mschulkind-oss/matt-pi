import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "fs";
import { afterEach, expect, test, vi } from "vitest";
import { serializeConversation } from "../../src/core/compaction/utils.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { permissionError } from "../fixtures/permission-error.ts";

vi.mock("fs", { spy: true });

const temporary: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function manager() {
	const dir = mkdtempSync(join(tmpdir(), "pi-append-failure-"));
	temporary.push(dir);
	return SessionManager.create(dir, dir);
}
function snapshot(m: SessionManager) {
	return JSON.stringify({
		entries: m.getEntries(),
		indexed: m.getEntries().map((e) => m.getEntry(e.id)),
		children: m.getEntries().map((e) => m.getChildren(e.id)),
		leaf: m.getLeafId(),
		branch: m.getBranch(),
		tree: m.getTree(),
		name: m.getSessionName(),
		context: m.buildSessionContext(),
		projection: m.buildSessionProjection(),
		model: convertToLlm(m.buildSessionContext().messages),
		serialized: serializeConversation(convertToLlm(m.buildSessionContext().messages)),
	});
}
function assertOffline() {
	expect(process.env.PI_OFFLINE).toBe("1");
	for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])
		expect(process.env[name]).toBeUndefined();
}
const mutations = [
	"custom",
	"message",
	"label",
	"name",
	"context",
	"compaction",
	"usage",
	"summary-root",
	"summary-earlier",
] as const;
test.each(mutations)("syscall EACCES leaves all committed authorities unchanged (%s)", (kind) => {
	assertOffline();
	const m = manager();
	const first = m.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "ORIGINAL" },
			{ type: "image", data: "OPAQUE IMAGE", mimeType: "image/png" },
		],
		timestamp: 1,
	});
	m.appendCustomEntry("original-opaque", { signature: "OPAQUE SIGNATURE" });
	m.appendLabelChange(first, "ORIGINAL LABEL");
	m.appendSessionInfo("ORIGINAL NAME");
	const file = m.getSessionFile()!;
	const bytes = readFileSync(file),
		before = snapshot(m),
		parent = m.getLeafId();
	const complete = vi.fn();
	m.bufferCoreTelemetry({ bounded: 1 }, complete);
	let primary: unknown;
	const denied = permissionError(file, "open");
	const open = vi
		.spyOn(fs, "openSync")
		.mockImplementationOnce((path, flags) => {
			expect(path).toBe(file);
			expect(flags).toBe(fs.constants.O_WRONLY | fs.constants.O_APPEND);
			throw denied;
		})
		.mockClear();
	try {
		try {
			if (kind === "custom") m.appendCustomEntry("attempted-journal", { answer: "ALREADY DELIVERED" });
			else if (kind === "message") m.appendCustomMessageEntry("attempted", "TEXT", true, { opaque: "PRIVATE" });
			else if (kind === "label") m.appendLabelChange(first, "FAILED LABEL");
			else if (kind === "name") m.appendSessionInfo("FAILED NAME");
			else if (kind === "context") m.appendContextEdit(first, null);
			else if (kind === "compaction") m.appendCompaction("FAILED SUMMARY", first, 900);
			else if (kind === "usage")
				m.appendUsage("cache_warm", "faux", "faux", {
					input: 1,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				});
			else m.branchWithSummary(kind === "summary-root" ? null : first, "FAILED BRANCH SUMMARY");
		} catch (error) {
			primary = error;
		}
		expect(primary).toBe(denied);
		expect(primary).toMatchObject({ code: "EACCES" });
		expect(open).toHaveBeenCalledTimes(1);
		expect(readFileSync(file)).toEqual(bytes);
		expect(snapshot(m)).toBe(before);
		expect(complete.mock.calls).toEqual([[kind.startsWith("summary") ? "dropped" : "error"]]);
	} finally {
		open.mockRestore();
	}
	const result = m.appendMessage({
		role: "toolResult",
		toolCallId: "actual-call",
		toolName: "supervisor",
		content: [{ type: "text", text: "AUTHORITATIVE ANSWER", textSignature: "RESULT SIGNATURE" }],
		isError: false,
		timestamp: 2,
	});
	expect(m.getEntry(result)?.parentId).toBe(parent);
	expect(snapshot(SessionManager.open(file))).toBe(snapshot(m));
	expect(snapshot(SessionManager.open(file))).toBe(snapshot(SessionManager.open(file)));
	expect(readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
});

test("first-flush open EACCES retains accepted setup and allows explicit later first conversation", () => {
	assertOffline();
	const m = manager();
	m.appendModelChange("faux", "offline");
	m.appendThinkingLevelChange("high");
	const setup = m.getLeafId(),
		before = snapshot(m);
	const complete = vi.fn();
	m.bufferCoreTelemetry({ bounded: true }, complete);
	const file = m.getSessionFile()!;
	const denied = permissionError(file, "open");
	const open = vi
		.spyOn(fs, "openSync")
		.mockImplementationOnce((path, flags) => {
			expect(path).toBe(file);
			expect(flags).toBe("wx");
			throw denied;
		})
		.mockClear();
	try {
		expect(() => m.appendMessage({ role: "user", content: "FAILED FIRST", timestamp: 1 })).toThrow(denied);
		expect(open).toHaveBeenCalledTimes(1);
		expect(snapshot(m)).toBe(before);
		expect(existsSync(m.getSessionFile()!)).toBe(false);
		expect(complete.mock.calls).toEqual([["error"]]);
	} finally {
		open.mockRestore();
	}
	const id = m.appendMessage({ role: "user", content: "EXPLICIT NEW FIRST", timestamp: 2 });
	expect(m.getEntry(id)?.parentId).toBe(setup);
	expect(snapshot(SessionManager.open(m.getSessionFile()!))).toBe(snapshot(m));
});

test("setup entries are captured once before the first flush, and cycles are rejected immediately", () => {
	const m = manager();
	const cyclic: { self?: unknown } = {};
	cyclic.self = cyclic;
	expect(() => m.appendCustomEntry("invalid-setup", cyclic)).toThrow(/circular/i);
	expect(m.getEntries()).toHaveLength(0);
	expect(existsSync(m.getSessionFile()!)).toBe(false);
	const toJSON = vi.fn(() => ({ accepted: true }));
	const setup = m.appendCustomEntry("accepted-setup", { toJSON });
	expect(m.getEntry(setup)).toMatchObject({ data: { accepted: true } });
	expect(toJSON).toHaveBeenCalledTimes(1);
	m.appendMessage({ role: "user", content: "FIRST FLUSH", timestamp: 1 });
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(SessionManager.open(m.getSessionFile()!).getEntries()).toEqual(m.getEntries());
});

test("cyclic candidates never enter the graph in either persistent or memory mode", () => {
	const m = manager();
	m.appendMessage({ role: "user", content: "ORIGINAL", timestamp: 1 });
	const before = snapshot(m),
		bytes = readFileSync(m.getSessionFile()!);
	const cyclic: { self?: unknown } = {};
	cyclic.self = cyclic;
	expect(() => m.appendCustomEntry("cyclic", cyclic)).toThrow(/circular/i);
	expect(snapshot(m)).toBe(before);
	expect(readFileSync(m.getSessionFile()!)).toEqual(bytes);
	const memory = SessionManager.inMemory();
	expect(() => memory.appendCustomEntry("cyclic", cyclic)).toThrow(/circular/i);
	expect(memory.getEntries()).toHaveLength(0);
});

test("deleted flushed file is not recreated as headerless history", () => {
	const m = manager();
	m.appendMessage({ role: "user", content: "ORIGINAL", timestamp: 1 });
	const before = snapshot(m);
	unlinkSync(m.getSessionFile()!);
	expect(() => m.appendCustomEntry("attempted", {})).toThrow(/ENOENT/);
	expect(snapshot(m)).toBe(before);
	expect(existsSync(m.getSessionFile()!)).toBe(false);
});

test("exclusive first-flush EEXIST preserves foreign bytes and graph", () => {
	const m = manager();
	m.appendThinkingLevelChange("high");
	const before = snapshot(m);
	writeFileSync(m.getSessionFile()!, "FOREIGN ORIGINAL");
	expect(() => m.appendMessage({ role: "user", content: "FAILED", timestamp: 1 })).toThrow(/EEXIST/);
	expect(snapshot(m)).toBe(before);
	expect(readFileSync(m.getSessionFile()!, "utf8")).toBe("FOREIGN ORIGINAL");
});

test("public _persist signature and original dispatched override exception seam remain intact", () => {
	const m = manager();
	m.appendMessage({ role: "user", content: "ORIGINAL", timestamp: 1 });
	const before = snapshot(m),
		error = new Error("exact public override");
	const persist = vi.spyOn(m, "_persist").mockImplementationOnce(() => {
		throw error;
	});
	expect(() => m.appendLabelChange(m.getLeafId()!, "FAILED")).toThrow(error);
	expect(snapshot(m)).toBe(before);
	expect(persist).toHaveBeenCalledTimes(1);
	expect(persist.mock.calls[0]).toHaveLength(2);
});
