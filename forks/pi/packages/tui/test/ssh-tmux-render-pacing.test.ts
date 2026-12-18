import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveDefaultLoaderIntervalMs } from "../src/components/loader.ts";
import { Text } from "../src/components/text.ts";
import type { Terminal } from "../src/terminal.ts";
import { resolveMinRenderIntervalMs } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";

function makeStubTerminal(columns = 80, rows = 24): { terminal: Terminal; writes: string[] } {
	const writes: string[] = [];
	const terminal: Terminal = {
		columns,
		rows,
		kittyProtocolActive: false,
		start() {},
		stop() {},
		async drainInput() {},
		write(data: string) {
			writes.push(data);
		},
		moveBy() {},
		hideCursor() {},
		showCursor() {},
		clearLine() {},
		clearFromCursor() {},
		clearScreen() {},
		setTitle() {},
	};
	return { terminal, writes };
}

describe("SSH / tmux render pacing and no-op alt-screen suppression", () => {
	it("adapts MIN_RENDER_INTERVAL_MS for SSH, tmux, and PI_RENDER_INTERVAL_MS overrides", () => {
		assert.equal(resolveMinRenderIntervalMs({}), 16);
		assert.equal(resolveMinRenderIntervalMs({ SSH_CONNECTION: "1 2 3 4" }), 33);
		assert.equal(resolveMinRenderIntervalMs({ SSH_TTY: "/dev/pts/1" }), 33);
		assert.equal(resolveMinRenderIntervalMs({ TMUX: "/tmp/tmux-1000/default,1,0" }), 33);
		assert.equal(
			resolveMinRenderIntervalMs({ SSH_CONNECTION: "1 2 3 4", TMUX: "/tmp/tmux-1000/default,1,0" }),
			50,
		);
		assert.equal(resolveMinRenderIntervalMs({ PI_RENDER_INTERVAL_MS: "25", TMUX: "1", SSH_TTY: "/dev/pts/0" }), 25);
		assert.equal(resolveMinRenderIntervalMs({ PI_RENDER_INTERVAL_MS: "999" }), 250);
	});

	it("slows default loader spinner interval under SSH or tmux", () => {
		assert.equal(resolveDefaultLoaderIntervalMs({}), 80);
		assert.equal(resolveDefaultLoaderIntervalMs({ TMUX: "1" }), 160);
		assert.equal(resolveDefaultLoaderIntervalMs({ SSH_CONNECTION: "1 2 3 4" }), 160);
	});

	it("suppresses no-op alt-screen terminal writes when nothing changed", async () => {
		const { terminal, writes } = makeStubTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("Static line", 0, 0));
		tui.start();
		await new Promise((r) => setTimeout(r, 80));
		const afterInitial = writes.length;
		assert.ok(afterInitial >= 1, "initial frame should be written");

		// Request several renders with identical content — none should emit terminal bytes.
		tui.requestRender();
		await new Promise((r) => setTimeout(r, 80));
		tui.requestRender();
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(writes.length, afterInitial, "no-op renders must not emit terminal writes");

		tui.stop();
	});
});
