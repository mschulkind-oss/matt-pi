import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Spacer, Text, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { createAllToolRenderers } from "../src/core/tools/renderers/index.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ResponseWaitingComponent } from "../src/modes/interactive/components/response-waiting.ts";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const renderers = createAllToolRenderers();
const startedAt = new Date(2026, 9, 8, 20, 22, 47).getTime();
function tool(id: string) {
	const row = new ToolExecutionComponent(
		"read",
		id,
		{ path: `${id}.ts` },
		{},
		renderers.read,
		{ requestRender() {} } as unknown as TUI,
		"/workspace",
	);
	row.setArgsComplete();
	row.markExecutionStarted();
	return row;
}
const lines = (container: RoutineToolTranscriptContainer, width: number) =>
	container.render(width).map((line) => stripAnsi(line).trim());

test.each(["summary", "head-tail", "list", "full"] as const)(
	"assistant narration keeps one blank boundary before activity and request waiting under %s",
	(view) => {
		for (const width of [48, 120]) {
			const container = new RoutineToolTranscriptContainer();
			container.setActivityPresentation(view);
			container.addChild(tool("before"));
			container.addChild(
				new AssistantMessageComponent(fauxAssistantMessage([{ type: "text", text: "Next step." }])),
			);
			// Existing caller spacers must not double the narration boundary.
			container.addChild(new Spacer(1));
			container.addChild(tool("after"));
			const beforeWaitingHeight = lines(container, width).length;
			container.addChild(new ResponseWaitingComponent(startedAt));
			let rendered = lines(container, width);
			const narration = rendered.indexOf("Next step.");
			expect(rendered[narration - 1]).toBe("");
			expect(rendered[narration + 1]).toBe("");
			expect(rendered[narration + 2]).not.toBe("");
			const waiting = rendered.findIndex((line) => line.includes("respo"));
			expect(waiting).toBe(beforeWaitingHeight);
			if (view !== "full") expect(rendered[waiting - 1]).not.toBe("");

			container.removeChild(container.children.at(-1)!);
			const response = new AssistantMessageComponent();
			response.setActivityStart(startedAt);
			response.updateContent(fauxAssistantMessage([]), true);
			container.addChild(response);
			rendered = lines(container, width);
			expect(rendered.findIndex((line) => line.includes("response"))).toBe(-1);
			const waitingHeight = rendered.length;
			response.updateContent(fauxAssistantMessage([{ type: "thinking", thinking: "" }]), true);
			rendered = lines(container, width);
			expect(rendered.findIndex((line) => line.includes("response"))).toBe(-1);
			expect(rendered.join("\n")).not.toContain("streaming response");
			expect(rendered).toHaveLength(waitingHeight);
			response.updateContent(
				fauxAssistantMessage([{ type: "toolCall", id: "next", name: "read", arguments: {} }]),
				true,
			);
			rendered = lines(container, width);
			expect(rendered).toHaveLength(waitingHeight);
			container.addChild(tool("next"));
			rendered = lines(container, width);
			expect(rendered.join("\n")).not.toMatch(/waiting for response|streaming response/);
			// Summary may genuinely merge the arriving call with the preceding activity group.
			expect(rendered.length).toBeGreaterThanOrEqual(waitingHeight - (view === "summary" ? 1 : 0));
		}
	},
);

test("waiting after narration introduces exactly one spacer and no fake activity count", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(new AssistantMessageComponent(fauxAssistantMessage([{ type: "text", text: "Next step." }])));
	container.addChild(new ResponseWaitingComponent(startedAt));
	const rendered = lines(container, 120);
	const narration = rendered.indexOf("Next step.");
	expect(rendered[narration + 1]).toBe("");
	expect(rendered[narration + 2]).toContain("waiting for response");
	expect(rendered.join("\n")).not.toMatch(/\d+ calls?|\d+ events?/);
});

test("user and external communication keep their existing blank boundaries", () => {
	const container = new RoutineToolTranscriptContainer();
	container.addChild(tool("before"));
	container.addChild(new Text("Human message", 0, 0));
	container.addChild(new ResponseWaitingComponent(startedAt));
	const rendered = lines(container, 120);
	const message = rendered.indexOf("Human message");
	expect(rendered[message - 1]).toBe("");
	expect(rendered[message + 1]).toBe("");
	expect(rendered[message + 2]).toContain("waiting for response");
});
