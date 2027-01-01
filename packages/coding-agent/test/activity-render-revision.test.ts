import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import type { TranscriptPresentationSnapshot } from "../src/core/settings-manager.ts";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark"));
test("immutable presentation identity changes invalidate lazily exactly once", () => {
	let snapshot: TranscriptPresentationSnapshot = normalizeTranscriptPresentation();
	const tool = new ToolExecutionComponent(
		"read",
		"snapshot",
		{},
		{ transcriptPresentation: () => snapshot },
		undefined,
		{ requestRender() {} } as TUI,
		"/fixture",
	);
	const initial = tool.getActivityRenderRevision();
	expect(tool.getActivityRenderRevision()).toBe(initial);
	snapshot = normalizeTranscriptPresentation({ mode: "legacy" });
	const changed = tool.getActivityRenderRevision();
	expect(changed).toBeGreaterThan(initial);
	expect(tool.getActivityRenderRevision()).toBe(changed);
	tool.routineActivity(true);
	expect(tool.getActivityRenderRevision()).toBe(changed);
});

test("activity revision tracks mutations without advancing on reads or redundant scalar writes", () => {
	const tool = new ToolExecutionComponent(
		"read",
		"id",
		{ path: "a" },
		{},
		undefined,
		{ requestRender() {} } as TUI,
		"/fixture",
	);
	const revision = () => tool.getActivityRenderRevision();
	let previous = revision();
	const changed = (change: () => void) => {
		change();
		expect(revision()).toBeGreaterThan(previous);
		previous = revision();
	};
	const unchanged = (read: () => void) => {
		read();
		expect(revision()).toBe(previous);
	};
	unchanged(() => {
		tool.getActivityTiming();
		tool.routineActivity(true);
		tool.activityRowData();
		tool.getActivityItems();
		tool.renderActivityRow(100);
	});
	changed(() => tool.setAccountedStart(1000));
	unchanged(() => tool.setAccountedStart(2000));
	changed(() => tool.setRecordedEnd(2000));
	unchanged(() => tool.setRecordedEnd(2000));
	changed(() => tool.markArgsStreaming());
	unchanged(() => tool.markArgsStreaming());
	changed(() => tool.updateArgs({ path: "b" }));
	changed(() => tool.markExecutionStarted());
	unchanged(() => tool.markExecutionStarted());
	changed(() => tool.setArgsComplete());
	unchanged(() => tool.setArgsComplete());
	changed(() => tool.updateResult({ content: [], isError: false }));
	expect(tool.getActivityTiming().settled).toBe(true);
	changed(() => tool.setExpanded(true));
	unchanged(() => tool.setExpanded(true));
	changed(() => tool.setShowImages(false));
	unchanged(() => tool.setShowImages(false));
	changed(() => tool.setOutputPad(2));
	unchanged(() => tool.setOutputPad(2));
	changed(() => tool.setImageWidthCells(12));
	unchanged(() => tool.setImageWidthCells(12));
	changed(() => tool.invalidate());
	const record = { complete: true, calls: [] } as Parameters<typeof tool.setRecordedNestedCalls>[0];
	changed(() => tool.setRecordedNestedCalls(record));
	changed(() => tool.setRecordedNestedCalls(record));
	unchanged(() => {
		tool.getActivityItems();
		tool.renderActivityRow(50);
	});
});
