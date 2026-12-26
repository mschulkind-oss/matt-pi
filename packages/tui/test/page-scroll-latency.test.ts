import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Terminal } from "../src/terminal.ts";
import type { Component } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";

function makeTerminal(): { terminal: Terminal; writes: string[] } {
	const writes: string[] = [];
	const terminal: Terminal = {
		columns: 80,
		rows: 10,
		kittyProtocolActive: false,
		start: () => {},
		stop: () => {},
		drainInput: async () => {},
		write: (data: string) => {
			writes.push(data);
		},
		moveBy: () => {},
		hideCursor: () => {},
		showCursor: () => {},
		clearLine: () => {},
		clearFromCursor: () => {},
		clearScreen: () => {},
		setTitle: () => {},
		setProgress: () => {},
		setProgramStatus: () => {},
	};
	return { terminal, writes };
}

describe("TuiAltScreen keyboard page-scroll latency", () => {
	it("paints scrollBy on immediate nextTick without re-rendering cached transcript lines", async () => {
		const { terminal, writes } = makeTerminal();
		const tui = new TuiAltScreen(terminal);

		let renderCount = 0;
		const lines = Array.from({ length: 120 }, (_, i) => `row-${i}`);
		const child: Component = {
			render: () => {
				renderCount++;
				return lines;
			},
			invalidate: () => {},
			renderVersion: () => 1,
		};
		tui.addChild(child);
		tui.start();

		// Wait for initial frame paint.
		await new Promise((resolve) => setTimeout(resolve, 25));
		const initialRenders = renderCount;
		const writesBefore = writes.length;

		// Simulate PageUp immediately after a frame: must paint on nextTick (not throttled 16ms)
		// and must reuse cached child output (zero additional child.render calls).
		tui.scrollBy(-8);
		await new Promise<void>((resolve) => process.nextTick(resolve));

		assert.ok(writes.length > writesBefore, "expected immediate nextTick frame write after scrollBy");
		assert.equal(renderCount, initialRenders, "expected scrollBy to reuse cached child lines without full re-render");

		tui.stop();
	});
});
