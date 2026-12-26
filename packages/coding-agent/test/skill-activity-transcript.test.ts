import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { beforeAll, expect, test } from "vitest";
import { RoutineToolTranscriptContainer } from "../src/modes/interactive/components/routine-tool-transcript.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme("dark"));
const skillBody = "PRIVATE SKILL INSTRUCTIONS\n\nKeep the original body intact.";
const humanPrompt = "HUMAN REQUEST: apply those instructions to this file.";
function payload(userMessage?: string) {
	return {
		role: "user" as const,
		content: `<skill name="agent-backgrounding" location="/skills/agent-backgrounding/SKILL.md">\n${skillBody}\n</skill>${userMessage ? `\n\n${userMessage}` : ""}`,
	};
}
function renderTranscript(userMessage?: string) {
	const transcript = new RoutineToolTranscriptContainer();
	const history: string[] = [];
	const mode = {
		chatContainer: transcript,
		toolOutputExpanded: false,
		outputPad: 1,
		ui: { requestRender() {} },
		editor: { addToHistory: (value: string) => history.push(value) },
		getUserMessageText: (message: { content: string }) => message.content,
		getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		getMarkdownTransformers: () => [],
		getUserMessageFoldOptions: () => ({}),
	};
	const message = payload(userMessage);
	(InteractiveMode.prototype as any).addMessageToChat.call(mode, message, { populateHistory: true });
	return { transcript, history, message };
}
function tool(name: string, callId: string) {
	const component = new ToolExecutionComponent(
		name,
		callId,
		{ command: `PRIVATE ${callId}` },
		{},
		undefined,
		{ requestRender() {} } as never,
		"/workspace",
	);
	component.setArgsComplete();
	component.markExecutionStarted();
	component.updateResult({ content: [{ type: "text", text: `PRIVATE OUTPUT ${callId}` }], isError: false });
	return component;
}
const text = (transcript: RoutineToolTranscriptContainer, width = 120) =>
	stripAnsi(transcript.render(width).join("\n"));
function click(transcript: RoutineToolTranscriptContainer, y: number, height: number) {
	return transcript.handleMouse({
		type: "click",
		button: "left",
		x: 1,
		y,
		screenX: 1,
		screenY: y,
		width: 120,
		height,
		shift: false,
		alt: false,
		ctrl: false,
		clickCount: 1,
	} as TuiMouseEvent);
}

test("skill-only payload becomes one routine activity item with fully inspectable original body", () => {
	const { transcript, history, message } = renderTranscript();
	const collapsed = text(transcript);
	expect(collapsed).toContain("1 skill");
	expect(collapsed).not.toContain("[skill]");
	expect(collapsed).not.toContain("to expand");
	expect(collapsed).not.toContain(skillBody);

	transcript.setActivityPresentation("list");
	const listed = text(transcript);
	expect(listed).toContain("agent-backgrounding");
	expect(listed).not.toContain(skillBody);

	transcript.setActivityPresentation("full");
	const full = text(transcript);
	expect(full).toContain("PRIVATE SKILL INSTRUCTIONS");
	expect(full).toContain("Keep the original body intact.");
	transcript.setActivityPresentation("summary");
	const recollapsed = text(transcript);
	expect(recollapsed).not.toContain("PRIVATE SKILL INSTRUCTIONS");
	expect(recollapsed).not.toContain("Keep the original body intact.");
	expect(message.content).toBe(payload().content);
	expect(history).toEqual([payload().content]);
});

test("skill and human text stay separate: skill is activity, user request remains readable and unchanged", () => {
	const { transcript, message, history } = renderTranscript(humanPrompt);
	const collapsed = text(transcript);
	expect(collapsed).toContain("1 skill");
	expect(collapsed).toContain(humanPrompt);
	expect(collapsed).not.toContain(skillBody);
	const lines = collapsed.split("\n");
	const promptLine = lines.findIndex((line) => line.includes(humanPrompt));
	expect(promptLine).toBeGreaterThan(0);
	expect(lines[promptLine - 1]).toBe("");
	expect(message.content).toBe(payload(humanPrompt).content);
	expect(history).toEqual([payload(humanPrompt).content]);

	transcript.setActivityPresentation("full");
	const expanded = text(transcript);
	expect(expanded).toContain("PRIVATE SKILL INSTRUCTIONS");
	expect(expanded).toContain("Keep the original body intact.");
	expect(expanded).toContain(humanPrompt);
});

test("skill activity shares adjacent tool grouping, head-tail sampling, and mouse-local detail expansion", () => {
	const { transcript } = renderTranscript();
	transcript.addChild(tool("read", "read-1"));
	transcript.addChild(tool("write", "write-1"));
	transcript.addChild(tool("edit", "edit-1"));
	transcript.addChild(tool("bash", "bash-1"));
	const summary = text(transcript);
	expect(summary).toContain("4 calls");
	expect(summary).toContain("1 skill");
	expect(summary).not.toContain("PRIVATE");

	transcript.setActivityViewSettings({ restingMode: "head-tail", headRows: 2, tailRows: 1 });
	const sampled = text(transcript);
	expect(sampled).toContain("agent-backgrounding");
	expect(sampled).toContain("more");
	expect(sampled).toContain("bash");
	expect(sampled).not.toContain("PRIVATE");

	const { transcript: mouseTranscript } = renderTranscript();
	const read = tool("read", "read-local");
	mouseTranscript.addChild(read);
	mouseTranscript.addChild(tool("bash", "bash-local"));
	mouseTranscript.setActivityPresentation("list");
	const listRows = mouseTranscript.render(120);
	expect(text(mouseTranscript)).toContain("agent-backgrounding");
	expect(click(mouseTranscript, 0, listRows.length)?.handled).toBe(true);
	const local = text(mouseTranscript);
	expect(local).toContain("PRIVATE SKILL INSTRUCTIONS");
	expect(local).not.toContain("PRIVATE OUTPUT read-local");
	expect(read.getExpanded()).toBe(false);
	mouseTranscript.setActivityPresentation("full");
	expect(text(mouseTranscript)).toContain("PRIVATE OUTPUT read-local");
});

test("global activity controls reflect configured binding labels without skill-only hints", () => {
	const { transcript } = renderTranscript();
	const hints: string[] = [];
	const fakeMode: any = {
		toolOutputExpanded: false,
		customHeader: undefined,
		builtInHeader: undefined,
		loadedResourcesContainer: { children: [] },
		chatContainer: transcript,
		pendingMessagesContainer: { children: [] },
		getAppKeyDisplay: (action: string) => ({ "app.tools.inspect": "Alt+I", "app.tools.expandAll": "Ctrl+O" })[action],
		footerDataProvider: { setTransientHint: (hint: string) => hints.push(hint) },
		ui: { requestRender() {} },
	};
	fakeMode.setToolsExpanded = (expanded: boolean, view?: string, force?: boolean) =>
		(InteractiveMode.prototype as any).setToolsExpanded.call(fakeMode, expanded, view, force);
	(InteractiveMode.prototype as any).expandAllToolOutput.call(fakeMode);
	expect(fakeMode.toolOutputExpanded).toBe(true);
	expect(transcript.getActivityPresentation()).toBe("full");
	expect(text(transcript)).toContain("PRIVATE SKILL INSTRUCTIONS");
	expect(text(transcript)).toContain("Keep the original body intact.");
	expect(hints.at(-1)).toContain("Alt+I inspect");
	(InteractiveMode.prototype as any).collapseAllToolOutput.call(fakeMode);
	expect(fakeMode.toolOutputExpanded).toBe(false);
	expect(transcript.getActivityPresentation()).toBe("summary");
	expect(text(transcript)).not.toContain(skillBody);
	expect(hints.at(-1)).toContain("Alt+I inspect");
});
