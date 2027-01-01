import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { SummaryRequestBudget, summarizeBounded } from "../src/core/compaction/summary-recovery.ts";
import { pickCapturedProviderResponse } from "../src/core/provider-response-capture.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const usage = (totalTokens: number) => ({
	input: totalTokens - 10,
	output: 10,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const response = (
	text: string,
	responseId: string | undefined,
	stopReason: AssistantMessage["stopReason"] = "stop",
	totalTokens = 100,
) =>
	({
		content: [{ type: "text", text }],
		stopReason,
		usage: usage(totalTokens),
		...(responseId ? { responseId } : {}),
	}) as unknown as AssistantMessage;

const wire = (requestId: string) =>
	pickCapturedProviderResponse({ status: 200, headers: { "x-request-id": requestId } });

describe("summary stage attribution", () => {
	it("keeps ordered per-stage ids and headers across every recorded request, with combined usage", () => {
		const budget = new SummaryRequestBudget(8);
		budget.take();
		budget.recordResponse(response("partial", "resp-1", "length", 100), undefined, wire("req-1"));
		budget.take();
		budget.recordResponse(response("complete", "resp-2", "stop", 50), undefined, wire("req-2"));
		budget.take();
		budget.recordResponse(response("complete again", undefined, "stop", 25));

		expect(budget.usage?.totalTokens).toBe(175);
		expect(budget.stageAttribution()).toEqual({
			providerResponses: [wire("req-1"), wire("req-2")],
			requestIds: ["req-1", "req-2"],
			responseIds: ["resp-1", "resp-2"],
		});
		// Backward-compatible singular fields still name the last response that carried them.
		expect(budget.lastResponseId).toBe("resp-2");
		expect(budget.lastProviderResponse).toEqual(wire("req-2"));
	});

	it("omits empty stage lists rather than persisting empty arrays", () => {
		expect(new SummaryRequestBudget(2).stageAttribution()).toEqual({});
	});

	it("covers a two-request summaryRecovery run: every stage is summed and listed in order", async () => {
		const budget = new SummaryRequestBudget(4);
		const result = await summarizeBounded({
			observations: ["source"],
			previousSummary: "prior",
			prompt: (source, previous) => `PREVIOUS:${previous ?? ""}\nSOURCE:${source}`,
			budget,
			fits: () => true,
			call: async () => {
				budget.take();
				const stage =
					budget.used === 1
						? response("PARTIAL", "resp-a", "length", 40)
						: response("complete", "resp-b", "stop", 60);
				budget.recordResponse(stage, undefined, wire(`req-${budget.used}`));
				return stage;
			},
		});
		expect(result.text).toBe("complete");
		expect(budget.used).toBe(2);
		expect(budget.usage?.totalTokens).toBe(100);
		expect(budget.stageAttribution()).toEqual({
			providerResponses: [wire("req-1"), wire("req-2")],
			requestIds: ["req-1", "req-2"],
			responseIds: ["resp-a", "resp-b"],
		});
	});

	it("persists the ordered stage lists on compaction and branch_summary entries", () => {
		const sm = SessionManager.inMemory();
		const stages = {
			providerResponses: [wire("req-1"), wire("req-2")],
			requestIds: ["req-1", "req-2"],
			responseIds: ["resp-1", "resp-2"],
		};
		const attribution = {
			provider: "github-copilot",
			model: "claude-haiku-5-5",
			api: "anthropic-messages",
			responseId: "resp-2",
			providerResponse: wire("req-2"),
			...stages,
		};
		const compId = sm.appendCompaction(
			"summary",
			null,
			5000,
			undefined,
			false,
			usage(175) as any,
			undefined,
			attribution,
		);
		const compEntry = sm.getEntry(compId) as any;
		expect(compEntry.responseId).toBe("resp-2");
		expect(compEntry.providerResponse).toEqual(wire("req-2"));
		expect(compEntry.providerResponses).toEqual(stages.providerResponses);
		expect(compEntry.requestIds).toEqual(["req-1", "req-2"]);
		expect(compEntry.responseIds).toEqual(["resp-1", "resp-2"]);

		const branchId = sm.branchWithSummary(compId, "branch summary", undefined, false, usage(175) as any, attribution);
		const branchEntry = sm.getEntry(branchId) as any;
		expect(branchEntry.responseId).toBe("resp-2");
		expect(branchEntry.providerResponses).toEqual(stages.providerResponses);
		expect(branchEntry.requestIds).toEqual(["req-1", "req-2"]);
		expect(branchEntry.responseIds).toEqual(["resp-1", "resp-2"]);
	});

	it("leaves the stage lists off entries whose attribution carries none", () => {
		const sm = SessionManager.inMemory();
		const compId = sm.appendCompaction("summary", null, 5000, undefined, false, undefined, undefined, {
			responseId: "resp-only",
		});
		const compEntry = sm.getEntry(compId) as any;
		expect(compEntry.responseId).toBe("resp-only");
		expect("providerResponses" in compEntry).toBe(false);
		expect("requestIds" in compEntry).toBe(false);
		expect("responseIds" in compEntry).toBe(false);
	});
});
