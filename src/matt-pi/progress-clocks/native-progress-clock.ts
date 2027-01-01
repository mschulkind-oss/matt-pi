export interface NativeProgressClock {
	/** Logical provider invocation, not an individual transport attempt or retry. */
	lastRequestAt?: number;
	currentRequestAt?: number;
	phase?: "waiting" | "streaming" | "quiet";
	/** Specific native request, assistant delta/result, or tool lifecycle observation. */
	lastProgressAt?: number;
}

export interface NativeProgressFields {
	nativeProgress?: NativeProgressClock;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** `false` marks a present-but-invalid field, so the whole record is refused as the rejected schema did. */
function timestampField(value: unknown): number | false | undefined {
	if (value === undefined) return undefined;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : false;
}

// eslint-disable-next-line anti-slop/no-unknown-parameters -- Native event / JSON timestamps enter this decoder untrusted.
function timestamp(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// eslint-disable-next-line anti-slop/no-unknown-parameters -- This is the persisted IPC decoding boundary, not an unparsed domain API.
export function parseNativeProgress(value: unknown): NativeProgressClock | undefined {
	if (!isRecord(value)) return undefined;
	const lastRequestAt = timestampField(value.lastRequestAt);
	const currentRequestAt = timestampField(value.currentRequestAt);
	const lastProgressAt = timestampField(value.lastProgressAt);
	if (lastRequestAt === false || currentRequestAt === false || lastProgressAt === false) return undefined;
	const phase = value.phase;
	if (phase !== undefined && phase !== "waiting" && phase !== "streaming" && phase !== "quiet") return undefined;
	const clock: NativeProgressClock = {};
	if (lastRequestAt !== undefined) clock.lastRequestAt = lastRequestAt;
	if (currentRequestAt !== undefined && currentRequestAt === lastRequestAt) {
		clock.currentRequestAt = currentRequestAt;
		if (phase === "waiting" || phase === "streaming") clock.phase = phase;
	} else if (currentRequestAt === undefined && lastRequestAt !== undefined && phase === "quiet") {
		clock.phase = "quiet";
	}
	if (lastProgressAt !== undefined) clock.lastProgressAt = lastProgressAt;
	return Object.keys(clock).length ? clock : undefined;
}

/** Unknown/maintenance events are not forward progress. Never guess a missing request start. */
export function observeNativeProgress(previous: NativeProgressClock | undefined, event: {
	type?: string;
	timestamp?: unknown;
	message?: { role?: string };
	assistantMessageEvent?: { type?: string };
}, now: number): NativeProgressClock | undefined {
	if (event.type === "request_start") {
		const at = timestamp(event.timestamp);
		if (at === undefined || at > now) {
			return previous?.lastProgressAt !== undefined ? { lastProgressAt: previous.lastProgressAt } : undefined;
		}
		return { lastRequestAt: at, currentRequestAt: at, phase: "waiting", lastProgressAt: at };
	}
	const assistantEnd = event.type === "message_end" && event.message?.role === "assistant";
	const delta = event.type === "message_update" && event.message?.role === "assistant"
		&& ["text_delta", "thinking_delta", "toolcall_delta", "toolcall_start"].includes(event.assistantMessageEvent?.type ?? "");
	const tool = ["tool_execution_start", "tool_execution_update", "tool_execution_end", "tool_result_end"].includes(event.type ?? "");
	const settled = event.type === "agent_end" || event.type === "agent_settled";
	if (!assistantEnd && !delta && !tool && !settled) return previous;
	if (!previous && settled) return undefined;
	const next: NativeProgressClock = { ...previous };
	if ((delta || tool || assistantEnd) && timestamp(now) !== undefined) next.lastProgressAt = now;
	if (delta && next.currentRequestAt !== undefined) next.phase = "streaming";
	if (assistantEnd || settled) {
		delete next.currentRequestAt;
		if (next.lastRequestAt !== undefined) next.phase = "quiet";
		else delete next.phase;
	}
	return Object.keys(next).length ? next : undefined;
}

export function settleNativeProgress(clock: NativeProgressClock | undefined): NativeProgressClock | undefined {
	return observeNativeProgress(clock, { type: "agent_settled" }, 0);
}
