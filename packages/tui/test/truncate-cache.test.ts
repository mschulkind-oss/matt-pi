import assert from "node:assert";
import { describe, it } from "node:test";
import { getTruncateCacheStats, resetTruncateCache, truncateToWidth, visibleWidth } from "../src/utils.ts";

const sgr = (text: string): string => `\x1b[38;2;200;200;200m${text}\x1b[39m`;
const hyperlink = (url: string, text: string): string => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

/** One entry per text class the width pass has to handle. */
const CORPUS: { name: string; text: string }[] = [
	{ name: "printable ASCII", text: "reading packages/tui/src/utils.ts" },
	{ name: "ASCII needing truncation", text: "x".repeat(120) },
	{ name: "SGR-colored ASCII", text: sgr("reading packages/tui/src/utils.ts") },
	{ name: "OSC 8 hyperlink", text: `see ${hyperlink("https://example.com/a", "example.com/a")} now` },
	{ name: "tabbed columns", text: "col\tcol\tcol" },
	{ name: "CJK", text: "让终端宽度测量正确" },
	{ name: "CJK beside ASCII", text: "width=让 test" },
	{ name: "ZWJ emoji", text: "family 👨‍👩‍👧‍👦 here" },
	{ name: "skin-tone emoji", text: "thumbs 👍🏽 up" },
	{ name: "combining marks", text: "e\u0301cole and a\u0300 la" },
	{ name: "devanagari clusters", text: "नमस्ते दुनिया" },
	{ name: "escapes beside wide graphemes", text: `${sgr("让")} plain 👍🏽 tail` },
];
const WIDTHS = [0, 1, 2, 3, 5, 12, 24, 40, 80, 100];
const ELLIPSES = ["…", "...", ""];

interface Variant {
	class: string;
	text: string;
	width: number;
	ellipsis: string;
	pad: boolean;
}

const VARIANTS: Variant[] = CORPUS.flatMap((entry) =>
	WIDTHS.flatMap((width) =>
		ELLIPSES.flatMap((ellipsis) => [
			{ class: entry.name, text: entry.text, width, ellipsis, pad: false },
			{ class: entry.name, text: entry.text, width, ellipsis, pad: true },
		]),
	),
);

function truncate(variant: Variant): string {
	return truncateToWidth(variant.text, variant.width, variant.ellipsis, variant.pad);
}

describe("truncateToWidth memo", () => {
	it("answers the cold pass exactly, for every text class", () => {
		resetTruncateCache();
		const cold = VARIANTS.map(truncate);
		const afterCold = getTruncateCacheStats();
		const warm = VARIANTS.map(truncate);
		const afterWarm = getTruncateCacheStats();

		assert.deepStrictEqual(warm, cold);
		// The comparison is not vacuous: most of the corpus is served from the memo the second time.
		assert.ok(afterWarm.hits - afterCold.hits > 300, `hits on the warm pass: ${afterWarm.hits - afterCold.hits}`);

		// A cleared memo recomputes the whole class, and still agrees with the cold pass.
		for (const { name } of CORPUS) {
			const indexes = VARIANTS.map((variant, index) => (variant.class === name ? index : -1)).filter(
				(index) => index >= 0,
			);
			resetTruncateCache();
			const recomputed = indexes.map((index) => truncate(VARIANTS[index]!));
			assert.strictEqual(getTruncateCacheStats().hits, 0, `${name} was served from a stale memo`);
			assert.deepStrictEqual(
				recomputed,
				indexes.map((index) => cold[index]),
				name,
			);
		}
	});

	it("keeps the width and padding contract for every corpus entry", () => {
		for (const variant of VARIANTS) {
			const { class: name, width, ellipsis } = variant;
			const clipped = truncate(variant);
			assert.ok(
				visibleWidth(clipped) <= width,
				`${name} at ${width} with ${JSON.stringify(ellipsis)}: ${visibleWidth(clipped)} cells`,
			);
			assert.strictEqual(truncateToWidth(clipped, width, ellipsis), clipped, `${name} at ${width} is not stable`);
			if (variant.pad)
				assert.strictEqual(visibleWidth(clipped), width, `${name} at ${width} is not padded to width`);
		}
	});

	it("keys arguments that would otherwise concatenate identically", () => {
		// Without the ellipsis length in the key these two calls would share one entry: "…" + text1
		// and "…让" + text2 concatenate to the same string.
		const wide = `让${"x".repeat(9)}照`;
		const shifted = `${"x".repeat(9)}照`;
		resetTruncateCache();
		const keptWide = truncateToWidth(wide, 4, "…");
		const keptShifted = truncateToWidth(shifted, 4, "…让");

		assert.strictEqual(getTruncateCacheStats().misses, 2);
		assert.strictEqual(visibleWidth(keptWide), 4);
		assert.strictEqual(visibleWidth(keptShifted), 4);
		assert.ok(!keptWide.includes("…让"), JSON.stringify(keptWide));
		assert.ok(keptShifted.includes("…让"), JSON.stringify(keptShifted));
	});

	it("counts hits per distinct argument tuple", () => {
		const text = sgr("让 …");
		resetTruncateCache();
		truncateToWidth(text, 20, "…", false);
		truncateToWidth(text, 20, "…", false);
		truncateToWidth(text, 21, "…", false);
		truncateToWidth(text, 20, "...", false);
		truncateToWidth(text, 20, "…", true);
		const stats = getTruncateCacheStats();

		assert.strictEqual(stats.hits, 1);
		assert.strictEqual(stats.misses, 4);
		assert.strictEqual(stats.entries, 4);
	});

	it("holds both bounds however many distinct texts a session measures", () => {
		resetTruncateCache();
		const { entryLimit, characterBudget } = getTruncateCacheStats();
		for (let index = 0; index < entryLimit * 2; index++) truncateToWidth(`让-${index}`, 12);
		const stats = getTruncateCacheStats();

		assert.ok(stats.entries > 0, "the memo cached nothing");
		assert.ok(stats.entries <= entryLimit, `entries ${stats.entries} exceeds ${entryLimit}`);
		assert.ok(stats.characters <= characterBudget, `characters ${stats.characters} exceeds ${characterBudget}`);
	});

	it("does not keep a single text larger than the character budget", () => {
		resetTruncateCache();
		const { characterBudget } = getTruncateCacheStats();
		truncateToWidth(`让${"x".repeat(characterBudget + 1)}`, 12);

		// The oversized entry evicts every earlier one and then itself, so it cannot grow the memo.
		assert.strictEqual(getTruncateCacheStats().entries, 0);
	});
});
