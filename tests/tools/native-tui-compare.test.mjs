import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
	assertParity,
	resolveCompareOutDir,
	runComparison,
	stripAnsi,
	visibleWidth,
} from "../../tools/native-tui-compare.mjs";

// The repository root is wherever this checkout lives. The fallback must sit under it, even when that
// checkout is itself under /tmp (as in the gate's ephemeral clean checkouts).
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("resolveCompareOutDir uses YOLO_DURABLE_DIR or .yolo/durable (never /tmp)", () => {
	const fromEnv = resolveCompareOutDir(undefined, { YOLO_DURABLE_DIR: "/var/durable/run1" });
	assert.equal(fromEnv, "/var/durable/run1/native-tui-compare");
	assert.ok(!fromEnv.startsWith("/tmp"));

	const fallback = resolveCompareOutDir(undefined, {});
	assert.equal(fallback, join(REPO_ROOT, ".yolo/durable/native-tui-compare"));
});

test("runComparison passes all Pi TS vs pi-native-tui Go parity checks at 80, 120, and 160 cols", async () => {
	const scratchBase = process.env.YOLO_DURABLE_DIR || join(process.cwd(), ".yolo/durable");
	const outDir = mkdtempSync(join(scratchBase, "compare-test-"));
	try {
		const res = await runComparison({ outDir, generatePng: false });
		assert.equal(res.parity.failed, 0, `unexpected parity failures: ${JSON.stringify(res.parity.failures)}`);
		assert.equal(res.parity.passed, res.parity.total);
		assert.equal(res.parity.total, 48);

		for (const width of [80, 120, 160]) {
			const svgPath = join(outDir, `compare-${width}.svg`);
			const txtPath = join(outDir, `compare-${width}.txt`);
			assert.ok(existsSync(svgPath), `missing ${svgPath}`);
			assert.ok(existsSync(txtPath), `missing ${txtPath}`);
			const svg = readFileSync(svgPath, "utf8");
			assert.ok(svg.includes(`pi-before (Pi TS) — ${width} cols`));
			assert.ok(svg.includes(`native-tui-after (pi-native-tui Go) — ${width} cols`));
			assert.ok(svg.includes("PARITY PASS"));
		}
		assert.ok(existsSync(res.reportPath));
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

test("assertParity detects column drift, glyph mismatch, timestamp drift, category order, and overflow", () => {
	const corpus = {
		widths: [80],
		fixtures: [
			{
				id: "row-1",
				kind: "activityRow",
				expected: { glyph: "✓", hasStartClock: true },
				data: { type: "read", description: "a.txt", metadata: "completed" },
			},
			{
				id: "sum-1",
				kind: "activitySummary",
				expected: { orderedTokens: ["calls", "file", "shell"] },
				activity: [],
			},
		],
	};

	const tsResults = [
		{ id: "row-1", kind: "activityRow", width: 80, ansi: "\x1b[2m09:05:03 AM\x1b[22m ✓ 120ms      ↓ 10      read       a.txt" },
		{ id: "sum-1", kind: "activitySummary", width: 80, ansi: "09:05:03 AM · activity ·   2 calls ·   1 file  ·   1 shell             completed" },
	];

	// Exact match passes
	const clean = assertParity(corpus, tsResults, tsResults);
	assert.equal(clean.failed, 0);

	// Drift in glyph / timestamp / category order fails
	const driftedGo = [
		{ id: "row-1", kind: "activityRow", width: 80, ansi: "09:05:04 AM ! 120ms      ↓ 10      read       a.txt" },
		{ id: "sum-1", kind: "activitySummary", width: 80, ansi: "09:05:03 AM · activity ·   2 calls ·   1 shell ·   1 file              completed" },
	];
	const drifted = assertParity(corpus, tsResults, driftedGo);
	assert.equal(drifted.failed, 2);
	assert.match(drifted.failures[0].reason, /Plain-text parity mismatch/);
	assert.match(drifted.failures[1].reason, /Plain-text parity mismatch/);

	// Overflow / newline fails
	const overflowGo = [
		{ id: "row-1", kind: "activityRow", width: 80, ansi: "x".repeat(81) },
		{ id: "sum-1", kind: "activitySummary", width: 80, ansi: "line1\nline2" },
	];
	const overflowed = assertParity(corpus, tsResults, overflowGo);
	assert.ok(overflowed.failed >= 2);

	assert.equal(stripAnsi("\x1b[31mhi\x1b[0m"), "hi");
	assert.equal(visibleWidth("\x1b[31m✓\x1b[0m"), 1);
});
