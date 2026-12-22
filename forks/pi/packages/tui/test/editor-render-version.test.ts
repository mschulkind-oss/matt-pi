import assert from "node:assert";
import { describe, it } from "node:test";
import type { AutocompleteProvider } from "../src/autocomplete.ts";
import { Editor } from "../src/components/editor.ts";
import { Text } from "../src/components/text.ts";
import { Container, CURSOR_MARKER } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function createTestTUI(cols = 80, rows = 24): TuiMainScreen {
	return new TuiMainScreen(new VirtualTerminal(cols, rows));
}

function spyLayoutText(editor: Editor): { get count(): number; reset(): void } {
	const target = editor as unknown as { getVisualLayout: (contentWidth: number) => unknown };
	const original = target.getVisualLayout.bind(editor);
	let calls = 0;
	target.getVisualLayout = (contentWidth: number) => {
		calls += 1;
		return original(contentWidth);
	};
	return {
		get count() {
			return calls;
		},
		reset() {
			calls = 0;
		},
	};
}

async function flushAutocomplete(): Promise<void> {
	await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
}

function expectVersion(editor: Editor): number {
	const version = editor.renderVersion();
	assert.strictEqual(typeof version, "number");
	return version as number;
}

describe("Editor renderVersion", () => {
	it("skips layoutText on container redraws when the editor is unchanged", () => {
		const tui = createTestTUI();
		const container = new Container();
		const transcript = new Text("initial", 0, 0);
		const editor = new Editor(tui, defaultEditorTheme);
		editor.setText("line one\nline two\nline three");
		const layoutSpy = spyLayoutText(editor);

		container.addChild(transcript);
		container.addChild(editor);

		container.render(80);
		assert.strictEqual(layoutSpy.count, 1);

		// Simulate streaming tokens / clock ticks updating a sibling while editor is unchanged.
		layoutSpy.reset();
		transcript.setText("streaming token 1");
		container.render(80);
		transcript.setText("streaming token 2");
		container.render(80);
		container.render(80);

		assert.strictEqual(layoutSpy.count, 0);
	});

	it("bumps renderVersion and re-renders on text changes", () => {
		const tui = createTestTUI();
		const container = new Container();
		const editor = new Editor(tui, defaultEditorTheme);
		const layoutSpy = spyLayoutText(editor);
		container.addChild(editor);

		container.render(80);
		layoutSpy.reset();
		const v0 = expectVersion(editor);

		editor.handleInput("a");
		const v1 = expectVersion(editor);
		assert.ok(v1 > v0);

		const lines = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.ok(lines.some((line) => line.includes("a")));
	});

	it("bumps renderVersion and re-renders on cursor changes", () => {
		const tui = createTestTUI();
		const container = new Container();
		const editor = new Editor(tui, defaultEditorTheme);
		editor.setText("hello");
		const layoutSpy = spyLayoutText(editor);
		container.addChild(editor);

		const before = container.render(80);
		layoutSpy.reset();
		const v0 = expectVersion(editor);

		editor.handleInput("\x1b[D"); // Left arrow
		const v1 = expectVersion(editor);
		assert.ok(v1 > v0);

		layoutSpy.reset();
		const after = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.notDeepStrictEqual(after, before);
	});

	it("bumps renderVersion and re-renders on focus changes", () => {
		const tui = createTestTUI();
		const container = new Container();
		const editor = new Editor(tui, defaultEditorTheme);
		const layoutSpy = spyLayoutText(editor);
		container.addChild(editor);

		const unfocused = container.render(80);
		assert.ok(!unfocused.some((line) => line.includes(CURSOR_MARKER)));

		layoutSpy.reset();
		const v0 = expectVersion(editor);

		editor.focused = true;
		const v1 = expectVersion(editor);
		assert.ok(v1 > v0);

		const focused = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.ok(focused.some((line) => line.includes(CURSOR_MARKER)));
	});

	it("bumps renderVersion and re-renders on scroll changes", () => {
		const tui = createTestTUI(80, 20);
		const container = new Container();
		const editor = new Editor(tui, defaultEditorTheme);
		const manyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
		editor.setText(manyLines);
		const layoutSpy = spyLayoutText(editor);
		container.addChild(editor);

		// Initial render is scrolled to the bottom (cursor at line 20).
		const bottom = container.render(80);
		assert.ok(bottom.some((line) => line.includes("line 20")));
		assert.ok(!bottom.some((line) => line.includes("line 1\x1b") || line.includes("line 1 ")));

		layoutSpy.reset();
		const v0 = expectVersion(editor);

		editor.handleInput("\x1b[5~"); // PageUp
		const v1 = expectVersion(editor);
		assert.ok(v1 > v0);

		layoutSpy.reset();
		const scrolledUp = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.notDeepStrictEqual(scrolledUp, bottom);
	});

	it("bumps renderVersion and re-renders on autocomplete changes", async () => {
		const tui = createTestTUI();
		const container = new Container();
		const editor = new Editor(tui, defaultEditorTheme);
		const provider: AutocompleteProvider = {
			getSuggestions: async () => ({
				prefix: "/",
				items: [
					{ value: "/alpha", label: "alpha" },
					{ value: "/beta", label: "beta" },
				],
			}),
			applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
				lines: lines.map((l, i) => (i === cursorLine ? item.value : l)),
				cursorLine,
				cursorCol: item.value.length,
			}),
		};
		editor.setAutocompleteProvider(provider);
		const layoutSpy = spyLayoutText(editor);
		container.addChild(editor);

		container.render(80);
		layoutSpy.reset();

		// Open autocomplete
		const vBeforeOpen = expectVersion(editor);
		editor.handleInput("/");
		await flushAutocomplete();
		const vAfterOpen = expectVersion(editor);
		assert.ok(vAfterOpen > vBeforeOpen);

		const opened = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.ok(opened.some((line) => line.includes("alpha")));

		// Navigate autocomplete selection
		layoutSpy.reset();
		editor.handleInput("\x1b[B"); // Down arrow
		const vAfterMove = expectVersion(editor);
		assert.ok(vAfterMove > vAfterOpen);

		const moved = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.notDeepStrictEqual(moved, opened);

		// Close autocomplete
		layoutSpy.reset();
		editor.handleInput("\x1b"); // Escape
		const vAfterClose = expectVersion(editor);
		assert.ok(vAfterClose > vAfterMove);

		const closed = container.render(80);
		assert.strictEqual(layoutSpy.count, 1);
		assert.ok(!closed.some((line) => line.includes("alpha")));
	});
});
