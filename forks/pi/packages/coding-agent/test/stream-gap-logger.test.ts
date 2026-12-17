import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type StreamGapRecord, StreamGapTracker } from "../src/core/stream-gap-logger.ts";

describe("StreamGapTracker", () => {
	it("records pauses >= thresholdMs along with the post-gap burst metadata", () => {
		let now = 1000;
		const records: StreamGapRecord[] = [];
		const tracker = new StreamGapTracker({
			thresholdMs: 300,
			burstWindowMs: 50,
			now: () => now,
			onRecord: (r) => records.push(r),
		});

		tracker.beginMessage({ provider: "github-copilot", model: "claude-opus-4.6", api: "anthropic-messages", turnIndex: 75 });
		tracker.observeTextDelta("Hello ");
		now += 40;
		tracker.observeTextDelta("world");
		assert.equal(records.length, 0);

		// Simulate an 850ms upstream SSE pause followed by a 3-delta burst within 12ms.
		now += 850;
		tracker.observeTextDelta(" — rest ");
		now += 5;
		tracker.observeTextDelta("of the ");
		now += 7;
		tracker.observeTextDelta("answer pops in!");
		tracker.endMessage();

		assert.equal(records.length, 1);
		assert.equal(records[0].kind, "inter_delta");
		assert.equal(records[0].provider, "github-copilot");
		assert.equal(records[0].model, "claude-opus-4.6");
		assert.equal(records[0].api, "anthropic-messages");
		assert.equal(records[0].turnIndex, 75);
		assert.equal(records[0].gapMs, 850);
		assert.equal(records[0].burstDeltas, 3);
		assert.equal(records[0].burstChars, " — rest of the answer pops in!".length);
		assert.equal(records[0].burstSpanMs, 12);
		assert.equal(records[0].textCharsBefore, "Hello world".length);
		assert.equal(records[0].textCharsAfter, "Hello world — rest of the answer pops in!".length);
	});

	it("ignores short gaps below thresholdMs", () => {
		let now = 0;
		const records: StreamGapRecord[] = [];
		const tracker = new StreamGapTracker({
			thresholdMs: 300,
			now: () => now,
			onRecord: (r) => records.push(r),
		});

		tracker.beginMessage({ provider: "anthropic", model: "claude-sonnet-4", api: "anthropic-messages", turnIndex: 1 });
		for (let i = 0; i < 10; i++) {
			now += 50;
			tracker.observeTextDelta("tok ");
		}
		tracker.endMessage();
		assert.equal(records.length, 0);
	});
});
