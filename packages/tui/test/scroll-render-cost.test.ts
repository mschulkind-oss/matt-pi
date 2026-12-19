import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ScrollView, Text, TuiAltScreen, VStack } from "../src/index.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import type { Terminal } from "../src/terminal.ts";
import type { Component } from "../src/tui.ts";

class CountingDocument implements Component {
	renders = 0;
	private readonly lines: string[];

	constructor(lineCount: number) {
		this.lines = Array.from({ length: lineCount }, (_, index) => `line ${index}`);
	}

	render(_width: number): readonly string[] {
		this.renders += 1;
		return this.lines;
	}

	invalidate(): void {}
}

class StubTerminal implements Terminal {
	columns = 80;
	rows = 24;
	onInput?: (data: string) => void;
	onResize?: () => void;
	writes = 0;

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(_data: string): void {
		this.writes += 1;
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}

describe("scroll render cost", () => {
	it("VStack wrapping a ScrollView renders the scroll child once per layout frame", () => {
		const doc = new CountingDocument(200);
		const scroll = new ScrollView(doc, { follow: "end", primary: true });
		const stack = new VStack([
			{ component: scroll, grow: 1 },
			{ component: new Text("footer", 0, 0), basis: 1 },
		]);

		renderLayoutFrame(stack, 80, 24, () => {});
		assert.equal(doc.renders, 1);
	});

	it("rapid wheel bursts coalesce into a single view render with zero document re-renders", async () => {
		const term = new StubTerminal();
		const tui = new TuiAltScreen(term, false, undefined, { mouse: true, wheelScrollLines: 3 });
		const doc = new CountingDocument(300);
		const scroll = new ScrollView(doc, { follow: "end", primary: true });
		const stack = new VStack([
			{ component: scroll, grow: 1 },
			{ component: new Text("footer", 0, 0), basis: 1 },
		]);
		tui.setLayoutRoot(stack);
		tui.start();
		tui.renderNow();
		assert.equal(doc.renders, 1);

		const writesBefore = term.writes;
		const scrollBefore = scroll.scrollTop;
		// Send 10 wheel-up SGR events synchronously in one burst.
		for (let i = 0; i < 10; i++) {
			term.onInput?.("\x1b[<64;10;10M");
		}
		// Wait for coalesced render timer to flush.
		await new Promise((resolve) => setTimeout(resolve, 40));

		assert.ok(scroll.scrollTop < scrollBefore, "wheel burst should scroll up");
		assert.equal(doc.renders, 1, "pure scroll frames must reuse cached document output");
		assert.equal(term.writes - writesBefore, 1, "synchronous wheel burst must coalesce into one frame");

		tui.stop();
	});
});
