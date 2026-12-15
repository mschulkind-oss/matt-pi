import { describe, expect, test } from "vitest";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function rows(count: number, tag = "row"): string {
	return Array.from({ length: count }, (_, i) => `${tag} ${i} payload`).join("\n");
}

function plain(component: UserMessageComponent, width = 200): string {
	return stripAnsi(component.render(width).join("\n"));
}

describe("UserMessageComponent paste and long-input folding", () => {
	test("folds a provenance-marked paste to a marker and expands it on setExpanded", () => {
		initTheme("dark");
		const paste = rows(40);
		const text = `lead ${paste} trailer`;
		const range = { start: "lead ".length, end: "lead ".length + paste.length };
		const component = new UserMessageComponent("lead", undefined, 1, [], undefined, undefined, {
			pasteRanges: [range],
		});
		const folded = new UserMessageComponent(text, undefined, 1, [], undefined, undefined, { pasteRanges: [range] });

		const collapsed = plain(folded);
		expect(collapsed).toContain("lead");
		expect(collapsed).toContain("trailer");
		expect(collapsed).toContain("[pasted +40 lines]");
		expect(collapsed).toContain("ctrl+o to expand pasted text");
		expect(collapsed).not.toContain("row 30 payload");
		expect(collapsed).not.toContain("pasted +40 lines]\nrow");
		expect(folded.getText()).toBe(text);

		folded.setExpanded(true);
		const expanded = plain(folded);
		expect(expanded).toContain("row 0 payload");
		expect(expanded).toContain("row 39 payload");
		expect(expanded).not.toContain("[pasted +40 lines]");
		expect(folded.getText()).toBe(text);
		expect(component.getText()).toBe("lead");
	});

	test("folds a single-line paste as a character count", () => {
		initTheme("dark");
		const paste = "x".repeat(1200);
		const text = `a${paste}`;
		const component = new UserMessageComponent(text, undefined, 1, [], undefined, undefined, {
			pasteRanges: [{ start: 1, end: 1 + paste.length }],
		});
		expect(plain(component)).toContain("[pasted 1200 chars]");
	});

	test("renders a plain message exactly as before when there is nothing to fold", () => {
		initTheme("dark");
		const plainComponent = new UserMessageComponent("hello");
		const withOptions = new UserMessageComponent("hello", undefined, 1, [], undefined, undefined, {
			expandHint: "ctrl+o",
		});
		expect(withOptions.render(80)).toEqual(plainComponent.render(80));
		expect(plain(withOptions)).not.toContain("to expand");
	});

	test("long input without ranges folds past the line threshold and never says pasted", () => {
		initTheme("dark");
		const component = new UserMessageComponent(rows(25));
		const collapsed = plain(component);
		expect(collapsed).toContain("long input folded · 25 lines");
		expect(collapsed).toContain("ctrl+o to expand");
		expect(collapsed).not.toContain("pasted");
		expect(collapsed).not.toContain("row 24 payload");

		component.setExpanded(true);
		expect(plain(component)).toContain("row 24 payload");
		expect(component.getText()).toBe(rows(25));
	});

	test("long input at 15 lines is not folded", () => {
		initTheme("dark");
		expect(plain(new UserMessageComponent(rows(15)))).not.toContain("long input folded");
	});

	test("a single long ASCII line folds on code points", () => {
		initTheme("dark");
		expect(plain(new UserMessageComponent("a".repeat(2500)))).toContain("long input folded");
	});

	test("code points are counted, not UTF-16 units", () => {
		initTheme("dark");
		const emoji = "\u{1F600}".repeat(1500);
		expect(emoji.length).toBe(3000);
		expect(plain(new UserMessageComponent(emoji))).not.toContain("long input folded");
	});

	test("custom long-input settings control the threshold and can disable it", () => {
		initTheme("dark");
		expect(
			plain(
				new UserMessageComponent(rows(6), undefined, 1, [], undefined, undefined, {
					longInputFold: { enabled: true, maxLines: 5, maxCodePoints: 2000 },
				}),
			),
		).toContain("long input folded");
		expect(
			plain(
				new UserMessageComponent(rows(40), undefined, 1, [], undefined, undefined, {
					longInputFold: { enabled: false, maxLines: 5, maxCodePoints: 2000 },
				}),
			),
		).not.toContain("long input folded");
	});

	test("invalid paste ranges are ignored entirely, so the long-input rule applies", () => {
		initTheme("dark");
		const text = rows(25);
		const outOfBounds = new UserMessageComponent(text, undefined, 1, [], undefined, undefined, {
			pasteRanges: [{ start: 0, end: text.length + 1 }],
		});
		const overlapping = new UserMessageComponent(text, undefined, 1, [], undefined, undefined, {
			pasteRanges: [
				{ start: 0, end: 40 },
				{ start: 20, end: 60 },
			],
		});
		for (const component of [outOfBounds, overlapping]) {
			const collapsed = plain(component);
			expect(collapsed).not.toContain("pasted");
			expect(collapsed).toContain("long input folded");
		}
	});
});
