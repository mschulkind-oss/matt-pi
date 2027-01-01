/**
 * Repeated tool calls & loop detection:
 * 1. Identical rule: a model that makes one identical call over and over is answered, then stopped.
 * 2. Rotation rule: when the last `window` tool calls are drawn from at most `maxDistinct` distinct
 *    (tool, arguments, result) triples, the next call inside that set gets a notice instead of
 *    running; if `rotationEndExtra` further calls stay inside the same set, the run ends.
 * 3. Tool-less rule: when `toollessTurns` agent turns in a row end with no tool call and the same
 *    assistant text (compared by hash), the run ends.
 *
 * Calls are counted one by one, in the order the loop prepares them, not as whole batches.
 * A user message resets all detectors.
 */

import { createHash } from "node:crypto";

/** What loop detection does when it reaches its end point. */
export type RepeatedToolCallsAction = "recover" | "end";

export interface RepeatedToolCallLimits {
	enabled: boolean;
	action?: RepeatedToolCallsAction;
	noticeAt: number;
	endAt: number;
	window: number;
	maxDistinct: number;
	rotationEndExtra: number;
	toollessTurns: number;
}

/** Which loop shape triggered termination or recovery. */
export type LoopShape = "identical" | "rotation" | "no-tool";

/** One call belonging to a detected repeating run. */
export interface LoopCallRecord {
	toolName: string;
	args: unknown;
	resultText?: string;
}

/** What to do with a call before it runs. */
export type RepeatedToolCallDecision =
	| { action: "run" }
	| { action: "notice"; streak: number; shape: "identical" | "rotation"; text: string }
	| {
			action: "end";
			streak: number;
			shape: "identical" | "rotation";
			report: boolean;
			text: string;
			/** Tool call id of the first call in the repeating run, when provided to `after()`. */
			firstToolCallId?: string;
			/** Distinct calls belonging to the repeating run (with their returned text). */
			loopCalls: LoopCallRecord[];
	  };

/** The session event emitted when a run is ended or recovered for loop detection. */
export interface LoopDetectedEvent {
	type: "loop_detected";
	shape: LoopShape;
	action: "recovered" | "ended";
	toolName: string;
	args: unknown;
	streak: number;
	/** Entry id backed up to when `action === "recovered"`. */
	backedUpToEntryId?: string;
	/** Context tokens before recovery compaction when `action === "recovered"`. */
	tokensBefore?: number;
	/** Context tokens after recovery compaction when `action === "recovered"`. */
	tokensAfter?: number;
}

/** JSON with object keys sorted, so `{a, b}` and `{b, a}` are the same arguments. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		return Object.fromEntries(
			Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
	});
}

function hash(value: unknown): string {
	return createHash("sha256")
		.update(canonical(value) ?? "undefined")
		.digest("hex");
}

/** The read tool's continuation hint, e.g. `[120 more lines in file. Use offset=380 to continue.]`. */
const CONTINUATION_HINT = /\[[^\]\n]*Use offset=\d+ to continue\.\]/;

function lastText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const texts = content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text);
	return texts.length > 0 ? texts.join("\n") : undefined;
}

export function describeRepeatedCall(toolName: string, args: unknown): string {
	const text = canonical(args) ?? "";
	return `${toolName} ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`;
}

/** The user-facing line for a detected loop, shared by every mode. */
export function formatLoopDetected(
	event: Pick<LoopDetectedEvent, "toolName" | "args" | "streak"> & {
		shape?: LoopShape;
		action?: "recovered" | "ended";
		tokensBefore?: number;
		tokensAfter?: number;
	},
): string {
	if (event.action === "recovered") {
		const tokenDelta =
			event.tokensBefore !== undefined && event.tokensAfter !== undefined
				? ` (${event.tokensBefore.toLocaleString("en-US")} -> ${event.tokensAfter.toLocaleString("en-US")} tokens)`
				: "";
		if (event.shape === "rotation") {
			return `Recovered from loop: backed up before ${event.streak} repeated rotation calls, compacted context${tokenDelta}, and resumed.`;
		}
		if (event.shape === "no-tool") {
			return `Recovered from loop: backed up before ${event.streak} repeated tool-less turns, compacted context${tokenDelta}, and resumed.`;
		}
		return `Recovered from loop: backed up before ${event.streak} identical ${event.toolName} calls, compacted context${tokenDelta}, and resumed.`;
	}
	if (event.shape === "rotation") {
		return `Stopped: the model repeated a small set of tool calls ${event.streak} times with unchanged results (${describeRepeatedCall(event.toolName, event.args)}). The session is still open; send a message to continue.`;
	}
	if (event.shape === "no-tool") {
		return `Stopped: the model answered ${event.streak} turns in a row with the same text and no tool calls. The session is still open; send a message to continue.`;
	}
	return `Stopped: the model made the same tool call ${event.streak} times in a row with an unchanged result (${describeRepeatedCall(event.toolName, event.args)}). The session is still open; send a message to continue.`;
}

interface TrackedCallRecord extends LoopCallRecord {
	toolCallId?: string;
}

export class RepeatedToolCalls {
	// Identical-call state
	private key: string | undefined;
	private resultHash: string | undefined;
	private count = 0;
	private startToolCallId: string | undefined;
	private lastToolName = "";
	private lastArgs: unknown;
	private lastContentText: string | undefined;
	private hint: string | undefined;

	// Rotation-window state: sliding window of `${callKey}\u0000${resultHash}` triples.
	private windowTriples: string[] = [];
	private windowRecords: TrackedCallRecord[] = [];
	private rotationActiveSet: Set<string> | undefined;
	private rotationFirstToolCallId: string | undefined;
	private rotationActiveRecords: LoopCallRecord[] | undefined;
	private rotationExtraCount = 0;

	private rotationEnded = false;

	// Tool-less turn state
	private toollessHash: string | undefined;
	private toollessCount = 0;

	/** Forget all loop state (e.g. at a user message). */
	reset(): void {
		this.resetIdentical();
		this.resetRotation();
		this.resetToolless();
	}

	private resetIdentical(): void {
		this.key = undefined;
		this.resultHash = undefined;
		this.count = 0;
		this.startToolCallId = undefined;
		this.lastToolName = "";
		this.lastArgs = undefined;
		this.lastContentText = undefined;
		this.hint = undefined;
	}

	private resetRotation(): void {
		this.windowTriples = [];
		this.windowRecords = [];
		this.rotationActiveSet = undefined;
		this.rotationFirstToolCallId = undefined;
		this.rotationActiveRecords = undefined;
		this.rotationExtraCount = 0;
		this.rotationEnded = false;
	}

	private resetToolless(): void {
		this.toollessHash = undefined;
		this.toollessCount = 0;
	}

	/**
	 * Decide a call before it runs.
	 * Checks the identical-call rule first, then the rotation-window rule.
	 */
	before(toolName: string, args: unknown, limits: RepeatedToolCallLimits): RepeatedToolCallDecision {
		if (!limits.enabled) return { action: "run" };
		const key = `${toolName}\u0000${canonical(args)}`;

		// 1. Identical-call rule
		if (key !== this.key || this.resultHash === undefined) {
			if (key !== this.key) this.resetIdentical();
		} else {
			const streak = this.count + 1;
			const endAt = Math.max(limits.endAt, limits.noticeAt + 1);
			if (streak >= limits.noticeAt) {
				this.count = streak;
				if (streak >= endAt) {
					return {
						action: "end",
						shape: "identical",
						streak,
						report: true,
						text: `This exact ${toolName} call has now been made ${streak} times in a row with an unchanged result, so the run was ended.`,
						firstToolCallId: this.startToolCallId,
						loopCalls: [
							{
								toolName: this.lastToolName || toolName,
								args: this.lastArgs ?? args,
								...(this.lastContentText !== undefined ? { resultText: this.lastContentText } : {}),
							},
						],
					};
				}
				const hint = this.hint ? ` The last result ended with: ${this.hint}` : "";
				return {
					action: "notice",
					shape: "identical",
					streak,
					text: `This exact ${toolName} call has now been made ${streak} times in a row, and every time the result was identical (unchanged). It was not run again: repeating it will not produce anything new. Use what you already have, or do something different.${hint}`,
				};
			}
		}

		// 2. Rotation-window rule
		if (limits.window > 0 && limits.maxDistinct > 0) {
			const activeSet = this.getRotationActiveSet(limits);
			if (activeSet) {
				const callKeyPrefix = `${key}\u0000`;
				const inActiveSet = [...activeSet].some((triple) => triple.startsWith(callKeyPrefix));
				if (inActiveSet) {
					this.rotationExtraCount++;
					if (limits.rotationEndExtra > 0 && this.rotationExtraCount > limits.rotationEndExtra) {
						const streak = this.windowTriples.length + this.rotationExtraCount;
						const firstEnd = !this.rotationEnded;
						this.rotationEnded = true;
						return {
							action: "end",
							shape: "rotation",
							streak,
							report: firstEnd,
							text: `These ${activeSet.size} tool calls have now been repeated across ${streak} calls with unchanged results, so the run was ended.`,
							firstToolCallId: this.rotationFirstToolCallId,
							loopCalls: this.rotationActiveRecords ? [...this.rotationActiveRecords] : [{ toolName, args }],
						};
					}
					return {
						action: "notice",
						shape: "rotation",
						streak: this.windowTriples.length + this.rotationExtraCount,
						text: `These few tool calls (${activeSet.size} distinct calls over the last ${this.windowTriples.length} calls) have been repeated with unchanged results. Repeating them will not produce anything new. Use what you already have, or do something different.`,
					};
				}
			}
		}

		return { action: "run" };
	}

	/**
	 * Record a call's result.
	 * Updates both the identical-call run and the rotation sliding window, and resets tool-less turns.
	 */
	after(
		toolName: string,
		args: unknown,
		content: unknown,
		isError: boolean,
		limits: RepeatedToolCallLimits,
		toolCallId?: string,
	): void {
		if (!limits.enabled) return;
		this.resetToolless();

		const key = `${toolName}\u0000${canonical(args)}`;
		const resultHash = hash({ content, isError });
		const triple = `${key}\u0000${resultHash}`;
		const contentText = lastText(content);

		// 1. Identical-call tracking
		if (key === this.key && resultHash === this.resultHash) {
			this.count++;
		} else {
			this.key = key;
			this.resultHash = resultHash;
			this.count = 1;
			this.startToolCallId = toolCallId;
			this.lastToolName = toolName;
			this.lastArgs = args;
			this.lastContentText = contentText;
			this.hint = contentText?.match(CONTINUATION_HINT)?.[0];
		}

		// 2. Rotation-window tracking
		if (limits.window > 0 && limits.maxDistinct > 0) {
			if (this.rotationActiveSet && !this.rotationActiveSet.has(triple)) {
				// A call outside the set or a changed result resets the rotation detector.
				this.resetRotation();
			}
			this.windowTriples.push(triple);
			this.windowRecords.push({
				toolName,
				args,
				toolCallId,
				...(contentText !== undefined ? { resultText: contentText } : {}),
			});
			if (this.windowTriples.length > limits.window) {
				this.windowTriples.shift();
				this.windowRecords.shift();
			}
		}
	}

	/**
	 * Record a completed assistant turn.
	 * If the turn had no tool calls and matches the previous tool-less assistant text hash,
	 * increments the streak; returns `{ detected: true, streak }` when `limits.toollessTurns` is reached.
	 * Turns with tool calls reset the tool-less streak.
	 */
	afterTurn(
		assistantText: string,
		hasToolCalls: boolean,
		limits: RepeatedToolCallLimits,
	): { detected: boolean; streak: number } {
		if (!limits.enabled || limits.toollessTurns <= 0 || hasToolCalls) {
			this.resetToolless();
			return { detected: false, streak: 0 };
		}
		const textHash = createHash("sha256").update(assistantText).digest("hex");
		if (textHash === this.toollessHash) {
			this.toollessCount++;
		} else {
			this.toollessHash = textHash;
			this.toollessCount = 1;
		}
		if (this.toollessCount >= limits.toollessTurns) {
			return { detected: true, streak: this.toollessCount };
		}
		return { detected: false, streak: this.toollessCount };
	}

	private getRotationActiveSet(limits: RepeatedToolCallLimits): Set<string> | undefined {
		if (this.rotationActiveSet) return this.rotationActiveSet;
		if (this.windowTriples.length < limits.window) return undefined;
		const distinct = new Set(this.windowTriples);
		if (distinct.size <= limits.maxDistinct) {
			this.rotationActiveSet = distinct;
			this.rotationFirstToolCallId = this.windowRecords[0]?.toolCallId;
			const byCallKey = new Map<string, LoopCallRecord>();
			for (const record of this.windowRecords) {
				const callKey = `${record.toolName}\u0000${canonical(record.args)}`;
				if (!byCallKey.has(callKey)) {
					byCallKey.set(callKey, {
						toolName: record.toolName,
						args: record.args,
						...(record.resultText !== undefined ? { resultText: record.resultText } : {}),
					});
				}
			}
			this.rotationActiveRecords = [...byCallKey.values()];
			this.rotationExtraCount = 0;
			return distinct;
		}
		return undefined;
	}
}
