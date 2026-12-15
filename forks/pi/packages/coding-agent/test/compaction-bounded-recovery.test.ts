import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	attachSummaryUsage,
	getSummaryUsage,
	SummaryRequestBudget,
	summarizeBounded,
} from "../src/core/compaction/summary-recovery.ts";

const response = (text: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
	({
		content: [{ type: "text", text }],
		stopReason,
	}) as AssistantMessage;
const prompt = (source: string, previous?: string, concise?: boolean) =>
	`${concise ? "CONCISE" : "NORMAL"}\nPREVIOUS:${previous ?? ""}\nSOURCE:${source}`;

describe("bounded summary recovery", () => {
	it("covers complete chronological observations, including explicit giant fragments and tails", async () => {
		const observations = ["first observation", `GIANT${"x".repeat(700)}LAST FACT`, "last observation"];
		const seen: string[] = [];
		const budget = new SummaryRequestBudget(16);
		const result = await summarizeBounded({
			observations,
			previousSummary: "prior checkpoint",
			prompt,
			budget,
			fits: (text) => text.length <= 300,
			call: async (text) => {
				budget.take();
				seen.push(text);
				return response("complete rolling checkpoint");
			},
		});
		expect(result.text).toBe("complete rolling checkpoint");
		expect(result.recovery.mode).toBe("refine");
		for (let i = 0; i < observations.length; i++) {
			const fragments = result.recovery.fragments.filter((fragment) => fragment.observation === i);
			expect(fragments.map((fragment) => observations[i].slice(fragment.start, fragment.end)).join("")).toBe(
				observations[i],
			);
		}
		expect(seen[0]).toContain("prior checkpoint");
		expect(seen.at(-1)).toContain("last observation");
		expect(seen.every((text) => text.length <= 300)).toBe(true);
		expect(seen.some((text) => text.includes("LAST FACT"))).toBe(true);
	});
	it("retries an incomplete summary with a concise contract, never persisting the partial text", async () => {
		const budget = new SummaryRequestBudget(4);
		const seen: string[] = [];
		const result = await summarizeBounded({
			observations: ["source"],
			prompt,
			budget,
			fits: () => true,
			call: async (text) => {
				budget.take();
				seen.push(text);
				return seen.length === 1 ? response("PARTIAL", "length") : response("complete");
			},
		});
		expect(result.text).toBe("complete");
		expect(result.recovery.mode).toBe("concise");
		expect(seen[1]).toContain("CONCISE");
		expect(seen[1]).not.toContain("PARTIAL");
	});
	it.each(["pending", "deferred"] as const)(
		"refuses a nonterminal %s response as a checkpoint",
		async (stopReason) => {
			const budget = new SummaryRequestBudget(3);
			await expect(
				summarizeBounded({
					observations: ["unresolved new fact"],
					previousSummary: "recoverable prior checkpoint",
					prompt,
					budget,
					fits: () => true,
					call: async () => {
						budget.take();
						return response("PARTIAL text, not a completed checkpoint", stopReason);
					},
				}),
			).rejects.toThrow(/did not complete/i);
			expect(budget.used).toBe(1);
		},
	);

	it("has a single request budget covering recovery and all calls", async () => {
		const budget = new SummaryRequestBudget(3);
		let calls = 0;
		await expect(
			summarizeBounded({
				observations: ["source"],
				prompt,
				budget,
				fits: () => true,
				call: async () => {
					budget.take();
					calls++;
					return response("partial", "length");
				},
			}),
		).rejects.toThrow(/budget.*exhausted/i);
		expect(calls).toBe(3);
	});
	it("aborts immediately rather than retrying partial text", async () => {
		const controller = new AbortController();
		const budget = new SummaryRequestBudget(8);
		let calls = 0;
		await expect(
			summarizeBounded({
				observations: ["source"],
				prompt,
				budget,
				signal: controller.signal,
				fits: () => true,
				call: async () => {
					budget.take();
					calls++;
					controller.abort();
					return response("partial", "aborted");
				},
			}),
		).rejects.toThrow();
		expect(calls).toBe(1);
	});
	it("groups complete neighboring observations rather than spending one request per small message", async () => {
		const observations = Array.from({ length: 30 }, (_, index) => `observation ${index}: unresolved fact`);
		const budget = new SummaryRequestBudget(16);
		const result = await summarizeBounded({
			observations,
			prompt,
			budget,
			fits: (text) => text.length <= 400,
			call: async () => {
				budget.take();
				return response("rolling checkpoint");
			},
		});
		expect(result.recovery.fragments).toHaveLength(30);
		expect(budget.used).toBeLessThan(16);
		expect(
			result.recovery.fragments.every(
				(fragment) => fragment.start === 0 && fragment.end === observations[fragment.observation].length,
			),
		).toBe(true);
	});

	it("does not substitute an old checkpoint when every new response is incomplete", async () => {
		const budget = new SummaryRequestBudget(8);
		await expect(
			summarizeBounded({
				observations: [],
				previousSummary: "OLD",
				prompt,
				budget,
				fits: () => true,
				call: async () => {
					budget.take();
					return response("partial", "length");
				},
			}),
		).rejects.toThrow(/no complete checkpoint/i);
	});

	it("recovers from provider-reported input overflow without retrying authentication failures", async () => {
		const budget = new SummaryRequestBudget(8);
		let calls = 0;
		const result = await summarizeBounded({
			observations: ["complete source"],
			prompt,
			budget,
			fits: () => true,
			call: async () => {
				budget.take();
				calls++;
				return calls <= 2
					? { ...response("", "error"), errorMessage: "maximum context length exceeded" }
					: response("complete");
			},
		});
		expect(result.recovery.mode).toBe("refine");
		expect(calls).toBe(3);
		const authBudget = new SummaryRequestBudget(8);
		await expect(
			summarizeBounded({
				observations: ["source"],
				prompt,
				budget: authBudget,
				fits: () => true,
				call: async () => {
					authBudget.take();
					return { ...response("", "error"), errorMessage: "invalid API key" };
				},
			}),
		).rejects.toThrow(/invalid API key/);
		expect(authBudget.used).toBe(1);
	});

	it("fails visibly when the previous checkpoint and contract cannot fit without discarding them", async () => {
		let calls = 0;
		await expect(
			summarizeBounded({
				observations: ["source"],
				previousSummary: "previous",
				prompt,
				budget: new SummaryRequestBudget(8),
				fits: () => false,
				call: async () => {
					calls++;
					return response("complete");
				},
			}),
		).rejects.toThrow(/fit/i);
		expect(calls).toBe(0);
	});
});

describe("summary usage facts", () => {
	const zero = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const paid = { ...zero, input: 4, output: 2, totalTokens: 6, cost: { ...zero.cost, total: 0.01 } };

	it("marks the budget reported only after paid usage is recorded", () => {
		const budget = new SummaryRequestBudget(4);
		budget.record(zero);
		expect(budget.reported).toBe(false);
		budget.record(paid);
		expect(budget.reported).toBe(true);
	});

	it("attaches usage to an error only when the provider reported it", () => {
		const budget = new SummaryRequestBudget(4);
		budget.take();
		budget.record(paid);
		const error = new Error("boom");
		expect(attachSummaryUsage(error, budget)).toBe(error);
		expect(getSummaryUsage(error)).toEqual({ usage: paid, requests: 1 });

		const silent = new SummaryRequestBudget(4);
		silent.take();
		silent.record(zero);
		const silentError = new Error("silent");
		attachSummaryUsage(silentError, silent);
		expect(getSummaryUsage(silentError)).toBeUndefined();
	});

	it("wraps non-object throws in an Error that carries the usage", () => {
		const budget = new SummaryRequestBudget(4);
		budget.take();
		budget.record(paid);
		const wrapped = attachSummaryUsage("plain string", budget);
		expect(wrapped).toBeInstanceOf(Error);
		expect((wrapped as Error).message).toBe("plain string");
		expect(getSummaryUsage(wrapped)?.usage).toEqual(paid);
	});
});
