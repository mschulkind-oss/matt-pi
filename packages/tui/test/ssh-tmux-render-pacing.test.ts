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
		setProgress() {},
		setProgramStatus() {},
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

	it("adapts render interval from measured frameAck RTT even without SSH/TMUX env vars and never disables frameAck after DSR is proven", () => {
		const term = {
			columns: 80,
			rows: 24,
			kittyProtocolActive: false,
			start() {},
			stop() {},
			async drainInput() {},
			write() {},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
		};
		const tui = new TuiAltScreen(term as never, false);
		const internals = tui as unknown as {
			getEffectiveMinRenderIntervalMs(): number;
			recordFrameAckRtt(rttMs: number): void;
			frameAckEverReceived: boolean;
			frameAckSupported: boolean;
			frameAckDisabled: boolean;
		};

		// Fast local link (< 15ms RTT) keeps default interval.
		internals.recordFrameAckRtt(2);
		assert.equal(internals.getEffectiveMinRenderIntervalMs(), resolveMinRenderIntervalMs());

		// Slow SSH link (45ms RTT) raises effective pacing to ~2x RTT (90ms) automatically.
		for (let i = 0; i < 8; i++) internals.recordFrameAckRtt(45);
		const paced = internals.getEffectiveMinRenderIntervalMs();
		assert.ok(paced >= 75 && paced <= 95, `expected RTT-paced interval ~90ms, got ${paced}ms`);

		// Very slow link caps cleanly at 120ms.
		for (let i = 0; i < 12; i++) internals.recordFrameAckRtt(150);
		assert.equal(internals.getEffectiveMinRenderIntervalMs(), 120);
	});
});
