import assert from "node:assert/strict";
import { test } from "node:test";
import { progressClockLabel, progressLiveness, projectedActivityName } from "../../src/tui/progress-clocks.ts";

test("the liveness cell reads one age since real progress and one name", () => {
	// A native request start, a generation delta/result and a tool event advance the age; heartbeats,
	// watchdog receipts and general activity never do.
	assert.deepEqual(progressLiveness({ nativeProgress: { lastRequestAt: 1000, currentRequestAt: 1000, phase: "waiting", lastProgressAt: 1000 } }, 11_000), { name: "waiting", ageMs: 10_000 });
	assert.deepEqual(progressLiveness({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000, phase: "quiet" } }, 11_000), { name: "quiet", ageMs: 2_000 });
	assert.deepEqual(progressLiveness({ currentTool: "read", currentToolStartedAt: 8_000, nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000 } }, 11_000), { name: "reading", ageMs: 2_000 });
	assert.deepEqual(progressLiveness({ currentTool: "grep", lastActivityAt: 10_500 }, 11_000), { name: "searching" }, "general activity is not progress");
	assert.equal(progressLiveness({}, 11_000), undefined, "no activity and no age is an empty cell");
});

test("the liveness cell names an unaliased tool, freezes a recorded age and refuses a future one", () => {
	assert.deepEqual(progressLiveness({ currentTool: "mcp__chrome_devtools__navigate" }, 11_000), { name: "mcp__chrome_devtools__navigate" });
	assert.deepEqual(progressLiveness({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000 }, currentTool: "bash" }, 99_000, false, 11_000), { name: "bash", ageMs: 2_000 });
	assert.equal(progressLiveness({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000 } }, 11_000, false), undefined, "a terminal row with no end has no age to freeze");
	assert.deepEqual(progressLiveness({ nativeProgress: { lastRequestAt: 12_000, currentRequestAt: 12_000, phase: "waiting", lastProgressAt: 12_000 } }, 11_000), { name: "waiting" }, "a future progress stamp is unknown, never negative");
	assert.deepEqual(progressLiveness({ nativeProgress: { lastRequestAt: 10_400, currentRequestAt: 10_400, phase: "waiting", lastProgressAt: 10_400 } }, 10_000, true, undefined, 1000), { name: "waiting", ageMs: 0 }, "an observation inside the snapped second is not dropped");
});

test("a projected activity label names its tool and nothing else", () => {
	assert.equal(projectedActivityName("tool bash"), "bash");
	assert.equal(projectedActivityName("tool read"), "reading");
	assert.equal(projectedActivityName("3 turns"), undefined);
	assert.equal(projectedActivityName(undefined), undefined);
});

test("model waiting and streaming clocks use the logical request start and persist after result", () => {
	const nativeProgress = { lastRequestAt: 1000, currentRequestAt: 1000, phase: "waiting" as const, lastProgressAt: 1000 };
	assert.equal(progressClockLabel({ nativeProgress }, 11000), "model waiting 00:10 · request 10s ago · progress 10s ago");
	assert.equal(progressClockLabel({ nativeProgress: { ...nativeProgress, phase: "streaming", lastProgressAt: 9000 }, lastActivityAt: 10999 }, 11000), "model streaming 00:10 · request 10s ago · progress  2s ago");
	assert.equal(progressClockLabel({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000 }, currentTool: "bash", currentToolStartedAt: 8000 }, 11000), "tool bash waiting 00:03 · request 10s ago · progress  2s ago");
	assert.equal(progressClockLabel({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000, phase: "quiet" } }, 11000), "quiet · request 10s ago · progress  2s ago");
	assert.equal(progressClockLabel({ nativeProgress: { lastRequestAt: 1000, lastProgressAt: 9000 } }, 99000, false, 11000), "request 10s left · progress  2s left");
});

test("observed tool time is independent of output activity", () => {
	assert.equal(progressClockLabel({ currentTool: "bash", currentToolStartedAt: 1000, lastActivityAt: 9000 }, 11000), "tool bash waiting 00:10 · observed  2s ago");
});

test("quiet is not inferred stuck or model-request idle", () => {
	assert.equal(progressClockLabel({ lastActivityAt: 1000 }, 11000), "observed 10s ago");
	assert.equal(progressClockLabel({}, 11000), undefined);
	assert.equal(progressClockLabel({ currentTool: "bash" }, 11000), "tool bash waiting --:--");
});

test("invalid and future clocks remain unknown", () => {
	assert.equal(progressClockLabel({ currentTool: "read", currentToolStartedAt: 12000, lastActivityAt: NaN }, 11000), "tool read waiting --:--");
});

test("terminal clocks freeze at recorded end, missing end is unknown", () => {
	assert.equal(progressClockLabel({ lastActivityAt: 1000 }, 11000, false, 4000), "observed  3s left");
	assert.equal(progressClockLabel({ lastActivityAt: 1000 }, 11000, false), undefined);
});

test("running activity clocks keep the roster's fixed width as they grow", () => {
	assert.equal(progressClockLabel({ currentTool: "bash", currentToolStartedAt: 1000 }, 171_000), "tool bash waiting 02:50");
	assert.equal(progressClockLabel({ currentTool: "bash", currentToolStartedAt: 1000 }, 10_000), "tool bash waiting 00:09");
	assert.match(progressClockLabel({ nativeProgress: { lastRequestAt: 1000, currentRequestAt: 1000, phase: "waiting" } }, 3_901_000) ?? "", /^model waiting 1h05m · request /);
	assert.equal(progressClockLabel({ currentTool: "bash" }, 11000), "tool bash waiting --:--");
	// Relative ages stay readable words, not clocks ("06:20 ago" reads badly).
	assert.equal(progressClockLabel({ lastActivityAt: 1000 }, 171_000), "observed  2m ago");
});
