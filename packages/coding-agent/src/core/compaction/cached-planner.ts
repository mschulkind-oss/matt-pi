// Architecture and invariants: docs/reference/cached-compaction.md
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "../session-manager.ts";
import { canonicalStringify, type RouteApprovalRecord, type RouteDescriptor } from "./cached-route.ts";

export const CACHED_COMPACTION_STRATEGY_VERSION = 1;
export const CACHED_COMPACTION_SERIALIZER_VERSION = 1;
export const DEFAULT_FRESHNESS_WINDOW_MS = 5 * 60 * 1000;

export type CompactionTrigger = "manual" | "threshold" | "overflow";

export type TtlSource = "declared" | "approval_evidence" | "default_5m" | string;

export type CachedCompactionSkipReason =
	| "disabled"
	| "overflow"
	| "trigger_not_enabled"
	| "route_unapproved"
	| "stale_build_or_serializer"
	| "route_suspended"
	| "no_successful_request"
	| "route_or_thinking_mismatch"
	| "no_cache_evidence"
	| "cache_too_old"
	| "branch_or_tail_invalidated"
	| "insufficient_room"
	| "no_unique_anchor"
	| "incomplete_pricing"
	| "cached_cost_not_lower";

export interface RoutePricingSnapshot {
	/** Dollars per 1M input tokens. */
	inputPerMillion: number;
	/** Dollars per 1M output tokens. */
	outputPerMillion: number;
	/** Dollars per 1M cache-read tokens. */
	cacheReadPerMillion: number;
	/** Dollars per 1M cache-write tokens, if applicable. */
	cacheWritePerMillion?: number;
}

export interface CapturedRequestSummary {
	branchLeafId: string;
	routeFingerprint: string;
	thinkingLevel: ThinkingLevel | string;
	capturedAtMs: number;
	usage?: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">;
}

export interface WarmRefreshEvidence {
	routeFingerprint: string;
	refreshedAtMs: number;
}

export interface CachedCompactionPlanInput {
	enabled: boolean;
	trigger: CompactionTrigger;
	nowMs: number;
	buildId: string;
	strategyVersion?: number;
	serializerVersion?: number;
	route?: RouteDescriptor;
	approval?: RouteApprovalRecord;
	suspended: boolean;
	lastRequest?: CapturedRequestSummary;
	warmRefresh?: WarmRefreshEvidence;
	declaredTtlMs?: number;
	currentBranchLeafId?: string;
	currentThinkingLevel?: ThinkingLevel | string;
	tailInvalidated?: boolean;
	hasUnfinishedToolTurn?: boolean;
	hasInterveningUserMessage?: boolean;
	prefixTokens?: number;
	trailingInstructionTokens?: number;
	summaryMaxTokens?: number;
	workingWindow?: number;
	boundaryAnchor?: string;
	pricing?: RoutePricingSnapshot;
	standaloneSummaryPromptTokens?: number;
}

export interface CachedCompactionPlan {
	eligible: boolean;
	skipReason?: CachedCompactionSkipReason;
	ttlMs?: number;
	ttlSource?: TtlSource;
	ageMs?: number;
	estimatedCachedPromptMicroDollars?: number;
	estimatedStandalonePromptMicroDollars?: number;
}

export type PrefixMismatchCategory =
	| "payload_unavailable"
	| "model"
	| "system_prompt"
	| "tools"
	| "routing"
	| "thinking"
	| "cache_control"
	| "messages_prefix"
	| "trailing_message"
	| "other";

export interface PrefixComparisonResult {
	matched: boolean;
	mismatchCategory?: PrefixMismatchCategory;
	previousMessageCount?: number;
	candidateMessageCount?: number;
}

/**
 * Convert token count and dollars-per-million price to integer microdollars
 * (1 USD = 1_000_000 microdollars, so 1 token = pricePerMillion microdollars).
 */
export function estimateMicroDollars(tokens: number, pricePerMillion: number): number {
	return Math.round(tokens * pricePerMillion);
}

function resolveFreshnessWindow(
	declaredTtlMs: number | undefined,
	approval: RouteApprovalRecord,
): { ttlMs: number; ttlSource: TtlSource } {
	if (typeof declaredTtlMs === "number" && Number.isFinite(declaredTtlMs) && declaredTtlMs > 0) {
		return { ttlMs: declaredTtlMs, ttlSource: "declared" };
	}
	if (typeof approval.ttlMs === "number" && Number.isFinite(approval.ttlMs) && approval.ttlMs > 0) {
		return { ttlMs: approval.ttlMs, ttlSource: approval.ttlSource ?? "approval_evidence" };
	}
	return { ttlMs: DEFAULT_FRESHNESS_WINDOW_MS, ttlSource: "default_5m" };
}

function hasCompletePricing(pricing: RoutePricingSnapshot | undefined): pricing is RoutePricingSnapshot {
	if (!pricing) return false;
	return (
		typeof pricing.inputPerMillion === "number" &&
		Number.isFinite(pricing.inputPerMillion) &&
		pricing.inputPerMillion > 0 &&
		typeof pricing.outputPerMillion === "number" &&
		Number.isFinite(pricing.outputPerMillion) &&
		pricing.outputPerMillion > 0 &&
		typeof pricing.cacheReadPerMillion === "number" &&
		Number.isFinite(pricing.cacheReadPerMillion) &&
		pricing.cacheReadPerMillion > 0
	);
}

/**
 * Pure eligibility gauntlet enforcing every condition in docs/reference/cached-compaction.md in exact order.
 * First failing condition is returned as `skipReason`.
 */
export function planCachedCompaction(input: CachedCompactionPlanInput): CachedCompactionPlan {
	const expectedStrategy = input.strategyVersion ?? CACHED_COMPACTION_STRATEGY_VERSION;
	const expectedSerializer = input.serializerVersion ?? CACHED_COMPACTION_SERIALIZER_VERSION;

	// 1. Feature enabled
	if (!input.enabled) {
		return { eligible: false, skipReason: "disabled" };
	}

	// 2. Trigger (manual + threshold eligible; overflow always standalone)
	if (input.trigger === "overflow") {
		return { eligible: false, skipReason: "overflow" };
	}
	if (input.trigger !== "manual" && input.trigger !== "threshold") {
		return { eligible: false, skipReason: "trigger_not_enabled" };
	}

	// 3. Route approved (exact match, build/strategy/serializer current, trigger enabled, not suspended)
	if (!input.route || !input.approval || input.approval.enabled === false) {
		return { eligible: false, skipReason: "route_unapproved" };
	}
	if (input.approval.routeFingerprint !== input.route.fingerprint) {
		return { eligible: false, skipReason: "route_unapproved" };
	}
	if (
		input.approval.buildId !== input.buildId ||
		input.approval.strategyVersion !== expectedStrategy ||
		input.approval.serializerVersion !== expectedSerializer
	) {
		return { eligible: false, skipReason: "stale_build_or_serializer" };
	}
	if (!input.approval.triggers.includes(input.trigger)) {
		return { eligible: false, skipReason: "trigger_not_enabled" };
	}
	if (input.suspended) {
		return { eligible: false, skipReason: "route_suspended" };
	}

	// 4. Last request (exists, same route and thinking level)
	if (!input.lastRequest) {
		return { eligible: false, skipReason: "no_successful_request" };
	}
	if (
		input.lastRequest.routeFingerprint !== input.route.fingerprint ||
		(input.currentThinkingLevel !== undefined && input.lastRequest.thinkingLevel !== input.currentThinkingLevel)
	) {
		return { eligible: false, skipReason: "route_or_thinking_mismatch" };
	}

	// 5. Warm evidence (reported cache read/write activity; warm refresh on same route)
	const usage = input.lastRequest.usage;
	const hasWarmActivity =
		usage !== undefined &&
		((typeof usage.cacheRead === "number" && usage.cacheRead > 0) ||
			(typeof usage.cacheWrite === "number" && usage.cacheWrite > 0));
	if (!hasWarmActivity) {
		return { eligible: false, skipReason: "no_cache_evidence" };
	}
	if (input.warmRefresh && input.warmRefresh.routeFingerprint !== input.route.fingerprint) {
		return { eligible: false, skipReason: "route_or_thinking_mismatch" };
	}

	// 6. Freshness (declared TTL -> approval evidence -> 5-minute default)
	const { ttlMs, ttlSource } = resolveFreshnessWindow(input.declaredTtlMs, input.approval);
	const lastCacheActivityMs =
		input.warmRefresh && input.warmRefresh.routeFingerprint === input.route.fingerprint
			? Math.max(input.lastRequest.capturedAtMs, input.warmRefresh.refreshedAtMs)
			: input.lastRequest.capturedAtMs;
	const ageMs = input.nowMs - lastCacheActivityMs;
	if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > ttlMs) {
		return { eligible: false, skipReason: "cache_too_old", ttlMs, ttlSource, ageMs };
	}

	// 7. Branch and tail
	if (
		input.tailInvalidated ||
		input.hasUnfinishedToolTurn ||
		input.hasInterveningUserMessage ||
		(input.currentBranchLeafId !== undefined && input.lastRequest.branchLeafId !== input.currentBranchLeafId)
	) {
		return { eligible: false, skipReason: "branch_or_tail_invalidated", ttlMs, ttlSource, ageMs };
	}

	// 8. Room
	const prefixTokens = input.prefixTokens ?? NaN;
	const trailingTokens = input.trailingInstructionTokens ?? 0;
	const summaryMaxTokens = input.summaryMaxTokens ?? NaN;
	const workingWindow = input.workingWindow ?? NaN;
	if (
		!Number.isFinite(prefixTokens) ||
		!Number.isFinite(trailingTokens) ||
		!Number.isFinite(summaryMaxTokens) ||
		!Number.isFinite(workingWindow) ||
		workingWindow <= 0 ||
		prefixTokens + trailingTokens + summaryMaxTokens > workingWindow
	) {
		return { eligible: false, skipReason: "insufficient_room", ttlMs, ttlSource, ageMs };
	}

	// 9. Anchor
	if (typeof input.boundaryAnchor !== "string" || input.boundaryAnchor.trim().length === 0) {
		return { eligible: false, skipReason: "no_unique_anchor", ttlMs, ttlSource, ageMs };
	}

	// 10. Pricing/limits & Economics (missing or zero prices are never treated as free)
	if (!hasCompletePricing(input.pricing)) {
		return { eligible: false, skipReason: "incomplete_pricing", ttlMs, ttlSource, ageMs };
	}
	const standaloneTokens = input.standaloneSummaryPromptTokens ?? NaN;
	if (!Number.isFinite(standaloneTokens) || standaloneTokens <= 0) {
		return { eligible: false, skipReason: "incomplete_pricing", ttlMs, ttlSource, ageMs };
	}

	const estimatedCachedPromptMicroDollars =
		estimateMicroDollars(prefixTokens, input.pricing.cacheReadPerMillion) +
		estimateMicroDollars(trailingTokens, input.pricing.inputPerMillion);
	const estimatedStandalonePromptMicroDollars = estimateMicroDollars(standaloneTokens, input.pricing.inputPerMillion);

	if (estimatedCachedPromptMicroDollars >= estimatedStandalonePromptMicroDollars) {
		return {
			eligible: false,
			skipReason: "cached_cost_not_lower",
			ttlMs,
			ttlSource,
			ageMs,
			estimatedCachedPromptMicroDollars,
			estimatedStandalonePromptMicroDollars,
		};
	}

	return {
		eligible: true,
		ttlMs,
		ttlSource,
		ageMs,
		estimatedCachedPromptMicroDollars,
		estimatedStandalonePromptMicroDollars,
	};
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

function extractEntryText(entry: SessionEntry | { message?: { content?: unknown }; content?: unknown }): string {
	if (!entry || typeof entry !== "object") return "";
	if ("message" in entry && entry.message && typeof entry.message === "object") {
		return extractTextFromContent((entry.message as { content?: unknown }).content);
	}
	if ("content" in entry) {
		return extractTextFromContent((entry as { content?: unknown }).content);
	}
	return "";
}

const MAX_ANCHOR_LENGTH = 160;
const PREFERRED_MIN_ANCHOR_LINE_LENGTH = 8;

/**
 * Extract a unique text boundary anchor from the first kept entry,
 * verifying it does not appear in earlier summarized messages.
 * Returns undefined for image-only, empty, or non-unique entries.
 */
export function extractBoundaryAnchor(
	firstKeptEntry: SessionEntry | { message?: { content?: unknown }; content?: unknown } | undefined,
	earlierMessages: ReadonlyArray<{ role?: unknown; content?: unknown; message?: { content?: unknown } }>,
): string | undefined {
	if (!firstKeptEntry) return undefined;
	const text = extractEntryText(firstKeptEntry).trim();
	if (text.length === 0) return undefined;

	const earlierCorpus = earlierMessages
		.map((msg) => extractEntryText(msg))
		.filter((t) => t.length > 0)
		.join("\n");

	const rawLines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);

	const preferredLines = rawLines.filter((line) => line.length >= PREFERRED_MIN_ANCHOR_LINE_LENGTH);
	const candidates = preferredLines.length > 0 ? [...preferredLines, ...rawLines] : rawLines;

	for (const line of candidates) {
		const clipped = line.slice(0, MAX_ANCHOR_LENGTH).trim();
		if (clipped.length === 0) continue;
		if (!earlierCorpus.includes(clipped)) {
			return clipped;
		}
	}

	const fullClipped = text.slice(0, MAX_ANCHOR_LENGTH).trim();
	if (fullClipped.length > 0 && !earlierCorpus.includes(fullClipped)) {
		return fullClipped;
	}

	return undefined;
}

const SYSTEM_KEYS = ["system", "systemPrompt", "instructions"] as const;
const TOOL_KEYS = ["tools", "tool_choice", "toolChoice"] as const;
const ROUTING_KEYS = ["provider", "openRouterRouting", "vercelGatewayRouting", "route"] as const;
const THINKING_KEYS = [
	"reasoning",
	"reasoning_effort",
	"thinking",
	"enable_thinking",
	"chat_template_kwargs",
	"chat_template_args",
	"thinking_budget",
	"thinking_token_budget",
	"thinking_budget_tokens",
] as const;
const CACHE_KEYS = ["cache_control", "prompt_cache_key", "cache_retention", "promptCacheKey"] as const;
const IGNORED_OUTPUT_ONLY_KEYS = new Set(["max_tokens", "max_output_tokens", "stream", "stream_options"]);

function keysMatch(
	prev: Record<string, unknown>,
	cand: Record<string, unknown>,
	keys: readonly string[],
): boolean {
	for (const key of keys) {
		if (canonicalStringify(prev[key]) !== canonicalStringify(cand[key])) {
			return false;
		}
	}
	return true;
}

function getPayloadMessages(payload: Record<string, unknown>): { key: "messages" | "input"; items: unknown[] } | null {
	if (Array.isArray(payload.messages)) {
		return { key: "messages", items: payload.messages };
	}
	if (Array.isArray(payload.input)) {
		return { key: "input", items: payload.input };
	}
	return null;
}

/**
 * Compare two serialized provider payloads without ever returning payload content.
 * Requires identical model, system prompt, tools, routing, thinking, cache fields,
 * and message prefix 0..N-1, with exactly one appended trailing user message at index N.
 */
export function compareSerializedPrefix(previousPayload: unknown, candidatePayload: unknown): PrefixComparisonResult {
	if (
		!previousPayload ||
		typeof previousPayload !== "object" ||
		Array.isArray(previousPayload) ||
		!candidatePayload ||
		typeof candidatePayload !== "object" ||
		Array.isArray(candidatePayload)
	) {
		return { matched: false, mismatchCategory: "payload_unavailable" };
	}

	const prev = previousPayload as Record<string, unknown>;
	const cand = candidatePayload as Record<string, unknown>;

	if (canonicalStringify(prev.model) !== canonicalStringify(cand.model)) {
		return { matched: false, mismatchCategory: "model" };
	}
	if (!keysMatch(prev, cand, SYSTEM_KEYS)) {
		return { matched: false, mismatchCategory: "system_prompt" };
	}
	if (!keysMatch(prev, cand, TOOL_KEYS)) {
		return { matched: false, mismatchCategory: "tools" };
	}
	if (!keysMatch(prev, cand, ROUTING_KEYS)) {
		return { matched: false, mismatchCategory: "routing" };
	}
	if (!keysMatch(prev, cand, THINKING_KEYS)) {
		return { matched: false, mismatchCategory: "thinking" };
	}
	if (!keysMatch(prev, cand, CACHE_KEYS)) {
		return { matched: false, mismatchCategory: "cache_control" };
	}

	const prevMsgs = getPayloadMessages(prev);
	const candMsgs = getPayloadMessages(cand);
	if (!prevMsgs || !candMsgs || prevMsgs.key !== candMsgs.key) {
		return { matched: false, mismatchCategory: "messages_prefix" };
	}

	const prevCount = prevMsgs.items.length;
	const candCount = candMsgs.items.length;
	if (candCount !== prevCount + 1) {
		return {
			matched: false,
			mismatchCategory: "messages_prefix",
			previousMessageCount: prevCount,
			candidateMessageCount: candCount,
		};
	}

	for (let i = 0; i < prevCount; i++) {
		if (canonicalStringify(prevMsgs.items[i]) !== canonicalStringify(candMsgs.items[i])) {
			return {
				matched: false,
				mismatchCategory: "messages_prefix",
				previousMessageCount: prevCount,
				candidateMessageCount: candCount,
			};
		}
	}

	const trailing = candMsgs.items[prevCount];
	if (
		!trailing ||
		typeof trailing !== "object" ||
		Array.isArray(trailing) ||
		(trailing as { role?: unknown }).role !== "user"
	) {
		return {
			matched: false,
			mismatchCategory: "trailing_message",
			previousMessageCount: prevCount,
			candidateMessageCount: candCount,
		};
	}

	const categorizedKeys = new Set<string>([
		"model",
		prevMsgs.key,
		...SYSTEM_KEYS,
		...TOOL_KEYS,
		...ROUTING_KEYS,
		...THINKING_KEYS,
		...CACHE_KEYS,
		...IGNORED_OUTPUT_ONLY_KEYS,
	]);
	const allKeys = new Set([...Object.keys(prev), ...Object.keys(cand)]);
	for (const key of allKeys) {
		if (categorizedKeys.has(key)) continue;
		if (canonicalStringify(prev[key]) !== canonicalStringify(cand[key])) {
			return {
				matched: false,
				mismatchCategory: "other",
				previousMessageCount: prevCount,
				candidateMessageCount: candCount,
			};
		}
	}

	return {
		matched: true,
		previousMessageCount: prevCount,
		candidateMessageCount: candCount,
	};
}
