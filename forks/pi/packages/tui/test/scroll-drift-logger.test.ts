import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { detectScrollDrift, hashScrollLine, type ScrollDriftSnapshot } from "../src/scroll-drift-logger.ts";

describe("detectScrollDrift", () => {
	const lines = Array.from({ length: 40 }, (_, i) => `line-${i}`);

	it("detects an unexpected top-line shift and reports exact topLineOffset", () => {
		const prev: ScrollDriftSnapshot = {
			userScrollSeq: 3,
			scrollTop: 10,
			contentHeight: 40,
			viewportHeight: 15,
			viewportWidth: 100,
			topLineHash: hashScrollLine("line-10"),
		};
		// Simulate 2 lines inserted above scrollTop without anchor compensation.
		const shifted = ["ins-a", "ins-b", ...lines];
		const next: ScrollDriftSnapshot = {
			userScrollSeq: 3,
			scrollTop: 10,
			contentHeight: shifted.length,
			viewportHeight: 15,
			viewportWidth: 100,
			topLineHash: hashScrollLine(shifted[10]),
		};

		const drift = detectScrollDrift(prev, next, 0, (idx) => shifted[idx], shifted.length);
		assert.ok(drift);
		assert.equal(drift.reason, "top_line_shifted");
		assert.equal(drift.topLineFoundAt, 12);
		assert.equal(drift.topLineOffset, 2);
	});

	it("ignores intentional user scrolls and compensated anchor deltas", () => {
		const prev: ScrollDriftSnapshot = {
			userScrollSeq: 3,
			scrollTop: 10,
			contentHeight: 40,
			viewportHeight: 15,
			viewportWidth: 100,
			topLineHash: hashScrollLine("line-10"),
		};
		const userScrolled: ScrollDriftSnapshot = {
			...prev,
			userScrollSeq: 4,
			scrollTop: 15,
			topLineHash: hashScrollLine("line-15"),
		};
		assert.equal(detectScrollDrift(prev, userScrolled, 0, (idx) => lines[idx], lines.length), undefined);

		const compensated: ScrollDriftSnapshot = {
			...prev,
			scrollTop: 12,
			contentHeight: 42,
			topLineHash: hashScrollLine("line-10"),
		};
		assert.equal(detectScrollDrift(prev, compensated, 2, (idx) => lines[idx], lines.length), undefined);
	});
});
