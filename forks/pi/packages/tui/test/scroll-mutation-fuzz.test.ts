import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ScrollView, VStack } from "../src/index.ts";
import { getScrollViewBox, renderLayoutFrame } from "../src/layout.ts";
import { type Component, Container } from "../src/tui.ts";

class MutableBlock implements Component {
	readonly id: string;
	private lines: string[];
	private rev = 0;

	constructor(id: string, lineCount: number) {
		this.id = id;
		this.lines = Array.from({ length: lineCount }, (_, i) => `${id}:line-${i}`);
	}

	get length(): number {
		return this.lines.length;
	}

	resize(lineCount: number): void {
		const safe = Math.max(1, lineCount);
		this.lines = Array.from({ length: safe }, (_, i) => `${this.id}:line-${i}`);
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

function makeRng(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(1664525, s) + 1013904223) >>> 0;
		return s / 0x100000000;
	};
}

function renderTopLine(root: Component, scrollView: ScrollView, width = 80, height = 24): string {
	const frame = renderLayoutFrame(root, width, height, () => {});
	const scrollContent = getScrollViewBox(frame, scrollView)?.scrollContentLines ?? [];
	const topIdx = Math.max(0, Math.min(scrollView.scrollTop, scrollContent.length - 1));
	if (Array.isArray(scrollContent)) return scrollContent[topIdx] ?? "";
	return scrollContent.getLine(topIdx) ?? "";
}

function runFuzzSession(initialChatCount: number, seed: number, steps: number): void {
	const rand = makeRng(seed);
	const header = new MutableBlock("hdr", 6);
	const chat = new Container();
	let nextId = 0;
	for (let i = 0; i < initialChatCount; i++) {
		chat.addChild(new MutableBlock(`m${nextId++}`, 2 + Math.floor(rand() * 4)));
	}
	const doc = new Container();
	doc.addChild(header);
	doc.addChild(chat);

	const scrollView = new ScrollView(doc, { follow: "end", primary: true });
	const dock = new MutableBlock("dock", 4);
	const root = new VStack([
		{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);

	// Initial paint at bottom.
	renderTopLine(root, scrollView);

	// Scroll up into the middle of the transcript (not at top, not at bottom).
	const midScroll = Math.max(header.length + 4, Math.floor(scrollView.scrollTop * 0.5));
	scrollView.scrollTo(midScroll);
	let expectedTopLine = renderTopLine(root, scrollView);
	assert.equal(scrollView.isFollowingEnd, false, "must start scrolled up");

	const getAnchorChildIndex = (): number => {
		const id = expectedTopLine.split(":")[0]!;
		return chat.children.findIndex((c) => (c as MutableBlock).id === id);
	};

	for (let step = 0; step < steps; step++) {
		const anchorIdx = getAnchorChildIndex();
		const action = Math.floor(rand() * 10);
		let desc = "";

		if (action === 0) {
			// Header grows or shrinks (e.g. notice banner appears/disappears).
			const nextH = 1 + Math.floor(rand() * 10);
			desc = `header resize ${header.length} -> ${nextH}`;
			header.resize(nextH);
			doc.invalidate();
		} else if (action === 1) {
			// Dock grows or shrinks (editor multiline / status widget appears/disappears).
			const nextD = 2 + Math.floor(rand() * 8);
			desc = `dock resize ${dock.length} -> ${nextD}`;
			dock.resize(nextD);
			root.invalidate();
		} else if (action === 2 && anchorIdx > 1) {
			// Child strictly above anchor grows or shrinks.
			const targetIdx = Math.floor(rand() * anchorIdx);
			const block = chat.children[targetIdx] as MutableBlock;
			const nextH = 1 + Math.floor(rand() * 10);
			desc = `above-child[${targetIdx}] (${block.id}) resize ${block.length} -> ${nextH}`;
			block.resize(nextH);
			chat.invalidate();
		} else if (action === 3 && anchorIdx >= 0) {
			// Anchor child itself grows at its bottom (must not shift top line!).
			const block = chat.children[anchorIdx] as MutableBlock;
			const nextH = block.length + 1 + Math.floor(rand() * 6);
			desc = `anchor-child[${anchorIdx}] (${block.id}) grow ${block.length} -> ${nextH}`;
			block.resize(nextH);
			chat.invalidate();
		} else if (action === 4) {
			// Append new streaming message at bottom (below viewport).
			const block = new MutableBlock(`m${nextId++}`, 2 + Math.floor(rand() * 6));
			desc = `append bottom child ${block.id} (${block.length} lines)`;
			chat.addChild(block);
		} else if (action === 5 && anchorIdx >= 0 && anchorIdx < chat.children.length - 1) {
			// Mutate a child strictly below anchor (live streaming delta).
			const targetIdx = anchorIdx + 1 + Math.floor(rand() * (chat.children.length - 1 - anchorIdx));
			const block = chat.children[targetIdx] as MutableBlock;
			const nextH = 1 + Math.floor(rand() * 12);
			desc = `below-child[${targetIdx}] (${block.id}) resize ${block.length} -> ${nextH}`;
			block.resize(nextH);
			chat.invalidate();
		} else if (action === 6 && anchorIdx >= 4) {
			// Collapse 2-3 children strictly above anchor into 1 summary (activity folding).
			const start = Math.floor(rand() * (anchorIdx - 3));
			const count = 2 + Math.floor(rand() * 2);
			const summary = new MutableBlock(`sum${nextId++}`, 1);
			desc = `collapse above [${start}..${start + count - 1}] -> 1 summary`;
			chat.children.splice(start, count, summary);
			chat.invalidate();
		} else if (action === 7 && anchorIdx > 0) {
			// Insert a new block strictly above anchor.
			const insertAt = Math.floor(rand() * anchorIdx);
			const block = new MutableBlock(`ins${nextId++}`, 1 + Math.floor(rand() * 5));
			desc = `insert above at ${insertAt} (${block.length} lines)`;
			chat.children.splice(insertAt, 0, block);
			chat.invalidate();
		} else if (action === 8) {
			// Idle re-render (e.g. footer spinner tick with zero document changes).
			desc = "idle frame (no document mutation)";
		} else {
			// Transient shrink at bottom (remove last child if safely below anchor, then re-add next frame).
			if (anchorIdx >= 0 && chat.children.length - 1 > anchorIdx + 3) {
				const removed = chat.children.pop() as MutableBlock;
				desc = `transient bottom remove ${removed.id}`;
				chat.invalidate();
			} else {
				desc = "noop idle frame";
			}
		}

		// Render and assert zero drift (unless the transcript shrank so much that scrollTop had to clamp at maxScrollTop).
		const prevScrollTop = scrollView.scrollTop;
		const actualTopLine = renderTopLine(root, scrollView);
		assert.equal(
			scrollView.isFollowingEnd,
			false,
			`[seed=${seed} step=${step} (${desc})] unexpectedly flipped back to followEnd!`,
		);

		// Only allow top line to move if the entire transcript below expectedTopLine became shorter than the viewport
		// (forcing a clamp at maxScrollTop).
		const frame = renderLayoutFrame(root, 80, 24, () => {});
		const totalLines = getScrollViewBox(frame, scrollView)?.scrollContentLines?.length ?? 0;
		const maxScrollTop = Math.max(0, totalLines - scrollView.viewportHeight);
		const clampedAtEnd = scrollView.scrollTop === maxScrollTop && prevScrollTop > maxScrollTop;
		if (!clampedAtEnd) {
			assert.equal(
				actualTopLine,
				expectedTopLine,
				`[seed=${seed} step=${step} (${desc})] SCROLL JUMP! expected top line "${expectedTopLine}", got "${actualTopLine}" (scrollTop=${scrollView.scrollTop})`,
			);
		} else {
			expectedTopLine = actualTopLine;
		}
	}
}

describe("ScrollView randomized UI-mutation fuzzer", () => {
	it("holds exact top line across 300 mutations in !lazyMode (<= 32 children)", () => {
		runFuzzSession(16, 0x12345678, 300);
	});

	it("holds exact top line across 300 mutations in lazyMode (> 32 children)", () => {
		runFuzzSession(60, 0xdeadbeef, 300);
	});

	it("holds exact top line across threshold crossing (!lazyMode <-> lazyMode)", () => {
		runFuzzSession(30, 0xcafebabe, 300);
	});

	it("holds exact top line across 400 mutations + user scroll walks in 250-child LRU-eviction mode", () => {
		const rand = makeRng(0x51a7c0de);
		const header = new MutableBlock("hdr", 5);
		const chat = new Container();
		let nextId = 0;
		for (let i = 0; i < 250; i++) {
			chat.addChild(new MutableBlock(`m${nextId++}`, 1 + Math.floor(rand() * 8)));
		}
		const doc = new Container();
		doc.addChild(header);
		doc.addChild(chat);

		const scrollView = new ScrollView(doc, { follow: "end", primary: true });
		const dock = new MutableBlock("dock", 4);
		const root = new VStack([
			{ component: scrollView, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]);

		renderTopLine(root, scrollView);
		// Jump way up into unmaterialized / evicted territory.
		scrollView.scrollBy(-400);
		let expectedTopLine = renderTopLine(root, scrollView);
		assert.equal(scrollView.isFollowingEnd, false);

		for (let step = 0; step < 400; step++) {
			const action = Math.floor(rand() * 8);
			if (action === 0) {
				// User scrolls up or down (re-captures expectedTopLine after the intentional scroll).
				const delta = Math.floor((rand() - 0.5) * 80);
				if (delta !== 0) {
					scrollView.scrollBy(delta);
					if (scrollView.isFollowingEnd) scrollView.scrollBy(-15);
					expectedTopLine = renderTopLine(root, scrollView);
					continue;
				}
			}
			const id = expectedTopLine.split(":")[0]!;
			const anchorIdx = chat.children.findIndex((c) => (c as MutableBlock).id === id);

			if (action === 1 && anchorIdx > 2) {
				const targetIdx = Math.floor(rand() * anchorIdx);
				(chat.children[targetIdx] as MutableBlock).resize(1 + Math.floor(rand() * 12));
				chat.invalidate();
			} else if (action === 2) {
				chat.addChild(new MutableBlock(`m${nextId++}`, 2 + Math.floor(rand() * 7)));
			} else if (action === 3 && anchorIdx > 4) {
				const start = Math.floor(rand() * (anchorIdx - 3));
				chat.children.splice(start, 2, new MutableBlock(`sum${nextId++}`, 1));
				chat.invalidate();
			} else if (action === 4) {
				header.resize(1 + Math.floor(rand() * 9));
				doc.invalidate();
			} else if (action === 5) {
				dock.resize(2 + Math.floor(rand() * 6));
				root.invalidate();
			} else if (action === 6 && anchorIdx >= 0) {
				const anchor = chat.children[anchorIdx] as MutableBlock;
				anchor.resize(anchor.length + 1 + Math.floor(rand() * 5));
				chat.invalidate();
			}
			// action === 7: idle frame

			const actualTopLine = renderTopLine(root, scrollView);
			assert.equal(scrollView.isFollowingEnd, false, `[lru step=${step}] flipped to followEnd`);
			assert.equal(
				actualTopLine,
				expectedTopLine,
				`[lru step=${step} action=${action}] SCROLL JUMP! expected "${expectedTopLine}", got "${actualTopLine}" (scrollTop=${scrollView.scrollTop})`,
			);
		}
	});
});
