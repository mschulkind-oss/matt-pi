import type { AssistantMessage } from "@earendil-works/pi-ai";
import { estimateTokens } from "./compaction/compaction.ts";

/** Numeric-only local observations. Never includes content, signatures, or provider identifiers. */
export interface ResponseMetrics {
	version: 1;
	startedAt: number;
	elapsedMs: number;
	/**
	 * When the provider's response stream opened: its first event, after connection setup and
	 * any retries. Absent on transports that report the response only once it has streamed.
	 */
	responseAt?: number;
	/** Monotonic milliseconds from the request's start to `responseAt`: the connecting phase. */
	connectMs?: number;
	firstDeltaAt?: number;
	/** When the response first produced answer content: visible text or a tool call. */
	answerAt?: number;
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
	facts: ResponseMetrics;
	clock: string;
	rate: string;
	label: string;
}
/** Rates over a shorter window are noise, not signal: a few tokens over tens
 * of ms reads as hundreds of tok/s, then snaps when real usage lands. Until
 * a full second has elapsed the view holds "? tok/s", for reported and
 * estimated output alike (an estimate spike would otherwise wear a "~"
 * prefix and look measured). */
const MIN_ELAPSED_MS_FOR_RATE = 1000;
export function responseMetricsView(facts: ResponseMetrics): ResponseMetricsView {
	const prefix = facts.basis === "sdk-estimate" ? "~" : "";
	const compact = (n: number) =>
		n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
	const output = facts.outputTokens === undefined ? "?" : `${prefix}${compact(facts.outputTokens)}`;
	const rate =
		facts.outputTokens === undefined || facts.elapsedMs < MIN_ELAPSED_MS_FOR_RATE
			? "? tok/s"
			: `${prefix}${((facts.outputTokens * 1000) / facts.elapsedMs).toFixed(1)} tok/s`;
	const elapsed = elapsedSpan(facts.elapsedMs);
	const clock = `${elapsed} ↓ ${output}`;
	return { facts: { ...facts }, clock, rate, label: `${clock} ${rate}` };
}
/** One elapsed span, in the shape every request clock in the fork uses. */
function elapsedSpan(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	return ms >= 60000 ? `${Math.floor(seconds / 60)}m${seconds % 60}s` : `${(ms / 1000).toFixed(1)}s`;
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
 * will appear. Phase text only: the row's time comes from the shared elapsed column
 * (`formatActivityRow` via `formatActivityElapsed`), so no clock is embedded here.
 * Undefined once the request ended (error, abort, finished) or produced answer
 * content, which is where the streamed response's own stats take over.
 *
 * `connecting` is the connection setup the provider reported up to the response's first event;
 * `awaiting first token` is the wait after it. Only when `responseAt` was never observed is the
 * request still wholly in setup. Reasoning that streams before any answer reports a count,
 * because a count is the only progress it has.
 */
export function preStreamPhaseLabel(facts: ResponseMetrics): string | undefined {
	if (facts.endedAt !== undefined || facts.answerAt !== undefined) return undefined;
	const deltas = facts.reasoningDeltas;
	if (deltas) return `thinking · ${deltas}`;
	if (facts.connectMs === undefined) return "awaiting first token";
	return "connecting · awaiting first token";
}
export function validResponseMetrics(value: unknown): value is ResponseMetrics {
	if (!value || typeof value !== "object") return false;
	const x = value as ResponseMetrics;
	const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
	const nonnegative = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
	return (
		Object.keys(x).every((key) =>
			[
				"version",
				"startedAt",
				"elapsedMs",
				"responseAt",
				"connectMs",
				"firstDeltaAt",
				"answerAt",
				"generationMs",
				"reasoningDeltas",
				"endedAt",
				"outputTokens",
				"reasoningTokens",
				"basis",
				"phase",
			].includes(key),
		) &&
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
		(x.responseAt === undefined || positive(x.responseAt)) &&
		(x.reasoningDeltas === undefined ||
			(Number.isSafeInteger(x.reasoningDeltas) && nonnegative(x.reasoningDeltas))) &&
		(x.firstDeltaAt === undefined || positive(x.firstDeltaAt)) &&
		(x.answerAt === undefined || positive(x.answerAt)) &&
		(x.endedAt === undefined || positive(x.endedAt))
	);
}
/** Snapshots replace cumulative usage; they are never added. Normalized zero has no attestation. */
export class ResponseMetricsTracker {
	private facts?: ResponseMetrics;
	private start = 0;
	private delta?: number;
	private sampleTick = -1;
	private monotonic: () => number;
	private epoch: () => number;
	constructor(monotonic: () => number = () => performance.now(), epoch: () => number = Date.now) {
		this.monotonic = monotonic;
		this.epoch = epoch;
	}
	reset(): void {
		this.facts = undefined;
		this.delta = undefined;
		this.sampleTick = -1;
	}
	begin(timestamp: number): void {
		this.reset();
		if (!Number.isFinite(timestamp) || timestamp <= 0) return;
		this.start = this.monotonic();
		this.facts = { version: 1, startedAt: timestamp, elapsedMs: 0, basis: "unknown", phase: "waiting" };
	}
	/** The provider's response stream opened: connection setup is over, its first event is due. */
	markResponse(): void {
		const facts = this.facts;
		if (!facts || facts.endedAt !== undefined || facts.responseAt !== undefined) return;
		facts.connectMs = Math.max(0, this.monotonic() - this.start);
		facts.responseAt = this.epoch();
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
	observe(message: AssistantMessage, nonemptyDelta = false, final = false): void {
		const facts = this.facts;
		if (!facts || facts.endedAt !== undefined) return;
		if (nonemptyDelta && this.delta === undefined) {
			this.delta = this.monotonic();
			facts.firstDeltaAt = this.epoch();
		}
		if (facts.answerAt === undefined && hasAnswerContent(message)) facts.answerAt = this.epoch();
		const output = message.usage?.output;
		const reasoning = message.usage?.reasoning;
		const raw = message.usage?.provider?.raw;
		if (Number.isSafeInteger(reasoning) && (reasoning as number) >= 0) facts.reasoningTokens = reasoning as number;
		const reportedZero =
			raw !== null &&
			typeof raw === "object" &&
			!Array.isArray(raw) &&
			["output_tokens", "completion_tokens", "outputTokens"].some(
				(key) => Object.hasOwn(raw, key) && (raw as Record<string, unknown>)[key] === 0,
			);
		if (Number.isSafeInteger(output) && (output > 0 || (output === 0 && reportedZero))) {
			facts.outputTokens = output;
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
		facts.phase = message.content.length || this.delta !== undefined ? "streaming" : "waiting";
		this.sample(true);
		if (final) {
			facts.endedAt = this.epoch();
			facts.phase =
				message.stopReason === "error" ? "error" : message.stopReason === "aborted" ? "aborted" : "finished";
		}
	}
	private sample(force = false): void {
		if (!this.facts || this.facts.endedAt !== undefined) return;
		const now = this.monotonic();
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
