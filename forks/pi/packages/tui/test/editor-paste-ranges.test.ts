import assert from "node:assert";
import { describe, it } from "node:test";
import { Editor, trimWithPasteRanges } from "../src/components/editor.ts";
import type { EditorSubmitMetadata } from "../src/editor-component.ts";
import type { TUI } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function createTestTUI(cols = 80, rows = 24): TUI {
	return new TuiMainScreen(new VirtualTerminal(cols, rows));
}

function linesOf(tag: string, count: number): string {
	return Array.from({ length: count }, (_, i) => `${tag}${i}`).join("\n");
}

function paste(content: string): string {
	return `\x1b[200~${content}\x1b[201~`;
}

/** Feeds the steps into an editor, submits with Enter, and returns what onSubmit received. */
function submitWith(steps: string[]): { text: string; meta: EditorSubmitMetadata | undefined } {
	const editor = new Editor(createTestTUI(), defaultEditorTheme);
	let received: { text: string; meta: EditorSubmitMetadata | undefined } | undefined;
	editor.onSubmit = (text, meta) => {
		received = { text, meta };
	};
	for (const step of steps) editor.handleInput(step);
	editor.handleInput("\r");
	assert.ok(received, "onSubmit should have been called");
	return received;
}

describe("Editor paste ranges on submit", () => {
	it("reports the canonical text and one range for a typed-around large paste", () => {
		const content = linesOf("big", 15);
		const { text, meta } = submitWith(["before ", paste(content), " after"]);
		assert.strictEqual(text, `before ${content} after`);
		assert.ok(meta?.pasteRanges);
		assert.strictEqual(meta.pasteRanges.length, 1);
		const [range] = meta.pasteRanges;
		assert.strictEqual(text.slice(range.start, range.end), content);
	});

	it("reports no ranges for a small paste inserted inline", () => {
		const content = linesOf("small", 3);
		const { text, meta } = submitWith([paste(content)]);
		assert.strictEqual(text, content);
		assert.ok(!meta?.pasteRanges?.length);
	});

	it("reports two ordered ranges for two large pastes", () => {
		const first = linesOf("alpha", 12);
		const second = linesOf("beta", 14);
		const { text, meta } = submitWith([paste(first), " and ", paste(second)]);
		assert.strictEqual(text, `${first} and ${second}`);
		assert.ok(meta?.pasteRanges);
		assert.strictEqual(meta.pasteRanges.length, 2);
		const [a, b] = meta.pasteRanges;
		assert.strictEqual(text.slice(a.start, a.end), first);
		assert.strictEqual(text.slice(b.start, b.end), second);
		assert.ok(a.end <= b.start);
	});

	it("shifts ranges for leading whitespace and clamps trailing newlines", () => {
		const content = linesOf("trail", 12);
		const { text, meta } = submitWith(["   ", paste(`${content}\n\n`)]);
		assert.strictEqual(text, content);
		assert.ok(meta?.pasteRanges);
		const [range] = meta.pasteRanges;
		assert.strictEqual(range.start, 0);
		assert.strictEqual(range.end, content.length);
		assert.strictEqual(text.slice(range.start, range.end), content);
	});

	it("reports no range for literal paste-marker text with no registered paste", () => {
		const { text, meta } = submitWith(["look at [paste #9 +20 lines] here"]);
		assert.strictEqual(text, "look at [paste #9 +20 lines] here");
		assert.ok(!meta?.pasteRanges?.length);
	});

	it("does not re-expand marker-looking text inside a paste", () => {
		const content = `[paste #1 +20 lines]\n${linesOf("x", 12)}`;
		const { text, meta } = submitWith([paste(content)]);
		assert.strictEqual(text, content);
		assert.ok(meta?.pasteRanges);
		assert.strictEqual(text.slice(meta.pasteRanges[0].start, meta.pasteRanges[0].end), content);
	});

	it("getExpandedTextWithPasteRanges matches what submit delivers and does not clear the editor", () => {
		const content = linesOf("exp", 13);
		const editor = new Editor(createTestTUI(), defaultEditorTheme);
		editor.handleInput("  typed ");
		editor.handleInput(paste(content));
		editor.handleInput(" tail");
		const preview = editor.getExpandedTextWithPasteRanges();
		assert.ok(editor.getText().includes("[paste #1"), "editor keeps its marker");
		assert.strictEqual(preview.text, `typed ${content} tail`);
		assert.strictEqual(preview.pasteRanges.length, 1);
		const [range] = preview.pasteRanges;
		assert.strictEqual(preview.text.slice(range.start, range.end), content);

		let received: { text: string; meta: EditorSubmitMetadata | undefined } | undefined;
		editor.onSubmit = (text, meta) => {
			received = { text, meta };
		};
		editor.handleInput("\r");
		assert.ok(received);
		assert.strictEqual(received.text, preview.text);
		assert.deepStrictEqual(received.meta?.pasteRanges, preview.pasteRanges);
	});

	it("getExpandedText still returns the canonical expanded text", () => {
		const content = linesOf("canon", 12);
		const editor = new Editor(createTestTUI(), defaultEditorTheme);
		editor.handleInput("a");
		editor.handleInput(paste(content));
		editor.handleInput("b");
		assert.strictEqual(editor.getExpandedText(), `a${content}b`);
	});
});

describe("trimWithPasteRanges", () => {
	it("shifts ranges left by the leading whitespace removed", () => {
		const result = trimWithPasteRanges("  abc def", [{ start: 2, end: 5 }]);
		assert.strictEqual(result.text, "abc def");
		assert.deepStrictEqual(result.pasteRanges, [{ start: 0, end: 3 }]);
	});

	it("clamps ranges to the trimmed length and drops empty ranges", () => {
		const result = trimWithPasteRanges("ab\n\n", [
			{ start: 0, end: 4 },
			{ start: 3, end: 4 },
		]);
		assert.strictEqual(result.text, "ab");
		assert.deepStrictEqual(result.pasteRanges, [{ start: 0, end: 2 }]);
	});
});
