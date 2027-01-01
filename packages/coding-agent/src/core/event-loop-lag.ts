/**
 * Continuous event-loop lag measurement.
 *
 * A 20 ms repeating timer measures its own drift: the wall time between ticks
 * minus the interval. That is the same "20 ms timer drift" measurement the
 * detached profiler uses, so a number here and a number from the profiler mean
 * the same thing. Sampling is 50 ticks a second of arithmetic with no I/O and
 * no allocation; the perf log receives one aggregate per window and one per
 * turn, never a line per tick.
 *
 * A turn is one agent run, `agent_start` through `agent_settled`. It warns at
 * most once, as soon as its average or worst lag crosses the declared
 * thresholds, so a render or I/O regression is named with numbers instead of
 * being reported as "frozen". The turn's summary is recorded when it settles.
 */

/** Sampling cadence: one drift measurement every 20 ms. */
export const EVENT_LOOP_LAG_SAMPLE_MS = 20;
/** A turn whose average drift reaches this is laggy enough to name. */
export const EVENT_LOOP_LAG_AVG_THRESHOLD_MS = 100;
/** One stall this long is enough to name the turn, however brief it was. */
export const EVENT_LOOP_LAG_WORST_THRESHOLD_MS = 250;
/**
 * A tick gap this long is a stall. Half a second is the bar a session's startup work is
 * held to: below it a pause is a frame or two, above it the user notices. The profiler's
 * own stall event keeps its one-second floor, so a number here and a number there are
 * not the same measurement.
 */
export const EVENT_LOOP_STALL_MS = 500;
/** Perf-log window: one aggregate line every five seconds. */
const EVENT_LOOP_LAG_WINDOW_MS = 5000;
/** How often a running turn is checked against the thresholds. */
const EVENT_LOOP_LAG_CHECK_MS = 1000;

export interface EventLoopLagSummary {
	samples: number;
	avgMs: number;
	worstMs: number;
	elapsedMs: number;
}

export type EventLoopLagDetail = Record<string, number | boolean>;
export type EventLoopLagMark = (event: string, detail: EventLoopLagDetail) => void;
export type EventLoopLagWarningListener = (summary: EventLoopLagSummary) => void;

interface Accumulator {
	samples: number;
	totalMs: number;
	worstMs: number;
	startedAt: number;
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function summaryOf(accumulator: Accumulator, now: number): EventLoopLagSummary {
	return {
		samples: accumulator.samples,
		avgMs: accumulator.samples === 0 ? 0 : accumulator.totalMs / accumulator.samples,
		worstMs: accumulator.worstMs,
		elapsedMs: Math.max(0, now - accumulator.startedAt),
	};
}

function detailOf(summary: EventLoopLagSummary): EventLoopLagDetail {
	return {
		samples: summary.samples,
		avgMs: round1(summary.avgMs),
		worstMs: round1(summary.worstMs),
		elapsedMs: round1(summary.elapsedMs),
	};
}

/** The warning text: both numbers, the thresholds, and what they mean. */
export function formatEventLoopLagWarning(summary: EventLoopLagSummary): string {
	return (
		`Event loop lag averaged ${Math.round(summary.avgMs)} ms and peaked at ${Math.round(summary.worstMs)} ms ` +
		`over ${summary.samples} samples this turn (thresholds ${EVENT_LOOP_LAG_AVG_THRESHOLD_MS} ms average / ` +
		`${EVENT_LOOP_LAG_WORST_THRESHOLD_MS} ms worst). A render or I/O path is blocking the UI thread.`
	);
}

export class EventLoopLagMonitor {
	private lastTick: number | undefined;
	private window: Accumulator | undefined;
	private nextWindowAt = 0;
	private turn: Accumulator | undefined;
	private turnWarned = false;
	private nextCheckAt = 0;
	private readonly listeners = new Set<EventLoopLagWarningListener>();
	private readonly now: () => number;
	private readonly mark: EventLoopLagMark;

	constructor(now: () => number, mark: EventLoopLagMark) {
		this.now = now;
		this.mark = mark;
	}

	/** One timer tick. O(1); I/O only on a stall, a window boundary or a warning. */
	sample(): void {
		const now = this.now();
		const last = this.lastTick;
		this.lastTick = now;
		if (last === undefined) {
			this.window = this.accumulator(now);
			this.nextWindowAt = now + EVENT_LOOP_LAG_WINDOW_MS;
			return;
		}
		const gap = now - last;
		if (gap < 0) return;
		const lag = Math.max(0, gap - EVENT_LOOP_LAG_SAMPLE_MS);
		if (!this.window) {
			this.window = this.accumulator(now);
			this.nextWindowAt = now + EVENT_LOOP_LAG_WINDOW_MS;
		}
		this.add(this.window, lag);
		if (this.turn) this.add(this.turn, lag);
		if (gap >= EVENT_LOOP_STALL_MS) {
			this.mark("event_loop_stall", { gapMs: round1(gap), lagMs: round1(lag) });
		}
		if (now >= this.nextWindowAt) this.flushWindow(now);
		if (this.turn && now >= this.nextCheckAt) {
			this.nextCheckAt = now + EVENT_LOOP_LAG_CHECK_MS;
			this.warnIfNeeded(now);
		}
	}

	/** Start a turn. A second call without an end replaces the first. */
	beginTurn(): void {
		const now = this.now();
		this.turn = this.accumulator(now);
		this.turnWarned = false;
		this.nextCheckAt = now + EVENT_LOOP_LAG_CHECK_MS;
	}

	/** Finish the turn: warn if the thresholds are crossed, then record the summary. */
	endTurn(): EventLoopLagSummary | undefined {
		const turn = this.turn;
		if (!turn) return undefined;
		const now = this.now();
		this.warnIfNeeded(now);
		const summary = summaryOf(turn, now);
		if (summary.samples > 0) {
			this.mark("event_loop_turn", { ...detailOf(summary), warned: this.turnWarned });
		}
		this.turn = undefined;
		return summary;
	}

	/** Record the partial window, so a short session still leaves lag evidence. */
	flush(): void {
		this.flushWindow(this.now());
	}

	onWarning(listener: EventLoopLagWarningListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	resetForTests(): void {
		this.lastTick = undefined;
		this.window = undefined;
		this.nextWindowAt = 0;
		this.turn = undefined;
		this.turnWarned = false;
		this.nextCheckAt = 0;
		this.listeners.clear();
	}

	private accumulator(now: number): Accumulator {
		return { samples: 0, totalMs: 0, worstMs: 0, startedAt: now };
	}

	private add(accumulator: Accumulator, lag: number): void {
		accumulator.samples += 1;
		accumulator.totalMs += lag;
		if (lag > accumulator.worstMs) accumulator.worstMs = lag;
	}

	private flushWindow(now: number): void {
		const window = this.window;
		if (window && window.samples > 0) {
			this.mark("event_loop_lag", {
				samples: window.samples,
				avgMs: round1(window.totalMs / window.samples),
				worstMs: round1(window.worstMs),
				windowMs: round1(now - window.startedAt),
			});
		}
		this.window = this.accumulator(now);
		this.nextWindowAt = now + EVENT_LOOP_LAG_WINDOW_MS;
	}

	private warnIfNeeded(now: number): void {
		const turn = this.turn;
		if (!turn || this.turnWarned || turn.samples === 0) return;
		const summary = summaryOf(turn, now);
		if (summary.avgMs <= EVENT_LOOP_LAG_AVG_THRESHOLD_MS && summary.worstMs <= EVENT_LOOP_LAG_WORST_THRESHOLD_MS) {
			return;
		}
		this.turnWarned = true;
		this.mark("event_loop_lag_warn", detailOf(summary));
		for (const listener of this.listeners) {
			try {
				listener(summary);
			} catch {}
		}
	}
}
