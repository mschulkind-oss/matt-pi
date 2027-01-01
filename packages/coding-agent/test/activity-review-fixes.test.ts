import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { formatActivityClock } from "../src/modes/interactive/components/activity-row.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
const at = Date.UTC(2026, 9, 9, 12, 34, 56);
test.each([48, 120])("head-tail with a live response and hidden middle reveals rows without details at %i", (width) => {
	for (const y of [0, 1, 2, 3, 4]) {
		const group = new RoutineToolTranscriptContainer();
		group.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
		const tools = Array.from({ length: 6 }, (_, i) => {
			const item = new ToolExecutionComponent(
				"read",
				String(i),
				{ path: String(i) },
				{ transcriptPresentation: () => normalizeTranscriptPresentation({ mode: "compact" }) },
				undefined,
				{ requestRender() {} } as never,
				"/tmp",
			);
			item.updateResult({ content: [{ type: "text", text: `DETAIL ${i}` }], isError: false });
			group.addChild(item);
			return item;
		});
		group.addChild(new ResponseWaitingComponent(at));
		const rows = group.render(width);
		expect(rows).toHaveLength(5);
		group.handleMouse({
			type: "click",
			button: "left",
			x: 0,
			y,
			screenX: 0,
			screenY: y,
			width,
			height: rows.length,
		} as never);
		group.render(width);
		expect(tools.every((t) => !t.getExpanded())).toBe(true);
	}
});
test.each([48, 120])("end-only recorded compaction clock remains visible at %i", (width) => {
	const component = new CompactionSummaryMessageComponent({
		role: "compactionSummary",
		summary: "original",
		tokensBefore: 258000,
		timestamp: at,
	} as never);
	const row = stripAnsi(component.renderActivityRow(width, false, false)[0]);
	expect(row).toContain(formatActivityClock(at));
	expect(visibleWidth(row)).toBeLessThanOrEqual(width);
	expect(component.activityRowData().startedAt).toBeUndefined();
});
test("fallback status rows stay inside width 1..12", () => {
	const provider = new FooterDataProvider("/tmp");
	provider.setExtensionStatus("important", "ACTUAL INFRASTRUCTURE STATUS");
	const session = {
		state: {},
		modelRuntime: {},
		getContextUsage: () => undefined,
		sessionManager: {
			getBranch: () => [],
			getEntries: () => [],
			getEntryCount: () => 0,
			getUsageTotals: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }),
			getLatestCacheHitRate: () => undefined,
			getCompactionCount: () => 0,
			getSessionId: () => "s",
			getLeafId: () => "l",
			getCwd: () => "/tmp",
			getSessionName: () => undefined,
		},
	};
	const footer = new FooterComponent(session as never, provider);
	try {
		for (let width = 1; width <= 12; width++)
			for (const line of footer.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	} finally {
		provider.dispose();
	}
});
