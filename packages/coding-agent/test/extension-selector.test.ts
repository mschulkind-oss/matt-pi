import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function createSelector(options: string[], onSelect = vi.fn(), onCancel = vi.fn()) {
	const selector = new ExtensionSelectorComponent("Pick one", options, onSelect, onCancel);
	return { selector, onSelect, onCancel };
}

describe("ExtensionSelectorComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("renders each row with its number and keeps the selected marker", () => {
		const { selector } = createSelector(["Yes", "No", "Maybe"]);

		const output = stripAnsi(selector.render(120).join("\n"));

		expect(output).toContain("→ 1) Yes");
		expect(output).toContain("2) No");
		expect(output).toContain("3) Maybe");
	});

	it("selects the option matching a digit immediately", () => {
		const { selector, onSelect, onCancel } = createSelector(["Yes", "No", "Maybe"]);

		selector.handleInput("3");

		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("Maybe");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("ignores a digit beyond the option count", () => {
		const { selector, onSelect, onCancel } = createSelector(["Yes", "No"]);

		selector.handleInput("3");
		selector.handleInput("9");

		expect(onSelect).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
		// Selection is unchanged, so the first row stays marked.
		const output = stripAnsi(selector.render(120).join("\n"));
		expect(output).toContain("→ 1) Yes");
	});

	it("still navigates with Up/Down and confirms with Enter", () => {
		const { selector, onSelect } = createSelector(["Yes", "No", "Maybe"]);

		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[A");
		selector.handleInput("\n");

		expect(onSelect).toHaveBeenCalledWith("No");
	});

	it("still cancels with Escape", () => {
		const { selector, onSelect, onCancel } = createSelector(["Yes", "No"]);

		selector.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSelect).not.toHaveBeenCalled();
	});
});

function render(selector: ExtensionSelectorComponent): string {
	return stripAnsi(selector.render(80).join("\n"));
}

function visibleOptions(output: string): string[] {
	return output
		.split("\n")
		.filter((line) => line.includes("option-"))
		.map((line) =>
			line
				.trim()
				.replace(/^→ /, "")
				.replace(/^\d+\) /, ""),
		);
}

describe("extension selector", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	// #6688: long extension selectors must keep the selected option visible.
	it("windows long option lists around the selection", () => {
		const options = Array.from({ length: 15 }, (_, index) => `option-${index + 1}`);
		const selector = new ExtensionSelectorComponent(
			"Choose",
			options,
			() => {},
			() => {},
		);

		let output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(0, 10));
		expect(output).toContain("→ 1) option-1");
		expect(output).toContain("  (1/15)");

		for (let i = 0; i < 7; i++) selector.handleInput("\x1b[B");
		output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(2, 12));
		expect(output).toContain("→ 8) option-8");
		expect(output).toContain("  (8/15)");

		for (let i = 0; i < 7; i++) selector.handleInput("\x1b[B");
		output = render(selector);
		expect(visibleOptions(output)).toEqual(options.slice(5, 15));
		expect(output).toContain("→ 15) option-15");
		expect(output).toContain("  (15/15)");
	});

	it("renders short and empty option lists without a scroll indicator", () => {
		const shortOptions = ["option-1", "option-2", "option-3"];
		const shortOutput = render(
			new ExtensionSelectorComponent(
				"Choose",
				shortOptions,
				() => {},
				() => {},
			),
		);
		expect(visibleOptions(shortOutput)).toEqual(shortOptions);
		expect(shortOutput).toContain("→ 1) option-1");
		expect(shortOutput).not.toContain("(1/3)");

		const emptyOutput = render(
			new ExtensionSelectorComponent(
				"Choose",
				[],
				() => {},
				() => {},
			),
		);
		expect(emptyOutput).toContain("Choose");
		expect(emptyOutput).toContain("↑↓ navigate");
		expect(emptyOutput).not.toContain("→");
	});
});
