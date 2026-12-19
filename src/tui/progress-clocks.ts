import { formatAgeAgo, formatFixedElapsed, formatRelativeAge } from "../shared/clock-format.ts";
import { FLEET_ROSTER_NO_TIME } from "./fleet-roster.ts";
import { parseNativeProgress, type NativeProgressFields } from "../runs/shared/native-progress-clock.ts";

/**
 * The roster's activity vocabulary: the admitted names fit its nine-column name slot, so only a tool
 * with no alias is truncated there. One entry per tool is the whole table — moving a name moves no
 * column.
 */
const TOOL_ACTIVITY_NAMES: Readonly<Record<string, string>> = {
	read: "reading",
	write: "writing",
	edit: "editing",
	grep: "searching",
	find: "searching",
	bash: "bash",
	subagent: "subagent",
};

/** A tool's admitted name, or its own name when the table has no entry for it. */
export function toolActivityName(tool: string): string {
	return TOOL_ACTIVITY_NAMES[tool] ?? tool;
}

/**
 * The name of what is happening: the running tool's admitted name, else the model phase. The
 * roster's liveness cell shows this second, after the age.
 */
export function progressActivityName(input: NativeProgressFields & { currentTool?: string }): string | undefined {
	const tool = input.currentTool?.trim();
	if (tool) return toolActivityName(tool);
	return parseNativeProgress(input.nativeProgress)?.phase;
}

/**
 * The name inside a projected activity label ("tool bash"), for a row a projection has already
 * reduced to a label: those rows record no native timing of their own.
 */
export function projectedActivityName(activity: string | undefined): string | undefined {
	const tool = /^tool (.+)$/.exec(activity ?? "")?.[1];
	return tool ? toolActivityName(tool) : undefined;
}

/** The roster's one liveness fact: the age since real progress, then the name of what is happening. */
export interface ProgressLiveness {
	/** Age since real progress; omitted when the producer recorded none, never invented. */
	ageMs?: number;
	name?: string;
}

/**
 * The roster cell's one liveness fact. The age counts from the last real progress — a native request
 * start, an assistant generation delta or result, or a tool lifecycle event — never from a heartbeat,
 * a watchdog receipt or the row's own age. With no progress evidence the name stands alone.
 */
export function progressLiveness(input: NativeProgressFields & { currentTool?: string }, now: number, live = true, endedAt?: number, slackMs = 0): ProgressLiveness | undefined {
	const at = live ? now : endedAt;
	const name = progressActivityName(input);
	const progressAt = parseNativeProgress(input.nativeProgress)?.lastProgressAt;
	const ageMs = at !== undefined && Number.isFinite(at) && progressAt !== undefined && Number.isFinite(progressAt) && progressAt >= 0 && progressAt <= at + (live ? slackMs : 0)
		? Math.max(0, at - progressAt)
		: undefined;
	return name || ageMs !== undefined ? { ...(name ? { name } : {}), ...(ageMs !== undefined ? { ageMs } : {}) } : undefined;
}

/** Producer observations only: heartbeat and render refresh are not progress. */
export function progressClockLabel(input: NativeProgressFields & {
	currentTool?: string;
	currentToolStartedAt?: number;
	lastActivityAt?: number;
}, now: number, live = true, endedAt?: number, slackMs = 0): string | undefined {
	const at = live ? now : endedAt;
	const tool = input.currentTool?.trim();
	if (at === undefined || !Number.isFinite(at)) return !live && tool ? `tool ${tool}` : undefined;
	const ageMs = (timestamp: number | undefined): number | undefined => timestamp !== undefined
		&& Number.isFinite(timestamp) && timestamp >= 0 && timestamp <= at + (live ? slackMs : 0)
		// A display clock snapped to the second may trail an observation inside that second.
		? Math.max(0, at - timestamp)
		: undefined;
	// Running clocks tick in place, so they take the roster's five columns ("02:50", "--:--" when unknown).
	const clock = (timestamp: number | undefined): string => {
		const value = ageMs(timestamp);
		return value === undefined ? FLEET_ROSTER_NO_TIME : formatFixedElapsed(value);
	};
	// Ages are not ticking clocks, so they keep readable words; the seven-column phrase keeps the
	// clock after them from shifting as the age grows or crosses into "now".
	const ago = (timestamp: number | undefined): string | undefined => {
		const value = ageMs(timestamp);
		if (value === undefined) return undefined;
		return live ? formatAgeAgo(value) : `${formatRelativeAge(value)} left`;
	};
	const native = parseNativeProgress(input.nativeProgress);
	const parts: string[] = [];
	if (tool) parts.push(live ? `tool ${tool} waiting ${clock(input.currentToolStartedAt)}` : `tool ${tool}`);
	if (live && native?.currentRequestAt !== undefined) {
		parts.push(`model ${native.phase ?? "request"} ${clock(native.currentRequestAt)}`);
	} else if (live && !tool && native?.phase === "quiet") {
		parts.push("quiet");
	}
	const request = ago(native?.lastRequestAt);
	if (request) parts.push(`request ${request}`);
	const progressMs = ageMs(native?.lastProgressAt);
	const observedMs = progressMs ?? ageMs(input.lastActivityAt);
	if (observedMs !== undefined) {
		const label = progressMs !== undefined ? "progress" : "observed";
		parts.push(`${label} ${live ? formatAgeAgo(observedMs) : `${formatRelativeAge(observedMs)} left`}`);
	}
	return parts.length ? parts.join(" · ") : undefined;
}
