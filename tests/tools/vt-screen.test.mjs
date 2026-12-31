import assert from "node:assert/strict";
import test from "node:test";
import { VTScreen } from "../../tools/storybook/vt-screen.mjs";
import { frameToSvg } from "../../tools/storybook/frame-to-svg.mjs";

test("SGR 7 marks cells inverse and SGR 27 clears it", () => {
	const vt = new VTScreen(10, 2);
	vt.feed("\x1b[7mA\x1b[27mB");
	assert.equal(vt.grid[0][0].ch, "A");
	assert.equal(vt.grid[0][0].inverse, true);
	assert.equal(vt.grid[0][1].ch, "B");
	assert.notEqual(vt.grid[0][1].inverse, true);
});

test("SGR 0 clears inverse and toFrame emits inverse only when set", () => {
	const vt = new VTScreen(4, 1);
	vt.feed("\x1b[7mX\x1b[0mY");
	const cells = vt.toFrame("f", "t").rows[0].cells;
	assert.equal(cells[0].inverse, true);
	assert.equal(cells[1].inverse, undefined);
});

test("wide characters occupy two cells: w=2 lead and a w=0 continuation", () => {
	const vt = new VTScreen(6, 1);
	vt.feed("中a");
	assert.equal(vt.grid[0][0].ch, "中");
	assert.equal(vt.grid[0][0].w, 2);
	assert.equal(vt.grid[0][1].w, 0);
	assert.equal(vt.grid[0][1].ch, "");
	assert.equal(vt.grid[0][2].ch, "a");
	assert.equal(vt.grid[0][2].w, 1);
	assert.equal(vt.toText(), "中a");
});

test("a wide character that does not fit at the right margin wraps to the next row", () => {
	const vt = new VTScreen(3, 2);
	vt.feed("ab中");
	assert.equal(vt.grid[0][2].ch, " ");
	assert.equal(vt.grid[1][0].ch, "中");
	assert.equal(vt.grid[1][0].w, 2);
	assert.equal(vt.toText(), "ab\n中");
});

test("wide-character continuation cells do not shift following columns in frame-to-svg", () => {
	const xOf = (svg, glyph) => {
		const m = svg.match(new RegExp(`x="([0-9.]+)"[^>]*>${glyph}<`));
		assert.ok(m, `no tspan for ${glyph}`);
		return Number(m[1]);
	};
	const wide = new VTScreen(4, 1);
	wide.feed("中x");
	const plain = new VTScreen(4, 1);
	plain.feed("  x"); // two narrow blanks put the lone "x" at column 2, like "中" + continuation
	const wideX = xOf(frameToSvg(wide.toFrame("w", "w")), "x");
	const plainX = xOf(frameToSvg(plain.toFrame("p", "p")), "x");
	assert.equal(wideX, plainX);
});

test("truecolor SGR emits canonical lowercase #rrggbb for fg and bg", () => {
	const vt = new VTScreen(4, 1);
	vt.feed("\x1b[38;2;255;0;16;48;2;10;11;12mZ");
	assert.equal(vt.grid[0][0].fg, "#ff0010");
	assert.equal(vt.grid[0][0].bg, "#0a0b0c");
});

test("?2026h/l track synchronized output and count completed batches", () => {
	const vt = new VTScreen(4, 1);
	assert.equal(vt.synchronized, false);
	assert.equal(vt.syncEnds, 0);
	vt.feed("\x1b[?2026h");
	assert.equal(vt.synchronized, true);
	vt.feed("ab");
	vt.feed("\x1b[?2026l");
	assert.equal(vt.synchronized, false);
	assert.equal(vt.syncEnds, 1);
	assert.equal(vt.toText(), "ab");
});

test("an escape sequence split across two chunks is applied, never printed as text", () => {
	const text = "\x1b[2;3H\x1b[38;2;106;106;106mA\x1b]0;title\x1b\\B\x1bM\x1b[0mC";
	const whole = new VTScreen(12, 4);
	whole.feed(text);
	for (let cut = 1; cut < text.length; cut++) {
		const split = new VTScreen(12, 4);
		split.feed(text.slice(0, cut));
		split.feed(text.slice(cut));
		assert.deepEqual(split.grid, whole.grid, `cut at ${cut}`);
	}
});

test("combining mark after wide glyph attaches to the lead cell", () => {
	const vt = new VTScreen(6, 1);
	vt.feed("中\u0301x");
	assert.equal(vt.grid[0][0].ch, "中\u0301");
	assert.equal(vt.grid[0][0].w, 2);
	assert.equal(vt.grid[0][1].w, 0);
	assert.equal(vt.grid[0][2].ch, "x");
});

test("multi-param DEC private modes, 3-byte ESC charset, REP after wide glyph, and mid-wide erase", () => {
	const vt = new VTScreen(8, 2);
	vt.feed("\x1b(B\x1b[?1049;2026h");
	assert.equal(vt.synchronized, true);
	vt.feed("中\x1b[1b");
	assert.equal(vt.grid[0][0].ch, "中");
	assert.equal(vt.grid[0][2].ch, "中");
	// Erase mid-wide-glyph breaks the pair cleanly
	vt.feed("\x1b[1;2H\x1b[1X");
	assert.equal(vt.grid[0][0].ch, " ");
	assert.equal(vt.grid[0][1].ch, " ");
});
