// Architecture and invariants: docs/reference/cached-compaction.md
import { performance } from "node:perf_hooks";
import type { StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type CacheRetention,
	contentText,
	getCurrentSystemPrompt,
	getCurrentTools,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type Tool,
	type TranscriptContext,
	type Usage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { CapturedProviderResponse } from "../provider-response-capture.ts";
import { pickCapturedProviderResponse } from "../provider-response-capture.ts";
import { runtimeBuildIdentity } from "../runtime-build.ts";
import { hasReportedUsage } from "../usage-totals.ts";
import {
	type CachedCompactionPlan,
	type CapturedRequestSummary,
	compareSerializedPrefix,
	type PrefixMismatchCategory,
	type WarmRefreshEvidence,
} from "./cached-planner.ts";
import {
	canonicalStringify,
	type RouteApprovalRecord,
	type RouteDescriptor,
	type RuntimeRouteSuspension,
} from "./cached-route.ts";
import type {
	CachedCompactionTelemetryRecorder,
	CachedSummaryCheckpointDetails,
	CachedTelemetryUsage,
} from "./cached-telemetry.ts";
import type { CompactionDetails, CompactionPreparation, CompactionResult } from "./compaction.ts";
import { attachSummaryUsage, SummaryRequestBudget } from "./summary-recovery.ts";
import { computeFileLists, formatFileOperations } from "./utils.ts";

export interface CapturedLiveRequestSnapshot {
	branchLeafId: string;
	routeFingerprint: string;
	thinkingLevel: ThinkingLevel | string;
	cacheRetention?: CacheRetention;
	sessionId?: string;
	model?: Model<any>;
	serializedPayload: unknown;
	contextSnapshot: {
		systemPrompt?: string;
		tools?: Tool[];
		messages: Message[];
	};
	usage?: Usage;
	capturedAtMs: number;
}

interface PendingLivePayload {
	serializedPayload: unknown;
	model?: Model<any>;
	systemPrompt?: string;
	tools?: Tool[];
	messages: Message[];
	cacheRetention?: CacheRetention;
	sessionId?: string;
}

function safeClone<T>(value: T): T {
	try {
		return structuredClone(value);
	} catch {
		return JSON.parse(JSON.stringify(value)) as T;
	}
}

/** Resolve the current runtime build identifier used to match route approvals. */
export function resolveRuntimeBuildId(): string {
	return runtimeBuildIdentity.buildDigest ?? runtimeBuildIdentity.forkCommit ?? runtimeBuildIdentity.version;
}

/**
 * In-memory capture of the last successful live request on the active session branch.
 * Never persisted to disk.
 */
export class LastRequestCapture {
	private captured: CapturedLiveRequestSnapshot | undefined;
	private pending: PendingLivePayload | undefined;
	private warmRefresh: WarmRefreshEvidence | undefined;
	private invalidated = false;

	recordPendingPayload(input: PendingLivePayload): void {
		this.pending = {
			serializedPayload: safeClone(input.serializedPayload),
			model: input.model,
			systemPrompt: input.systemPrompt,
			tools: input.tools ? safeClone(input.tools) : undefined,
			messages: safeClone(input.messages),
			cacheRetention: input.cacheRetention,
			sessionId: input.sessionId,
		};
	}

	commitPendingLiveSuccess(meta: {
		branchLeafId: string;
		routeFingerprint: string;
		thinkingLevel: ThinkingLevel | string;
		usage?: Usage;
		capturedAtMs?: number;
	}): boolean {
		if (!this.pending) return false;
		this.captured = {
			branchLeafId: meta.branchLeafId,
			routeFingerprint: meta.routeFingerprint,
			thinkingLevel: meta.thinkingLevel,
			cacheRetention: this.pending.cacheRetention,
			sessionId: this.pending.sessionId,
			model: this.pending.model,
			serializedPayload: this.pending.serializedPayload,
			contextSnapshot: {
				systemPrompt: this.pending.systemPrompt,
				tools: this.pending.tools,
				messages: this.pending.messages,
			},
			usage: meta.usage ? safeClone(meta.usage) : undefined,
			capturedAtMs: meta.capturedAtMs ?? Date.now(),
		};
		this.pending = undefined;
		this.invalidated = false;
		return true;
	}

	recordLiveSuccess(snapshot: CapturedLiveRequestSnapshot): void {
		this.captured = {
			...snapshot,
			serializedPayload: safeClone(snapshot.serializedPayload),
			contextSnapshot: {
				systemPrompt: snapshot.contextSnapshot.systemPrompt,
				tools: snapshot.contextSnapshot.tools ? safeClone(snapshot.contextSnapshot.tools) : undefined,
				messages: safeClone(snapshot.contextSnapshot.messages),
			},
			usage: snapshot.usage ? safeClone(snapshot.usage) : undefined,
		};
		this.pending = undefined;
		this.invalidated = false;
	}

	recordWarmRefresh(routeFingerprint: string, refreshedAtMs: number = Date.now()): void {
		this.warmRefresh = { routeFingerprint, refreshedAtMs };
	}

	invalidate(): void {
		this.invalidated = true;
		this.pending = undefined;
		this.captured = undefined;
	}

	isInvalidated(): boolean {
		return this.invalidated;
	}

	getCaptured(): CapturedLiveRequestSnapshot | undefined {
		return this.invalidated ? undefined : this.captured;
	}

	getSummary(): CapturedRequestSummary | undefined {
		const cap = this.getCaptured();
		if (!cap) return undefined;
		return {
			branchLeafId: cap.branchLeafId,
			routeFingerprint: cap.routeFingerprint,
			thinkingLevel: cap.thinkingLevel,
			capturedAtMs: cap.capturedAtMs,
			usage: cap.usage,
		};
	}

	getWarmRefresh(): WarmRefreshEvidence | undefined {
		return this.warmRefresh;
	}
}

export interface BuildCachedSummaryInstructionInput {
	boundaryAnchor: string;
	customInstructions?: string;
	previousSummary?: string;
}

/** Build the single trailing user-message text for a cached compaction summary. */
export function buildCachedSummaryInstructionText(input: BuildCachedSummaryInstructionInput): string {
	const parts: string[] = [
		"This is a context compaction checkpoint request, not a new user task.",
		"Do not call any tools. Respond with the summary text only.",
		"",
		`Summarize only the conversation before the first kept message, which begins with or contains this exact boundary anchor: "${input.boundaryAnchor}".`,
		"Messages at and after that boundary remain verbatim in the kept tail; do not claim them as already summarized or repeat them.",
		"",
		"Use this structure:",
		"## Goal",
		"## Constraints & Preferences",
		"## Progress (Done / In Progress / Blocked)",
		"## Key Decisions",
		"## Next Steps",
		"## Critical Context",
	];
	if (input.previousSummary?.trim()) {
		parts.push("", "Incorporate and update this previous compaction summary:", input.previousSummary.trim());
	}
	if (input.customInstructions?.trim()) {
		parts.push("", `Additional focus: ${input.customInstructions.trim()}`);
	}
	return parts.join("\n");
}

/** Build the single trailing user message appended to the captured live prefix. */
export function buildCachedSummaryInstruction(input: BuildCachedSummaryInstructionInput): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text: buildCachedSummaryInstructionText(input) }],
		timestamp: Date.now(),
	};
}

class PrefixMismatchAbortError extends Error {
	readonly mismatchCategory: PrefixMismatchCategory;
	constructor(mismatchCategory: PrefixMismatchCategory) {
		super(`Cached compaction prefix mismatch: ${mismatchCategory}`);
		this.name = "PrefixMismatchAbortError";
		this.mismatchCategory = mismatchCategory;
	}
}

export function usageToTelemetryUsage(usage: Usage | undefined): CachedTelemetryUsage | undefined {
	if (!usage) return undefined;
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
	};
}

function normalizeToolDeclarations(
	tools: readonly Tool[] | undefined,
): Array<{ name: string; description: string; parameters: unknown }> {
	if (!tools) return [];
	return tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
	}));
}

function detectContextDrift(
	captured: CapturedLiveRequestSnapshot,
	overrides: AttemptCachedCompactionOptions["currentContextOverrides"],
): PrefixMismatchCategory | undefined {
	if (!overrides) return undefined;
	if (overrides.model !== undefined && captured.model) {
		const capturedModelId = captured.model.wireId ?? captured.model.id;
		if (overrides.model !== capturedModelId) {
			return "model";
		}
	}
	if (overrides.systemPrompt !== undefined) {
		const capturedSystem =
			captured.contextSnapshot.systemPrompt ??
			getCurrentSystemPrompt(captured.contextSnapshot.messages);
		if (capturedSystem !== undefined && overrides.systemPrompt !== capturedSystem) {
			return "system_prompt";
		}
	}
	if (overrides.tools !== undefined) {
		const capturedTools =
			captured.contextSnapshot.tools ??
			getCurrentTools(captured.contextSnapshot.messages);
		if (
			canonicalStringify(normalizeToolDeclarations(capturedTools)) !==
			canonicalStringify(normalizeToolDeclarations(overrides.tools))
		) {
			return "tools";
		}
	}
	if (overrides.reasoning !== undefined && captured.thinkingLevel !== overrides.reasoning) {
		return "thinking";
	}
	return undefined;
}

function buildCandidatePayloadFromCaptured(
	capturedPayload: unknown,
	trailingUserMessage: UserMessage,
): unknown {
	if (!capturedPayload || typeof capturedPayload !== "object" || Array.isArray(capturedPayload)) {
		return undefined;
	}
	const candidate = safeClone(capturedPayload) as Record<string, unknown>;

	const trailingText = contentText(trailingUserMessage.content);
	if (Array.isArray(candidate.messages)) {
		const sample = candidate.messages[0] as Record<string, unknown> | undefined;
		const useTextBlocks = sample && Array.isArray(sample.content);
		candidate.messages.push({
			role: "user",
			content: useTextBlocks ? [{ type: "text", text: trailingText }] : trailingText,
		});
	} else if (Array.isArray(candidate.input)) {
		candidate.input.push({
			role: "user",
			content: [{ type: "input_text", text: trailingText }],
		});
	} else {
		return undefined;
	}
	return candidate;
}

function recordPrefixMismatchSkip(
	options: AttemptCachedCompactionOptions,
	captured: CapturedLiveRequestSnapshot,
	mismatchCategory: PrefixMismatchCategory,
): AttemptCachedCompactionResult {
	options.telemetry?.recordPlan({
		correlationOperationId: options.correlationOperationId,
		sessionId: captured.sessionId,
		routeId: options.route?.routeId,
		approvalId: options.approval?.approvalId,
		approvalVersion: options.approval?.strategyVersion,
		eligible: false,
		skipReason: "prefix_mismatch",
		prefixCheckResult: "mismatch",
		prefixMismatchCategory: mismatchCategory,
	});
	return {
		outcome: "skipped",
		reason: "prefix_mismatch",
		mismatchCategory,
	};
}

export interface AttemptCachedCompactionOptions {
	capture: LastRequestCapture;
	streamFn: StreamFn;
	preparation?: CompactionPreparation;
	model?: Model<any>;
	apiKey?: string;
	headers?: Record<string, string>;
	env?: Record<string, string>;
	signal?: AbortSignal;
	maxTokens?: number;
	boundaryAnchor?: string;
	customInstructions?: string;
	route?: RouteDescriptor;
	approval?: RouteApprovalRecord;
	plan?: CachedCompactionPlan;
	budget?: SummaryRequestBudget;
	correlationOperationId?: string;
	telemetry?: CachedCompactionTelemetryRecorder;
	routeSuspension?: RuntimeRouteSuspension;
	validateFits?: (summary: string) => number;
	currentContextOverrides?: {
		model?: string;
		systemPrompt?: string;
		tools?: Tool[];
		reasoning?: ThinkingLevel | string;
	};
	candidatePayloadMutator?: (payload: unknown) => unknown;
	onPayload?: (payload: unknown, model: Model<any>) => unknown | Promise<unknown>;
}

export type AttemptCachedCompactionResult =
	| {
			outcome: "committed_cached";
			result: CompactionResult;
			cachedDetails: CachedSummaryCheckpointDetails;
			estimatedTokensAfter?: number;
			cacheReadRatio?: number;
			usageReported: boolean;
	  }
	| {
			outcome: "skipped";
			reason: "prefix_mismatch" | "no_successful_request";
			mismatchCategory?: PrefixMismatchCategory;
	  }
	| {
			outcome: "fallback";
			reason: string;
			validationFailed: boolean;
			cacheReadRatio?: number;
			usageReported: boolean;
			usage?: Usage;
	  };

function classifyProviderError(response: AssistantMessage): string {
	const msg = (response.errorMessage ?? "").toLowerCase();
	if (msg.includes("timeout") || msg.includes("timed out")) return "timeout";
	return "provider_error";
}

function validateCachedSummaryResponse(
	response: AssistantMessage,
	fileOps: CompactionPreparation["fileOps"] | undefined,
	validateFits: ((summary: string) => number) | undefined,
):
	| { ok: true; summary: string; readFiles: string[]; modifiedFiles: string[]; estimatedTokensAfter?: number }
	| { ok: false; reason: string; validationFailed: boolean } {
	if (response.stopReason === "length") {
		return { ok: false, reason: "length_stop", validationFailed: true };
	}
	if (response.stopReason === "toolUse" || response.content.some((block) => block.type === "toolCall")) {
		return { ok: false, reason: "tool_call_returned", validationFailed: true };
	}
	if (response.stopReason === "error") {
		return { ok: false, reason: classifyProviderError(response), validationFailed: false };
	}
	if (response.stopReason === "aborted") {
		return { ok: false, reason: "abort", validationFailed: false };
	}
	if (response.stopReason !== "stop") {
		return { ok: false, reason: "invalid_stop_reason", validationFailed: true };
	}

	const rawText = contentText(response.content).trim();
	if (!rawText) {
		return { ok: false, reason: "empty_output", validationFailed: true };
	}

	const { readFiles, modifiedFiles } = fileOps
		? computeFileLists(fileOps)
		: { readFiles: [] as string[], modifiedFiles: [] as string[] };
	const summary = rawText + formatFileOperations(readFiles, modifiedFiles);

	if (validateFits) {
		try {
			const estimatedTokensAfter = validateFits(summary);
			return { ok: true, summary, readFiles, modifiedFiles, estimatedTokensAfter };
		} catch {
			return { ok: false, reason: "summary_too_large", validationFailed: true };
		}
	}

	return { ok: true, summary, readFiles, modifiedFiles };
}

/**
 * Execute at most one cache-preserving summary request continuing the captured live prefix.
 * Verifies exact prefix match before sending, preserves sessionId/cacheRetention/tools/system/reasoning,
 * and strictly rejects non-stop, tool-call, empty, or over-window responses.
 */
export async function attemptCachedCompaction(
	options: AttemptCachedCompactionOptions,
): Promise<AttemptCachedCompactionResult> {
	const captured = options.capture.getCaptured();
	if (!captured) {
		return { outcome: "skipped", reason: "no_successful_request" };
	}

	const driftCategory = detectContextDrift(captured, options.currentContextOverrides);
	if (driftCategory !== undefined) {
		return recordPrefixMismatchSkip(options, captured, driftCategory);
	}

	const trailingUserMessage = buildCachedSummaryInstruction({
		boundaryAnchor: options.boundaryAnchor ?? "",
		customInstructions: options.customInstructions,
		previousSummary: options.preparation?.previousSummary,
	});

	let candidatePayload = buildCandidatePayloadFromCaptured(
		captured.serializedPayload,
		trailingUserMessage,
	);
	const requestModel = options.model ?? captured.model;
	if (options.onPayload && candidatePayload !== undefined && requestModel) {
		const transformed = await options.onPayload(candidatePayload, requestModel);
		if (transformed !== undefined) {
			candidatePayload = transformed;
		}
	}
	if (options.candidatePayloadMutator && candidatePayload !== undefined) {
		candidatePayload = options.candidatePayloadMutator(candidatePayload);
	}

	const preSendCheck = compareSerializedPrefix(captured.serializedPayload, candidatePayload);
	if (!preSendCheck.matched) {
		return recordPrefixMismatchSkip(options, captured, preSendCheck.mismatchCategory ?? "other");
	}

	if (!requestModel) {
		return { outcome: "skipped", reason: "no_successful_request" };
	}

	const budget = options.budget ?? new SummaryRequestBudget(16, options.correlationOperationId);
	budget.beginStage("history");
	budget.take(options.signal, options.maxTokens);

	const attemptId = globalThis.crypto.randomUUID();
	const startedAtUtc = new Date().toISOString();
	const startMonotonicMs = performance.now();

	const cachedContext = {
		messages: [...captured.contextSnapshot.messages, trailingUserMessage],
	} as TranscriptContext;

	let providerResponse: CapturedProviderResponse | undefined;
	let wireMismatchCategory: PrefixMismatchCategory | undefined;
	const streamOptions: SimpleStreamOptions & {
		performanceCorrelation?: Record<string, unknown>;
	} = {
		maxTokens: options.maxTokens,
		signal: options.signal,
		apiKey: options.apiKey,
		headers: options.headers,
		env: options.env,
		sessionId: captured.sessionId,
		cacheRetention: captured.cacheRetention,
		maxRetries: 0,
		...(requestModel.reasoning && captured.thinkingLevel && captured.thinkingLevel !== "off"
			? { reasoning: captured.thinkingLevel as SimpleStreamOptions["reasoning"] }
			: {}),
		performanceCorrelation: {
			...(options.correlationOperationId ? { correlationOperationId: options.correlationOperationId } : {}),
			purpose: "compaction_cached",
		},
		onResponse: async (response) => {
			providerResponse = pickCapturedProviderResponse(response);
		},
		onPayload: async (wirePayload, payloadModel) => {
			const transformed = options.onPayload ? await options.onPayload(wirePayload, payloadModel) : wirePayload;
			const effective = transformed === undefined ? wirePayload : transformed;
			const wireCheck = compareSerializedPrefix(captured.serializedPayload, effective);
			if (!wireCheck.matched) {
				wireMismatchCategory = wireCheck.mismatchCategory ?? "other";
				throw new PrefixMismatchAbortError(wireMismatchCategory);
			}
			return transformed;
		},
	};

	let response: AssistantMessage;
	try {
		const stream = await options.streamFn(requestModel, cachedContext, streamOptions);
		response = await stream.result();
	} catch (error) {
		if (error instanceof PrefixMismatchAbortError || wireMismatchCategory !== undefined) {
			const category =
				wireMismatchCategory ??
				(error instanceof PrefixMismatchAbortError ? error.mismatchCategory : "other");
			return recordPrefixMismatchSkip(options, captured, category);
		}
		budget.recordThrown(options.signal);
		if (options.signal?.aborted) {
			budget.finish("failed", options.signal);
			throw attachSummaryUsage(error, budget);
		}
		const endMonotonicMs = performance.now();
		options.telemetry?.recordAttempt({
			correlationOperationId: options.correlationOperationId,
			attemptId,
			routeId: options.route?.routeId,
			shapeId: "trailing_user_message_v1",
			startedAtUtc,
			endedAtUtc: new Date().toISOString(),
			startMonotonicMs,
			endMonotonicMs,
			provider: requestModel.provider,
			api: requestModel.api,
			model: requestModel.id,
			validationResult: "rejected",
			errorCategory: "provider_error",
		});
		return {
			outcome: "fallback",
			reason: "provider_error",
			validationFailed: false,
			usageReported: false,
		};
	}

	if (wireMismatchCategory !== undefined) {
		return recordPrefixMismatchSkip(options, captured, wireMismatchCategory);
	}

	budget.recordResponse(response, options.signal, providerResponse);
	if (options.signal?.aborted) {
		budget.finish("failed", options.signal);
		throw attachSummaryUsage(new Error("Compaction cancelled"), budget);
	}

	const endMonotonicMs = performance.now();
	const usageReported = hasReportedUsage(response.usage);
	const denom = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
	const cacheReadRatio = usageReported && denom > 0 ? response.usage.cacheRead / denom : undefined;
	const toolCallAttempted =
		response.stopReason === "toolUse" || response.content.some((block) => block.type === "toolCall");

	const validation = validateCachedSummaryResponse(response, options.preparation?.fileOps, options.validateFits);
	const routeFp = options.route?.fingerprint;

	if (!validation.ok) {
		if (routeFp && options.routeSuspension) {
			if (validation.validationFailed) {
				options.routeSuspension.recordValidationFailure(routeFp);
			} else {
				options.routeSuspension.recordWarmOutcome(routeFp, {
					cacheReadRatio,
					usageReported,
					validationFailed: false,
				});
			}
		}

		options.telemetry?.recordAttempt({
			correlationOperationId: options.correlationOperationId,
			attemptId,
			routeId: options.route?.routeId,
			shapeId: "trailing_user_message_v1",
			startedAtUtc,
			endedAtUtc: new Date().toISOString(),
			startMonotonicMs,
			endMonotonicMs,
			provider: requestModel.provider,
			api: requestModel.api,
			model: requestModel.id,
			stopReason: response.stopReason,
			toolCallAttempted,
			validationResult: validation.reason,
			usage: usageToTelemetryUsage(response.usage),
			cacheReadRatio,
			cacheReadDenominator: denom > 0 ? denom : undefined,
			costSource: usageReported ? "reported" : "estimated",
			...(validation.validationFailed ? {} : { errorCategory: validation.reason }),
		});

		return {
			outcome: "fallback",
			reason: validation.reason,
			validationFailed: validation.validationFailed,
			cacheReadRatio,
			usageReported,
			usage: response.usage,
		};
	}

	let suspensionChanged = false;
	let suspendedNow = false;
	if (routeFp && options.routeSuspension) {
		const wasSuspended = options.routeSuspension.isSuspended(routeFp);
		suspendedNow = options.routeSuspension.recordWarmOutcome(routeFp, {
			cacheReadRatio,
			usageReported,
			validationFailed: false,
		});
		suspensionChanged = !wasSuspended && suspendedNow;
	}

	options.telemetry?.recordAttempt({
		correlationOperationId: options.correlationOperationId,
		attemptId,
		routeId: options.route?.routeId,
		shapeId: "trailing_user_message_v1",
		startedAtUtc,
		endedAtUtc: new Date().toISOString(),
		startMonotonicMs,
		endMonotonicMs,
		provider: requestModel.provider,
		api: requestModel.api,
		model: requestModel.id,
		stopReason: response.stopReason,
		toolCallAttempted: false,
		validationResult: "accepted",
		summaryChars: validation.summary.length,
		summaryTokensEstimate: Math.ceil(validation.summary.length / 4),
		usage: usageToTelemetryUsage(response.usage),
		cacheReadRatio,
		cacheReadDenominator: denom > 0 ? denom : undefined,
		costSource: usageReported ? "reported" : "estimated",
	});

	budget.finish("completed", options.signal);

	const combinedUsage = budget.reported ? budget.usage : undefined;
	const cachedDetails: CachedSummaryCheckpointDetails = {
		strategy: "cached",
		routeId: options.route?.routeId,
		approvalId: options.approval?.approvalId,
		approvalVersion: options.approval?.strategyVersion,
		outcome: "committed_cached",
		correlationOperationId: options.correlationOperationId,
		usage: usageToTelemetryUsage(combinedUsage),
	};

	const details: CompactionDetails = {
		readFiles: validation.readFiles,
		modifiedFiles: validation.modifiedFiles,
		cachedSummary: cachedDetails,
	};

	options.telemetry?.recordOutcome({
		correlationOperationId: options.correlationOperationId,
		sessionId: captured.sessionId,
		routeId: options.route?.routeId,
		outcome: "committed_cached",
		tokensBefore: options.preparation?.tokensBefore,
		tokensAfterEstimate: validation.estimatedTokensAfter,
		attemptUsage: usageToTelemetryUsage(response.usage),
		combinedUsage: usageToTelemetryUsage(combinedUsage),
		committedSummaryChars: validation.summary.length,
		routeSuspensionChanged: suspensionChanged,
		routeSuspended: suspendedNow,
	});

	return {
		outcome: "committed_cached",
		cachedDetails,
		estimatedTokensAfter: validation.estimatedTokensAfter,
		cacheReadRatio,
		usageReported,
		result: {
			summary: validation.summary,
			firstKeptEntryId: options.preparation?.firstKeptEntryId ?? "",
			tokensBefore: options.preparation?.tokensBefore ?? 0,
			...(validation.estimatedTokensAfter !== undefined
				? { estimatedTokensAfter: validation.estimatedTokensAfter }
				: {}),
			usage: combinedUsage,
			...(response.responseId ? { responseId: response.responseId } : {}),
			...(providerResponse ? { providerResponse } : {}),
			...budget.stageAttribution(),
			details,
		},
	};
}
