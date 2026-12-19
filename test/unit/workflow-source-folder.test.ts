import assert from "node:assert/strict";
import test from "node:test";
import { splitWorkflowSource } from "../../src/extension/workflow-source-folder.ts";

test("returns one markdown segment when there is no tagged fence", () => {
	const text = "hello\n\n```ts\nconst x = 1;\n```\n";
	assert.deepEqual(splitWorkflowSource(text), [{ kind: "markdown", text }]);
});

test("folds a closed tagged fence between narration", () => {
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
	const segments = splitWorkflowSource(text);
	assert.deepEqual(segments, [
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

test("accepts javascript tag and trailing spaces or tabs, and rejects near misses", () => {
	const accepted = (open: string) =>
		splitWorkflowSource([open, "x();", "```"].join("\n")).some((segment) => segment.kind === "folded");
	assert.equal(accepted("```javascript workflow"), true);
	assert.equal(accepted("```js workflow  "), true);
	assert.equal(accepted("```js workflow\t"), true);
	assert.equal(accepted("```js workflows"), false);
	assert.equal(accepted("```js  workflow"), false);
	assert.equal(accepted("````js workflow"), false);
});

test("does not fold a plain js fence", () => {
	const text = "```js\nconst a = 1;\n```";
	assert.deepEqual(splitWorkflowSource(text), [{ kind: "markdown", text }]);
});

test("ignores a tagged line nested inside a longer markdown fence", () => {
	const text = ["````md", "```js workflow", "const a = 1;", "```", "````"].join("\n");
	assert.deepEqual(splitWorkflowSource(text), [{ kind: "markdown", text }]);
});

test("a shorter or differently marked close does not end an outer fence", () => {
	const text = ["````md", "~~~", "```js workflow", "a();", "```", "````"].join("\n");
	assert.deepEqual(splitWorkflowSource(text), [{ kind: "markdown", text }]);
});

test("a shorter close inside an outer fence does not end it before a later tagged block", () => {
	const text = ["````md", "```", "still inside", "````", "", "```js workflow", "a();", "```"].join("\n");
	assert.deepEqual(splitWorkflowSource(text), [
		{ kind: "markdown", text: "````md\n```\nstill inside\n````\n" },
		{
			kind: "folded",
			label: "workflow code",
			body: "a();",
			lineCount: 1,
			closed: true,
			language: "js",
			rawText: "```js workflow\na();\n```",
		},
	]);
});

test("an unclosed tagged fence at end of text is open with the remaining lines", () => {
	const text = "Drafting:\n```js workflow\nconst a = 1;\nawait run(a);";
	assert.deepEqual(splitWorkflowSource(text), [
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
});

test("accepts CRLF line endings on open and close lines", () => {
	const text = "intro\r\n```js workflow\r\nconst a = 1;\r\n```\r\n";
	const segments = splitWorkflowSource(text);
	assert.ok(
		segments.some(
			(s) => s.kind === "folded" && s.label === "workflow code" && s.body === "const a = 1;" && s.lineCount === 1 && s.closed === true,
		),
	);
});

test("folds two tagged fences in order", () => {
	const text = ["```js workflow", "one();", "```", "between", "```js workflow", "two();", "three();", "```"].join("\n");
	const folded = splitWorkflowSource(text).filter((segment) => segment.kind === "folded");
	assert.deepEqual(folded, [
		{
			kind: "folded",
			label: "workflow code",
			body: "one();",
			lineCount: 1,
			closed: true,
			language: "js",
			rawText: "```js workflow\none();\n```",
		},
		{
			kind: "folded",
			label: "workflow code",
			body: "two();\nthree();",
			lineCount: 2,
			closed: true,
			language: "js",
			rawText: "```js workflow\ntwo();\nthree();\n```",
		},
	]);
});

test("an empty closed tagged fence has zero lines", () => {
	const segments = splitWorkflowSource("```js workflow\n```");
	assert.deepEqual(segments, [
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
