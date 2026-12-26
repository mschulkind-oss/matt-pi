import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import * as compaction from "../../src/core/compaction/index.ts";
import {
	type FileEntry,
	type ReadonlySessionManager,
	type SessionEntry,
	SessionManager,
} from "../../src/core/session-manager.ts";
import { getUsageCostBreakdown } from "../../src/core/usage-totals.ts";
import { createHarness, type Harness } from "./harness.ts";

const usage = (input: number): Usage => ({
	input,
	output: 3,
	cacheRead: 4,
	cacheWrite: 2,
	totalTokens: input + 9,
	cost: { input: 0.25, output: 0.125, cacheRead: 0, cacheWrite: 0, total: 0.375 },
});

function assistant(
	harness: Harness,
	input: number,
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	const model = harness.session.model!;
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		responseModel: `${model.id}-physical`,
		content: [
			{ type: "text", text: "reply" },
			{ type: "toolCall", id: "call", name: "read", arguments: {} },
		],
		usage: usage(input),
		stopReason,
		timestamp: Date.now() + 10_000,
	};
}

function scanUsage(manager: SessionManager) {
	const entries = manager.getEntries();
	const messages = entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	const assistants = messages.filter((message) => message.role === "assistant");
	const toolResults = messages.filter((message) => message.role === "toolResult");
	const billed = [
		...assistants.map((message) => message.usage),
		...toolResults.flatMap((message) => (message.usage ? [message.usage] : [])),
		...entries.flatMap((entry) => ("usage" in entry && entry.usage ? [entry.usage] : [])),
	];
	const input = billed.reduce((total, usage) => total + usage.input, 0);
	const output = billed.reduce((total, usage) => total + usage.output, 0);
	const cacheRead = billed.reduce((total, usage) => total + usage.cacheRead, 0);
	const cacheWrite = billed.reduce((total, usage) => total + usage.cacheWrite, 0);
	return {
		userMessages: messages.filter((message) => message.role === "user").length,
		assistantMessages: assistants.length,
		toolCalls: assistants.flatMap((message) => message.content.filter((part) => part.type === "toolCall")).length,
		toolResults: toolResults.length,
		totalMessages: messages.length,
		tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
		cost: billed.reduce((total, usage) => total + usage.cost.total, 0),
	};
}

function compactionInternals(harness: Harness) {
	return harness.session as unknown as {
		_lastAssistantMessage: AssistantMessage | undefined;
		_handlePostAgentRun(): Promise<boolean>;
		_checkCompaction(message: AssistantMessage, skipAbortedCheck?: boolean): Promise<boolean>;
		_runAutoCompaction(reason: string, willRetry: boolean): Promise<boolean>;
	};
}

const harnesses: Harness[] = [];
async function makeHarness(options?: Parameters<typeof createHarness>[0]) {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

afterEach(() => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

function saveFixture(path: string, manager: SessionManager, entries = manager.getEntries()): void {
	const rows = [manager.getHeader(), ...entries];
	writeFileSync(path, `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

it("matches full-history accounting after each append, edit, branch, model/window change, and reload", async () => {
	const h = await makeHarness({
		models: [
			{ id: "first", contextWindow: 2000 },
			{ id: "second", contextWindow: 3000 },
		],
		settings: { compaction: { enabled: true, reserveTokens: 10, targetTokens: 40 } },
	});
	const { session, sessionManager: manager } = h;
	const reader: ReadonlySessionManager = manager;
	const internals = compactionInternals(h);
	const compact = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue(false);
	const threshold = vi.spyOn(compaction, "shouldCompact");
	let revision = reader.getRevision();
	async function check(response = assistant(h, 0)) {
		const entries = manager.getEntries();
		const branch = manager.getBranch();
		const projection = manager.buildSessionProjection();
		const estimate = compaction.estimateProjectedContextTokens(projection, branch).tokens;
		const compactIndex = branch.findLastIndex((entry) => entry.type === "compaction");
		expect(manager.getLatestCompaction()).toBe(compactIndex < 0 ? null : branch[compactIndex]);
		expect(manager.getCompactionCount()).toBe(branch.filter((entry) => entry.type === "compaction").length);
		const afterCompaction = new Set(branch.slice(compactIndex + 1).map((entry) => entry.id));
		const unknown =
			compactIndex >= 0 &&
			!projection.entries.some(
				(entry) =>
					afterCompaction.has(entry.sourceEntry.id) &&
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							compaction.calculateContextTokens(message.usage) > 0,
					),
			);
		const window = Math.min(session.model!.contextWindow, session.contextLimit ?? Infinity);
		const tokens = unknown ? null : estimate;
		expect(session.getContextUsage()).toEqual({
			tokens,
			contextWindow: window,
			percent: tokens === null ? null : (tokens / window) * 100,
		});
		expect(session.getSessionStats()).toMatchObject(scanUsage(manager));
		const buckets = reader.getUsageCostBreakdown();
		expect([...buckets].sort((a, b) => b.cost - a.cost)).toEqual(getUsageCostBreakdown(entries));
		expect(reader.getEntryCount()).toBe(entries.length);
		expect(reader.getLeafEntry()).toBe(branch.at(-1));
		expect(reader.getRevision()).toBeGreaterThan(revision);
		revision = reader.getRevision();
		compact.mockClear();
		threshold.mockClear();
		if (response.stopReason === "aborted") {
			await internals._checkCompaction(response);
			expect(threshold).not.toHaveBeenCalled();
		}
		await internals._checkCompaction(response, false);
		expect(threshold.mock.calls.map(([tokens]) => tokens)).toEqual([estimate]);
		expect(compact.mock.calls).toEqual(estimate > 40 ? [["threshold", false]] : []);
	}

	const root = manager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
	await check();
	const first = manager.appendMessage(assistant(h, 60));
	await check();
	const tool = manager.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "raw result" }],
		usage: usage(5),
		timestamp: 2,
	});
	await check();
	manager.appendCustomMessageEntry("test", "extension context", false);
	await check();
	manager.appendUsage("detached", "other", "model", usage(12), undefined, { advanceLeaf: false });
	await check();
	manager.appendContextEdit(tool, { content: "replacement ".repeat(30) });
	await check();
	manager.appendContextEdit(first, null);
	await check();
	const checkpoint = manager.appendCompaction("short summary", root, 100, undefined, false, usage(4));
	await check();
	const aborted = assistant(h, 400, "aborted");
	manager.appendMessage(aborted);
	await check(aborted);
	const errored = { ...assistant(h, 300, "error"), errorMessage: "529 overloaded" };
	manager.appendMessage(errored);
	await check(errored);
	const successful = assistant(h, 45);
	const current = manager.appendMessage(successful);
	await check(successful);
	manager.appendContextEdit(tool, null);
	await check();
	manager.branch(current);
	await check();
	manager.branch(checkpoint);
	await check();
	manager.appendCompaction("second summary", root, 100, undefined, false, usage(6));
	await check();
	manager.appendCustomMessageEntry("test", "new tail", true);
	await check();
	manager.branchWithSummary(root, "branch summary", undefined, false, usage(9));
	await check();
	manager.resetLeaf();
	await check();
	await session.setModel(h.models[1]!);
	await check();
	session.changeContextLimit(1500);
	await check();
	const path = join(h.tempDir, "saved.jsonl");
	saveFixture(path, manager);
	const previousId = reader.getSessionId();
	manager.newSession();
	expect(reader.getSessionId()).not.toBe(previousId);
	await check();
	manager.setSessionFile(path);
	expect(reader.getSessionId()).toBe(previousId);
	await check();
});

it("checks the threshold at the end of a run that stopped after its tool results", async () => {
	const h = await makeHarness({ settings: { compaction: { enabled: true, reserveTokens: 10, targetTokens: 40 } } });
	const { session, sessionManager: manager } = h;
	const response = assistant(h, 101, "toolUse");
	manager.appendMessage(response);
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "search result" }],
		timestamp: 2,
	});
	const projection = manager.buildSessionProjection();
	session.agent.state.messages = projection.messages;
	expect(projection.messages.at(-1)?.role).toBe("toolResult");
	expect(compaction.estimateProjectedContextTokens(projection, manager.getBranch()).tokens).toBeGreaterThan(40);
	const internals = compactionInternals(h);
	internals._lastAssistantMessage = response;
	const compact = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue(false);
	await internals._handlePostAgentRun();
	expect(compact).toHaveBeenCalledExactlyOnceWith("threshold", false);
});

it.each(["error", "zero usage"])("ignores pre-compaction usage in the %s threshold fallback", async (kind) => {
	const h = await makeHarness({ settings: { compaction: { enabled: true, reserveTokens: 10, targetTokens: 40 } } });
	const { session, sessionManager: manager } = h;
	const first = manager.appendMessage({ ...assistant(h, 300), timestamp: 1 });
	manager.appendCompaction("summary ".repeat(100), first, 300);
	const response: AssistantMessage =
		kind === "error"
			? { ...assistant(h, 0, "error"), errorMessage: "529 overloaded" }
			: { ...assistant(h, 0), usage: { ...usage(0), output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
	const stale = manager.appendMessage(response);
	session.agent.state.messages = manager.buildSessionProjection().messages;
	expect(manager.getContextTokens()).toBeGreaterThan(40);
	const internals = compactionInternals(h);
	const compact = vi.spyOn(internals, "_runAutoCompaction").mockResolvedValue(false);
	const project = vi.spyOn(manager, "buildSessionProjection");
	await internals._checkCompaction(response);
	expect(compact).not.toHaveBeenCalled();
	expect(project).not.toHaveBeenCalled();

	manager.appendMessage(assistant(h, 100));
	const next = { ...response, timestamp: response.timestamp + 1 };
	manager.appendMessage(next);
	session.agent.state.messages = manager.buildSessionProjection().messages;
	project.mockClear();
	await internals._checkCompaction(next);
	expect(compact).toHaveBeenCalledExactlyOnceWith("threshold", false);
	expect(project).not.toHaveBeenCalled();

	// Switching back drops the fresh usage. An edit that still keeps the stale
	// response must not allow it to retrigger compaction.
	manager.branch(stale);
	session.agent.state.messages = manager.buildSessionProjection().messages;
	compact.mockClear();
	await internals._checkCompaction(response);
	expect(compact).not.toHaveBeenCalled();
	manager.appendContextEdit(first, { content: "edited retained response" });
	session.agent.state.messages = manager.buildSessionProjection().messages;
	project.mockClear();
	await internals._checkCompaction(response);
	expect(compact).not.toHaveBeenCalled();
	expect(project).not.toHaveBeenCalled();
});

it("returns the same live breakdown after billed appends and keeps prior bucket records read-only", () => {
	const manager: SessionManager = SessionManager.inMemory();
	const reader: ReadonlySessionManager = manager;
	const buckets = reader.getUsageCostBreakdown();
	expect([...buckets]).toEqual([]);
	for (let model = 0; model < 100; model++) manager.appendUsage("request", "provider", `model-${model}`, usage(10));
	expect(reader.getUsageCostBreakdown()).toBe(buckets);
	const first = buckets.get("provider/model-0");
	expect(first).toEqual({ key: "provider/model-0", cost: 0.375, tokens: 19 });
	expect(Object.isFrozen(first)).toBe(true);
	const untouched = buckets.get("provider/model-99");
	manager.appendUsage("request", "provider", "model-0", usage(20));
	expect(reader.getUsageCostBreakdown()).toBe(buckets);
	expect(buckets.get("provider/model-0")).toEqual({ key: "provider/model-0", cost: 0.75, tokens: 48 });
	expect(first?.tokens).toBe(19);
	expect(buckets.get("provider/model-99")).toBe(untouched);
	expect([...buckets]).toHaveLength(100);
});

it.each(["live", "reloaded", "reordered"])("branches over only the kept window in a %s session", async (source) => {
	const h = await makeHarness();
	const manager = h.sessionManager;
	for (let i = 0; i < 1_000; i++) manager.appendMessage({ role: "user", content: "discarded prefix", timestamp: i });
	manager.appendCompaction("first checkpoint", null, 1_000);
	const firstTail = manager.appendMessage({ role: "user", content: "first tail", timestamp: 1_001 });
	manager.appendCompaction("second checkpoint", firstTail, 1_100);
	const secondTail = manager.appendMessage({ role: "user", content: "second tail", timestamp: 1_002 });
	const estimates = [firstTail, secondTail].map((id) => {
		manager.branch(id);
		return compaction.estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens;
	});
	manager.resetLeaf();
	manager.appendMessage({ role: "user", content: "unrelated branch", timestamp: 2_000 });
	const path = join(h.tempDir, "branches.jsonl");
	const rows = manager.getEntries();
	if (source === "reordered") {
		// An imported descendant can precede its ancestors without changing the parent graph.
		rows.unshift(
			...rows.splice(
				rows.findIndex((entry) => entry.id === secondTail),
				1,
			),
		);
	}
	saveFixture(path, manager, rows);
	const store = source === "live" ? manager : SessionManager.open(path);
	const entries = (store as unknown as { byId: Map<string, SessionEntry> }).byId;
	const reads = vi.spyOn(entries, "get");

	store.branch(firstTail);
	expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
	expect(store.getCompactionCount()).toBe(1);
	expect(store.getContextTokens()).toBe(estimates[0]);
	reads.mockClear();
	store.branch(secondTail);
	expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
	expect(store.getCompactionCount()).toBe(2);
	expect(store.getContextTokens()).toBe(estimates[1]);

	reads.mockClear();
	store.branchWithSummary(firstTail, "alternate branch");
	expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
	expect(store.getCompactionCount()).toBe(1);
	expect(store.getContextTokens()).toBe(
		compaction.estimateProjectedContextTokens(store.buildSessionProjection(), store.getBranch()).tokens,
	);
});

it("validates context edits without walking the discarded prefix", () => {
	const manager = SessionManager.inMemory();
	const user = (content: string) => manager.appendMessage({ role: "user", content, timestamp: 0 });
	const root = user("root");
	const sibling = user("off this branch");
	manager.branch(root);
	for (let i = 0; i < 1_000; i++) user("discarded prefix");
	const kept = user("kept");
	manager.appendCompaction("checkpoint", kept, 1_000);
	user("tail");
	const reads = vi.spyOn((manager as unknown as { byId: Map<string, SessionEntry> }).byId, "get");

	manager.appendContextEdit(kept, { content: "changed retained message" });
	// Retained and discarded ancestors are allowed; a sibling still is not.
	manager.appendContextEdit(root, null);
	expect(() => manager.appendContextEdit(sibling, null)).toThrow("not on the active branch");
	expect(reads.mock.calls.length).toBeLessThanOrEqual(12);
	expect(manager.getContextTokens()).toBe(
		compaction.estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens,
	);

	// A checkpoint with a foreign first-kept ID keeps nothing before itself.
	reads.mockClear();
	manager.appendCompaction("checkpoint without a retained ancestor", sibling, 1_000);
	expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
	expect(manager.getContextTokens()).toBe(
		compaction.estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens,
	);
});

it("rejects malformed serialized accounting data before appending to the journal", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	const leaf = manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const revision = manager.getRevision();
	const message = assistant(h, 80);
	Object.defineProperty(message.usage, "toJSON", { value: () => ({ input: "80" }) });

	expect(() => manager.appendMessage(message)).toThrow(TypeError);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getEntryCount()).toBe(1);
	expect(manager.getLeafId()).toBe(leaf);
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getUsageTotals().input).toBe(0);
	expect(Object.isFrozen(message.content[0])).toBe(false);

	const valid = assistant(h, 50);
	const saved = manager.appendMessage(valid);
	expect(manager.getEntry(saved)).toMatchObject({ message: valid });
	expect(Object.isFrozen(valid)).toBe(false);
	expect(SessionManager.open(file).getEntries()).toEqual(manager.getEntries());
});

it.each(["provider", "model", "responseModel", "billing"] as const)(
	"rejects a malformed serialized assistant %s before writing journal bytes",
	async (field) => {
		const h = await makeHarness();
		const manager = SessionManager.create(h.tempDir, h.tempDir);
		const leaf = manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
		const file = manager.getSessionFile()!;
		const bytes = readFileSync(file);
		const revision = manager.getRevision();
		const message = assistant(h, 80);
		const toJSON = vi.fn(() => ({ ...message, [field]: field === "billing" ? [] : { toString: null } }));
		Object.defineProperty(message, "toJSON", { value: toJSON });

		expect(() => manager.appendMessage(message)).toThrow(TypeError);
		expect(readFileSync(file).equals(bytes)).toBe(true);
		expect(toJSON).toHaveBeenCalledTimes(1);
		expect(manager.getEntryCount()).toBe(1);
		expect(manager.getRevision()).toBe(revision);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getUsageTotals().input).toBe(0);
	},
);

it.each([
	{ previousRole: "user", section: { length: 1, toString: null } },
	{ previousRole: "assistant", section: 123 },
])("rejects an invalid serialized system section after a $previousRole message", async ({ previousRole, section }) => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	const leaf = manager.appendMessage(
		previousRole === "user" ? { role: "user", content: "persisted", timestamp: 1 } : assistant(h, 1),
	);
	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const revision = manager.getRevision();
	const tokens = manager.getContextTokens();
	const message = { role: "system" as const, content: "update", sections: { example: "valid" }, timestamp: 2 };
	const toJSON = vi.fn(() => ({ ...message, sections: { example: section } }));
	Object.defineProperty(message, "toJSON", { value: toJSON });

	expect(() => manager.appendMessage(message)).toThrow(TypeError);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getEntryCount()).toBe(1);
	expect(manager.getLeafId()).toBe(leaf);
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getContextTokens()).toBe(tokens);
});

it.each(["exitCode", "fullOutputPath"] as const)(
	"rejects an invalid serialized shell %s without publishing",
	async (field) => {
		const h = await makeHarness();
		const manager = SessionManager.create(h.tempDir, h.tempDir);
		const leaf = manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
		const file = manager.getSessionFile()!;
		const bytes = readFileSync(file);
		const revision = manager.getRevision();
		const tokens = manager.getContextTokens();
		const message = {
			role: "bashExecution" as const,
			command: "echo test",
			output: "test",
			exitCode: 1,
			cancelled: false,
			truncated: true,
			fullOutputPath: "/output",
			timestamp: 2,
		};
		const toJSON = vi.fn(() => ({ ...message, [field]: { toString: null } }));
		const invalid = Object.assign({}, message, { toJSON });

		expect(() => manager.appendMessage(invalid)).toThrow(TypeError);
		expect(toJSON).toHaveBeenCalledTimes(1);
		expect(readFileSync(file).equals(bytes)).toBe(true);
		expect(manager.getEntryCount()).toBe(1);
		expect(manager.getLeafId()).toBe(leaf);
		expect(manager.getRevision()).toBe(revision);
		expect(manager.getContextTokens()).toBe(tokens);
		expect(SessionManager.open(file).getEntries()).toEqual(manager.getEntries());

		manager.appendMessage(message);
		const reopened = SessionManager.open(file);
		expect(reopened.getEntries()).toEqual(manager.getEntries());
		expect(manager.getContextTokens()).toBeGreaterThan(tokens);
		expect(manager.getContextTokens()).toBe(
			compaction.estimateProjectedContextTokens(reopened.buildSessionProjection(), reopened.getBranch()).tokens,
		);
	},
);

it.each(["compaction", "branch"])("rejects an invalid serialized %s summary without publishing", async (kind) => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	const leaf = manager.appendMessage(assistant(h, 1));
	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const revision = manager.getRevision();
	const toJSON = vi.fn(() => ({ toString: null }));
	const summary = { toJSON } as unknown as string;

	const append = () =>
		kind === "compaction" ? manager.appendCompaction(summary, null, 10) : manager.branchWithSummary(leaf, summary);
	expect(append).toThrow(TypeError);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getEntryCount()).toBe(1);
	expect(manager.getLeafId()).toBe(leaf);
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getContextTokens()).toBe(10);
});

it.each([
	{ role: "branchSummary", summary: "prior branch", fromId: "root", timestamp: 2 },
	{ role: "compactionSummary", summary: "prior context", tokensBefore: 100, timestamp: 2 },
] as const)("saves and counts a $role appended as a message", async (message) => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	manager.appendMessage({ role: "user", content: "root user", timestamp: 1 });
	const before = manager.getContextTokens();
	// The typed API uses structural summary entries; preserve the existing JavaScript behavior too.
	const append = (value: unknown) => manager.appendMessage(value as Parameters<SessionManager["appendMessage"]>[0]);
	const id = append(message);
	const entry = manager.getEntry(id);
	const reopened = SessionManager.open(manager.getSessionFile()!);
	const projection = reopened.buildSessionProjection();

	expect(entry).toMatchObject({ type: "message", message });
	if (entry?.type !== "message") throw new Error("Expected a saved message entry");
	expect(Object.isFrozen(entry.message)).toBe(true);
	expect(reopened.getEntry(id)).toEqual(entry);
	expect(projection.messages.at(-1)).toEqual(message);
	expect(manager.getContextTokens()).toBeGreaterThan(before);
	expect(manager.getContextTokens()).toBe(reopened.getContextTokens());
	expect(manager.getContextTokens()).toBe(
		compaction.estimateProjectedContextTokens(projection, reopened.getBranch()).tokens,
	);

	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const tokens = manager.getContextTokens();
	const revision = manager.getRevision();
	const toJSON = vi.fn(() => ({ ...message, summary: { toString: null } }));
	expect(() => append({ ...message, toJSON })).toThrow(TypeError);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getLeafId()).toBe(id);
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getContextTokens()).toBe(tokens);
});

it("rejects a non-string serialized session title before writing it", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	const leaf = manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const revision = manager.getRevision();
	const tokens = manager.getContextTokens();
	const invalidName = { replace: () => ({ trim: () => 123 }) } as unknown as string;

	expect(() => manager.appendSessionInfo(invalidName)).toThrow(TypeError);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getEntryCount()).toBe(1);
	expect(manager.getLeafId()).toBe(leaf);
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getContextTokens()).toBe(tokens);
	expect(manager.getSessionName()).toBeUndefined();
});

it("opens a legacy transcript with a malformed session title without rewriting it", async () => {
	const h = await makeHarness();
	const manager = h.sessionManager;
	const messageId = manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
	const file = join(h.tempDir, "malformed-title.jsonl");
	const title = {
		type: "session_info",
		id: "title",
		parentId: messageId,
		timestamp: new Date().toISOString(),
		name: 123,
	};
	const rows = [manager.getHeader(), ...manager.getEntries(), title];
	const bytes = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
	writeFileSync(file, bytes);

	const loaded = SessionManager.open(file);
	expect(loaded.getEntryCount()).toBe(2);
	expect(loaded.getEntry("title")).toEqual(title);
	expect(loaded.getSessionName()).toBeUndefined();
	expect(loaded.getContextTokens()).toBe(manager.getContextTokens());
	expect(readFileSync(file, "utf8")).toBe(bytes);
});

it("re-appends a frozen assistant without billing and normalizes only the new snapshot", async () => {
	const h = await makeHarness();
	const message = assistant(h, 1);
	const file = join(h.tempDir, "no-assistant-billing.jsonl");
	const rows = [
		h.sessionManager.getHeader(),
		{ type: "message", id: "answer", parentId: null, timestamp: new Date().toISOString(), message },
	];
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
	const source = SessionManager.open(file).getEntry("answer");
	if (source?.type !== "message" || source.message.role !== "assistant") throw new Error("assistant not loaded");
	expect(Object.isFrozen(source.message)).toBe(true);
	expect(source.message.billing).toBeUndefined();

	const destination = SessionManager.create(h.tempDir, h.tempDir);
	const id = destination.appendMessage(source.message);
	const saved = destination.getEntry(id);
	expect(saved).toMatchObject({
		message: { ...message, billing: { responseId: null, attempt: null, awsRequestId: null } },
	});
	expect(saved).toEqual(SessionManager.open(destination.getSessionFile()!).getEntry(id));
	expect(destination.getContextTokens()).toBe(10);
	expect(source.message.billing).toBeUndefined();
});

it("loads and accounts for legacy assistant tokens without a billing cost", async () => {
	const h = await makeHarness();
	const message = assistant(h, 1);
	const id = h.sessionManager.appendMessage(message);
	const { cost: _cost, ...tokens } = message.usage;
	const file = join(h.tempDir, "no-billing-cost.jsonl");
	const rows = [
		h.sessionManager.getHeader(),
		{ ...h.sessionManager.getEntry(id), message: { ...message, usage: tokens } },
	];
	writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

	const manager = SessionManager.open(file);
	expect(manager.buildSessionProjection().messages).toEqual([{ ...message, usage: tokens }]);
	expect(manager.getContextTokens()).toBe(10);
	expect(manager.getUsageTotals()).toEqual({ input: 1, output: 3, cacheRead: 4, cacheWrite: 2, cost: 0 });
	expect([...manager.getUsageCostBreakdown()]).toEqual([
		{ key: `${message.provider}/${message.responseModel}`, tokens: 10, cost: 0 },
	]);
});

it("counts recorded usage from an inactive legacy assistant with non-array content", async () => {
	const h = await makeHarness();
	const source = h.sessionManager;
	const root = source.appendMessage({ role: "user", content: "original request", timestamp: 1 });
	const answer = assistant(h, 17);
	const inactive = source.appendMessage(answer);
	source.branch(root);
	const active = source.appendMessage({ role: "user", content: "active branch", timestamp: 2 });
	const oldAnswer = { ...answer, content: { type: "text", text: "old record" } };
	const file = join(h.tempDir, "legacy-inactive-assistant.jsonl");
	const rows = [
		source.getHeader(),
		...source.getEntries().map((entry) => (entry.id === inactive ? { ...entry, message: oldAnswer } : entry)),
	];
	const bytes = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
	writeFileSync(file, bytes);

	const loaded = SessionManager.open(file);
	expect(loaded.getLeafId()).toBe(active);
	expect(loaded.getEntryCount()).toBe(3);
	expect(loaded.getEntry(inactive)).toMatchObject({ message: oldAnswer });
	expect(loaded.getSessionMessageCounts()).toMatchObject({ assistantMessages: 1, toolCalls: 0 });
	expect(loaded.getUsageTotals()).toEqual({ input: 17, output: 3, cacheRead: 4, cacheWrite: 2, cost: 0.375 });
	expect([...loaded.getUsageCostBreakdown()]).toEqual([
		{ key: `${answer.provider}/${answer.responseModel}`, tokens: 26, cost: 0.375 },
	]);
	expect(loaded.getContextTokens()).toBe(source.getContextTokens());
	expect(readFileSync(file, "utf8")).toBe(bytes);
});

it("preloads opaque custom data in the same form as a journal append", async () => {
	const h = await makeHarness();
	const data = { bytes: new Uint8Array([1]) };
	const row: SessionEntry = {
		type: "custom",
		id: "payload",
		parentId: null,
		timestamp: h.sessionManager.getHeader()!.timestamp,
		customType: "payload",
		data,
	};
	const manager = SessionManager.inMemory(h.tempDir, undefined, [h.sessionManager.getHeader()!, row]);
	data.bytes[0] = 2;
	const saved = manager.getEntry(row.id);
	const appended = h.sessionManager.appendCustomEntry("payload", { bytes: new Uint8Array([1]) });
	expect(saved).toMatchObject({ data: { bytes: { 0: 1 } } });
	expect(h.sessionManager.getEntry(appended)).toMatchObject({ data: { bytes: { 0: 1 } } });
	expect(Object.isFrozen(row)).toBe(false);
	expect(Object.isFrozen(data)).toBe(false);
	expect(saved?.type === "custom" && Object.isFrozen(saved.data)).toBe(true);
});

it("preloads a stable snapshot of getter-backed context without freezing caller objects", async () => {
	const h = await makeHarness();
	const header = h.sessionManager.getHeader()!;
	let content = "hello";
	const row: SessionEntry = {
		type: "message",
		id: "request",
		parentId: null,
		timestamp: header.timestamp,
		message: {
			role: "user",
			timestamp: 1,
			get content() {
				return content;
			},
		},
	};
	const manager = SessionManager.inMemory(h.tempDir, undefined, [header, row]);
	const revision = manager.getRevision();
	expect(manager.getContextTokens()).toBe(2);
	content = "x".repeat(350);
	expect(manager.getContextTokens()).toBe(2);
	expect(compaction.estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens).toBe(
		2,
	);
	expect(manager.getRevision()).toBe(revision);
	const saved = manager.getEntry(row.id);
	expect(saved).toMatchObject({ message: { content: "hello" } });
	expect(Object.isFrozen(row.message)).toBe(false);
	expect(saved?.type === "message" && Object.isFrozen(saved.message)).toBe(true);
});

it("accounts for the serialized usage, not the caller's live object", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	const message = assistant(h, 20);
	const toJSON = vi.fn(() => usage(80));
	Object.defineProperty(message.usage, "toJSON", { value: toJSON });
	const id = manager.appendMessage(message);
	const reloaded = SessionManager.open(manager.getSessionFile()!);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(manager.getEntry(id)).toEqual(reloaded.getEntry(id));
	expect(manager.getUsageTotals()).toEqual(reloaded.getUsageTotals());
	expect(manager.getUsageTotals().input).toBe(80);
	expect(manager.getContextTokens()).toBe(89);
	expect(manager.getContextTokens()).toBe(reloaded.getContextTokens());
});

it("returns the frozen journal snapshot for standalone model usage", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
	const file = manager.getSessionFile()!;
	const bytes = readFileSync(file);
	const invalidProvider = { toJSON: () => ({ toString: null }) } as unknown as string;
	expect(() => manager.appendUsage("request", invalidProvider, "model", usage(20))).toThrow(TypeError);
	expect(readFileSync(file).equals(bytes)).toBe(true);
	expect(manager.getUsageTotals().input).toBe(0);

	const raw = usage(20);
	const toJSON = vi.fn(() => usage(80));
	Object.defineProperty(raw, "toJSON", { value: toJSON });
	const saved = manager.appendUsage("request", "provider", "model", raw);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(saved).toBe(manager.getEntry(saved.id));
	expect(() => {
		saved.usage.input = 10;
	}).toThrow(TypeError);
	expect(saved).toEqual(SessionManager.open(file).getEntry(saved.id));
	expect(manager.getUsageTotals().input).toBe(80);
});

it("rejects a tool serializer that removes required arguments", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	manager.appendMessage(assistant(h, 20));
	const file = manager.getSessionFile()!;
	const before = () => ({
		journal: readFileSync(file, "utf8"),
		count: manager.getEntryCount(),
		leaf: manager.getLeafEntry(),
		revision: manager.getRevision(),
		context: manager.getContextTokens(),
		usage: manager.getUsageTotals(),
	});
	const saved = before();
	const message = assistant(h, 0, "error");
	const toJSON = vi.fn(() => undefined);
	// Simulate a JavaScript caller bypassing the tool argument type.
	const args = { toJSON } as unknown as ToolCall["arguments"];
	message.content.push({ type: "toolCall", id: "bad", name: "read", arguments: args });

	expect(() => manager.appendMessage(message)).toThrow(TypeError);
	expect(before()).toEqual(saved);
	expect(toJSON).toHaveBeenCalledTimes(1);
	expect(Object.isFrozen(message)).toBe(false);

	manager.appendMessage(assistant(h, 30));
	expect(manager.getRevision()).toBe(saved.revision + 1);
	expect(SessionManager.open(file).getEntries()).toEqual(manager.getEntries());
});

it.each([
	["append", "unrecognized"],
	["append", "image"],
	["context edit", "unrecognized"],
	["context edit", "image"],
])(
	"rejects a %s that serializes a zero-usage assistant with an invalid block (%s) before writing journal bytes",
	async (kind, type) => {
		const h = await makeHarness();
		const manager = SessionManager.create(h.tempDir, h.tempDir);
		manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
		const message = assistant(h, 0, "error");
		message.usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const leaf = kind === "context edit" ? manager.appendMessage(message) : manager.getLeafId()!;
		const file = manager.getSessionFile()!;
		const state = () => ({
			journal: readFileSync(file, "utf8"),
			count: manager.getEntryCount(),
			leaf: manager.getLeafEntry(),
			revision: manager.getRevision(),
			context: manager.getContextTokens(),
			usage: manager.getUsageTotals(),
		});
		const before = state();
		const toJSON = vi.fn(() => (type === "image" ? { type, data: "AA==", mimeType: "image/png" } : { type }));
		Object.defineProperty(message.content[0]!, "toJSON", { value: toJSON });

		expect(() => {
			if (kind === "context edit") manager.appendContextEdit(leaf, { content: message.content });
			else manager.appendMessage(message);
		}).toThrow(TypeError);
		expect(state()).toEqual(before);
		expect(toJSON).toHaveBeenCalledTimes(1);
		const next = manager.appendMessage(assistant(h, 30));
		expect(manager.getEntry(next)?.parentId).toBe(leaf);
		expect(manager.getRevision()).toBe(before.revision + 1);
		expect(SessionManager.open(file).getEntries()).toEqual(manager.getEntries());
	},
);

it("protects journaled tool content from an opaque payload serializer", async () => {
	const h = await makeHarness();
	const manager = SessionManager.create(h.tempDir, h.tempDir);
	manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
	const original = { type: "text" as const, text: "original" };
	const replacement = { type: "text" as const, text: "drift ".repeat(100) };
	const tool: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call",
		toolName: "read",
		isError: false,
		content: [original],
		details: {
			toJSON() {
				tool.content = [replacement];
				return { serialized: true, bytes: new Uint8Array([1]), omitted: () => {} };
			},
		} as unknown as ToolResultMessage["details"], // Exercise a JavaScript caller with opaque details.
		timestamp: 2,
	};
	const id = manager.appendMessage(tool);
	const reloaded = SessionManager.open(manager.getSessionFile()!);
	const saved = manager.getEntry(id);
	expect(saved).toEqual(reloaded.getEntry(id));
	expect(saved).toMatchObject({ message: { content: [original], details: { serialized: true, bytes: { 0: 1 } } } });
	if (saved?.type !== "message" || saved.message.role !== "toolResult") throw new Error("tool result not saved");
	expect(Object.isFrozen(saved.message.details)).toBe(true);
	expect(manager.getContextTokens()).toBe(reloaded.getContextTokens());
});

it("rejects non-JSON accounting data even in a memory-only session", async () => {
	const h = await makeHarness();
	const manager = SessionManager.inMemory();
	manager.appendMessage(assistant(h, 20));
	const revision = manager.getRevision();
	const circular: { self?: unknown } = {};
	circular.self = circular;
	for (const value of [circular, 1n]) {
		const message = assistant(h, 0, "error");
		const args = { value } as unknown as ToolCall["arguments"];
		message.content.push({ type: "toolCall", id: "bad", name: "read", arguments: args });
		expect(() => manager.appendMessage(message)).toThrow(TypeError);
		expect(manager.getEntryCount()).toBe(1);
		expect(manager.getRevision()).toBe(revision);
	}
});

it("freezes saved objects on append and file load", async () => {
	const h = await makeHarness();
	const manager = h.sessionManager;
	const message = assistant(h, 50);
	const id = manager.appendMessage(message);
	const path = join(h.tempDir, "frozen.jsonl");
	saveFixture(path, manager);
	expect(manager.getEntry(id)).toMatchObject({ message });
	for (const store of [manager, SessionManager.open(path)]) {
		const entry = store.getEntry(id);
		if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("assistant not saved");
		const saved = entry.message;
		if (store === manager) expect(saved).not.toBe(message);
		expect(() => {
			entry.message = message;
		}).toThrow(TypeError);
		expect(() => {
			saved.stopReason = "error";
		}).toThrow(TypeError);
		expect(() => {
			saved.usage.cost.total = 0;
		}).toThrow(TypeError);
		expect(() => {
			saved.content.push({ type: "text", text: "new content" });
		}).toThrow(TypeError);
		const block = saved.content[0];
		if (block.type !== "text") throw new Error("expected text");
		expect(() => {
			block.text = "changed";
		}).toThrow(TypeError);
	}
});

it("does not walk history for ordinary appends, usage reads, or the threshold check", async () => {
	const h = await makeHarness({ settings: { compaction: { enabled: true, reserveTokens: 10 } } });
	const { session, sessionManager: manager } = h;
	for (let i = 0; i < 100; i++) manager.appendMessage({ role: "user", content: "history", timestamp: i });
	const spies = [
		vi.spyOn(manager, "getEntries"),
		vi.spyOn(manager, "getBranch"),
		vi.spyOn(manager, "buildSessionProjection"),
	];
	// Guard direct file-array walks too, including accidental spread/copy on an in-memory append.
	const storage = manager as unknown as { fileEntries: FileEntry[] };
	storage.fileEntries = new Proxy(storage.fileEntries, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) throw new Error(`Read past history row ${key}`);
			return Reflect.get(target, key, receiver);
		},
	});
	const message = assistant(h, 10);
	manager.appendMessage(message);
	manager.appendCustomMessageEntry("test", "tail", false);
	expect(session.getSessionStats().tokens.input).toBe(10);
	expect(session.getContextUsage()?.tokens).toBe(20);
	await compactionInternals(h)._checkCompaction(message);
	for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it("does not publish an append rejected by persistence", async () => {
	const h = await makeHarness();
	const manager = h.sessionManager;
	const revision = manager.getRevision();
	const message = assistant(h, 80);
	vi.spyOn(manager, "_persist").mockImplementationOnce(() => {
		throw new Error("write rejected");
	});
	expect(() => manager.appendMessage(message)).toThrow("write rejected");
	expect(manager.getRevision()).toBe(revision);
	expect(manager.getLeafEntry()).toBeUndefined();
	expect(manager.getContextTokens()).toBe(0);
	expect(manager.getUsageTotals().input).toBe(0);
});

it.each(["toolsAdded", "toolsRemoved"] as const)(
	"rejects a serialized system %s delta that is not an array of named tools before writing",
	async (field) => {
		const h = await makeHarness();
		const manager = SessionManager.create(h.tempDir, h.tempDir);
		manager.appendMessage({ role: "user", content: "persisted", timestamp: 1 });
		const file = manager.getSessionFile()!;
		const state = () => ({
			journal: readFileSync(file, "utf8"),
			count: manager.getEntryCount(),
			leaf: manager.getLeafEntry(),
			revision: manager.getRevision(),
			context: manager.getContextTokens(),
		});
		const before = state();
		const tools: unknown[] = [];
		Object.defineProperty(tools, "toJSON", { value: () => ({}) });
		const systemMessage = {
			role: "system" as const,
			content: "update",
			[field]: tools,
			timestamp: 2,
		};

		expect(() => manager.appendMessage(systemMessage)).toThrow(TypeError);
		expect(state()).toEqual(before);

		manager.appendCompaction("checkpoint", null, 10);
		expect(manager.getRevision()).toBe(before.revision + 1);
		expect(SessionManager.open(file).getEntries()).toEqual(manager.getEntries());
	},
);
