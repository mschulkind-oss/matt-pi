import { describe, expect, it } from "vitest";
import {
	attachCapturedProviderResponse,
	pickCapturedProviderResponse,
} from "../src/core/provider-response-capture.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const sampleUsage = {
	input: 100,
	output: 20,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 120,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("provider-response-capture", () => {
	it("captures allowlisted request-id and rate-limit headers while redacting secrets", () => {
		const captured = pickCapturedProviderResponse({
			status: 200,
			headers: {
				"X-Request-Id": "00000-copilot-1",
				"Request-Id": "req-1",
				"X-Amzn-RequestId": "amzn-1",
				"X-Goog-Request-Id": "goog-1",
				"X-OpenRouter-Request-Id": "or-1",
				"X-Ratelimit-Remaining-Tokens": "5000",
				Authorization: "Bearer super-secret",
			},
		});
		expect(captured).toEqual({
			captured: true,
			status: 200,
			headers: {
				"x-request-id": "00000-copilot-1",
				"request-id": "req-1",
				"x-amzn-requestid": "amzn-1",
				"x-goog-request-id": "goog-1",
				"x-openrouter-request-id": "or-1",
				"x-ratelimit-remaining-tokens": "5000",
			},
		});
	});

	it("attaches core-captured headers when missing or replacing captured:false, and preserves extension captured:true", () => {
		const corePending = pickCapturedProviderResponse({
			status: 200,
			headers: { "x-request-id": "00000-core" },
		});

		const missing: any = { role: "assistant" };
		attachCapturedProviderResponse(missing, corePending);
		expect(missing.providerResponse).toEqual(corePending);

		const idleSkipped: any = { role: "assistant", providerResponse: { captured: false, headers: {} } };
		attachCapturedProviderResponse(idleSkipped, corePending);
		expect(idleSkipped.providerResponse).toEqual(corePending);

		const extensionCaptured: any = {
			role: "assistant",
			providerResponse: { captured: true, status: 200, headers: { "x-custom": "1" } },
		};
		attachCapturedProviderResponse(extensionCaptured, corePending);
		expect(extensionCaptured.providerResponse).toEqual({
			captured: true,
			status: 200,
			headers: { "x-custom": "1" },
		});
	});

	it("persists attribution and providerResponse on usage, compaction, and branch_summary entries", () => {
		const sm = SessionManager.inMemory();
		const pr = pickCapturedProviderResponse({ status: 200, headers: { "x-request-id": "00000-summary" } });

		const usageEntry = sm.appendUsage("recap", "github-copilot", "mai-code-2-flash", sampleUsage, "shown", {
			advanceLeaf: false,
			api: "openai-completions",
			responseId: "resp-recap",
			providerResponse: pr,
		});
		expect(usageEntry.api).toBe("openai-completions");
		expect(usageEntry.responseId).toBe("resp-recap");
		expect(usageEntry.providerResponse).toEqual(pr);

		const compId = sm.appendCompaction("summary", null, 5000, undefined, false, sampleUsage, undefined, {
			provider: "github-copilot",
			model: "claude-haiku-5-5",
			api: "anthropic-messages",
			responseId: "resp-comp",
			providerResponse: pr,
		});
		const compEntry = sm.getEntry(compId) as any;
		expect(compEntry.provider).toBe("github-copilot");
		expect(compEntry.model).toBe("claude-haiku-5-5");
		expect(compEntry.api).toBe("anthropic-messages");
		expect(compEntry.responseId).toBe("resp-comp");
		expect(compEntry.providerResponse).toEqual(pr);

		const branchId = sm.branchWithSummary(compId, "branch summary", undefined, false, sampleUsage, {
			provider: "github-copilot",
			model: "claude-haiku-5-5",
			api: "anthropic-messages",
			responseId: "resp-branch",
			providerResponse: pr,
		});
		const branchEntry = sm.getEntry(branchId) as any;
		expect(branchEntry.provider).toBe("github-copilot");
		expect(branchEntry.model).toBe("claude-haiku-5-5");
		expect(branchEntry.api).toBe("anthropic-messages");
		expect(branchEntry.responseId).toBe("resp-branch");
		expect(branchEntry.providerResponse).toEqual(pr);
	});
});
