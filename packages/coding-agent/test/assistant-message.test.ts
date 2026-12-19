import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AssistantBlockFolder, AssistantBlockSegment } from "../src/core/extensions/types.ts";
import {
	AssistantMessageComponent,
	thinkingContentHash,
} from "../src/modes/interactive/components/assistant-message.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import * as syntaxHighlight from "../src/utils/syntax-highlight.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function createAssistantMessage(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		timestamp: Date.now(),
	};
}

describe("AssistantMessageComponent", () => {
	afterEach(() => vi.restoreAllMocks());

	test("reuses its Markdown across streaming and its end, and renders like a new component after a theme change", () => {
		initTheme("dark");
		const highlight = vi.spyOn(syntaxHighlight, "highlight");
		const streaming: boolean[] = [];
		const code = "```ts\nconst a = 1;\n```";
		const content = (text: string): AssistantMessage["content"] => [
			{ type: "thinking", thinking: "Thinking with **bold** text" },
			{ type: "text", text },
		];
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, { isStreaming }) => {
				streaming.push(isStreaming);
				return markdown;
			},
		]);
		component.updateContent(createAssistantMessage(content(code)), true);
		component.render(80);
		const message = createAssistantMessage(content(`${code}\n\nThe end.`));
		component.updateContent(message, false);
		component.render(80);
		expect(highlight).toHaveBeenCalledTimes(1);
		expect(streaming.at(-1)).toBe(false);

		initTheme("light");
		component.invalidate();
		expect(component.render(80)).toEqual(new AssistantMessageComponent(message).render(80));
		initTheme("dark");
	});

	test.each([false, true])(
		"hides encrypted reasoning without blank rows or summary calls (collapsed=%s)",
		(hidden) => {
			initTheme("dark");
			const message = createAssistantMessage(
				[
					{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true, thinkingSignature: "opaque" },
					{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true, thinkingSignature: "opaque-2" },
					{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
				],
				{ stopReason: "toolUse" },
			);
			let summaries = 0;
			const component = new AssistantMessageComponent(message, hidden, getMarkdownTheme(), undefined, 1, [], () => {
				summaries++;
				return "not readable";
			});
			expect(component.render(80)).toEqual([]);
			expect(summaries).toBe(0);
			expect(message.content[0]).toMatchObject({ redacted: true, thinkingSignature: "opaque" });
		},
	);

	test("keeps readable reasoning and answer text beside encrypted blocks", () => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
				{ type: "thinking", thinking: "Check the configuration." },
				{ type: "text", text: "The answer." },
				{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true },
			]),
			true,
		);
		const text = stripAnsi(component.render(80).join("\n"));
		expect(text).toContain("Check the configuration.");
		expect(text).toContain("The answer.");
		expect(text).not.toContain("redacted");
	});

	test("adds OSC 133 zone markers to assistant messages without tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const lines = component.render(40);

		expect(lines).not.toHaveLength(0);
		expect(lines[0]).toContain(OSC133_ZONE_START);
		expect(lines[lines.length - 1].startsWith(OSC133_ZONE_END + OSC133_ZONE_FINAL)).toBe(true);
	});

	// #9549: container output is reused across frames, so markers must not be added to it in place.
	test("adds OSC 133 zone markers once across repeated renders", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(createAssistantMessage([{ type: "text", text: "hello" }]));
		const first = component.render(40);
		const second = component.render(40);

		expect(second).toBe(first);
		expect(second[0]!.split(OSC133_ZONE_START)).toHaveLength(2);
		expect(second[second.length - 1]!.split(OSC133_ZONE_END)).toHaveLength(2);
	});

	test("does not add OSC 133 zone markers when assistant message contains tool calls", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
			]),
		);
		const rendered = component.render(60).join("\n");

		expect(rendered.includes(OSC133_ZONE_START)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_END)).toBe(false);
		expect(rendered.includes(OSC133_ZONE_FINAL)).toBe(false);
	});

	test("renders length stops with neutral truncation wording", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "length" }),
			true,
		);
		const rendered = component.render(80).join("\n");

		expect(rendered).toContain("private reasoning");
		expect(rendered).toContain("Response was truncated before completion.");
	});

	test.each(["error", "aborted", "length"] as const)("retains %s notice even with tool blocks", (stopReason) => {
		initTheme("dark");
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "toolCall", id: "failed", name: "subagent", arguments: {} }], { stopReason }),
		);
		const rendered = stripAnsi(component.render(120).join("\n"));
		expect(rendered).toContain(
			stopReason === "length" ? "Response was truncated" : stopReason === "error" ? "Error:" : "Operation aborted",
		);
	});

	test("marks a completed turn that ends on reasoning with no visible text", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "stop" }),
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("private reasoning");
		expect(rendered).toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});

	test("does not mark a completed turn that produced visible text", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "private reasoning" },
				{ type: "text", text: "answer" },
			]),
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("answer");
		expect(rendered).not.toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});

	test("uses the length marker instead of the no-answer marker on a length stop", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }], { stopReason: "length" }),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("Response was truncated before completion.");
		expect(rendered).not.toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});

	test("does not mark a reasoning-only message while it is still streaming", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(undefined, true);
		component.updateContent(createAssistantMessage([{ type: "thinking", thinking: "private reasoning" }]), true);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).not.toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});

	test("does not mark a turn that is continuing with a tool call", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{ type: "thinking", thinking: "planning" },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
				],
				{ stopReason: "toolUse" },
			),
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).not.toContain("Model ended without a reply. Send a follow-up to ask it to continue.");
	});

	test("coalesces adjacent thinking blocks into one hidden thinking label", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "first thought" },
				{ type: "thinking", thinking: "" },
				{ type: "thinking", thinking: "second thought" },
				{ type: "text", text: "answer" },
			]),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		// One run, one label, derived from both coalesced blocks' text. The
		// collapsed row is a single line, so the second block is behind the
		// ellipsis (and a summary covers the whole run once it lands).
		expect(rendered.match(/first thought/g)).toHaveLength(1);
		expect(rendered).toContain("first thought\u2026");
		expect(rendered).toContain("answer");
	});

	test("renders nothing for hidden thinking with an empty label", () => {
		initTheme("dark");

		const thinkingOnly = new AssistantMessageComponent(
			createAssistantMessage(
				[
					{ type: "thinking", thinking: "reasoning" },
					{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "file.txt" } },
				],
				{ stopReason: "toolUse" },
			),
			true,
			undefined,
			"",
		);
		expect(thinkingOnly.render(80)).toEqual([]);

		const withText = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "reasoning" },
				{ type: "text", text: "answer" },
			]),
			true,
			undefined,
			"",
		);
		expect(withText.render(80).map((line) => stripAnsi(line).trim())).toEqual(["", "answer"]);
	});

	test("derives each collapsed thinking label from that run's own text", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: "alpha reasoning" },
				{ type: "text", text: "answer" },
				{ type: "thinking", thinking: "beta reasoning" },
			]),
			true,
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		// Two blocks with different text must not render the same label.
		expect(rendered).toContain("alpha reasoning");
		expect(rendered).toContain("beta reasoning");
		expect(rendered).not.toContain("Thinking...");
	});

	test("renders Markdown formatting in a collapsed thinking preview", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "thinking", thinking: "Check **important** details and `config.ts`." },
			{ type: "text", text: "answer" },
		]);
		// Terminal capability detection can disable Chalk's style output in tests.
		// Supply a deterministic bold style to verify Markdown applies it in both views.
		const markdownTheme = { ...getMarkdownTheme(), bold: (text: string) => `\x1b[1m${text}\x1b[22m` };
		const collapsed = new AssistantMessageComponent(message, true, markdownTheme);
		const expanded = new AssistantMessageComponent(message, false, markdownTheme);
		const rendered = stripAnsi(collapsed.render(120).join("\n"));
		const expandedText = stripAnsi(expanded.render(120).join("\n"));
		expect(rendered).toContain("\u2726 Check important details and config.ts.");
		expect(rendered).not.toContain("**");
		expect(rendered).not.toContain("`");
		// The row marker leads only the collapsed row; expanded is the raw block.
		expect(expandedText).toContain("Check important details and config.ts.");
		expect(expandedText).not.toContain("\u2726");
		expect(collapsed.render(120).join("\n")).toContain("\x1b[1m");
	});

	test("preserves explicit labels and generated summaries as literal text", () => {
		initTheme("dark");
		const message = createAssistantMessage([{ type: "thinking", thinking: "**quoted** reasoning" }]);
		const explicit = new AssistantMessageComponent(message, true, undefined, "**custom label**");
		const generated = new AssistantMessageComponent(
			message,
			true,
			undefined,
			undefined,
			1,
			[],
			() => "literal *summary*",
		);
		expect(stripAnsi(explicit.render(80).join("\n"))).toContain("**custom label**");
		expect(stripAnsi(generated.render(80).join("\n"))).toContain("✦ literal *summary*");
	});

	test("a supplied summary wins and is keyed by the block's content hash", () => {
		initTheme("dark");
		const calls: Array<{ hash: string; text: string }> = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "thinking", thinking: "first run text" }]),
			true,
			undefined,
			undefined,
			1,
			[],
			(hash, text) => {
				calls.push({ hash, text });
				return hash === thinkingContentHash("first run text") ? "Generated conclusion" : undefined;
			},
		);
		const rendered = stripAnsi(component.render(80).join("\n"));

		expect(rendered).toContain("Generated conclusion");
		expect(rendered).not.toContain("first run text");
		expect(calls).toEqual([{ hash: thinkingContentHash("first run text"), text: "first run text" }]);
	});

	test("leads a generated summary and a quoted preview with the row marker", () => {
		initTheme("dark");
		const message = createAssistantMessage([{ type: "thinking", thinking: "quoted reasoning" }]);
		const generated = new AssistantMessageComponent(message, true, undefined, undefined, 1, [], () => "summary text");
		const quoted = new AssistantMessageComponent(message, true);

		expect(stripAnsi(generated.render(80).join("\n"))).toContain("\u2726 summary text");
		expect(stripAnsi(quoted.render(80).join("\n"))).toContain("\u2726 quoted reasoning");
	});

	test("collapses individual thinking runs when clicked", () => {
		initTheme("dark");
		const longReasoning = [
			"reason one",
			"reason two",
			"reason three",
			"reason four",
			"reason five",
			"reason six",
			"reason seven",
			"reason eight",
		].join("\n");
		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "thinking", thinking: longReasoning },
				{ type: "text", text: "answer" },
				{ type: "thinking", thinking: "second reasoning" },
			]),
		);
		const width = 80;
		const lines = component.render(width);
		const firstThinkingRow = lines.findIndex((line) => stripAnsi(line).includes("reason one"));
		expect(firstThinkingRow).toBeGreaterThanOrEqual(0);
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 1,
			y: firstThinkingRow,
			screenX: 1,
			screenY: firstThinkingRow,
			width,
			height: lines.length,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		expect(component.handleMouse(event)?.handled).toBe(true);

		const collapsed = stripAnsi(component.render(width).join("\n"));
		// The first run collapses to a one-line preview of its own text, not the
		// full block and not a shared label.
		expect(collapsed).toContain("reason one\u2026");
		expect(collapsed).not.toContain("reason five");
		expect(collapsed).toContain("second reasoning");
	});

	test("uses configured output padding for text and thinking", () => {
		initTheme("dark");

		const component = new AssistantMessageComponent(
			createAssistantMessage([
				{ type: "text", text: "hello" },
				{ type: "thinking", thinking: "reasoning" },
			]),
			false,
			undefined,
			"Thinking...",
			1,
		);
		const lines = component.render(80).map((line) => stripAnsi(line));

		expect(lines.some((line) => line.includes(" hello"))).toBe(true);
		expect(lines.some((line) => line.includes(" reasoning"))).toBe(true);

		component.setOutputPad(0);
		const updatedLines = component.render(80).map((line) => stripAnsi(line));
		expect(updatedLines.some((line) => line.startsWith("hello"))).toBe(true);
		expect(updatedLines.some((line) => line.startsWith("reasoning"))).toBe(true);
	});

	test("chains Markdown transformers in registration order", () => {
		initTheme("dark");
		const calls: string[] = [];
		const message = createAssistantMessage([{ type: "text", text: "The result is $x^2$." }]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				calls.push("formula");
				expect(context).toEqual({ messageType: "assistant", isStreaming: false, availableWidth: 78 });
				return markdown.replace("$x^2$", "x²");
			},
			(markdown) => {
				calls.push("suffix");
				return `${markdown} Done.`;
			},
		]);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("The result is x². Done.");
		expect(calls).toEqual(["formula", "suffix"]);
	});

	test("identifies partial assistant Markdown as streaming", () => {
		initTheme("dark");
		const streamingStates: boolean[] = [];
		const message = createAssistantMessage([{ type: "text", text: "partial" }]);
		const component = new AssistantMessageComponent(undefined, false, undefined, "Thinking...", 1, [
			(markdown, context) => {
				streamingStates.push(context.isStreaming);
				return context.isStreaming ? markdown : `${markdown} transformed`;
			},
		]);

		component.updateContent(message, true);
		expect(stripAnsi(component.render(80).join("\n"))).not.toContain("transformed");

		component.updateContent(message, false);
		expect(stripAnsi(component.render(80).join("\n"))).toContain("partial transformed");
		expect(streamingStates).toEqual([true, false]);
	});

	test("reapplies Markdown transformers when available width changes", () => {
		initTheme("dark");
		const availableWidths: number[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "answer" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown, context) => {
					availableWidths.push(context.availableWidth);
					return `${markdown} (${context.availableWidth})`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("answer (78)");
		component.render(80);
		expect(stripAnsi(component.render(60).join("\n"))).toContain("answer (58)");
		expect(availableWidths).toEqual([78, 58]);
	});

	test("continues the Markdown transformer chain when a transformer throws", () => {
		initTheme("dark");
		const calls: string[] = [];
		const component = new AssistantMessageComponent(
			createAssistantMessage([{ type: "text", text: "still visible" }]),
			false,
			undefined,
			"Thinking...",
			1,
			[
				(markdown) => {
					calls.push("first");
					return markdown.replace("still", "remains");
				},
				() => {
					calls.push("throw");
					throw new Error("broken transformer");
				},
				(markdown) => {
					calls.push("last");
					return `${markdown} after error`;
				},
			],
		);

		expect(stripAnsi(component.render(80).join("\n"))).toContain("remains visible after error");
		expect(calls).toEqual(["first", "throw", "last"]);
	});

	test("transforms text and thinking Markdown without mutating the original message", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
		const component = new AssistantMessageComponent(message, false, undefined, "Thinking...", 1, [
			(markdown, { messageType }) => {
				return `${messageType}:${markdown}`;
			},
		]);

		const rendered = stripAnsi(component.render(80).join("\n"));
		expect(rendered).toContain("assistant:answer");
		expect(rendered).toContain("assistant-thinking:reasoning");
		expect(message.content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning" },
		]);
	});

	test("uses configured output padding for user messages", () => {
		initTheme("dark");

		const paddedComponent = new UserMessageComponent("hello", undefined, 1);
		const paddedLines = paddedComponent.render(40).map((line) => stripAnsi(line));
		expect(paddedLines.some((line) => line.startsWith(" hello"))).toBe(true);

		const unpaddedComponent = new UserMessageComponent("hello", undefined, 0);
		const unpaddedLines = unpaddedComponent.render(40).map((line) => stripAnsi(line));
		expect(unpaddedLines.some((line) => line.startsWith("hello"))).toBe(true);
	});
});

describe("assistant block folding", () => {
	const SCRIPT_LINES = Array.from({ length: 30 }, (_, i) => `const step${i + 1} = await run(${i + 1});`);
	const width = 80;

	const testBlockFolder: AssistantBlockFolder = {
		id: "test:folded-block",
		split(text: string): AssistantBlockSegment[] {
			const marker = "```js folded\n";
			const start = text.indexOf(marker);
			if (start === -1) return [{ kind: "markdown", text }];
			const before = text.slice(0, start).trim();
			const bodyStart = start + marker.length;
			const closeIdx = text.indexOf("\n```", bodyStart);
			const closed = closeIdx !== -1;
			const body = closed ? text.slice(bodyStart, closeIdx) : text.slice(bodyStart);
			const after = closed ? text.slice(closeIdx + 4).trim() : "";
			const segments: AssistantBlockSegment[] = [];
			if (before) segments.push({ kind: "markdown", text: before });
			segments.push({
				kind: "folded",
				label: "folded block",
				body,
				lineCount: body ? body.split("\n").length : 0,
				closed,
				language: "js",
				rawText: text.slice(start, closed ? closeIdx + 4 : undefined),
			});
			if (after) segments.push({ kind: "markdown", text: after });
			return segments;
		},
	};

	function createComponent(message?: AssistantMessage): AssistantMessageComponent {
		return new AssistantMessageComponent(
			message,
			false,
			getMarkdownTheme(),
			undefined,
			1,
			[],
			undefined,
			undefined,
			undefined,
			[testBlockFolder],
		);
	}

	function clickAt(component: AssistantMessageComponent, row: number, height: number): boolean | undefined {
		const event: TuiMouseEvent = {
			type: "click",
			button: "left",
			x: 1,
			y: row,
			screenX: 1,
			screenY: row,
			width,
			height,
			shift: false,
			alt: false,
			ctrl: false,
			clickCount: 1,
		};
		return component.handleMouse(event)?.handled;
	}

	function foldRow(component: AssistantMessageComponent): number {
		return component.render(width).findIndex((line) => stripAnsi(line).includes("folded block"));
	}

	function renderText(component: AssistantMessageComponent): string {
		return stripAnsi(component.render(width).join("\n"));
	}

	function foldedMessage(fence: string[], closed = true, after = ""): AssistantMessage {
		const parts = ["Here is the plan.", "", "```js folded", ...fence];
		if (closed) parts.push("```");
		if (after) parts.push("", after);
		return createAssistantMessage(
			[
				{ type: "text", text: parts.join("\n") },
				{ type: "toolCall", id: "call-1", name: "subagent", arguments: { workflow: true } },
			],
			{ stopReason: "toolUse" },
		);
	}

	test("folds a matched block to one labeled row and keeps narration visible", () => {
		initTheme("dark");
		const component = createComponent(foldedMessage(SCRIPT_LINES));
		const text = renderText(component);
		expect(text).toContain("Here is the plan.");
		expect(text).toContain("folded block · 30 lines");
		expect(text).not.toContain("step15 = await run(15)");
	});

	test("clicking the fold row expands and clicking again collapses", () => {
		initTheme("dark");
		const component = createComponent(foldedMessage(SCRIPT_LINES));
		const row = foldRow(component);
		expect(row).toBeGreaterThanOrEqual(0);
		expect(clickAt(component, row, component.render(width).length)).toBe(true);
		expect(renderText(component)).toContain("step15 = await run(15)");

		const expandedRow = foldRow(component);
		expect(clickAt(component, expandedRow, component.render(width).length)).toBe(true);
		expect(renderText(component)).not.toContain("step15 = await run(15)");
	});

	test("setExpanded shows the full block and collapsing clears a click override", () => {
		initTheme("dark");
		const component = createComponent(foldedMessage(SCRIPT_LINES));
		component.setExpanded(true);
		expect(renderText(component)).toContain("step15 = await run(15)");

		component.setExpanded(false);
		expect(renderText(component)).not.toContain("step15 = await run(15)");
		expect(renderText(component)).toContain("folded block · 30 lines");

		const row = foldRow(component);
		clickAt(component, row, component.render(width).length);
		expect(renderText(component)).toContain("step15 = await run(15)");
		component.setExpanded(false);
		expect(renderText(component)).not.toContain("step15 = await run(15)");
	});

	test("a streaming unclosed matched block shows a draft row", () => {
		initTheme("dark");
		const message = foldedMessage(SCRIPT_LINES.slice(0, 3), false);
		const component = createComponent();
		component.updateContent(message, true);
		const text = renderText(component);
		expect(text).toContain("folded block · draft · 3 lines");
		expect(text).not.toContain("step1 = await run(1)");
	});

	test("a finished message with an unclosed block renders the source as ordinary text", () => {
		initTheme("dark");
		const component = createComponent();
		component.updateContent(foldedMessage(SCRIPT_LINES.slice(0, 3), false), false);
		const text = renderText(component);
		expect(text).toContain("step1 = await run(1)");
		expect(text).not.toContain("draft");
		expect(text).not.toContain("folded block");
	});

	test("a draft expanded while streaming stays expanded after the block closes", () => {
		initTheme("dark");
		const component = createComponent();
		component.updateContent(foldedMessage(SCRIPT_LINES.slice(0, 3), false), true);
		clickAt(component, foldRow(component), component.render(width).length);
		expect(renderText(component)).toContain("step2 = await run(2)");

		component.updateContent(foldedMessage(SCRIPT_LINES.slice(0, 3), true), false);
		const text = renderText(component);
		expect(text).toContain("step2 = await run(2)");
		expect(text).not.toContain("draft");
	});

	test("a plain js fence renders in full and is not folded", () => {
		initTheme("dark");
		const message = createAssistantMessage([
			{ type: "text", text: "Example:\n\n```js\nconst step15 = await run(15);\n```" },
		]);
		const text = renderText(createComponent(message));
		expect(text).toContain("step15 = await run(15)");
		expect(text).not.toContain("folded block");
	});

	test("an empty closed matched block is not folded", () => {
		initTheme("dark");
		const message = createAssistantMessage([{ type: "text", text: "Nothing:\n\n```js folded\n```" }]);
		const text = renderText(createComponent(message));
		expect(text).not.toContain("folded block");
	});

	test("message text is unchanged by folding", () => {
		initTheme("dark");
		const message = foldedMessage(SCRIPT_LINES);
		const before = message.content.map((block) => (block.type === "text" ? block.text : undefined));
		createComponent(message).render(width);
		expect(message.content.map((block) => (block.type === "text" ? block.text : undefined))).toEqual(before);
	});
});
