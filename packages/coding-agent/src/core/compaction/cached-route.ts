// Architecture and invariants: docs/reference/cached-compaction.md
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir } from "../../config.ts";
import type { CompactionTrigger } from "./cached-planner.ts";

/** Exact identity of a model route for cache-preserving compaction. */
export interface RouteDescriptor {
	fingerprint: string;
	routeId: string;
	provider: string;
	api: string;
	selectorId: string;
	physicalModelId: string;
	wireId: string;
	baseUrl: string;
	compat: Record<string, unknown>;
}

/** Owner-edited approval record binding an exact route fingerprint to verification evidence. */
export interface RouteApprovalRecord {
	approvalId: string;
	routeFingerprint: string;
	routeId?: string;
	provider?: string;
	api?: string;
	selectorId?: string;
	physicalModelId?: string;
	wireId?: string;
	buildId: string;
	strategyVersion: number;
	serializerVersion: number;
	triggers: CompactionTrigger[];
	ttlMs?: number;
	ttlSource?: string;
	maxContextTested?: number;
	minObservedCacheReadRatio?: number;
	evidenceId?: string;
	verifiedAt?: string;
	approvedBy?: string;
	enabled?: boolean;
}

export interface RouteApprovalLoadResult {
	path: string;
	approvals: RouteApprovalRecord[];
	exists: boolean;
	loadError?: string;
}

export type RouteApprovalMatchResult =
	| { matched: true; approval: RouteApprovalRecord }
	| { matched: false; reason: "route_unapproved" | "stale_build_or_serializer" };

export interface WarmOutcomeInput {
	cacheReadRatio?: number;
	usageReported: boolean;
	validationFailed?: boolean;
}

export interface RouteSuspensionState {
	suspended: boolean;
	consecutiveMisses: number;
	validationFailures: number;
	reason?: "low_cache_read_ratio" | "usage_unreported";
	lastCacheReadRatio?: number;
}

export const DEFAULT_ROUTES_FILENAME = "cached-compaction-routes.json";
export const WARM_CACHE_READ_RATIO_THRESHOLD = 0.8;
export const CONSECUTIVE_MISS_SUSPENSION_LIMIT = 2;

const WILDCARD_RE = /[*?]/;

/** Canonical JSON serialization with sorted keys and omitted undefined properties. */
export function canonicalStringify(value: unknown): string {
	return JSON.stringify(sortCanonicalValue(value));
}

function sortCanonicalValue(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => (item === undefined ? null : sortCanonicalValue(item)));
	}
	const record = value as Record<string, unknown>;
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) {
		const prop = record[key];
		if (prop !== undefined) {
			sorted[key] = sortCanonicalValue(prop);
		}
	}
	return sorted;
}

function normalizeCompatForRoute(
	selectorModel: Pick<Model<Api>, "compat" | "samplingParams" | "samplingParamsByThinkingLevel">,
	physicalModel: Pick<Model<Api>, "compat" | "samplingParams" | "samplingParamsByThinkingLevel">,
): Record<string, unknown> {
	const compat: Record<string, unknown> = {};
	const rawCompat = (physicalModel.compat ?? selectorModel.compat) as Record<string, unknown> | undefined;
	if (rawCompat && typeof rawCompat === "object") {
		for (const key of Object.keys(rawCompat).sort()) {
			if (rawCompat[key] !== undefined) {
				compat[key] = sortCanonicalValue(rawCompat[key]);
			}
		}
	}
	const samplingParams = physicalModel.samplingParams ?? selectorModel.samplingParams;
	if (samplingParams !== undefined) {
		compat.samplingParams = sortCanonicalValue(samplingParams);
	}
	const samplingByLevel = physicalModel.samplingParamsByThinkingLevel ?? selectorModel.samplingParamsByThinkingLevel;
	if (samplingByLevel !== undefined) {
		compat.samplingParamsByThinkingLevel = sortCanonicalValue(samplingByLevel);
	}
	return compat;
}

/**
 * Compute a deterministic, exact RouteDescriptor and SHA-256 fingerprint.
 * Distinguishes selectorId, physicalModelId, wireId, api, baseUrl, and cache-affecting compat.
 */
export function computeRouteFingerprint(
	selectorModel: Pick<
		Model<Api>,
		"id" | "wireId" | "provider" | "api" | "baseUrl" | "compat" | "samplingParams" | "samplingParamsByThinkingLevel"
	>,
	physicalModel: Pick<
		Model<Api>,
		"id" | "wireId" | "provider" | "api" | "baseUrl" | "compat" | "samplingParams" | "samplingParamsByThinkingLevel"
	> = selectorModel,
): RouteDescriptor {
	const provider = String(physicalModel.provider ?? selectorModel.provider);
	const api = String(physicalModel.api ?? selectorModel.api);
	const selectorId = String(selectorModel.id);
	const physicalModelId = String(physicalModel.id);
	const wireId = String(physicalModel.wireId ?? physicalModel.id);
	const baseUrl = String(physicalModel.baseUrl ?? selectorModel.baseUrl ?? "");
	const compat = normalizeCompatForRoute(selectorModel, physicalModel);

	const canonicalPayload = canonicalStringify({
		provider,
		selectorId,
		physicalModelId,
		wireId,
		api,
		baseUrl,
		compat,
	});
	const fingerprint = createHash("sha256").update(canonicalPayload).digest("hex");

	return {
		fingerprint,
		routeId: `${provider}/${selectorId}`,
		provider,
		api,
		selectorId,
		physicalModelId,
		wireId,
		baseUrl,
		compat,
	};
}

export function resolveDefaultRoutesPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, DEFAULT_ROUTES_FILENAME);
}

function hasWildcard(value: unknown): boolean {
	return typeof value === "string" && WILDCARD_RE.test(value);
}

function isValidApprovalRecord(raw: unknown): raw is RouteApprovalRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const rec = raw as Record<string, unknown>;
	if (typeof rec.approvalId !== "string" || rec.approvalId.length === 0) return false;
	if (typeof rec.routeFingerprint !== "string" || rec.routeFingerprint.length === 0) return false;
	if (typeof rec.buildId !== "string" || rec.buildId.length === 0) return false;
	if (typeof rec.strategyVersion !== "number" || !Number.isInteger(rec.strategyVersion)) return false;
	if (typeof rec.serializerVersion !== "number" || !Number.isInteger(rec.serializerVersion)) return false;
	if (!Array.isArray(rec.triggers) || rec.triggers.some((t) => t !== "manual" && t !== "threshold")) return false;
	if (rec.enabled !== undefined && typeof rec.enabled !== "boolean") return false;
	if (rec.ttlMs !== undefined && (typeof rec.ttlMs !== "number" || !Number.isFinite(rec.ttlMs) || rec.ttlMs <= 0)) {
		return false;
	}
	// Reject any wildcard or pattern-matching fields; approvals must be exact.
	for (const field of [rec.routeFingerprint, rec.routeId, rec.provider, rec.api, rec.selectorId, rec.physicalModelId, rec.wireId, rec.buildId]) {
		if (hasWildcard(field)) return false;
	}
	return true;
}

/**
 * Load owner-edited route approvals read-only from disk.
 * Never mutates the file, and rejects wildcards or malformed records.
 */
export function loadRouteApprovals(routesPath: string = resolveDefaultRoutesPath()): RouteApprovalLoadResult {
	let rawText: string;
	try {
		rawText = readFileSync(routesPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") {
			return { path: routesPath, approvals: [], exists: false };
		}
		return {
			path: routesPath,
			approvals: [],
			exists: true,
			loadError: error instanceof Error ? error.message : String(error),
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		return {
			path: routesPath,
			approvals: [],
			exists: true,
			loadError: error instanceof Error ? error.message : String(error),
		};
	}

	const rawList = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === "object" && Array.isArray((parsed as { approvals?: unknown }).approvals)
			? (parsed as { approvals: unknown[] }).approvals
			: null;

	if (!rawList) {
		return {
			path: routesPath,
			approvals: [],
			exists: true,
			loadError: "Invalid route approvals format: expected array or { approvals: [] }",
		};
	}

	const approvals: RouteApprovalRecord[] = [];
	for (const item of rawList) {
		if (isValidApprovalRecord(item)) {
			approvals.push(item);
		}
	}

	return { path: routesPath, approvals, exists: true };
}

function descriptorFieldsMatch(approval: RouteApprovalRecord, route: RouteDescriptor): boolean {
	if (approval.routeFingerprint !== route.fingerprint) return false;
	if (approval.routeId !== undefined && approval.routeId !== route.routeId) return false;
	if (approval.provider !== undefined && approval.provider !== route.provider) return false;
	if (approval.api !== undefined && approval.api !== route.api) return false;
	if (approval.selectorId !== undefined && approval.selectorId !== route.selectorId) return false;
	if (approval.physicalModelId !== undefined && approval.physicalModelId !== route.physicalModelId) return false;
	if (approval.wireId !== undefined && approval.wireId !== route.wireId) return false;
	return true;
}

/**
 * Match an exact RouteDescriptor against loaded owner approvals.
 * No wildcards, provider-wide, or base-model inheritance.
 */
export function matchRouteApproval(
	approvals: readonly RouteApprovalRecord[],
	route: RouteDescriptor,
	runtime: { buildId: string; strategyVersion: number; serializerVersion: number },
): RouteApprovalMatchResult {
	let sawStaleForRoute = false;
	for (const approval of approvals) {
		if (approval.enabled === false) continue;
		if (!descriptorFieldsMatch(approval, route)) continue;
		if (
			approval.buildId !== runtime.buildId ||
			approval.strategyVersion !== runtime.strategyVersion ||
			approval.serializerVersion !== runtime.serializerVersion
		) {
			sawStaleForRoute = true;
			continue;
		}
		return { matched: true, approval };
	}
	return { matched: false, reason: sawStaleForRoute ? "stale_build_or_serializer" : "route_unapproved" };
}

/**
 * Process-local route suspension tracker.
 * Suspends a route after 2 consecutive warm-eligible attempts with cacheReadRatio < 0.80
 * or unreported usage. Never auto-suspends on validation failures.
 */
export class RuntimeRouteSuspension {
	private readonly states = new Map<string, RouteSuspensionState>();

	isSuspended(routeFingerprint: string): boolean {
		return this.states.get(routeFingerprint)?.suspended === true;
	}

	getState(routeFingerprint: string): RouteSuspensionState | undefined {
		const state = this.states.get(routeFingerprint);
		return state ? { ...state } : undefined;
	}

	recordValidationFailure(routeFingerprint: string): void {
		const state = this.getOrCreate(routeFingerprint);
		state.validationFailures += 1;
	}

	/**
	 * Record the cache health of a warm-eligible attempt.
	 * Returns true if the route is suspended after this outcome.
	 */
	recordWarmOutcome(routeFingerprint: string, outcome: WarmOutcomeInput): boolean {
		const state = this.getOrCreate(routeFingerprint);
		if (outcome.validationFailed) {
			state.validationFailures += 1;
			return state.suspended;
		}
		if (state.suspended) {
			return true;
		}

		const ratio = outcome.cacheReadRatio;
		const validRatio = typeof ratio === "number" && Number.isFinite(ratio);
		if (!outcome.usageReported || !validRatio || ratio < WARM_CACHE_READ_RATIO_THRESHOLD) {
			state.consecutiveMisses += 1;
			if (validRatio) {
				state.lastCacheReadRatio = ratio;
			}
			if (state.consecutiveMisses >= CONSECUTIVE_MISS_SUSPENSION_LIMIT) {
				state.suspended = true;
				state.reason = !outcome.usageReported ? "usage_unreported" : "low_cache_read_ratio";
			}
			return state.suspended;
		}

		state.consecutiveMisses = 0;
		state.lastCacheReadRatio = ratio;
		return false;
	}

	clear(routeFingerprint?: string): void {
		if (routeFingerprint === undefined) {
			this.states.clear();
		} else {
			this.states.delete(routeFingerprint);
		}
	}

	private getOrCreate(routeFingerprint: string): RouteSuspensionState {
		let state = this.states.get(routeFingerprint);
		if (!state) {
			state = {
				suspended: false,
				consecutiveMisses: 0,
				validationFailures: 0,
			};
			this.states.set(routeFingerprint, state);
		}
		return state;
	}
}
