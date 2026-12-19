import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { getScrollViewBox, renderLayoutFrame } from "../src/layout.ts";
import { type Component, Container } from "../src/tui.ts";

class BlockComponent implements Component {
	lines: string[];
	private rev = 0;

	constructor(prefix: string, count: number) {
		this.lines = Array.from({ length: count }, (_, i) => `${prefix}:${i}`);
	}

	setCount(prefix: string, count: number): void {
		this.lines = Array.from({ length: count }, (_, i) => `${prefix}:${i}`);
		this.rev++;
	}

	renderVersion(): number {
		return this.rev;
	}

	invalidate(): void {
		this.rev++;
	}

	render(_width: number): string[] {
		return this.lines;
	}
}

function renderViewport(scrollView: ScrollView, width = 80, height = 10): string {
	const frame = renderLayoutFrame(scrollView, width, height, () => {});
	const scrollContent = getScrollViewBox(frame, scrollView)?.scrollContentLines ?? [];
	const topIdx = Math.max(0, Math.min(scrollView.scrollTop, scrollContent.length - 1));
	if (Array.isArray(scrollContent)) return scrollContent[topIdx] ?? "";
	return scrollContent.getLine(topIdx) ?? "";
}

describe("ScrollView anchor stability across !lazyMode, lazyMode, nesting, and cached frames", () => {
	it("preserves exact top line in !lazyMode (<= 32 children) when children above viewport grow or shrink", () => {
		const container = new Container();
		const blocks = Array.from({ length: 10 }, (_, i) => new BlockComponent(`b${i}`, 4));
		for (const b of blocks) container.addChild(b);

		const scrollView = new ScrollView(container, { follow: "end", primary: true });
		renderViewport(scrollView);

		// Scroll up so b5:1 (row 21) is the exact top line.
		scrollView.scrollTo(21);
		assert.equal(renderViewport(scrollView), "b5:1");

		// Grow b1 (above viewport) by +6 lines.
		blocks[1]!.setCount("b1", 10);
		assert.equal(renderViewport(scrollView), "b5:1");
		assert.equal(scrollView.scrollTop, 27);

		// Shrink b2 (above viewport) by -3 lines.
		blocks[2]!.setCount("b2", 1);
		assert.equal(renderViewport(scrollView), "b5:1");
		assert.equal(scrollView.scrollTop, 24);
	});

	it("preserves exact top line in nested documentContainer -> [header, chatContainer] and does not drift on subsequent idle frames", () => {
		const header = new BlockComponent("hdr", 8);
		const chat = new Container();
		const messages = Array.from({ length: 45 }, (_, i) => new BlockComponent(`m${i}`, 3));
		for (const m of messages) chat.addChild(m);

		const doc = new Container();
		doc.addChild(header);
		doc.addChild(chat);

		const scrollView = new ScrollView(doc, { follow: "end", primary: true });
		renderViewport(scrollView);

		// Scroll up into the middle of chatContainer and capture the baseline visible top line.
		scrollView.scrollTo(69);
		const baselineLine = renderViewport(scrollView);
		const baselineTop = scrollView.scrollTop;
		assert.ok(baselineLine.startsWith("m"), `expected a chat message line, got ${baselineLine}`);

		// Grow header by +4 lines AND grow m5 (inside chat, above viewport) by +5 lines.
		header.setCount("hdr", 12);
		messages[5]!.setCount("m5", 8);
		chat.invalidate();
		assert.equal(renderViewport(scrollView), baselineLine);
		assert.equal(scrollView.scrollTop, baselineTop + 9);

		// Re-render 5 idle frames (e.g. spinner ticks in footer): scrollTop MUST NOT drift!
		for (let i = 0; i < 5; i++) {
			assert.equal(renderViewport(scrollView), baselineLine);
			assert.equal(scrollView.scrollTop, baselineTop + 9);
		}
	});

	it("preserves exact top line in lazyMode (> 32 children) when children above viewport are removed/collapsed or inserted", () => {
		const container = new Container();
		const blocks = Array.from({ length: 50 }, (_, i) => new BlockComponent(`m${i}`, 3));
		for (const b of blocks) container.addChild(b);

		const scrollView = new ScrollView(container, { follow: "end", primary: true });
		renderViewport(scrollView);

		// Scroll up into the middle of the transcript and capture the baseline visible top line.
		scrollView.scrollTo(92);
		const baselineLine = renderViewport(scrollView);
		const baselineTop = scrollView.scrollTop;
		assert.ok(baselineLine.startsWith("m"), `expected a transcript line, got ${baselineLine}`);

		// Collapse 4 children above viewport (m10..m13 = 12 lines) into 1 summary (1 line) -> delta = -11.
		for (let i = 10; i <= 13; i++) container.removeChild(blocks[i]!);
		const summary = new BlockComponent("sum", 1);
		container.children.splice(10, 0, summary);
		container.invalidate();

		assert.equal(renderViewport(scrollView), baselineLine);
		assert.equal(scrollView.scrollTop, baselineTop - 11);

		// Insert a new 5-line block above viewport -> delta = +5.
		container.children.splice(5, 0, new BlockComponent("ins", 5));
		container.invalidate();

		assert.equal(renderViewport(scrollView), baselineLine);
		assert.equal(scrollView.scrollTop, baselineTop - 6);
	});

	it("does NOT jump scrollTop when the anchor child straddling scrollTop grows at its bottom", () => {
		const container = new Container();
		const blocks = Array.from({ length: 45 }, (_, i) => new BlockComponent(`m${i}`, 4));
		for (const b of blocks) container.addChild(b);

		const scrollView = new ScrollView(container, { follow: "end", primary: true });
		renderViewport(scrollView);

		// Scroll into the middle of m20 (rows 80..83 -> top line is m20:2 at row 82).
		scrollView.scrollTo(82);
		assert.equal(renderViewport(scrollView), "m20:2");

		// m20 grows at its bottom from 4 lines to 12 lines.
		blocks[20]!.setCount("m20", 12);
		assert.equal(renderViewport(scrollView), "m20:2");
		assert.equal(scrollView.scrollTop, 82);
	});
});
