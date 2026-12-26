import assert from "node:assert/strict";
import test from "node:test";
import { assertPickerSelectionContinuous } from "../../tools/native-tui-qa.mjs";

const row = (text, bg) => ({ cells: [...text].map((ch) => ({ ch, bg })) });
const check = (...rows) => {
	const failures = [];
	assertPickerSelectionContinuous({ rows }, failures, "step");
	return failures;
};

test("a boxed picker needs an unbroken selection bar", () => {
	const good = row("│ ▸ one   │", "#111111");
	assert.deepEqual(check(good), []);
	const broken = row("│ ▸ one   │", "#111111");
	broken.cells[5].bg = "#222222";
	assert.match(check(broken)[0], /discontinuity/);
});

test("an inline picker needs exactly one marked row", () => {
	assert.deepEqual(check(row("→ one"), row("  two")), []);
	assert.deepEqual(check(row("› one", "#111111"), row("  two")), []);
	assert.match(check(row("  one"), row("  two"))[0], /not found/);
	assert.match(check(row("→ one"), row("→ two"))[0], /2 selected rows/);
});

test("an inline selection bar must not break", () => {
	const broken = row("› one", "#111111");
	broken.cells[3].bg = "#222222";
	assert.match(check(broken)[0], /discontinuity/);
});
