import assert from "node:assert";
import { describe, it, type TestContext } from "node:test";
import { getGraphemeSegmenter, getVisibleWidthCacheStats, resetVisibleWidthCache, visibleWidth } from "../src/utils.ts";

// Count ASCII scan starts without adding instrumentation to the render path.
function countWidthScans(t: TestContext, ...texts: string[]): (text: string) => number {
	const scans = new Map(texts.map((text) => [text, 0]));
	const charCodeAt = String.prototype.charCodeAt;
	t.after(() => {
		String.prototype.charCodeAt = charCodeAt;
	});
	String.prototype.charCodeAt = function (this: string, index: number): number {
		if (index === 0) {
			const count = scans.get(this);
			if (count !== undefined) scans.set(this, count + 1);
		}
		return charCodeAt.call(this, index);
	};
	return (text) => scans.get(text) ?? 0;
}

describe("visibleWidth", () => {
	it("measures styled ASCII without counting escape sequences", () => {
		assert.strictEqual(visibleWidth("\x1b[38;5;4mhello\x1b[39m world"), 11);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), 4);
		assert.strictEqual(visibleWidth("\x1b]133;A\x1b\\prompt"), 6);
		assert.strictEqual(visibleWidth("\x1b_pi:c\x07cursor"), 6);
	});

	it("counts tabs as three columns in styled text", () => {
		assert.strictEqual(visibleWidth("\x1b[1ma\tb\x1b[22m"), 5);
	});

	it("measures styled non-ASCII text", () => {
		assert.strictEqual(visibleWidth("\x1b[31m日本\x1b[39m ok"), 7);
		assert.strictEqual(visibleWidth("\x1b[31m─→\x1b[39m"), 2);
		assert.strictEqual(visibleWidth("╭─ \x1b[36m• item → ✓\x1b[39m ─┃"), 16);
		assert.strictEqual(visibleWidth("✔\uFE0F"), 2);
	});

	it("treats unterminated escape sequences as zero-width control characters", () => {
		assert.strictEqual(visibleWidth("\x1b[31"), 3);
		assert.strictEqual(visibleWidth("a\x1b"), 1);
	});

	for (const [text, width] of [
		["repeated \x1b[31mASCII\x1b[39m", 14],
		["repeated 日本", 13],
	] as const) {
		it(`skips measurement on a cache hit for ${JSON.stringify(text)}`, (t) => {
			resetVisibleWidthCache();
			const scans = countWidthScans(t, text);
			assert.strictEqual(visibleWidth(text), width);
			const afterFirst = scans(text);
			assert.ok(afterFirst >= 1);
			assert.strictEqual(visibleWidth(text), width);
			assert.strictEqual(scans(text), afterFirst);
		});
	}

	it("evicts old widths when the combined text exceeds the character budget", (t) => {
		resetVisibleWidthCache();
		const text = `a\x1b]0;${"x".repeat(32 * 1024 - 6)}\x07`;
		const scans = countWidthScans(t, text);
		assert.strictEqual(visibleWidth(text), 1);
		assert.strictEqual(visibleWidth(`b${text.slice(1)}`), 1);
		assert.strictEqual(visibleWidth(text), 1);
		assert.strictEqual(scans(text), 1); // The two keys fit exactly, even though each contains a long escape.
		assert.strictEqual(visibleWidth("tips the character budget"), 25);
		assert.strictEqual(visibleWidth(text), 1);
		assert.strictEqual(scans(text), 2);
	});

	it("does not cache oversized strings or let them evict a resident width", (t) => {
		resetVisibleWidthCache();
		const text = "x".repeat(64 * 1024 + 1);
		const resident = "resident 日本";
		const scans = countWidthScans(t, text, resident);
		assert.strictEqual(visibleWidth(resident), 13);
		const residentAfterFirst = scans(resident);
		assert.ok(residentAfterFirst >= 1);
		assert.strictEqual(visibleWidth(text), text.length);
		assert.strictEqual(visibleWidth(text), text.length);
		assert.strictEqual(visibleWidth(resident), 13);
		assert.strictEqual(scans(text), 2);
		assert.strictEqual(scans(resident), residentAfterFirst);
	});

	it("still evicts old widths when the entry limit is reached", (t) => {
		const { entryLimit } = getVisibleWidthCacheStats();
		const text = "entry 0";
		const scans = countWidthScans(t, text);
		assert.strictEqual(visibleWidth(text), 7);
		for (let i = 1; i < entryLimit; i++) visibleWidth(`entry ${i}`);
		assert.strictEqual(visibleWidth(text), 7);
		assert.strictEqual(scans(text), 1);
		visibleWidth(`entry ${entryLimit}`);
		assert.strictEqual(visibleWidth(text), 7);
		assert.strictEqual(scans(text), 2);
	});

	it("reports cache hits, misses, and entries, and resets counters and entries", () => {
		resetVisibleWidthCache();
		const text = "cached width 日本";
		assert.deepStrictEqual(getVisibleWidthCacheStats(), {
			hits: 0,
			misses: 0,
			entries: 0,
			entryLimit: 4096,
			characters: 0,
			characterBudget: 64 * 1024,
			textLimit: 64 * 1024,
		});

		assert.strictEqual(visibleWidth(text), 17);
		assert.deepStrictEqual(getVisibleWidthCacheStats(), {
			hits: 0,
			misses: 1,
			entries: 1,
			entryLimit: 4096,
			characters: text.length,
			characterBudget: 64 * 1024,
			textLimit: 64 * 1024,
		});

		assert.strictEqual(visibleWidth(text), 17);
		assert.deepStrictEqual(getVisibleWidthCacheStats(), {
			hits: 1,
			misses: 1,
			entries: 1,
			entryLimit: 4096,
			characters: text.length,
			characterBudget: 64 * 1024,
			textLimit: 64 * 1024,
		});

		resetVisibleWidthCache();
		assert.deepStrictEqual(getVisibleWidthCacheStats(), {
			hits: 0,
			misses: 0,
			entries: 0,
			entryLimit: 4096,
			characters: 0,
			characterBudget: 64 * 1024,
			textLimit: 64 * 1024,
		});

		assert.strictEqual(visibleWidth(text), 17);
		assert.deepStrictEqual(getVisibleWidthCacheStats(), {
			hits: 0,
			misses: 1,
			entries: 1,
			entryLimit: 4096,
			characters: text.length,
			characterBudget: 64 * 1024,
			textLimit: 64 * 1024,
		});
	});

	it("counts a miss without adding an entry for an oversized string", () => {
		resetVisibleWidthCache();
		const { textLimit } = getVisibleWidthCacheStats();
		const oversized = "x".repeat(textLimit + 1);

		assert.strictEqual(visibleWidth(oversized), oversized.length);
		assert.strictEqual(getVisibleWidthCacheStats().entries, 0);
		assert.strictEqual(getVisibleWidthCacheStats().characters, 0);
		assert.strictEqual(getVisibleWidthCacheStats().misses, 1);
		assert.strictEqual(getVisibleWidthCacheStats().hits, 0);

		assert.strictEqual(visibleWidth("resident"), 8);
		assert.strictEqual(visibleWidth(oversized), oversized.length);
		assert.strictEqual(getVisibleWidthCacheStats().entries, 1);
		assert.strictEqual(getVisibleWidthCacheStats().characters, "resident".length);
		assert.strictEqual(getVisibleWidthCacheStats().misses, 3);
		assert.strictEqual(getVisibleWidthCacheStats().hits, 0);
	});
});

describe("visibleWidth of framed lines", () => {
	it("measures distinct framed rows without grapheme segmentation", (t) => {
		// Regression for #12869: framed transcripts exceed the whole-line width cache.
		const segment = t.mock.method(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ row ${String(i).padStart(4, "0")} │\x1b[0m`), 12);
		}
		assert.strictEqual(segment.mock.callCount(), 0);
	});

	it("measures distinct rows with standalone non-ASCII text without grapheme segmentation", (t) => {
		// #12869: one non-box character (é, →, CJK) must not send the whole line to Intl.Segmenter.
		const segment = t.mock.method(getGraphemeSegmenter(), "segment");
		for (let i = 0; i < 1024; i++) {
			assert.strictEqual(visibleWidth(`\x1b[31m│ café → 日本 ${String(i).padStart(4, "0")} │\x1b[0m`), 20);
		}
		assert.strictEqual(segment.mock.callCount(), 0);
	});

	it("counts every box drawing and block element as one column", () => {
		let blocks = "";
		for (let code = 0x2500; code <= 0x259f; code++) blocks += String.fromCharCode(code);
		assert.strictEqual(visibleWidth(blocks), 160);
		assert.strictEqual(visibleWidth("╭─╮\t█░"), 8);
		assert.strictEqual(visibleWidth("\x1b]8;;https://example.com\x07│link│\x1b]8;;\x07"), 6);
	});

	it("keeps complex graphemes on the Unicode width path", () => {
		assert.strictEqual(visibleWidth("│\u0301│"), 2);
		assert.strictEqual(visibleWidth("─\u093e"), 2);
		assert.strictEqual(visibleWidth("│日本│"), 6);
		assert.strictEqual(visibleWidth("│👩‍💻│"), 4);
		assert.strictEqual(visibleWidth("│❤️│"), 4);
		assert.strictEqual(visibleWidth("café e\u0301 →"), 8);
	});
});
