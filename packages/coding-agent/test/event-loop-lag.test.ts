import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
	EVENT_LOOP_LAG_AVG_THRESHOLD_MS,
	EVENT_LOOP_LAG_SAMPLE_MS,
	EVENT_LOOP_LAG_WORST_THRESHOLD_MS,
	type EventLoopLagDetail,
	EventLoopLagMonitor,
	type EventLoopLagSummary,
	formatEventLoopLagWarning,
} from "../src/core/event-loop-lag.ts";

interface Mark {
	event: string;
	detail: EventLoopLagDetail;
}

function harness(start = 0) {
	let now = start;
	const marks: Mark[] = [];
	const warnings: EventLoopLagSummary[] = [];
	const monitor = new EventLoopLagMonitor(
		() => now,
		(event, detail) => marks.push({ event, detail }),
	);
	monitor.onWarning((summary) => warnings.push(summary));
	return {
		monitor,
		marks,
		warnings,
		advance(ms: number) {
			now += ms;
		},
	};
}

function ticks(h: ReturnType<typeof harness>, count: number, gapMs = EVENT_LOOP_LAG_SAMPLE_MS): void {
	for (let i = 0; i < count; i += 1) {
		h.advance(gapMs);
		h.monitor.sample();
	}
}

describe("EventLoopLagMonitor", () => {
	it("measures 20 ms timer drift and records the turn summary", () => {
		const h = harness();
		h.monitor.beginTurn();
		h.monitor.sample(); // baseline, no interval to measure yet
		h.advance(20);
		h.monitor.sample(); // drift 0
		h.advance(45);
		h.monitor.sample(); // drift 25
		h.advance(30);
		h.monitor.sample(); // drift 10
		const summary = h.monitor.endTurn();

		expect(summary?.samples).toBe(3);
		expect(summary?.avgMs).toBeCloseTo((0 + 25 + 10) / 3, 5);
		expect(summary?.worstMs).toBe(25);
		const turn = h.marks.find((mark) => mark.event === "event_loop_turn");
		expect(turn?.detail.samples).toBe(3);
		expect(turn?.detail.warned).toBe(false);

		h.monitor.flush();
		const window = h.marks.find((mark) => mark.event === "event_loop_lag");
		expect(window?.detail.samples).toBe(3);
		expect(window?.detail.avgMs).toBeCloseTo((0 + 25 + 10) / 3, 1);
		expect(window?.detail.worstMs).toBe(25);
	});

	it("records a stall at half a second, with the gap and the drift it implies", () => {
		const h = harness();
		h.monitor.sample();
		h.advance(600);
		h.monitor.sample();

		const stall = h.marks.find((mark) => mark.event === "event_loop_stall");
		expect(stall?.detail.gapMs).toBe(600);
		expect(stall?.detail.lagMs).toBe(580);
	});

	it("does not record a gap under half a second as a stall", () => {
		const h = harness();
		h.monitor.sample();
		h.advance(400);
		h.monitor.sample();

		expect(h.marks.find((mark) => mark.event === "event_loop_stall")).toBeUndefined();
	});

	it("writes one aggregate per five-second window, not one per sample", () => {
		const h = harness();
		h.monitor.sample();
		ticks(h, 250);

		const windows = h.marks.filter((mark) => mark.event === "event_loop_lag");
		expect(windows).toHaveLength(1);
		expect(windows[0].detail.samples).toBe(250);
		expect(windows[0].detail.avgMs).toBe(0);
		expect(windows[0].detail.worstMs).toBe(0);
	});

	it("warns once per turn when the average crosses the threshold", () => {
		const h = harness();
		h.monitor.beginTurn();
		h.monitor.sample();
		// 101 ms drift per tick, well past the 100 ms average threshold.
		ticks(h, 50, EVENT_LOOP_LAG_SAMPLE_MS + EVENT_LOOP_LAG_AVG_THRESHOLD_MS + 1);

		expect(h.warnings).toHaveLength(1);
		expect(h.warnings[0].avgMs).toBeCloseTo(EVENT_LOOP_LAG_AVG_THRESHOLD_MS + 1, 5);
		expect(h.warnings[0].worstMs).toBe(EVENT_LOOP_LAG_AVG_THRESHOLD_MS + 1);

		const summary = h.monitor.endTurn();
		expect(summary?.samples).toBe(50);
		expect(h.warnings).toHaveLength(1);
		const turn = h.marks.find((mark) => mark.event === "event_loop_turn");
		expect(turn?.detail.warned).toBe(true);
		const warning = h.marks.find((mark) => mark.event === "event_loop_lag_warn");
		expect(warning?.detail.avgMs).toBe(EVENT_LOOP_LAG_AVG_THRESHOLD_MS + 1);
	});

	it("warns on one worst stall even when the average stays low", () => {
		const h = harness();
		h.monitor.beginTurn();
		h.monitor.sample();
		ticks(h, 49);
		h.advance(300);
		h.monitor.sample();

		expect(h.warnings).toHaveLength(1);
		expect(h.warnings[0].worstMs).toBe(280);
		expect(h.warnings[0].avgMs).toBeLessThan(EVENT_LOOP_LAG_AVG_THRESHOLD_MS);
	});

	it("stays quiet below both thresholds", () => {
		const h = harness();
		h.monitor.beginTurn();
		h.monitor.sample();
		ticks(h, 100, 60);

		expect(h.warnings).toHaveLength(0);
		const summary = h.monitor.endTurn();
		expect(summary?.worstMs).toBe(40);
	});

	it("arms the warning again for the next turn", () => {
		const h = harness();
		h.monitor.beginTurn();
		h.monitor.sample();
		ticks(h, 20, 200);
		expect(h.warnings).toHaveLength(1);
		h.monitor.endTurn();

		h.monitor.beginTurn();
		h.monitor.sample();
		ticks(h, 20, 200);
		expect(h.warnings).toHaveLength(2);
	});

	it("has no turn to end before one starts", () => {
		const h = harness();
		expect(h.monitor.endTurn()).toBeUndefined();
	});

	it("costs under 1 ms to sample one second", () => {
		let now = 0;
		const monitor = new EventLoopLagMonitor(
			() => now,
			() => {},
		);
		let best = Number.POSITIVE_INFINITY;
		for (let run = 0; run < 5; run += 1) {
			monitor.resetForTests();
			now = run * 100_000;
			const start = performance.now();
			for (let i = 0; i < 50; i += 1) {
				now += EVENT_LOOP_LAG_SAMPLE_MS;
				monitor.sample();
			}
			best = Math.min(best, performance.now() - start);
		}
		expect(best).toBeLessThan(1);
	});
});

describe("formatEventLoopLagWarning", () => {
	it("names both numbers, the sample count and the declared thresholds", () => {
		const text = formatEventLoopLagWarning({
			samples: 42,
			avgMs: 138.4,
			worstMs: 1240.2,
			elapsedMs: 12_000,
		});
		expect(text).toContain("averaged 138 ms");
		expect(text).toContain("peaked at 1240 ms");
		expect(text).toContain("42 samples");
		expect(text).toContain(`${EVENT_LOOP_LAG_AVG_THRESHOLD_MS} ms average`);
		expect(text).toContain(`${EVENT_LOOP_LAG_WORST_THRESHOLD_MS} ms worst`);
	});
});
