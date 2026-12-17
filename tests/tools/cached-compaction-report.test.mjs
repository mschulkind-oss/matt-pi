import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
	buildCachedCompactionReport,
	formatReportText,
	parseArgs,
} from "../../tools/cached-compaction-report.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_PATH = join(REPO_ROOT, "tools", "cached-compaction-report.mjs");

describe("cached-compaction-report", () => {
	it("deduplicates cross-jail records and computes cache-read ratio over warm-eligible attempts only", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-rep-"));
		try {
			const dupAttempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "r-1",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/r1",
				trigger: "manual",
				warmEligible: true,
				stopReason: "stop",
				validationResult: "accepted",
				usageReported: true,
				usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 120, totalTokens: 1120 },
				elapsedMs: 420,
			});
			const coldAttempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "r-cold",
				processRunId: "p-2",
				bootId: "b-2",
				routeId: "openrouter/r1",
				trigger: "manual",
				warmEligible: false,
				stopReason: "stop",
				validationResult: "accepted",
				usageReported: true,
				usage: { input: 1000, cacheRead: 0, cacheWrite: 1000, output: 100, totalTokens: 2100 },
				elapsedMs: 650,
			});
			const skippedPlan = JSON.stringify({
				schemaVersion: 1,
				recordKind: "plan",
				recordId: "r-2",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/r1",
				trigger: "overflow",
				eligible: false,
				skipReason: "overflow",
			});
			writeFileSync(join(dir, "a.jsonl"), `${dupAttempt}\n${skippedPlan}\n`);
			writeFileSync(join(dir, "b.jsonl"), `${dupAttempt}\n${coldAttempt}\n`);

			const report = buildCachedCompactionReport({ inputs: [dir] });
			const route = report.routes["openrouter/r1"];
			assert.equal(report.deduplication.duplicatesDropped, 1);
			assert.equal(route.warmEligibleAttempts, 1);
			assert.equal(route.coldOrIneligibleAttempts, 1);
			assert.equal(route.skipsByReason.overflow, 1);
			assert.equal(route.warmCacheReadRatio, 0.9);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("separates predicted standalone, observed cached, and fallback costs labelled as estimates", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-cost-"));
		const transportDir = join(dir, "transport");
		mkdirSync(transportDir, { recursive: true });
		try {
			const plan = JSON.stringify({
				schemaVersion: 1,
				recordKind: "plan",
				recordId: "plan-1",
				processRunId: "p-1",
				bootId: "b-1",
				correlationOperationId: "op-1",
				routeId: "openrouter/r1",
				trigger: "threshold",
				eligible: true,
				predictedCachedMicroDollars: 1500,
				predictedStandaloneMicroDollars: 6000,
			});
			const attempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "att-1",
				processRunId: "p-1",
				bootId: "b-1",
				correlationOperationId: "op-1",
				attemptId: "a-1",
				routeId: "openrouter/r1",
				stopReason: "length",
				validationResult: "length_stop",
				usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, totalTokens: 1050 },
				terminalMs: 300,
			});
			const outcome = JSON.stringify({
				schemaVersion: 1,
				recordKind: "outcome",
				recordId: "out-1",
				processRunId: "p-1",
				bootId: "b-1",
				correlationOperationId: "op-1",
				routeId: "openrouter/r1",
				outcome: "committed_standalone",
				reason: "length_stop",
				attemptUsage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 50, totalTokens: 1050 },
				combinedUsage: { input: 1200, cacheRead: 800, cacheWrite: 0, output: 250, totalTokens: 2250 },
			});
			const transportAttempt = JSON.stringify({
				schemaVersion: 1,
				attemptId: "a-1",
				operationId: "op-1",
				logicalRequestId: "lr-1",
				provider: "openrouter",
				api: "openai-completions",
				outcome: "success",
				timing: {
					headersOffsetMs: 110,
					firstContentOffsetMs: 180,
					providerTerminalOffsetMs: 290,
					observationClosedOffsetMs: 295,
				},
				cost: { usd: 0.0018, absentReason: null },
			});
			const fallbackTransport = JSON.stringify({
				schemaVersion: 1,
				attemptId: "a-fallback-1",
				operationId: "op-1",
				logicalRequestId: "lr-2",
				purpose: "compaction",
				provider: "openrouter",
				api: "openai-completions",
				outcome: "success",
				timing: {
					headersOffsetMs: 200,
					firstContentOffsetMs: 300,
					providerTerminalOffsetMs: 500,
					observationClosedOffsetMs: 510,
				},
				cost: { usd: 0.0055, absentReason: null },
			});

			writeFileSync(join(dir, "telemetry.jsonl"), `${plan}\n${attempt}\n${outcome}\n`);
			writeFileSync(join(transportDir, "attempts.jsonl"), `${transportAttempt}\n${fallbackTransport}\n`);

			const report = buildCachedCompactionReport({
				inputs: [dir],
				transportDirs: [transportDir],
			});
			const route = report.routes["openrouter/r1"];
			assert.equal(route.costs.estimateDisclaimer, "Diagnostic estimates only — not invoices");
			assert.equal(route.costs.predictedStandaloneMicroDollars, 6000);
			assert.equal(route.costs.predictedCachedMicroDollars, 1500);
			assert.equal(route.costs.observedCachedUsd, 0.0018);
			assert.equal(route.costs.fallbackObservedUsd, 0.0055);
			assert.equal(route.costs.fallbackTokens.input, 1000);
			assert.equal(route.costs.fallbackTokens.output, 200);

			const text = formatReportText(report);
			assert.match(text, /estimate/i);
			assert.match(text, /not invoices/i);
			assert.match(text, /predicted standalone/i);
			assert.match(text, /observed cached/i);
			assert.match(text, /fallback/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("surfaces coverage_gap for unsupported transports without inventing timings", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-gap-"));
		const transportDir = join(dir, "transport");
		mkdirSync(transportDir, { recursive: true });
		try {
			const attempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "att-b1",
				processRunId: "p-1",
				bootId: "b-1",
				correlationOperationId: "op-b1",
				routeId: "bedrock/claude",
				api: "bedrock-converse-stream",
				stopReason: "stop",
				validationResult: "accepted",
				usage: { input: 500, cacheRead: 1500, cacheWrite: 0, output: 100, totalTokens: 2100 },
			});
			const gap = JSON.stringify({
				schemaVersion: 1,
				recordKind: "coverage_gap",
				processRunId: "p-1",
				observedAtUtc: "2026-12-17T10:00:00.000Z",
				api: "bedrock-converse-stream",
				reason: "route_not_instrumented",
				sessionId: "sess-1",
				operationId: "op-b1",
				logicalRequestId: null,
				sdkInvocationId: null,
				orchestrationRetry: null,
				purpose: "compaction_cached",
				actualApiHostname: null,
			});
			writeFileSync(join(dir, "telemetry.jsonl"), `${attempt}\n`);
			writeFileSync(join(transportDir, "attempts.jsonl"), `${gap}\n`);

			const report = buildCachedCompactionReport({
				inputs: [dir],
				transportDirs: [transportDir],
			});
			assert.equal(report.coverageGaps.total, 1);
			assert.equal(report.coverageGaps.byApi["bedrock-converse-stream"].route_not_instrumented, 1);
			const route = report.routes["bedrock/claude"];
			assert.equal(route.latency.headersMs.count, 0);
			assert.equal(route.latency.headersMs.p50, null);
			assert.equal(route.latency.terminalMs.count, 0);
			assert.equal(route.latency.terminalMs.p50, null);

			const text = formatReportText(report);
			assert.match(text, /coverage_gap/i);
			assert.match(text, /bedrock-converse-stream/);
			assert.doesNotMatch(text, /NaN/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prints counts before p50/p90/p99 latency and gates percentiles on small samples", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-lat-"));
		try {
			// Small sample (2 attempts) -> percentiles suppressed
			for (let i = 0; i < 2; i += 1) {
				writeFileSync(
					join(dir, `small-${i}.jsonl`),
					`${JSON.stringify({
						schemaVersion: 1,
						recordKind: "attempt",
						recordId: `s-${i}`,
						processRunId: "p-1",
						bootId: "b-1",
						routeId: "small/route",
						warmEligible: true,
						stopReason: "stop",
						validationResult: "accepted",
						elapsedMs: 100 + i * 50,
					})}\n`,
				);
			}
			// Larger sample (5 attempts) -> percentiles computed
			for (let i = 0; i < 5; i += 1) {
				writeFileSync(
					join(dir, `large-${i}.jsonl`),
					`${JSON.stringify({
						schemaVersion: 1,
						recordKind: "attempt",
						recordId: `l-${i}`,
						processRunId: "p-1",
						bootId: "b-1",
						routeId: "large/route",
						warmEligible: true,
						stopReason: "stop",
						validationResult: "accepted",
						elapsedMs: (i + 1) * 100,
					})}\n`,
				);
			}

			const report = buildCachedCompactionReport({ inputs: [dir] });
			const small = report.routes["small/route"];
			assert.equal(small.latency.elapsedMs.count, 2);
			assert.equal(small.latency.elapsedMs.p50, null);
			assert.equal(small.latency.elapsedMs.p90, null);
			assert.equal(small.latency.elapsedMs.p99, null);

			const large = report.routes["large/route"];
			assert.equal(large.latency.elapsedMs.count, 5);
			assert.equal(large.latency.elapsedMs.p50, 300);
			assert.ok(large.latency.elapsedMs.p90 >= 400);
			assert.ok(large.latency.elapsedMs.p99 >= 400);

			const text = formatReportText(report);
			const countIdx = text.indexOf("count=5");
			const p50Idx = text.indexOf("p50=");
			assert.ok(countIdx !== -1 && p50Idx !== -1 && countIdx < p50Idx, "count must appear before p50");
			assert.match(text, /small\/route/);
			assert.match(text, /insufficient[_ ]samples/i);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("flags suspended routes, validation failures, unexpected warm misses, and reads session checkpoints", () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-susp-"));
		const sessionsDir = join(dir, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		try {
			const missAttempt = JSON.stringify({
				schemaVersion: 1,
				recordKind: "attempt",
				recordId: "m-1",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/flaky",
				warmEligible: true,
				stopReason: "tool_use",
				validationResult: "tool_call",
				toolCallAttempted: true,
				usage: { input: 2000, cacheRead: 0, cacheWrite: 0, output: 40, totalTokens: 2040 },
				elapsedMs: 310,
			});
			const outcome = JSON.stringify({
				schemaVersion: 1,
				recordKind: "outcome",
				recordId: "o-1",
				processRunId: "p-1",
				bootId: "b-1",
				routeId: "openrouter/flaky",
				outcome: "committed_standalone",
				reason: "tool_call",
				routeSuspensionChanged: true,
				routeSuspended: true,
			});
			const sessionEntry = JSON.stringify({
				type: "compaction",
				id: "comp-1",
				timestamp: "2026-12-17T10:05:00.000Z",
				summary: "SENSITIVE_SUMMARY_TEXT_MUST_NOT_APPEAR",
				firstKeptEntryId: "msg-10",
				tokensBefore: 48000,
				details: {
					readFiles: [],
					modifiedFiles: [],
					cachedSummary: {
						strategy: "standalone",
						routeId: "openrouter/flaky",
						outcome: "committed_standalone",
						fallbackReason: "tool_call",
						correlationOperationId: "op-99",
					},
				},
			});
			writeFileSync(join(dir, "telemetry.jsonl"), `${missAttempt}\n${outcome}\n`);
			writeFileSync(join(sessionsDir, "sess.jsonl"), `${sessionEntry}\n`);

			const report = buildCachedCompactionReport({
				inputs: [dir],
				sessionsDirs: [sessionsDir],
			});
			const route = report.routes["openrouter/flaky"];
			assert.equal(route.suspended, true);
			assert.equal(route.suspensionEvents, 1);
			assert.equal(route.validationFailuresTotal, 1);
			assert.equal(route.validationFailuresByResult.tool_call, 1);
			assert.equal(route.unexpectedWarmMisses, 1);
			assert.equal(report.sessions.checkpointsWithCachedSummary, 1);

			const text = formatReportText(report);
			assert.match(text, /SUSPENDED/);
			assert.match(text, /tool_call/);
			assert.equal(text.includes("SENSITIVE_SUMMARY_TEXT_MUST_NOT_APPEAR"), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("supports --help, --json, and rejects unknown flags", () => {
		const helpRes = spawnSync(process.execPath, [CLI_PATH, "--help"], { encoding: "utf8" });
		assert.equal(helpRes.status, 0, helpRes.stderr);
		assert.match(helpRes.stdout, /Usage:/);
		assert.match(helpRes.stdout, /--json/);
		assert.match(helpRes.stdout, /--transport-dir/);
		assert.match(helpRes.stdout, /--sessions-dir/);

		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-cli-"));
		try {
			writeFileSync(
				join(dir, "rec.jsonl"),
				`${JSON.stringify({
					schemaVersion: 1,
					recordKind: "plan",
					recordId: "p-1",
					processRunId: "pr-1",
					bootId: "b-1",
					routeId: "test/r1",
					trigger: "manual",
					eligible: false,
					skipReason: "disabled",
				})}\n`,
			);
			const jsonRes = spawnSync(process.execPath, [CLI_PATH, "--json", dir], { encoding: "utf8" });
			assert.equal(jsonRes.status, 0, jsonRes.stderr);
			const parsed = JSON.parse(jsonRes.stdout);
			assert.equal(parsed.routes["test/r1"].skipsByReason.disabled, 1);

			const badRes = spawnSync(process.execPath, [CLI_PATH, "--bogus"], { encoding: "utf8" });
			assert.notEqual(badRes.status, 0);

			assert.deepEqual(parseArgs(["--json", "--transport-dir", "/t", "--sessions-dir=/s", "/a"]), {
				help: false,
				json: true,
				transportDirs: ["/t"],
				sessionsDirs: ["/s"],
				inputs: ["/a"],
				minPercentileSamples: 5,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
