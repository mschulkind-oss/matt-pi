import { visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { formatActivityRow } from "../src/modes/interactive/components/activity-row.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));

const base = { type: "session_search", description: '{"query":"x"}', metadata: "ok", elapsedMs: 24 };
const at = new Date(2026, 9, 8, 13, 42, 7).getTime();
// Start clock (12) + status glyph (1) + gap (1) + duration (7) + gap (1).
const typeAt = 12 + 1 + 1 + 10 + 1 + 9 + 1;

test.each([80, 120])("fixed columns align with and without a codemode tag at %i columns", (w) => {
	const rows = [
		{ ...base, startedAt: at, endedAt: at + 24 },
		{ ...base, origin: "CM1", startedAt: at, endedAt: at + 24 },
		{ ...base, origin: "CM1" },
		{ ...base, origin: "CM12>3" },
		{ ...base },
	].map((d) => stripAnsi(formatActivityRow(d, w)));
	for (const r of rows) {
		expect(r[12]).toBe("\u2713");
		expect(r.slice(typeAt, typeAt + 10)).toBe("session_s…");
		expect(visibleWidth(r)).toBeLessThanOrEqual(w);
	}
	expect(rows[1].slice(typeAt + 11).startsWith("CM1 {")).toBe(true);
	expect(rows[3].slice(typeAt + 11).startsWith("CM12>3 {")).toBe(true);
	expect(rows[0].slice(typeAt + 11).startsWith("{")).toBe(true);
});

test.each([20, 24, 40, 48, 64, 80, 120])("mixed activity types keep the same schema at width %i", (width) => {
	const rows = ["read", "shell", "code", "receipt", "response"]
		.flatMap((type) => [
			{ type, description: "漢字 description", metadata: "running" },
			{
				type,
				description: "漢字 description",
				metadata: "completed",
				startedAt: at,
				endedAt: at + 100000,
				elapsedMs: 100000,
				outputTokens: 42,
			},
		])
		.map((data) => stripAnsi(formatActivityRow(data, width)));
	const offset = (line: string) => visibleWidth(line.slice(0, line.indexOf("漢")));
	expect(new Set(rows.map(offset)).size).toBe(1);
	for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	// The unknown clock/elapsed/output cells are empty, so the status glyph is the first visible cell.
	if (width >= 64) expect(rows[0]).toMatch(/^\s*~/);
	if (width >= 40) {
		expect(rows[0]).not.toContain("↓");
		expect(rows[1]).toContain("↓ 42");
	}
});

test("the tool-name column sits at the same offset on an untagged row", () => {
	const untagged = stripAnsi(formatActivityRow({ ...base, startedAt: at }, 120));
	expect(untagged.slice(typeAt, typeAt + 10)).toBe("session_s…");
});

test("unknown output, elapsed and clock cells stay empty instead of printing a placeholder", () => {
	const row = stripAnsi(formatActivityRow({ type: "read", description: "source.ts", metadata: "running" }, 120));
	expect(row).not.toContain("↓");
	expect(row).not.toContain("↓ ?");
	// A known count still appears; the ~ prefix marks an SDK estimate.
	const known = stripAnsi(formatActivityRow({ ...base, outputTokens: 7 }, 120));
	expect(known).toContain("↓ 7");
	const estimated = stripAnsi(formatActivityRow({ ...base, outputTokens: 7, outputEstimated: true }, 120));
	expect(estimated).toContain("↓ ~7");
});

test("a narrow tagged row keeps the tag after the type", () => {
	const line = stripAnsi(formatActivityRow({ ...base, origin: "CM1" }, 20));
	expect(line.startsWith("sessi… CM1")).toBe(true);
	expect(visibleWidth(line)).toBeLessThanOrEqual(20);
});
