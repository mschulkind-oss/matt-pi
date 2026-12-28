import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "./compaction/compaction.ts";

/**
 * Rates over a shorter window are noise, not signal: a few tokens over tens
 * of ms reads as hundreds of tok/s, then snaps when real usage lands. Until
 * a full second has elapsed the view holds "? tok/s", for reported and
 * estimated output alike (an estimate spike would otherwise wear a "~"
 * prefix and look measured).
 */
export const MIN_ELAPSED_MS_FOR_RATE = 1000;

export interface StreamTimingFields {
	requestStartedAtMs?: number;
	responseAtMs?: number;
	firstDeltaAtMs?: number;
	answerAtMs?: number;
	thinkingStartedAtMs?: number;
	thinkingEndedAtMs?: number;
}

/** Numeric-only local observations. Never includes content, signatures, or provider identifiers. */
export interface ResponseMetrics {
	version: 1;
	startedAt: number;
	elapsedMs: number;
	requestStartedAtMs?: number;
	/**
	 * When the provider's response stream opened: its first event, after connection setup and
	 * any retries. Absent on transports that report the response only once it has streamed.
	 */
	responseAtMs?: number;
	/** Legacy persisted alias for responseAtMs. */
	responseAt?: number;
	/** Monotonic milliseconds from the request's start to response open: the connecting phase. */
	connectMs?: number;
	firstDeltaAtMs?: number;
	/** Legacy persisted alias for firstDeltaAtMs. */
	firstDeltaAt?: number;
	/** When the response first produced answer content: visible text or a tool call. */
	answerAtMs?: number;
	/** Legacy persisted alias for answerAtMs. */
	answerAt?: number;
	thinkingStartedAtMs?: number;
	thinkingEndedAtMs?: number;
	generationMs?: number;
	/**
	 * Non-empty reasoning deltas the provider streamed. Encrypted reasoning streams none, so
	 * this counts transport chunks, never tokens, and stays absent rather than reading as zero.
	 */
	reasoningDeltas?: number;
	endedAt?: number;
	outputTokens?: number;
	/** The provider-reported reasoning subset of `outputTokens`; absent when not reported. */
	reasoningTokens?: number;
	basis: "sdk-reported" | "sdk-estimate" | "unknown";
	phase: "waiting" | "streaming" | "finished" | "error" | "aborted";
}

export interface ResponseMetricsView {
	readonly facts: Readonly<ResponseMetrics>;
	readonly clock: string;
	readonly rate: string;
	readonly displayRate: string | undefined;
	readonly label: string;
}

function validPositive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validNonnegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** One elapsed span, in the shape every request clock in the fork uses. */
function elapsedSpan(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	return ms >= 60000 ? `${Math.floor(seconds / 60)}m${seconds % 60}s` : `${(ms / 1000).toFixed(1)}s`;
}

export function responseMetricsView(facts: ResponseMetrics): ResponseMetricsView {
	const prefix = facts.basis === "sdk-estimate" ? "~" : "";
	const compact = (n: number) =>
		n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
	const output = facts.outputTokens === undefined ? "?" : `${prefix}${compact(facts.outputTokens)}`;
	const displayRate =
		facts.outputTokens === undefined || facts.elapsedMs < MIN_ELAPSED_MS_FOR_RATE
			? undefined
			: `${prefix}${((facts.outputTokens * 1000) / facts.elapsedMs).toFixed(1)} tok/s`;
	const rate = displayRate ?? "? tok/s";
	const elapsed = elapsedSpan(facts.elapsedMs);
	const clock = `${elapsed} ↓ ${output}`;
	return Object.freeze({
		facts: Object.freeze({ ...facts }),
		clock,
		rate,
		displayRate,
		label: `${clock} ${rate}`,
	});
}

/**
 * Whether a response has produced answer content: visible text or a tool call, empty ones
 * included as they stream. Readable reasoning alone is not an answer; an encrypted block has no
 * text to read and no deltas, so both forms leave the request in its pre-answer phases.
 */
export function hasAnswerContent(message: AssistantMessage): boolean {
	return message.content.some((part) =>
		part.type === "text"
			? !!part.text
			: part.type === "toolCall"
				? !!part.name || (!!part.arguments && Object.keys(part.arguments).length > 0)
				: false,
	);
}

/**
 * The phase of a request that has not answered yet, for the row that sits where the response
 * will appear. Undefined once the request ended or produced answer content.
 */
export function preStreamPhaseLabel(facts: ResponseMetrics): string | undefined {
	if (facts.endedAt !== undefined || facts.answerAtMs !== undefined || facts.answerAt !== undefined) return undefined;
	const deltas = facts.reasoningDeltas;
	if (deltas) return `thinking · ${deltas}`;
	if (facts.connectMs === undefined) return "awaiting first token";
	return "connecting · awaiting first token";
}

const VALID_RESPONSE_METRICS_KEYS = new Set([
	"version",
	"startedAt",
	"elapsedMs",
	"requestStartedAtMs",
	"responseAtMs",
	"responseAt",
	"connectMs",
	"firstDeltaAtMs",
	"firstDeltaAt",
	"answerAtMs",
	"answerAt",
	"thinkingStartedAtMs",
	"thinkingEndedAtMs",
	"generationMs",
	"reasoningDeltas",
	"endedAt",
	"outputTokens",
	"reasoningTokens",
	"basis",
	"phase",
]);

export function validResponseMetrics(value: unknown): value is ResponseMetrics {
	if (!value || typeof value !== "object") return false;
	const x = value as ResponseMetrics;
	const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
	const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
	return (
		Object.keys(x).every((key) => VALID_RESPONSE_METRICS_KEYS.has(key)) &&
		x.version === 1 &&
		positive(x.startedAt) &&
		nonnegative(x.elapsedMs) &&
		["sdk-reported", "sdk-estimate", "unknown"].includes(x.basis) &&
		["waiting", "streaming", "finished", "error", "aborted"].includes(x.phase) &&
		(x.basis === "unknown"
			? x.outputTokens === undefined
			: Number.isSafeInteger(x.outputTokens) && nonnegative(x.outputTokens)) &&
		(x.reasoningTokens === undefined ||
			(Number.isSafeInteger(x.reasoningTokens) && nonnegative(x.reasoningTokens))) &&
		(x.generationMs === undefined || nonnegative(x.generationMs)) &&
		(x.connectMs === undefined || nonnegative(x.connectMs)) &&
		(x.requestStartedAtMs === undefined || positive(x.requestStartedAtMs)) &&
		(x.responseAtMs === undefined || positive(x.responseAtMs)) &&
		(x.responseAt === undefined || positive(x.responseAt)) &&
		(x.reasoningDeltas === undefined ||
			(Number.isSafeInteger(x.reasoningDeltas) && nonnegative(x.reasoningDeltas))) &&
		(x.firstDeltaAtMs === undefined || positive(x.firstDeltaAtMs)) &&
		(x.firstDeltaAt === undefined || positive(x.firstDeltaAt)) &&
		(x.answerAtMs === undefined || positive(x.answerAtMs)) &&
		(x.answerAt === undefined || positive(x.answerAt)) &&
		(x.thinkingStartedAtMs === undefined || positive(x.thinkingStartedAtMs)) &&
		(x.thinkingEndedAtMs === undefined || positive(x.thinkingEndedAtMs)) &&
		(x.endedAt === undefined || positive(x.endedAt))
	);
}

/** Snapshots replace cumulative usage; they are never added. Normalized zero has no attestation. */
export class ResponseMetricsTracker {
	private facts?: ResponseMetrics;
	private start = 0;
	private beginMono = 0;
	private delta?: number;
	private latestEventMs?: number;
	private sampleTick = -1;
	private monotonic: () => number;
	private epoch: () => number;

	constructor(monotonic: () => number = () => performance.now(), epoch: () => number = Date.now) {
		this.monotonic = monotonic;
		this.epoch = epoch;
	}

	reset(): void {
		this.facts = undefined;
		this.start = 0;
		this.beginMono = 0;
		this.delta = undefined;
		this.latestEventMs = undefined;
		this.sampleTick = -1;
	}

	begin(timestamp?: number, requestStartedAtMs?: number): void {
		this.reset();
		const epochStart = validPositive(timestamp) ?? validPositive(this.epoch()) ?? 1;
		this.beginMono = validNonnegative(this.monotonic()) ?? 0;
		const monoStart = validPositive(requestStartedAtMs);
		this.start = monoStart !== undefined ? monoStart : this.beginMono;
		this.facts = {
			version: 1,
			startedAt: epochStart,
			elapsedMs: 0,
			...(monoStart !== undefined ? { requestStartedAtMs: monoStart } : {}),
			basis: "unknown",
			phase: "waiting",
		};
	}

	/** The provider's response stream opened: connection setup is over, its first event is due. */
	markResponse(responseAtMs?: number): void {
		const facts = this.facts;
		if (!facts || facts.endedAt !== undefined || facts.responseAtMs !== undefined) return;
		const stamp = validPositive(responseAtMs) ?? validPositive(this.monotonic());
		if (stamp === undefined) return;
		facts.responseAtMs = stamp;
		facts.connectMs = Math.max(0, stamp - this.start);
		this.recordEventClock(stamp);
	}

	/**
	 * One non-empty reasoning delta. Encrypted reasoning streams none, so a count of these is the
	 * only progress a pre-answer reasoning stream reports, and it is never a token count.
	 */
	observeReasoningDelta(): void {
		const facts = this.facts;
		if (!facts || facts.endedAt !== undefined) return;
		facts.reasoningDeltas = (facts.reasoningDeltas ?? 0) + 1;
	}

	observe(
		message: AssistantMessage,
		nonemptyDelta = false,
		final = false,
		timings: StreamTimingFields = {},
	): void {
		const facts = this.facts;
		if (!facts || facts.endedAt !== undefined) return;

		if (timings.responseAtMs !== undefined && facts.responseAtMs === undefined) {
			this.markResponse(timings.responseAtMs);
		}
		const firstDeltaStamp = validPositive(timings.firstDeltaAtMs);
		if (firstDeltaStamp !== undefined && this.delta === undefined) {
			this.delta = firstDeltaStamp;
			facts.firstDeltaAtMs = firstDeltaStamp;
			this.recordEventClock(firstDeltaStamp);
		} else if (nonemptyDelta && this.delta === undefined) {
			const fallbackDelta = validPositive(this.monotonic());
			if (fallbackDelta !== undefined) {
				this.delta = fallbackDelta;
				facts.firstDeltaAtMs = fallbackDelta;
			}
		}

		const thinkingStartStamp = validPositive(timings.thinkingStartedAtMs);
		if (thinkingStartStamp !== undefined && facts.thinkingStartedAtMs === undefined) {
			facts.thinkingStartedAtMs = thinkingStartStamp;
			this.recordEventClock(thinkingStartStamp);
		}
		const thinkingEndStamp = validPositive(timings.thinkingEndedAtMs);
		if (thinkingEndStamp !== undefined) {
			facts.thinkingEndedAtMs = thinkingEndStamp;
			this.recordEventClock(thinkingEndStamp);
		}

		const answerStamp = validPositive(timings.answerAtMs);
		if (facts.answerAtMs === undefined) {
			if (answerStamp !== undefined) {
				facts.answerAtMs = answerStamp;
				this.recordEventClock(answerStamp);
			} else if (hasAnswerContent(message)) {
				const fallbackAnswer = validPositive(this.monotonic());
				if (fallbackAnswer !== undefined) facts.answerAtMs = fallbackAnswer;
			}
		}

		const output = message.usage?.output;
		const reasoning = message.usage?.reasoning;
		const raw = message.usage?.provider?.raw;
		if (Number.isSafeInteger(reasoning) && (reasoning as number) >= 0) {
			facts.reasoningTokens = reasoning as number;
		}
		const reportedZero =
			raw !== null &&
			typeof raw === "object" &&
			!Array.isArray(raw) &&
			["output_tokens", "completion_tokens", "outputTokens"].some(
				(key) => Object.hasOwn(raw, key) && (raw as Record<string, unknown>)[key] === 0,
			);
		if (Number.isSafeInteger(output) && ((output as number) > 0 || (output === 0 && reportedZero))) {
			facts.outputTokens = output as number;
			facts.basis = "sdk-reported";
		} else if (facts.basis !== "sdk-reported") {
			const opaque = message.content.some(
				(part) => part.type === "thinking" && (part.redacted || (!part.thinking && part.thinkingSignature)),
			);
			const observed = message.content.some((part) =>
				part.type === "text"
					? !!part.text
					: part.type === "thinking"
						? !!part.thinking
						: !!part.name || (!!part.arguments && Object.keys(part.arguments).length > 0),
			);
			if (observed && !opaque) {
				try {
					facts.outputTokens = estimateTokens(message);
					facts.basis = "sdk-estimate";
				} catch {
					delete facts.outputTokens;
					facts.basis = "unknown";
				}
			} else {
				delete facts.outputTokens;
				facts.basis = "unknown";
			}
		}

		facts.phase = message.content.length || this.delta !== undefined || facts.responseAtMs !== undefined ? "streaming" : "waiting";
		this.sample(true);
		if (final) {
			facts.endedAt = validPositive(this.epoch()) ?? 1;
			facts.phase =
				message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "finished";
		}
	}

	private recordEventClock(stamp: number): void {
		if (this.latestEventMs === undefined || stamp > this.latestEventMs) {
			this.latestEventMs = stamp;
		}
	}

	private sample(force = false): void {
		if (!this.facts || this.facts.endedAt !== undefined) return;
		const wallFromStart = this.start + Math.max(0, this.monotonic() - this.beginMono);
		const now = Math.max(this.latestEventMs ?? wallFromStart, wallFromStart);
		const tick = Math.floor(now / 100);
		if (!force && this.sampleTick === tick) return;
		this.sampleTick = tick;
		this.facts.elapsedMs = Math.max(0, now - this.start);
		if (this.delta !== undefined) this.facts.generationMs = Math.max(0, now - this.delta);
	}

	snapshot(): ResponseMetrics | undefined {
		this.sample();
		return this.facts ? { ...this.facts } : undefined;
	}
}
