import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class StaticLines implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

describe("TUI output line encoding", () => {
	it("keeps rendered state raw and appends the segment reset only on write", () => {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiMainScreen(terminal);
		const component = new StaticLines(["\x1b[31mhello\x1b[0m"]);
		tui.addChild(component);
		tui.start();
		tui.renderNow();
		const first = tui.captureRenderState();
		assert.deepStrictEqual(first.previousLines, ["\x1b[31mhello\x1b[0m"]);

		tui.renderNow();
		const second = tui.captureRenderState();
		assert.deepStrictEqual(second.previousLines, ["\x1b[31mhello\x1b[0m"]);
		tui.stop();
	});

	it("does not accumulate a reset suffix on a line reused across frames", () => {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiMainScreen(terminal);
		const component = new StaticLines(["\x1b[31mstable\x1b[0m"]);
		tui.addChild(component);
		tui.start();
		for (let frame = 0; frame < 5; frame++) tui.renderNow();
		const state = tui.captureRenderState();
		assert.deepStrictEqual(state.previousLines, ["\x1b[31mstable\x1b[0m"]);
		tui.stop();
	});
});
