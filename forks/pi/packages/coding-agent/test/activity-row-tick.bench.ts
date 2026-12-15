/**
 * Activity row tick benchmark: one frame re-renders every live row with a new elapsed value.
 *
 * A live profile of a long session (`scratch/pi-cpu-profile-2026-10-10.md`) put formatActivityRow
 * at 19.3% inclusive of the render tick, with the ticking elapsed clock as the only changing input.
 * A frame here is one sweep over `rows`, each call given a fresh row object and a later clock,
 * exactly as `activityRowData()` + `renderActivityRow()` do it.
 *
 * Run it at two revisions to compare:
 *
 *   cd packages/coding-agent
 *   node ../../node_modules/vitest/dist/cli.js bench test/activity-row-tick.bench.ts
 *
 * The memo counters are read through an optional accessor so the same script runs on a revision
 * that has no layout memo, and that run is the "before" number.
 */

import { bench, describe } from "vitest";
import * as activityRowModule from "../src/modes/interactive/components/activity-row.ts";
import { type ActivityRowData, formatActivityRow } from "../src/modes/interactive/components/activity-row.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

interface MemoStats {
	hits: number;
	misses: number;
	entries: number;
	characters: number;
}

const readStats = (activityRowModule as { getActivityRowCacheStats?: () => MemoStats }).getActivityRowCacheStats;
const clearMemo = (activityRowModule as { resetActivityRowCache?: () => void }).resetActivityRowCache;

initTheme("dark");

const ROWS = 200;
const WIDTH = 100;
const types = ["bash", "read", "task", "code", "receipt", "extension"];
const shortDescriptions = [
	"/workspace/packages/tui/src/utils.ts",
	"npm run test:integration -- packages/tui",
	"git status --short",
	"reading src/modes/interactive/components/activity-row.ts",
	"npm ci --ignore-scripts",
	"rg -n truncateToWidth packages/tui/src",
];
const longDescriptions = [
	"task prompt · summarize the perf profile and propose the next lever · 让终端宽度测量正确",
	"a settled tool output body with a separator · and 👍🏽 emoji in it",
	`a long description · ${"x ".repeat(1024)}`,
];

function makeRows(descriptions: readonly string[]): ActivityRowData[] {
	return Array.from({ length: ROWS }, (_, index) => ({
		type: types[index % types.length]!,
		description: descriptions[index % descriptions.length]!,
		metadata: index % 5 === 0 ? "running" : index % 7 === 0 ? "error upstream refused" : "completed",
		origin: index % 3 === 0 ? "CM1" : undefined,
		outputTokens: index % 4 === 0 ? 1200 + index : undefined,
		startedAt: 1_730_000_000_000 + index * 1000,
		elapsedMs: 1000,
		endedAt: undefined,
	}));
}

const rows = makeRows(shortDescriptions);
const heavyRows = makeRows(longDescriptions);

let tick = 0;
function frame(): void {
	for (const row of rows) {
		tick += 7;
		formatActivityRow({ ...row, elapsedMs: tick % 3_600_000 }, WIDTH);
	}
}

function heavyFrame(): void {
	for (const row of heavyRows) {
		tick += 7;
		formatActivityRow({ ...row, elapsedMs: tick % 3_600_000 }, WIDTH);
	}
}

// Two frames outside the timed loop: the first fills the memo, the second is the steady state a
// running session reaches, which is what the counters below describe. Written straight to stderr
// because the bench reporter owns stdout.
function reportSteadyState(name: string, run: () => void): void {
	clearMemo?.();
	run();
	const primed = readStats?.();
	run();
	const steady = readStats?.();
	process.stderr.write(
		`STATS ${JSON.stringify({
			scenario: name,
			rows: ROWS,
			steadyStateHits: steady && primed ? steady.hits - primed.hits : null,
			steadyStateMisses: steady && primed ? steady.misses - primed.misses : null,
			entries: steady?.entries ?? null,
			characters: steady?.characters ?? null,
		})}\n`,
	);
}

reportSteadyState("typical rows", frame);
reportSteadyState("long bodies", heavyFrame);

function benchFrame(name: string, run: () => void): void {
	describe(name, () => {
		bench(
			"frame",
			() => {
				run();
			},
			{ time: 500, warmupTime: 100 },
		);
	});
}

benchFrame("200 live activity rows, one clock tick each frame", frame);
benchFrame("200 live activity rows with long bodies per frame", heavyFrame);
