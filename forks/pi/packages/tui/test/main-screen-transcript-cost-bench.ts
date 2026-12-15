/**
 * Main-screen transcript render-cost benchmark.
 *
 * The interactive mode's default `tuiMode: "regular"` renders through `TuiMainScreen`, which
 * renders the whole document and diffs every line against the previous frame. This benchmark
 * measures that path as the transcript grows, with one live streaming message at the end so the
 * frame is not a pure no-op.
 *
 * It exists to answer one question: does the cost per frame stay flat in transcript size, or is
 * there a cliff? The render cache makes an unchanged child free, so the expected shape is a
 * shallow line, not a step.
 *
 * Run from the repository root:
 *   node --experimental-strip-types packages/tui/test/main-screen-transcript-cost-bench.ts
 */

import { performance } from "node:perf_hooks";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import type { Terminal } from "../src/terminal.ts";
import { Container } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";

const COLUMNS = 100;
const ROWS = 40;
const WARMUP_FRAMES = 5;
const FRAMES = 20;
const ENTRY_COUNTS = [1_000, 2_000, 3_000, 4_000, 5_000, 5_500, 6_000, 6_500, 7_500];

const theme: MarkdownTheme = {
	heading: (text) => text,
	link: (text) => text,
	linkUrl: (text) => text,
	code: (text) => text,
	codeBlock: (text) => text,
	codeBlockBorder: (text) => text,
	quote: (text) => text,
	quoteBorder: (text) => text,
	hr: (text) => text,
	listBullet: (text) => text,
	bold: (text) => text,
	italic: (text) => text,
	strikethrough: (text) => text,
	underline: (text) => text,
};

class NullTerminal implements Terminal {
	columns = COLUMNS;
	rows = ROWS;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(_data: string): void {}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

const userMarkdown = [
	"## User request",
	"",
	"Please inspect this implementation carefully and report the relevant behavior.",
	"",
	"- preserve correctness",
	"- include concrete evidence",
].join("\n");

const assistantMarkdown = [
	"## Analysis",
	"",
	"This response contains representative prose with **inline styles**, a [link](https://example.com), and enough words to wrap across terminal rows at realistic widths.",
	"",
	"1. First item with explanatory text and a concrete example.",
	"2. Second item with more explanatory text and another example.",
	"",
	"```ts",
	"function render(width: number): string[] {",
	"  const lines: string[] = [];",
	"  for (const child of children) {",
	"    const childLines = child.render(width);",
	"    for (const line of childLines) lines.push(line);",
	"  }",
	"  return lines;",
	"}",
	"```",
	"",
	"> A quoted conclusion with enough text to exercise wrapping and inline rendering in the real Markdown component.",
	"",
	"Final paragraph with a concise recommendation and a note about correctness tests.",
].join("\n");

function build(entryCount: number): { root: Container; document: Container; live: Markdown } {
	const chat = new Container();
	for (let index = 0; index < entryCount; index++) {
		chat.addChild(new Markdown(index % 2 === 0 ? userMarkdown : assistantMarkdown, 1, 0, theme));
	}
	const live = new Markdown(assistantMarkdown, 1, 0, theme);
	chat.addChild(live);
	const document = new Container();
	document.addChild(chat);
	const transcript = new ScrollView(document, { follow: "end", primary: true });
	const dock = new VStack([new Text("editor\nfooter", 0, 0)]);
	const root = new VStack([
		{ component: transcript, basis: 0, grow: 1, minSize: 1 },
		{ component: dock, basis: "auto", minSize: 1 },
	]);
	return { root, document, live };
}

for (const entryCount of ENTRY_COUNTS) {
	const { root, document, live } = build(entryCount);
	const terminal = new NullTerminal();
	const tui = new TuiMainScreen(terminal, false, "/tmp/pi-tui-bench");
	tui.addChild(root);
	tui.start();
	tui.renderNow();
	const lines = document.render(COLUMNS).length;
	for (let frame = 0; frame < WARMUP_FRAMES; frame++) tui.renderNow();
	const started = performance.now();
	for (let frame = 0; frame < FRAMES; frame++) {
		// One token arrives on the live message each frame, so the frame is not a no-op.
		live.setText(`${assistantMarkdown}\n\nstream ${"x".repeat(frame + 1)}`);
		tui.renderNow();
	}
	const millisecondsPerFrame = (performance.now() - started) / FRAMES;
	console.log(
		JSON.stringify({
			entries: entryCount,
			lines,
			msPerFrame: Number(millisecondsPerFrame.toFixed(2)),
		}),
	);
	tui.stop();
}
