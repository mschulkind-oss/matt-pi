import { performance } from "node:perf_hooks";
import { type CapturedProviderResponse, capturedRequestId } from "../provider-response-capture.ts";
import { type AssistantMessage, contentText, isContextOverflow, type Usage } from "@earendil-works/pi-ai";
import { perfMark } from "../startup-perf.ts";
import { combineUsage, hasReportedUsage } from "../usage-totals.ts";

type SummaryStage = "history" | "turn_prefix" | "branch" | "unscoped";
type SummaryCause =
	| "complete"
	| "length"
	| "context_overflow"
	| "provider_error"
	| "response_aborted"
	| "incomplete"
	| "signal_aborted"
	| "tool_call"
	| "empty"
	| "thrown"
	| "budget_exhausted"
	| "unknown";

let summaryOperationSequence = 0;

/** Every stage response summed into one operation's usage, in request order. */
export interface SummaryStageAttribution {
	providerResponses?: CapturedProviderResponse[];
	requestIds?: string[];
	responseIds?: string[];
}

/** One operation's producer-attempt limit, including transient retries and refinement calls. */
export class SummaryRequestBudget {
	used = 0;
	usage: Usage | undefined;
	/** True once any recorded response carried provider-reported usage (a reported zero counts). */
	reported = false;
	readonly limit: number;
	readonly correlationOperationId?: string;
	// The perf envelope supplies process identity; the sequence distinguishes concurrent operations.
	private readonly operationId = ++summaryOperationSequence;
	private readonly started = performance.now();
	private requestStarted = this.started;
	private stage: SummaryStage = "unscoped";
	private begun = false;
	mode: SummaryRecoveryDetails["mode"] = "direct";
	private cause: SummaryCause = "unknown";
	constructor(limit = 16, correlationOperationId?: string) {
		this.limit = limit;
		this.correlationOperationId = correlationOperationId;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
			throw new Error("Summary request budget must be 1–64");
	}
	private emitPerfMark(event: string, detail: Record<string, string | number | boolean | null>): void {
		perfMark(
			event,
			this.correlationOperationId ? { ...detail, correlationOperationId: this.correlationOperationId } : detail,
		);
	}
	/** Name only the built-in summary stage; never record instructions or provider payloads. */
	beginStage(stage: SummaryStage): void {
		// Producer-only callers have request events, but do not own a checkpoint operation's lifecycle.
		if (!this.begun) {
			this.begun = true;
			this.emitPerfMark("summary_operation_start", { operationId: this.operationId });
		}
		this.stage = stage;
		this.emitPerfMark("summary_stage_start", { operationId: this.operationId, stage, requests: this.used });
	}
	/** End the operation independently of whether any provider reported usage. */
	finish(stop: "completed" | "failed", signal?: AbortSignal): void {
		this.emitPerfMark("summary_operation_end", {
			operationId: this.operationId,
			stage: this.stage,
			mode: this.mode,
			stop,
			cause:
				stop === "completed"
					? "complete"
					: signal?.aborted && (this.cause === "unknown" || this.cause === "complete")
						? "signal_aborted"
						: this.cause === "complete"
							? "unknown"
							: this.cause,
			signalAborted: signal?.aborted ? 1 : 0,
			requests: this.used,
			elapsedMs: performance.now() - this.started,
		});
	}
	/** Check capacity without counting a request that has not started. */
	assertAvailable(signal?: AbortSignal): void {
		signal?.throwIfAborted();
		if (this.used >= this.limit) {
			this.cause = "budget_exhausted";
			throw new Error(`Summary request budget exhausted after ${this.used} requests; no checkpoint was accepted`);
		}
	}
	/** Start one producer attempt, not necessarily one wire request; the cap is requested, not wire-verified. */
	take(signal?: AbortSignal, maxTokens?: number): void {
		this.assertAvailable(signal);
		this.used++;
		this.requestStarted = performance.now();
		this.emitPerfMark("summary_request_start", {
			operationId: this.operationId,
			stage: this.stage,
			mode: this.mode,
			requests: this.used,
			elapsedMs: this.requestStarted - this.started,
			requestedMaxTokens: maxTokens ?? null,
		});
	}
	/** Record only closed outcomes and numeric usage, including incomplete and aborted responses. */
	lastResponseId?: string;
	lastProviderResponse?: CapturedProviderResponse;
	private readonly stageProviderResponses: CapturedProviderResponse[] = [];
	private readonly stageRequestIds: string[] = [];
	private readonly stageResponseIds: string[] = [];

	recordResponse(
		response: AssistantMessage,
		signal?: AbortSignal,
		providerResponse?: CapturedProviderResponse,
	): void {
		this.record(response.usage);
		if (response.responseId) this.lastResponseId = response.responseId;
		if (providerResponse) this.lastProviderResponse = providerResponse;
		if (response.responseId) this.stageResponseIds.push(response.responseId);
		if (providerResponse) {
			this.stageProviderResponses.push(providerResponse);
			const requestId = capturedRequestId(providerResponse);
			if (requestId) this.stageRequestIds.push(requestId);
		}
		switch (response.stopReason) {
			case "aborted":
				this.cause = "response_aborted";
				break;
			case "pending":
			case "deferred":
				this.cause = "incomplete";
				break;
			case "length":
				this.cause = "length";
				break;
			case "error":
				this.cause = isContextOverflow(response) ? "context_overflow" : "provider_error";
				break;
			default:
				this.cause =
					response.stopReason === "toolUse" || response.content.some((block) => block.type === "toolCall")
						? "tool_call"
						: contentText(response.content).trim()
							? "complete"
							: "empty";
		}
		this.emitPerfMark("summary_request_end", {
			operationId: this.operationId,
			stage: this.stage,
			mode: this.mode,
			requests: this.used,
			stop: response.stopReason,
			cause: this.cause,
			signalAborted: signal?.aborted ? 1 : 0,
			usageReported: hasReportedUsage(response.usage) ? 1 : 0,
			elapsedMs: performance.now() - this.requestStarted,
			input: response.usage.input,
			output: response.usage.output,
			cacheRead: response.usage.cacheRead,
			cacheWrite: response.usage.cacheWrite,
			reasoning: response.usage.reasoning ?? null,
			totalTokens: response.usage.totalTokens,
		});
	}
	/** Ordered stage facts for every recorded response; empty lists are omitted. */
	stageAttribution(): SummaryStageAttribution {
		return {
			...(this.stageProviderResponses.length ? { providerResponses: [...this.stageProviderResponses] } : {}),
			...(this.stageRequestIds.length ? { requestIds: [...this.stageRequestIds] } : {}),
			...(this.stageResponseIds.length ? { responseIds: [...this.stageResponseIds] } : {}),
		};
	}
	/** A throw does not establish a timeout or user cancellation; only the supplied signal is known. */
	recordThrown(signal?: AbortSignal): void {
		this.cause = signal?.aborted ? "signal_aborted" : "thrown";
		this.emitPerfMark("summary_request_end", {
			operationId: this.operationId,
			stage: this.stage,
			mode: this.mode,
			requests: this.used,
			stop: "threw",
			cause: this.cause,
			elapsedMs: performance.now() - this.requestStarted,
		});
	}
	record(usage: Usage | undefined): void {
		if (usage) this.usage = this.usage ? combineUsage(this.usage, usage) : usage;
		if (hasReportedUsage(usage)) this.reported = true;
	}
}

export interface SummaryUsageFacts {
	usage: Usage;
	requests: number;
	responseId?: string;
	providerResponse?: CapturedProviderResponse;
}
const failedSummaryUsage = new WeakMap<object, SummaryUsageFacts>();

/** Remember the paid usage of a summary operation that is about to fail. Returns the (possibly wrapped) error to rethrow. */
export function attachSummaryUsage(error: unknown, budget: SummaryRequestBudget): unknown {
	const target = typeof error === "object" && error !== null ? error : new Error(String(error));
	if (budget.usage && budget.reported) {
		failedSummaryUsage.set(target, {
			usage: budget.usage,
			requests: budget.used,
			...(budget.lastResponseId ? { responseId: budget.lastResponseId } : {}),
			...(budget.lastProviderResponse ? { providerResponse: budget.lastProviderResponse } : {}),
		});
	}
	return target;
}

export function getSummaryUsage(error: unknown): SummaryUsageFacts | undefined {
	return typeof error === "object" && error !== null ? failedSummaryUsage.get(error) : undefined;
}

export interface SourceFragment {
	observation: number;
	start: number;
	end: number;
	totalCharacters: number;
}
export interface SummaryRecoveryDetails {
	mode: "direct" | "concise" | "refine";
	requests: number;
	observationCount: number;
	fragments: SourceFragment[];
}
interface RecoveryOptions {
	observations: string[];
	previousSummary?: string;
	budget: SummaryRequestBudget;
	signal?: AbortSignal;
	prompt(source: string, previous: string | undefined, concise: boolean): string;
	fits(prompt: string): boolean;
	/** The actual provider producer consumes the shared budget, including its transient retries. */
	call(prompt: string): Promise<AssistantMessage>;
}

function completedText(response: AssistantMessage): string | undefined {
	if (response.stopReason === "pending" || response.stopReason === "deferred")
		throw new Error("Summarization did not complete; no partial checkpoint was accepted");
	if (response.stopReason === "aborted") throw new Error("Summarization aborted; no partial checkpoint was accepted");
	if (response.stopReason === "error") {
		if (isContextOverflow(response)) return undefined;
		throw new Error(`Summarization failed: ${response.errorMessage || "unknown provider error"}`);
	}
	if (response.content.some((block) => block.type === "toolCall") || response.stopReason === "toolUse") {
		throw new Error("Summarization attempted to call a tool");
	}
	if (response.stopReason === "length") return undefined;
	const text = contentText(response.content);
	return text.trim() ? text : undefined;
}

/** Complete-source sequential refinement: each accepted result merges the preceding checkpoint with the next source fragment. */
export async function summarizeBounded(
	options: RecoveryOptions,
): Promise<{ text: string; recovery: SummaryRecoveryDetails }> {
	const { observations, previousSummary, budget, signal, prompt, fits, call } = options;
	const fragments: SourceFragment[] = [];
	const result = (text: string, mode: SummaryRecoveryDetails["mode"]) => ({
		text,
		recovery: { mode, requests: budget.used, observationCount: observations.length, fragments },
	});
	const request = async (text: string): Promise<string | undefined> => {
		budget.assertAvailable(signal);
		const response = await call(text);
		signal?.throwIfAborted();
		return completedText(response);
	};
	const fullSource = observations.join("\n\n");
	for (const concise of [false, true]) {
		budget.mode = concise ? "concise" : "direct";
		const text = prompt(fullSource, previousSummary, concise);
		if (!fits(text)) continue;
		const complete = await request(text);
		if (complete !== undefined) {
			for (const [observation, source] of observations.entries())
				fragments.push({ observation, start: 0, end: source.length, totalCharacters: source.length });
			return result(complete, concise ? "concise" : "direct");
		}
	}
	budget.mode = "refine";
	let rolling = previousSummary;
	for (let observation = 0; observation < observations.length; observation++) {
		const source = observations[observation];
		const groupSource = (end: number) =>
			observations
				.slice(observation, end)
				.map(
					(text, offset) =>
						`<source-observation index="${observation + offset + 1}/${observations.length}">\n${text}\n</source-observation>`,
				)
				.join("\n\n");
		let groupEnd = observation + 1;
		while (groupEnd < observations.length && fits(prompt(groupSource(groupEnd + 1), rolling, true))) groupEnd++;
		if (groupEnd > observation + 1) {
			const complete = await request(prompt(groupSource(groupEnd), rolling, true));
			if (complete !== undefined) {
				rolling = complete;
				for (let index = observation; index < groupEnd; index++)
					fragments.push({
						observation: index,
						start: 0,
						end: observations[index].length,
						totalCharacters: observations[index].length,
					});
				observation = groupEnd - 1;
				continue;
			}
		}
		let start = 0;
		// An empty observation still has explicit coverage, without manufacturing a provider call.
		if (!source.length) fragments.push({ observation, start: 0, end: 0, totalCharacters: 0 });
		while (start < source.length) {
			signal?.throwIfAborted();
			const fragmentPrompt = (end: number) =>
				prompt(
					`<source-fragment observation="${observation + 1}/${observations.length}" characters="${start}-${end}/${source.length}">\n${source.slice(start, end)}\n</source-fragment>`,
					rolling,
					true,
				);
			let low = start + 1,
				high = source.length,
				end = start;
			while (low <= high) {
				const mid = Math.floor((low + high) / 2);
				if (fits(fragmentPrompt(mid))) {
					end = mid;
					low = mid + 1;
				} else high = mid - 1;
			}
			if (end === start)
				throw new Error(
					"Previous checkpoint, summary contract, and next source fragment cannot fit physical capacity; nothing was discarded",
				);
			// Do not split a UTF-16 surrogate pair across provider requests.
			if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end--;
			if (end === start) throw new Error("The next complete source character cannot fit the summary request");
			for (;;) {
				const complete = await request(fragmentPrompt(end));
				if (complete !== undefined) {
					rolling = complete;
					fragments.push({ observation, start, end, totalCharacters: source.length });
					start = end;
					break;
				}
				if (end - start > 1) {
					end = start + Math.max(1, Math.floor((end - start) / 2));
					if (end < source.length && /[\uD800-\uDBFF]/.test(source[end - 1])) end--;
					if (end === start)
						throw new Error("A complete source character cannot be summarized within the output limit");
				}
				// A one-character fragment can retry only until the same operation budget is exhausted.
			}
		}
	}
	if (!fragments.some((fragment) => fragment.end > fragment.start) || !rolling?.trim())
		throw new Error("Summarization produced no complete checkpoint");
	return result(rolling, "refine");
}

/** The ordered stage facts of a finished summary result, for persisting alongside its usage. */
export function pickSummaryStageAttribution(result: SummaryStageAttribution): SummaryStageAttribution {
	return {
		...(result.providerResponses ? { providerResponses: result.providerResponses } : {}),
		...(result.requestIds ? { requestIds: result.requestIds } : {}),
		...(result.responseIds ? { responseIds: result.responseIds } : {}),
	};
}
