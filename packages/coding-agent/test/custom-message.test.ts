import { Text } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import type { MarkdownTransformContext, MessageRenderer, MessageRenderOptions } from "../src/core/extensions/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { CustomMessageComponent } from "../src/modes/interactive/components/custom-message.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("CustomMessageComponent", () => {
	test("provides output padding to custom renderers and updates it", () => {
		initTheme("dark");
		const optionsSeen: MessageRenderOptions[] = [];
		const renderer: MessageRenderer = (_message, options) => {
			optionsSeen.push(options);
			return new Text("custom", options.outputPad, 0);
		};
		const message: CustomMessage = {
			role: "custom",
			customType: "test",
			content: "custom",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(message, renderer, undefined, 1);

		expect(optionsSeen).toEqual([]);
		component.setExpanded(true);
		expect(optionsSeen).toMatchObject([{ expanded: true, outputPad: 1 }]);
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith(" custom")),
		).toBe(true);

		component.setOutputPad(0);

		expect(optionsSeen.at(-1)).toMatchObject({ expanded: true, outputPad: 0 });
		expect(
			component
				.render(40)
				.map(stripAnsi)
				.some((line) => line.startsWith("custom")),
		).toBe(true);
	});

	test("runs Markdown transformers on default-rendered content", () => {
		initTheme("dark");
		const contexts: MarkdownTransformContext[] = [];
		const message: CustomMessage = {
			role: "custom",
			customType: "test",
			content: "original",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(
			message,
			undefined,
			undefined,
			1,
			{},
			undefined,
			[
				(markdown, context) => {
					contexts.push(context);
					return markdown.replace("original", "transformed");
				},
			],
			"entry-1",
			"2025-01-15T10:30:00.000Z",
		);

		component.setExpanded(true);
		const rendered = component.render(40).map(stripAnsi).join("\n");
		expect(rendered).toContain("transformed");
		expect(rendered).not.toContain("original");
		expect(contexts[0]).toMatchObject({
			messageType: "custom",
			isStreaming: false,
			messageId: "entry-1",
			timestamp: "2025-01-15T10:30:00.000Z",
		});
	});

	test("returns [this] from getActivityItems() for opt-out folded custom messages without an activity provider", () => {
		initTheme("dark");
		const unannotated: CustomMessage = {
			role: "custom",
			customType: "background-task-completion",
			content: "Task exited with status 1 (SIGTERM)",
			display: true,
			timestamp: Date.now(),
		};
		const component = new CustomMessageComponent(
			unannotated,
			undefined,
			undefined,
			1,
			{},
			() => ({ label: "bg-task", summary: "exited 1", status: "error" }),
		);

		expect(component.routineActivity(true)).toEqual({ kind: "observation", count: 1, status: "error" });
		expect(component.getActivityItems()).toEqual([component]);

		// Verify RoutineToolTranscriptContainer renders the observation row in head-tail mode instead of dropping it to 0 rows.
		const container = new RoutineToolTranscriptContainer();
		container.setActivityPresentation("head-tail");
		container.addChild(component);
		const rendered = container.render(100).map(stripAnsi).join("\n");
		expect(rendered).toContain("observati…");
		expect(rendered).toContain("bg-task · exited 1");

		// Explicit communication opt-out still returns [] from getActivityItems().
		const comm = new CustomMessageComponent({
			role: "custom",
			customType: "custom-report",
			content: "Hello",
			details: { transcriptPresentation: "communication" },
			display: true,
			timestamp: Date.now(),
		});
		expect(comm.routineActivity(true)).toBeUndefined();
		expect(comm.getActivityItems()).toEqual([]);

		// Hidden messages (display: false) still return [].
		const hidden = new CustomMessageComponent({
			role: "custom",
			customType: "background-task-line",
			content: "hidden",
			display: false,
			timestamp: Date.now(),
		});
		expect(hidden.routineActivity(true)).toBeUndefined();
		expect(hidden.getActivityItems()).toEqual([]);
	});
});
