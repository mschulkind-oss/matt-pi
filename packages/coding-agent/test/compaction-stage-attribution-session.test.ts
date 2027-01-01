import { type AssistantMessage, fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./suite/harness.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

const usage = (totalTokens: number): Usage => ({
	input: totalTokens - 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** A scripted summary stage: a faux response carrying its own response id and usage. */
const stage = (text: string, responseId: string, stopReason: AssistantMessage["stopReason"], tokens: number) => ({
	...fauxAssistantMessage(text, { stopReason, responseId }),
	usage: usage(tokens),
});

/**
 * The faux provider replaces scripted usage with its own token estimate, so exact totals are not
 * knowable here. Assert one combined usage object (no per-stage rows) whose total is its parts.
 */
function expectCombinedUsage(entryUsage: Usage | undefined): void {
	expect(entryUsage).toBeDefined();
	if (!entryUsage) return;
	expect(Array.isArray(entryUsage)).toBe(false);
	expect(entryUsage.totalTokens).toBeGreaterThan(0);
	expect(entryUsage.totalTokens).toBe(
		entryUsage.input + entryUsage.output + entryUsage.cacheRead + entryUsage.cacheWrite,
	);
}

/** The faux provider reports an empty header set, so each stage persists a captured, header-free record. */
const capturedStage = { captured: true, status: 200, headers: {} };

function seedCompactableSession(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	const model = harness.getModel();
	const assistant: AssistantMessage = {
		...fauxAssistantMessage("assistant response to compact", { timestamp: now - 500 }),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(100),
	};
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

describe("multi-request summary stage attribution through AgentSession", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("persists ordered stage facts and combined usage on a multi-request compaction entry", async () => {
		harness = await createHarness();
		seedCompactableSession(harness);
		// First stage is length-limited and retried concisely; both stages are summed into one usage row.
		harness.setResponses([
			stage("partial summary", "resp-1", "length", 40),
			stage("## Goal\ncomplete summary", "resp-2", "stop", 60),
		]);

		await harness.session.compact();

		const compactions = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		const entry = compactions[0];
		if (entry.type !== "compaction") throw new Error("expected a compaction entry");
		expectCombinedUsage(entry.usage);
		// Legacy singular fields still name the last stage.
		expect(entry.responseId).toBe("resp-2");
		expect(entry.providerResponse).toEqual(capturedStage);
		// Ordered arrays cover every stage request whose tokens were summed.
		expect(entry.responseIds).toEqual(["resp-1", "resp-2"]);
		expect(entry.providerResponses).toEqual([capturedStage, capturedStage]);
		expect(entry.requestIds).toBeUndefined();
	});

	it("persists ordered stage facts and combined usage on a multi-request branch_summary entry", async () => {
		harness = await createHarness();
		const targetId = harness.sessionManager.appendMessage(userMsg("first branch"));
		harness.sessionManager.appendMessage(assistantMsg("first reply"));
		harness.sessionManager.appendMessage(userMsg("abandoned branch work"));
		harness.sessionManager.appendMessage(assistantMsg("abandoned reply"));
		harness.setResponses([
			stage("partial summary", "resp-b1", "length", 40),
			stage("## Goal\ncomplete summary", "resp-b2", "stop", 60),
		]);

		const result = await harness.session.navigateTree(targetId, { summarize: true });
		const summaryEntry = result.summaryEntry;

		expect(summaryEntry?.type).toBe("branch_summary");
		expectCombinedUsage(summaryEntry?.usage);
		expect(summaryEntry?.responseId).toBe("resp-b2");
		expect(summaryEntry?.providerResponse).toEqual(capturedStage);
		expect(summaryEntry?.responseIds).toEqual(["resp-b1", "resp-b2"]);
		expect(summaryEntry?.providerResponses).toEqual([capturedStage, capturedStage]);
		expect(summaryEntry?.requestIds).toBeUndefined();
	});
});
