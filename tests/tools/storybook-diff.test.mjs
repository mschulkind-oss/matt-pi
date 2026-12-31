import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
	buildFramePairs,
	cellDiffKind,
	classifyPairs,
	diffFrames,
	perturbFrame,
	readAcceptedDiffs,
	runStorybookDiff,
	validateAcceptedDiffs,
} from "../../tools/storybook/diff.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ACCEPTED = path.join(here, "../../tools/storybook/accepted-diffs.json");

const cell = (ch, extra = {}) => ({ ch, ...extra });
const frame = (id, lines) => ({
	id,
	width: Math.max(...lines.map((l) => l.length)),
	rows: lines.map((line) => ({ cells: [...line].map((ch) => cell(ch)) })),
});

const palette = [{ id: "palette-only-colors", class: "palette-only", reason: "colors", match: { frames: "*" } }];

test("identical frames classify as identical with no diffs", () => {
	const a = frame("a", ["hello", "world"]);
	const r = diffFrames(a, frame("a", ["hello", "world"]), { rules: palette, frameId: "a", width: 5 });
	assert.equal(r.status, "identical");
	assert.equal(r.diffCount, 0);
	assert.deepEqual(r.diffs, []);
});

test("color-only differences are accepted by palette-only with a rule reason", () => {
	const pi = frame("p", ["ab"]);
	const nat = frame("p", ["ab"]);
	nat.rows[0].cells[1] = cell("b", { fg: "#ff0000" });
	const r = diffFrames(pi, nat, { rules: palette, frameId: "p", width: 2 });
	assert.equal(r.status, "accepted");
	assert.equal(r.diffs.length, 1);
	assert.deepEqual(r.diffs[0], {
		row: 0,
		col: 1,
		kind: "palette",
		pi: { ch: "b", fg: null, bg: null },
		native: { ch: "b", fg: "#ff0000", bg: null },
		ruleId: "palette-only-colors",
	});
	assert.equal(r.reasons[0].ruleId, "palette-only-colors");
	assert.equal(r.reasons[0].reason, "colors");
});

test("palette-only never accepts plain-text drift", () => {
	const r = diffFrames(frame("p", ["abc"]), frame("p", ["abx"]), { rules: palette, frameId: "p", width: 3 });
	assert.equal(r.status, "unexpected");
	assert.equal(r.unexpectedCount, 1);
	assert.deepEqual(
		{ row: r.diffs[0].row, col: r.diffs[0].col, kind: r.diffs[0].kind, ruleId: r.diffs[0].ruleId },
		{ row: 0, col: 2, kind: "text", ruleId: null },
	);
	assert.deepEqual(r.plain, [{ row: 0, pi: "abc", native: "abx" }]);
});

test("column shift is reported as unexpected cell coordinates", () => {
	const pi = frame("p", ["  ok"]);
	const nat = perturbFrame(pi, "column");
	const r = diffFrames(pi, nat, { rules: palette, frameId: "p", width: 4 });
	assert.equal(r.status, "unexpected");
	assert.ok(r.diffs.some((d) => d.kind === "text" && d.col === 2));
});

test("component-chrome rules accept only listed characters for named frames", () => {
	const rules = [
		{
			id: "modal-border",
			class: "component-chrome",
			reason: "Lipgloss border vs Pi border",
			owner: "tui-owner",
			match: { frames: "picker-*", chars: ["│", "┃"] },
		},
	];
	const ok = diffFrames(frame("picker-a", ["│x"]), frame("picker-a", ["┃x"]), { rules, frameId: "picker-a", width: 2 });
	assert.equal(ok.status, "accepted");
	assert.equal(ok.reasons[0].ruleId, "modal-border");

	const outOfScope = diffFrames(frame("transcript", ["│x"]), frame("transcript", ["┃x"]), {
		rules,
		frameId: "transcript",
		width: 2,
	});
	assert.equal(outOfScope.status, "unexpected");

	const wrongChar = diffFrames(frame("picker-a", ["│x"]), frame("picker-a", ["Xx"]), {
		rules,
		frameId: "picker-a",
		width: 2,
	});
	assert.equal(wrongChar.status, "unexpected");
});

test("cellDiffKind distinguishes text, palette, and attribute differences", () => {
	assert.equal(cellDiffKind(cell("a"), cell("b")), "text");
	assert.equal(cellDiffKind(cell("a"), cell("a", { bg: "#000" })), "palette");
	assert.equal(cellDiffKind(cell("a", { bold: true }), cell("a")), "attr");
	assert.equal(cellDiffKind(cell("a"), cell("a")), null);
});

test("accepted-diffs contract validation rejects malformed rules", () => {
	assert.throws(() => validateAcceptedDiffs({ rules: [{ id: "x", class: "bogus", reason: "r" }] }), /unknown class/);
	assert.throws(() => validateAcceptedDiffs({ rules: [{ id: "x", class: "palette-only" }] }), /needs a reason/);
	assert.throws(
		() => validateAcceptedDiffs({ rules: [{ id: "x", class: "component-chrome", reason: "r", match: { chars: ["│"] } }] }),
		/needs an owner/,
	);
	assert.throws(
		() =>
			validateAcceptedDiffs({
				rules: [
					{ id: "x", class: "palette-only", reason: "r" },
					{ id: "x", class: "palette-only", reason: "r" },
				],
			}),
		/duplicate/,
	);
});

test("the checked-in accepted-diffs.json is a valid contract", () => {
	const rules = readAcceptedDiffs(ACCEPTED);
	assert.ok(rules.length >= 1);
	assert.equal(JSON.parse(readFileSync(ACCEPTED, "utf8")).format, 1);
});

test("classifyPairs counts identical, accepted, and unexpected frame pairs", () => {
	const pairs = [
		{ id: "same", width: 3, pi: frame("pi:same", ["abc"]), native: frame("native:same", ["abc"]) },
		{ id: "color", width: 3, pi: frame("pi:color", ["abc"]), native: perturbColor(frame("native:color", ["abc"])) },
		{ id: "text", width: 3, pi: frame("pi:text", ["abc"]), native: frame("native:text", ["abd"]) },
	];
	const res = classifyPairs(pairs, palette);
	assert.deepEqual(res.counts, { identical: 1, accepted: 1, unexpected: 1 });
});

function perturbColor(f) {
	const g = structuredClone(f);
	g.rows[0].cells[0].fg = "#123456";
	return g;
}

test("buildFramePairs converts formatter ANSI into Frame rows at the requested width", () => {
	const pairs = buildFramePairs(
		[{ id: "f", width: 10, ansi: "\x1b[31mhi\x1b[0m", plain: "hi" }],
		[{ id: "f", width: 10, ansi: "hi", plain: "hi" }],
	);
	assert.equal(pairs.length, 1);
	assert.equal(pairs[0].pi.rows[0].cells[0].ch, "h");
	assert.equal(pairs[0].pi.rows[0].cells[0].fg, "#f7768e");
	const res = classifyPairs(pairs, palette);
	assert.equal(res.counts.accepted, 1);
});

test("runStorybookDiff reports zero unexpected across 16 fixtures at 80/120/160 cols", async () => {
	const res = await runStorybookDiff();
	assert.equal(res.fixtureCount, 16);
	assert.deepEqual(res.widths, [80, 120, 160]);
	assert.equal(res.total, 48);
	assert.equal(res.counts.unexpected, 0, JSON.stringify(res.frames.filter((f) => f.status === "unexpected").slice(0, 3)));
});

test("runStorybookDiff fails on synthetic column and glyph drift", async () => {
	for (const perturb of ["column", "glyph"]) {
		const res = await runStorybookDiff({ perturb });
		assert.ok(res.counts.unexpected > 0, `${perturb} drift must be unexpected`);
	}
});

test("palette-only rule does not mask attribute differences on the same cell", () => {
	const pi = frame("pi:attr", ["a"]);
	const native = frame("native:attr", ["a"]);
	native.rows[0].cells[0].fg = "#123456";
	native.rows[0].cells[0].bold = true;
	const res = diffFrames(pi, native, { rules: palette, frameId: "attr", width: 1 });
	assert.equal(res.status, "unexpected");
	assert.equal(res.diffs[0].ruleId, null);
});
