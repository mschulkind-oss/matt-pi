import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
	backtestCachedCompaction,
	formatBacktestText,
	getDefaultSessionsDir,
	parseArgs,
	UsageError,
} from "../../tools/cached-compaction-backtest.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CLI_PATH = join(REPO_ROOT, "tools", "cached-compaction-backtest.mjs");

function makeTestModel(overrides = {}) {
	return {
		id: "test-sonnet",
		name: "Test Sonnet",
		wireId: "test-sonnet",
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		workingContextWindow: 200000,
		maxTokens: 8192,
		...overrides,
	};
}

function makeSessionLine(obj) {
	return JSON.stringify(obj);
}

function buildEligibleSessionLines({
	baseTimeMs = 1_700_000_000_000,
	gapBeforeCompactionMs = 30_000,
	cacheRead = 12_000,
	cacheWrite = 0,
	interveningUser = false,
	duplicateAnchor = false,
	trigger,
} = {}) {
	const t0 = baseTimeMs;
	const lines = [
		makeSessionLine({
			type: "session",
			version: 3,
			id: "sess-1",
			timestamp: new Date(t0).toISOString(),
			cwd: "/workspace/test",
		}),
		makeSessionLine({
			type: "model_change",
			id: "mc-1",
			parentId: null,
			timestamp: new Date(t0 + 1000).toISOString(),
			provider: "openrouter",
			modelId: "test-sonnet",
		}),
		makeSessionLine({
			type: "thinking_level_change",
			id: "tl-1",
			parentId: "mc-1",
			timestamp: new Date(t0 + 2000).toISOString(),
			thinkingLevel: "medium",
		}),
		makeSessionLine({
			type: "message",
			id: "u-1",
			parentId: "tl-1",
			timestamp: new Date(t0 + 3000).toISOString(),
			message: {
				role: "user",
				content: [{ type: "text", text: "Earlier user prompt ".repeat(150) }],
				timestamp: t0 + 3000,
			},
		}),
		makeSessionLine({
			type: "message",
			id: "a-1",
			parentId: "u-1",
			timestamp: new Date(t0 + 4000).toISOString(),
			message: {
				role: "assistant",
				provider: "openrouter",
				model: "test-sonnet",
				api: "openai-completions",
				stopReason: "stop",
				content: [{ type: "text", text: "Earlier assistant reply ".repeat(150) }],
				usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 5000, totalTokens: 6200 },
				timestamp: t0 + 4000,
			},
		}),
		makeSessionLine({
			type: "message",
			id: "u-2",
			parentId: "a-1",
			timestamp: new Date(t0 + 5000).toISOString(),
			message: {
				role: "user",
				content: [
					{
						type: "text",
						text: duplicateAnchor
							? "Earlier user prompt"
							: "Unique kept boundary message for anchor extraction.",
					},
				],
				timestamp: t0 + 5000,
			},
		}),
		makeSessionLine({
			type: "message",
			id: "a-2",
			parentId: "u-2",
			timestamp: new Date(t0 + 6000).toISOString(),
			message: {
				role: "assistant",
				provider: "openrouter",
				model: "test-sonnet",
				api: "openai-completions",
				stopReason: "stop",
				content: [{ type: "text", text: "Recent assistant response." }],
				usage: { input: 500, output: 100, cacheRead, cacheWrite, totalTokens: 600 + cacheRead + cacheWrite },
				timestamp: t0 + 6000,
			},
		}),
	];

	let lastParent = "a-2";
	if (interveningUser) {
		lines.push(
			makeSessionLine({
				type: "message",
				id: "u-3",
				parentId: "a-2",
				timestamp: new Date(t0 + 7000).toISOString(),
				message: {
					role: "user",
					content: [{ type: "text", text: "Intervening user message before compaction." }],
					timestamp: t0 + 7000,
				},
			}),
		);
		lastParent = "u-3";
	}

	const compactTime = t0 + 6000 + gapBeforeCompactionMs;
	lines.push(
		makeSessionLine({
			type: "compaction",
			id: "c-1",
			parentId: lastParent,
			timestamp: new Date(compactTime).toISOString(),
			summary: "Summary of earlier conversation.",
			firstKeptEntryId: "u-2",
			tokensBefore: 12500,
			...(trigger ? { details: { cachedSummary: { trigger } } } : {}),
		}),
	);

	return lines.join("\n") + "\n";
}

describe("cached-compaction-backtest", () => {
	it("parses CLI flags and defaults --sessions-dir to ~/.pi/agent/sessions", () => {
		const defaults = parseArgs([]);
		assert.deepEqual(defaults.sessionsDirs, [getDefaultSessionsDir()]);
		assert.equal(defaults.assumeApproved, false);
		assert.equal(defaults.freshnessWindowMs, undefined);
		assert.equal(defaults.json, false);
		assert.equal(defaults.help, false);

		const custom = parseArgs([
			"--json",
			"--assume-approved",
			"--sessions-dir",
			"/tmp/s1",
			"--sessions-dir=/tmp/s2",
			"--freshness-window-ms",
			"600000",
			"--routes-path=/tmp/routes.json",
		]);
		assert.equal(custom.json, true);
		assert.equal(custom.assumeApproved, true);
		assert.deepEqual(custom.sessionsDirs, ["/tmp/s1", "/tmp/s2"]);
		assert.equal(custom.freshnessWindowMs, 600000);
		assert.equal(custom.routesPath, "/tmp/routes.json");

		assert.throws(() => parseArgs(["--unknown"]), UsageError);
		assert.throws(() => parseArgs(["--freshness-window-ms", "0"]), UsageError);
		assert.throws(() => parseArgs(["--freshness-window-ms=-5"]), UsageError);
		assert.throws(() => parseArgs(["--sessions-dir"]), UsageError);
	});

	it("evaluates eligible compaction points with --assume-approved and reports savings without mutating files", async () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-bt-elig-"));
		try {
			const sessionPath = join(dir, "session.jsonl");
			const originalContent = buildEligibleSessionLines();
			writeFileSync(sessionPath, originalContent, "utf8");

			const model = makeTestModel();
			const report = await backtestCachedCompaction({
				sessionsDirs: [dir],
				assumeApproved: true,
				resolveModel: () => model,
			});

			assert.equal(report.readOnly, true);
			assert.equal(report.summary.sessionsScanned, 1);
			assert.equal(report.summary.sessionsWithCompactions, 1);
			assert.equal(report.summary.compactionPointsTotal, 1);
			assert.equal(report.summary.eligibleCount, 1);
			assert.equal(report.summary.skippedCount, 0);
			assert.equal(report.summary.eligibilityRate, 1);
			assert.ok(report.savings.estimatedInputTokensSaved > 0);
			assert.ok(report.savings.estimatedSavedMicroDollars > 0);
			assert.ok(report.costLabel.includes("not invoices"));
			assert.equal(report.routes["openrouter/test-sonnet"].eligibleCount, 1);
			assert.equal(readFileSync(sessionPath, "utf8"), originalContent);

			const text = formatBacktestText(report);
			assert.ok(text.includes("Cached-Compaction Offline Session Backtest"));
			assert.ok(text.includes("openrouter/test-sonnet"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("respects --freshness-window-ms and classifies skip reasons accurately", async () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-bt-skips-"));
		try {
			writeFileSync(join(dir, "stale.jsonl"), buildEligibleSessionLines({ gapBeforeCompactionMs: 450_000 }));
			writeFileSync(
				join(dir, "no-cache.jsonl"),
				buildEligibleSessionLines({ cacheRead: 0, cacheWrite: 0 }),
			);
			writeFileSync(join(dir, "intervening.jsonl"), buildEligibleSessionLines({ interveningUser: true }));
			writeFileSync(join(dir, "overflow.jsonl"), buildEligibleSessionLines({ trigger: "overflow" }));
			writeFileSync(join(dir, "dup-anchor.jsonl"), buildEligibleSessionLines({ duplicateAnchor: true }));

			const model = makeTestModel();
			const defaultReport = await backtestCachedCompaction({
				sessionsDirs: [dir],
				assumeApproved: true,
				resolveModel: () => model,
			});

			assert.equal(defaultReport.summary.compactionPointsTotal, 5);
			assert.equal(defaultReport.summary.eligibleCount, 0);
			assert.equal(defaultReport.summary.skipReasonBreakdown.cache_too_old, 1);
			assert.equal(defaultReport.summary.skipReasonBreakdown.no_cache_evidence, 1);
			assert.equal(defaultReport.summary.skipReasonBreakdown.branch_or_tail_invalidated, 1);
			assert.equal(defaultReport.summary.skipReasonBreakdown.overflow, 1);
			assert.equal(defaultReport.summary.skipReasonBreakdown.no_unique_anchor, 1);

			const extendedFreshnessReport = await backtestCachedCompaction({
				sessionsDirs: [dir],
				assumeApproved: true,
				freshnessWindowMs: 600_000,
				resolveModel: () => model,
			});

			assert.equal(extendedFreshnessReport.summary.eligibleCount, 1);
			assert.equal(extendedFreshnessReport.summary.skipReasonBreakdown.cache_too_old ?? 0, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("checks read-only routes file when --assume-approved is false and handles branching + malformed lines", async () => {
		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-bt-branch-"));
		try {
			const routesPath = join(dir, "routes.json");
			writeFileSync(routesPath, JSON.stringify({ approvals: [] }), "utf8");

			const sessionPath = join(dir, "branch.jsonl");
			const base = buildEligibleSessionLines();
			// Add a sibling branch with a user message that is NOT on c-1's parentId chain, plus a malformed line
			const extra = [
				makeSessionLine({
					type: "message",
					id: "u-sibling",
					parentId: "a-2",
					timestamp: new Date(1_700_000_010_000).toISOString(),
					message: { role: "user", content: [{ type: "text", text: "Sibling branch" }], timestamp: 1_700_000_010_000 },
				}),
				"{not valid json",
			].join("\n");
			writeFileSync(sessionPath, `${base}${extra}\n`, "utf8");

			const model = makeTestModel();
			const unapprovedReport = await backtestCachedCompaction({
				sessionsDirs: [dir],
				assumeApproved: false,
				routesPath,
				resolveModel: () => model,
			});

			assert.equal(unapprovedReport.summary.malformedLines, 1);
			assert.equal(unapprovedReport.summary.compactionPointsTotal, 1);
			assert.equal(unapprovedReport.summary.eligibleCount, 0);
			assert.equal(unapprovedReport.summary.skipReasonBreakdown.route_unapproved, 1);
			assert.equal(readFileSync(routesPath, "utf8"), JSON.stringify({ approvals: [] }));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("CLI supports --help, --json, --sessions-dir, and exits 2 on invalid flags", () => {
		const helpRes = spawnSync(process.execPath, [CLI_PATH, "--help"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
		});
		assert.equal(helpRes.status, 0);
		assert.ok(helpRes.stdout.includes("Usage: node tools/cached-compaction-backtest.mjs"));
		assert.ok(helpRes.stdout.includes("--assume-approved"));
		assert.ok(helpRes.stdout.includes("--freshness-window-ms"));

		const dir = mkdtempSync(join(process.cwd(), ".tmp-cc-bt-cli-"));
		try {
			writeFileSync(join(dir, "s.jsonl"), buildEligibleSessionLines(), "utf8");
			const jsonRes = spawnSync(
				process.execPath,
				[CLI_PATH, "--json", "--assume-approved", "--sessions-dir", dir],
				{ cwd: REPO_ROOT, encoding: "utf8" },
			);
			assert.equal(jsonRes.status, 0, jsonRes.stderr);
			const parsed = JSON.parse(jsonRes.stdout);
			assert.equal(parsed.readOnly, true);
			assert.equal(parsed.summary.sessionsScanned, 1);
			assert.equal(parsed.summary.compactionPointsTotal, 1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const badRes = spawnSync(process.execPath, [CLI_PATH, "--bogus-flag"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
		});
		assert.equal(badRes.status, 2);
	});
});
