import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	CACHED_COMPACTION_SERIALIZER_VERSION,
	CACHED_COMPACTION_STRATEGY_VERSION,
} from "../src/core/compaction/cached-planner.ts";
import {
	CACHED_TELEMETRY_SCHEMA_VERSION,
	CachedCompactionTelemetryRecorder,
	type CachedSummaryCheckpointDetails,
	sanitizeTelemetryRecord,
} from "../src/core/compaction/cached-telemetry.ts";
import type { CompactionDetails } from "../src/core/compaction/compaction.ts";
import { SummaryRequestBudget } from "../src/core/compaction/summary-recovery.ts";

describe("cached-compaction content-free telemetry", () => {
	it("strips non-allowlisted fields and never persists secrets, prompts, or paths", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cc-tel-"));
		try {
			const rec = new CachedCompactionTelemetryRecorder(dir, { maxFileBytes: 4096, retainedFiles: 2 });
			rec.recordPlan({
				correlationOperationId: "op-uuid-1",
				sessionId: "sess-1",
				routeId: "openrouter/r1",
				trigger: "manual",
				eligible: false,
				skipReason: "route_unapproved",
				// Attempted disallowed fields that must be stripped:
				prompt: "TOP_SECRET_PROMPT",
				cwd: "/home/matt/secret-repo",
				rawError: "Bearer sk-live-secret",
				summaryText: "SECRET_SUMMARY",
				headers: { Authorization: "Bearer sk-123" },
			} as any);
			await rec.flush();
			const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(files.length, 1);
			const raw = readFileSync(join(dir, files[0]), "utf8");
			assert.equal(raw.includes("TOP_SECRET_PROMPT"), false);
			assert.equal(raw.includes("secret-repo"), false);
			assert.equal(raw.includes("sk-live-secret"), false);
			assert.equal(raw.includes("SECRET_SUMMARY"), false);
			assert.equal(raw.includes("sk-123"), false);
			const parsed = JSON.parse(raw.trim());
			assert.equal(parsed.schemaVersion, CACHED_TELEMETRY_SCHEMA_VERSION);
			assert.equal(parsed.strategyVersion, CACHED_COMPACTION_STRATEGY_VERSION);
			assert.equal(parsed.serializerVersion, CACHED_COMPACTION_SERIALIZER_VERSION);
			assert.equal(parsed.recordKind, "plan");
			assert.equal(parsed.correlationOperationId, "op-uuid-1");
			assert.equal(parsed.skipReason, "route_unapproved");
			assert.equal(typeof parsed.observedAtUtc, "string");
			assert.equal(typeof parsed.monotonicMs, "number");
			assert.equal(typeof parsed.processRunId, "string");
			assert.equal(typeof parsed.bootId, "string");
			assert.equal(typeof parsed.recordId, "string");
			assert.ok(parsed.buildIdentity && typeof parsed.buildIdentity === "object");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes all four record families (plan, attempt, outcome, probe) with strict allowlists", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cc-tel-all-"));
		try {
			const rec = new CachedCompactionTelemetryRecorder(dir, { maxFileBytes: 65536, retainedFiles: 2 });
			rec.recordPlan({
				correlationOperationId: "op-1",
				sessionId: "sess-1",
				routeId: "route-1",
				trigger: "threshold",
				eligible: true,
				prefixTokensEstimate: 1000,
				trailingTokensEstimate: 50,
				retainedTailTokensEstimate: 200,
				boundaryAnchorPresent: true,
				roomCheckPassed: true,
				prefixCheckResult: "matched",
				secretField: "LEAK_PLAN",
			} as any);
			rec.recordAttempt({
				correlationOperationId: "op-1",
				attemptId: "att-1",
				routeId: "route-1",
				shapeId: "trailing_user_anchor_v1",
				requestBuildMs: 3.2,
				provider: "openrouter",
				api: "openai-completions",
				model: "deepseek/deepseek-v3.2",
				stopReason: "stop",
				toolCallAttempted: false,
				validationResult: "valid",
				summaryChars: 420,
				summaryTokensEstimate: 105,
				usage: { input: 100, output: 105, cacheRead: 900, cacheWrite: 0, totalTokens: 1105 },
				cacheReadRatio: 0.9,
				cacheReadDenominator: 1000,
				costSource: "reported",
				messages: [{ role: "user", content: "LEAK_ATTEMPT" }],
			} as any);
			rec.recordOutcome({
				correlationOperationId: "op-1",
				sessionId: "sess-1",
				outcome: "committed_cached",
				checkpointId: "entry-9",
				tokensBefore: 1200,
				tokensAfterEstimate: 305,
				committedSummaryChars: 420,
				routeSuspensionChanged: false,
				rawProviderResponse: "LEAK_OUTCOME",
			} as any);
			rec.recordProbe({
				probeId: "probe-1",
				routeFingerprint: "fp-abc",
				shapeVariant: "trailing_user_anchor_v1",
				controlKind: "warm",
				priorPromptTokens: 1000,
				cacheReadTokens: 920,
				cacheReadRatio: 0.92,
				stopReason: "stop",
				toolCallAttempted: false,
				emptyOutput: false,
				passClass: "pass",
				probePrompt: "LEAK_PROBE",
			} as any);
			await rec.flush();
			const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.equal(files.length, 1);
			const raw = readFileSync(join(dir, files[0]), "utf8");
			assert.equal(raw.includes("LEAK_"), false);
			const lines = raw.trim().split("\n").map((line) => JSON.parse(line));
			assert.deepEqual(
				lines.map((l) => l.recordKind),
				["plan", "attempt", "outcome", "probe"],
			);
			assert.equal(lines[1].attemptId, "att-1");
			assert.equal(lines[2].outcome, "committed_cached");
			assert.equal(lines[3].probeId, "probe-1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fails open when directory is unwritable and rotates within maxFileBytes", async () => {
		const bad = new CachedCompactionTelemetryRecorder("/dev/null/cached-compaction");
		assert.doesNotThrow(() => {
			bad.recordOutcome({
				correlationOperationId: "op-2",
				sessionId: "sess-2",
				outcome: "skipped",
				reason: "disabled",
			} as any);
		});
		await bad.flush();
		assert.ok(bad.health.writeFailures >= 1);
		assert.equal(typeof sanitizeTelemetryRecord, "function");

		const dir = mkdtempSync(join(tmpdir(), "cc-tel-rot-"));
		try {
			// Create an expired (>7 days old) file to verify age pruning.
			const oldFile = join(dir, "cached-compaction-999999-00000000-0000-0000-0000-000000000000-000000.jsonl");
			writeFileSync(oldFile, "{}\n");
			const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
			utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

			const rec = new CachedCompactionTelemetryRecorder(dir, { maxFileBytes: 400, retainedFiles: 2 });
			for (let i = 0; i < 12; i++) {
				rec.recordOutcome({
					correlationOperationId: `op-${i}`,
					sessionId: `sess-${i}`,
					outcome: "skipped",
					reason: "disabled",
				});
			}
			await rec.flush();
			const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			assert.ok(files.length <= 2, `expected <= 2 retained files, got ${files.length}`);
			assert.equal(files.includes("cached-compaction-999999-00000000-0000-0000-0000-000000000000-000000.jsonl"), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("plumbs correlationOperationId through SummaryRequestBudget and CompactionDetails", () => {
		const budget = new SummaryRequestBudget(4, "corr-op-uuid-42");
		assert.equal(budget.correlationOperationId, "corr-op-uuid-42");
		budget.beginStage("history");
		budget.take();
		budget.recordThrown();
		budget.finish("failed");

		const details: CompactionDetails = {
			readFiles: [],
			modifiedFiles: [],
			cachedSummary: {
				strategy: "cached",
				routeId: "openrouter/r1",
				approvalId: "app-1",
				approvalVersion: 1,
				outcome: "committed_cached",
				correlationOperationId: "corr-op-uuid-42",
				usage: { input: 10, output: 20, cacheRead: 100, cacheWrite: 0, totalTokens: 130 },
			} satisfies CachedSummaryCheckpointDetails,
		};
		assert.equal(details.cachedSummary?.correlationOperationId, "corr-op-uuid-42");
	});
});
