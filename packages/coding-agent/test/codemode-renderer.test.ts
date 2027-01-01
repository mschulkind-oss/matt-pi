import { stripVTControlCharacters } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolRenderContext } from "../src/core/extensions/types.ts";
import { codemodeRenderers } from "../src/extensions/codemode/renderer.ts";
import type { CodemodeToolDetails } from "../src/extensions/codemode/tool.ts";
import { keyHint, keyText } from "../src/modes/interactive/components/keybinding-hints.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

function render(
	result: AgentToolResult<CodemodeToolDetails | undefined>,
	isError = false,
	expanded = true,
	width = 200,
): string {
	const context = {
		args: { code: "" },
		toolCallId: "call",
		invalidate: () => {},
		lastComponent: undefined,
		state: {},
		cwd: "/",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded,
		showImages: false,
		isError,
		durationMs: undefined,
		outputPad: 1,
		keyText,
		keyHint,
	} satisfies ToolRenderContext;
	const component = codemodeRenderers.renderResult?.(
		result,
		{ expanded, isPartial: false },
		theme,
		context,
	) as Component;
	return stripVTControlCharacters(component.render(width).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

describe("codemode renderer", () => {
	beforeAll(() => initTheme("dark"));
	afterEach(() => vi.useRealTimers());

	it("uses the inline shell without showing the script while collapsed", () => {
		expect(codemodeRenderers.renderShell).toBe("inline");
		const component = codemodeRenderers.renderCall?.(
			{ code: "text('secret script');\ntext('second line');" },
			theme,
			{ expanded: false } as ToolRenderContext,
		) as Component;
		const text = stripVTControlCharacters(component.render(200).join("\n")).trim();
		expect(text).toBe("codemode · 2 lines");
	});

	it("collapses nested calls and output into one status line without a blank spacer", () => {
		const result = {
			content: [
				{ type: "text" as const, text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text" as const, text: "large output\nsecond output line" },
			],
			details: {
				calls: [
					{ id: "1", name: "read", args: "secret arguments", status: "ok" as const, cost: 0.01 },
					{ id: "2", name: "read", args: "other arguments", status: "ok" as const, cost: 0.02 },
				],
			},
		};
		const text = render(result, false, false);
		expect(text.split("\n")).toHaveLength(1);
		expect(text).toContain("2 calls");
		expect(text).toContain("2 output lines");
		expect(text).toContain("$0.03");
		expect(text).not.toContain("secret arguments");
		expect(text).not.toContain("large output");
		const context = { showImages: false, isError: false, state: {} } as ToolRenderContext;
		const lines = codemodeRenderers
			.renderResult?.(result, { expanded: false, isPartial: false }, theme, context)
			?.render(200);
		expect(lines).toHaveLength(1);
		expect(render(result)).toContain("large output");
	});

	it("reports the took time on the collapsed line and the expanded body", () => {
		const result = {
			content: [
				{ type: "text" as const, text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text" as const, text: "done" },
			],
			details: { calls: [] },
		};
		const context = (expanded: boolean) =>
			({
				args: { code: "" },
				toolCallId: "call",
				invalidate: () => {},
				lastComponent: undefined,
				state: {},
				cwd: "/",
				executionStarted: true,
				argsComplete: true,
				isPartial: false,
				expanded,
				showImages: false,
				isError: false,
				durationMs: 1234,
				outputPad: 1,
				keyText,
				keyHint,
			}) satisfies ToolRenderContext;
		const collapsed = stripVTControlCharacters(
			codemodeRenderers
				.renderResult?.(result, { expanded: false, isPartial: false }, theme, context(false))
				?.render(200)
				.join("\n") ?? "",
		);
		expect(collapsed.trim()).toBe("✓ done · 1 output line · Took 1.2s");
		const expanded = stripVTControlCharacters(
			codemodeRenderers
				.renderResult?.(result, { expanded: true, isPartial: false }, theme, context(true))
				?.render(200)
				.join("\n") ?? "",
		);
		expect(expanded).toContain("Took 1.2s");
	});

	it("keeps errors, cancelled calls, and full-output paths visible when collapsed", () => {
		const text = render(
			{
				content: [
					{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: "Script error: broken recipe" },
				],
				details: {
					fullOutputPath: "/logs/full.txt",
					calls: [
						{ id: "1", name: "bash", args: "", status: "error", error: "bad command" },
						{ id: "2", name: "read", args: "", status: "cancelled" },
					],
				},
			},
			true,
			false,
		);
		expect(text).toContain("1 failed");
		expect(text).toContain("1 cancelled");
		expect(text).toContain("broken recipe");
		expect(text).toContain("/logs/full.txt");
	});

	it("preserves the full script on expansion and the running-call count while streaming", () => {
		const component = codemodeRenderers.renderCall?.({ code: "text('first');\ntext('second');" }, theme, {
			expanded: true,
			state: {},
		} as ToolRenderContext) as Component;
		const script = stripVTControlCharacters(component.render(200).join("\n"));
		expect(script).toContain("text('first')");
		expect(script).toContain("text('second')");
		const partial = codemodeRenderers.renderResult?.(
			{
				content: [{ type: "text", text: "not final" }],
				details: { calls: [{ id: "1", name: "bash", args: "", status: "running" }] },
			},
			{ expanded: false, isPartial: true },
			theme,
			{ showImages: false, isError: false, state: {} } as ToolRenderContext,
		);
		const status = stripVTControlCharacters(partial?.render(200).join("\n") ?? "");
		expect(status).toContain("1 running");
		expect(status).not.toContain("not final");
	});

	it("hides the script header and shows the output", () => {
		const text = render({
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "hello" },
			],
			details: { calls: [{ id: "call/1", name: "read", args: '{"path":"a"}', status: "ok", durationMs: 5 }] },
		});
		expect(text).toBe('✓ read {"path":"a"} 5ms\n\nhello');
	});

	it("shows the cost of model calls and their total", () => {
		const call = { name: "models.classify", args: "scorer/judge", status: "ok" as const, durationMs: 5 };
		const text = render({
			content: [{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }],
			details: {
				calls: [
					{ ...call, id: "call/models.classify/1", cost: 0.000012936 },
					{ ...call, id: "call/models.classify/2", cost: 0.02 },
					{ ...call, id: "call/models.classify/3" },
				],
			},
		});
		expect(text).toBe(
			[
				"✓ models.classify scorer/judge 5ms $0.000013",
				"✓ models.classify scorer/judge 5ms $0.02",
				"✓ models.classify scorer/judge 5ms",
				"Model calls: $0.02",
			].join("\n"),
		);
	});

	it("shows results without a header, such as rejected options", () => {
		const text = render(
			{
				content: [{ type: "text", text: "The @options line must be followed by JavaScript source" }],
				details: undefined,
			},
			true,
		);
		expect(text).toBe("The @options line must be followed by JavaScript source");
	});

	it("keeps long logical output out of the collapsed status at narrow widths", () => {
		const text = render(
			{
				content: [
					{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
					{ type: "text", text: "x".repeat(1000) },
				],
				details: { calls: [], fullOutputPath: "/tmp/out.txt" },
			},
			false,
			false,
			50,
		);
		const lines = text.split("\n");
		expect(lines.length).toBeLessThanOrEqual(2);
		expect(text).toContain("1 output line");
		expect(text).toContain("/tmp/out.txt");
		expect(text).not.toContain("x".repeat(50));
	});

	// #10708: the row reports its time while the script runs and stops at its total. This fork draws a
	// collapsed codemode row as one activity row, so its clock is the row's elapsed column.
	it("shows the elapsed time while the script runs and the total once it finished", () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const tui = { requestRender: () => {} } as unknown as TUI;
		const component = new ToolExecutionComponent("codemode", "call", { code: "" }, {}, codemodeRenderers, tui, "/");
		const row = () => stripVTControlCharacters(component.renderActivityRow(120).join("\n"));
		component.markExecutionStarted();
		component.updateResult({ content: [], details: { calls: [] }, isError: false }, true);
		vi.advanceTimersByTime(3_000);
		expect(row()).toContain("3.0s");
		expect(component.activityRowData().metadata).toBe("running");

		// A recorded duration is the total, and it replaces the live clock.
		component.updateResult({ content: [], details: { calls: [] }, isError: false, durationMs: 5_100 }, false);
		component.setAccountedStart(1_000);
		component.setRecordedEnd(6_100);
		expect(row()).toContain("5.1s");
		expect(row()).not.toContain("3.0s");
		expect(component.activityRowData().metadata).toBe("done");
	});
});
