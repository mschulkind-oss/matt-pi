import { Text, type TUI } from "@earendil-works/pi-tui";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createAllToolRenderers } from "../../src/core/tools/renderers/index.ts";
import { RoutineToolTranscriptContainer } from "../../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";

/** Bounded synthetic history using actual settled tools, Unicode paths and a live widget. */
export function historyFixture(count = 1000, liveIndex = -1) {
	const container = new RoutineToolTranscriptContainer();
	container.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 2 });
	const settings = SettingsManager.inMemory();
	const renderer = createAllToolRenderers().read;
	const tools = Array.from({ length: count }, (_, index) => {
		const tool = new ToolExecutionComponent(
			"read",
			`history-${index}`,
			{ path: `/workspace/文件-${index}.ts` },
			{ transcriptPresentation: () => settings.getTranscriptPresentationSnapshot() },
			renderer,
			{ requestRender() {} } as TUI,
			"/workspace",
		);
		tool.setArgsComplete();
		if (index !== liveIndex)
			tool.updateResult({ content: [{ type: "text", text: "synthetic historical output" }], isError: false });
		container.addChild(tool);
		return { tool, mutate: () => tool.setRecordedEnd(123456) };
	});
	const widget = new Text("widget tick 0", 0, 0);
	container.addChild(widget);
	return {
		container,
		tools,
		widget,
		changeSettings: () => {
			settings.setTranscriptPresentation({ mode: "legacy" });
		},
	};
}
