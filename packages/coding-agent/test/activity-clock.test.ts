import { expect, test } from "vitest";
import { ActivityTimeline, validClock } from "../src/core/activity-timeline.ts";
import { formatActivityClock } from "../src/modes/interactive/components/activity-row.ts";

const at = (h: number, m: number, s: number) => new Date(2026, 9, 8, h, m, s).getTime();

test("formatActivityClock renders a fixed 11-cell local clock with AM/PM", () => {
	expect(formatActivityClock(at(0, 0, 5))).toBe("12:00:05 AM");
	expect(formatActivityClock(at(12, 0, 0))).toBe("12:00:00 PM");
	expect(formatActivityClock(at(9, 42, 17))).toBe("09:42:17 AM");
	expect(formatActivityClock(at(23, 59, 59))).toBe("11:59:59 PM");
	expect(formatActivityClock(at(13, 5, 9))).toBe("01:05:09 PM");
	for (const ms of [at(0, 0, 5), at(12, 0, 0), at(9, 42, 17), at(13, 5, 9)])
		expect(formatActivityClock(ms)).toHaveLength(11);
});

test("formatActivityClock returns an empty string for invalid input", () => {
	expect(formatActivityClock(Number.NaN)).toBe("");
	expect(formatActivityClock(Number.POSITIVE_INFINITY)).toBe("");
});

test("validClock accepts only finite positive safe integers-as-times", () => {
	expect(validClock(at(9, 0, 0))).toBe(at(9, 0, 0));
	expect(validClock(0)).toBeUndefined();
	expect(validClock(-5)).toBeUndefined();
	expect(validClock(Number.NaN)).toBeUndefined();
	expect(validClock(Number.POSITIVE_INFINITY)).toBeUndefined();
	expect(validClock(Number.MAX_SAFE_INTEGER + 2)).toBeUndefined();
	expect(validClock("123")).toBeUndefined();
	expect(validClock(undefined)).toBeUndefined();
});

test("sequential steps chain: each start is the previous step's last result", () => {
	const t = new ActivityTimeline();
	const d0 = at(9, 0, 0);
	const r1 = at(9, 0, 4);
	const r2 = at(9, 0, 9);
	const r3 = at(9, 0, 15);
	expect(t.startStep(d0)).toBe(d0);
	t.recordResult(r1);
	t.endAssistant("toolUse");
	const s2 = t.startStep(at(9, 0, 4) + 200) ?? Number.NaN;
	expect(s2).toBe(r1);
	t.recordResult(r2);
	t.endAssistant("toolUse");
	const s3 = t.startStep(r2 + 100) ?? Number.NaN;
	expect(s3).toBe(r2);
	t.recordResult(r3);
	t.endAssistant("toolUse");
	// Additive property: the per-step durations tile the whole active interval.
	const sum = r1 - d0 + (r2 - s2) + (r3 - s3);
	expect(sum).toBe(r3 - d0);
});

test("parallel calls in one step share a start, and the next step starts at the latest end", () => {
	const t = new ActivityTimeline();
	const d = at(10, 0, 0);
	const shared = t.startStep(d);
	t.recordResult(at(10, 0, 3));
	t.recordResult(at(10, 0, 5));
	t.recordResult(at(10, 0, 4));
	t.endAssistant("toolUse");
	expect(shared).toBe(d);
	expect(t.startStep(at(10, 0, 6))).toBe(at(10, 0, 5));
});

test("a user message resets the boundary so human time is never charged", () => {
	const t = new ActivityTimeline();
	t.startStep(at(11, 0, 0));
	t.recordResult(at(11, 0, 2));
	t.endAssistant("toolUse");
	t.reset();
	expect(t.startStep(at(11, 30, 0))).toBe(at(11, 30, 0));
});

test("a terminal stop reason ends the run and resets", () => {
	const t = new ActivityTimeline();
	t.startStep(at(12, 0, 0));
	t.recordResult(at(12, 0, 2));
	t.endAssistant("stop");
	expect(t.startStep(at(12, 5, 0))).toBe(at(12, 5, 0));
});

test("a toolUse step with no results leaves the next request at its own dispatch", () => {
	const t = new ActivityTimeline();
	t.startStep(at(13, 0, 0));
	t.endAssistant("toolUse");
	expect(t.startStep(at(13, 0, 40))).toBe(at(13, 0, 40));
});

test("a boundary later than the dispatch falls back to the dispatch (no negative intervals)", () => {
	const t = new ActivityTimeline();
	t.startStep(at(14, 0, 0));
	t.recordResult(at(14, 0, 30));
	t.endAssistant("toolUse");
	expect(t.startStep(at(14, 0, 10))).toBe(at(14, 0, 10));
});

test("an invalid dispatch with no boundary yields undefined", () => {
	const t = new ActivityTimeline();
	expect(t.startStep(undefined)).toBeUndefined();
	expect(t.startStep(Number.NaN)).toBeUndefined();
});

test("an invalid dispatch keeps an existing boundary", () => {
	const t = new ActivityTimeline();
	t.startStep(at(15, 0, 0));
	t.recordResult(at(15, 0, 2));
	t.endAssistant("toolUse");
	expect(t.startStep(undefined)).toBe(at(15, 0, 2));
});
