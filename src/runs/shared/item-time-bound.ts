// Item time bound: the budget a dispatched item is told it has, and the commit rule that
// turns an interruption into a restart (pile item 8).
//
// Every dispatched item carries a bound. It reaches the child inside its task text, so the
// child plans against it, lands each coherent step as a commit, and names the last commit in
// its handoff — an uncommitted edit and the transcript are already on disk, so an eviction
// costs rediscovery, never data. The bound is a budget, not a kill: a run deadline
// (`timeoutMs`) is the same number with the run's own timer behind it, and the default is a
// number the child is told, never a stop the framework adds on its own.
//
// The commit half of the brief is scoped the way the landing receipt is: only writer-type
// roles land commits, so only they are told to commit.

/** The bound a dispatched item is told it has when neither a dispatch nor a deadline sets one. */
export const DEFAULT_ITEM_TIME_BOUND_MS = 45 * 60 * 1000;

/**
 * Where the bound came from. The brief states the three differently: a deadline stops the run,
 * a dispatch figure is a budget the caller chose, and the default says it is the default so the
 * child knows the number was nobody's decision.
 */
export type ItemTimeBoundSource = "dispatch" | "deadline" | "default";

export interface ItemTimeBound {
	timeBoundMs: number;
	source: ItemTimeBoundSource;
}

function positiveIntegerMs(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * The bound one dispatched item carries: an explicit `timeBoundMs` wins, a configured run
 * deadline is the same bound with a timer behind it, and otherwise the default applies.
 * Invalid values are ignored rather than rejected, matching the config deadline's own
 * tolerance — a bad override must not leave a dispatched item with no brief.
 */
export function resolveItemTimeBound(input: { timeBoundMs?: unknown; timeoutMs?: unknown }): ItemTimeBound {
	const override = positiveIntegerMs(input.timeBoundMs);
	if (override !== undefined) return { timeBoundMs: override, source: "dispatch" };
	const deadline = positiveIntegerMs(input.timeoutMs);
	if (deadline !== undefined) return { timeBoundMs: deadline, source: "deadline" };
	return { timeBoundMs: DEFAULT_ITEM_TIME_BOUND_MS, source: "default" };
}

/**
 * The bound one child of a run carries. A step's own deadline (agent `defaultTimeoutMs` or a
 * per-step `timeoutMs`) is a hard stop, so a deadline inside the run's bound replaces it and is
 * stated as the enforced bound. A looser step deadline leaves the run's bound in place: the run
 * bound is what the child is budgeted against, and the step stop is merely later.
 */
export function resolveStepItemTimeBound(runBound: ItemTimeBound | undefined, stepTimeoutMs: unknown): ItemTimeBound {
	const stepDeadline = positiveIntegerMs(stepTimeoutMs);
	if (runBound === undefined) return resolveItemTimeBound({ timeoutMs: stepDeadline });
	if (stepDeadline === undefined || stepDeadline > runBound.timeBoundMs) return runBound;
	return { timeBoundMs: stepDeadline, source: "deadline" };
}

/** The bound in the unit the brief states it: whole minutes, or seconds below a minute. */
export function formatItemTimeBoundLength(timeBoundMs: number): string {
	if (timeBoundMs >= 60_000) {
		const minutes = Math.round(timeBoundMs / 60_000);
		return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	}
	const seconds = Math.max(1, Math.round(timeBoundMs / 1_000));
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/**
 * The brief block a dispatched item's task carries: the bound it is planned against, and for
 * a writer-type role the commit rule and the handoff's resume anchor.
 */
export function formatItemTimeBoundBrief(bound: ItemTimeBound, options: { writer: boolean }): string {
	const length = formatItemTimeBoundLength(bound.timeBoundMs);
	const lines = [
		`## Item time bound: ${length}`,
		bound.source === "deadline"
			? `This item is budgeted ${length}, and the run is stopped when the bound expires. Land each coherent step well inside it.`
			: bound.source === "dispatch"
				? `This item is budgeted ${length}. Land each coherent step well inside it.`
				: `This item is budgeted ${length} (the default; a dispatch overrides it with timeBoundMs). Plan the work so a coherent step lands well inside it.`,
	];
	if (options.writer) {
		lines.push(
			"Commit at each coherent step rather than at the end: an uncommitted edit plus this transcript is already on disk, so an eviction costs rediscovery, not data.",
			"Name the last commit in your handoff, so a fresh agent resumes from it.",
		);
	} else {
		lines.push("If the bound runs out, stop at a coherent point and say in your report exactly where you got to.");
	}
	return lines.join("\n");
}

/** The dispatched item's task text with its time-bound brief appended. */
export function withItemTimeBound(task: string, bound: ItemTimeBound, options: { writer: boolean }): string {
	return `${task}\n\n${formatItemTimeBoundBrief(bound, options)}`;
}
