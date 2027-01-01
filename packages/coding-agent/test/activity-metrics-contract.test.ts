import { describe, expect, it } from "vitest";
import { createCompactionSummaryMessage } from "../src/core/messages.js";
import { SessionManager } from "../src/core/session-manager.js";
import { formatActivityRow } from "../src/modes/interactive/components/activity-row.js";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const stripAnsi = (value: string) => value.replace(/\x1b\[[0-9;]*m/g, "");

const CLOCK_RE = /\d{2}:\d{2}:\d{2} [AP]M/g;
const DUR_RE = /\b\d+(?:\.\d+)?(?:ms|s)\b/;

describe("collapsed activity metrics contract", () => {
	initTheme("dark");

	it("persists compaction startedAt and durationMs through SessionManager and renders start, duration, and end clocks", () => {
		const sm = SessionManager.inMemory();
		const startedAt = Date.now() - 8400;
		const id = sm.appendCompaction(
			"Condensed session summary",
			null,
			249000,
			undefined,
			false,
			undefined,
			{
				version: 1,
				before: { tokens: 249000, estimated: true, basis: "sdk-message-estimator" },
				after: { tokens: 47000, estimated: true, basis: "sdk-message-estimator" },
			},
			undefined,
			{ startedAt },
		);

		const entry = sm.getEntry(id);
		expect(entry?.type).toBe("compaction");
		if (entry?.type === "compaction") {
			expect(entry.startedAt).toBe(startedAt);
			expect(entry.durationMs).toBeGreaterThanOrEqual(8000);
		}

		const { messages } = sm.buildSessionProjection();
		const compactionMsg = messages.find((m) => m.role === "compactionSummary");
		expect(compactionMsg).toBeDefined();
		if (compactionMsg?.role === "compactionSummary") {
			const comp = new CompactionSummaryMessageComponent(compactionMsg);
			const data = comp.activityRowData();
			expect(data.startedAt).toBe(startedAt);
			expect(data.elapsedMs).toBeGreaterThanOrEqual(8000);
			expect(data.endedAt).toBeGreaterThanOrEqual(startedAt);

			const row = stripAnsi(comp.renderActivityRow(120)[0] ?? "");
			expect(row).toContain("compaction");
			expect(row).toContain("Compacted ~249k → ~47k tokens");
			expect(row.match(CLOCK_RE)?.length ?? 0).toBeGreaterThanOrEqual(2);
			expect(row).toMatch(DUR_RE);
		}
	});

	it("keeps legacy timestamp-only compaction entries showing start clock, 0ms duration, and end clock", () => {
		const msg = createCompactionSummaryMessage("Legacy summary", 100000, "2026-04-16T11:15:02.000Z");
		const comp = new CompactionSummaryMessageComponent(msg);
		const row = stripAnsi(comp.renderActivityRow(120)[0] ?? "");
		expect(row.match(CLOCK_RE)?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(row).toMatch(DUR_RE);
	});

	it("renders uniform timing columns across shell, read, thinking, and compaction rows", () => {
		const t0 = Date.parse("2026-04-16T11:15:00.000Z");
		const t1 = t0 + 6800;
		const rows = [
			{ type: "shell", description: "$ echo hi", metadata: "completed", startedAt: t0, elapsedMs: 6800, endedAt: t1 },
			{ type: "read", description: "read README.md", metadata: "completed", startedAt: t0, elapsedMs: 6800, endedAt: t1 },
			{ type: "thinking", description: "Analyzing…", metadata: "info", startedAt: t0, elapsedMs: 6800, endedAt: t1 },
			{
				type: "compaction",
				description: "Compacted ~249k → ~47k tokens",
				metadata: "info",
				startedAt: t0,
				elapsedMs: 6800,
				endedAt: t1,
			},
		];
		for (const data of rows) {
			const plain = stripAnsi(formatActivityRow(data, 120));
			expect(plain.match(CLOCK_RE)?.length ?? 0, `row ${data.type}: ${plain}`).toBeGreaterThanOrEqual(2);
			expect(plain, `row ${data.type}: ${plain}`).toMatch(DUR_RE);
		}
	});

	it("never renders an animated Braille spinner on a completed row that has endedAt even when metadata is running", () => {
		const t0 = Date.parse("2026-04-16T02:13:16.000Z");
		const t1 = t0 + 10100;
		const plain = stripAnsi(
			formatActivityRow(
				{
					type: "receipt",
					description: "BG task · start; running",
					metadata: "running",
					spinner: "⠇",
					startedAt: t0,
					elapsedMs: 10100,
					endedAt: t1,
				},
				120,
			),
		);
		expect(plain).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
		expect(plain).toContain("~");
	});
});
