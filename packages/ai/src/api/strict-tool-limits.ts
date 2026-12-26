import { registerSessionResourceCleanup } from "../session-resources.ts";

/**
 * Claude rejects (on the Anthropic API and on Bedrock) a request whose strict tools exceed its limits with one of these
 * messages. Observed limits: 20 strict tools, and 16 optional or union-typed parameters across all strict tools.
 */
const STRICT_TOOL_LIMIT_ERROR_MESSAGES = [
	"The compiled grammar is too large",
	"Too many strict tools (",
	"Schemas contains too many parameters with union types (",
];

/** Returns true when a provider error message says the request's strict tools exceed the provider's limits. */
export function isStrictToolLimitErrorMessage(message: string): boolean {
	return STRICT_TOOL_LIMIT_ERROR_MESSAGES.some((limitMessage) => message.includes(limitMessage));
}

/**
 * OpenAI-compatible gateways can refuse a request whose tool array mixes strict and non-strict definitions.
 * Observed from Ionstream (which fronts the model with LiteLLM) on 2026-11-12: `400 litellm.BadRequestError`,
 * "Cannot use strict tool with non-strict tool in the same request". The same request succeeds through Morph,
 * DeepInfra and PrimeIntellect.
 *
 * This class is "this gateway refuses a mixed array", not a size limit, so it stays a separate predicate from
 * `isStrictToolLimitErrorMessage`: the Claude messages must never fire on it, and the remedy differs (drop every
 * `strict` key rather than downgrade preferred tools).
 */
const STRICT_TOOL_MIXING_ERROR_MESSAGE = "Cannot use strict tool with non-strict tool in the same request";

/** Returns true when a provider error message says the request mixed strict and non-strict tool definitions. */
export function isStrictToolMixingErrorMessage(message: string): boolean {
	return message.includes(STRICT_TOOL_MIXING_ERROR_MESSAGE);
}

/**
 * Returns true when OpenRouter's routing funnel reports dropping endpoints due to strict tool compatibility
 * (e.g. HTTP 404 with `Filter by Strict Tool Compatibility`).
 */
export function isOpenRouterStrictTool404Message(text: string): boolean {
	return /filter by strict tool compatibility/i.test(text);
}

/**
 * Providers measured to reject any request whose function tools carry a `strict` key, whatever the schemas say.
 *
 * StepFun, measured 2026-11-13 through OpenRouter with `provider.order: ["stepfun"]` and
 * `allow_fallbacks: false`: the identical pi-shaped body answers 200 with every `strict` key removed and 400
 * `{"error":{"type":"input_invalid"}}` with them kept. Nothing else in that body decides it —
 * `additionalProperties` in or out, `developer` roles, `cache_control` breakpoints, `top_k`,
 * `parallel_tool_calls`, `transforms`, a `models` array and an empty tool list all answered 200.
 *
 * This is a measured provider behaviour, not a claim that every `input_invalid` body is about strict tools, so the
 * predicate below also requires the provider to be named here, and its caller still requires status 400.
 */
const PROVIDERS_REJECTING_STRICT_TOOLS = ["stepfun"];

/**
 * The generic rejection type a provider uses when it refuses the request rather than one field of it. The quotes may
 * arrive escaped: a body nested one level down (`metadata.raw`) is a JSON string, not an object.
 */
const INPUT_INVALID_ERROR_TYPE = /\\?"type\\?"\s*:\s*\\?"input_invalid\\?"/;

/** The provider a gateway names in its own body, escaped quotes included. */
const PROVIDER_NAME_FIELD = /\\?"provider_name\\?"\s*:\s*\\?"([^"\\]*)\\?"/;

/**
 * Returns true when a provider error body is a generic `input_invalid` refusal from a provider measured to reject
 * `strict` tool definitions (see `PROVIDERS_REJECTING_STRICT_TOOLS`).
 *
 * The provider is read from the body, where the gateway puts it, because the re-thrown message may be only the
 * gateway's own sentence: `metadata.provider_name` when the body carries it, and the provider's name as a word
 * when a re-throw kept the name but dropped the key.
 *
 * A false match costs one extra request that strips every `strict` key, and the retry machinery refuses a second
 * attempt, so a genuine invalid-input error still reaches the caller with the provider's own message.
 */
export function isGenericStrictToolRejectionMessage(text: string): boolean {
	if (!INPUT_INVALID_ERROR_TYPE.test(text)) return false;
	const namedProvider = PROVIDER_NAME_FIELD.exec(text)?.[1]?.toLowerCase();
	const haystack = text.toLowerCase();
	return PROVIDERS_REJECTING_STRICT_TOOLS.some((provider) =>
		namedProvider === undefined ? new RegExp(`\\b${provider}\\b`).test(haystack) : namedProvider === provider,
	);
}

/**
 * Sessions whose strict tools Claude rejected for exceeding its limits. Their later requests send `strict: "prefer"`
 * tools non-strict right away: the tool set rarely changes between turns, so trying strict again would only repeat
 * the rejection, and switching back to strict later would rewrite the tool definitions and miss the prompt cache.
 * Shared by the Anthropic and Bedrock providers, which run the same Claude limits.
 */
const sessionsOverStrictToolLimits = new Set<string>();
const MAX_SESSIONS_OVER_STRICT_TOOL_LIMITS = 10_000;

/**
 * Records that a session's strict tools exceeded Claude's limits; does nothing without a session. Keeps at most
 * `MAX_SESSIONS_OVER_STRICT_TOOL_LIMITS` sessions.
 *
 * Entries are normally freed by `cleanupSessionResources(sessionId)` when a session ends. The cap bounds memory for
 * library users that never call it; a dropped session just pays one more rejection.
 */
export function markStrictToolLimitsExceeded(sessionId: string | undefined): void {
	if (sessionId === undefined) return;
	sessionsOverStrictToolLimits.add(sessionId);
	if (sessionsOverStrictToolLimits.size > MAX_SESSIONS_OVER_STRICT_TOOL_LIMITS) {
		const oldest = sessionsOverStrictToolLimits.values().next().value;
		if (oldest !== undefined) sessionsOverStrictToolLimits.delete(oldest);
	}
}

/** Returns true when an earlier request of this session had its strict tools rejected for exceeding Claude's limits. */
export function hasExceededStrictToolLimits(sessionId: string | undefined): boolean {
	return sessionId !== undefined && sessionsOverStrictToolLimits.has(sessionId);
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId) sessionsOverStrictToolLimits.delete(sessionId);
	else sessionsOverStrictToolLimits.clear();
});

/**
 * Sessions whose gateway rejected a request for mixing strict and non-strict tool definitions. Their later requests
 * emit no `strict` key at all: the tool set rarely changes between turns, so re-sending strict definitions would only
 * repeat the rejection, and restoring them mid-session would rewrite the tool definitions and miss the prompt cache.
 * Kept separate from the Claude limits above so either provider's memory cannot downgrade the other's requests.
 */
const sessionsWithRejectedStrictToolMixing = new Set<string>();
const MAX_SESSIONS_WITH_REJECTED_STRICT_TOOL_MIXING = 10_000;

/**
 * Records that a gateway rejected this session's request for mixing strict and non-strict tools; does nothing without
 * a session. Keeps at most `MAX_SESSIONS_WITH_REJECTED_STRICT_TOOL_MIXING` sessions.
 *
 * Entries are normally freed by `cleanupSessionResources(sessionId)` when a session ends. The cap bounds memory for
 * library users that never call it; a dropped session just pays one more rejection.
 */
export function markStrictToolMixingRejected(sessionId: string | undefined): void {
	if (sessionId === undefined) return;
	sessionsWithRejectedStrictToolMixing.add(sessionId);
	if (sessionsWithRejectedStrictToolMixing.size > MAX_SESSIONS_WITH_REJECTED_STRICT_TOOL_MIXING) {
		const oldest = sessionsWithRejectedStrictToolMixing.values().next().value;
		if (oldest !== undefined) sessionsWithRejectedStrictToolMixing.delete(oldest);
	}
}

/**
 * Models, not sessions, that a gateway has refused for mixing strict and non-strict tools.
 *
 * The session memory above is the right scope for one conversation, but a fleet of subagents
 * starts a session per run: every one of them paid the same wasted round trip against a gateway
 * whose behaviour never changed. This keyed-by-model memory makes the process pay once per route
 * instead. It is deliberately keyed by `provider/id`, because the provider is part of what is
 * being remembered — the same model served by a different provider may accept strict tools.
 */
const modelsWithRejectedStrictToolMixing = new Set<string>();
const MAX_MODELS_WITH_REJECTED_STRICT_TOOL_MIXING = 64;

export function markStrictToolMixingRejectedForModel(modelKey: string | undefined): void {
	if (modelKey === undefined) return;
	modelsWithRejectedStrictToolMixing.add(modelKey);
	if (modelsWithRejectedStrictToolMixing.size > MAX_MODELS_WITH_REJECTED_STRICT_TOOL_MIXING) {
		const oldest = modelsWithRejectedStrictToolMixing.values().next().value;
		if (oldest !== undefined) modelsWithRejectedStrictToolMixing.delete(oldest);
	}
}

/**
 * Forget what a route was seen to refuse. A gateway can be upgraded, and a process that never
 * re-asks caches a defect forever; callers that know the route changed call this.
 */
export function resetStrictToolMixingRejectedForModel(modelKey: string | undefined): void {
	if (modelKey !== undefined) modelsWithRejectedStrictToolMixing.delete(modelKey);
}

/** Returns true when an earlier request through this model, in this process, was rejected for mixing. */
export function hasRejectedStrictToolMixingForModel(modelKey: string | undefined): boolean {
	return modelKey !== undefined && modelsWithRejectedStrictToolMixing.has(modelKey);
}

/** Returns true when an earlier request of this session was rejected for mixing strict and non-strict tools. */
export function hasRejectedStrictToolMixing(sessionId: string | undefined): boolean {
	return sessionId !== undefined && sessionsWithRejectedStrictToolMixing.has(sessionId);
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId) sessionsWithRejectedStrictToolMixing.delete(sessionId);
	else sessionsWithRejectedStrictToolMixing.clear();
});
