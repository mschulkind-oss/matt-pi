import assert from "node:assert/strict";
import { test } from "node:test";
import { observeNativeProgress, parseNativeProgress } from "../../src/runs/shared/native-progress-clock.ts";

test("logical request timestamp survives streaming, output and heartbeat observations", () => {
	const start = observeNativeProgress(undefined, { type: "request_start", timestamp: 1000 }, 1100);
	assert.deepEqual(start, { lastRequestAt: 1000, currentRequestAt: 1000, phase: "waiting", lastProgressAt: 1000 });
	const streaming = observeNativeProgress(start, { type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta" } }, 2000);
	assert.equal(streaming?.phase, "streaming");
	assert.equal(streaming?.currentRequestAt, 1000);
	assert.equal(streaming?.lastProgressAt, 2000);
	assert.deepEqual(observeNativeProgress(streaming, { type: "child_watchdog_status" }, 3000), streaming);
	const ended = observeNativeProgress(streaming, { type: "message_end", message: { role: "assistant" } }, 4000);
	assert.equal(ended?.currentRequestAt, undefined);
	assert.equal(ended?.lastRequestAt, 1000);
	assert.equal(ended?.phase, "quiet");
	const tool = observeNativeProgress(ended, { type: "tool_execution_update" }, 5000);
	assert.equal(tool?.lastProgressAt, 5000);
	assert.equal(tool?.lastRequestAt, 1000);
});

test("settlement/error clears current request; resumed request is a new logical request", () => {
	const start = observeNativeProgress(undefined, { type: "request_start", timestamp: 0 }, 1);
	for (const type of ["agent_end", "agent_settled"]) {
		const end = observeNativeProgress(start, { type }, 20);
		assert.equal(end?.currentRequestAt, undefined);
		assert.equal(end?.lastRequestAt, 0);
		assert.equal(observeNativeProgress(end, { type: "request_start", timestamp: 40 }, 50)?.currentRequestAt, 40);
	}
});

test("missing/invalid native timestamps and historical producers remain unknown", () => {
	for (const timestamp of [undefined, NaN, -1, Infinity, 100]) {
		assert.equal(observeNativeProgress(undefined, { type: "request_start", timestamp }, 50), undefined);
	}
	assert.equal(observeNativeProgress(undefined, { type: "message_start", message: { role: "assistant" } }, 50), undefined);
	assert.equal(parseNativeProgress(undefined), undefined);
	assert.equal(parseNativeProgress({ lastRequestAt: "1000" }), undefined);
	assert.deepEqual(parseNativeProgress({ lastRequestAt: 1000, currentRequestAt: 1000, phase: "streaming", lastProgressAt: 2000 }), { lastRequestAt: 1000, currentRequestAt: 1000, phase: "streaming", lastProgressAt: 2000 });
});
