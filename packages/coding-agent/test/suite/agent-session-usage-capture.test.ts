import { type AssistantMessage, fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { UsageEntry } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const paid: Usage = {
	input: 40,
	output: 6,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 46,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
};

function seedHistory(harness: Harness, totalTokens = 650): void {
	const model = harness.session.model!;
	for (const label of ["old", "recent"]) {
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: label.padEnd(400, "x") }],
			timestamp: Date.now() - 2000,
		});
		const assistant = fauxAssistantMessage(label.padEnd(400, "y"), { timestamp: Date.now() - 1000 });
		harness.sessionManager.appendMessage({
			...assistant,
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...assistant.usage, input: totalTokens, totalTokens },
		});
	}
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

function usageEntries(harness: Harness): UsageEntry[] {
	return harness.sessionManager.getEntries().filter((entry): entry is UsageEntry => entry.type === "usage");
}

function paidResponse(stopReason: AssistantMessage["stopReason"], text = "", errorMessage?: string): AssistantMessage {
	return {
		...fauxAssistantMessage(text, { stopReason, errorMessage }),
		usage: paid,
	};
}

describe("AgentSession usage capture for failed auxiliary requests", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	async function compactionHarness(): Promise<Harness> {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 128000, workingContextWindow: 4000 }],
			tools: [],
			settings: {
				compaction: { reserveTokens: 10, keepRecentTokens: 150 },
				retry: { enabled: false },
			},
		});
		harnesses.push(harness);
		seedHistory(harness);
		return harness;
	}

	it("records paid usage from a manual compaction that fails", async () => {
		const harness = await compactionHarness();
		harness.setResponses([paidResponse("error", "", "boom")]);

		await expect(harness.session.compact()).rejects.toThrow();

		const entries = usageEntries(harness);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ kind: "compaction_failed", provider: "faux", model: "faux-1" });
		expect(entries[0].usage.input).toBeGreaterThan(0);
		expect(entries[0].note).toMatch(/^error after 1 request/);
		expect(harness.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
	});

	it("records discarded usage when a manual compaction is aborted after its summary completes", async () => {
		const harness = await compactionHarness();
		harness.setResponses([
			() => {
				harness.session.abortCompaction();
				return paidResponse("stop", "summary");
			},
		]);

		await expect(harness.session.compact()).rejects.toThrow();

		const entries = usageEntries(harness);
		expect(entries).toHaveLength(1);
		expect(entries[0].kind).toBe("compaction_failed");
		expect(entries[0].note).toMatch(/^(aborted|discarded: aborted)/);
		expect(harness.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
	});

	it("writes no failure usage for a successful compaction", async () => {
		const harness = await compactionHarness();
		harness.setResponses([fauxAssistantMessage("summary")]);

		await harness.session.compact();

		expect(usageEntries(harness).filter((entry) => entry.kind.endsWith("_failed"))).toHaveLength(0);
	});

	it("keeps the leaf when a failed compaction records usage", async () => {
		const harness = await compactionHarness();
		const leaf = harness.sessionManager.getLeafId();
		harness.setResponses([paidResponse("error", "", "boom")]);

		await expect(harness.session.compact()).rejects.toThrow();

		expect(harness.sessionManager.getLeafId()).toBe(leaf);
		const entries = usageEntries(harness);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ kind: "compaction_failed", parentId: leaf });
	});

	describe("tree navigation summary usage", () => {
		async function branchHarness(): Promise<{ harness: Harness; leaf: string; target: string }> {
			const harness = await createHarness({ tools: [], settings: { retry: { enabled: false } } });
			harnesses.push(harness);
			const model = harness.session.model!;
			const target = harness.sessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			const a = fauxAssistantMessage("answer one");
			harness.sessionManager.appendMessage({ ...a, api: model.api, provider: model.provider, model: model.id });
			harness.sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
			const b = fauxAssistantMessage("answer two");
			harness.sessionManager.appendMessage({ ...b, api: model.api, provider: model.provider, model: model.id });
			harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
			return { harness, leaf: harness.sessionManager.getLeafId()!, target };
		}

		it("keeps the leaf when an aborted tree navigation records summary usage", async () => {
			const { harness, leaf, target } = await branchHarness();
			harness.setResponses([
				() => {
					harness.session.abortBranchSummary();
					return paidResponse("aborted");
				},
			]);

			expect(await harness.session.navigateTree(target, { summarize: true })).toMatchObject({
				cancelled: true,
				aborted: true,
			});

			const entries = usageEntries(harness);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ kind: "branch_summary_failed", parentId: leaf });
			expect(harness.sessionManager.getLeafId()).toBe(leaf);
			expect(harness.session.getSessionStats().tokens.input).toBeGreaterThanOrEqual(paid.input);
		});

		it("keeps the leaf when a failed tree navigation records summary usage", async () => {
			const { harness, leaf, target } = await branchHarness();
			harness.setResponses([paidResponse("error", "", "boom")]);

			await expect(harness.session.navigateTree(target, { summarize: true })).rejects.toThrow();

			const entries = usageEntries(harness);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ kind: "branch_summary_failed", parentId: leaf });
			expect(harness.sessionManager.getLeafId()).toBe(leaf);
			expect(harness.session.getSessionStats().tokens.input).toBeGreaterThanOrEqual(paid.input);
		});
	});

	it("counts failed compaction usage in session totals", async () => {
		const harness = await compactionHarness();
		const before = harness.session.getSessionStats().tokens.input;
		harness.setResponses([paidResponse("error", "", "boom")]);

		await expect(harness.session.compact()).rejects.toThrow();

		expect(harness.session.getSessionStats().tokens.input).toBeGreaterThan(before);
	});
});
