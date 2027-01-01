import type { TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { normalizeTranscriptPresentation } from "../src/core/transcript-presentation.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const ui = { requestRender() {} } as TUI;
const presentation = () =>
	normalizeTranscriptPresentation({
		exceptions: [
			{ kind: "tool", name: "subagent", mode: "legacy" },
			{ kind: "tool", name: "unknown", mode: "legacy" },
		],
	});

test.each(["subagent", "subagent_supervisor", "unknown"])(
	"%s failures default to activity despite legacy exceptions and unavailable renderers",
	(name) => {
		const tool = new ToolExecutionComponent(
			name,
			"id",
			{ secret: "PRIVATE" },
			{ transcriptPresentation: presentation },
			{
				renderCall() {
					throw new Error("redacting renderer");
				},
				renderResult() {
					throw new Error("redacting renderer");
				},
			},
			ui,
			"/fixture",
		);
		tool.updateResult({ content: [{ type: "text", text: "canonical failure" }], isError: true });
		expect(tool.routineActivity(true)).toBeDefined();
		expect(stripAnsi(tool.render(100).join("\n"))).not.toContain("renderer unavailable");
		expect(stripAnsi(tool.renderActivityRow(100).join("\n"))).not.toContain("PRIVATE");
		tool.setExpanded(true);
		expect(stripAnsi(tool.render(100).join("\n"))).toContain("renderer unavailable");
		expect(stripAnsi(tool.render(100).join("\n"))).not.toContain("PRIVATE");
	},
);

test.each(["dialogue", "infrastructure", "actionable"] as const)(
	"validated %s communication remains readable regardless of tool name",
	(reason) => {
		const tool = new ToolExecutionComponent(
			"unknown",
			"id",
			{},
			{ activityProvider: () => ({ disposition: "communication", origin: "supervisor", reason }) },
			{ renderCall: () => ({ render: () => ["Actual communication"], invalidate() {} }) },
			ui,
			"/fixture",
		);
		expect(tool.routineActivity(true)).toBeUndefined();
		expect(stripAnsi(tool.render(100).join("\n"))).toContain("Actual communication");
	},
);

test("missing and failed producers fall back to activity; only validated communication separates", () => {
	for (const provider of [
		() => undefined,
		() => {
			throw new Error("unavailable");
		},
	]) {
		const tool = new ToolExecutionComponent(
			"unknown",
			"id",
			{},
			{ activityProvider: provider },
			undefined,
			ui,
			"/fixture",
		);
		expect(tool.routineActivity(true)).toBeDefined();
	}
	const tool = new ToolExecutionComponent(
		"unknown",
		"id",
		{},
		{ activityProvider: () => ({ disposition: "communication", origin: "supervisor", reason: "dialogue" }) },
		undefined,
		ui,
		"/fixture",
	);
	expect(tool.routineActivity(true)).toBeUndefined();
});
