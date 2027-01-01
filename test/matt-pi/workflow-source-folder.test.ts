import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	splitWorkflowSource,
	WORKFLOW_SOURCE_FOLDER_ID,
	type AssistantBlockSegment,
} from "../../src/matt-pi/transcript/workflow-source-folder.ts";
import { registerSubagentExtension } from "../../src/extension/index.ts";

initTheme("dark");

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("R2: ```js workflow assistant block folding", () => {
	it("returns one markdown segment when there is no tagged fence", () => {
		const text = "hello\n\n```ts\nconst x = 1;\n```\n";
		assert.deepEqual(splitWorkflowSource(text), [{ kind: "markdown", text }]);
	});

	it("folds a closed tagged fence between narration", () => {
		const text = [
			"Here is the plan.",
			"",
			"```js workflow",
			"const a = 1;",
			"await run(a);",
			"```",
			"",
			"Done.",
		].join("\n");
		assert.deepEqual(splitWorkflowSource(text), [
			{ kind: "markdown", text: "Here is the plan.\n" },
			{
				kind: "folded",
				label: "workflow code",
				body: "const a = 1;\nawait run(a);",
				lineCount: 2,
				closed: true,
				language: "js",
				rawText: "```js workflow\nconst a = 1;\nawait run(a);\n```",
			},
			{ kind: "markdown", text: "\nDone." },
		]);
	});

	it("accepts javascript tag and trailing spaces or tabs, and rejects near misses", () => {
		const accepted = (open: string) =>
			splitWorkflowSource([open, "x();", "```"].join("\n")).some((segment) => segment.kind === "folded");
		assert.equal(accepted("```javascript workflow"), true);
		assert.equal(accepted("```js workflow  "), true);
		assert.equal(accepted("```js workflow\t"), true);
		assert.equal(accepted("```js workflows"), false);
		assert.equal(accepted("```js  workflow"), false);
		assert.equal(accepted("````js workflow"), false);
	});

	it("does not fold a plain js fence or a tagged fence nested inside a longer outer fence", () => {
		const plain = "```js\nconst a = 1;\n```";
		assert.deepEqual(splitWorkflowSource(plain), [{ kind: "markdown", text: plain }]);

		const nested = ["````md", "```js workflow", "const a = 1;", "```", "````"].join("\n");
		assert.deepEqual(splitWorkflowSource(nested), [{ kind: "markdown", text: nested }]);

		const mismatchedClose = ["````md", "~~~", "```js workflow", "a();", "```", "````"].join("\n");
		assert.deepEqual(splitWorkflowSource(mismatchedClose), [{ kind: "markdown", text: mismatchedClose }]);
	});

	it("folds an unclosed streaming tagged fence with closed: false and handles CRLF and multiple blocks", () => {
		const streaming = "Drafting:\n```js workflow\nconst a = 1;\nawait run(a);";
		assert.deepEqual(splitWorkflowSource(streaming), [
			{ kind: "markdown", text: "Drafting:" },
			{
				kind: "folded",
				label: "workflow code",
				body: "const a = 1;\nawait run(a);",
				lineCount: 2,
				closed: false,
				language: "js",
				rawText: "```js workflow\nconst a = 1;\nawait run(a);",
			},
		]);

		const crlf = "intro\r\n```js workflow\r\nconst a = 1;\r\n```\r\n";
		assert.ok(
			splitWorkflowSource(crlf).some(
				(s) => s.kind === "folded" && s.label === "workflow code" && s.body === "const a = 1;" && s.lineCount === 1 && s.closed === true,
			),
		);

		const two = ["```js workflow", "one();", "```", "between", "```js workflow", "two();", "three();", "```"].join("\n");
		const folded = splitWorkflowSource(two).filter((segment) => segment.kind === "folded");
		assert.equal(folded.length, 2);
		assert.equal(folded[0]?.lineCount, 1);
		assert.equal(folded[1]?.lineCount, 2);

		const empty = splitWorkflowSource("```js workflow\n```");
		assert.deepEqual(empty, [
			{
				kind: "folded",
				label: "workflow code",
				body: "",
				lineCount: 0,
				closed: true,
				language: "js",
				rawText: "```js workflow\n```",
			},
		]);
	});

	it("renders a folded workflow code block in AssistantMessageComponent instead of dumping raw JS", () => {
		const text = [
			"Launching workflow now.",
			"",
			"```js workflow",
			"const secretWorkflowSentinel = 'RAW_JS_MUST_BE_FOLDED';",
			"await subagent({ agent: 'scout', task: 'inspect' });",
			"```",
		].join("\n");
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const component = new AssistantMessageComponent(
			message,
			false,
			undefined,
			undefined,
			1,
			[],
			undefined,
			undefined,
			undefined,
			[{ id: WORKFLOW_SOURCE_FOLDER_ID, split: splitWorkflowSource }],
		);
		const rendered = component.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.match(rendered, /Launching workflow now\./);
		assert.match(rendered, /workflow code/i);
		assert.equal(rendered.includes("RAW_JS_MUST_BE_FOLDED"), false, `raw JS leaked into folded view:\n${rendered}`);
	});

	it("registers pi-subagents:workflow-source via registerAssistantBlockFolder during extension setup", () => {
		const registered: Array<{ id: string; matcher: (text: string) => AssistantBlockSegment[] }> = [];
		const stubPi = {
			registerAssistantBlockFolder(id: string, matcher: (text: string) => AssistantBlockSegment[]) {
				registered.push({ id, matcher });
				return () => {};
			},
			registerTool() {},
			registerCommand() {},
			registerShortcut() {},
			registerMessageRenderer() {},
			registerFlag() {},
			getFlag() { return undefined; },
			getThinkingLevel() { return "off"; },
			on() {},
			events: { on() { return () => {}; }, emit() {} },
			sendMessage() {},
		};
		registerSubagentExtension(stubPi as never, undefined, { validateCliArguments: false });
		const entry = registered.find((item) => item.id === WORKFLOW_SOURCE_FOLDER_ID);
		assert.ok(entry, "expected registerAssistantBlockFolder to register pi-subagents:workflow-source");
		assert.equal(entry.matcher, splitWorkflowSource);
	});
});
