import { formatFixedElapsed } from "../progress-clocks/clock-format.ts";

export type AttentionCause = "no_progress" | "tool_open" | "tool_failures" | "steer_failed" | "supervisor_request";

/** Elapsed time in five columns: "06:20" under an hour, "1h05m" under ten, "  50h" beyond. */
export const fleetRosterElapsed = formatFixedElapsed;

export const FLEET_ROSTER_NO_TIME = "--:--";

/**
 * Why a row needs a human, from facts the row already carries. A recorded attentionCause names the
 * watchdog, tool-failure or steering trigger; "needs review" is the honest remainder for a flag
 * whose cause the status does not record (older status files).
 */
export type FleetAttentionReason = "failed" | "needs reply" | "liveness unknown" | "status unknown" | "stale"
	| "watchdog: no progress" | "watchdog: tool open" | "tool failed" | "steer failed" | "needs review" | "partial" | "stopped";
export const FLEET_ATTENTION_REASON_ORDER: readonly FleetAttentionReason[] = ["failed", "needs reply", "liveness unknown", "status unknown", "stale",
	"watchdog: no progress", "watchdog: tool open", "tool failed", "steer failed", "needs review", "partial", "stopped"];
const FLEET_CAUSE_REASON: Record<AttentionCause, FleetAttentionReason> = {
	no_progress: "watchdog: no progress", tool_open: "watchdog: tool open", tool_failures: "tool failed", steer_failed: "steer failed", supervisor_request: "needs reply",
};

/** The recorded cause, only while the same record still says needs_attention. */
export function recordedAttentionCause(source: { activityState?: string; attentionCause?: AttentionCause } | undefined): AttentionCause | undefined {
	return source?.activityState === "needs_attention" ? source.attentionCause : undefined;
}

export function fleetAttentionReason(state: string | undefined, activity?: string, facts: { stale?: boolean; unverified?: boolean; cause?: AttentionCause } = {}): FleetAttentionReason {
	const value = state ?? "";
	if (facts.unverified) return "liveness unknown";
	if (/fail|error|reject|timed.?out/.test(value)) return "failed";
	if (/partial/.test(value)) return "partial";
	if (/stop|cancel|interrupt/.test(value)) return "stopped";
	if (value === "unknown") return "status unknown";
	if (facts.stale) return "stale";
	if (/^tool contact_supervisor\b/.test(activity ?? "")) return "needs reply";
	if (facts.cause) return FLEET_CAUSE_REASON[facts.cause];
	return "needs review";
}

/** Cell-sized reason words (at most nine columns); headers and expanded rows spell each one out in full. */
export const FLEET_REASON_CELL: Readonly<Record<string, string>> = {
	"needs reply": "reply", "needs review": "review", "liveness unknown": "unknown", "status unknown": "unknown",
	"watchdog: no progress": "stalled", "watchdog: tool open": "tool open", "tool failed": "tool err", "steer failed": "steer err",
};

export function fleetKnownCounters(source: { tokens?: number; window?: number; toolCount?: number; turnCount?: number }): string | undefined {
	const count = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
	const compact = (n: number) => n < 1000 ? String(n) : n < 100000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : n < 1000000 ? `${Math.round(n / 1000)}k` : `${(n / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
	const parts = [count(source.tokens) ? `↓${compact(source.tokens)}` : undefined, count(source.window) ? `\uee9c${compact(source.window)}` : undefined,
	count(source.toolCount) ? `tools${compact(source.toolCount)}` : undefined, count(source.turnCount) ? `turns${compact(source.turnCount)}` : undefined].filter(Boolean);
	return parts.length ? parts.join(" ") : undefined;
}
