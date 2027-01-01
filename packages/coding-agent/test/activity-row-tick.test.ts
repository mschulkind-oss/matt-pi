import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import {
	formatActivityRow,
	getActivityRowCacheStats,
	resetActivityRowCache,
	runningSpinnerFrame,
} from "../src/modes/interactive/components/activity-row.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));

const running = {
	type: "bash",
	description: "reading /workspace/packages/tui/src/utils.ts while the clock runs",
	metadata: "running",
	startedAt: Date.now() - 5000,
	elapsedMs: 1000,
};

// A live row is re-rendered on every frame, and a frame is 90ms, so each tick is a different
// elapsed value for the same row.
test("a clock tick re-composes the elapsed cell without rebuilding the row", () => {
	resetActivityRowCache();
	const first = formatActivityRow(running, 100);
	expect(getActivityRowCacheStats()).toMatchObject({ hits: 0, misses: 1, entries: 1 });

	const later = formatActivityRow({ ...running, elapsedMs: 2000 }, 100);
	expect(getActivityRowCacheStats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });

	// The tick changed the clock and nothing else: same width, same truncated body, and the same
	// columns after the clock.
	const body = "utils.ts";
	const fromBody = (line: string) => line.slice(line.indexOf(body));
	expect(later).not.toBe(first);
	expect(visibleWidth(later)).toBe(visibleWidth(first));
	expect(fromBody(later)).toBe(fromBody(first));
	expect(later.slice(0, later.indexOf(body))).not.toBe(first.slice(0, first.indexOf(body)));
});

test("rows that change their static fields rebuild the layout", () => {
	resetActivityRowCache();
	formatActivityRow(running, 100);
	const before = getActivityRowCacheStats().misses;
	formatActivityRow({ ...running, elapsedMs: 3000, description: `${running.description}!` }, 100);
	formatActivityRow({ ...running, elapsedMs: 3000, metadata: "error upstream refused" }, 100);
	formatActivityRow({ ...running, elapsedMs: 3000, origin: "CM1" }, 100);
	formatActivityRow({ ...running, elapsedMs: 3000, outputTokens: 12 }, 100);
	formatActivityRow(running, 80);

	expect(getActivityRowCacheStats().misses - before).toBe(5);
});

test("a settled row is composed once and then painted from the memo", () => {
	resetActivityRowCache();
	const settled = { ...running, elapsedMs: undefined, endedAt: running.startedAt! + 1500 };
	const first = formatActivityRow(settled, 100);
	for (let frame = 0; frame < 100; frame++) expect(formatActivityRow({ ...settled }, 100)).toBe(first);

	const stats = getActivityRowCacheStats();
	expect(stats.misses).toBe(1);
	expect(stats.hits).toBe(100);
});

test("hover reuses the stored layout", () => {
	resetActivityRowCache();
	const plain = formatActivityRow(running, 100);
	const hovered = formatActivityRow(running, 100, false, true);

	expect(getActivityRowCacheStats()).toMatchObject({ hits: 1, misses: 1, entries: 1 });
	expect(hovered).not.toBe(plain);
	expect(hovered.includes(plain)).toBe(true);
	expect(visibleWidth(hovered)).toBe(100);
});

test("a theme change drops stored colors", () => {
	resetActivityRowCache();
	const dark = formatActivityRow(running, 100);
	initTheme("light");
	try {
		const light = formatActivityRow(running, 100);
		expect(light).not.toBe(dark);
		// The stored layout's resolved colors were dropped with the theme, so this repainted it.
		expect(getActivityRowCacheStats()).toMatchObject({ entries: 1, misses: 2, hits: 0 });
		expect(formatActivityRow(running, 100)).toBe(light);
		expect(getActivityRowCacheStats()).toMatchObject({ hits: 1 });
	} finally {
		initTheme("dark");
	}
});

test("holds both bounds however many rows a session measures", () => {
	resetActivityRowCache();
	const { entryLimit, keyLimit } = getActivityRowCacheStats();
	for (let index = 0; index < entryLimit * 2; index++)
		formatActivityRow({ ...running, description: `row ${index}`, elapsedMs: 1000 + index }, 100);
	const stats = getActivityRowCacheStats();

	expect(stats.entries).toBeLessThanOrEqual(entryLimit);
	expect(stats.characters).toBeLessThanOrEqual(stats.characterBudget);
	expect(keyLimit).toBeGreaterThan(0);

	// A row whose key alone would evict the memo is composed every tick instead of stored.
	resetActivityRowCache();
	const huge = { ...running, description: "x".repeat(keyLimit * 2) };
	const composed = formatActivityRow(huge, 100);
	expect(formatActivityRow(huge, 100)).toBe(composed);
	expect(getActivityRowCacheStats()).toMatchObject({ hits: 0, misses: 2, entries: 0 });
});

test("running rows default to ~ when spinner is omitted and render supplied spinner frames", () => {
	resetActivityRowCache();
	const staticRow = formatActivityRow(running, 100);
	expect(staticRow).toContain("~");

	const frame0 = formatActivityRow({ ...running, spinner: runningSpinnerFrame(0) }, 100);
	const frame1 = formatActivityRow({ ...running, spinner: runningSpinnerFrame(120) }, 100);
	expect(frame0).toContain("⠋");
	expect(frame1).toContain("⠙");
	expect(frame1).not.toBe(frame0);
});
