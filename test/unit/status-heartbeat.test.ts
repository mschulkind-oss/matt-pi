import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startStatusHeartbeat, STATUS_HEARTBEAT_MS, STATUS_HEARTBEAT_STALE_MS } from "../../src/runs/shared/status-heartbeat.ts";

function fakeTimers() {
	const timers: Array<{ run: () => void; ms: number; cleared: boolean; unrefed: boolean }> = [];
	return {
		timers,
		setInterval: (run: () => void, ms: number) => {
			const timer = { run, ms, cleared: false, unrefed: false };
			timers.push(timer);
			return { unref() { timer.unrefed = true; }, timer };
		},
		clearInterval: (handle: unknown) => { (handle as { timer: { cleared: boolean } }).timer.cleared = true; },
	};
}

describe("status heartbeat", () => {
	it("beats about every 15 s and is judged stale only after several missed beats", () => {
		assert.equal(STATUS_HEARTBEAT_MS, 15_000);
		assert.ok(STATUS_HEARTBEAT_STALE_MS >= 3 * STATUS_HEARTBEAT_MS);
	});

	it("writes the current time on each tick while active, unref'd, and stops for good when inactive", () => {
		const fake = fakeTimers();
		const beats: number[] = [];
		let active = true, now = 1_000;
		const stop = startStatusHeartbeat({ isActive: () => active, beat: (at) => beats.push(at), now: () => now, timers: fake });
		assert.equal(fake.timers.length, 1);
		const timer = fake.timers[0]!;
		assert.equal(timer.ms, STATUS_HEARTBEAT_MS);
		assert.equal(timer.unrefed, true, "a heartbeat never keeps the runner alive");
		assert.deepEqual(beats, [], "the first beat waits one interval");
		timer.run(); now = 16_000; timer.run();
		assert.deepEqual(beats, [1_000, 16_000]);
		active = false;
		timer.run();
		assert.deepEqual(beats, [1_000, 16_000], "no beat once the run is no longer active");
		assert.equal(timer.cleared, true);
		stop();
	});

	it("stops when asked and survives a failing write", () => {
		const fake = fakeTimers();
		let calls = 0;
		const stop = startStatusHeartbeat({ intervalMs: 50, isActive: () => true, beat: () => { calls++; throw new Error("disk full"); }, timers: fake });
		const timer = fake.timers[0]!;
		assert.equal(timer.ms, 50);
		assert.doesNotThrow(() => timer.run());
		assert.equal(calls, 1);
		stop();
		assert.equal(timer.cleared, true);
	});
});
