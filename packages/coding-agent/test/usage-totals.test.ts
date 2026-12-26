import type { Usage } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { combineUsage, hasReportedUsage } from "../src/core/usage-totals.ts";

function usage(total: number, totalFromProvider?: boolean): Usage {
	return {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total,
			...(totalFromProvider === undefined ? {} : { totalFromProvider }),
		},
	};
}

describe("combineUsage", () => {
	it("marks the combined total as provider-reported only when both totals are", () => {
		expect(combineUsage(usage(1, true), usage(2, true)).cost).toMatchObject({ total: 3, totalFromProvider: true });
		expect(combineUsage(usage(1, true), usage(2)).cost.totalFromProvider).toBe(false);
		expect(combineUsage(usage(1), usage(2, true)).cost.totalFromProvider).toBe(false);
		expect(combineUsage(usage(1), usage(2)).cost.totalFromProvider).toBe(false);
	});

	it("sums image output tokens when either side reports them", () => {
		expect(combineUsage({ ...usage(1), imageOutput: 3 }, usage(2)).imageOutput).toBe(3);
		expect(combineUsage({ ...usage(1), imageOutput: 3 }, { ...usage(2), imageOutput: 4 }).imageOutput).toBe(7);
		expect(combineUsage(usage(1), usage(2)).imageOutput).toBeUndefined();
	});
});

const zero: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("hasReportedUsage", () => {
	it("is false for absent or all-zero usage without a provider object", () => {
		expect(hasReportedUsage(undefined)).toBe(false);
		expect(hasReportedUsage(zero)).toBe(false);
	});

	it("is true for a reported zero, identified by a provider usage object", () => {
		expect(hasReportedUsage({ ...zero, provider: {} })).toBe(true);
	});

	it("is true when any count or cost is non-zero", () => {
		expect(hasReportedUsage({ ...zero, output: 3 })).toBe(true);
		expect(hasReportedUsage({ ...zero, cost: { ...zero.cost, total: 0.001 } })).toBe(true);
	});
});
