/** Epoch-millisecond clock values that are safe to subtract and display. */
export function validClock(ms: unknown): number | undefined {
	return typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms <= Number.MAX_SAFE_INTEGER ? ms : undefined;
}

/**
 * Chains tool-call time so sequential steps tile the active request time with no gaps or double counting.
 * Live rendering and history rebuild share these rules, so both produce the same clocks.
 */
export class ActivityTimeline {
	private boundary?: number;

	/** A user message or a new agent run: human time between runs is never charged. */
	reset(): void {
		this.boundary = undefined;
	}

	/** Returns the accounted start for every tool call in this assistant request, then clears the boundary. */
	startStep(dispatchedAt: number | undefined): number | undefined {
		const boundary = this.boundary;
		this.boundary = undefined;
		const dispatch = validClock(dispatchedAt);
		if (dispatch === undefined) return boundary;
		// A boundary later than the dispatch would mean clock skew, so fall back to the dispatch.
		if (boundary !== undefined && boundary <= dispatch) return boundary;
		return dispatch;
	}

	/** stopReason !== "toolUse" ends the run: reset. */
	endAssistant(stopReason: string): void {
		if (stopReason !== "toolUse") this.reset();
	}

	/** A tool result's persisted timestamp advances the boundary to the latest end seen (parallel members share it). */
	recordResult(at: number | undefined): void {
		const clock = validClock(at);
		if (clock !== undefined) this.boundary = Math.max(this.boundary ?? clock, clock);
	}
}
