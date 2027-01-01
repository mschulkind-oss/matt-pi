import { performance } from "node:perf_hooks";
import type { TUI } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

// Bounded synthetic counterpart to recorded 1,539 tool results / 33.55 MB history.
// No captured user content, timestamps or provider identifiers are read.
test("long settled history revision scans perform no producer/classification work", () => {
	initTheme("dark");
	const toolCount = 1539,
		frames = 60,
		bodyBytes = 22000;
	const snapshot = normalizeTranscriptPresentation({
		mode: "compact",
		exceptions: Array.from({ length: 16 }, (_, index) => ({
			kind: "tool" as const,
			name: `external-${index}`,
			mode: "legacy" as const,
		})),
	});
	let producerCalls = 0;
	const tools = Array.from({ length: toolCount }, (_, index) => {
		const tool = new ToolExecutionComponent(
			"external",
			`fixture-${index}`,
			{},
			{
				transcriptPresentation: () => snapshot,
				activityProvider: () => {
					producerCalls++;
					return { disposition: "activity", origin: "extension", reason: "event", label: "fixture" };
				},
			},
			undefined,
			{ requestRender() {} } as TUI,
			"/fixture",
		);
		tool.updateResult({ content: [{ type: "text", text: "x".repeat(bodyBytes) }], isError: false });
		expect(tool.getActivityTiming().settled).toBe(true);
		expect(tool.getActivityTiming().startedAt).toBeUndefined();
		return tool;
	});
	const revisions = tools.map((tool) => tool.getActivityRenderRevision());
	const before = producerCalls,
		start = performance.now();
	for (let frame = 0; frame < frames; frame++)
		for (let index = 0; index < tools.length; index++)
			expect(tools[index].getActivityRenderRevision()).toBe(revisions[index]);
	const elapsedMs = performance.now() - start;
	expect(producerCalls).toBe(before);
	console.log(
		JSON.stringify({
			workload: "1539 settled tools, 16 presentation exceptions, 60 revision scans",
			syntheticOutputBytes: toolCount * bodyBytes,
			revisionReads: toolCount * frames,
			producerCallsDuringScans: producerCalls - before,
			elapsedMs,
		}),
	);
});
