import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { responseMetricsView } from "../src/core/response-metrics.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");
test.each([40, 48, 120])(
	"sampled-out active response retains shared metrics without extra rows or hidden-item clicks at %i",
	(width) => {
		const view = responseMetricsView({
			version: 1,
			startedAt: 100,
			elapsedMs: 2000,
			outputTokens: 120,
			basis: "sdk-reported",
			phase: "streaming",
		});
		const group = new RoutineToolTranscriptContainer();
		group.setActivityViewSettings({ restingMode: "head-tail", headRows: 1, tailRows: 0 });
		const tools = Array.from(
			{ length: 3 },
			(_, i) =>
				new ToolExecutionComponent(
					"read",
					String(i),
					{ path: String(i) },
					{},
					undefined,
					{ requestRender() {} } as never,
					"/tmp",
				),
		);
		group.addChild(new ResponseWaitingComponent(100, "streaming response", () => view));
		for (const tool of tools) group.addChild(tool);
		const rows = group.render(width);
		expect(rows).toHaveLength(2);
		expect(stripAnsi(rows[1])).toContain(view.label);
		expect(rows.every((r) => visibleWidth(r) <= width)).toBe(true);
		group.handleMouse({
			type: "click",
			button: "left",
			x: 0,
			y: 1,
			screenX: 0,
			screenY: 1,
			width,
			height: rows.length,
		} as never);
		group.render(width);
		expect(tools.every((t) => !t.getExpanded())).toBe(true);
	},
);
