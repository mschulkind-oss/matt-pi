import { describe, expect, test } from "vitest";
import { splitWorkflowSource } from "../src/modes/interactive/components/workflow-source.ts";

describe("splitWorkflowSource", () => {
	test("returns one markdown segment when there is no tagged fence", () => {
		const text = "hello\n\n```ts\nconst x = 1;\n```\n";
		expect(splitWorkflowSource(text)).toEqual([{ kind: "markdown", text }]);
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
		expect(segments).toEqual([
			{ kind: "markdown", text: "Here is the plan.\n" },
			{ kind: "workflow", source: "const a = 1;\nawait run(a);", lineCount: 2, closed: true },
			{ kind: "markdown", text: "\nDone." },
		]);
	});

	test("accepts javascript tag and trailing spaces or tabs, and rejects near misses", () => {
		const accepted = (open: string) =>
			splitWorkflowSource([open, "x();", "```"].join("\n")).some((segment) => segment.kind === "workflow");
		expect(accepted("```javascript workflow")).toBe(true);
		expect(accepted("```js workflow  ")).toBe(true);
		expect(accepted("```js workflow\t")).toBe(true);
		expect(accepted("```js workflows")).toBe(false);
		expect(accepted("```js  workflow")).toBe(false);
		expect(accepted("````js workflow")).toBe(false);
	});

	test("does not fold a plain js fence", () => {
		const text = "```js\nconst a = 1;\n```";
		expect(splitWorkflowSource(text)).toEqual([{ kind: "markdown", text }]);
	});

	test("ignores a tagged line nested inside a longer markdown fence", () => {
		const text = ["````md", "```js workflow", "const a = 1;", "```", "````"].join("\n");
		expect(splitWorkflowSource(text)).toEqual([{ kind: "markdown", text }]);
	});

	test("a shorter or differently marked close does not end an outer fence", () => {
		const text = ["````md", "~~~", "```js workflow", "a();", "```", "````"].join("\n");
		expect(splitWorkflowSource(text)).toEqual([{ kind: "markdown", text }]);
	});

	test("a shorter close inside an outer fence does not end it before a later tagged block", () => {
		const text = ["````md", "```", "still inside", "````", "", "```js workflow", "a();", "```"].join("\n");
		expect(splitWorkflowSource(text)).toEqual([
			{ kind: "markdown", text: "````md\n```\nstill inside\n````\n" },
			{ kind: "workflow", source: "a();", lineCount: 1, closed: true },
		]);
	});

	test("an unclosed tagged fence at end of text is open with the remaining lines", () => {
		const text = "Drafting:\n```js workflow\nconst a = 1;\nawait run(a);";
		expect(splitWorkflowSource(text)).toEqual([
			{ kind: "markdown", text: "Drafting:" },
			{ kind: "workflow", source: "const a = 1;\nawait run(a);", lineCount: 2, closed: false },
		]);
	});

	test("accepts CRLF line endings on open and close lines", () => {
		const text = "intro\r\n```js workflow\r\nconst a = 1;\r\n```\r\n";
		const segments = splitWorkflowSource(text);
		expect(segments).toContainEqual({ kind: "workflow", source: "const a = 1;", lineCount: 1, closed: true });
	});

	test("folds two tagged fences in order", () => {
		const text = ["```js workflow", "one();", "```", "between", "```js workflow", "two();", "three();", "```"].join(
			"\n",
		);
		const workflows = splitWorkflowSource(text).filter((segment) => segment.kind === "workflow");
		expect(workflows).toEqual([
			{ kind: "workflow", source: "one();", lineCount: 1, closed: true },
			{ kind: "workflow", source: "two();\nthree();", lineCount: 2, closed: true },
		]);
	});

	test("an empty closed tagged fence has zero lines", () => {
		const segments = splitWorkflowSource("```js workflow\n```");
		expect(segments).toEqual([{ kind: "workflow", source: "", lineCount: 0, closed: true }]);
	});
});
