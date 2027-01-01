import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { combineRestoredUnsentQueueText } from "../src/modes/rpc/rpc-mode.ts";

describe("combineRestoredUnsentQueueText", () => {
	it("returns only restored messages when current editor text is empty or whitespace", () => {
		assert.equal(combineRestoredUnsentQueueText(["steer 1", "follow 2"], ""), "steer 1\n\nfollow 2");
		assert.equal(combineRestoredUnsentQueueText(["steer 1"], "   \n  "), "steer 1");
	});

	it("preserves and appends existing editor text after restored queued messages", () => {
		assert.equal(
			combineRestoredUnsentQueueText(["steer 1", "follow 2"], "draft in editor"),
			"steer 1\n\nfollow 2\n\ndraft in editor",
		);
	});
});
