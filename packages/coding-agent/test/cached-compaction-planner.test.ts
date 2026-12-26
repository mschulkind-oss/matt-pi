import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	computeRouteFingerprint,
	loadRouteApprovals,
	matchRouteApproval,
	RuntimeRouteSuspension,
} from "../src/core/compaction/cached-route.ts";
import {
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
	compareSerializedPrefix,
	DEFAULT_FRESHNESS_WINDOW_MS,
	extractBoundaryAnchor,
	planCachedCompaction,
} from "../src/core/compaction/cached-planner.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function makeBaseModel(overrides: Record<string, unknown> = {}) {
	return {
		id: "deepseek-v3.2-fireworks",
		provider: "openrouter",
		wireId: "deepseek/deepseek-v3.2",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		cost: { input: 0.27, output: 1.1, cacheRead: 0.027, cacheWrite: 0.27 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: { openRouterRouting: { order: ["fireworks"], allow_fallbacks: false } },
		...overrides,
	} as any;
}

function makeEligibleInput(route: ReturnType<typeof computeRouteFingerprint>, overrides: Record<string, unknown> = {}) {
	return {
		enabled: true,
		trigger: "manual" as const,
		nowMs: 1_000_000,
		buildId: "b1",
		route,
		approval: {
			approvalId: "a1",
			routeFingerprint: route.fingerprint,
			buildId: "b1",
			strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
			serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
			triggers: ["manual" as const, "threshold" as const],
		},
		suspended: false,
		lastRequest: {
			branchLeafId: "leaf-1",
			routeFingerprint: route.fingerprint,
			thinkingLevel: "low",
			capturedAtMs: 900_000,
			usage: { input: 1000, output: 100, cacheRead: 40000, cacheWrite: 0, totalTokens: 41100 },
		},
		currentBranchLeafId: "leaf-1",
		currentThinkingLevel: "low",
		prefixTokens: 40000,
		trailingInstructionTokens: 200,
		summaryMaxTokens: 4096,
		workingWindow: 100000,
		boundaryAnchor: "UNIQUE_ANCHOR_LINE",
		pricing: { inputPerMillion: 1.0, outputPerMillion: 2.0, cacheReadPerMillion: 0.1 },
		standaloneSummaryPromptTokens: 20000,
		...overrides,
	};
}

describe("cached-compaction route identity & approval store", () => {
	it("distinguishes two wireId selectors with different openRouterRouting and other route fields", () => {
		const base = makeBaseModel();
		const a = computeRouteFingerprint(base, base);
		const b = computeRouteFingerprint(
			makeBaseModel({
				id: "deepseek-v3.2-together",
				compat: { openRouterRouting: { order: ["together"], allow_fallbacks: false } },
			}),
		);
		const c = computeRouteFingerprint(makeBaseModel({ id: "other-selector" }));
		const d = computeRouteFingerprint(base, makeBaseModel({ id: "other-physical" }));
		const e = computeRouteFingerprint(makeBaseModel({ wireId: "deepseek/deepseek-v3.3" }));
		const f = computeRouteFingerprint(makeBaseModel({ api: "openai-responses" }));
		const g = computeRouteFingerprint(makeBaseModel({ baseUrl: "https://alt.openrouter.ai/api/v1" }));
		const h = computeRouteFingerprint(
			makeBaseModel({
				compat: { openRouterRouting: { allow_fallbacks: false, order: ["fireworks"] } },
			}),
		);

		assert.notEqual(a.fingerprint, b.fingerprint);
		assert.notEqual(a.fingerprint, c.fingerprint);
		assert.notEqual(a.fingerprint, d.fingerprint);
		assert.notEqual(a.fingerprint, e.fingerprint);
		assert.notEqual(a.fingerprint, f.fingerprint);
		assert.notEqual(a.fingerprint, g.fingerprint);
		// Key order in compat must not alter fingerprint
		assert.equal(a.fingerprint, h.fingerprint);
	});

	it("loads owner approvals read-only and rejects wildcards or inheritance", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-cc-routes-"));
		try {
			const missing = loadRouteApprovals(join(dir, "missing.json"));
			assert.equal(missing.exists, false);
			assert.deepEqual(missing.approvals, []);

			const route = computeRouteFingerprint(makeBaseModel());
			const routesFile = join(dir, "routes.json");
			const payload = {
				approvals: [
					{
						approvalId: "valid-1",
						routeFingerprint: route.fingerprint,
						routeId: route.routeId,
						buildId: "b1",
						strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
						serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
						triggers: ["manual", "threshold"],
					},
					{
						approvalId: "wildcard-1",
						routeFingerprint: "*",
						buildId: "b1",
						strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
						serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
						triggers: ["manual"],
					},
				],
			};
			const raw = JSON.stringify(payload, null, 2);
			writeFileSync(routesFile, raw, "utf8");

			const loaded = loadRouteApprovals(routesFile);
			assert.equal(loaded.exists, true);
			assert.equal(loaded.loadError, undefined);
			assert.equal(loaded.approvals.length, 1);
			assert.equal(loaded.approvals[0].approvalId, "valid-1");
			assert.equal(readFileSync(routesFile, "utf8"), raw);

			const matched = matchRouteApproval(loaded.approvals, route, {
				buildId: "b1",
				strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
				serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
			});
			assert.equal(matched.matched, true);

			const stale = matchRouteApproval(loaded.approvals, route, {
				buildId: "b2",
				strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
				serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
			});
			assert.deepEqual(stale, { matched: false, reason: "stale_build_or_serializer" });

			const otherRoute = computeRouteFingerprint(makeBaseModel({ id: "other-selector" }));
			const unapproved = matchRouteApproval(loaded.approvals, otherRoute, {
				buildId: "b1",
				strategyVersion: CACHED_COMPACTION_STRATEGY_VERSION,
				serializerVersion: CACHED_COMPACTION_SERIALIZER_VERSION,
			});
			assert.deepEqual(unapproved, { matched: false, reason: "route_unapproved" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("suspends after 2 consecutive warm misses or unreported usage, resets on hit, and ignores validation failures", () => {
		const susp = new RuntimeRouteSuspension();
		assert.equal(susp.isSuspended("fp-1"), false);
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.5, usageReported: true }), false);
		// A hit >= 0.80 resets consecutive misses
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.8, usageReported: true }), false);
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.4, usageReported: true }), false);
		// Validation failure does not increment or suspend
		assert.equal(
			susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.0, usageReported: false, validationFailed: true }),
			false,
		);
		assert.equal(susp.isSuspended("fp-1"), false);
		// Second consecutive miss suspends
		assert.equal(susp.recordWarmOutcome("fp-1", { cacheReadRatio: 0.4, usageReported: true }), true);
		assert.equal(susp.isSuspended("fp-1"), true);

		// Two consecutive unreported-usage warm attempts also suspend
		assert.equal(susp.recordWarmOutcome("fp-2", { usageReported: false }), false);
		assert.equal(susp.recordWarmOutcome("fp-2", { usageReported: false }), true);
		assert.equal(susp.isSuspended("fp-2"), true);
	});
});

describe("cached-compaction pure planner, anchor & prefix comparison", () => {
	it("enforces every eligibility condition in exact order, allows manual+threshold, and skips overflow", () => {
		const route = computeRouteFingerprint(makeBaseModel());
		assert.equal(DEFAULT_FRESHNESS_WINDOW_MS, 5 * 60 * 1000);

		const manualOk = planCachedCompaction(makeEligibleInput(route, { trigger: "manual" }));
		assert.equal(manualOk.eligible, true);
		assert.equal(manualOk.ttlMs, DEFAULT_FRESHNESS_WINDOW_MS);
		assert.equal(manualOk.ttlSource, "default_5m");

		const thresholdOk = planCachedCompaction(makeEligibleInput(route, { trigger: "threshold" }));
		assert.equal(thresholdOk.eligible, true);

		const disabled = planCachedCompaction(makeEligibleInput(route, { enabled: false, trigger: "overflow" }));
		assert.equal(disabled.skipReason, "disabled");

		const overflow = planCachedCompaction({
			enabled: true,
			trigger: "overflow",
			nowMs: 1_000_000,
			route,
			approval: undefined,
			buildId: "b1",
			suspended: false,
		});
		assert.equal(overflow.eligible, false);
		assert.equal(overflow.skipReason, "overflow");

		const unapproved = planCachedCompaction(makeEligibleInput(route, { approval: undefined }));
		assert.equal(unapproved.skipReason, "route_unapproved");

		const stale = planCachedCompaction(makeEligibleInput(route, { buildId: "b2" }));
		assert.equal(stale.skipReason, "stale_build_or_serializer");

		const suspended = planCachedCompaction(makeEligibleInput(route, { suspended: true }));
		assert.equal(suspended.skipReason, "route_suspended");

		const noReq = planCachedCompaction(makeEligibleInput(route, { lastRequest: undefined }));
		assert.equal(noReq.skipReason, "no_successful_request");

		const thinkingMismatch = planCachedCompaction(makeEligibleInput(route, { currentThinkingLevel: "high" }));
		assert.equal(thinkingMismatch.skipReason, "route_or_thinking_mismatch");

		const noCache = planCachedCompaction(
			makeEligibleInput(route, {
				lastRequest: {
					branchLeafId: "leaf-1",
					routeFingerprint: route.fingerprint,
					thinkingLevel: "low",
					capturedAtMs: 900_000,
					usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
				},
			}),
		);
		assert.equal(noCache.skipReason, "no_cache_evidence");

		// 5m default expires at > 300_000 ms, unless same-route warmRefresh extends it
		const expired = planCachedCompaction(makeEligibleInput(route, { nowMs: 900_000 + DEFAULT_FRESHNESS_WINDOW_MS + 1 }));
		assert.equal(expired.skipReason, "cache_too_old");

		const refreshed = planCachedCompaction(
			makeEligibleInput(route, {
				nowMs: 900_000 + DEFAULT_FRESHNESS_WINDOW_MS + 1,
				warmRefresh: { routeFingerprint: route.fingerprint, refreshedAtMs: 1_150_000 },
			}),
		);
		assert.equal(refreshed.eligible, true);

		const tailInvalid = planCachedCompaction(makeEligibleInput(route, { hasUnfinishedToolTurn: true }));
		assert.equal(tailInvalid.skipReason, "branch_or_tail_invalidated");

		const noRoom = planCachedCompaction(makeEligibleInput(route, { workingWindow: 10000 }));
		assert.equal(noRoom.skipReason, "insufficient_room");

		const noAnchor = planCachedCompaction(makeEligibleInput(route, { boundaryAnchor: "   " }));
		assert.equal(noAnchor.skipReason, "no_unique_anchor");

		const zeroPrice = planCachedCompaction(
			makeEligibleInput(route, { pricing: { inputPerMillion: 0, outputPerMillion: 2.0, cacheReadPerMillion: 0.1 } }),
		);
		assert.equal(zeroPrice.skipReason, "incomplete_pricing");

		const notCheaper = planCachedCompaction(
			makeEligibleInput(route, {
				prefixTokens: 50000,
				pricing: { inputPerMillion: 1.0, outputPerMillion: 2.0, cacheReadPerMillion: 0.9 },
				standaloneSummaryPromptTokens: 10000,
			}),
		);
		assert.equal(notCheaper.skipReason, "cached_cost_not_lower");
	});

	it("classifies prefix mismatch without leaking payload content and rejects image-only or duplicate anchors", () => {
		const diff = compareSerializedPrefix(
			{ model: "m1", system: "SECRET_PROMPT_1", tools: [{ name: "bash" }], messages: [{ role: "user", content: "SECRET_MSG" }] },
			{
				model: "m1",
				system: "SECRET_PROMPT_2",
				tools: [{ name: "bash" }],
				messages: [
					{ role: "user", content: "SECRET_MSG" },
					{ role: "user", content: "summarize" },
				],
			},
		);
		assert.equal(diff.matched, false);
		assert.equal(diff.mismatchCategory, "system_prompt");
		assert.equal(JSON.stringify(diff).includes("SECRET_PROMPT"), false);

		const systemTrailing = compareSerializedPrefix(
			{ model: "m1", system: "SYS", tools: [], messages: [{ role: "user", content: "hi" }] },
			{
				model: "m1",
				system: "SYS",
				tools: [],
				messages: [
					{ role: "user", content: "hi" },
					{ role: "system", content: "summarize" },
				],
			},
		);
		assert.equal(systemTrailing.matched, false);
		assert.equal(systemTrailing.mismatchCategory, "trailing_message");

		const matched = compareSerializedPrefix(
			{ model: "m1", system: "SYS", tools: [{ name: "read" }], messages: [{ role: "user", content: "hi" }], max_tokens: 100 },
			{
				model: "m1",
				system: "SYS",
				tools: [{ name: "read" }],
				messages: [
					{ role: "user", content: "hi" },
					{ role: "user", content: "summarize" },
				],
				max_tokens: 2048,
			},
		);
		assert.equal(matched.matched, true);

		const imgOnly = extractBoundaryAnchor(
			{ id: "e2", type: "message", message: { role: "user", content: [{ type: "image", data: "abc", mimeType: "image/png" }] } } as any,
			[],
		);
		assert.equal(imgOnly, undefined);

		const uniqueAnchor = extractBoundaryAnchor(
			{ id: "e3", type: "message", message: { role: "user", content: "Repeated line\nUnique first kept line" } } as any,
			[{ role: "user", content: "Repeated line" }],
		);
		assert.equal(uniqueAnchor, "Unique first kept line");
	});
});

describe("compaction.cached settings", () => {
	it("defaults to off and validates compaction.cached settings", () => {
		const sm = SettingsManager.inMemory();
		assert.deepEqual(sm.getCachedCompactionSettings(), { enabled: false });

		const configured = SettingsManager.inMemory({
			compaction: {
				cached: {
					enabled: true,
					routesPath: "/tmp/routes.json",
					telemetryDir: "/tmp/telemetry",
				},
			},
		});
		assert.deepEqual(configured.getCachedCompactionSettings(), {
			enabled: true,
			routesPath: "/tmp/routes.json",
			telemetryDir: "/tmp/telemetry",
		});

		const bad = SettingsManager.inMemory({ compaction: { cached: { enabled: "yes" as any } } });
		assert.throws(() => bad.getCachedCompactionSettings(), /Invalid compaction\.cached\.enabled/);
	});
});
