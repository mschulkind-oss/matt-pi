import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { Image } from "../src/components/image.ts";
import { Input } from "../src/components/input.ts";
import { Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	deleteKittyImage,
	encodeKitty,
	getMaxKittyImageRows,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import {
	type Component,
	Container,
	CURSOR_MARKER,
	renderFakeCursor,
	stampRenderRevision,
	type TUI,
} from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class InputComponent extends TestComponent {
	renderCount = 0;

	override render(width: number): string[] {
		this.renderCount += 1;
		return super.render(width);
	}

	handleInput(data: string): void {
		this.lines = [data];
	}
}

const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

class BoundedWriteTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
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

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function getCellItalic(terminal: VirtualTerminal, row: number, col: number): number {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell.isItalic();
}

describe("TUI render scheduling", () => {
	it("renders keyboard input without waiting for a throttled frame", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputComponent();
		component.lines = ["initial"];
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		tui.renderNow();
		const renderCountBeforeInput = component.renderCount;

		// Queue a normal throttled render first. Keyboard input should preempt it.
		component.lines = ["pending"];
		tui.requestRender();
		terminal.sendInput("first");
		terminal.sendInput("second");
		terminal.sendInput("typed");
		await new Promise<void>((resolve) => process.nextTick(resolve));

		assert.strictEqual(component.renderCount, renderCountBeforeInput + 1);
		assert.deepStrictEqual(component.lines, ["typed"]);
		tui.stop();
	});

	it("spaces out content frames by twice their median cost", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		// Five 40 ms frames make the interval 80 ms, measured from the start of the last frame.
		assert.ok(frameAt - lastFrameStart >= 75, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("does not space out frames after a single slow frame", async () => {
		// The median of the last five costs is 2 ms; their average would make the interval about 70 ms.
		const { tui, component, lastFrameStart } = startSlowTui([160, 2, 2, 2, 2]);

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 50, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("renders a view change at the minimum interval after expensive frames", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `view frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("lets a view change preempt a content frame waiting for its longer interval", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		await new Promise<void>((resolve) => process.nextTick(resolve));
		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});
});

/** A component whose render takes `costMs` of wall time and records when each render started. */
class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		const end = performance.now() + this.costMs;
		while (performance.now() < end) {}
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

/** Start a TUI whose last frames took `costs` ms each, by default five frames of 40 ms. */
function startSlowTui(costs = [40, 40, 40, 40, 40]): {
	tui: ViewChangeTui;
	component: SlowComponent;
	lastFrameStart: number;
} {
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent();
	component.lines = ["initial"];
	tui.addChild(component);
	tui.start();
	for (const cost of costs) {
		component.costMs = cost;
		tui.renderNow();
	}
	component.costMs = 0;
	return { tui, component, lastFrameStart: component.renderStarts.at(-1)! };
}

async function waitForRenderOf(component: SlowComponent): Promise<number> {
	const count = component.renderStarts.length;
	while (component.renderStarts.length === count) await new Promise((resolve) => setTimeout(resolve, 1));
	return component.renderStarts.at(-1)!;
}

describe("TUI debug logging", () => {
	it("writes redraw logs to the provided directory", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-tui-log-"));
		try {
			await withEnv({ PI_TUI_DEBUG_REDRAW: "1" }, async () => {
				const terminal = new VirtualTerminal(40, 10);
				const tui: TUI = new TuiMainScreen(terminal, undefined, logDir);
				const component = new TestComponent();
				tui.addChild(component);
				component.lines = ["test"];
				tui.start();
				await terminal.waitForRender();

				assert.match(readFileSync(join(logDir, "pi-tui-debug.log"), "utf-8"), /fullRender: first render/);
				tui.stop();
			});
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});
});

describe("TUI bounded render output", () => {
	it("does not write duplicate cursor markers to the terminal", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: terminals may render the payload of a leaked APC marker.
		component.lines = [`\x1b[31m界🙂\x1b[0m${CURSOR_MARKER} world${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("\x1b[31m界🙂\x1b[0m world"), "visible styled text should be preserved");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[5G"), "the first marker should keep the cursor at visible column 4");
	});

	it("does not write cursor markers from other visible or scrollback lines", () => {
		const terminal = new BoundedWriteTerminal();
		terminal.rows = 2;
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: cursor extraction must not leave markers on other rendered lines.
		component.lines = [`offscreen${CURSOR_MARKER}`, `a${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("offscreen"), "full renders should preserve scrollback content");
		assert.ok(output.includes("a"), "full renders should preserve other visible lines");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[10G"), "the bottom visible marker should determine the cursor column");

		terminal.writes.length = 0;
		component.lines = [`offscreen${CURSOR_MARKER}`, `updated${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui.renderNow();
		const update = terminal.writes.join("");
		assert.ok(update.includes("updated"), "the differential render should write the changed line");
		assert.ok(!update.includes(CURSOR_MARKER), "differential writes must not leak internal markers");
	});

	it("splits a large full render without changing its output", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = [kittyLine, kittyLine];
		tui.addChild(component);

		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(
			terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS),
			"each terminal write should stay below the configured limit",
		);
		assert.strictEqual(
			terminal.writes.join(""),
			`\x1b[?2026h${kittyLine}\r\n${kittyLine}\x1b[?2026l`,
			"chunking must preserve the synchronized render output",
		);
	});

	it("splits large differential updates without a full redraw", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["before"];
		tui.renderNow();
		terminal.writes.length = 0;

		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = ["before", kittyLine, kittyLine];
		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS));
		const output = terminal.writes.join("");
		assert.ok(output.startsWith("\x1b[?2026h"));
		assert.ok(output.endsWith("\x1b[?2026l"));
		assert.ok(!output.includes("\x1b[2J"), "the update should stay on the differential render path");
	});
});

describe("TUI OSC 133 markers", () => {
	it("does not write OSC 133 prompt markers to the terminal", () => {
		// Terminals read 133;A as a new shell prompt and drop the OSC 7501 program status.
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["\x1b]133;A\x07prompt", "\x1b]133;B\x07\x1b]133;C\x07output"];
		tui.renderNow();
		component.lines = [...component.lines, "\x1b]133;A\x1b\\reply", "\x1b]133;B\x1b\\\x1b]133;C\x1b\\done"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(!output.includes("\x1b]133;"), "regular mode must not emit OSC 133 markers");
		for (const text of ["prompt", "output", "reply", "done"]) assert.ok(output.includes(text));
	});
});

/** Set each environment variable to `value`, returning a function that restores the previous state. */
function overrideEnv(names: readonly string[], value: string): () => void {
	const previousValues = names.map((name) => [name, process.env[name]] as const);
	for (const name of names) {
		process.env[name] = value;
	}
	return () => {
		for (const [name, previousValue] of previousValues) {
			if (previousValue === undefined) delete process.env[name];
			else process.env[name] = previousValue;
		}
	};
}

describe("TUI crash dump without configured log directory", () => {
	it("writes the crash dump to the OS temp directory instead of a home-directory default", async () => {
		// The TUI falls back to os.tmpdir() when no log directory is configured, so
		// isolate the test by pointing the temp directory at a fresh directory rather
		// than sharing the real one with concurrent test runs. os.tmpdir() reads
		// TMPDIR on POSIX and TEMP/TMP on Windows, so override all three.
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		const crashLogPath = join(crashDir, "pi-tui-crash.log");
		const restoreTmpdirEnv = overrideEnv(["TMPDIR", "TEMP", "TMP"], crashDir);
		try {
			const terminal = new VirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["ok"];
			tui.start();
			await terminal.waitForRender();

			// Width overflow is detected in the differential render path
			component.lines = ["ok", "x".repeat(60)];
			assert.throws(
				() => tui.renderNow(),
				(error: unknown) => {
					assert.ok(error instanceof Error);
					assert.ok(error.message.includes(crashLogPath), `error message should reference ${crashLogPath}`);
					return true;
				},
			);
			assert.match(readFileSync(crashLogPath, "utf-8"), /Terminal width: 40/);
		} finally {
			restoreTmpdirEnv();
			rmSync(crashDir, { recursive: true, force: true });
		}
	});

	// #10585: a full or unwritable temp dir must not replace the width error.
	it("reports the width error when the crash dump cannot be written", async () => {
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		// A regular file where the log directory should be makes the dump fail to write.
		const logDirectory = join(crashDir, "not-a-directory");
		writeFileSync(logDirectory, "");
		try {
			const terminal = new VirtualTerminal(40, 10);
			let terminalStops = 0;
			const stopTerminal = terminal.stop.bind(terminal);
			terminal.stop = () => {
				terminalStops++;
				stopTerminal();
			};
			const tui: TUI = new TuiMainScreen(terminal, false, logDirectory);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["ok"];
			tui.start();
			await terminal.waitForRender();

			component.lines = ["ok", "x".repeat(60)];
			assert.throws(
				() => tui.renderNow(),
				(error: unknown) => {
					assert.ok(error instanceof Error);
					assert.match(error.message, /exceeds terminal width/);
					assert.match(error.message, /Could not write debug log to /);
					return true;
				},
			);
			// The terminal leaves raw mode before the error propagates.
			assert.equal(terminalStops, 1);
		} finally {
			rmSync(crashDir, { recursive: true, force: true });
		}
	});
});

describe("TUI Kitty image cleanup", () => {
	it("clears reserved Kitty image rows before drawing appended image placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(
				writes.includes(`\x1b[2K\r\n\x1b[2K\x1b[1A${imageSequence}\x1b[1B`),
				"reserved rows should be cleared before the image placement is drawn",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[2K`),
				"reserved row clears must not run after the image placement is drawn",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("falls back to full redraw when a Kitty image is taller than the screen", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 2);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			component.lines = ["before", ...image.render(40), "after"];
			tui.requestRender();
			await terminal.waitForRender();

			assert.ok(tui.fullRedraws > redrawsBeforeImage, "an image taller than the screen should force a full redraw");
			assert.ok(terminal.getWrites().includes("\x1b[2J"), "fallback should clear and fully redraw");

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	// #12548
	it("appends Kitty images that scroll the screen without a full redraw", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.strictEqual(tui.fullRedraws, redrawsBeforeImage, "appended image should stay differential");
			assert.ok(!writes.includes("\x1b[2J"), "appended image must not clear the screen");
			assert.ok(!writes.includes("\x1b[3J"), "appended image must not clear the scrollback");
			assert.ok(
				writes.includes(`\x1b[2K\r\n\x1b[2K\r\n\x1b[2K\x1b[2A${imageSequence}\x1b[2B`),
				"reserved rows should scroll into view before the image placement is drawn",
			);

			const viewport = terminal.getViewport();
			assert.strictEqual(viewport[0]?.trim(), "l4");
			assert.strictEqual(viewport[4]?.trim(), "after");

			component.lines = [...component.lines, "more"];
			tui.requestRender();
			await terminal.waitForRender();
			assert.strictEqual(tui.fullRedraws, redrawsBeforeImage, "later output should stay differential");
			assert.strictEqual(terminal.getViewport()[4]?.trim(), "more");

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("reserves Kitty image rows before drawing during full redraws", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(tui.fullRedraws > redrawsBeforeImage, "forced render should be a full redraw");
			assert.ok(
				writes.includes(`\r\n\r\n\x1b[2A${imageSequence}\x1b[2B`),
				"full redraw should reserve visible image rows before drawing the placement",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[0m`),
				"full redraw must not write reserved padding rows after drawing the placement",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("does not use cursor-up placement for Kitty images taller than the viewport", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6 },
				{ widthPx: 60, heightPx: 60 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			assert.ok(imageLines.length > terminal.rows, "test image should exceed the viewport height");

			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes(imageSequence), "image placement should be drawn");
			assert.ok(
				!writes.includes(`\x1b[${imageLines.length - 1}A${imageSequence}`),
				"taller-than-viewport images must keep the #4461 first-row placement path",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("deletes changed image ids before drawing moved placements", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const oldImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 42, moveCursor: false });
		component.lines = ["top", oldImage];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		const newImage = encodeKitty("BBBB", { columns: 2, rows: 1, imageId: 42, moveCursor: false });
		component.lines = [newImage, ""];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(42));
		const drawIndex = writes.indexOf(newImage);
		assert.ok(deleteIndex >= 0, "changed old image should be deleted");
		assert.ok(drawIndex >= 0, "new image should be drawn");
		assert.ok(deleteIndex < drawIndex, "old image must be deleted before the new placement is drawn");

		tui.stop();
	});

	it("redraws image lines when an earlier reserved image row changes", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const image = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 88, moveCursor: false });
		component.lines = ["", image];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["covered", image];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(88));
		const drawIndex = writes.indexOf(image);
		assert.ok(deleteIndex >= 0, "image should be deleted when a reserved row changes");
		assert.ok(drawIndex >= 0, "unchanged image line should be redrawn after deleting the placement");
		assert.ok(deleteIndex < drawIndex, "old placement must be deleted before the image line is redrawn");
		assert.ok(!writes.includes("\x1b[2J"), "reserved row changes should not force a full redraw");

		tui.stop();
	});

	it("deletes previously rendered image ids during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = [encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 77, moveCursor: false })];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["plain text"];
		tui.requestRender(true);
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(77));
		const clearIndex = writes.indexOf("\x1b[2J");
		assert.ok(deleteIndex >= 0, "previous image should be deleted during full redraw");
		assert.ok(clearIndex >= 0, "full redraw should clear the screen");
		assert.ok(deleteIndex < clearIndex, "old image should be deleted before the screen is cleared");

		tui.stop();
	});
});

describe("TUI resize handling", () => {
	it("triggers full re-render when terminal height changes", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.start();
			await terminal.waitForRender();

			const initialRedraws = tui.fullRedraws;

			// Resize height
			terminal.resize(40, 15);
			await terminal.waitForRender();

			// Should have triggered a full redraw
			assert.ok(tui.fullRedraws > initialRedraws, "Height change should trigger full redraw");

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Line 0"), "Content preserved after height change");

			tui.stop();
		});
	});

	it("skips full re-render on height changes in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const initialRedraws = tui.fullRedraws;
			for (const height of [15, 8, 14, 11]) {
				terminal.resize(40, height);
				await terminal.waitForRender();
			}

			assert.strictEqual(tui.fullRedraws, initialRedraws, "Height change should not trigger full redraw");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "Height change should not clear the screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "Height change should not clear scrollback");

			const viewport = terminal.getViewport();
			assert.ok(viewport.join("\n").includes("Line 19"), "Latest content remains visible after resize");

			tui.stop();
		});
	});

	it("triggers full re-render when terminal width changes", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Resize width
		terminal.resize(60, 10);
		await terminal.waitForRender();

		// Should have triggered a full redraw
		assert.ok(tui.fullRedraws > initialRedraws, "Width change should trigger full redraw");

		tui.stop();
	});

	it("coalesces a burst of resize events into one render pass", async () => {
		const terminal = new VirtualTerminal(80, 20);
		const tui: TUI = new TuiMainScreen(terminal);
		let renderCount = 0;
		let version = stampRenderRevision();
		const child: Component = {
			render(width: number): string[] {
				renderCount += 1;
				return [`width=${width}`];
			},
			invalidate(): void {
				version = stampRenderRevision();
			},
			renderVersion(): number {
				return version;
			},
		};
		tui.addChild(child);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(renderCount, 1);

		for (let w = 81; w <= 90; w++) {
			terminal.resize(w, 20);
		}
		await terminal.waitForRender();

		assert.strictEqual(renderCount, 2, "a burst of resize events should render once");
		tui.stop();
	});

	it("renders only the viewport tail on first resize frame of a 7,500-entry transcript and catches up in bounded steps", async () => {
		const mdTheme: MarkdownTheme = {
			heading: (t) => t,
			link: (t) => t,
			linkUrl: (t) => t,
			code: (t) => t,
			codeBlock: (t) => t,
			codeBlockBorder: (t) => t,
			quote: (t) => t,
			quoteBorder: (t) => t,
			hr: (t) => t,
			listBullet: (t) => t,
			bold: (t) => t,
			italic: (t) => t,
			strikethrough: (t) => t,
			underline: (t) => t,
		};

		class CountingMarkdown extends Markdown {
			renderCalls = 0;
			lastWidth = 0;

			override render(width: number): readonly string[] {
				this.renderCalls += 1;
				this.lastWidth = width;
				return super.render(width);
			}
		}

		class HeadlessTerminal implements Terminal {
			columns = 100;
			rows = 40;
			private onResize?: () => void;
			writes = 0;

			start(_onInput: (data: string) => void, onResize: () => void): void {
				this.onResize = onResize;
			}
			stop(): void {
				this.onResize = undefined;
			}
			async drainInput(): Promise<void> {}
			write(): void {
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
			triggerResize(columns: number, rows: number): void {
				this.columns = columns;
				this.rows = rows;
				this.onResize?.();
			}
		}

		const entryCount = 7_500;
		const sampleMd =
			"## Entry\n\nRepresentative paragraph with **inline styles** and enough words to wrap across terminal rows.\n\n- item one\n- item two";
		const terminal = new HeadlessTerminal();
		const tui = new TuiMainScreen(terminal);
		const chat = new Container();
		const entries: CountingMarkdown[] = [];
		for (let i = 0; i < entryCount; i++) {
			const entry = new CountingMarkdown(`${sampleMd} #${i}`, 1, 0, mdTheme);
			entries.push(entry);
			chat.addChild(entry);
		}
		const footer = new Text("editor\nfooter", 0, 0);
		tui.addChild(chat);
		tui.addChild(footer);

		// Initial full render at width 100.
		tui.start();
		tui.renderNow();
		for (const entry of entries) {
			assert.strictEqual(entry.renderCalls, 1);
			entry.renderCalls = 0;
		}

		// Resize to width 120: first frame must render only what the viewport needs.
		terminal.triggerResize(120, 40);
		// Wait for debounce + first frame (until writes increments).
		const writesBeforeResize = terminal.writes;
		while (terminal.writes === writesBeforeResize) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}

		const firstFrameRerenders = entries.filter((entry) => entry.renderCalls > 0).length;
		assert.ok(
			firstFrameRerenders > 0 && firstFrameRerenders <= 40,
			`expected first-frame child re-renders to be bounded by viewport (<= 40), got ${firstFrameRerenders}`,
		);
		assert.strictEqual(entries[entryCount - 1]!.lastWidth, 120, "tail entry rendered at new width");
		assert.strictEqual(tui.hasPendingResizeRender, true, "older entries remain pending for bounded catch-up");

		// Wait for bounded catch-up steps to complete.
		while (tui.hasPendingResizeRender) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
		// Let the final requestRender() flush.
		await new Promise<void>((resolve) => setTimeout(resolve, 30));

		for (let i = 0; i < entryCount; i++) {
			assert.strictEqual(entries[i]!.renderCalls, 1, `entry ${i} re-rendered exactly once across catch-up`);
			assert.strictEqual(entries[i]!.lastWidth, 120, `entry ${i} at new width`);
		}

		// Verify final rendered transcript equals a full re-render at the new width.
		const referenceChat = new Container();
		for (let i = 0; i < entryCount; i++) {
			referenceChat.addChild(new Markdown(`${sampleMd} #${i}`, 1, 0, mdTheme));
		}
		const reference = [...referenceChat.render(120), ...new Text("editor\nfooter", 0, 0).render(120)];
		assert.deepStrictEqual(tui.render(120), reference);

		tui.stop();
	});

	it("matches a full re-render after narrowing width with bounded catch-up", async () => {
		const terminal = new VirtualTerminal(120, 20);
		const tui = new TuiMainScreen(terminal);
		const chat = new Container();
		const entries: Text[] = [];
		for (let i = 0; i < 400; i++) {
			const entry = new Text(`Entry ${i}: `.padEnd(100, "x"), 0, 0);
			entries.push(entry);
			chat.addChild(entry);
		}
		tui.addChild(chat);
		tui.start();
		await terminal.waitForRender();

		terminal.resize(60, 20);
		await terminal.waitForRender();
		while (tui.hasPendingResizeRender) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
		await terminal.waitForRender();

		const reference = new Container();
		for (let i = 0; i < 400; i++) {
			reference.addChild(new Text(`Entry ${i}: `.padEnd(100, "x"), 0, 0));
		}
		assert.deepStrictEqual(tui.render(60), reference.render(60));
		tui.stop();
	});

	it("bounds first-frame strip, cursor-scan, and emitted lines on a 7,500-entry resize and matches full render after catch-up", async () => {
		class RecordingResizeTerminal implements Terminal {
			columns = 100;
			rows = 40;
			private onResize?: () => void;
			writes: string[] = [];
			onWrite?: () => void;

			start(_onInput: (data: string) => void, onResize: () => void): void {
				this.onResize = onResize;
			}
			stop(): void {
				this.onResize = undefined;
			}
			async drainInput(): Promise<void> {}
			write(data: string): void {
				this.writes.push(data);
				this.onWrite?.();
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
			triggerResize(columns: number, rows: number): void {
				this.columns = columns;
				this.rows = rows;
				this.onResize?.();
			}
		}

		const mdTheme: MarkdownTheme = {
			heading: (t) => t,
			link: (t) => t,
			linkUrl: (t) => t,
			code: (t) => t,
			codeBlock: (t) => t,
			codeBlockBorder: (t) => t,
			quote: (t) => t,
			quoteBorder: (t) => t,
			hr: (t) => t,
			listBullet: (t) => t,
			bold: (t) => t,
			italic: (t) => t,
			strikethrough: (t) => t,
			underline: (t) => t,
		};

		const entryCount = 7_500;
		const sampleMd =
			"## Entry\n\nRepresentative paragraph with **inline styles** and enough words to wrap across terminal rows.\n\n- item one\n- item two";
		const terminal = new RecordingResizeTerminal();
		const tui = new CountingTuiMainScreen(terminal);
		const chat = new Container();
		for (let i = 0; i < entryCount; i++) {
			chat.addChild(new Markdown(`${sampleMd} #${i}`, 1, 0, mdTheme));
		}
		const footer = new Text("editor\nfooter", 0, 0);
		tui.addChild(chat);
		tui.addChild(footer);

		tui.start();
		tui.renderNow();

		// First resize frame must strip, cursor-scan, and emit only the viewport tail.
		tui.resetCounters();
		terminal.writes = [];
		terminal.triggerResize(120, 40);
		while (terminal.writes.length === 0) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}

		assert.ok(
			tui.osc133LinesProcessed > 0 && tui.osc133LinesProcessed <= 40,
			`expected first resize frame OSC 133 strip count <= 40, got ${tui.osc133LinesProcessed}`,
		);
		assert.ok(
			tui.fakeCursorLinesScanned > 0 && tui.fakeCursorLinesScanned <= 40,
			`expected first resize frame fake-cursor scan count <= 40, got ${tui.fakeCursorLinesScanned}`,
		);
		assert.ok(
			tui.linesEmitted > 0 && tui.linesEmitted <= 40,
			`expected first resize frame emitted line count <= 40, got ${tui.linesEmitted}`,
		);
		assert.strictEqual(tui.hasPendingResizeRender, true);

		// Wait for bounded catch-up and scrollback replay to finish.
		const replayStartWrite = terminal.writes.length;
		while (tui.hasPendingResizeRender) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}

		// Every replay step emits at most the fixed step bound, not the full transcript length.
		for (let i = replayStartWrite; i < terminal.writes.length; i++) {
			const stepLines = terminal.writes[i]!.split("\r\n").length;
			assert.ok(stepLines <= 2048, `expected catch-up replay step ${i} to emit <= 2048 lines, got ${stepLines}`);
		}

		// Terminal output from the final clear-and-replay must equal a fresh full render at width 120.
		const normalizeSyncOutput = (raw: string): string => {
			const clearSeq = "\x1b[2J\x1b[H\x1b[3J";
			const lastClear = raw.lastIndexOf(clearSeq);
			const fromClear = lastClear === -1 ? raw : raw.slice(lastClear);
			return fromClear.replaceAll("\x1b[?2026h", "").replaceAll("\x1b[?2026l", "");
		};

		const refTerminal = new RecordingResizeTerminal();
		refTerminal.columns = 120;
		refTerminal.rows = 40;
		const refTui = new TuiMainScreen(refTerminal);
		const refChat = new Container();
		for (let i = 0; i < entryCount; i++) {
			refChat.addChild(new Markdown(`${sampleMd} #${i}`, 1, 0, mdTheme));
		}
		refTui.addChild(refChat);
		refTui.addChild(new Text("editor\nfooter", 0, 0));
		refTui.start();
		refTui.renderNow();

		const resizedOutput = normalizeSyncOutput(terminal.writes.join(""));
		const fullOutput = normalizeSyncOutput(refTerminal.writes.join(""));
		assert.strictEqual(resizedOutput, `\x1b[2J\x1b[H\x1b[3J${fullOutput}`);

		tui.stop();
		refTui.stop();
	});

	it("bounds first-frame strip, cursor-scan, and emitted lines on a 7,500-entry return resize when older rows are already cached at the target width", async () => {
		class RecordingResizeTerminal implements Terminal {
			columns = 100;
			rows = 40;
			private onResize?: () => void;
			writes: string[] = [];
			onWrite?: () => void;

			start(_onInput: (data: string) => void, onResize: () => void): void {
				this.onResize = onResize;
			}
			stop(): void {
				this.onResize = undefined;
			}
			async drainInput(): Promise<void> {}
			write(data: string): void {
				this.writes.push(data);
				this.onWrite?.();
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
			triggerResize(columns: number, rows: number): void {
				this.columns = columns;
				this.rows = rows;
				this.onResize?.();
			}
		}

		const mdTheme: MarkdownTheme = {
			heading: (t) => t,
			link: (t) => t,
			linkUrl: (t) => t,
			code: (t) => t,
			codeBlock: (t) => t,
			codeBlockBorder: (t) => t,
			quote: (t) => t,
			quoteBorder: (t) => t,
			hr: (t) => t,
			listBullet: (t) => t,
			bold: (t) => t,
			italic: (t) => t,
			strikethrough: (t) => t,
			underline: (t) => t,
		};

		const entryCount = 7_500;
		const sampleMd =
			"## Entry\n\nRepresentative paragraph with **inline styles** and enough words to wrap across terminal rows.\n\n- item one\n- item two";
		const terminal = new RecordingResizeTerminal();
		const tui = new CountingTuiMainScreen(terminal);
		const chat = new Container();
		for (let i = 0; i < entryCount; i++) {
			chat.addChild(new Markdown(`${sampleMd} #${i}`, 1, 0, mdTheme));
		}
		const footer = new Text("editor\nfooter", 0, 0);
		tui.addChild(chat);
		tui.addChild(footer);

		tui.start();
		tui.renderNow();

		// Resize 100 -> 120 and wait for the first frame only, leaving older entries cached at width 100.
		terminal.writes = [];
		terminal.triggerResize(120, 40);
		while (terminal.writes.length === 0) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}
		assert.strictEqual(tui.hasPendingResizeRender, true);

		// Resize 120 -> 100: older entries are already cached at width 100, but the first frame must still be bounded.
		// Capture counters synchronously on the first write before any catch-up replay batch runs.
		tui.resetCounters();
		terminal.writes = [];
		let firstFrameCounters:
			| {
					osc133LinesProcessed: number;
					fakeCursorLinesScanned: number;
					linesEmitted: number;
			  }
			| undefined;
		terminal.onWrite = () => {
			terminal.onWrite = undefined;
			firstFrameCounters = {
				osc133LinesProcessed: tui.osc133LinesProcessed,
				fakeCursorLinesScanned: tui.fakeCursorLinesScanned,
				linesEmitted: tui.linesEmitted,
			};
		};
		terminal.triggerResize(100, 40);
		while (!firstFrameCounters) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}

		assert.ok(
			firstFrameCounters.osc133LinesProcessed > 0 && firstFrameCounters.osc133LinesProcessed <= 40,
			`expected return resize first frame OSC 133 strip count <= 40, got ${firstFrameCounters.osc133LinesProcessed}`,
		);
		assert.ok(
			firstFrameCounters.fakeCursorLinesScanned > 0 && firstFrameCounters.fakeCursorLinesScanned <= 40,
			`expected return resize first frame fake-cursor scan count <= 40, got ${firstFrameCounters.fakeCursorLinesScanned}`,
		);
		assert.ok(
			firstFrameCounters.linesEmitted > 0 && firstFrameCounters.linesEmitted <= 40,
			`expected return resize first frame emitted line count <= 40, got ${firstFrameCounters.linesEmitted}`,
		);

		const replayStartWrite = terminal.writes.length;
		while (tui.hasPendingResizeRender) {
			await new Promise<void>((resolve) => setTimeout(resolve, 5));
		}

		for (let i = replayStartWrite; i < terminal.writes.length; i++) {
			const stepLines = terminal.writes[i]!.split("\r\n").length;
			assert.ok(stepLines <= 2048, `expected catch-up replay step ${i} to emit <= 2048 lines, got ${stepLines}`);
		}

		const normalizeSyncOutput = (raw: string): string => {
			const clearSeq = "\x1b[2J\x1b[H\x1b[3J";
			const lastClear = raw.lastIndexOf(clearSeq);
			const fromClear = lastClear === -1 ? raw : raw.slice(lastClear);
			return fromClear.replaceAll("\x1b[?2026h", "").replaceAll("\x1b[?2026l", "");
		};

		const refTerminal = new RecordingResizeTerminal();
		refTerminal.columns = 100;
		refTerminal.rows = 40;
		const refTui = new TuiMainScreen(refTerminal);
		const refChat = new Container();
		for (let i = 0; i < entryCount; i++) {
			refChat.addChild(new Markdown(`${sampleMd} #${i}`, 1, 0, mdTheme));
		}
		refTui.addChild(refChat);
		refTui.addChild(new Text("editor\nfooter", 0, 0));
		refTui.start();
		refTui.renderNow();

		const resizedOutput = normalizeSyncOutput(terminal.writes.join(""));
		const fullOutput = normalizeSyncOutput(refTerminal.writes.join(""));
		assert.strictEqual(resizedOutput, `\x1b[2J\x1b[H\x1b[3J${fullOutput}`);

		tui.stop();
		refTui.stop();
	});
});

describe("TUI content shrinkage", () => {
	it("clears empty rows when content shrinks significantly", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		// Start with many lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Shrink to fewer lines
		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		// Should have triggered a full redraw to clear empty rows
		assert.ok(tui.fullRedraws > initialRedraws, "Content shrinkage should trigger full redraw");

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "First line preserved");
		assert.ok(viewport[1]?.includes("Line 1"), "Second line preserved");
		// Lines below should be empty (cleared)
		assert.strictEqual(viewport[2]?.trim(), "", "Line 2 should be cleared");
		assert.strictEqual(viewport[3]?.trim(), "", "Line 3 should be cleared");

		tui.stop();
	});

	it("handles shrink to single line", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to single line
		component.lines = ["Only line"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Only line"), "Single line rendered");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});

	it("handles shrink to empty", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// All lines should be empty
		assert.strictEqual(viewport[0]?.trim(), "", "Line 0 should be cleared");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});
});

describe("TUI differential rendering", () => {
	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render: 5 identical lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to 3 lines, all identical to before (no content changes in remaining lines)
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		// cursorRow should be 2 (last line of new content)
		// Verify by doing another render with a change on line 1
		component.lines = ["Line 0", "CHANGED", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// Line 1 should show "CHANGED", proving cursor tracking was correct
		assert.ok(viewport[1]?.includes("CHANGED"), `Expected "CHANGED" on line 1, got: ${viewport[1]}`);

		tui.stop();
	});

	it("renders correctly when only a middle line changes (spinner case)", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render
		component.lines = ["Header", "Working...", "Footer"];
		tui.start();
		await terminal.waitForRender();

		// Simulate spinner animation - only middle line changes
		const spinnerFrames = ["|", "/", "-", "\\"];
		for (const frame of spinnerFrames) {
			component.lines = ["Header", `Working ${frame}`, "Footer"];
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Header"), `Header preserved: ${viewport[0]}`);
			assert.ok(viewport[1]?.includes(`Working ${frame}`), `Spinner updated: ${viewport[1]}`);
			assert.ok(viewport[2]?.includes("Footer"), `Footer preserved: ${viewport[2]}`);
		}

		tui.stop();
	});

	it("resets styles after each rendered line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["\x1b[3mItalic", "Plain"];
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(getCellItalic(terminal, 1, 0), 0);
		tui.stop();
	});

	it("renders correctly when first line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only first line
		component.lines = ["CHANGED", "Line 1", "Line 2", "Line 3"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("CHANGED"), `First line changed: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("Line 3"), `Line 3 preserved: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when last line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only last line
		component.lines = ["Line 0", "Line 1", "Line 2", "CHANGED"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED"), `Last line changed: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when multiple non-adjacent lines change", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Change lines 1 and 3, keep 0, 2, 4 the same
		component.lines = ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("CHANGED 1"), `Line 1 changed: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED 3"), `Line 3 changed: ${viewport[3]}`);
		assert.ok(viewport[4]?.includes("Line 4"), `Line 4 preserved: ${viewport[4]}`);

		tui.stop();
	});

	it("handles transition from content to empty and back to content", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Start with content
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "Initial content rendered");

		// Clear to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		// Add content back - this should work correctly even after empty state
		component.lines = ["New Line 0", "New Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("New Line 0"), `New content rendered: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("New Line 1"), `New content line 1: ${viewport[1]}`);

		tui.stop();
	});

	it("full re-renders when deleted lines move the viewport upward", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should trigger a full redraw");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);

		tui.stop();
	});

	it("appends after a shrink without another full redraw once the viewport is reset", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 8 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should reset the viewport with a full redraw");
		const redrawsAfterShrink = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsAfterShrink, "Append should stay on the differential path");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);

		tui.stop();
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		const longChat = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const shortChat = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		const selectorLines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);

		chat.lines = longChat;
		editor.lines = editorLines;
		tui.start();
		await terminal.waitForRender();

		editor.lines = selectorLines;
		tui.requestRender();
		await terminal.waitForRender();

		editor.lines = editorLines;
		tui.requestRender();
		await terminal.waitForRender();

		const redrawsBeforeSwitch = tui.fullRedraws;
		chat.lines = shortChat;
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBeforeSwitch, "Branch switch should trigger a full redraw");

		const viewport = terminal.getViewport();
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Chat 12"), `Stale "Chat 12" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 13"), `Stale "Chat 13" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 14"), `Stale "Chat 14" at viewport row ${i}`);
		}

		assert.deepStrictEqual(viewport, [
			"Chat 5",
			"Chat 6",
			"Chat 7",
			"Chat 8",
			"Chat 9",
			"Chat 10",
			"Chat 11",
			"Editor 0",
			"Editor 1",
			"Editor 2",
		]);

		tui.stop();
	});
});

/** Counts text normalization and output encoding at the emission boundary. */
class PreparedLineCountingTuiMainScreen extends TuiMainScreen {
	preparedLines = 0;
	emittedLines = 0;

	resetCounters(): void {
		this.preparedLines = 0;
		this.emittedLines = 0;
	}

	protected override prepareTextLine(line: string): string {
		this.preparedLines += 1;
		return super.prepareTextLine(line);
	}

	protected override outputLine(line: string): string {
		this.emittedLines += 1;
		return super.outputLine(line);
	}
}

// #6665: a frame must not process every transcript line again.
describe("TUI line reuse", () => {
	it("normalizes exactly the emitted text rows, including an offscreen-triggered full redraw", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new PreparedLineCountingTuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.preparedLines, 30);
		assert.strictEqual(tui.emittedLines, 30);
		tui.resetCounters();
		component.lines = [...component.lines.slice(0, 29), "Status"];
		tui.requestRender();
		await terminal.waitForRender();
		// Normalization now happens on emission, not during the former bottom-screen preparation pass.
		assert.strictEqual(tui.preparedLines, 1);
		assert.strictEqual(tui.emittedLines, 1);
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Status"]);

		tui.resetCounters();
		tui.renderNow();
		assert.strictEqual(tui.preparedLines, 0);
		assert.strictEqual(tui.emittedLines, 0);

		// A changed line above the screen requires replaying all rows, each normalized once on emission.
		tui.resetCounters();
		terminal.clearWrites();
		component.lines = ["Changed 0", ...component.lines.slice(1)];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.preparedLines, 30);
		assert.strictEqual(tui.emittedLines, 30);
		assert.ok(terminal.getWrites().includes("Changed 0"));

		tui.stop();
	});

	it("clears a removed trailing empty line and appends after it", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["top", "a", ""];
		tui.start();
		await terminal.waitForRender();

		// The removed row stores "" (lines are kept without their reset), so it must still count as changed.
		terminal.clearWrites();
		component.lines = ["top", "a"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the removed row is cleared");
		component.lines = ["top", "a", "b"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["top", "a", "b", "", ""]);

		tui.stop();
	});

	it("commits removal of cached empty suffix rows before the next append", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		const prefix = new TestComponent();
		prefix.lines = ["top", "a"];
		const suffix = new TestComponent();
		suffix.lines = ["", ""];
		tui.addChild(prefix);
		tui.addChild(suffix);
		tui.start();
		tui.renderNow();
		terminal.clearWrites();

		tui.removeChild(suffix);
		tui.renderNow();
		assert.deepStrictEqual(tui.captureRenderState().previousLines, ["top", "a"]);
		assert.strictEqual(terminal.getWrites().split("\x1b[2K").length - 1, 2);
		assert.ok(!terminal.getWrites().includes("\x1b[2J"), "empty suffix removal stays differential");

		suffix.lines = ["b"];
		tui.addChild(suffix);
		tui.renderNow();
		await terminal.flush();
		assert.deepStrictEqual(terminal.getViewport(), ["top", "a", "b", "", ""]);
		tui.stop();
	});

	it("resolves fake cursors above the screen again when the hardware cursor setting changes", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		const filler = new TestComponent();
		filler.lines = Array.from({ length: 10 }, (_, i) => `Line ${i}`);
		tui.addChild(input);
		tui.addChild(filler);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> abc"), "the input row is drawn again without its fake cursor");
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));

		tui.stop();
	});

	it("restores the rows an overlay covered once it closes", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const overlay = new TestComponent();
		overlay.lines = ["OVERLAY"];
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("OVERLAY"));

		handle.hide();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Line 29"]);

		tui.stop();
	});

	it("draws an image above the screen again after an overlay that registered a taller image hid it", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		// The image starts above the screen and reaches its first row. Its rows are not registered yet, so the
		// tallest registered image does not yet cover the distance from its line to the screen.
		const reach = getMaxKittyImageRows() + 3;
		const image = encodeKitty("AAAA", { columns: 2, rows: reach, imageId: 93, moveCursor: false });
		const filler = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		const imageRow = filler.length - 5 - (reach - 1);
		component.lines = [...filler.slice(0, imageRow), image, ...filler.slice(imageRow + 1)];
		tui.start();
		await terminal.waitForRender();

		// Rendering the overlay registers an image as tall as the reach, so the overlay hides the image.
		const overlay: Component = {
			render: () => {
				registerKittyImageMetadata({ imageId: 94, columns: 2, rows: reach, widthPx: 20, heightPx: 20 });
				return ["OVERLAY"];
			},
			invalidate: () => {},
		};
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();

		terminal.clearWrites();
		handle.hide();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(image), "the image line is drawn again once the overlay closes");

		tui.stop();
	});

	it("redraws former image rows after restoring render state, also when they became empty", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const first = new TuiMainScreen(terminal);
		const component = new TestComponent();
		first.addChild(component);
		component.lines = ["top", encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 95, moveCursor: false })];
		first.start();
		await terminal.waitForRender();
		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });

		const second = new TuiMainScreen(terminal);
		second.addChild(component);
		second.restoreRenderState(state);
		component.lines = ["top", ""];
		terminal.clearWrites();
		second.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the former image row is cleared");

		second.stop();
	});

	it("redraws an unchanged restored image once without invalidating unchanged text rows", () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const component = new TestComponent();
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 96, moveCursor: false });
		component.lines = ["stable text", image];
		const first = new TuiMainScreen(terminal);
		first.addChild(component);
		first.start();
		first.renderNow();
		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });

		const second = new TuiMainScreen(terminal);
		second.addChild(component);
		second.restoreRenderState(state);
		terminal.clearWrites();
		second.start();
		second.renderNow();
		assert.ok(terminal.getWrites().includes(image), "restored image placement must be recreated");
		assert.ok(!terminal.getWrites().includes("stable text"), "unchanged text is not replayed");
		assert.ok(!terminal.getWrites().includes("\x1b[2J"), "restoration stays differential");
		terminal.clearWrites();
		second.renderNow();
		assert.ok(!terminal.getWrites().includes(image), "the image is reused after its first restored frame");
		second.stop();
	});

	it("deletes images of reused rows above the screen during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 91, moveCursor: false });
		const lines = [image, ...Array.from({ length: 10 }, (_, i) => `Line ${i}`)];
		component.lines = lines;
		tui.start();
		await terminal.waitForRender();
		component.lines = [...lines.slice(0, 10), "Status"];
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		terminal.resize(50, 5);
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(deleteKittyImage(91)));

		tui.stop();
	});
});

describe("TUI fake cursor", () => {
	it("draws the focused fake cursor in reverse video and omits it when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(!terminal.getWrites().includes("\x1b_pi:"));

		tui.stop();
	});

	it("keeps the fake cursor of an unfocused input when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));
		tui.stop();
	});

	it("omits the focused fake cursor when truncation dropped its end marker", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const base = new TestComponent();
		base.lines = [sliceByColumn(`ab${CURSOR_MARKER}${renderFakeCursor("c")}def`, 0, 3, true)];
		tui.addChild(base);
		tui.start();
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(terminal.getWrites().endsWith("\x1b[3G"));
		tui.stop();
	});

	it("keeps the cursor when an overlay ends directly left of it", async () => {
		for (const showHardwareCursor of [false, true]) {
			const terminal = new LoggingVirtualTerminal(20, 5);
			const tui: TUI = new TuiMainScreen(terminal, showHardwareCursor);
			const base = new TestComponent();
			base.lines = [`abc${CURSOR_MARKER}${renderFakeCursor("d")}ef`];
			tui.addChild(base);
			const overlay = new TestComponent();
			overlay.lines = ["XXX"];
			tui.showOverlay(overlay, { row: 0, col: 0, width: 3 });
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes("XXX"));
			assert.strictEqual(writes.includes("\x1b[7md"), !showHardwareCursor);
			// The hardware cursor is positioned at column 4 in both modes
			assert.ok(writes.endsWith("\x1b[4G"));
			tui.stop();
		}
	});
});

const testMdTheme: MarkdownTheme = {
	heading: (t) => t,
	link: (t) => t,
	linkUrl: (t) => t,
	code: (t) => t,
	codeBlock: (t) => t,
	codeBlockBorder: (t) => t,
	quote: (t) => t,
	quoteBorder: (t) => t,
	hr: (t) => t,
	listBullet: (t) => t,
	bold: (t) => t,
	italic: (t) => t,
	strikethrough: (t) => t,
	underline: (t) => t,
};

class CountingTuiMainScreen extends TuiMainScreen {
	osc133LinesProcessed = 0;
	fakeCursorLinesScanned = 0;
	diffLinesCompared = 0;
	linesEmitted = 0;

	resetCounters(): void {
		this.osc133LinesProcessed = 0;
		this.fakeCursorLinesScanned = 0;
		this.diffLinesCompared = 0;
		this.linesEmitted = 0;
	}

	protected override stripOsc133Lines(lines: readonly string[]): string[] {
		this.osc133LinesProcessed += lines.length;
		return super.stripOsc133Lines(lines);
	}

	protected override resolveFakeCursors(lines: readonly string[]): string[] {
		this.fakeCursorLinesScanned += lines.length;
		return super.resolveFakeCursors(lines);
	}

	protected override outputLine(line: string): string {
		this.linesEmitted += 1;
		return super.outputLine(line);
	}

	protected override findChangedLineRange(
		startIndex: number,
		totalLines: number,
		getNewLine: (index: number) => string,
	): { firstChanged: number; lastChanged: number } {
		let count = 0;
		const result = super.findChangedLineRange(startIndex, totalLines, (index) => {
			count += 1;
			return getNewLine(index);
		});
		this.diffLinesCompared += count;
		return result;
	}
}

class NullTerminal implements Terminal {
	columns = 100;
	rows = 40;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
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

describe("TUI unchanged leading prefix cache", () => {
	it("skips OSC 133 strip, fake-cursor scan, and line diff for unchanged leading children across a 7,500-entry cached transcript", async () => {
		const tui = new CountingTuiMainScreen(new NullTerminal());
		const chat = new Container();
		const sampleMd = "## Entry\n\nParagraph with **bold** and `code`.\n\n- one\n- two";
		for (let i = 0; i < 7500; i++) {
			chat.addChild(new Markdown(`${sampleMd}\n\n#${i}`, 1, 0, testMdTheme));
		}
		const tail = new TestComponent();
		tail.lines = ["\x1b]133;A\x07> prompt", `body ${CURSOR_MARKER}${renderFakeCursor("x")}end`, "footer"];
		tui.addChild(chat);
		tui.addChild(tail);
		tui.start();
		tui.renderNow();

		// Initial render processes the full transcript.
		assert.ok(tui.osc133LinesProcessed > 7500);
		assert.ok(tui.fakeCursorLinesScanned > 7500);

		// Mutate only the 3-line tail and redraw.
		tui.resetCounters();
		tail.lines = ["\x1b]133;A\x07> prompt", `body y${CURSOR_MARKER}${renderFakeCursor("x")}end`, "footer"];
		tui.renderNow();

		assert.strictEqual(tui.osc133LinesProcessed, 3);
		assert.strictEqual(tui.fakeCursorLinesScanned, 3);
		assert.strictEqual(tui.diffLinesCompared, 3);

		// Redraw with no changes at all: no OSC 133 strip or fake-cursor scan, diff bounded by cursor row.
		tui.resetCounters();
		tui.renderNow();
		assert.strictEqual(tui.osc133LinesProcessed, 0);
		assert.strictEqual(tui.fakeCursorLinesScanned, 0);
		assert.ok(tui.diffLinesCompared <= 2);

		tui.stop();
	});

	it("keeps unchanged transcript prefix when streaming a token into the last Markdown child of a nested Container", async () => {
		const tui = new CountingTuiMainScreen(new NullTerminal());
		const chat = new Container();
		const nested = new Container();
		const sampleMd = "## Entry\n\nParagraph with **bold** and `code`.\n\n- one\n- two";
		for (let i = 0; i < 7500; i++) {
			chat.addChild(new Markdown(`${sampleMd}\n\n#${i}`, 1, 0, testMdTheme));
		}
		const live = new Markdown("Streaming response:", 1, 0, testMdTheme);
		nested.addChild(live);
		chat.addChild(nested);
		tui.addChild(chat);
		tui.start();
		tui.renderNow();

		assert.ok(tui.osc133LinesProcessed > 7500);
		assert.ok(tui.fakeCursorLinesScanned > 7500);

		tui.resetCounters();
		live.setText("Streaming response: token");
		tui.renderNow();

		const liveLines = live.render(100).length;
		assert.strictEqual(tui.osc133LinesProcessed, liveLines);
		assert.strictEqual(tui.fakeCursorLinesScanned, liveLines);
		assert.strictEqual(tui.diffLinesCompared, liveLines);
		tui.stop();

		// Verify rendered output for the streamed frame is byte-identical to an uncached full render.
		class UncachedWrapper implements Component {
			private readonly inner: Component;
			constructor(inner: Component) {
				this.inner = inner;
			}
			invalidate(): void {
				this.inner.invalidate();
			}
			render(width: number): readonly string[] {
				return [...this.inner.render(width)];
			}
		}

		const cachedTerm = new LoggingVirtualTerminal(80, 12);
		const uncachedTerm = new LoggingVirtualTerminal(80, 12);
		const cachedTui = new TuiMainScreen(cachedTerm);
		const uncachedTui = new TuiMainScreen(uncachedTerm);

		const cachedChat = new Container();
		const cachedNested = new Container();
		const uncachedChat = new Container();
		const uncachedNested = new Container();
		for (let i = 0; i < 20; i++) {
			cachedChat.addChild(new Markdown(`Item ${i}: **cached** text`, 1, 0, testMdTheme));
			uncachedChat.addChild(new Markdown(`Item ${i}: **cached** text`, 1, 0, testMdTheme));
		}
		const cachedLive = new Markdown("Streaming response:", 1, 0, testMdTheme);
		const uncachedLive = new Markdown("Streaming response:", 1, 0, testMdTheme);
		cachedNested.addChild(cachedLive);
		uncachedNested.addChild(uncachedLive);
		cachedChat.addChild(cachedNested);
		uncachedChat.addChild(uncachedNested);

		cachedTui.addChild(cachedChat);
		uncachedTui.addChild(new UncachedWrapper(uncachedChat));

		cachedTui.start();
		uncachedTui.start();
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites());

		cachedTerm.clearWrites();
		uncachedTerm.clearWrites();
		cachedLive.setText("Streaming response: token");
		uncachedLive.setText("Streaming response: token");
		cachedTui.requestRender();
		uncachedTui.requestRender();
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites());

		cachedTui.stop();
		uncachedTui.stop();
	});

	it("produces byte-identical terminal output for changed frames compared to uncached full processing", async () => {
		const mdTheme: MarkdownTheme = {
			heading: (t) => t,
			link: (t) => t,
			linkUrl: (t) => t,
			code: (t) => t,
			codeBlock: (t) => t,
			codeBlockBorder: (t) => t,
			quote: (t) => t,
			quoteBorder: (t) => t,
			hr: (t) => t,
			listBullet: (t) => t,
			bold: (t) => t,
			italic: (t) => t,
			strikethrough: (t) => t,
			underline: (t) => t,
		};

		class UncachedWrapper implements Component {
			private readonly inner: Component;
			constructor(inner: Component) {
				this.inner = inner;
			}
			invalidate(): void {
				this.inner.invalidate();
			}
			render(width: number): readonly string[] {
				// Return a fresh array on every frame so TuiMainScreen cannot reuse its slice cache.
				return [...this.inner.render(width)];
			}
		}

		const cachedTerm = new LoggingVirtualTerminal(80, 12);
		const uncachedTerm = new LoggingVirtualTerminal(80, 12);
		const cachedTui = new TuiMainScreen(cachedTerm);
		const uncachedTui = new TuiMainScreen(uncachedTerm);

		const cachedChat = new Container();
		const uncachedChat = new Container();
		for (let i = 0; i < 20; i++) {
			cachedChat.addChild(new Markdown(`Item ${i}: **cached** text`, 1, 0, mdTheme));
			uncachedChat.addChild(new Markdown(`Item ${i}: **cached** text`, 1, 0, mdTheme));
		}

		const cachedTail = new TestComponent();
		const uncachedTail = new TestComponent();
		const initialTail = ["\x1b]133;A\x07> line 1", `> ${CURSOR_MARKER}${renderFakeCursor("a")}bc`, "status"];
		cachedTail.lines = [...initialTail];
		uncachedTail.lines = [...initialTail];

		cachedTui.addChild(cachedChat);
		cachedTui.addChild(cachedTail);
		uncachedTui.addChild(new UncachedWrapper(uncachedChat));
		uncachedTui.addChild(uncachedTail);

		cachedTui.start();
		uncachedTui.start();
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites());

		const assertFrameIdentical = async (label: string): Promise<void> => {
			cachedTerm.clearWrites();
			uncachedTerm.clearWrites();
			cachedTui.requestRender();
			uncachedTui.requestRender();
			await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
			assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites(), label);
		};

		// 1. Edit tail
		const editedTail = ["\x1b]133;A\x07> line 1", `> a${CURSOR_MARKER}${renderFakeCursor("b")}c`, "status updated"];
		cachedTail.lines = [...editedTail];
		uncachedTail.lines = [...editedTail];
		await assertFrameIdentical("tail edit");

		// 2. Append tail line
		const appendedTail = [...editedTail, "extra line"];
		cachedTail.lines = [...appendedTail];
		uncachedTail.lines = [...appendedTail];
		await assertFrameIdentical("tail append");

		// 3. Shrink tail line
		const shrunkTail = [editedTail[0]!, editedTail[1]!];
		cachedTail.lines = [...shrunkTail];
		uncachedTail.lines = [...shrunkTail];
		await assertFrameIdentical("tail shrink");

		// 4. Toggle showHardwareCursor
		cachedTerm.clearWrites();
		uncachedTerm.clearWrites();
		cachedTui.setShowHardwareCursor(true);
		uncachedTui.setShowHardwareCursor(true);
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites(), "showHardwareCursor toggle");

		// 5. Show overlay, then hide overlay, then edit tail again
		const cachedOverlay = new TestComponent();
		cachedOverlay.lines = ["OVERLAY"];
		const uncachedOverlay = new TestComponent();
		uncachedOverlay.lines = ["OVERLAY"];
		cachedTerm.clearWrites();
		uncachedTerm.clearWrites();
		const cachedHandle = cachedTui.showOverlay(cachedOverlay, { row: 1, col: 2, width: 7 });
		const uncachedHandle = uncachedTui.showOverlay(uncachedOverlay, { row: 1, col: 2, width: 7 });
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites(), "overlay shown");

		cachedTerm.clearWrites();
		uncachedTerm.clearWrites();
		cachedHandle.hide();
		uncachedHandle.hide();
		await Promise.all([cachedTerm.waitForRender(), uncachedTerm.waitForRender()]);
		assert.strictEqual(cachedTerm.getWrites(), uncachedTerm.getWrites(), "overlay hidden");

		const postOverlayTail = ["\x1b]133;A\x07> line 1", `> ab${CURSOR_MARKER}${renderFakeCursor("c")}`];
		cachedTail.lines = [...postOverlayTail];
		uncachedTail.lines = [...postOverlayTail];
		await assertFrameIdentical("tail edit after overlay");

		cachedTui.stop();
		uncachedTui.stop();
	});
});
