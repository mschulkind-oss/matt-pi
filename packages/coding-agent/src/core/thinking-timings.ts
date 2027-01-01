import { validClock } from "./activity-timeline.ts";

/**
 * Per-content-part thinking clocks recorded while a response streams and persisted
 * with the assistant message, so a rebuilt session reproduces the clocks its live
 * rows showed. The shape is versioned: readers ignore a version they do not know,
 * and a session file written before this record existed simply carries none.
 */
export const THINKING_TIMINGS_VERSION = 1;

/** One thinking block's clocks, keyed by its content index in the owning assistant message. */
export interface ThinkingPartTiming {
	index: number;
	/** The row's accounted start: the request step clock the live row used. */
	startedAt?: number;
	/** The block's own `thinking_end` clock. */
	endedAt?: number;
}

export interface RecordedThinkingTimings {
	v: typeof THINKING_TIMINGS_VERSION;
	parts: ThinkingPartTiming[];
}

/**
 * Validates a persisted record. An unknown version, a malformed part, or a part
 * with no clock at all is dropped rather than repaired into a guess, so a rebuilt
 * row never invents a clock that was not recorded.
 */
export function validThinkingTimings(value: unknown): RecordedThinkingTimings | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { v?: unknown; parts?: unknown };
	if (record.v !== THINKING_TIMINGS_VERSION || !Array.isArray(record.parts)) return undefined;
	const parts: ThinkingPartTiming[] = [];
	for (const raw of record.parts) {
		if (typeof raw !== "object" || raw === null) continue;
		const part = raw as { index?: unknown; startedAt?: unknown; endedAt?: unknown };
		if (!Number.isSafeInteger(part.index) || (part.index as number) < 0) continue;
		const startedAt = validClock(part.startedAt);
		const endedAt = validClock(part.endedAt);
		if (startedAt === undefined && endedAt === undefined) continue;
		parts.push({
			index: part.index as number,
			...(startedAt !== undefined ? { startedAt } : {}),
			...(endedAt !== undefined ? { endedAt } : {}),
		});
	}
	return parts.length ? { v: THINKING_TIMINGS_VERSION, parts } : undefined;
}
